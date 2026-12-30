import type { PoHubChannelHost, PoHubSessionScope } from '@agimon-ai/po-core/hubChannel';
import { Value } from 'typebox/value';
import { describe, expect, it, vi } from 'vitest';

import { createTasksChannel } from '../src/extensions/(backend)/channel/_lib/task-graph';
import { emptyDocument, type TaskDocument } from '../src/models/task';
import { TasksPayloadSchema } from '../src/schemas/apiContracts';
import { taskProjectionCache } from '../src/services/taskProjection';
import { createTaskHandler } from '../src/services/taskReadApi';
import { TASKS_CHANNEL_TYPE, type WebTasksPayload } from '../src/types/webTasks';
import { testPath } from './testPath';

class FakeStore {
  snapshot: TaskDocument;
  disposed = false;

  constructor(document: TaskDocument) {
    this.snapshot = document;
  }

  async readAsync(_shouldApply?: () => boolean, _onReadError?: (error: unknown) => void): Promise<TaskDocument> {
    return this.snapshot;
  }

  dispose(): void {
    this.disposed = true;
  }
}

function directEvents() {
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  const key = (frameType: string, sessionId: string): string => `${frameType}:${sessionId}`;
  return {
    publish(frameType: string, sessionId: string, payload: unknown): void {
      for (const listener of listeners.get(key(frameType, sessionId)) ?? []) listener(payload);
    },
    subscribe(frameType: string, sessionId: string, listener: (payload: unknown) => void): () => void {
      const listenersForKey = listeners.get(key(frameType, sessionId)) ?? new Set<(payload: unknown) => void>();
      listenersForKey.add(listener);
      listeners.set(key(frameType, sessionId), listenersForKey);
      return () => listenersForKey.delete(listener);
    },
    close(): void {
      listeners.clear();
    },
  };
}

function createHost(scopes: readonly PoHubSessionScope[]) {
  const published: Array<{ sessionId: string; payload: unknown }> = [];
  const events = directEvents();
  const value: PoHubChannelHost = {
    homeDirectory: '/home/person',
    sessions: () => scopes,
    directEvents: events,
    publish: (sessionId, payload) => published.push({ sessionId, payload }),
    requestSessionApi: () => Promise.resolve(Response.json({ error: 'not implemented' }, { status: 501 })),
    onNotice: () => undefined,
  };
  return { host: value, events, published };
}

function document(rev: number, subject: string): TaskDocument {
  return {
    ...emptyDocument(),
    rev,
    tasks: [{ id: 1, subject, status: 'in_progress', blockedBy: [] }],
  };
}

describe('task graph hub channel', () => {
  it('seeds durable state and follows direct commits for two isolated sessions', async () => {
    const scopes: PoHubSessionScope[] = [
      { sessionId: 's1', cwd: '/repo-1' },
      { sessionId: 's2', cwd: '/repo-2' },
    ];
    const stores = new Map([
      ['s1', new FakeStore(document(4, 'first'))],
      ['s2', new FakeStore(document(7, 'second'))],
    ]);
    const channel = createTasksChannel({ path: testPath, storeFor: (scope) => stores.get(scope.sessionId)! });
    const { host, events, published } = createHost(scopes);
    const source = channel.start(host);
    await Promise.resolve();

    expect(source.payloadFor(scopes[0]!)).toMatchObject({
      rev: 4,
      tasks: [{ id: 1, subject: 'first', status: 'in_progress', blockedBy: [] }],
    });
    expect(source.payloadFor(scopes[1]!)).toMatchObject({
      rev: 7,
      tasks: [{ id: 1, subject: 'second', status: 'in_progress', blockedBy: [] }],
    });

    const firstUpdate = document(5, 'first updated');
    events.publish(TASKS_CHANNEL_TYPE, 's1', firstUpdate);
    expect(published.at(-1)).toMatchObject({
      sessionId: 's1',
      payload: { rev: 5, tasks: [{ id: 1, subject: 'first updated', status: 'in_progress', blockedBy: [] }] },
    });
    expect(source.payloadFor(scopes[1]!)).toMatchObject({ rev: 7 });

    const secondUpdate = document(8, 'second updated');
    secondUpdate.tasks[0]!.delegation = {
      requestId: 'request-1',
      agent: 'worker',
      identity: 'nadia-worker-1',
      state: 'running',
    };
    events.publish(TASKS_CHANNEL_TYPE, 's2', secondUpdate);
    expect(published.at(-1)).toMatchObject({
      sessionId: 's2',
      payload: {
        rev: 8,
        tasks: [
          {
            id: 1,
            subject: 'second updated',
            status: 'in_progress',
            blockedBy: [],
            delegation: { agent: 'worker', identity: 'nadia-worker-1', state: 'running' },
          },
        ],
      },
    });

    const count = published.length;
    events.publish(TASKS_CHANNEL_TYPE, 's1', { rev: 'invalid', tasks: [] });
    expect(published).toHaveLength(count);

    source.sessionRemoved?.('s1');
    events.publish(TASKS_CHANNEL_TYPE, 's1', document(6, 'ignored'));
    expect(published).toHaveLength(count);
    expect(stores.get('s1')?.disposed).toBe(true);

    source.close();
    expect(stores.get('s2')?.disposed).toBe(true);
  });

  it('publishes confirmed empty durable sessions', async () => {
    const scope: PoHubSessionScope = { sessionId: 'empty', cwd: '/repo' };
    const store = new FakeStore(emptyDocument());
    const { host, published } = createHost([scope]);
    const source = createTasksChannel({ path: testPath, storeFor: () => store }).start(host);
    await Promise.resolve();

    expect(source.payloadFor(scope)).toMatchObject({ tasks: [], rev: 0, summary: { total: 0 } });
    expect(published).toMatchObject([{ payload: { tasks: [], rev: 0, preview: [] } }]);
    source.close();
    expect(store.disposed).toBe(true);
  });
});

describe('task graph timebox projection', () => {
  it('sends the stored timebox and run summary as they are', async () => {
    const scope: PoHubSessionScope = { sessionId: 's1', cwd: '/repo' };
    const standing = { window: '17:00', target: 3, anchor: '2026-07-30T00:00:00.000Z', zone: 'Australia/Sydney' };
    const runs = { total: 5, lastDoneAt: '2026-07-31T14:30:00.000Z', window: 2, count: 2 };
    const oneOff = { window: '2026-08-01T07:00:00.000Z', anchor: '2026-07-31T00:00:00.000Z', zone: 'UTC' };
    const store = new FakeStore({
      ...emptyDocument(),
      rev: 2,
      tasks: [
        { id: 1, subject: 'Check inbox', status: 'pending', timebox: standing, runs },
        { id: 4, subject: 'Ship', status: 'pending', timebox: oneOff },
      ],
    });
    const channel = createTasksChannel({ path: testPath, storeFor: () => store });
    const source = channel.start(createHost([scope]).host);
    await Promise.resolve();

    expect(source.payloadFor(scope)).toMatchObject({
      rev: 2,
      tasks: [
        { id: 1, subject: 'Check inbox', status: 'pending', blockedBy: [], timebox: standing, runs },
        { id: 4, subject: 'Ship', status: 'pending', blockedBy: [], timebox: oneOff },
      ],
    });
    // The published contract must accept what the channel sends.
    expect(Value.Check(TasksPayloadSchema, source.payloadFor(scope))).toBe(true);
    source.close();
  });

  it('projects createdAt, startedAt, and bounded delegation details without internal paths', async () => {
    const scope: PoHubSessionScope = { sessionId: 's1', cwd: '/repo' };
    const longOutput = 'a'.repeat(4500);
    const store = new FakeStore({
      ...emptyDocument(),
      rev: 3,
      tasks: [
        {
          id: 1,
          subject: 'Run checks',
          status: 'failed',
          createdAt: '2026-07-30T08:00:00.000Z',
          updatedAt: '2026-07-30T08:05:00.000Z',
          startedAt: '2026-07-30T08:01:00.000Z',
          metadata: { secret: 'hide-me' },
          delegation: {
            requestId: 'req-1',
            agent: 'po-developer',
            identity: 'nadia-po-developer-1',
            state: 'failed',
            sessionId: 'child-session',
            pid: 4242,
            runId: 'run-99',
            model: 'claude-sonnet-4-5',
            startedAt: '2026-07-30T08:01:05.000Z',
            endedAt: '2026-07-30T08:04:55.000Z',
            result: {
              status: 'failed',
              error: 'Typecheck failed with 2 errors',
              output: longOutput,
              outputPath: '/tmp/private/output.log',
              sessionFile: '/tmp/private/session.jsonl',
              durationMs: 230_000,
              toolCount: 14,
            },
          },
        },
      ],
    });
    const source = createTasksChannel({ path: testPath, storeFor: () => store }).start(createHost([scope]).host);
    await Promise.resolve();

    const payload = source.payloadFor(scope) as WebTasksPayload;
    expect(Value.Check(TasksPayloadSchema, payload)).toBe(true);
    const projected = payload.tasks[0]!;
    expect(projected.createdAt).toBe('2026-07-30T08:00:00.000Z');
    expect(projected.startedAt).toBe('2026-07-30T08:01:00.000Z');
    expect(projected).not.toHaveProperty('metadata');
    expect(projected.delegation).toEqual({
      runId: 'run-99',
      agent: 'po-developer',
      identity: 'nadia-po-developer-1',
      state: 'failed',
      model: 'claude-sonnet-4-5',
      startedAt: '2026-07-30T08:01:05.000Z',
      endedAt: '2026-07-30T08:04:55.000Z',
      result: {
        status: 'failed',
        error: 'Typecheck failed with 2 errors',
        output: `${'a'.repeat(3999)}…`,
        durationMs: 230_000,
        toolCount: 14,
      },
    });
    expect(projected.delegation!.result!.output!.length).toBe(4000);
    expect(projected.delegation).not.toHaveProperty('pid');
    expect(projected.delegation).not.toHaveProperty('sessionId');
    expect(projected.delegation?.result).not.toHaveProperty('outputPath');
    expect(projected.delegation?.result).not.toHaveProperty('sessionFile');
    source.close();
  });
});

describe('asynchronous task store opening', () => {
  it.each(['session removal', 'channel close'])('does not subscribe after pending %s', async (action) => {
    const scope = { sessionId: 's1', cwd: '/repo' };
    const store = new FakeStore(document(4, 'durable'));
    let finish!: (document: TaskDocument) => void;
    const read = vi.spyOn(store, 'readAsync').mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const { host, events, published } = createHost([scope]);
    const subscribe = vi.spyOn(events, 'subscribe');
    const source = createTasksChannel({ path: testPath, storeFor: () => store }).start(host);

    expect(source.payloadFor(scope)).toBeUndefined();
    expect(source.homeFor!(scope)).toEqual({ coverage: 'unavailable', entities: [] });
    source.payloadFor(scope);
    expect(read).toHaveBeenCalledOnce();
    if (action === 'session removal') source.sessionRemoved?.(scope.sessionId);
    else source.close();
    expect(store.disposed).toBe(true);

    finish(store.snapshot);
    await Promise.resolve();
    expect(subscribe).not.toHaveBeenCalled();
    expect(published).toEqual([]);
    source.close();
  });

  it.each(['resolve', 'reject'])('keeps a reopened session when its stale read finishes with %s', async (outcome) => {
    const scope = { sessionId: 's1', cwd: '/repo' };
    const oldStore = new FakeStore(document(1, 'old'));
    const newStore = new FakeStore(document(2, 'new'));
    let finish!: (document: TaskDocument) => void;
    let fail!: (error: Error) => void;
    vi.spyOn(oldStore, 'readAsync').mockReturnValue(
      new Promise((resolve, reject) => {
        finish = resolve;
        fail = reject;
      }),
    );
    const storeFor = vi.fn().mockReturnValueOnce(oldStore).mockReturnValue(newStore);
    const { host, events, published } = createHost([scope]);
    const subscribe = vi.spyOn(events, 'subscribe');
    const notice = vi.spyOn(host, 'onNotice');
    const source = createTasksChannel({ path: testPath, storeFor }).start(host);
    source.sessionRemoved?.(scope.sessionId);
    source.sessionAdded?.(scope);
    await Promise.resolve();
    expect(oldStore.disposed).toBe(true);
    expect(source.payloadFor(scope)).toMatchObject({ rev: 2 });

    if (outcome === 'resolve') finish(oldStore.snapshot);
    else fail(new Error('stale read failed'));
    await Promise.resolve();
    await Promise.resolve();
    expect(subscribe).toHaveBeenCalledOnce();
    expect(newStore.disposed).toBe(false);
    if (outcome === 'reject') expect(notice).toHaveBeenCalledWith(expect.stringContaining('stale read failed'));
    events.publish(TASKS_CHANNEL_TYPE, scope.sessionId, document(3, 'live'));
    expect(published.at(-1)?.payload).toMatchObject({ rev: 3 });
    expect(source.payloadFor(scope)).toMatchObject({ rev: 3 });
    source.close();
    expect(newStore.disposed).toBe(true);
  });

  it('publishes durable state when the asynchronous open completes', async () => {
    const scope = { sessionId: 's1', cwd: '/repo' };
    const store = new FakeStore(emptyDocument());
    let finish!: (document: TaskDocument) => void;
    vi.spyOn(store, 'readAsync').mockImplementation(async () => {
      store.snapshot = await new Promise<TaskDocument>((resolve) => {
        finish = resolve;
      });
      return store.snapshot;
    });
    const { host, published } = createHost([scope]);
    const source = createTasksChannel({ path: testPath, storeFor: () => store }).start(host);
    expect(source.payloadFor(scope)).toBeUndefined();
    finish(document(4, 'loaded'));
    await vi.waitFor(() =>
      expect(published).toMatchObject([
        {
          sessionId: 's1',
          payload: { rev: 4, tasks: [{ id: 1, subject: 'loaded', status: 'in_progress', blockedBy: [] }] },
        },
      ]),
    );
    expect(source.payloadFor(scope)).toMatchObject({ rev: 4 });
    source.close();
  });

  it('publishes an unreadable store as unavailable instead of an empty list', async () => {
    const scope = { sessionId: 's1', cwd: '/repo' };
    const store = new FakeStore(emptyDocument());
    vi.spyOn(store, 'readAsync').mockImplementation(async (_shouldApply, onReadError) => {
      onReadError?.(new SyntaxError('Unexpected token'));
      return store.snapshot;
    });
    const { host, events, published } = createHost([scope]);
    const source = createTasksChannel({ path: testPath, storeFor: () => store }).start(host);
    const unavailable = { tasks: [], rev: 0, error: 'unavailable' };
    await vi.waitFor(() => expect(published).toMatchObject([{ sessionId: 's1', payload: unavailable }]));
    expect(source.payloadFor(scope)).toMatchObject(unavailable);
    expect(Value.Check(TasksPayloadSchema, unavailable)).toBe(true);

    // The next good commit replaces the unavailable state.
    events.publish(TASKS_CHANNEL_TYPE, scope.sessionId, document(5, 'repaired'));
    expect(source.payloadFor(scope)).toMatchObject({ rev: 5 });
    expect(source.payloadFor(scope)).not.toHaveProperty('error');
    source.close();
  });
});

describe('compact Home projection', () => {
  it('bounds graphs and includes every data owner without exposing the graph path', async () => {
    const scope = { sessionId: 'root', cwd: '/private/repo', environment: {} };
    const doc = emptyDocument();
    doc.tasks = Array.from({ length: 1000 }, (_, index) => ({
      id: index + 1,
      subject: 'x'.repeat(180),
      description: 'Replace temporary clones, then review scoped diffs.',
      status: 'failed',
      updatedAt: '2026-01-01T00:00:00.000Z',
      delegation: { requestId: 'r', agent: 'a', state: 'failed', sessionId: 'child' },
    }));
    const { host } = createHost([scope]);
    const source = createTasksChannel({ path: testPath, storeFor: () => new FakeStore(doc) }).start(host);
    await Promise.resolve();
    const projection = source.homeFor!(scope);
    expect(projection.coverage).toBe('ready');
    expect(projection.entities).toHaveLength(1000);
    expect(projection.entities[0]).toMatchObject({ kind: 'failure', sessionId: 'root', relatedSessionIds: ['child'] });
    expect(projection.entities[0]!.title).toHaveLength(160);
    // The brief is for whoever does the task; Home shows the state only.
    expect(projection.entities[0]).not.toHaveProperty('detail');
    expect(projection.entities[0]!.id).not.toContain('/private');
    source.close();
  });
});

it('Home prioritizes failures and blockers while retaining owners outside the displayed page', async () => {
  const scope = { sessionId: 'root', cwd: '/repo' };
  const doc = emptyDocument();
  const { host } = createHost([scope]);
  const source = createTasksChannel({ path: testPath, storeFor: () => new FakeStore(doc) }).start(host);
  await Promise.resolve();
  doc.tasks = Array.from({ length: 1001 }, (_, index) => ({ id: index + 1, subject: 'queue', status: 'pending' }));
  doc.tasks[0]!.blockedBy = [1001];
  doc.tasks[999]!.delegation = { requestId: 'r', agent: 'a', state: 'running', sessionId: 'child' };
  doc.tasks[1000]!.status = 'failed';
  host.sessions = () => Array.from({ length: 1001 }, () => scope);
  const projection = source.homeFor!(scope);
  expect(projection.coverage).toBe('partial');
  expect(projection.entities).toHaveLength(1000);
  expect(projection.entities.slice(0, 2).map((row) => row.kind)).toEqual(['blocked', 'failure']);
  expect(projection.entities.every((row) => row.relatedSessionIds?.includes('child'))).toBe(true);
  expect(projection.entities.some((row) => row.id.includes(':1000:'))).toBe(false);
  for (let id = 1; id <= 64; id++)
    doc.tasks[id]!.delegation = { requestId: 'r', agent: 'a', state: 'running', sessionId: 'child' + id };
  expect(source.homeFor!(scope)).toEqual({ coverage: 'partial', entities: [] });
  source.close();
});

describe('Activity navigation', () => {
  it('keeps continuations per connection, rejects stale requests and refreshes changed dependencies', async () => {
    const scope = { sessionId: 'inbox', cwd: '/repo' };
    const phone = { connectionId: 'phone' },
      web = { connectionId: 'web' };
    const { host, events } = createHost([scope]);
    const send = vi.fn(() => true);
    host.publishToConnection = send;
    const doc = document(1, 'first');
    doc.tasks = Array.from({ length: 1001 }, (_, i) => ({ id: i + 1, subject: 'row ' + i, status: 'pending' }));
    doc.tasks[0]!.blockedBy = [1001];
    doc.tasks[1000]!.status = 'in_progress';
    const channel = createTasksChannel({ path: testPath, storeFor: () => new FakeStore(doc) });
    const source = channel.start(host);
    await Promise.resolve();
    const payload = (device = phone) => source.payloadFor(scope, device) as WebTasksPayload;
    const first = payload();
    expect(Value.Check(TasksPayloadSchema, first)).toBe(true);
    // #1 waits on #1001, so it is a next dependent and follows every ready task.
    expect(first.tasks.map((t) => t.id)).toEqual([1001, 2, 3]);
    expect(first.paging).toMatchObject({ page: 1, pages: 334, offPage: 998, active: 1001, blocked: 1 });
    const next = { generation: first.paging!.generation, sequence: 0, continuation: first.paging!.next };
    channel.receive!(scope, next, phone);
    expect(send).toHaveBeenCalledTimes(1);
    const second = payload();
    expect(second.tasks.map((t) => t.id)).toEqual([4, 5, 6]);
    expect(second.paging?.page).toBe(2);
    channel.receive!(scope, next, phone);
    channel.receive!(scope, next, web);
    expect(send).toHaveBeenCalledTimes(1);
    expect(payload(web).paging?.page).toBe(1);
    events.publish(TASKS_CHANNEL_TYPE, scope.sessionId, {
      ...doc,
      rev: 2,
      tasks: [...doc.tasks, { id: 1111, status: 'completed', subject: 'done' }],
    });
    expect(payload().paging?.page).toBe(2);
    events.publish(TASKS_CHANNEL_TYPE, scope.sessionId, { ...doc, rev: 3, tasks: doc.tasks.slice(0, -1) });
    expect(payload().paging).toMatchObject({ page: 1, refreshed: true, blocked: 0 });
    channel.disconnected!(phone);
    expect(payload().paging?.generation).not.toBe(first.paging!.generation);
    source.close();
  });
  it('reaches completed history on demand and navigates back to the final active page', async () => {
    const scope = { sessionId: 's', cwd: '/repo' },
      device = { connectionId: 'a' };
    const { host } = createHost([scope]);
    const doc = document(1, 'one');
    doc.tasks = Array.from({ length: 9 }, (_, i) => ({
      id: i + 1,
      subject: 'row ' + i,
      status: i < 4 ? 'pending' : 'completed',
    }));
    const channel = createTasksChannel({ path: testPath, storeFor: () => new FakeStore(doc) });
    const source = channel.start(host);
    await Promise.resolve();
    const read = () => source.payloadFor(scope, device) as WebTasksPayload;
    const move = (direction: 'previous' | 'next') => {
      const page = read().paging!;
      channel.receive!(
        scope,
        { generation: page.generation, sequence: page.sequence, continuation: page[direction] },
        device,
      );
      return read().tasks.map((t) => t.id);
    };
    expect(move('next')).toEqual([4]);
    expect(move('next')).toEqual([9, 8, 7]);
    expect(move('next')).toEqual([6, 5]);
    expect(read().paging?.next).toBeUndefined();
    expect(move('previous')).toEqual([9, 8, 7]);
    expect(move('previous')).toEqual([4]);
    expect(move('previous')).toEqual([1, 2, 3]);
    source.close();
  });
});

it('coalesces refresh, isolates receipts, recovers unavailable and fences a newer direct commit', async () => {
  const scope = { sessionId: 'retry', cwd: '/repo' };
  const { events, host, published } = createHost([scope]);
  const store = new FakeStore(emptyDocument());
  const read = vi.spyOn(store, 'readAsync').mockImplementationOnce(async (_, fail) => {
    fail?.(new Error('unreadable'));
    return store.snapshot;
  });
  const channel = createTasksChannel({ path: testPath, storeFor: () => store });
  const source = channel.start(host);
  await Promise.resolve();
  const payload = (connectionId: string) => source.payloadFor(scope, { connectionId }) as WebTasksPayload;
  const refresh = (id: string) => channel.receive!(scope, { action: 'refresh', requestId: id }, { connectionId: id });
  expect(payload('one')).toMatchObject({ error: 'unavailable', capabilities: { refresh: true } });
  refresh('one');
  refresh('two');
  await Promise.resolve();
  expect(read).toHaveBeenCalledTimes(2);
  expect(payload('other').refreshRequestId).toBeUndefined();
  expect(payload('two')).toMatchObject({ refreshRequestId: 'two', summary: { total: 0 } });
  expect(payload('one').refreshRequestId).toBe('one');
  expect(payload('one').refreshRequestId).toBeUndefined();
  expect(published).toHaveLength(2);
  refresh('one');
  events.publish(TASKS_CHANNEL_TYPE, scope.sessionId, document(3, 'latest'));
  await Promise.resolve();
  expect(payload('one')).toMatchObject({ rev: 3, refreshRequestId: 'one' });
  expect(store.snapshot).toEqual(emptyDocument());
  source.close();
});

it('keeps authoritative totals and attention preview on every legacy page', async () => {
  const scope = { sessionId: 'board', cwd: '/repo' };
  const { host } = createHost([scope]);
  const doc = emptyDocument();
  for (let id = 1; id <= 17; id++)
    doc.tasks.push({ id, subject: String(id), status: id > 10 ? 'completed' : 'pending' });
  doc.tasks[9]!.status = 'failed';
  doc.tasks[7]!.blockedBy = [10];
  doc.tasks[8]!.status = 'in_progress';
  doc.tasks[8]!.delegation = { requestId: 'req', agent: 'worker', state: 'running', runId: 'run' };
  const channel = createTasksChannel({ path: testPath, storeFor: () => new FakeStore(doc) });
  const source = channel.start(host);
  await Promise.resolve();
  const viewer = { connectionId: 'phone' };
  const seen = new Set<number>();
  for (let i = 0; i < 7; i++) {
    const page = source.payloadFor(scope, viewer) as WebTasksPayload;
    expect(page.tasks.length).toBeLessThanOrEqual(3);
    expect(page.summary).toEqual({
      total: 17,
      completed: 7,
      failed: 1,
      inProgress: 1,
      waiting: 1,
      pending: 7,
      runningDelegations: 1,
      recurring: 0,
    });
    expect(page.preview?.map((t) => t.id)).toEqual([10, 9, 8]);
    for (const t of page.tasks) seen.add(t.id);
    if (page.paging?.next) channel.receive!(scope, { ...page.paging, continuation: page.paging.next }, viewer);
  }
  expect(seen.size).toBe(17);
  source.close();
});

it('shares the session API generation on replay, ordinary commits and refresh for recurring-only work', async () => {
  const scope = { sessionId: 'recurring', cwd: '/repo' };
  const { host, events } = createHost([scope]);
  const doc = document(7, 'daily');
  doc.tasks[0]!.timebox = { target: 1, window: '1d', zone: 'UTC', anchor: '2026-01-01T00:00:00Z' };
  doc.tasks[0]!.delegation = { agent: 'worker', requestId: 'request', state: 'requested' };
  const project = taskProjectionCache();
  const store = new FakeStore(doc);
  const channel = createTasksChannel({ path: testPath, storeFor: () => store });
  const source = channel.start(host);
  await Promise.resolve();
  const viewer = { connectionId: 'phone' };
  const api = createTaskHandler(async () => project(structuredClone(store.snapshot)));
  const commit = () => events.publish(TASKS_CHANNEL_TYPE, scope.sessionId, { document: store.snapshot, project });
  commit();
  const { generation } = project(doc);
  expect(source.payloadFor(scope, viewer)).toMatchObject({
    generation,
    summary: { total: 0, recurring: 1, runningDelegations: 1 },
    preview: [],
  });
  store.snapshot = { ...doc, rev: 8 };
  commit();
  channel.receive!(scope, { action: 'refresh', requestId: 'read' }, viewer);
  await Promise.resolve();
  expect(source.payloadFor(scope, viewer)).toMatchObject({ generation, rev: 8, refreshRequestId: 'read' });
  const detail = await api.fetch(new Request('https://local/tasks/1'));
  expect(await detail.json()).toMatchObject({ generation, rev: 8 });
  source.close();
});
