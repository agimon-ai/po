import path from 'node:path';

import type { RegistryOpenSession } from '@agimon-ai/po-contract/registry';
import { afterEach, expect, it, vi } from 'vitest';

import { createOpenSessionRegistry } from '../src/services/openSessionRegistry';

const input = { sessionId: 'a', name: 'first', workspaceId: 'w', cwd: '/workspace', createdAt: '2026-01-01T00:00:00Z' };
function setup() {
  const rows = new Map<string, RegistryOpenSession>();
  const db = {
    list: vi.fn(async () => [...rows.values()]),
    get: vi.fn(async (id: string) => rows.get(id) ?? null),
    create: vi.fn(async (row: RegistryOpenSession) => {
      rows.set(row.sessionId, row);
      return true;
    }),
    update: vi.fn(async (row: RegistryOpenSession, expected: Pick<RegistryOpenSession, 'generation' | 'revision'>) => {
      const current = rows.get(row.sessionId);
      if (current?.generation !== expected.generation || current.revision !== expected.revision) return false;
      rows.set(row.sessionId, row);
      return true;
    }),
    remove: vi.fn(async (id: string) => rows.delete(id)),
  };
  const onNotice = vi.fn();
  const registry = createOpenSessionRegistry(path, { onNotice });
  return { db, registry, rows, onNotice };
}
afterEach(() => {
  vi.useRealTimers();
});
it('fails closed before hydration and on damaged starter or invalid path', async () => {
  const { db, registry, rows } = setup();
  expect(registry.complete()).toBe(false);
  expect(() => registry.list()).toThrow();
  await registry.hydrate(db, 'home');
  await expect(registry.add({ ...input, cwd: 'relative' })).rejects.toThrow();
  await registry.add(input);
  const row = rows.get('a')!;
  rows.set('a', { ...row, recovery: { ...input, startedBy: {} } });
  const reopened = createOpenSessionRegistry(path);
  await expect(reopened.hydrate(db, 'home')).rejects.toThrow();
  expect(reopened.hydrated).toBe(false);
});
it('publishes immutable records and changed memberships only after commit, without reading back', async () => {
  const { db, registry } = setup();
  await registry.hydrate(db, 'home');
  await registry.add({ ...input, parentSessionId: 'p', coordinatorSessionId: 'c', groups: ['x'] });
  await registry.add({ ...input, sessionId: 'b' });
  const list = registry.list();
  expect(registry.list()).toBe(list);
  expect(Object.isFrozen(list)).toBe(true);
  expect(Object.isFrozen(list[0]?.groups)).toBe(true);
  expect(registry.byCoordinator('c')).toEqual([list[0]]);
  expect(registry.byParent('p')).toEqual([list[0]]);
  db.update.mockRejectedValueOnce(new Error('offline'));
  await expect(registry.add(input)).rejects.toThrow('offline');
  expect(registry.list()).toBe(list);
  await registry.add({ ...input, workspaceId: 'new' });
  expect(registry.byParent('p')).toEqual([]);
  expect(registry.byWorkspace('w')).toEqual([list[1]]);
  expect(registry.get('b')).toBe(list[1]);
  expect(db.list).toHaveBeenCalledTimes(1);
  expect(db.get).not.toHaveBeenCalled();
  const reopened = createOpenSessionRegistry(path);
  await reopened.hydrate(db, 'home');
  expect(reopened.list()).toEqual(registry.list());
});
it('flushes merged fields at the original 100 ms deadline', async () => {
  vi.useFakeTimers();
  const { db, registry } = setup();
  await registry.hydrate(db, 'home');
  await registry.add(input);
  registry.patchSummary('a', { name: 'renamed' });
  await vi.advanceTimersByTimeAsync(99);
  registry.patchSummary('a', { summary: 'done' });
  expect(db.update).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(db.update).toHaveBeenCalledTimes(1);
  expect(registry.get('a')).toMatchObject({ name: 'renamed', summary: 'done', revision: 2 });
});
it('absorbs pending patches into critical writes and drops them on removal and reopen', async () => {
  const { db, registry } = setup();
  await registry.hydrate(db, 'home');
  await registry.add(input);
  const first = registry.get('a')!;
  registry.patchSummary('a', { name: 'changed' });
  await registry.add({ ...first, groups: ['group'] });
  expect(registry.get('a')?.name).toBe('changed');
  registry.patchSummary('a', { summary: 'late' });
  await registry.remove('a');
  await registry.add(input);
  await registry.drain();
  expect(registry.get('a')?.generation).not.toBe(first.generation);
  expect(registry.get('a')?.summary).toBeUndefined();
  expect(db.update).toHaveBeenCalledTimes(1);
});
it('reconciles conflicting revisions and never recreates deleted sessions during drain', async () => {
  const { db, registry, rows } = setup();
  await registry.hydrate(db, 'home');
  await registry.add(input);
  registry.patchSummary('a', { name: 'late' });
  rows.set('a', { ...rows.get('a')!, revision: 3, recovery: { ...input, name: 'authority' } });
  await registry.drain();
  expect(registry.get('a')?.name).toBe('authority');
  registry.patchSummary('a', { name: 'later' });
  rows.delete('a');
  await registry.drain();
  expect(registry.list()).toEqual([]);
  expect(db.create).toHaveBeenCalledTimes(1);
});
it('reports failures and stops retrying after three attempts', async () => {
  const { db, registry, onNotice } = setup();
  await registry.hydrate(db, 'home');
  await registry.add(input);
  db.update.mockRejectedValue(new Error('offline'));
  registry.patchSummary('a', { name: 'late' });
  await expect(registry.drain()).rejects.toThrow();
  expect(db.update).toHaveBeenCalledTimes(3);
  expect(onNotice).toHaveBeenCalledTimes(3);
  expect(registry.get('a')?.name).toBe(input.name);
});
it('publishes only after a callback-owned transaction commits', async () => {
  const { db, registry } = setup();
  await registry.hydrate(db, 'home');
  await registry.add(input, async (row) => {
    expect(registry.get('a')).toBeUndefined();
    return db.create(row);
  });
  const before = registry.get('a');
  await expect(registry.remove('a', async () => false)).rejects.toThrow();
  expect(registry.get('a')).toBe(before);
  await registry.remove('a', async (entry) => db.remove(entry.sessionId));
  expect(registry.list()).toEqual([]);
});
