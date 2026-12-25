import { addUsage, emptyPanelTokens } from '@server/tokens.ts';
import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { TokenTooltip } from './TokenTooltip.tsx';

const NONE = { input: 0, output: 0, cache_create: 0, cache_create_1h: 0, cache_read: 0 };

function rows(tokens: ReturnType<typeof emptyPanelTokens>): string[] {
  const { container } = render(<TokenTooltip tokens={tokens} />);
  return Array.from(container.querySelectorAll('tr'), (tr) =>
    Array.from(tr.cells, (td) => td.textContent).join(' '),
  );
}

describe('TokenTooltip', () => {
  it('lists hour-long cache writes on a row of their own', () => {
    const tokens = emptyPanelTokens();
    addUsage(tokens, null, { ...NONE, cache_create: 30, cache_create_1h: 20 });
    expect(rows(tokens)).toEqual(
      expect.arrayContaining(['cache create 10 ×1.25', 'cache create 1h 20 ×2', 'raw sum 30 ']),
    );
  });

  it('leaves that row out when there were none', () => {
    const tokens = emptyPanelTokens();
    addUsage(tokens, null, { ...NONE, cache_create: 30 });
    expect(rows(tokens).filter((r) => r.startsWith('cache create'))).toEqual([
      'cache create 30 ×1.25',
    ]);
  });

  it('names every model the session used', () => {
    const tokens = emptyPanelTokens();
    addUsage(tokens, 'model-a', { ...NONE, input: 1 });
    addUsage(tokens, 'model-b', { ...NONE, input: 1 });
    const { container } = render(<TokenTooltip tokens={tokens} />);
    expect(container.querySelector('.token-tooltip-model')?.textContent).toBe('model-a, model-b');
  });
});
