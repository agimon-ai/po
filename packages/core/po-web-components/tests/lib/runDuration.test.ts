import { describe, expect, it } from 'vitest';

import { clockRefreshMs, clockText, formatRunDuration } from '../../src/lib/runDuration';

describe('formatRunDuration', () => {
  it('formats the boundaries the rail shows', () => {
    expect(formatRunDuration(0)).toBe('<1m');
    expect(formatRunDuration(59_000)).toBe('<1m');
    expect(formatRunDuration(60_000)).toBe('1m');
    expect(formatRunDuration(12 * 60_000)).toBe('12m');
    expect(formatRunDuration(65 * 60_000)).toBe('1h 05m');
    expect(formatRunDuration(3 * 3_600_000 + 30 * 60_000)).toBe('3h 30m');
  });
});

describe('clockText', () => {
  it('reads a clock at a moment, never negative', () => {
    expect(clockText({ label: 'running', since: 0 }, 12 * 60_000)).toBe('running · 12m');
    expect(clockText({ label: 'running', since: 60_000 }, 0)).toBe('running · <1m');
  });
});

describe('clockRefreshMs', () => {
  it('wakes exactly when the shown minute turns', () => {
    expect(clockRefreshMs(0, 0)).toBe(60_000);
    expect(clockRefreshMs(0, 59_000)).toBe(1_000);
    expect(clockRefreshMs(0, 61_500)).toBe(58_500);
    expect(clockText({ label: 'x', since: 0 }, 61_500 + clockRefreshMs(0, 61_500))).toBe('x · 2m');
  });
});
