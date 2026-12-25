import { describe, expect, it } from 'vitest';
import {
  cacheHealth,
  cacheHitRate,
  estimateCostUsd,
  formatUsd,
  inputEquivalentTokens,
  isMeteredAccount,
  tokenCoefficients,
} from './tokenCost.ts';

describe('isMeteredAccount', () => {
  const roots = [{ label: 'PW', metered: true }, { label: 'MSB' }];

  it('is true for a panel on a metered-flagged, labeled root', () => {
    expect(isMeteredAccount(roots, 'PW')).toBe(true);
  });

  it('is false for a panel on a non-metered root', () => {
    expect(isMeteredAccount(roots, 'MSB')).toBe(false);
  });

  it('is false when no root is metered', () => {
    expect(isMeteredAccount([{ label: 'MSB' }], 'MSB')).toBe(false);
  });

  it('is false for an unknown / unmatched label', () => {
    expect(isMeteredAccount(roots, 'nope')).toBe(false);
  });

  it('treats a null label as metered only when the single configured root is metered', () => {
    expect(isMeteredAccount([{ metered: true }], null)).toBe(true);
    expect(isMeteredAccount([{}], null)).toBe(false);
    // Ambiguous: null label but multiple roots — cannot attribute, so not metered.
    expect(isMeteredAccount(roots, null)).toBe(false);
  });
});

describe('inputEquivalentTokens', () => {
  it('weights each bucket by its billing coefficient', () => {
    // 1k input + 1k cache_create + 1k cache_read + 1k output
    // = 1·1000 + 1.25·1000 + 0.1·1000 + 5·1000 = 7350
    expect(
      inputEquivalentTokens({
        input: 1000,
        cache_create: 1000,
        cache_read: 1000,
        output: 1000,
      }),
    ).toBe(7350);
  });

  it('collapses a cache-heavy session to a much smaller headline', () => {
    // 100k cache_read totals 100k raw but only 10k input-equivalent.
    const raw = { input: 0, cache_create: 0, cache_read: 100_000, output: 0 };
    expect(inputEquivalentTokens(raw)).toBe(10_000);
  });

  it("follows the model's cache-read discount", () => {
    const t = { input: 0, cache_create: 0, cache_read: 100_000, output: 0 };
    expect(inputEquivalentTokens({ ...t, model: 'claude-opus-4-8' })).toBe(10_000);
    expect(inputEquivalentTokens({ ...t, model: 'claude-opus-5-6' })).toBe(5_000);
    expect(inputEquivalentTokens({ ...t, model: 'claude-fable-5-2' })).toBe(2_500);
  });

  it('returns 0 for an empty bucket set', () => {
    expect(inputEquivalentTokens({ input: 0, cache_create: 0, cache_read: 0, output: 0 })).toBe(0);
  });
});

describe('estimateCostUsd', () => {
  const M = 1_000_000;

  // Published USD per 1M tokens: input, 5-minute cache write, cache read, output.
  it.each([
    ['claude-fable-5-2', 8, 10, 0.2, 40],
    ['claude-fable-5-1', 10, 12.5, 0.25, 50],
    ['claude-fable-5', 10, 12.5, 1, 50],
    ['claude-opus-5-6', 4, 5, 0.2, 20],
    ['claude-opus-5', 5, 6.25, 0.5, 25],
    ['claude-opus-4-7', 5, 6.25, 0.5, 25],
    ['claude-opus-4-1-20250805', 15, 18.75, 1.5, 75],
    ['claude-opus-4-20250514', 15, 18.75, 1.5, 75],
    ['claude-sonnet-5-6', 2, 2.5, 0.1, 10],
    ['claude-sonnet-5', 2, 2.5, 0.2, 10],
    ['claude-sonnet-4-6', 3, 3.75, 0.3, 15],
    ['claude-haiku-4-5-20251001', 1, 1.25, 0.1, 5],
  ])('prices %s at the published rates', (model, input, cacheCreate, cacheRead, output) => {
    const none = { model, input: 0, output: 0, cache_create: 0, cache_read: 0 };
    expect(estimateCostUsd({ ...none, input: M })).toBeCloseTo(input, 5);
    expect(estimateCostUsd({ ...none, cache_create: M })).toBeCloseTo(cacheCreate, 5);
    expect(estimateCostUsd({ ...none, cache_read: M })).toBeCloseTo(cacheRead, 5);
    expect(estimateCostUsd({ ...none, output: M })).toBeCloseTo(output, 5);
  });

  it('prices no model by its family, nor one whose price depends on each prompt', () => {
    const t = { input: M, output: 0, cache_create: 0, cache_read: 0 };
    expect(estimateCostUsd({ ...t, model: 'claude-opus-5-99' })).toBeNull();
    expect(estimateCostUsd({ ...t, model: 'claude-haiku-5-5' })).toBeNull();
  });

  it('returns null when the model is unknown', () => {
    expect(
      estimateCostUsd({
        model: 'some-other-model',
        input: 1000,
        output: 0,
        cache_create: 0,
        cache_read: 0,
      }),
    ).toBeNull();
  });

  it('returns null when model is null', () => {
    expect(
      estimateCostUsd({ model: null, input: 1, output: 0, cache_create: 0, cache_read: 0 }),
    ).toBeNull();
  });
});

describe('a session billed at more than one rate', () => {
  const M = 1_000_000;
  const none = { input: 0, output: 0, cache_create: 0, cache_create_1h: 0, cache_read: 0 };

  it('bills cache writes that last an hour at twice the input rate', () => {
    const t = { ...none, model: 'claude-opus-4-8', cache_create: 3 * M, cache_create_1h: 2 * M };
    // 1M at 1.25x and 2M at 2x, at $5 per 1M input.
    expect(inputEquivalentTokens(t)).toBe(5_250_000);
    expect(estimateCostUsd(t)).toBeCloseTo(26.25, 5);
  });

  const switched = {
    ...none,
    input: 2 * M,
    cache_read: 2 * M,
    model: 'claude-sonnet-5-6',
    by_model: {
      'claude-opus-4-8': { ...none, input: M, cache_read: M },
      'claude-sonnet-5-6': { ...none, input: M, cache_read: M },
    },
  };

  it('prices each part of a session that switched models at its own model', () => {
    // Opus: $5 + $0.50. Sonnet: $2 + $0.10.
    expect(estimateCostUsd(switched)).toBeCloseTo(7.6, 5);
    expect(inputEquivalentTokens(switched)).toBe(2_150_000);
  });

  it('gives no estimate when one of the models has no price', () => {
    const by_model = { ...switched.by_model, 'some-other-model': { ...none, input: 1 } };
    expect(estimateCostUsd({ ...switched, by_model })).toBeNull();
  });

  it('averages the cache-read coefficient over what each model read', () => {
    expect(tokenCoefficients(switched).cache_read).toBeCloseTo(0.075, 10);
    expect(tokenCoefficients({ ...switched, cache_read: 0 }).cache_read).toBe(0.05);
  });
});

describe('cacheHitRate', () => {
  it('returns null when nothing cacheable yet', () => {
    expect(cacheHitRate({ input: 0, output: 1000, cache_create: 0, cache_read: 0 })).toBeNull();
  });

  it('excludes output from the denominator', () => {
    // 80% cache read + 20% uncached input. Big output shouldn't drag this down.
    expect(
      cacheHitRate({ input: 200, output: 100_000, cache_create: 0, cache_read: 800 }),
    ).toBeCloseTo(0.8, 5);
  });
});

describe('cacheHealth', () => {
  it('reports unknown until enough cacheable traffic accumulates', () => {
    // Below 50k cacheable, ratios are too noisy.
    expect(cacheHealth({ input: 100, output: 0, cache_create: 0, cache_read: 0 })).toBe('unknown');
  });

  it('flags poor when cache hit rate is below 40% at scale', () => {
    expect(cacheHealth({ input: 80_000, output: 0, cache_create: 0, cache_read: 20_000 })).toBe(
      'poor',
    );
  });

  it('reports healthy at typical steady-state ratios', () => {
    expect(cacheHealth({ input: 5000, output: 5000, cache_create: 5000, cache_read: 90_000 })).toBe(
      'healthy',
    );
  });

  it('reports mixed in between', () => {
    expect(
      cacheHealth({ input: 30_000, output: 0, cache_create: 10_000, cache_read: 60_000 }),
    ).toBe('mixed');
  });
});

describe('formatUsd', () => {
  it('floors tiny amounts', () => {
    expect(formatUsd(0.003)).toBe('<$0.01');
  });
  it('uses two decimals under $10', () => {
    expect(formatUsd(2.456)).toBe('$2.46');
  });
  it('uses one decimal in the tens', () => {
    expect(formatUsd(42.5)).toBe('$42.5');
  });
  it('rounds large amounts to whole dollars', () => {
    expect(formatUsd(1234.56)).toBe('$1,235');
  });
});
