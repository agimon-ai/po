import { describe, expect, it } from 'vitest';

import { nextRovingIndex } from '../src/extensions/(frontend)/setting/_lib/rovingIndex';

describe('nextRovingIndex', () => {
  it('moves left/right with clamping and jumps to Home/End', () => {
    expect(nextRovingIndex(0, 5, 'ArrowLeft')).toBe(0);
    expect(nextRovingIndex(2, 5, 'ArrowLeft')).toBe(1);
    expect(nextRovingIndex(2, 5, 'ArrowRight')).toBe(3);
    expect(nextRovingIndex(4, 5, 'ArrowRight')).toBe(4);
    expect(nextRovingIndex(3, 5, 'Home')).toBe(0);
    expect(nextRovingIndex(1, 5, 'End')).toBe(4);
  });

  it('returns undefined for unrelated keys or empty collections', () => {
    expect(nextRovingIndex(1, 5, 'Enter')).toBeUndefined();
    expect(nextRovingIndex(0, 0, 'ArrowRight')).toBeUndefined();
  });
});
