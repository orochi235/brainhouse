/**
 * Token weighting + cost estimation.
 *
 * Raw token totals overstate by ~5× in typical Claude Code sessions
 * because cache_read dominates the sum but costs a tenth of input or less. We
 * surface an input-equivalent total instead — sum each bucket weighted
 * by its billing coefficient — so the headline number tracks effective
 * usage. Output and cache writes cost the same multiple of input on every
 * model; the cache-read discount depends on the model.
 *
 * Dollar estimates are computed alongside (looked up per-model) but the
 * UI deliberately keeps them in the tooltip, not the chip — live $
 * counters are stressful and tokens convey the same information at
 * lower stakes.
 */

import type { TokenCounts } from '@server/tokens.ts';

export interface TokenBuckets extends Omit<TokenCounts, 'cache_create_1h'> {
  cache_create_1h?: number;
  model?: string | null;
  /** The totals split by model. Without it, all of them are `model`'s. */
  by_model?: Record<string, TokenCounts>;
}

/** What a model charges: USD per 1M input tokens, and a cache read's share of
 * that. */
interface ModelPricing {
  input: number;
  cache_read: number;
}

const STANDARD_CACHE_READ = 0.1;

/** Anthropic's list prices, from platform.claude.com/docs/en/about-claude/pricing
 * (read 2026-12-25). Listed model by model, not by family: a new model rarely
 * keeps its predecessor's price, and no estimate beats a wrong one.
 *
 * Claude Haiku 5.5 is left out on purpose. A request costs five times as much
 * once its prompt passes 100k tokens, and running totals can't say which did. */
const PRICING: Record<string, ModelPricing> = {
  'claude-fable-5-2': { input: 8, cache_read: 0.025 },
  'claude-mythos-5-2': { input: 8, cache_read: 0.025 },
  'claude-fable-5-1': { input: 10, cache_read: 0.025 },
  'claude-mythos-5-1': { input: 10, cache_read: 0.025 },
  'claude-fable-5': { input: 10, cache_read: STANDARD_CACHE_READ },
  'claude-mythos-5': { input: 10, cache_read: STANDARD_CACHE_READ },
  'claude-opus-5-6': { input: 4, cache_read: 0.05 },
  'claude-opus-5-5': { input: 4, cache_read: 0.05 },
  'claude-opus-5': { input: 5, cache_read: STANDARD_CACHE_READ },
  'claude-opus-4-8': { input: 5, cache_read: STANDARD_CACHE_READ },
  'claude-opus-4-7': { input: 5, cache_read: STANDARD_CACHE_READ },
  'claude-opus-4-6': { input: 5, cache_read: STANDARD_CACHE_READ },
  'claude-opus-4-5': { input: 5, cache_read: STANDARD_CACHE_READ },
  'claude-opus-4-1': { input: 15, cache_read: STANDARD_CACHE_READ },
  'claude-opus-4': { input: 15, cache_read: STANDARD_CACHE_READ },
  'claude-sonnet-5-6': { input: 2, cache_read: 0.05 },
  'claude-sonnet-5-5': { input: 2, cache_read: 0.05 },
  'claude-sonnet-5': { input: 2, cache_read: STANDARD_CACHE_READ },
  'claude-sonnet-4-6': { input: 3, cache_read: STANDARD_CACHE_READ },
  'claude-sonnet-4-5': { input: 3, cache_read: STANDARD_CACHE_READ },
  'claude-sonnet-4': { input: 3, cache_read: STANDARD_CACHE_READ },
  'claude-haiku-4-5': { input: 1, cache_read: STANDARD_CACHE_READ },
};

/** Null for a model not in the table. Older ids carry a snapshot date
 * (`claude-haiku-4-5-20251001`). */
function pricingFor(model: string | null | undefined): ModelPricing | null {
  return (model && PRICING[model.replace(/-\d{8}$/, '')]) || null;
}

/** Billing coefficients relative to input tokens, the same on every model. */
const COEFFICIENTS = { input: 1, cache_create: 1.25, cache_create_1h: 2, output: 5 };

/** An unknown model gets the standard cache-read rate. */
function cacheReadCoefficient(model: string | null | undefined): number {
  return pricingFor(model)?.cache_read ?? STANDARD_CACHE_READ;
}

/** One set of buckets per model the tokens were spent on. */
function splitByModel(t: TokenBuckets): TokenBuckets[] {
  const parts = Object.entries(t.by_model ?? {});
  return parts.length > 0 ? parts.map(([model, counts]) => ({ ...counts, model })) : [t];
}

/** Billing coefficients for each bucket. After a model switch the cache-read
 * one is the average over the tokens read, so each bucket times its
 * coefficient still adds up to the weighted total. */
export function tokenCoefficients(t: TokenBuckets) {
  const weightedReads = splitByModel(t).reduce(
    (sum, part) => sum + part.cache_read * cacheReadCoefficient(part.model),
    0,
  );
  return {
    ...COEFFICIENTS,
    cache_read: t.cache_read > 0 ? weightedReads / t.cache_read : cacheReadCoefficient(t.model),
  };
}

/** Input-equivalent tokens of buckets that all belong to one model. */
function weigh(t: TokenBuckets): number {
  const hourWrites = t.cache_create_1h ?? 0;
  return (
    t.input * COEFFICIENTS.input +
    (t.cache_create - hourWrites) * COEFFICIENTS.cache_create +
    hourWrites * COEFFICIENTS.cache_create_1h +
    t.cache_read * cacheReadCoefficient(t.model) +
    t.output * COEFFICIENTS.output
  );
}

/** Weighted total, expressed in input-equivalent tokens. */
export function inputEquivalentTokens(t: TokenBuckets): number {
  return Math.round(splitByModel(t).reduce((sum, part) => sum + weigh(part), 0));
}

/** Whether a panel's account bills at API list price, so an estimated `$`
 * is a real number worth showing rather than misleading (a subscription
 * account's list-price estimate doesn't reflect what's actually paid).
 *
 * A root opts in with `metered: true`. Matching is by `account_label` →
 * root `label`. When the panel carries no label (single-account setups
 * stamp none), we treat it as metered only if there's exactly one
 * configured root and it's metered — otherwise attribution is ambiguous
 * and we stay conservative (not metered). */
export function isMeteredAccount(
  roots: Array<{ label?: string; metered?: boolean }>,
  accountLabel: string | null | undefined,
): boolean {
  if (!roots.some((r) => r.metered)) return false;
  if (accountLabel) return roots.some((r) => r.metered && r.label === accountLabel);
  return roots.length === 1;
}

/** Estimated cost in USD, each model's tokens at its own price. Returns null
 * if any of the models isn't in our table. */
export function estimateCostUsd(t: TokenBuckets): number | null {
  let usd = 0;
  for (const part of splitByModel(t)) {
    const p = pricingFor(part.model);
    if (!p) return null;
    usd += (weigh(part) * p.input) / 1_000_000;
  }
  return usd;
}

/** Fraction of cacheable input traffic served from cache. Returns null
 * if there's no cacheable input yet (e.g. brand-new session before any
 * resource_usage record). `output` is excluded — it isn't cacheable. */
export function cacheHitRate(t: TokenBuckets): number | null {
  const denom = t.cache_read + t.cache_create + t.input;
  if (denom === 0) return null;
  return t.cache_read / denom;
}

/** Healthy steady-state Claude Code sessions sit well above 0.7 cache
 * hit rate; below that strongly suggests cache invalidation churn (TTL
 * expiry, shifting prompt prefix, tools re-ordering). */
export const CACHE_HIT_HEALTHY = 0.7;
export const CACHE_HIT_POOR = 0.4;

export type CacheHealth = 'healthy' | 'mixed' | 'poor' | 'unknown';

/** Below this many cacheable input tokens, ratios are too noisy to
 * judge — a fresh session with one turn isn't "poor", it just hasn't
 * had a chance to cache anything yet. */
const CACHE_HEALTH_MIN_DENOM = 50_000;

export function cacheHealth(t: TokenBuckets): CacheHealth {
  const denom = t.cache_read + t.cache_create + t.input;
  if (denom < CACHE_HEALTH_MIN_DENOM) return 'unknown';
  const rate = t.cache_read / denom;
  if (rate >= CACHE_HIT_HEALTHY) return 'healthy';
  if (rate >= CACHE_HIT_POOR) return 'mixed';
  return 'poor';
}

/** Format a USD figure for tooltips. `<$0.01` floor; otherwise 2 decimals. */
export function formatUsd(usd: number): string {
  if (usd < 0.01) return '<$0.01';
  if (usd < 10) return `$${usd.toFixed(2)}`;
  if (usd < 100) return `$${usd.toFixed(1)}`;
  return `$${Math.round(usd).toLocaleString()}`;
}
