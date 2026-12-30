import { describe, expect, it } from 'vitest';

import {
  DEFAULT_ASSISTANT_WAKE_PERIOD_MS,
  MIN_ASSISTANT_WAKE_PERIOD_MS,
  clampWakeDelayMs,
  defaultWakeMinPeriodMs,
  parseStoredAssistant,
  resolveWakePeriodBounds,
} from '../../../src/schemas/hubChannelSelection';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

describe('adaptive wake period contracts', () => {
  it('computes default minimum as safety floor or one quarter of max, capped at max', () => {
    expect(defaultWakeMinPeriodMs(MIN_ASSISTANT_WAKE_PERIOD_MS)).toBe(MIN_ASSISTANT_WAKE_PERIOD_MS);
    expect(defaultWakeMinPeriodMs(HOUR)).toBe(15 * MIN);
    expect(defaultWakeMinPeriodMs(2 * HOUR)).toBe(30 * MIN);
    expect(defaultWakeMinPeriodMs(6 * HOUR)).toBe(90 * MIN);
    expect(defaultWakeMinPeriodMs(DAY)).toBe(6 * HOUR);
    expect(defaultWakeMinPeriodMs(10 * MIN)).toBe(10 * MIN);
  });

  it('clamps valid integers into bounds and falls back to max for missing or invalid values', () => {
    const bounds = { minPeriodMs: 30 * MIN, maxPeriodMs: 2 * HOUR };
    expect(clampWakeDelayMs(45 * MIN, bounds)).toBe(45 * MIN);
    expect(clampWakeDelayMs(5 * MIN, bounds)).toBe(30 * MIN);
    expect(clampWakeDelayMs(5 * HOUR, bounds)).toBe(2 * HOUR);
    expect(clampWakeDelayMs(undefined, bounds)).toBe(2 * HOUR);
    expect(clampWakeDelayMs(null, bounds)).toBe(2 * HOUR);
    expect(clampWakeDelayMs(Number.NaN, bounds)).toBe(2 * HOUR);
    expect(clampWakeDelayMs(Number.POSITIVE_INFINITY, bounds)).toBe(2 * HOUR);
    expect(clampWakeDelayMs(45 * MIN + 0.5, bounds)).toBe(2 * HOUR);
    expect(clampWakeDelayMs('3600000', bounds)).toBe(2 * HOUR);
  });

  it('resolves bounds with explicit legacy period staying fixed', () => {
    expect(resolveWakePeriodBounds(undefined)).toEqual({
      minPeriodMs: 15 * MIN,
      maxPeriodMs: DEFAULT_ASSISTANT_WAKE_PERIOD_MS,
    });
    expect(resolveWakePeriodBounds(undefined, { periodMs: 6 * HOUR })).toEqual({
      minPeriodMs: 6 * HOUR,
      maxPeriodMs: 6 * HOUR,
    });
    expect(resolveWakePeriodBounds(undefined, { maxPeriodMs: 6 * HOUR })).toEqual({
      minPeriodMs: 90 * MIN,
      maxPeriodMs: 6 * HOUR,
    });
    expect(resolveWakePeriodBounds(undefined, { periodMs: 6 * HOUR, minPeriodMs: HOUR })).toEqual({
      minPeriodMs: HOUR,
      maxPeriodMs: 6 * HOUR,
    });
    expect(
      resolveWakePeriodBounds({ wakePeriodMs: 2 * HOUR }, { minPeriodMs: 30 * MIN, maxPeriodMs: 6 * HOUR }),
    ).toEqual({
      minPeriodMs: 2 * HOUR,
      maxPeriodMs: 2 * HOUR,
    });
    expect(
      resolveWakePeriodBounds({ wakeMinPeriodMs: 30 * MIN, wakeMaxPeriodMs: 4 * HOUR }, { periodMs: 6 * HOUR }),
    ).toEqual({
      minPeriodMs: 30 * MIN,
      maxPeriodMs: 4 * HOUR,
    });
    expect(resolveWakePeriodBounds({ wakeMaxPeriodMs: 8 * HOUR }, { periodMs: 6 * HOUR })).toEqual({
      minPeriodMs: 2 * HOUR,
      maxPeriodMs: 8 * HOUR,
    });
  });

  it('parses stored assistant markers with legacy and adaptive bounds', () => {
    expect(parseStoredAssistant(null)).toBeUndefined();
    expect(parseStoredAssistant({})).toEqual({});
    expect(parseStoredAssistant({ wakePeriodMs: HOUR })).toEqual({ wakePeriodMs: HOUR });
    expect(parseStoredAssistant({ wakeMinPeriodMs: 30 * MIN, wakeMaxPeriodMs: 4 * HOUR })).toEqual({
      wakeMinPeriodMs: 30 * MIN,
      wakeMaxPeriodMs: 4 * HOUR,
    });
    expect(parseStoredAssistant({ wakePeriodMs: HOUR, wakeMinPeriodMs: 30 * MIN, wakeMaxPeriodMs: 4 * HOUR })).toEqual({
      wakePeriodMs: HOUR,
      wakeMinPeriodMs: 30 * MIN,
      wakeMaxPeriodMs: 4 * HOUR,
    });
    // Inverted range drops adaptive fields while preserving valid legacy period.
    expect(parseStoredAssistant({ wakePeriodMs: HOUR, wakeMinPeriodMs: 4 * HOUR, wakeMaxPeriodMs: 30 * MIN })).toEqual({
      wakePeriodMs: HOUR,
    });
    expect(parseStoredAssistant({ wakeMinPeriodMs: 5 * MIN, wakeMaxPeriodMs: 30 * MIN })).toEqual({
      wakeMaxPeriodMs: 30 * MIN,
    });
  });
});
