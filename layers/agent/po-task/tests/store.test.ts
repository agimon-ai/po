import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Effect, Exit } from 'effect';
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';

import { TASK_EVENT, type TaskErrorSink, type TaskEventSink } from '../src/exports/logSinkTelemetry';
import {
  ERR_ORPHANED_BY_RESTART,
  ERR_ORPHANED_BY_SESSION,
  reconcileOrphanedDelegations,
} from '../src/exports/storeReconcile';
import { applyTaskMutation, isCommittingOp, type Op, singleItemOutcome } from '../src/exports/storeReducer';
import { TaskStore } from '../src/exports/storeTaskStore';
import { emptyDocument, type Task, type TaskDocument } from '../src/exports/storeTypes';
import { projectTasks } from '../src/services/taskProjection';
import { RETENTION_MS } from '../src/services/taskStore/completions';
import { TaskPersistence } from '../src/services/taskStore/sync';
import { testPath } from './testPath';

const NOW = '2026-07-31T00:00:00.000Z';
const DEAD_PID = 2 ** 30;

let directory: string;
const platform = createNodePlatform();
let persistence: {
  fileSystem: ReturnType<typeof platform.env>;
  hostProcess: typeof process;
  invocation: { runExit: typeof Effect.runPromiseExit };
};
let storePath: string;

function makeReport(): { error: Mock<TaskErrorSink>; warn: Mock<TaskErrorSink>; event: Mock<TaskEventSink> } {
  return { error: vi.fn(), warn: vi.fn(), event: vi.fn() };
}

function delegatedDocument(state: 'running' | 'requested', pid: number): TaskDocument {
  return {
    ...emptyDocument(),
    tasks: [
      {
        id: 1,
        subject: 'orphan',
        status: 'in_progress',
        delegation: { requestId: 'r1', agent: 'reviewer', state, pid },
      },
    ],
  };
}

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-task-'));
  persistence = {
    fileSystem: platform.env(directory),
    hostProcess: process,
    invocation: { runExit: Effect.runPromiseExit },
  };
  storePath = path.join(directory, 'tasks.json');
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(directory, { recursive: true, force: true });
});

function createTask(store: TaskStore, subject: string): Promise<unknown> {
  return store.mutate((document) => {
    const result = applyTaskMutation(document, 'upsert', { tasks: [{ subject }] });
    return { document: result.document, value: result.op };
  });
}

function createTasks(store: TaskStore, subjects: string[]): Promise<unknown> {
  return store.mutate((document) => {
    const result = applyTaskMutation(document, 'upsert', { tasks: subjects.map((subject) => ({ subject })) });
    return { document: result.document, value: result.op };
  });
}

describe('durable Task transcript copies', () => {
  const notice = (requestId: string) => ({
    requestId,
    conversationId: 'chat',
    sessionId: 'parent',
    customType: 'po-task-notify',
    content: 'Exact body\n' + requestId,
    display: true,
  });
  const open = () => new TaskStore({ ...persistence, path: testPath, storePath });
  const publish = (store: TaskStore, id: string) =>
    store.mutate((document) => ({ document, value: null, transcript: notice(id) }));
  const records = () => fs.readdirSync(directory).filter((name) => name.startsWith('tasks.json.transcript.'));

  it('does not create a directory or lock on an empty session open', async () => {
    storePath = path.join(directory, 'unopened', 'tasks.json');
    expect(await open().peekTranscript()).toBeUndefined();
    expect(fs.readdirSync(directory)).toEqual([]);
  });

  it('commits the claim and exact copy together, keeps private metadata out of snapshots and suppresses re-publication', async () => {
    const store = open();
    const listener = vi.fn();
    store.onExternalChange(listener);
    const change = async (delivery: 'pending' | 'uncertain' | 'admitted', subject: string) =>
      store.mutate((document) => ({
        document: {
          ...document,
          tasks: [
            {
              id: 1,
              subject,
              status: 'completed',
              delegation: { state: 'completed', agent: 'child', requestId: 'r1', delivery },
            },
          ],
        },
        transcript: delivery === 'uncertain' ? { ...notice('r1'), content: subject } : undefined,
        value: null,
      }));
    await change('pending', 'original');
    const committed = await change('uncertain', 'original');
    expect(listener).toHaveBeenLastCalledWith(committed.document);
    expect(store.snapshot).toEqual(committed.document);
    expect(await open().readAsync()).toEqual(committed.document);
    expect(committed.document).not.toHaveProperty('transcriptQueue');
    expect(committed.document.tasks[0]).not.toHaveProperty('transcriptPublished');
    expect(store.transcriptCount).toBe(1);
    await change('pending', 'edited');
    expect(await store.peekTranscript()).toMatchObject({ ...notice('r1'), content: 'original', count: 1 });
    await store.ackTranscript('r1');
    expect(store.transcriptCount).toBe(0);
    expect(listener).toHaveBeenCalledTimes(3);
    await change('uncertain', 'edited');
    await change('admitted', 'edited');
    expect(await open().peekTranscript()).toBeUndefined();
    expect(records()).toHaveLength(0);
    expect(JSON.parse(fs.readFileSync(storePath, 'utf8'))).toEqual(store.snapshot);
  });

  it('keeps a thousand pending copies off the task document and reads only the FIFO head', async () => {
    const writer = open();
    const checkpoints = new Set([63, 64, 65, 66, 100, 1000]);
    for (let i = 1; i <= 1000; i++) {
      await publish(writer, String(i));
      if (checkpoints.has(i)) {
        const raw = fs.readFileSync(storePath, 'utf8');
        expect(JSON.parse(raw).transcriptQueue).toEqual({ id: expect.any(String), head: 1, tail: i });
        expect(raw).not.toContain('Exact body');
        expect(writer.transcriptCount).toBe(i);
      }
    }
    expect(records()).toHaveLength(1000);
    const reader = open();
    const reads = vi.spyOn(persistence.fileSystem, 'readTextFile');
    expect(await reader.peekTranscript()).toMatchObject({ ...notice('1'), count: 1000 });
    expect(
      reads.mock.calls.filter(([target]) => typeof target === 'string' && target.includes('.transcript.')),
    ).toHaveLength(1);
    reads.mockRestore();
    for (let i = 1; i <= 1000; i++) {
      const head = await reader.peekTranscript();
      expect(head).toMatchObject({ ...notice(String(i)), count: 1001 - i });
      await reader.ackTranscript(String(i));
    }
    expect(await open().peekTranscript()).toBeUndefined();
    expect(fs.readdirSync(directory)).toEqual(['tasks.json']);
  }, 30000);

  it('survives replacement, independent readers, repeated acknowledgments and a crash before confirmation', async () => {
    const first = open();
    await publish(first, 'a');
    await createTask(first, 'unrelated');
    await publish(open(), 'b');
    await first.mutate((document) => ({ document: { ...document, tasks: [] }, value: null }));
    const committed = first.snapshot;
    const [a, b] = await Promise.all([first.peekTranscript(), open().peekTranscript()]);
    expect(a).toMatchObject({ ...notice('a'), count: 2 });
    expect(a).toEqual(b);
    await Promise.all([first.ackTranscript('a'), open().ackTranscript('a')]);
    expect(await open().peekTranscript()).toMatchObject({ ...notice('b'), count: 1 });
    expect(records()).toHaveLength(1);
    await open().ackTranscript('b');
    expect(records()).toHaveLength(0);
    expect(JSON.parse(fs.readFileSync(storePath, 'utf8'))).toEqual(committed);
  });

  it('reuses the unpublished first slot after failure without replaying or leaking an orphan', async () => {
    await createTask(open(), 'pending');
    const rename = persistence.fileSystem.renameFile.bind(persistence.fileSystem);
    const spy = vi.spyOn(persistence.fileSystem, 'renameFile').mockImplementation(async (from, to, context) => {
      if (to === storePath) throw new Error('interrupted');
      return rename(from, to, context);
    });
    await expect(publish(open(), 'lost')).rejects.toThrow('interrupted');
    spy.mockRestore();
    expect(await open().peekTranscript()).toBeUndefined();
    await publish(open(), 'retry');
    expect(await open().peekTranscript()).toMatchObject({ ...notice('retry'), count: 1 });
    await open().ackTranscript('retry');
    expect(fs.readdirSync(directory)).toEqual(['tasks.json']);
  });

  it.each(['sidecar', 'document'])('ignores uncommitted notices after a failed %s rename', async (stage) => {
    const store = open();
    await publish(store, 'first');
    const before = fs.readFileSync(storePath, 'utf8');
    const rename = persistence.fileSystem.renameFile.bind(persistence.fileSystem);
    const spy = vi.spyOn(persistence.fileSystem, 'renameFile').mockImplementation(async (from, to, context) => {
      if ((to === storePath) === (stage === 'document')) throw new Error('disk full');
      return rename(from, to, context);
    });
    await expect(publish(store, 'aborted')).rejects.toThrow('disk full');
    spy.mockRestore();
    expect(fs.readFileSync(storePath, 'utf8')).toBe(before);
    expect(await open().peekTranscript()).toMatchObject({ ...notice('first'), count: 1 });
    await publish(open(), 'retry');
    await open().ackTranscript('first');
    expect(await open().peekTranscript()).toMatchObject({ ...notice('retry'), count: 1 });
    await open().ackTranscript('retry');
    expect(records()).toHaveLength(0);
  });

  it('does not log or discard corrupt notices and refuses to overwrite invalid queue state', async () => {
    const store = open();
    await publish(store, 'private');
    const file = path.join(directory, records()[0]);
    const original = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(file, original.replace('Exact body', 'malformed private output'));
    await expect(store.peekTranscript()).rejects.toThrow(/^Unreadable Task transcript record$/);
    await expect(store.ackTranscript('private')).rejects.toThrow(/^Unreadable Task transcript record$/);
    expect(records()).toHaveLength(1);
    const raw = JSON.parse(fs.readFileSync(storePath, 'utf8'));
    raw.transcriptQueue.head = 99;
    fs.writeFileSync(storePath, JSON.stringify(raw));
    await expect(createTask(open(), 'unsafe')).rejects.toThrow('Invalid Task transcript queue');
    expect(JSON.parse(fs.readFileSync(storePath, 'utf8'))).toEqual(raw);
  });

  it('retries cleanup after the durable acknowledgment, without presenting the notice again', async () => {
    await publish(open(), 'a');
    const remove = persistence.fileSystem.remove.bind(persistence.fileSystem);
    const spy = vi.spyOn(persistence.fileSystem, 'remove').mockImplementation(async (target, options, context) => {
      if (String(target).includes('.transcript.')) throw new Error('interrupted reclaim');
      return remove(target, options, context);
    });
    await expect(open().ackTranscript('a')).rejects.toThrow('interrupted reclaim');
    spy.mockRestore();
    const reopened = open();
    await reopened.readAsync();
    expect(reopened.transcriptCount).toBeUndefined();
    expect(records()).toHaveLength(1);
    expect(await open().peekTranscript()).toBeUndefined();
    expect(records()).toHaveLength(0);
    expect(JSON.parse(fs.readFileSync(storePath, 'utf8'))).not.toHaveProperty('transcriptQueue');
  });

  it('fences acknowledgments racing a session rebind', async () => {
    const store = open();
    await publish(store, 'same');
    const oldPath = storePath;
    storePath = path.join(directory, 'other.json');
    await publish(open(), 'same');
    const pending = store.ackTranscript('same');
    store.storePath = storePath;
    await pending;
    expect(await open().peekTranscript()).toMatchObject(notice('same'));
    expect(await new TaskStore({ ...persistence, path: testPath, storePath: oldPath }).peekTranscript()).toMatchObject(
      notice('same'),
    );
  });
});

describe('TaskStore', () => {
  it('starts empty when the file does not exist', async () => {
    const store = new TaskStore({ ...persistence, path: testPath, storePath });

    expect(await store.readAsync()).toEqual(emptyDocument());
  });

  it('reads the initial document asynchronously', async () => {
    fs.writeFileSync(storePath, JSON.stringify({ ...emptyDocument(), rev: 3 }), 'utf8');
    const store = new TaskStore({ ...persistence, path: testPath, storePath });

    await expect(store.readAsync()).resolves.toMatchObject({ rev: 3 });
  });

  it.each(['malformed', 'unreadable'])('keeps %s reads fail-open when diagnostics throw', async (failure) => {
    const report = makeReport();
    fs.writeFileSync(storePath, JSON.stringify({ ...emptyDocument(), rev: 3 }), 'utf8');
    const store = new TaskStore({ ...persistence, path: testPath, storePath, report });
    await store.readAsync();
    if (failure === 'malformed') fs.writeFileSync(storePath, '{', 'utf8');
    else {
      fs.unlinkSync(storePath);
      fs.mkdirSync(storePath);
    }
    const onReadError = vi.fn(() => {
      throw new Error('diagnostic failed');
    });

    await expect(store.readAsync(() => true, onReadError)).resolves.toEqual(emptyDocument());
    expect(store.snapshot).toEqual(emptyDocument());
    expect(store.transcriptCount).toBeUndefined();
    expect(onReadError).toHaveBeenCalledOnce();
    expect(report.error).toHaveBeenCalledWith(TASK_EVENT.storeReadFailed, expect.anything(), expect.anything());
    if (failure === 'malformed') expect(fs.readFileSync(storePath, 'utf8')).toBe('{');
    else expect(fs.statSync(storePath).isDirectory()).toBe(true);
    store.dispose();
  });

  it('does not publish an asynchronous read after its session becomes stale', async () => {
    fs.writeFileSync(storePath, JSON.stringify({ ...emptyDocument(), rev: 3 }), 'utf8');
    const store = new TaskStore({ ...persistence, path: testPath, storePath });

    await expect(store.readAsync(() => false)).resolves.toMatchObject({ rev: 3 });

    expect(store.snapshot).toEqual(emptyDocument());
  });

  it('persists mutations and bumps rev on each commit', async () => {
    const store = new TaskStore({ ...persistence, path: testPath, storePath });

    await createTask(store, 'first');
    await createTask(store, 'second');

    const persisted = JSON.parse(fs.readFileSync(storePath, 'utf8')) as TaskDocument;
    expect(persisted.tasks.map((task) => task.subject)).toEqual(['first', 'second']);
    expect(persisted.rev).toBe(2);
    store.dispose();
  });

  it('bounds only unreferenced tombstones on commit, retaining newest history and stable ids', async () => {
    const tombstones: Task[] = Array.from({ length: 60 }, (_, index) => ({
      id: index + 1,
      subject: `deleted-${index}`,
      status: 'deleted',
      updatedAt: new Date(Date.UTC(2026, 0, 60 - index)).toISOString(),
    }));
    const protectedTasks: Task[] = [
      { id: 61, subject: 'referenced', status: 'deleted' },
      { id: 62, subject: 'live', status: 'deleted', delegation: { requestId: 'r', agent: 'a', state: 'running' } },
      { id: 63, subject: 'pending', status: 'pending', blockedBy: [61, 69] },
      { id: 64, subject: 'recoverable', status: 'failed' },
      { id: 65, subject: 'completed', status: 'completed' },
      { id: 66, subject: 'in progress', status: 'in_progress' },
      { id: 68, subject: 'referenced by a tombstone', status: 'deleted' },
      { id: 69, subject: 'referencing tombstone', status: 'deleted', blockedBy: [68] },
    ];
    const original: TaskDocument = { ...emptyDocument(), nextId: 1000, tasks: [...tombstones, ...protectedTasks] };
    fs.writeFileSync(storePath, JSON.stringify(original));
    const store = new TaskStore({ ...persistence, path: testPath, storePath });
    const listener = vi.fn();
    store.onExternalChange(listener);

    expect(await store.readAsync()).toEqual(original);
    await store.mutate((document) => ({ value: document.tasks.length }));
    expect(JSON.parse(fs.readFileSync(storePath, 'utf8'))).toEqual(original);
    await store.mutate((document) => ({ document, value: undefined }));

    const persisted = JSON.parse(fs.readFileSync(storePath, 'utf8')) as TaskDocument;
    expect(persisted.tasks).toEqual([...tombstones.slice(0, 50), ...protectedTasks]);
    expect(persisted.nextId).toBe(1000);
    expect(persisted.rev).toBe(1);
    expect(listener).toHaveBeenCalledExactlyOnceWith(persisted);
    await createTask(new TaskStore({ ...persistence, path: testPath, storePath }), 'next');
    expect((await store.readAsync()).tasks.at(-1)?.id).toBe(1000);
  });

  it('keeps the highest ids when deleted history has equal or missing timestamps', async () => {
    const tasks: Task[] = Array.from({ length: 51 }, (_, index) => ({
      id: index + 1,
      subject: 'deleted',
      status: 'deleted',
    }));
    fs.writeFileSync(storePath, JSON.stringify({ ...emptyDocument(), nextId: 52, tasks }));
    const store = new TaskStore({ ...persistence, path: testPath, storePath });

    await store.mutate((document) => ({ document, value: undefined }));

    expect(store.snapshot.tasks).toEqual(tasks.slice(1));
    expect(store.snapshot.nextId).toBe(52);
  });

  it('notifies local listeners with the durable snapshot only on commits', async () => {
    const listener = vi.fn();
    const store = new TaskStore({ ...persistence, path: testPath, storePath });
    store.onExternalChange(listener);

    await createTask(store, 'first');
    await store.mutate((document) => ({ value: document.tasks.length }));

    expect(listener).toHaveBeenCalledOnce();
    expect(listener.mock.calls[0]?.[0]).toMatchObject({
      rev: 1,
      tasks: [expect.objectContaining({ subject: 'first' })],
    });
  });

  it('commits a whole batch as one write', async () => {
    const store = new TaskStore({ ...persistence, path: testPath, storePath });

    await createTasks(
      store,
      Array.from({ length: 8 }, (_, index) => `task-${index}`),
    );

    // One call, one commit: the overlay's external-change poll keys off `rev`,
    // so a batch must not wake every sibling session eight times.
    const persisted = JSON.parse(fs.readFileSync(storePath, 'utf8')) as TaskDocument;
    expect(persisted.rev).toBe(1);
    expect(new Set(persisted.tasks.map((task) => task.id)).size).toBe(8);
    expect(persisted.nextId).toBe(9);
    store.dispose();
  });

  it('does not bump rev for read-only mutations', async () => {
    const store = new TaskStore({ ...persistence, path: testPath, storePath });
    await createTask(store, 'first');

    await store.mutate((document) => ({ value: document.tasks.length }));

    expect((await store.readAsync()).rev).toBe(1);
    store.dispose();
  });

  it('makes concurrent writers serialize instead of clobbering', async () => {
    const writers = Array.from({ length: 8 }, (_, index) => {
      const store = new TaskStore({ ...persistence, path: testPath, storePath });
      return createTask(store, `task-${index}`);
    });

    await Promise.all(writers);

    const persisted = await new TaskStore({ ...persistence, path: testPath, storePath }).readAsync();
    expect(persisted.tasks).toHaveLength(8);
    expect(new Set(persisted.tasks.map((task) => task.id)).size).toBe(8);
  });

  it('recovers from a corrupt file rather than throwing', async () => {
    fs.writeFileSync(storePath, '{ this is not json', 'utf8');
    const store = new TaskStore({ ...persistence, path: testPath, storePath });

    expect((await store.readAsync()).tasks).toEqual([]);
  });

  it.each([
    ['invalid JSON', '{ this is not json'],
    ['a non-document shape', JSON.stringify({ tasks: 'nope' })],
  ])('moves a store holding %s aside before the next write', async (_label, content) => {
    fs.writeFileSync(storePath, content, 'utf8');
    const report = makeReport();
    const store = new TaskStore({ ...persistence, path: testPath, storePath, report });

    await createTask(store, 'fresh');

    const backups = fs.readdirSync(directory).filter((name) => name.startsWith('tasks.json.corrupt.'));
    expect(backups).toHaveLength(1);
    expect(fs.readFileSync(path.join(directory, backups[0] ?? ''), 'utf8')).toBe(content);
    expect(report.error).toHaveBeenCalledWith(TASK_EVENT.storeQuarantined, expect.any(Error), {
      'store.path': storePath,
      'store.backup_path': path.join(directory, backups[0] ?? ''),
    });
    expect((await store.readAsync()).tasks.map((task) => task.subject)).toEqual(['fresh']);
  });

  it('keeps rev and ids moving forward after quarantine', async () => {
    const store = new TaskStore({ ...persistence, path: testPath, storePath });
    await createTasks(store, ['a', 'b']);
    fs.writeFileSync(storePath, '{', 'utf8');

    await createTask(store, 'c');

    expect(store.snapshot).toMatchObject({ rev: 2, tasks: [expect.objectContaining({ id: 3 })] });
  });

  it('throws on an unreadable store instead of overwriting or renaming it', async () => {
    fs.mkdirSync(storePath);
    const store = new TaskStore({ ...persistence, path: testPath, storePath, report: makeReport() });

    await expect(createTask(store, 'x')).rejects.toThrow();

    expect(fs.statSync(storePath).isDirectory()).toBe(true);
    expect(fs.readdirSync(directory).some((name) => name.includes('.corrupt.'))).toBe(false);
  });

  it('writes through unique temp files', async () => {
    const rename = vi.spyOn(persistence.fileSystem, 'renameFile');
    await createTask(new TaskStore({ ...persistence, path: testPath, storePath }), 'a');

    expect(String(rename.mock.calls[0]?.[0])).toMatch(
      new RegExp(`tasks\\.json\\.tmp\\.${process.pid}\\.[0-9a-f-]{36}$`),
    );
  });

  it('repairs nextId when it trails the highest existing id', async () => {
    fs.writeFileSync(
      storePath,
      JSON.stringify({ version: 1, rev: 3, nextId: 1, tasks: [{ id: 7, subject: 'a', status: 'pending' }] }),
      'utf8',
    );
    const store = new TaskStore({ ...persistence, path: testPath, storePath });

    expect((await store.readAsync()).nextId).toBe(8);
  });

  it('normalizes duplicate task ids to the newest snapshot', async () => {
    fs.writeFileSync(
      storePath,
      JSON.stringify({
        version: 1,
        rev: 3,
        nextId: 2,
        tasks: [
          { id: 1, subject: 'stale', status: 'pending', updatedAt: '2026-08-18T10:22:00.000Z' },
          { id: 1, subject: 'current', status: 'in_progress', updatedAt: '2026-08-18T10:23:00.000Z' },
        ],
      }),
      'utf8',
    );
    const store = new TaskStore({ ...persistence, path: testPath, storePath });

    expect((await store.readAsync()).tasks).toEqual([
      expect.objectContaining({ id: 1, subject: 'current', status: 'in_progress' }),
    ]);
  });

  it('breaks a lock left behind by a dead process', async () => {
    fs.mkdirSync(path.dirname(storePath), { recursive: true });
    fs.writeFileSync(`${storePath}.lock`, JSON.stringify({ pid: DEAD_PID, time: Date.now() }), 'utf8');
    const store = new TaskStore({ ...persistence, path: testPath, storePath });

    await createTask(store, 'first');

    expect((await store.readAsync()).tasks).toHaveLength(1);
    store.dispose();
  });

  it('fails with storeLockTimeout on a lock that never clears instead of writing lock-free', async () => {
    fs.mkdirSync(path.dirname(storePath), { recursive: true });
    fs.writeFileSync(`${storePath}.lock`, JSON.stringify({ pid: DEAD_PID, time: Date.now() }), 'utf8');
    // The holder looks dead, so every pass tries to break the lock. Removing it
    // never succeeds here, which is the shape that used to spin without bound.
    vi.spyOn(persistence.fileSystem, 'remove').mockResolvedValue({ ok: true, value: undefined });
    const report = makeReport();
    const store = new TaskStore({ ...persistence, path: testPath, storePath, lockTimeoutMs: 100, report });

    await expect(createTask(store, 'first')).rejects.toThrow(/lock still held/);

    expect(report.warn).toHaveBeenCalledWith(TASK_EVENT.storeLockTimeout, expect.any(Error), expect.anything());
    expect(fs.existsSync(storePath)).toBe(false);
    store.dispose();
  });

  it('does not steal an expired lock from a live writer', async () => {
    const lock = JSON.stringify({ pid: process.pid, time: 0 });
    fs.writeFileSync(storePath + '.lock', lock);
    const store = new TaskStore({ ...persistence, path: testPath, storePath, lockTimeoutMs: 50 });
    await expect(createTask(store, 'first')).rejects.toThrow(/lock still held/);
    expect(fs.readFileSync(storePath + '.lock', 'utf8')).toBe(lock);
    store.dispose();
  });

  it('recovers from a transient release failure without repeating the mutation', async () => {
    const store = new TaskStore({ ...persistence, path: testPath, storePath });
    vi.spyOn(persistence.fileSystem, 'remove').mockRejectedValueOnce(new Error('busy'));
    await createTask(store, 'first');
    expect(fs.existsSync(storePath + '.lock')).toBe(false);
    expect(store.snapshot.tasks).toHaveLength(1);
    store.dispose();
  });

  it('breaks an old unreadable lock by its modified time', async () => {
    const lockPath = `${storePath}.lock`;
    fs.writeFileSync(lockPath, '', 'utf8');
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(lockPath, old, old);

    await createTask(new TaskStore({ ...persistence, path: testPath, storePath, lockTimeoutMs: 500 }), 'first');

    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it('does not release a lock another writer took over', async () => {
    const lockPath = `${storePath}.lock`;
    const store = new TaskStore({ ...persistence, path: testPath, storePath });

    await store.mutate((document) => {
      // Simulate the lock being broken and retaken while this writer still runs.
      fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, time: Date.now(), token: 'other' }), 'utf8');
      return { value: document.rev };
    });

    expect(JSON.parse(fs.readFileSync(lockPath, 'utf8'))).toMatchObject({ token: 'other' });
  });

  it('retries lock acquisition standalone when no invocation is bound', async () => {
    const lockPath = `${storePath}.lock`;
    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, time: Date.now(), token: 'holder' }), 'utf8');
    const taskPersistence = new TaskPersistence(
      { ...persistence, path: testPath, storePath, lockTimeoutMs: 5000, invocation: undefined },
      () => storePath,
    );
    const releaseTimer = setTimeout(() => {
      fs.rmSync(lockPath, { force: true });
    }, 40);

    try {
      const release = await taskPersistence.acquireLock();
      await release();
    } finally {
      clearTimeout(releaseTimer);
    }
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it('routes lock backoff through invocation.runExit and rejects with signal.reason on abort', async () => {
    const lockPath = `${storePath}.lock`;
    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, time: Date.now(), token: 'holder' }), 'utf8');
    const controller = new AbortController();
    const reason = new Error('invocation lock cancelled');
    const runExit = vi.fn(async (_effect: Effect.Effect<unknown>, options?: { signal?: AbortSignal }) => {
      expect(options?.signal).toBe(controller.signal);
      controller.abort(reason);
      return Exit.interrupt(1);
    });
    const taskPersistence = new TaskPersistence(
      { ...persistence, path: testPath, storePath, lockTimeoutMs: 5000, invocation: { runExit } as never },
      () => storePath,
    );

    await expect(taskPersistence.acquireLock(controller.signal)).rejects.toBe(reason);
    expect(runExit).toHaveBeenCalledOnce();
  });

  it('serializes concurrent same-store mutations without lock file contention or lost updates', async () => {
    const report = makeReport();
    const store = new TaskStore({ ...persistence, path: testPath, storePath, lockTimeoutMs: 250, report });
    const peer = new TaskStore({ ...persistence, path: testPath, storePath, lockTimeoutMs: 250, report });
    const writeFileWithOptions = vi.spyOn(persistence.fileSystem, 'writeFileWithOptions');

    await Promise.all(Array.from({ length: 20 }, (_, i) => createTask(i % 2 ? peer : store, `t-${i}`)));

    const results = await Promise.all(writeFileWithOptions.mock.results.map((entry) => entry.value));
    const alreadyExistsCount = results.filter(
      (result: { ok: boolean; error?: { code?: string } }) => !result.ok && result.error?.code === 'already_exists',
    ).length;
    expect(alreadyExistsCount).toBe(0);
    expect(report.warn).not.toHaveBeenCalled();
    expect((await store.readAsync()).tasks).toHaveLength(20);
    peer.dispose();
    store.dispose();
  });

  it('releases an aborted queued lock waiter without blocking subsequent waiters', async () => {
    const lockPath = `${storePath}.lock`;
    const taskPersistence = new TaskPersistence(
      { ...persistence, path: testPath, storePath, lockTimeoutMs: 1000 },
      () => storePath,
    );

    const releaseHolder = await taskPersistence.acquireLock();
    const controller = new AbortController();
    const reason = new Error('waiter cancelled');
    const abortedPromise = taskPersistence.acquireLock(controller.signal);
    const nextPromise = taskPersistence.acquireLock();

    controller.abort(reason);
    await expect(abortedPromise).rejects.toBe(reason);

    await releaseHolder();
    const releaseNext = await nextPromise;
    await releaseNext();
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it('reports an unreadable store but stays quiet about a missing one', async () => {
    const report = makeReport();

    expect((await new TaskStore({ ...persistence, path: testPath, storePath, report }).readAsync()).tasks).toEqual([]);
    expect(report.error).not.toHaveBeenCalled();

    fs.writeFileSync(storePath, '{ this is not json', 'utf8');
    expect((await new TaskStore({ ...persistence, path: testPath, storePath, report }).readAsync()).tasks).toEqual([]);

    expect(report.error).toHaveBeenCalledWith(TASK_EVENT.storeReadFailed, expect.anything(), expect.anything());
  });

  it('contains a failing local change listener instead of letting it escape the mutation', async () => {
    const report = makeReport();
    const store = new TaskStore({ ...persistence, path: testPath, storePath, report });
    await store.readAsync();
    const unsubscribe = store.onExternalChange(() => {
      throw new Error('extension context is stale');
    });

    await createTask(store, 'local');

    expect(report.error).toHaveBeenCalledWith(TASK_EVENT.storeListenerFailed, expect.any(Error), expect.anything());
    unsubscribe();
    store.dispose();
  });

  it('stays silent by default and reports callback and listener failures via an injected logger when no reporter is configured', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const injectedLogger = { error: vi.fn() };
    try {
      fs.writeFileSync(storePath, '{', 'utf8');
      const silentStore = new TaskStore({ ...persistence, path: testPath, storePath });
      await expect(
        silentStore.readAsync(
          () => true,
          () => {
            throw new Error('silent diagnostic failed');
          },
        ),
      ).resolves.toEqual(emptyDocument());
      expect(consoleError).not.toHaveBeenCalled();
      silentStore.dispose();

      const store = new TaskStore({ ...persistence, path: testPath, storePath, logger: injectedLogger });
      await expect(
        store.readAsync(
          () => true,
          () => {
            throw new Error('diagnostic failed');
          },
        ),
      ).resolves.toEqual(emptyDocument());
      expect(injectedLogger.error).toHaveBeenCalledWith(
        `[${TASK_EVENT.storeReadFailed}]`,
        expect.objectContaining({ message: 'diagnostic failed' }),
        expect.anything(),
      );

      const secondListener = vi.fn();
      const unsubFirst = store.onExternalChange(() => {
        throw new Error('listener boom');
      });
      const unsubSecond = store.onExternalChange(secondListener);
      await createTask(store, 'local');
      expect(injectedLogger.error).toHaveBeenCalledWith(
        `[${TASK_EVENT.storeListenerFailed}]`,
        expect.objectContaining({ message: 'listener boom' }),
        expect.anything(),
      );
      expect(secondListener).toHaveBeenCalledOnce();
      expect(consoleError).not.toHaveBeenCalled();
      unsubFirst();
      unsubSecond();
      store.dispose();
    } finally {
      consoleError.mockRestore();
    }
  });

  it('does not poll the durable file for live changes', async () => {
    const realReadFile = persistence.fileSystem.readTextFile.bind(persistence.fileSystem);
    const store = new TaskStore({ ...persistence, path: testPath, storePath });
    await store.readAsync();
    const readFile = vi.spyOn(persistence.fileSystem, 'readTextFile');
    const unsubscribe = store.onExternalChange(() => undefined);

    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(readFile).not.toHaveBeenCalled();
    expect(realReadFile).toBeDefined();
    unsubscribe();
    store.dispose();
  });

  it('does not observe another process write through the durable file', async () => {
    const store = new TaskStore({ ...persistence, path: testPath, storePath });
    await store.readAsync();
    const seen: number[] = [];
    const unsubscribe = store.onExternalChange((document) => seen.push(document.rev));

    await createTask(new TaskStore({ ...persistence, path: testPath, storePath }), 'external');

    expect(seen).toEqual([]);
    unsubscribe();
    store.dispose();
  });
});

describe('Task Space commit path', () => {
  /** Returns the entry outcome, which is what the overlay reads to report a rejection. */
  async function updateTask(store: TaskStore, item: Record<string, unknown>): Promise<unknown> {
    const outcome = await store.mutate<Op>((document) => {
      const result = applyTaskMutation(document, 'upsert', { tasks: [item] });
      // A rejected mutation is not committed, so the store keeps the prior row.
      if (!isCommittingOp(result.op)) return { value: result.op };
      return { document: result.document, value: result.op };
    });
    return singleItemOutcome(outcome.value);
  }

  it('persists a status change and bumps rev exactly once', async () => {
    const store = new TaskStore({ ...persistence, path: testPath, storePath });
    await createTask(store, 'pick me');
    const revBefore = (await store.readAsync()).rev;

    await updateTask(store, { id: 1, status: 'in_progress' });

    expect((await store.readAsync()).tasks[0].status).toBe('in_progress');
    const persisted = JSON.parse(fs.readFileSync(storePath, 'utf8')) as TaskDocument;
    expect(persisted.tasks[0].status).toBe('in_progress');
    expect((await store.readAsync()).rev).toBe(revBefore + 1);
    store.dispose();
  });

  it('does not rewrite the store or bump rev for an unchanged update', async () => {
    const store = new TaskStore({ ...persistence, path: testPath, storePath });
    await createTask(store, 'pick me');
    const revBefore = (await store.readAsync()).rev;
    const contentsBefore = fs.readFileSync(storePath, 'utf8');
    const write = vi.spyOn(persistence.fileSystem, 'writeFile');
    const rename = vi.spyOn(persistence.fileSystem, 'renameFile');

    const outcome = await updateTask(store, { id: 1, status: 'pending' });

    expect(outcome).toMatchObject({ kind: 'unchanged', id: 1, status: 'pending' });
    expect(write).not.toHaveBeenCalled();
    expect(rename).not.toHaveBeenCalled();
    expect((await store.readAsync()).rev).toBe(revBefore);
    expect(fs.readFileSync(storePath, 'utf8')).toBe(contentsBefore);
    store.dispose();
  });

  it('commits a mixed changed and unchanged batch with one write', async () => {
    const store = new TaskStore({ ...persistence, path: testPath, storePath });
    await createTasks(store, ['first', 'second']);
    const revBefore = (await store.readAsync()).rev;
    const write = vi.spyOn(persistence.fileSystem, 'writeFile');
    const rename = vi.spyOn(persistence.fileSystem, 'renameFile');

    const outcome = await store.mutate<Op>((document) => {
      const result = applyTaskMutation(document, 'upsert', {
        tasks: [
          { id: 1, status: 'pending' },
          { id: 2, status: 'in_progress' },
        ],
      });
      return {
        ...(isCommittingOp(result.op) ? { document: result.document } : {}),
        value: result.op,
      };
    });

    expect(outcome.value).toMatchObject({
      applied: 2,
      items: [
        { kind: 'unchanged', id: 1 },
        { kind: 'updated', id: 2 },
      ],
    });
    expect(write).toHaveBeenCalledTimes(1);
    expect(rename).toHaveBeenCalledTimes(1);
    expect((await store.readAsync()).rev).toBe(revBefore + 1);
    store.dispose();
  });

  it('rejects a status outside TASK_STATUSES and leaves the stored status alone', async () => {
    const store = new TaskStore({ ...persistence, path: testPath, storePath });
    await createTask(store, 'pick me');

    const op = await updateTask(store, { id: 1, status: 'archived' });

    expect(op).toMatchObject({ kind: 'failed' });
    expect((await store.readAsync()).tasks[0].status).toBe('pending');
    store.dispose();
  });

  it('persists an edited subject across a fresh store instance', async () => {
    const store = new TaskStore({ ...persistence, path: testPath, storePath });
    await createTask(store, 'original subject');

    await updateTask(store, { id: 1, subject: 'edited subject' });

    expect((await store.readAsync()).tasks[0].subject).toBe('edited subject');
    expect((await new TaskStore({ ...persistence, path: testPath, storePath }).readAsync()).tasks[0].subject).toBe(
      'edited subject',
    );
    store.dispose();
  });

  it('rejects a blank subject rather than persisting an empty row', async () => {
    const store = new TaskStore({ ...persistence, path: testPath, storePath });
    await createTask(store, 'original subject');

    const op = await updateTask(store, { id: 1, subject: '   ' });

    expect(op).toMatchObject({ kind: 'failed' });
    expect((await store.readAsync()).tasks[0].subject).toBe('original subject');
    store.dispose();
  });
});

describe('reconcileOrphanedDelegations', () => {
  it('returns tasks owned by a dead pid to pending', () => {
    const document = delegatedDocument('running', 999);

    const result = reconcileOrphanedDelegations(document, NOW, () => false);

    expect(result.orphaned).toHaveLength(1);
    expect(result.document.tasks[0].status).toBe('pending');
    expect(result.document.tasks[0].delegation?.state).toBe('failed');
    expect(result.document.tasks[0].delegation?.result?.error).toBe(ERR_ORPHANED_BY_RESTART);
  });

  it('leaves delegations owned by a live pid alone', () => {
    const document = delegatedDocument('running', process.pid);

    const result = reconcileOrphanedDelegations(document, NOW, () => true);

    expect(result.orphaned).toEqual([]);
    expect(result.document).toBe(document);
  });

  it('recovers a delegation this process is no longer tracking', () => {
    const document = delegatedDocument('running', process.pid);

    const result = reconcileOrphanedDelegations(document, NOW, () => true, {
      pid: process.pid,
      liveRequestIds: new Set(),
    });

    expect(result.orphaned).toHaveLength(1);
    expect(result.document.tasks[0].status).toBe('pending');
    expect(result.document.tasks[0].delegation?.result?.error).toBe(ERR_ORPHANED_BY_SESSION);
  });

  it('leaves a delegation this process is still tracking alone', () => {
    const document = delegatedDocument('running', process.pid);

    const result = reconcileOrphanedDelegations(document, NOW, () => true, {
      pid: process.pid,
      liveRequestIds: new Set(['r1']),
    });

    expect(result.orphaned).toEqual([]);
    expect(result.document).toBe(document);
  });

  it('does not claim a live delegation belonging to a parallel session', () => {
    const document = delegatedDocument('running', process.pid + 1);

    const result = reconcileOrphanedDelegations(document, NOW, () => true, {
      pid: process.pid,
      liveRequestIds: new Set(),
    });

    expect(result.orphaned).toEqual([]);
  });
});

it('freezes completion attribution across edits, nets reopen, re-blocks dependants and survives clear', async () => {
  let tenureId = '1';
  const open = () =>
    new TaskStore({
      ...persistence,
      path: testPath,
      storePath,
      completionOrigin: () => ({ workspaceId: 'workspace', sessionId: 'session', positionId: 'position', tenureId }),
    });
  const write = (status: Task['status']) =>
    open().mutate((document) => {
      const next = applyTaskMutation(document, 'upsert', { tasks: [{ id: 1, status }] });
      return { document: next.document, value: next.op };
    });
  await open().mutate((document) => ({
    document: {
      ...document,
      tasks: [
        { id: 1, subject: 'task', status: 'pending' },
        { id: 2, subject: 'depends', status: 'pending', blockedBy: [1] },
      ],
    },
    value: null,
  }));
  const { document: done } = await write('completed');
  const event = done.completionEvents![0]!;
  expect(event).toMatchObject({
    kind: 'task_completed',
    workspaceId: 'workspace',
    sessionId: 'session',
    positionId: 'position',
    tenureId: '1',
  });
  expect(projectTasks(done, 'g').blockers.get(2)).toEqual([]);
  tenureId = '2';
  const edited = await open().mutate((document) => {
    Object.assign(document.tasks[0]!, { subject: 'edit', completedAt: NOW, completionTransitionId: 'forged' });
    document.completionEvents!.length = 0;
    return { document, value: null };
  });
  expect(edited.document.tasks[0]).toMatchObject({
    completedAt: event.occurredAt,
    completionTransitionId: event.transitionId,
  });
  expect(edited.document.completionEvents).toEqual([event]);
  const { document: reopened } = await write('pending');
  expect(reopened.tasks[0]?.completedAt).toBeUndefined();
  expect(reopened.completionEvents![1]).toMatchObject({
    kind: 'task_reopened',
    transitionId: event.transitionId,
    tenureId: '1',
  });
  const graph = projectTasks(reopened, 'g');
  expect(graph.blockers.get(2)).toEqual([1]);
  expect(graph.completions).toEqual([]);
  const redone = await write('completed');
  expect(redone.document.tasks[0]?.completionTransitionId).not.toBe(event.transitionId);
  await open().mutate((document) => ({ document: { ...document, tasks: [] }, value: null }));
  const cleared = projectTasks(await open().readAsync(), 'g');
  expect(cleared.completions).toEqual([expect.objectContaining({ taskId: 1, tenureId: '2' })]);
  expect(cleared.coverage).toBe('complete');
});

it('retains partial history for legacy tasks after deletion, never synthesizes from edits or routine credits', async () => {
  fs.writeFileSync(
    storePath,
    JSON.stringify({
      ...emptyDocument(),
      tasks: [{ id: 1, subject: 'old', status: 'completed', updatedAt: NOW, credits: [{ completedAt: NOW }] }],
    }),
  );
  const store = new TaskStore({ ...persistence, path: testPath, storePath });
  const { document } = await store.mutate((doc) => ({ document: { ...doc, tasks: [] }, value: null }));
  expect(document.completionEvents).toEqual([]);
  expect(projectTasks(await store.readFresh(), 'g').coverage).toBe('partial');
});

it('expires retained events after 90 days on read and commit without moving completion timestamps', async () => {
  const store = new TaskStore({ ...persistence, path: testPath, storePath });
  const { document } = await store.mutate((doc) => ({
    document: { ...doc, tasks: [{ id: 1, subject: 'old', status: 'completed' }] },
    value: null,
  }));
  const at = document.tasks[0]!.completedAt!;
  vi.spyOn(Date, 'now').mockReturnValue(Date.parse(at) + RETENTION_MS + 1);
  expect((await store.readFresh()).completionEvents).toEqual([]);
  await store.mutate((document) => ({ document, value: null }));
  expect(JSON.parse(fs.readFileSync(storePath, 'utf8'))).toMatchObject({
    tasks: [{ completedAt: at }],
    completionEvents: [],
  });
});

it('refuses a forged verification or discarded obligation and requires new evidence after reopen', async () => {
  const report = makeReport();
  const store = new TaskStore({ report, ...persistence, path: testPath, storePath });
  const task: Task = {
    id: 1,
    subject: 'review',
    status: 'in_progress',
    outcomeObligations: [
      {
        obligationId: 'o',
        dispatchKey: 'key',
        kind: 'subagent',
        deliveryState: 'admitted',
        state: 'review_ready',
        expectedOutcome: 'result',
        createdAt: NOW,
        updatedAt: NOW,
        followUpAt: NOW,
      },
    ],
  };
  await store.mutate((doc) => ({ document: { ...doc, tasks: [task] }, value: null }));
  const commit = (change: (row: Task) => void, verifiedDispatchKey?: string) =>
    store.mutate((document) => {
      change(document.tasks[0]!);
      return { document, value: null, verifiedDispatchKey };
    });
  const verify = (row: Task) => {
    row.status = 'completed';
    Object.assign(row.outcomeObligations![0]!, { state: 'verified', evidenceRef: 'proof' });
  };
  await expect(commit(verify)).rejects.toThrow('reviewed evidence');
  await expect(
    commit((row) => {
      row.outcomeObligations = [];
    }),
  ).rejects.toThrow('discard');
  await expect(
    commit((row) => {
      delete row.outcomeObligations;
      row.status = 'completed';
    }),
  ).rejects.toThrow('require verification');
  expect((await store.readFresh()).completionEvents).toEqual([]);
  expect(report.event).toHaveBeenCalledTimes(1);
  await commit(verify, 'key');
  const { document } = await commit((row) => {
    row.status = 'pending';
  });
  expect(report.event.mock.calls.map(([name, attrs]) => [name, attrs?.['autonomy.kind']])).toEqual(
    ['handoff', 'completion', 'verified', 'reopened'].map((kind) => [TASK_EVENT.autonomy, kind]),
  );
  expect(new Set(report.event.mock.calls.slice(1).map(([, attrs]) => attrs?.['autonomy.id'])).size).toBe(1);
  expect(JSON.stringify(report.event.mock.calls)).not.toMatch(/proof|review|key|result/u);
  expect(document.tasks[0]?.outcomeObligations).toEqual([expect.objectContaining({ state: 'review_ready' })]);
  expect(document.tasks[0]?.outcomeObligations?.[0]?.evidenceRef).toBeUndefined();
  await expect(commit(verify)).rejects.toThrow('reviewed evidence');
  expect((await store.readFresh()).completionEvents?.map((event) => event.kind)).toEqual([
    'task_completed',
    'task_reopened',
  ]);
});
