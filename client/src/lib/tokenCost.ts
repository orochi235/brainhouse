/** What the client adds to the shared weighting and prices: which accounts pay
 * them, cache health, and formatting. */

import type { TokenBuckets } from '@server/tokenPricing.ts';

export {
  estimateCostUsd,
  inputEquivalentTokens,
  tokenCoefficients,
} from '@server/tokenPricing.ts';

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
