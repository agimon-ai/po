import { describe, expect, it } from 'vitest';

import {
  recordTimeboxRun,
  type Timebox,
  timeboxBucket,
  timeboxError,
  timeboxWindow,
  toTimebox,
} from '../src/models/timebox';

const at = (iso: string) => Date.parse(iso);
const iso = (ms: number) => new Date(ms).toISOString();
const box = (window: string, extra: Partial<Timebox> = {}): Timebox => ({
  window,
  anchor: '2026-03-02T09:00:00.000Z',
  zone: 'UTC',
  ...extra,
});

describe('timeboxWindow', () => {
  it('ends a minute or hour box exactly and rolls by its own length', () => {
    const b = box('2h');
    expect(timeboxWindow(b, at('2026-03-02T10:59:00Z'))).toEqual({
      counter: 1,
      start: at('2026-03-02T09:00:00Z'),
      end: at('2026-03-02T11:00:00Z'),
    });
    const rolled = timeboxWindow(b, at('2026-03-02T13:30:00Z'));
    expect(rolled.counter).toBe(3);
    expect(iso(rolled.start)).toBe('2026-03-02T13:00:00.000Z');
  });

  it('keeps a one-off day box at the anchor wall time and aligns standing ones to midnight', () => {
    expect(iso(timeboxWindow(box('1d'), at('2026-03-02T10:00:00Z')).end)).toBe('2026-03-03T09:00:00.000Z');
    const standing = timeboxWindow(box('1d', { target: 2 }), at('2026-03-02T10:00:00Z'));
    expect(iso(standing.start)).toBe('2026-03-02T00:00:00.000Z');
    expect(iso(standing.end)).toBe('2026-03-03T00:00:00.000Z');
  });

  it('ends HH:MM at the next local time after the anchor and rolls daily', () => {
    expect(iso(timeboxWindow(box('17:00'), at('2026-03-02T10:00:00Z')).end)).toBe('2026-03-02T17:00:00.000Z');
    expect(iso(timeboxWindow(box('08:00'), at('2026-03-02T10:00:00Z')).end)).toBe('2026-03-03T08:00:00.000Z');
    const next = timeboxWindow(box('17:00'), at('2026-03-03T12:00:00Z'));
    expect(next.counter).toBe(2);
    expect(iso(next.end)).toBe('2026-03-03T17:00:00.000Z');
  });

  it('ends a date at the following local midnight and an ISO cutoff at that instant, rolling 2h', () => {
    expect(iso(timeboxWindow(box('2026-03-05'), at('2026-03-02T10:00:00Z')).end)).toBe('2026-03-06T00:00:00.000Z');
    const cutoff = box('2026-03-02T12:00:00.000Z');
    expect(timeboxWindow(cutoff, at('2026-03-02T11:00:00Z')).counter).toBe(1);
    expect(timeboxWindow(cutoff, at('2026-03-02T15:00:00Z'))).toMatchObject({
      counter: 3,
      end: at('2026-03-02T16:00:00Z'),
    });
  });

  it('jumps 1000 windows in one step', () => {
    const w = timeboxWindow(box('1h'), at('2026-03-02T10:00:00Z') + 1000 * 3600_000 + 1);
    expect(w.counter).toBe(1001 + 1);
    expect(w.end - w.start).toBe(3600_000);
  });

  it('keeps 17:00 local across Sydney and New York DST changes', () => {
    const sydney = box('17:00', { zone: 'Australia/Sydney', anchor: '2026-04-01T00:00:00.000Z' });
    // Sydney leaves DST on 2026-04-05: 17:00 is 06:00Z before, 07:00Z after.
    expect(iso(timeboxWindow(sydney, at('2026-04-03T12:00:00Z')).end)).toBe('2026-04-04T06:00:00.000Z');
    expect(iso(timeboxWindow(sydney, at('2026-04-06T12:00:00Z')).end)).toBe('2026-04-07T07:00:00.000Z');
    const york = box('1d', { zone: 'America/New_York', anchor: '2026-03-06T22:00:00.000Z', target: 1 });
    // New York enters DST on 2026-03-08: midnight is 05:00Z before, 04:00Z after.
    expect(iso(timeboxWindow(york, at('2026-03-07T12:00:00Z')).end)).toBe('2026-03-08T05:00:00.000Z');
    expect(iso(timeboxWindow(york, at('2026-03-10T12:00:00Z')).end)).toBe('2026-03-11T04:00:00.000Z');
  });
});

describe('timeboxBucket', () => {
  it('buckets without countdowns and never calls standing work overrun', () => {
    const b = box('17:00');
    const bucket = (b2: Timebox, now: string) => timeboxBucket(b2, timeboxWindow(b2, at(now)), at(now));
    expect(bucket(b, '2026-03-02T10:00:00Z')).toBe('today');
    expect(bucket(b, '2026-03-02T16:00:00Z')).toBe('soon');
    expect(bucket(b, '2026-03-02T18:00:00Z')).toBe('overrun');
    expect(bucket(box('17:00', { target: 1 }), '2026-03-02T18:00:00Z')).toBe('later');
    expect(bucket(box('1w'), '2026-03-02T10:00:00Z')).toBe('later');
  });
});

describe('timeboxError and toTimebox', () => {
  const now = at('2026-03-02T09:00:00Z');
  it('accepts every form and refuses bad ones', () => {
    for (const ok of ['15m', '2h', '1d', '1w', '17:00', '2026-03-05', '2026-03-02T22:00:00+10:00']) {
      expect(timeboxError(ok, now, 'UTC')).toBeUndefined();
    }
    expect(timeboxError('5m', now, 'UTC')).toMatch(/15m to 12w/);
    expect(timeboxError({ window: '30m', target: 1 }, now, 'UTC')).toMatch(/1h to 12w/);
    expect(timeboxError({ window: '1d', target: 25 }, now, 'UTC')).toMatch(/1 to 24/);
    expect(timeboxError('2026-02-30', now, 'UTC')).toMatch(/duration/);
    expect(timeboxError('2026-03-02T12:00:00', now, 'UTC')).toMatch(/duration/);
    expect(timeboxError('2026-03-01', now, 'UTC')).toMatch(/already ended/);
  });

  it('normalizes ISO to UTC and anchors at now', () => {
    expect(toTimebox('2026-03-02T22:00:00+10:00', '2026-03-02T09:00:00.000Z', 'UTC')).toEqual({
      window: '2026-03-02T12:00:00.000Z',
      anchor: '2026-03-02T09:00:00.000Z',
      zone: 'UTC',
    });
  });
});

describe('recordTimeboxRun', () => {
  it('counts within a window and restarts the count when the window rolls', () => {
    const task = { timebox: box('1d', { target: 3 }) };
    const first = recordTimeboxRun(task, '2026-03-02T10:00:00.000Z');
    const second = recordTimeboxRun({ ...task, runs: first }, '2026-03-02T11:00:00.000Z');
    expect(second).toMatchObject({ total: 2, window: 1, count: 2 });
    expect(recordTimeboxRun({ ...task, runs: second }, '2026-03-03T10:00:00.000Z')).toMatchObject({
      total: 3,
      window: 2,
      count: 1,
    });
  });
});
