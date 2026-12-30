import { describe, expect, it } from 'vitest';

import { parseCalendarEventInput } from '../../../src/schemas/calendar';
import {
  delayMs,
  describeCron,
  firstDue,
  missedRange,
  nextDue,
  placeDue,
  resolveScheduleInput,
  validateSchedule,
} from '../../../src/services/calendarSchedule';
import { eventInput } from './calendarTestSupport';

describe('calendar schedule calculations', () => {
  it('interval is immediate with strictly bounded integer seconds', () => {
    expect(firstDue({ kind: 'interval', seconds: 30 }, 100)).toBe(100);
    expect(nextDue({ kind: 'interval', seconds: 3600 }, 100)).toBe(3600100);
    for (const seconds of [0, 29, 3601, 30.5, NaN])
      expect(() => validateSchedule({ kind: 'interval', seconds })).toThrow();
    expect(() => parseCalendarEventInput(eventInput({ prompt: '   ' }))).toThrow();
  });
  it('cron waits for first tick and validates expression and timezone', () => {
    expect(firstDue({ kind: 'cron', expr: '* * * * *', tz: 'UTC' }, Date.parse('2026-01-01T00:00:00Z'))).toBe(
      Date.parse('2026-01-01T00:01:00Z'),
    );
    for (const [expr, tz] of [
      ['* * * * * *', 'UTC'],
      ['nonsense', 'UTC'],
      ['* * * * *', 'Invalid/Zone'],
    ])
      expect(() => validateSchedule({ kind: 'cron', expr: expr!, tz: tz! })).toThrow();
  });
  it('describes the common fixed weekly and daily schedules without guessing complex rules', () => {
    expect(describeCron('0 9 * * 1', 'Australia/Sydney')).toEqual({
      full: 'Every Monday at 9:00 am (Australia/Sydney)',
      compact: 'Mondays at 9:00 am · Sydney',
    });
    expect(describeCron('15 12 * * *', 'UTC').full).toBe('Every day at 12:15 pm (UTC)');
    expect(describeCron('0 0 * * 7', 'UTC').full).toBe('Every Sunday at 12:00 am (UTC)');
    expect(describeCron('30 17 * * FRI', 'UTC').compact).toBe('Fridays at 5:30 pm · UTC');
    expect(describeCron('0 9 * * 1-5', 'Australia/Sydney')).toEqual({
      full: 'Cron 0 9 * * 1-5 (Australia/Sydney)',
      compact: 'Custom recurrence · Sydney',
    });
  });
  it('respects spring DST gap and fall timezone offset', () => {
    const schedule = { kind: 'cron' as const, expr: '0 9 * * *', tz: 'America/New_York' };
    expect(nextDue(schedule, Date.parse('2026-03-07T14:00:00Z'))).toBe(Date.parse('2026-03-08T13:00:00Z'));
    expect(nextDue(schedule, Date.parse('2026-10-31T13:00:00Z'))).toBe(Date.parse('2026-11-01T14:00:00Z'));
    const gap = missedRange(schedule, Date.parse('2026-03-07T14:00:00Z'), Date.parse('2026-03-10T00:00:00Z'));
    expect(gap).toEqual({
      count: 3,
      last: Date.parse('2026-03-09T13:00:00Z'),
      next: Date.parse('2026-03-10T13:00:00Z'),
    });
  });
  it('runs fixed jobs at the first valid time after a DST gap and only once in the repeated hour', () => {
    expect(
      nextDue({ kind: 'cron', expr: '30 2 * * *', tz: 'America/New_York' }, Date.parse('2026-03-07T07:30:00Z')),
    ).toBe(Date.parse('2026-03-08T07:00:00Z')); // 03:00 EDT is the first valid time after 01:59 EST.
    expect(
      nextDue({ kind: 'cron', expr: '30 1 * * *', tz: 'America/New_York' }, Date.parse('2026-11-01T05:30:00Z')),
    ).toBe(Date.parse('2026-11-02T06:30:00Z'));
  });
  it('compresses ranges without missing an exact boundary', () => {
    expect(missedRange({ kind: 'interval', seconds: 30 }, 0, 90000)).toEqual({ count: 3, last: 60000, next: 90000 });
    expect(missedRange({ kind: 'once', at: 0, tz: 'UTC' }, 0, 1)).toEqual({ count: 1, last: 0, next: null });
  });
  it("reads an agent's schedule in the person's zone", () => {
    // Local wall time lands on the instant it means in that zone, on both sides of a DST change.
    expect(resolveScheduleInput({ kind: 'once', at: '2026-05-01T09:00' }, 'Australia/Sydney')).toEqual({
      kind: 'once',
      at: Date.parse('2026-04-30T23:00:00Z'),
      tz: 'Australia/Sydney',
    });
    expect(resolveScheduleInput({ kind: 'once', at: '2026-01-15T09:00' }, 'Australia/Sydney')).toMatchObject({
      at: Date.parse('2026-01-14T22:00:00Z'),
    });
    // An explicit zone beats the person's; cron only gains a zone.
    expect(
      resolveScheduleInput({ kind: 'once', at: '2026-05-01T09:00', tz: 'America/New_York' }, 'Australia/Sydney'),
    ).toMatchObject({ at: Date.parse('2026-05-01T13:00:00Z'), tz: 'America/New_York' });
    expect(resolveScheduleInput({ kind: 'cron', expr: '0 9 * * 1-5' }, 'Asia/Ho_Chi_Minh')).toEqual({
      kind: 'cron',
      expr: '0 9 * * 1-5',
      tz: 'Asia/Ho_Chi_Minh',
    });
    expect(resolveScheduleInput({ kind: 'interval', seconds: 60 }, undefined)).toEqual({
      kind: 'interval',
      seconds: 60,
    });
    // Unknown zone, skipped DST time and malformed text are refused, never guessed.
    expect(() => resolveScheduleInput({ kind: 'cron', expr: '0 9 * * *' }, undefined)).toThrow(/timezone is not known/);
    expect(() => resolveScheduleInput({ kind: 'once', at: '2026-03-08T02:30' }, 'America/New_York')).toThrow(
      /daylight saving/,
    );
    expect(() => resolveScheduleInput({ kind: 'once', at: 'tomorrow 9am' }, 'UTC')).toThrow(/YYYY-MM-DDTHH:mm/);
  });
});

describe('random delay', () => {
  const cron = {
    kind: 'cron',
    expr: '*/5 * * * *',
    tz: 'UTC',
    randomDelaySeconds: 3600,
  } as const;
  it('is deterministic per tick and ends before the next tick', () => {
    const nominal = Date.UTC(2026, 0, 1, 0, 5);
    const delay = delayMs(cron, nominal, 'event');
    expect(delayMs(cron, nominal, 'event')).toBe(delay);
    expect(delay).toBeLessThan(5 * 60_000);
    expect(placeDue(cron, nominal, 'event')).toEqual({
      nextDueAt: nominal + delay,
      nominalDueAt: nominal,
    });
  });
  it('leaves undelayed schedules alone and rejects an interval that is not longer than its delay', () => {
    expect(placeDue({ kind: 'interval', seconds: 60 }, 5, 'e')).toEqual({
      nextDueAt: 5,
    });
    expect(() =>
      validateSchedule({
        kind: 'interval',
        seconds: 60,
        randomDelaySeconds: 60,
      }),
    ).toThrow(/shorter/);
    expect(() =>
      validateSchedule({
        kind: 'interval',
        seconds: 60,
        randomDelaySeconds: 59,
      }),
    ).not.toThrow();
  });
  it('counts only ticks whose delayed time has passed', () => {
    const schedule = {
      kind: 'interval',
      seconds: 60,
      randomDelaySeconds: 59,
    } as const;
    const gap = missedRange(schedule, 0, 10 * 60_000, 'e');
    expect(gap.count).toBeGreaterThanOrEqual(9);
    expect(gap.count).toBeLessThanOrEqual(10);
    expect(gap.next! % 60_000).toBe(0);
  });
});
