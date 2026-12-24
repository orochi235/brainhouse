import { contrastRatio } from '@server/contrast.ts';
import { describe, expect, it } from 'vitest';
import { readableInk } from './contrast.ts';

describe('readableInk', () => {
  it('keeps white on a dark badge', () => {
    expect(readableInk('hsl(240 65% 35%)')).toBe('#fff');
  });

  it('inverts to black on a pale badge white cannot meet the ratio on', () => {
    // The pale-yellow case: white text on this is ~1.6:1.
    expect(readableInk('hsl(60 65% 75%)')).toBe('#000');
  });

  it('always clears 4.5:1 across the full hue circle at badge lightness', () => {
    for (let hue = 0; hue < 360; hue += 5) {
      for (const light of [32, 45, 55, 65, 75, 88]) {
        const bg = `hsl(${hue} 65% ${light}%)`;
        expect(contrastRatio(readableInk(bg), bg)).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it('never trades down when the minimum is unreachable', () => {
    // White clears 4.64:1 here and black only 4.52:1 — a stricter
    // minimum neither side meets must keep the better of the two.
    expect(readableInk('hsl(200 65% 40%)', 7)).toBe('#fff');
  });

  it('falls back to white when the color is unparseable', () => {
    expect(readableInk('var(--nope)')).toBe('#fff');
    expect(readableInk('linear-gradient(90deg, #000, #fff)')).toBe('#fff');
  });
});
