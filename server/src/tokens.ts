/** Running token counters for one panel. Imports nothing, so the client can
 * share it. */

export interface TokenCounts {
  input: number;
  output: number;
  /** Every cache write, whatever its lifetime. */
  cache_create: number;
  /** The part of `cache_create` written to last an hour, not five minutes. */
  cache_create_1h: number;
  cache_read: number;
}

export interface PanelTokens extends TokenCounts {
  /** The model of the latest usage record. */
  model: string | null;
  /** The same totals split by model, since each model has its own prices.
   * Usage that names no model is under the empty string. */
  by_model: Record<string, TokenCounts>;
}

function emptyCounts(): TokenCounts {
  return { input: 0, output: 0, cache_create: 0, cache_create_1h: 0, cache_read: 0 };
}

export function emptyPanelTokens(): PanelTokens {
  return { ...emptyCounts(), model: null, by_model: {} };
}

/** Add one usage record's counts, in place. */
export function addUsage(tokens: PanelTokens, model: string | null, counts: TokenCounts): void {
  const key = model ?? '';
  const own = tokens.by_model[key] ?? emptyCounts();
  tokens.by_model[key] = own;
  for (const total of [tokens, own]) {
    total.input += counts.input;
    total.output += counts.output;
    total.cache_create += counts.cache_create;
    total.cache_create_1h += counts.cache_create_1h;
    total.cache_read += counts.cache_read;
  }
  if (model) tokens.model = model;
}
