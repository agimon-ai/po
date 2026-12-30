import { expect, it } from 'vitest';

import { DoDeadlines } from '../src/composition/doDeadlines';

it('preserves concurrent rearming and never reuses generations after eviction', async () => {
  let state: unknown;
  let alarm: number | null = null;
  const storage = {
    transaction: async (run: (tx: unknown) => Promise<unknown>) =>
      run({
        get: async () => structuredClone(state),
        put: async (_key: string, value: unknown) => {
          state = structuredClone(value);
        },
        setAlarm: async (at: number) => {
          alarm = at;
        },
        deleteAlarm: async () => {
          alarm = null;
        },
      }),
  } as Pick<DurableObjectStorage, 'transaction'>;
  const first = new DoDeadlines(storage);
  const immediate = await first.set('retention', 0);
  expect(alarm).toBe(1);
  expect(await first.due(0)).toEqual([['retention', { at: 0, gen: immediate }]]);
  await first.clearIfGen('retention', immediate);
  const old = await first.set('calendar', 10);
  const other = await first.set('outbox', 20);
  expect(alarm).toBe(10);
  expect(await first.due(10)).toEqual([['calendar', { at: 10, gen: old }]]);
  const next = await first.set('calendar', 30);
  const resumed = new DoDeadlines(storage);
  expect(await resumed.clearIfGen('calendar', old)).toBe(false);
  expect(alarm).toBe(20);
  await resumed.clearIfGen('outbox', other);
  expect(alarm).toBe(30);
  await resumed.clearIfGen('calendar', next);
  expect(alarm).toBeNull();
  expect(await resumed.set('calendar', 10)).toBeGreaterThan(next);
  await expect(resumed.set('calendar', NaN)).rejects.toThrow('Invalid deadline');
  expect(alarm).toBe(10);
  const [[, captured]] = await resumed.due(10);
  await resumed.reconcile({ 'socket-expiry': 5, 'workspace-sync': 25 });
  expect(alarm).toBe(5);
  await resumed.reconcile({ 'socket-expiry': null });
  expect(alarm).toBe(10);
  await resumed.reconcile({ calendar: 10 });
  expect(await resumed.clearIfGen('calendar', captured.gen)).toBe(false);
  await resumed.reconcile({ calendar: null });
  expect(alarm).toBe(25);
});
