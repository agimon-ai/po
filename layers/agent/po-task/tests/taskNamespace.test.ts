import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { assertCodemodeContract } from '@agimon-ai/po-codemode/testing';
import type { PoCodemodeRun } from '@agimon-ai/po-core/codemode';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { emptyDocument, type TaskDocument } from '../src/models/task';
import type { DelegationManager } from '../src/services/delegation';
import { createTaskNamespace } from '../src/services/taskNamespace';
import { createTaskObligationService } from '../src/services/taskObligation';
import { TaskStore } from '../src/services/taskStore';
import { testPath } from './testPath';

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

it('normalizes only an exact task ID wrapper and rejects imprecise IDs', () => {
  const parse = fixture().namespace.safeParseArgs!;
  expect(parse('get', [{ id: 2 }])).toMatchObject({ success: true, args: [2], warnings: [expect.any(String)] });
  for (const id of [{ id: 1, workspace: 'other' }, 0, '1.1', '9007199254740993'])
    expect(parse('get', [id])).toMatchObject({ success: false });
});

function fixture(manager?: DelegationManager, caller: 'main' | 'child' | 'none' = 'main', shared?: string) {
  const directory = shared ?? fs.mkdtempSync(path.join(os.tmpdir(), 'task-namespace-'));
  if (!shared) directories.push(directory);
  const store = new TaskStore({
    fileSystem: createNodePlatform().env(directory),
    hostProcess: process,
    path: testPath,
    storePath: path.join(directory, 'tasks.json'),
  });
  const controller = new AbortController();
  const cleanups: Array<() => void | Promise<void>> = [];
  const run: PoCodemodeRun = {
    sessionId: 'session',
    ...(caller === 'none' ? {} : { caller }),
    signal: controller.signal,
    onDispose: (cleanup) => {
      cleanups.push(cleanup);
    },
  };
  const assertAvailable = vi.fn();
  const namespace = createTaskNamespace({ store, manager, maxTasks: 15, sessionId: run.sessionId, assertAvailable });
  const members = namespace.bind(run);
  return {
    directory,
    store,
    controller,
    cleanups,
    run,
    assertAvailable,
    namespace,
    members,
    snapshot: members.snapshot as () => Promise<TaskDocument>,
  };
}

it.each(['main', 'child'] as const)('checks tasks discovery for %s', (caller) => {
  const { namespace, run } = fixture(undefined, caller);
  const reason = 'Task metadata is a caller-defined dictionary with no shared value schema.';
  assertCodemodeContract({
    namespace,
    run,
    exceptions: [
      { member: 'snapshot', fieldPath: '$.tasks[].metadata.*', reason },
      { member: 'get', fieldPath: '$.metadata.*', reason },
      ...['upsert', 'delete', 'clear', 'assign', 'cancel'].map((member) => ({
        member,
        fieldPath: '$.document.tasks[].metadata.*',
        reason,
      })),
    ],
    examples: `
      const board = await tasks.snapshot();
      (await tasks.get(String(board.tasks[0].id))).subject;
      (await tasks.upsert({subject:'Review', metadata:{rank:1}})).applied;
      // @ts-expect-error caller-defined metadata needs narrowing
      board.tasks[0].metadata?.rank.toFixed();
      // @ts-expect-error ids cannot be booleans
      tasks.get(true);
      (await tasks.upsert({items:[{id:'1', status:'completed'}]})).document.rev;
      (await tasks.assign({id:'2', agent:'worker'})).assignment?.assigned;
    `,
  });
});

describe('standing review', () => {
  it('covers every definition across unrelated writes, but invalidates on profile or definition changes', async () => {
    const test = fixture();
    let key: string | undefined = 'profile:abc';
    const tasks = createTaskNamespace({
      store: test.store,
      manager: undefined,
      maxTasks: 2000,
      sessionId: test.run.sessionId,
      assertAvailable: test.assertAvailable,
      profileKey: () => key,
    }).bind(test.run);
    type Page = { tasks: { id: number }[]; continuation?: string; reviewToken?: string };
    const review = tasks.reviewStanding as (filter?: { continuation?: string }) => Promise<Page>;
    const list = tasks.list as (filter?: { status: string }) => Promise<Page>;
    const upsert = tasks.upsert as (items: unknown[], options?: unknown) => Promise<unknown>;
    const reconcile = (reviewToken?: string) => upsert([], { reconcile: { sufficient: true, reviewToken } });
    expect((await review()).reviewToken).toBeDefined();
    await upsert(
      Array.from({ length: 100 }, (_, i) => ({
        subject: 'Routine ' + i,
        description: 'x'.repeat(100),
        timebox: { window: '1d', target: 1 },
      })),
    );
    // A large one-off backlog is never part of the definition review.
    for (let batch = 0; batch < 9; batch++)
      await upsert(Array.from({ length: 100 }, (_, i) => ({ subject: 'One-off ' + (batch * 100 + i) })));
    const first = await review();
    expect(first).toMatchObject({ total: 100 });
    expect(first.continuation).toBeDefined();
    expect(first.reviewToken).toBeUndefined();
    // reviewStanding is the sole source of reviewToken; list never certifies coverage.
    expect((await list({ status: 'pending' })).reviewToken).toBeUndefined();
    expect((await list()).reviewToken).toBeUndefined();
    let tail = first;
    while (tail.continuation) tail = await review({ continuation: tail.continuation });
    const token = tail.reviewToken;
    expect(token).toMatch(/^review-v1:/);
    const ids = first.tasks.map((t) => t.id);
    await upsert([{ subject: 'ordinary' }, { id: 1, status: 'in_progress', metadata: { focus: { rank: 1 } } }]);
    await upsert([{ id: 1, status: 'completed' }]);
    await test.store.mutate((doc) => ({
      document: {
        ...doc,
        tasks: doc.tasks.map((t) =>
          t.id === 1001
            ? {
                ...t,
                status: 'completed' as const,
                delegation: { agent: 'reviewer', requestId: 'a', state: 'completed' as const },
              }
            : t,
        ),
      },
      value: undefined,
    }));
    expect((await test.store.readFresh()).tasks).toHaveLength(1001);
    let page = first;
    while (page.continuation) {
      page = await review({ continuation: page.continuation });
      ids.push(...page.tasks.map((t) => t.id));
    }
    expect(ids).toEqual(Array.from({ length: 100 }, (_, i) => i + 1));
    expect(page.reviewToken).toBe(token);
    await reconcile(token);
    expect(test.store.snapshot.routineCoverage?.standingSignature).toMatch(/^standing-v1:/);
    key = 'new:abc';
    await expect(review({ continuation: first.continuation })).rejects.toThrow(/Stale/);
    await expect(reconcile(token)).rejects.toThrow(/reviewToken/);
    key = 'profile:abc';
    await upsert([{ id: 100, description: 'new definition' }]);
    await expect(review({ continuation: first.continuation })).rejects.toThrow(/Stale/);
    await expect(reconcile(token)).rejects.toThrow(/reviewToken/);
    key = undefined;
    expect((await review()).reviewToken).toBeUndefined();
  });
});

describe('tasks namespace writes', () => {
  const write = (test: ReturnType<typeof fixture>, name: string) =>
    test.members[name] as (...args: unknown[]) => Promise<{ message: string; document: TaskDocument }>;

  it('declares caller errors and commits only successful entries once', async () => {
    const test = fixture();
    const upsert = write(test, 'upsert');
    expect(test.namespace.errorCodes).toEqual(['invalid_input', 'task_not_found', 'write_forbidden', 'batch_rejected']);
    await expect(upsert('bad')).rejects.toMatchObject({ code: 'invalid_input' });
    await expect(write(test, 'get')(99)).rejects.toMatchObject({ code: 'task_not_found' });
    await expect(write(test, 'delete')(99)).rejects.toMatchObject({ code: 'task_not_found' });
    await expect(write(fixture(undefined, 'child'), 'clear')()).rejects.toMatchObject({ code: 'write_forbidden' });
    await expect(upsert([{ subject: 'first' }, { subject: 'second', blockedBy: [99] }])).resolves.toMatchObject({
      rev: 1,
      applied: [1],
      failed: 1,
      message: expect.stringContaining('[1]'),
    });
    await expect(upsert([{ subject: 'second', blockedBy: [99] }])).rejects.toMatchObject({ code: 'batch_rejected' });
    await expect(upsert([{ subject: 'second', blockedBy: [1] }])).resolves.toMatchObject({
      rev: 2,
      applied: [2],
      failed: 0,
    });
    expect((await test.snapshot()).tasks.map((task) => task.subject)).toEqual(['first', 'second']);
  });

  it('does not classify or overwrite unreadable storage as a caller error', async () => {
    const test = fixture();
    fs.writeFileSync(test.store.storePath, 'broken');
    const mutate = vi.spyOn(test.store, 'mutate');
    const call = write(test, 'upsert')([{ subject: 'new' }]);
    await expect(call).rejects.toThrow('unreadable');
    await expect(call).rejects.not.toHaveProperty('code');
    expect(mutate).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(test.store.storePath, 'utf8')).toBe('broken');
  });

  it('creates, changes and deletes tasks through the same store as the task tool', async () => {
    const test = fixture();
    const created = await write(test, 'upsert')([{ subject: 'Write it' }, { subject: 'Test it', blockedBy: [1] }]);
    expect(created.document.tasks.map((task) => [task.id, task.subject])).toEqual([
      [1, 'Write it'],
      [2, 'Test it'],
    ]);
    expect(created.message).toContain('Write it');
    expect(created).toMatchObject({ applied: [1, 2], failed: 0 });
    const changed = await write(test, 'upsert')([{ id: 1, status: 'in_progress', activeForm: 'writing' }]);
    expect(changed.document.tasks[0]).toMatchObject({ status: 'in_progress', activeForm: 'writing' });
    expect((await test.snapshot()).tasks).toHaveLength(2);
    const deleted = await write(test, 'delete')(2);
    expect(deleted.document.tasks.find((task) => task.id === 2)?.status).toBe('deleted');
    await expect(write(test, 'clear')()).rejects.toThrow('unfinished (#1)');
    const cleared = await write(test, 'clear')({ force: true });
    expect(cleared.document.tasks).toEqual([]);
  });

  it('returns a detached document and rejects invalid input, refused changes and a missing delegation manager', async () => {
    const test = fixture();
    const created = await write(test, 'upsert')([{ subject: 'Only' }]);
    created.document.tasks[0]!.subject = 'changed';
    expect((await test.snapshot()).tasks[0]!.subject).toBe('Only');
    const partial = await write(
      test,
      'upsert',
    )([
      { id: 1, status: 'in_progress' },
      { id: 99, status: 'completed' },
    ]);
    expect(partial).toMatchObject({ applied: [1], failed: 1 });
    await expect(write(test, 'upsert')('nope')).rejects.toThrow('Invalid task parameters: /tasks');
    await expect(write(test, 'upsert')([{ id: '1.5', status: 'completed' }])).rejects.toThrow(
      'Invalid task parameters: /tasks/0/id',
    );
    const entry = { id: '1', status: 'completed' };
    await expect(write(test, 'upsert')(entry)).resolves.toMatchObject({ applied: [1] });
    expect(entry.id).toBe('1');
    const list = test.members.list as (
      filter?: unknown,
    ) => Promise<{ tasks: TaskDocument['tasks']; completedHidden: number }>;
    expect(await list()).toMatchObject({ tasks: [], completedHidden: 1 });
    expect((await list({ includeCompleted: true })).tasks[0]!.status).toBe('completed');
    await write(test, 'upsert')([{ subject: 'Second' }]);
    await write(test, 'delete')(2);
    expect((await list({ includeCompleted: true })).tasks.map((task) => task.id)).toEqual([1]);
    expect((await list({ includeCompleted: true, includeDeleted: true })).tasks.map((task) => task.id)).toEqual([1, 2]);
    expect((await list({ status: 'pending' })).tasks).toEqual([]);
    await expect(list({ id: 1 })).rejects.toThrow('list does not accept id');
    await expect(write(test, 'upsert')([{ id: 99, status: 'completed' }])).rejects.toThrow();
    await expect(write(test, 'assign')([{ id: 1, agent: 'worker' }])).rejects.toThrow('Delegation is not available');
    await expect(write(test, 'cancel')(1)).rejects.toThrow('Delegation is not available');
  });

  it('owns untasked network outcomes once, recovers by kind, and commits only after review', async () => {
    const test = fixture();
    const service = createTaskObligationService(test.store, () => true, 1);
    const intent = {
      kind: 'network_ask' as const,
      expectedOutcome: 'Audit',
      dispatchKey: 'session:1',
      followUpAt: new Date().toISOString(),
    };
    const claims = await Promise.all([service.recordIntent(intent), service.recordIntent(intent)]);
    expect(claims.map((c) => c.taskId)).toEqual([1, 1]);
    expect(claims.filter((c) => c.created)).toHaveLength(1);
    await expect(service.recordIntent({ ...intent, dispatchKey: 'session:2' })).rejects.toThrow('task limit');
    const key = { taskId: 1, dispatchKey: intent.dispatchKey };
    await service.confirmAdmitted(key);
    const lookup = vi.fn(async (dispatchKey: string) => ({ dispatchKey, state: 'returned' as const }));
    await service.reconcilePending(lookup, ['subagent']);
    expect(lookup).not.toHaveBeenCalled();
    await service.reconcilePending(lookup, ['network_ask']);
    expect(await write(test, 'get')(1)).toMatchObject({ outcomeObligations: [{ state: 'review_ready' }] });
    await write(test, 'recordReview')({ ...key, reviewBucket: 'review', followUpAt: intent.followUpAt });
    for (const [method, state] of [
      ['reassign', 'reassigned'],
      ['cancelObligation', 'cancelled'],
    ] as const) {
      const other = { ...intent, taskId: 1, dispatchKey: method };
      await service.recordIntent(other);
      expect(await write(test, method)(other)).toMatchObject({ state });
    }
    expect((await test.snapshot()).tasks[0]?.status).toBe('in_progress');
    expect(await write(test, 'verify')({ ...key, passed: true, evidenceRef: 'report' })).toMatchObject({
      state: 'verified',
      reviewBucket: 'review',
    });
    expect((await test.snapshot()).tasks[0]?.status).toBe('completed');
  });

  it('hands assignments and cancels to the delegation manager', async () => {
    const assign = vi.fn(async () => ({ ok: true, message: 'started' }));
    const cancel = vi.fn(async () => ({ ok: true, message: 'cancelled' }));
    const test = fixture({ assign, cancel } as unknown as DelegationManager);
    await write(test, 'upsert')([{ subject: 'Ship' }]);
    const assigned = await write(test, 'assign')([{ id: 1, agent: 'worker', instructions: 'go' }]);
    expect(assigned).toMatchObject({ assignment: { assigned: [1], failed: 0 } });
    expect(assign).toHaveBeenCalledWith(1, expect.objectContaining({ agent: 'worker', instructions: 'go' }));
    await write(test, 'cancel')(1);
    expect(cancel).toHaveBeenCalledWith(1);
  });

  it('refuses every write unless the caller is the main agent, and keeps reads open', async () => {
    const assign = vi.fn(async () => ({ ok: true, message: 'started' }));
    const cancel = vi.fn(async () => ({ ok: true, message: 'cancelled' }));
    const manager = { assign, cancel } as unknown as DelegationManager;
    const main = fixture(manager);
    await write(main, 'upsert')([{ subject: 'Ship' }]);
    for (const caller of ['child', 'none'] as const) {
      const test = fixture(manager, caller, main.directory);
      for (const [name, arg] of [
        ['upsert', [{ subject: 'Sneak' }]],
        ['delete', 1],
        ['clear', undefined],
        ['assign', [{ id: 1, agent: 'worker' }]],
        ['cancel', 1],
        ['recordReview', {}],
        ['verify', {}],
        ['cancelObligation', {}],
        ['reassign', {}],
      ] as const) {
        await expect(write(test, name)(arg)).rejects.toThrow('Only the main agent');
      }
      expect((await test.snapshot()).tasks.map((task) => task.subject)).toEqual(['Ship']);
      expect((await (test.members.list as () => Promise<TaskDocument>)()).tasks).toHaveLength(1);
    }
    expect(assign).not.toHaveBeenCalled();
    expect(cancel).not.toHaveBeenCalled();
  });

  it('refuses writes after abort or dispose', async () => {
    const test = fixture();
    test.controller.abort();
    await expect(write(test, 'upsert')([{ subject: 'late' }])).rejects.toThrow();
    expect(fs.existsSync(test.store.storePath)).toBe(false);
  });
});

describe('tasks namespace', () => {
  it('exposes the read and the write members with static declarations and rejects foreign sessions', () => {
    const test = fixture();
    expect(Object.getPrototypeOf(test.members)).toBeNull();
    expect(Object.keys(test.members).sort()).toEqual([
      'active',
      'assign',
      'cancel',
      'cancelObligation',
      'clear',
      'delete',
      'get',
      'list',
      'reassign',
      'recordReview',
      'reviewStanding',
      'search',
      'snapshot',
      'upsert',
      'verify',
    ]);
    expect(test.namespace.declarations).toContain('snapshot(): Promise<TaskDocument>');
    expect(test.namespace.declarations).toContain(
      'upsert(tasks: TaskItem[], options?: TaskReconcileOptions): Promise<TaskWrite>',
    );
    expect(test.namespace.portable).toBe(true);
    expect(test.namespace.deny).toBeUndefined();
    expect(() => test.namespace.bind({ ...test.run, sessionId: 'foreign' })).toThrow('another session');
  });

  it('gives children read-only, detached search and get, including undated legacy rows', async () => {
    const test = fixture(undefined, 'child');
    const tasks = [
      { id: 1, status: 'pending', subject: 'old' },
      { id: 2, status: 'completed', subject: 'Today', createdAt: '2026-05-01T12:00:00Z' },
    ];
    fs.writeFileSync(test.store.storePath, JSON.stringify({ ...emptyDocument(), tasks }));
    const search = test.members.search as (filter: unknown) => Promise<unknown>;
    const get = test.members.get as (id: unknown) => Promise<{ subject: string }>;
    await expect(search({ date: '2026-05-01' })).resolves.toMatchObject({ total: 1, tasks: [{ id: 2 }] });
    (await get('1')).subject = 'changed';
    await expect(get(1)).resolves.toEqual(tasks[0]);
    await expect(get(3)).rejects.toThrow('#3 not found');
    await expect(search({ action: 'clear', force: true })).rejects.toThrow('does not accept');
    await expect(search({ ready: 'yes' })).rejects.toThrow('Invalid task parameters');
    await expect(search({ date: '2026-02-29' })).rejects.toThrow('YYYY-MM-DD');
    expect((await test.snapshot()).tasks).toEqual(tasks);
    expect(test.store.snapshot.tasks).toEqual([]);
    test.controller.abort();
    await expect(get(1)).rejects.toThrow();
    await expect(search({})).rejects.toThrow();
  });

  it('reads fresh detached graphs, including tombstones, without writes, locks or cache changes', async () => {
    const test = fixture();
    const document: TaskDocument = {
      version: 1,
      rev: 8,
      nextId: 2,
      tasks: [{ id: 1, subject: 'Gone', status: 'deleted', metadata: { nested: ['original'] } }],
    };
    fs.writeFileSync(test.store.storePath, JSON.stringify(document));
    const cache = test.store.snapshot;
    const read = vi.spyOn(test.store, 'readAsync');
    const result = await test.snapshot();
    expect(result).toEqual(document);
    expect(read.mock.calls[0]?.[0]?.()).toBe(false);
    result.tasks[0]!.metadata!.nested = ['changed'];
    expect(await test.snapshot()).toEqual(document);
    expect(test.store.snapshot).toBe(cache);
    expect(test.store.snapshot).toEqual(emptyDocument());
    expect(fs.readdirSync(test.directory)).toEqual(['tasks.json']);
    expect(fs.readFileSync(test.store.storePath, 'utf8')).toBe(JSON.stringify(document));
    document.rev = 9;
    fs.writeFileSync(test.store.storePath, JSON.stringify(document));
    expect((await test.snapshot()).rev).toBe(9);
  });

  it('returns empty for a missing file without creating anything, but rejects corrupt and unreadable files', async () => {
    const test = fixture();
    expect(await test.snapshot()).toEqual(emptyDocument());
    expect(fs.readdirSync(test.directory)).toEqual([]);
    fs.writeFileSync(test.store.storePath, '{broken');
    await expect(test.snapshot()).rejects.toThrow('read failed');
    fs.rmSync(test.store.storePath);
    fs.mkdirSync(test.store.storePath);
    await expect(test.snapshot()).rejects.toThrow('read failed');
  });

  it('returns a copy even if the reader returns a shared document', async () => {
    const test = fixture();
    const document = emptyDocument();
    vi.spyOn(test.store, 'readAsync').mockResolvedValue(document);
    const result = await test.snapshot();
    result.tasks.push({ id: 1, subject: 'new', status: 'pending' });
    expect(document.tasks).toEqual([]);
  });

  it.each(['abort', 'dispose', 'unavailable', 'path'] as const)('rejects %s during a read', async (kind) => {
    const test = fixture();
    vi.spyOn(test.store, 'readAsync').mockImplementation(async () => {
      if (kind === 'abort') test.controller.abort();
      if (kind === 'dispose') for (const cleanup of test.cleanups) await cleanup();
      if (kind === 'unavailable')
        test.assertAvailable.mockImplementation(() => {
          throw new Error('Unavailable');
        });
      if (kind === 'path') test.store.storePath += '.other';
      return emptyDocument();
    });
    await expect(test.snapshot()).rejects.toThrow();
  });

  it.each(['abort', 'dispose', 'unavailable'] as const)('rejects %s before reading, not at bind', async (kind) => {
    const test = fixture();
    const read = vi.spyOn(test.store, 'readAsync');
    if (kind === 'abort') test.controller.abort();
    if (kind === 'dispose') for (const cleanup of test.cleanups) await cleanup();
    if (kind === 'unavailable')
      test.assertAvailable.mockImplementation(() => {
        throw new Error('Unavailable');
      });
    expect(() => test.namespace.bind(test.run)).not.toThrow();
    await expect(test.snapshot()).rejects.toThrow();
    expect(read).not.toHaveBeenCalled();
  });
});

describe('tasks namespace call records', () => {
  it('serializes only a write receipt but preserves explicit access to its detached revision', async () => {
    const test = fixture();
    const record = vi.fn();
    const members = test.namespace.bind({ ...test.run, record });
    const upsert = members.upsert as (items: unknown[]) => Promise<{ document: TaskDocument }>;
    const receipt = await upsert([{ subject: 'First', description: 'private'.repeat(10000) }]);
    await upsert([{ subject: 'Second' }]);
    expect(JSON.stringify(record.mock.calls)).not.toContain('private');
    expect(JSON.parse(JSON.stringify(receipt))).toEqual({
      message: 'Created #1: First (pending)',
      rev: 1,
      applied: [1],
      failed: 0,
    });
    expect(receipt.document.tasks).toHaveLength(1);
    expect(receipt.document.tasks[0]?.description).toHaveLength(70000);
    expect((await test.snapshot()).tasks).toHaveLength(2);
  });
  it('reports each write for the task tool card, failures included, and nothing for reads', async () => {
    const test = fixture();
    const record = vi.fn();
    const members = test.namespace.bind({ ...test.run, record });
    const call = (name: string) => members[name] as (...args: unknown[]) => Promise<unknown>;
    await call('upsert')([{ subject: 'Draw me' }]);
    await expect(call('upsert')([{ id: 99, status: 'completed' }])).rejects.toThrow('#99');
    await (members.snapshot as () => Promise<unknown>)();
    expect(record).toHaveBeenCalledTimes(2);
    expect(record.mock.calls[0]![0]).toMatchObject({
      name: 'tasks.upsert',
      tool: 'task',
      args: { action: 'upsert', tasks: [{ subject: 'Draw me' }] },
      ok: true,
      result: { details: { action: 'upsert', tasks: [{ subject: 'Draw me' }] } },
    });
    expect(record.mock.calls[1]![0]).toMatchObject({ ok: false, error: expect.stringContaining('#99') });
  });
});

it('follows the exact compaction handle as a read-only child across namespace bindings', async () => {
  const test = fixture(undefined, 'child');
  const tasks = Array.from({ length: 13 }, (_, i) => ({ id: i + 1, subject: 'task ' + i, status: 'pending' as const }));
  await test.store.mutate((doc) => ({ document: { ...doc, tasks, nextId: 14 }, value: undefined }));
  const { createTaskContextContribution } = await import('../src/services/contextContribution');
  const block = createTaskContextContribution(() => test.store.snapshot.tasks, Date.now, test.store.activePages);
  const continuation = block.snapshot()?.match(/continuation: "([^"]+)"/u)?.[1];
  expect(continuation).toBeTruthy();
  const active = test.namespace.bind(test.run).active as (filter: unknown) => Promise<unknown>;
  await expect(active({ continuation })).resolves.toMatchObject({ page: 2, total: 13, shown: 3, offPage: 10 });
  await expect(active({ continuation: 'search:wrong' })).resolves.toMatchObject({ page: 1, refreshed: true });
  await expect(active({ owner: 'main' })).rejects.toThrow();
});
