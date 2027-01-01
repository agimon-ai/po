import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, expect, it, vi } from 'vitest';

import type { TaskStatus } from '../src/models/task';
import { applyTaskMutation } from '../src/services/reducer';
import { TaskStore } from '../src/services/taskStore';
import { TaskPersistence } from '../src/services/taskStore/sync.edge';
import { testPath } from './testPath';

vi.mock('../src/services/taskStore/sync', () => import('../src/services/taskStore/sync.edge'));
vi.mock('../src/services/paths', () => import('../src/services/paths/index.edge'));

const directories: string[] = [];
afterEach(async () => {
  for (const p of directories.splice(0)) await fs.rm(p, { recursive: true, force: true });
});

it('persists edge task CRUD, isolates sessions and serializes multiple store readers', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'po-task-edge-'));
  directories.push(home);
  const fileSystem = createNodePlatform().env(home);
  const options = { path: testPath, cwd: home, env: { HOME: home }, fileSystem };
  const open = (session: string) => {
    const store = new TaskStore(options);
    store.configureSession(session);
    return store;
  };
  const first = open('first');
  const secondReader = open('first');
  const otherSession = open('other');
  const write = (store: TaskStore, tasks: { id?: number; subject?: string; status?: TaskStatus }[]) =>
    store.mutate((document) => {
      const result = applyTaskMutation(document, 'upsert', { tasks });
      return { document: result.document, value: result.op };
    });
  expect((await first.readAsync()).tasks).toEqual([]);
  await Promise.all(
    Array.from({ length: 10 }, (_, i) => write(i % 2 ? first : secondReader, [{ subject: `Task ${i}` }])),
  );
  const reopened = open('first');
  expect((await reopened.readAsync()).tasks).toHaveLength(10);
  expect((await otherSession.readAsync()).tasks).toEqual([]);
  await write(reopened, [{ id: 1, status: 'in_progress' }]);
  await write(reopened, [{ id: 1, status: 'completed' }]);
  const firstCommit = await open('first').readAsync();
  const event = firstCommit.completionEvents![0]!;
  expect(firstCommit.tasks.find((t) => t.id === 1)).toMatchObject({
    status: 'completed',
    completedAt: event.occurredAt,
    completionTransitionId: event.transitionId,
  });
  expect(event).toMatchObject({ sessionId: 'first', kind: 'task_completed', taskId: 1 });
  await write(secondReader, [{ id: 1, status: 'pending' }]);
  await Promise.all([first, reopened].map((store) => write(store, [{ id: 1, status: 'completed' }])));
  const result = await reopened.mutate((document) => {
    const next = applyTaskMutation(document, 'delete', { id: 1 });
    return { document: next.document, value: next.op };
  });
  expect(result.document.tasks.find((t) => t.id === 1)?.status).toBe('deleted');
  expect((await open('first').readAsync()).completionEvents).toEqual([
    event,
    expect.objectContaining({ kind: 'task_reopened', transitionId: event.transitionId }),
    expect.objectContaining({ kind: 'task_completed', transitionId: expect.not.stringMatching(event.transitionId) }),
  ]);
  expect((await open('other').readAsync()).tasks).toEqual([]);
});

it('persists hosted notices privately, recovers interrupted publication and serializes competing drains', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'po-task-edge-'));
  directories.push(home);
  const fileSystem = createNodePlatform().env(home);
  const storePath = path.join(home, 'tasks.json');
  const open = () => new TaskStore({ path: testPath, storePath, fileSystem });
  const notice = (requestId: string) => ({
    requestId,
    sessionId: 'parent',
    customType: 'po-task-notify',
    content: 'body ' + requestId,
    display: true,
  });
  const publish = (id: string) => open().mutate((document) => ({ document, value: null, transcript: notice(id) }));
  await publish('first');
  const rename = fileSystem.renameFile.bind(fileSystem);
  const spy = vi.spyOn(fileSystem, 'renameFile').mockImplementation(async (from, to, ctx) => {
    if (to === storePath) throw new Error('interrupted publication');
    return rename(from, to, ctx);
  });
  await expect(publish('aborted')).rejects.toThrow('interrupted publication');
  spy.mockRestore();
  expect(await open().peekTranscript()).toMatchObject({ ...notice('first'), count: 1 });
  const { document } = await publish('second');
  expect(document).not.toHaveProperty('transcriptQueue');
  expect(await open().readAsync()).toEqual(document);
  await Promise.all([open().ackTranscript('first'), open().ackTranscript('first')]);
  expect(await open().peekTranscript()).toMatchObject({ ...notice('second'), count: 1 });
  const remove = fileSystem.remove.bind(fileSystem);
  const blocked = vi.spyOn(fileSystem, 'remove').mockImplementation(async (target, options, ctx) => {
    if (target.endsWith('.2')) throw new Error('reclaim failed');
    return remove(target, options, ctx);
  });
  await expect(open().ackTranscript('second')).rejects.toThrow('reclaim failed');
  blocked.mockRestore();
  expect(await open().peekTranscript()).toBeUndefined();
  expect((await fs.readdir(home)).filter((name) => name.startsWith('tasks.json.transcript.'))).toEqual([]);
  expect(JSON.parse(await fs.readFile(storePath, 'utf8'))).toEqual(document);
});

it('refuses edge persistence without the owning filesystem', () => {
  expect(() => new TaskStore({ path: testPath, cwd: '/', env: {} })).toThrow('requires the session filesystem');
});

it('moves a corrupt edge store aside before the next write', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'po-task-edge-'));
  directories.push(home);
  const storePath = path.join(home, 'tasks.json');
  await fs.writeFile(storePath, '{', 'utf8');
  const store = new TaskStore({ path: testPath, storePath, fileSystem: createNodePlatform().env(home) });

  await store.mutate((document) => {
    const result = applyTaskMutation(document, 'upsert', { tasks: [{ subject: 'fresh' }] });
    return { document: result.document, value: result.op };
  });

  const backups = (await fs.readdir(home)).filter((name) => name.startsWith('tasks.json.corrupt.'));
  expect(backups).toHaveLength(1);
  expect(await fs.readFile(path.join(home, backups[0] ?? ''), 'utf8')).toBe('{');
  expect((await store.readAsync()).tasks.map((task) => task.subject)).toEqual(['fresh']);
});

it('cancels an aborted edge lock waiter without corrupting ownership or later waiters', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'po-task-edge-'));
  directories.push(home);
  const storePath = path.join(home, 'tasks.json');
  const persistence = new TaskPersistence(
    { path: testPath, storePath, fileSystem: createNodePlatform().env(home) },
    () => storePath,
  );
  const releaseFirst = await persistence.acquireLock();
  const controller = new AbortController();
  const reason = new Error('edge waiter aborted');
  const cancelled = persistence.acquireLock(controller.signal);
  const next = persistence.acquireLock();

  controller.abort(reason);
  await expect(cancelled).rejects.toBe(reason);

  await releaseFirst();
  await releaseFirst();
  const releaseNext = await next;
  await releaseNext();
});
