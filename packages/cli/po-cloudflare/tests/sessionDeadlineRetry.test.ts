import { describe, expect, it, vi } from 'vitest';

import { DEADLINE_RETRY_BASE_MS, SessionDeadlines } from '../src/composition/sessionDeadlines';

type DeadlineStorage = ConstructorParameters<typeof SessionDeadlines>[0];

function storage(): DeadlineStorage {
  let map = new Map<string, unknown>();
  return {
    get: async (key: string) => structuredClone(map.get(key)),
    put: async (key: string, value: unknown) => void map.set(key, structuredClone(value)),
    getAlarm: async () => map.get('alarm') ?? null,
    transaction: async (run: (tx: unknown) => Promise<unknown>) => {
      const pending = structuredClone(map);
      const result = await run({
        get: async (key: string) => pending.get(key),
        put: async (key: string, value: unknown) => void pending.set(key, value),
        delete: async (key: string) => pending.delete(key),
        setAlarm: async (at: number) => void pending.set('alarm', at),
        deleteAlarm: async () => void pending.delete('alarm'),
      });
      map = pending;
      return result;
    },
  } as unknown as DeadlineStorage;
}

describe('SessionDeadlines.retry', () => {
  it('clears the slot only after a successful dispatch', async () => {
    const deadlines = new SessionDeadlines(storage());
    await deadlines.set('touchpoint-retry', Date.now() - 1);
    expect(await deadlines.retry('touchpoint-retry', async () => undefined)).toBe(true);
    expect(await deadlines.get('touchpoint-retry')).toBeUndefined();
  });

  it('re-arms with growing backoff on failure or missing handler', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const deadlines = new SessionDeadlines(storage());
    await deadlines.set('autocompact-idle', Date.now() - 1);
    const now = Date.now();
    expect(
      await deadlines.retry('autocompact-idle', async () => {
        throw new Error('boom');
      }),
    ).toBe(false);
    const first = (await deadlines.get('autocompact-idle')) ?? 0;
    expect(first - now).toBeGreaterThanOrEqual(DEADLINE_RETRY_BASE_MS);
    await deadlines.set('autocompact-idle', Date.now() - 1);
    expect(await deadlines.retry('autocompact-idle', undefined)).toBe(false);
    const second = (await deadlines.get('autocompact-idle')) ?? 0;
    expect(second - Date.now()).toBeGreaterThan(DEADLINE_RETRY_BASE_MS);
  });

  it('skips slots that are not due', async () => {
    const deadlines = new SessionDeadlines(storage());
    const dispatch = vi.fn(async () => undefined);
    expect(await deadlines.retry('touchpoint-retry', dispatch)).toBe(false);
    expect(dispatch).not.toHaveBeenCalled();
  });
});

it('rejects invalid deadlines atomically and preserves a newer agent sleep through eviction', async () => {
  const store = storage();
  const deadlines = new SessionDeadlines(store);
  await expect(deadlines.set('runner-prune', NaN)).rejects.toThrow('Invalid deadline');
  expect(await store.getAlarm()).toBeNull();
  await deadlines.set('agent-wake', 1);
  await deadlines.set('computer', 10);
  const captured = await deadlines.dueGeneration('agent-wake');
  expect(captured).toBeDefined();
  expect(await store.getAlarm()).toBe(1);
  const resumed = new SessionDeadlines(store);
  await resumed.set('agent-wake', 20);
  expect(await deadlines.clearIfGen('agent-wake', captured!)).toBe(false);
  expect(await resumed.get('agent-wake')).toBe(20);
  expect(await store.getAlarm()).toBe(10);
  await resumed.cancelAll();
  expect(await store.getAlarm()).toBeNull();
  await resumed.set('agent-wake', 1);
  expect(await deadlines.clearIfGen('agent-wake', captured!)).toBe(false);
});

it.each([true, false])('preserves an in-dispatch replacement when success=%s', async (success) => {
  const store = storage();
  const deadlines = new SessionDeadlines(store);
  await deadlines.set('touchpoint-retry', 1);
  await deadlines.retry('touchpoint-retry', async () => {
    await deadlines.set('touchpoint-retry', 42);
    if (!success) throw new Error('stale');
  });
  expect(await store.getAlarm()).toBe(42);
  expect(await store.get('po-session-deadline-attempts')).toBeUndefined();
});

it('does not renew a replaced workflow recovery slot', async () => {
  const store = storage();
  const deadlines = new SessionDeadlines(store);
  await deadlines.workflowRun('run', true);
  await deadlines.set('workflow-recovery', 1);
  const gen = await deadlines.dueGeneration('workflow-recovery');
  await deadlines.set('workflow-recovery', 2);
  await deadlines.renewWorkflows(gen!);
  expect(await store.getAlarm()).toBe(2);
  await deadlines.workflowRun('run', false);
  expect(await store.getAlarm()).toBeNull();
});

it('rejects stale readiness retries even when the replacement has the same timestamp', async () => {
  const store = storage();
  const deadlines = new SessionDeadlines(store);
  await deadlines.set('agent-wake', 1);
  const first = await deadlines.dueGeneration('agent-wake');
  await deadlines.set('agent-wake', 1);
  expect(await deadlines.replaceIfGen('agent-wake', first, 100)).toBe(false);
  expect(await store.getAlarm()).toBe(1);
  const second = await deadlines.dueGeneration('agent-wake');
  expect(await deadlines.replaceIfGen('agent-wake', second, 100)).toBe(true);
  expect(await store.getAlarm()).toBe(100);
});

it('does not postpone an earlier recovery or let stale cleanup clear a new generation', async () => {
  const db = storage();
  const deadlines = new SessionDeadlines(db);
  await deadlines.armBy('artifact-recovery', 1234);
  const gen = await deadlines.generation('artifact-recovery');
  await deadlines.armBy('artifact-recovery', 2345);
  expect(await deadlines.clearIfGen('artifact-recovery', gen!)).toBe(false);
  expect(await db.getAlarm()).toBe(1234);
  await deadlines.armBy('artifact-recovery', 900);
  expect(await db.getAlarm()).toBe(900);
});
