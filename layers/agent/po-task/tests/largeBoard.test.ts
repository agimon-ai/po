import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createNodePlatform } from '@agimon-ai/po-host-node';
import { expect, it, vi } from 'vitest';

import { createTaskContextContribution } from '../src/services/contextContribution';
import { applyTaskMutation } from '../src/services/reducer';
import { taskProjectionCache } from '../src/services/taskProjection';
import { TaskStore } from '../src/services/taskStore';
import { TaskPersistence } from '../src/services/taskStore/sync';
import { createHeadlessTaskTool } from '../src/services/taskTool';
import { testPath } from './testPath';

it('reopens 1000 tasks and measures lock occupancy and prompt bytes without logging content', async ({ annotate }) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'po-board-'));
  const storePath = path.join(dir, 'tasks.json');
  const fileSystem = createNodePlatform().env(dir);
  const store = new TaskStore({ fileSystem, hostProcess: process, path: testPath, storePath });
  const acquire = TaskPersistence.prototype.acquireLock;
  const times: number[] = [];
  const spy = vi.spyOn(TaskPersistence.prototype, 'acquireLock').mockImplementation(async function (
    this: TaskPersistence,
  ) {
    const release = await acquire.call(this);
    const start = performance.now();
    return async () => {
      times.push(performance.now() - start);
      await release();
    };
  });
  try {
    const now = '2026-07-31T00:00:00.000Z';
    for (let batch = 0; batch < 10; batch++) {
      const tasks = Array.from({ length: 100 }, (_, i) => ({ subject: 'Fixture ' + (batch * 100 + i) }));
      await store.mutate((doc) => ({
        document: applyTaskMutation(doc, 'upsert', { tasks }, now).document,
        value: true,
      }));
    }
    const reopened = await new TaskStore({ fileSystem, hostProcess: process, path: testPath, storePath }).readAsync();
    expect(reopened.tasks).toHaveLength(1000);
    const project = taskProjectionCache();
    const snapshot = project(reopened);
    expect(snapshot.summary.total).toBe(1000);
    expect(snapshot.preview).toHaveLength(3);
    expect(project(reopened)).toBe(snapshot);
    const context = createTaskContextContribution(
      () => reopened.tasks,
      () => Date.parse(now),
    );
    const prompt = context.snapshot();
    expect(times).toHaveLength(10);
    expect(Buffer.byteLength(String(prompt))).toBeLessThan(1024);
    const reads: number[] = [],
      updates: number[] = [],
      reducers: number[] = [];
    times.length = 0;
    for (let i = 0; i < 23; i++) {
      const start = performance.now();
      const board = await store.readFresh();
      reads.push(performance.now() - start);
      expect(board.tasks).toHaveLength(1000);
      const deps = Array.from({ length: 20 }, (_, j) => 800 + j + (i % 2) * 20);
      const tasks = Array.from({ length: 100 }, (_, j) => ({
        id: 901 + j,
        addBlockedBy: deps,
        removeBlockedBy: deps.map((id) => id + (i % 2 ? -20 : 20)),
      }));
      const update = performance.now();
      const result = await store.mutate((doc) => {
        const before = performance.now();
        const { document } = applyTaskMutation(doc, 'upsert', { tasks }, now);
        reducers.push(performance.now() - before);
        return { document, value: true };
      });
      updates.push(performance.now() - update);
      expect(result.document.tasks.slice(-100).every((t) => t.blockedBy?.join() === deps.join())).toBe(true);
    }
    expect(times).toHaveLength(23);
    const stats = (values: number[]) => {
      const sorted = values.slice(3).sort((a, b) => a - b);
      return [(sorted[9] + sorted[10]) / 2, sorted[18]];
    };
    await annotate(
      JSON.stringify({
        readMs: stats(reads),
        updateMs: stats(updates),
        reduceMs: stats(reducers),
        lockMs: stats(times),
        locks: times.length,
        dependencies: 2000,
        promptBytes: Buffer.byteLength(String(prompt)),
      }),
      'metrics',
    );
  } finally {
    spy.mockRestore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 30000);

it('lists a 50-task board in frontier order within 2.5 KB, pages it, and never takes the write lock', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'po-board-'));
  const storePath = path.join(dir, 'tasks.json');
  const store = new TaskStore({
    fileSystem: createNodePlatform().env(dir),
    hostProcess: process,
    path: testPath,
    storePath,
  });
  const at = (i: number) => new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString();
  const completed = Array.from({ length: 40 }, (_, i) => ({
    id: i + 1,
    subject: 'Finished step ' + (i + 1),
    description: 'd'.repeat(1024),
    status: 'completed' as const,
    createdAt: at(i),
    updatedAt: at(i),
  }));
  const open = [
    { id: 41, subject: 'Working now', status: 'in_progress' as const },
    { id: 42, subject: 'Ready one', status: 'pending' as const },
    { id: 43, subject: 'Ready two', status: 'pending' as const },
    { id: 44, subject: 'Next after working', status: 'pending' as const, blockedBy: [41] },
    { id: 45, subject: 'Next after ready', status: 'pending' as const, blockedBy: [42] },
    { id: 46, subject: 'Deep one', status: 'pending' as const, blockedBy: [44] },
    { id: 47, subject: 'Deep two', status: 'pending' as const, blockedBy: [46] },
    { id: 48, subject: 'Deep three', status: 'pending' as const, blockedBy: [47] },
    { id: 49, subject: 'Deep four', status: 'pending' as const, blockedBy: [48] },
    { id: 50, subject: 'Deep five', status: 'pending' as const, blockedBy: [49] },
  ].map((task) => ({ ...task, description: 'o'.repeat(1024) }));
  fs.writeFileSync(storePath, JSON.stringify({ version: 1, rev: 1, nextId: 51, tasks: [...completed, ...open] }));
  const tool = createHeadlessTaskTool(store, undefined, 2000);
  const call = async (params: Record<string, unknown>) => {
    const result = await tool.execute('call', params as never, new AbortController().signal, undefined, {} as never);
    expect(result.isError).not.toBe(true);
    return result as { content: { text: string }[]; details: Record<string, unknown> & { tasks: { id: number }[] } };
  };
  const lock = vi.spyOn(TaskPersistence.prototype, 'acquireLock');
  try {
    const first = await call({ action: 'list' });
    const payload = Buffer.byteLength(first.content[0]!.text) + Buffer.byteLength(JSON.stringify(first.details));
    expect(payload).toBeLessThanOrEqual(2560);
    expect(first.details.tasks.map((t) => t.id)).toEqual([41, 42, 43, 44, 45, 46, 47, 48, 49, 50]);
    expect(first.details).toMatchObject({ total: 10, completedHidden: 40, omitted: 0 });
    expect(first.content[0]!.text).toContain('Showing 1-10 of 10 open (40 completed hidden');
    expect(first.content[0]!.text).toContain('#42 Ready one [ready]');
    expect(first.content[0]!.text).toContain('#44 Next after working [next]');
    expect(first.content[0]!.text).toContain('#46 Deep one [blocked by #44]');

    const seen: number[] = [];
    let page = await call({ action: 'list', limit: 4 });
    seen.push(...page.details.tasks.map((t) => t.id));
    while (typeof page.details.continuation === 'string') {
      page = await call({ action: 'list', limit: 4, continuation: page.details.continuation });
      expect(page.details.refreshed).toBeUndefined();
      seen.push(...page.details.tasks.map((t) => t.id));
    }
    expect(seen).toEqual([41, 42, 43, 44, 45, 46, 47, 48, 49, 50]);
    const resized = await call({ action: 'list', limit: 3, continuation: 'stale:2' });
    expect(resized.details).toMatchObject({ page: 1, refreshed: true });

    const history = await call({ action: 'list', status: 'completed', limit: 5 });
    expect(history.details.tasks.map((t) => t.id)).toEqual([40, 39, 38, 37, 36]);
    const mixed = await call({ action: 'list', includeCompleted: true, limit: 50 });
    expect(mixed.details.tasks.map((t) => t.id).slice(9, 12)).toEqual([50, 40, 39]);
    expect(mixed.details.completedHidden).toBe(0);
    expect(lock).not.toHaveBeenCalled();
  } finally {
    lock.mockRestore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
