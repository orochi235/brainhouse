import { describe, expect, it } from 'vitest';
import { blackOrWhite, contrastRatio } from './contrast.js';

describe('contrastRatio', () => {
  it('is 21 for black on white', () => {
    expect(contrastRatio('#000000', '#ffffff')).toBeCloseTo(21, 5);
  });

  it('is 1 for a color against itself', () => {
    expect(contrastRatio('#3b82f6', '#3b82f6')).toBeCloseTo(1, 5);
  });

  it('is symmetric', () => {
    expect(contrastRatio('#ffffff', '#767676')).toBe(contrastRatio('#767676', '#ffffff'));
  });

  it('reads the space-separated hsl() form worktreeColor emits', () => {
    // hsl(0 0% 100%) is white.
    expect(contrastRatio('hsl(0 0% 100%)', '#000000')).toBeCloseTo(21, 5);
  });

  it('reads hex shorthand', () => {
    expect(contrastRatio('#fff', '#000')).toBeCloseTo(21, 5);
  });

  it('is null when either color is not one it can read', () => {
    expect(contrastRatio('#fff', 'var(--nope)')).toBeNull();
    expect(contrastRatio('rebeccapurple', '#000')).toBeNull();
  });
});

describe('blackOrWhite', () => {
  it('takes the higher ratio of the two', () => {
    expect(blackOrWhite('#320053')).toBe('#fff');
    expect(blackOrWhite('#00e1ff')).toBe('#000');
  });
});
