import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { PoCodemodeRun } from '@agimon-ai/po-core/codemode';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createTaskNamespace } from '../src/services/taskNamespace';
import { TaskStore } from '../src/services/taskStore';
import { runTaskAction } from '../src/services/taskTool';
import { testPath } from './testPath';

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function fixture() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'task-namespace-fork-'));
  directories.push(directory);
  const store = new TaskStore({
    fileSystem: createNodePlatform().env(directory),
    hostProcess: process,
    path: testPath,
    storePath: path.join(directory, 'tasks.json'),
  });
  const controller = new AbortController();
  const cleanups: Array<() => void | Promise<void>> = [];
  const run = {
    sessionId: 'session',
    caller: 'fork-readonly',
    signal: controller.signal,
    onDispose: (cleanup: () => void | Promise<void>) => {
      cleanups.push(cleanup);
    },
  } as unknown as PoCodemodeRun;
  const assertAvailable = vi.fn();
  const namespace = createTaskNamespace({
    store,
    manager: undefined,
    maxTasks: 15,
    sessionId: run.sessionId,
    assertAvailable,
    profileKey: () => 'default:hash',
  });
  const members = namespace.bind(run);
  return { store, controller, cleanups, run, assertAvailable, namespace, members };
}

describe('tasks namespace fork-readonly projection', () => {
  it('binds only audited read members and omits all write members', async () => {
    const { store, members } = fixture();
    await runTaskAction(
      store,
      undefined,
      15,
      {
        action: 'upsert',
        tasks: [{ subject: 'Inspect backlog', description: 'Check open work' }],
      },
      undefined,
      undefined,
      undefined,
      'main',
    );

    expect(Object.keys(members).sort()).toEqual(['active', 'get', 'list', 'reviewStanding', 'search', 'snapshot']);
    for (const blocked of ['upsert', 'delete', 'clear', 'assign', 'cancel']) {
      expect(members[blocked]).toBeUndefined();
    }

    const parentPageSpy = vi.spyOn(store.activePages, 'page');
    const snapshot = await (members.snapshot as () => Promise<{ tasks: Array<{ id: number; subject: string }> }>)();
    expect(snapshot.tasks).toHaveLength(1);
    snapshot.tasks[0]!.subject = 'Mutated';

    const fetched = await (members.get as (id: number) => Promise<{ id: number; subject: string }>)(1);
    expect(fetched.subject).toBe('Inspect backlog');

    const listed = await (members.list as () => Promise<{ action: string; tasks: unknown[] }>)();
    expect(listed.action).toBe('list');
    expect(listed.tasks).toHaveLength(1);

    const active = await (members.active as () => Promise<{ action: string; tasks: unknown[] }>)();
    expect(active.action).toBe('active');
    expect(active.tasks).toHaveLength(1);

    // Isolated ActivePages keeps parent pagination cache untouched.
    expect(parentPageSpy).not.toHaveBeenCalled();

    const searched = await (members.search as (filter: { date: string }) => Promise<{ action: string }>)({
      date: new Date().toISOString().slice(0, 10),
    });
    expect(searched.action).toBe('search');

    const standing = await (members.reviewStanding as () => Promise<{ action: string; total: number }>)();
    expect(standing.action).toBe('reviewStanding');
    expect(standing.total).toBe(0);
  });

  it('rejects mutations in runTaskAction for fork-readonly callers', async () => {
    const { store } = fixture();
    for (const rawParams of [
      { action: 'upsert', tasks: [{ subject: 'Nope' }] },
      { action: 'delete', id: 1 },
      { action: 'clear' },
      { action: 'assign', assignments: [{ id: 1, agent: 'worker' }] },
      { action: 'cancel', id: 1 },
    ]) {
      const result = await runTaskAction(
        store,
        undefined,
        15,
        rawParams,
        undefined,
        undefined,
        undefined,
        'fork-readonly',
      );
      expect(result.isError).toBe(true);
      expect((result.details as { code?: string } | undefined)?.code).toBe('write_forbidden');
    }
  });

  it('fails closed after disposal or abort', async () => {
    const { members, cleanups } = fixture();
    for (const cleanup of cleanups) await cleanup();
    await expect((members.snapshot as () => Promise<unknown>)()).rejects.toThrow('disposed');

    const second = fixture();
    second.controller.abort(new Error('Revoked'));
    await expect((second.members.list as () => Promise<unknown>)()).rejects.toThrow('Revoked');
  });
});
