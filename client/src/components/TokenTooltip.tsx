/**
 * Structured content of the panel-tokens hover popover. Replaces the
 * plain-text browser `title` attribute the chip used to carry.
 *
 * Layout: header → per-bucket table with coefficients → divider →
 * input-equivalent total → optional $ estimate → cache hit rate block,
 * which expands into an explanatory paragraph when the chip turned
 * amber/red so the user can see *why* without having to remember the
 * threshold rules.
 */

import type { PanelState } from '../useDeltaStream.ts';
import { formatTokens } from '../lib/format.ts';
import {
  cacheHealth,
  cacheHitRate,
  estimateCostUsd,
  formatUsd,
  inputEquivalentTokens,
  tokenCoefficients,
} from '../lib/tokenCost.ts';

type Tokens = PanelState['tokens'];

const BUCKET_ROWS: Array<{
  key: 'input' | 'cache_create' | 'cache_create_1h' | 'cache_read' | 'output';
  label: string;
}> = [
  { key: 'input', label: 'input' },
  { key: 'cache_create', label: 'cache create' },
  { key: 'cache_create_1h', label: 'cache create 1h' },
  { key: 'cache_read', label: 'cache read' },
  { key: 'output', label: 'output' },
];

export function TokenTooltip({ tokens }: { tokens: Tokens }) {
  const coef = tokenCoefficients(tokens);
  const counts = { ...tokens, cache_create: tokens.cache_create - tokens.cache_create_1h };
  const rows = BUCKET_ROWS.filter((r) => r.key !== 'cache_create_1h' || counts[r.key] > 0);
  const models = Object.keys(tokens.by_model).filter(Boolean);
  const weighted = inputEquivalentTokens(tokens);
  const rawTotal = tokens.input + tokens.output + tokens.cache_create + tokens.cache_read;
  const usd = estimateCostUsd(tokens);
  const rate = cacheHitRate(tokens);
  const health = cacheHealth(tokens);

  return (
    <div className="token-tooltip">
      <div className="token-tooltip-title">tokens</div>
      <table className="token-tooltip-table">
        <tbody>
          {rows.map((row) => (
            <tr key={row.key}>
              <td className="label">{row.label}</td>
              <td className="num">{counts[row.key].toLocaleString()}</td>
              <td className="coef">×{Number(coef[row.key].toFixed(3))}</td>
            </tr>
          ))}
          <tr className="divider">
            <td colSpan={3} />
          </tr>
          <tr className="total">
            <td className="label">input-equiv</td>
            <td className="num">{formatTokens(weighted)}</td>
            <td className="coef" />
          </tr>
          <tr className="raw">
            <td className="label">raw sum</td>
            <td className="num">{rawTotal.toLocaleString()}</td>
            <td className="coef" />
          </tr>
          {usd != null && (
            <tr className="cost">
              <td className="label">est. cost</td>
              <td className="num">{formatUsd(usd)}</td>
              <td className="coef" />
            </tr>
          )}
        </tbody>
      </table>
      {rate != null && (
        <div className={`token-tooltip-cache cache-${health}`}>
          <div className="cache-row">
            <span className="cache-label">cache hit rate</span>
            <span className="cache-rate">{(rate * 100).toFixed(1)}%</span>
            {health !== 'unknown' && <span className="cache-badge">{health}</span>}
          </div>
          {(health === 'mixed' || health === 'poor') && (
            <p className="cache-note">
              {health === 'poor' ? 'Cache hit rate is low. ' : 'Cache hit rate is below typical. '}
              Each cache miss re-bills the cached prefix at full input rate (
              {Math.round(1 / coef.cache_read)}× cache-read cost). Common causes: a 5-minute gap broke the cache TTL, the
              system prompt prefix shifted between turns, or tools / MCP servers are
              loading in a different order each turn.
            </p>
          )}
        </div>
      )}
      {models.length > 0 && <div className="token-tooltip-model">{models.join(', ')}</div>}
    </div>
  );
}
