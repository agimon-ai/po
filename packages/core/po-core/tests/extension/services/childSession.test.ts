import { createNodePlatform } from '@agimon-ai/po-host-node';
import { describe, expect, it, vi } from 'vitest';

import { bindGenerationContext } from '../../../src/server/generationGate';

bindGenerationContext(createNodePlatform().asyncContext);

import { generationContext, makeGenerationGate } from '../../../src/server/generationGate';
import { createPoChildSessionService } from '../../../src/systems/child/services/childSession';
import type {
  PoChildSessionRequest,
  PoChildSessionRuntime,
  PoChildSessionUsage,
} from '../../../src/systems/child/types/childSession';

function deferred<T = void>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T | PromiseLike<T>) => void;
  readonly reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

function request(runId = 'run-1'): PoChildSessionRequest {
  return {
    runId,
    parentSessionId: 'parent-1',
    scope: { rootSessionId: 'parent-1', scopeKey: runId },
    source: { kind: 'fresh' },
    agent: 'worker',
    task: 'Do the work.',
    cwd: '/repo',
    environment: {},
  };
}

function runtime(overrides: Partial<PoChildSessionRuntime> = {}): PoChildSessionRuntime {
  return {
    sessionId: 'child-1',
    prompt: vi.fn(() => new Promise<void>(() => undefined)),
    steer: vi.fn(async () => undefined),
    abort: vi.fn(async () => undefined),
    dispose: vi.fn(async () => undefined),
    ...overrides,
  };
}

function service(factory: (request: PoChildSessionRequest, signal?: AbortSignal) => Promise<PoChildSessionRuntime>) {
  let timestamp = 100;
  return createPoChildSessionService(factory, { now: () => timestamp++ });
}

describe('createPoChildSessionService', () => {
  it.each(['inline', 'background'])('owns provider leases for a %s child', async (mode) => {
    const parent = makeGenerationGate().admitRequest()!;
    const tools = makeGenerationGate();
    const provider = makeGenerationGate();
    const ready = deferred();
    const factoryContext = vi.fn();
    const sessions = service(async () => {
      factoryContext(generationContext.current());
      return runtime({
        prompt: async () => {
          await ready.promise;
          for (const name of ['discover', 'exec']) {
            tools.request(name, () => {
              if (!provider.admitBorrow()) throw new Error('Provider is reloading');
            });
          }
        },
      });
    });
    const handle = await parent.run(() => sessions.start(request(mode)));
    if (mode === 'background') parent.release();
    ready.resolve();
    await vi.waitFor(() => expect(handle.state()).toBe('completed'));
    expect(provider.borrowLeaseCount).toBe(0);
    expect(factoryContext).toHaveBeenCalledWith(undefined);
    parent.release();
  });

  it('rejects stale callers before allocating a child', async () => {
    const parent = makeGenerationGate().admitRequest()!;
    const factory = vi.fn(async () => runtime());
    const sessions = service(factory);
    const pending = parent.run(async () => {
      await Promise.resolve();
      return sessions.start(request());
    });
    parent.release();
    await expect(pending).rejects.toThrow('no longer active');
    expect(factory).not.toHaveBeenCalled();
  });
  it('publishes completion only after cleanup and replays it without retaining late subscribers', async () => {
    const prompt = deferred<string | void>();
    const dispose = deferred();
    const child = runtime({
      prompt: vi.fn(() => prompt.promise),
      dispose: vi.fn(() => dispose.promise),
    });
    const sessions = service(async () => child);
    const handle = await sessions.start(request());
    const events: Array<{ state: string; timestamp: number; message?: string }> = [];
    handle.subscribe((event) => events.push(event));

    expect(events).toEqual([{ runId: 'run-1', state: 'running', timestamp: 100 }]);
    prompt.resolve('final answer');
    await vi.waitFor(() => expect(child.dispose).toHaveBeenCalledOnce());
    expect(handle.state()).toBe('running');
    expect(sessions.get('run-1')).toBe(handle);

    dispose.resolve();
    await vi.waitFor(() => expect(handle.state()).toBe('completed'));
    expect(events.map((event) => event.state)).toEqual(['running', 'completed']);
    expect(events[1]).toMatchObject({ timestamp: 102, message: 'final answer' });
    expect(sessions.get('run-1')).toBeUndefined();

    const lateEvents: string[] = [];
    const unsubscribe = handle.subscribe((event) => lateEvents.push(event.state));
    expect(unsubscribe()).toBe(false);
    expect(lateEvents).toEqual(['completed']);
    await handle.dispose();
    expect(child.dispose).toHaveBeenCalledOnce();
  });

  it.each([
    ['completed', { state: 'completed', message: 'answer' }],
    ['failed', { state: 'failed', message: 'prompt failed' }],
    ['stopped', { state: 'stopped', message: 'Child session stopped.' }],
    ['cleanup-failed', { state: 'failed' }],
  ] as const)('records %s before a terminal observer immediately acknowledges it', async (ending, outcome) => {
    const prompt = deferred<string | void>();
    const markReported = vi.fn(async () => undefined);
    const child = runtime({
      prompt: () => prompt.promise,
      ...(ending === 'cleanup-failed'
        ? {
            dispose: async () => {
              throw new Error('cleanup failed');
            },
          }
        : {}),
    });
    const sessions = createPoChildSessionService(async () => child, {
      now: () => 100,
      store: { stored: async () => [], markReported },
    });
    const handle = await sessions.start(request());
    let acknowledgment: Promise<void> | undefined;
    handle.subscribe((event) => {
      if (event.state === 'completed' || event.state === 'failed' || event.state === 'stopped')
        acknowledgment = sessions.markReported!('run-1');
    });
    if (ending === 'stopped') await handle.stop();
    else if (ending === 'failed') prompt.reject(new Error('prompt failed'));
    else prompt.resolve('answer');

    await vi.waitFor(() => expect(markReported).toHaveBeenCalledOnce());
    await acknowledgment;
    expect(markReported).toHaveBeenCalledWith('run-1', {
      ...outcome,
      endedAt: 100,
    });
    if (ending === 'cleanup-failed') await expect(sessions.close()).rejects.toThrow('shutdown failed');
    else await sessions.close();
  });

  it('deduplicates usage rows and carries the final cost through cleanup and replay', async () => {
    const prompt = deferred<void>();
    const dispose = deferred();
    let usageListener: ((usage: PoChildSessionUsage) => void) | undefined;
    const unsubscribe = vi.fn();
    const child = runtime({
      prompt: vi.fn(() => prompt.promise),
      onUsage: vi.fn((listener: (usage: PoChildSessionUsage) => void) => {
        usageListener = listener;
        return unsubscribe;
      }),
      dispose: vi.fn(() => dispose.promise),
    });
    const sessions = service(async () => child);
    const handle = await sessions.start(request());
    const events: Array<{ state: string; cost?: number }> = [];
    handle.subscribe((event) => events.push(event));

    usageListener?.({ rowId: 'usage-1', cost: 1.25 });
    usageListener?.({ rowId: 'usage-1', cost: 10 });
    usageListener?.({ rowId: 'usage-2', cost: -0.25 });
    expect(events.at(-1)).toMatchObject({ state: 'running', cost: 1 });

    prompt.resolve();
    await vi.waitFor(() => expect(child.dispose).toHaveBeenCalledOnce());
    usageListener?.({ rowId: 'usage-3', cost: 0.5 });
    dispose.resolve();
    await vi.waitFor(() => expect(handle.state()).toBe('completed'));

    expect(events.at(-1)).toMatchObject({ state: 'completed', cost: 1.5 });
    expect(unsubscribe).toHaveBeenCalledOnce();
    const replay: Array<{ state: string; cost?: number }> = [];
    handle.subscribe((event) => replay.push(event));
    expect(replay).toEqual([{ runId: 'run-1', state: 'completed', timestamp: 105, cost: 1.5 }]);
  });

  it('keeps an owned transcript reader after the active handle completes', async () => {
    const readTranscriptPage = vi.fn(async () => ({
      entries: [],
      startCursor: null,
      endCursor: null,
      olderCursor: null,
      newerCursor: null,
      generation: 0,
      revision: 0,
      context: [],
    }));
    const child = runtime({ prompt: vi.fn(async () => 'done'), readTranscriptPage });
    const sessions = service(async () => child);
    const handle = await sessions.start(request());
    await vi.waitFor(() => expect(handle.state()).toBe('completed'));

    await expect(sessions.readTranscriptPage!('run-1', { limit: 10 })).resolves.toMatchObject({ entries: [] });
    expect(readTranscriptPage).toHaveBeenCalledWith({ limit: 10 }, undefined);
    await expect(sessions.start(request())).rejects.toThrow("Child run 'run-1' already exists.");

    await sessions.close();
    await expect(sessions.readTranscriptPage!('run-1', {})).rejects.toThrow('closed');
  });

  it('publishes prompt failure and disposes the runtime', async () => {
    const prompt = deferred();
    const child = runtime({ prompt: vi.fn(() => prompt.promise) });
    const sessions = service(async () => child);
    const handle = await sessions.start(request());
    const events: Array<{ state: string; message?: string }> = [];
    handle.subscribe((event) => events.push(event));

    prompt.reject(new Error('model failed'));

    await vi.waitFor(() => expect(handle.state()).toBe('failed'));
    expect(events.map((event) => event.state)).toEqual(['running', 'failed']);
    expect(events[1]?.message).toBe('model failed');
    expect(child.dispose).toHaveBeenCalledOnce();
  });

  it('stops once and does not replace stopped state when the prompt later settles', async () => {
    const prompt = deferred();
    const child = runtime({ prompt: vi.fn(() => prompt.promise) });
    const sessions = service(async () => child);
    const handle = await sessions.start(request());
    const events: string[] = [];
    handle.subscribe((event) => events.push(event.state));

    const first = handle.stop('cancelled');
    const second = handle.stop('ignored');
    await Promise.all([first, second]);
    prompt.resolve();
    await Promise.resolve();

    expect(events).toEqual(['running', 'stopped']);
    expect(handle.state()).toBe('stopped');
    expect(child.abort).toHaveBeenCalledOnce();
    expect(child.dispose).toHaveBeenCalledOnce();
  });

  it('reports a stopped run as stopped when its aborted prompt settles first', async () => {
    const prompt = deferred<string | void>();
    // Aborting a lane settles its prompt before the stop's own finish runs.
    const child = runtime({
      prompt: vi.fn(() => prompt.promise),
      abort: vi.fn(async () => prompt.resolve('partial answer')),
    });
    const sessions = service(async () => child);
    const handle = await sessions.start(request());
    const events: string[] = [];
    handle.subscribe((event) => events.push(event.state));

    await handle.stop('cancelled');
    await Promise.resolve();

    expect(events).toEqual(['running', 'stopped']);
  });

  it('restores a stored run under its own run id and forwards reports to the host store', async () => {
    const { source: _source, environment: _environment, ...stored } = { ...request(), meta: { identity: 'alan' } };
    const markReported = vi.fn(async () => undefined);
    const factory = vi.fn(async () => runtime());
    const sessions = createPoChildSessionService(factory, {
      now: () => 1,
      store: { stored: async () => [{ request: stored, settled: false }], markReported },
    });
    const intercom = { bindRuntime: vi.fn() };

    const handle = await sessions.restore!('run-1', { intercom });

    expect(factory).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: 'run-1',
        source: { kind: 'fresh' },
        environment: {},
        intercom,
        meta: { identity: 'alan' },
      }),
      undefined,
    );
    await expect(sessions.restore!('run-1')).resolves.toBe(handle);
    await expect(sessions.restore!('missing')).rejects.toThrow("No stored child run matches 'missing'.");
    await sessions.markReported!('run-1');
    expect(markReported).toHaveBeenCalledWith('run-1', undefined);
    await handle.dispose();
  });

  it('forwards how a run ended when it is reported', async () => {
    const markReported = vi.fn(async () => undefined);
    const prompt = deferred<string | void>();
    const sessions = createPoChildSessionService(async () => runtime({ prompt: vi.fn(() => prompt.promise) }), {
      now: () => 1,
      store: { stored: async () => [], markReported },
    });
    const handle = await sessions.start(request());
    prompt.reject(new Error('model failed'));
    await vi.waitFor(() => expect(handle.state()).toBe('failed'));

    await sessions.markReported!('run-1');
    expect(markReported).toHaveBeenCalledWith('run-1', { state: 'failed', endedAt: 1, message: 'model failed' });
  });

  it('detaches running children on close without a terminal event', async () => {
    const prompt = deferred<string | void>();
    const child = runtime({ prompt: vi.fn(() => prompt.promise) });
    const sessions = service(async () => child);
    const handle = await sessions.start(request());
    const events: string[] = [];
    handle.subscribe((event) => events.push(event.state));

    await sessions.close();
    // The detached lane settles its prompt; the run is not finished by it.
    prompt.resolve('late answer');
    await Promise.resolve();

    expect(events).toEqual(['running']);
    expect(handle.state()).toBe('running');
    expect(child.abort).not.toHaveBeenCalled();
    expect(child.dispose).toHaveBeenCalledOnce();
    await expect(handle.steer('more')).rejects.toThrow('no longer active');
  });

  it('reports a prompt aborted before a restart as stopped', async () => {
    const prompt = deferred();
    const child = runtime({ prompt: vi.fn(() => prompt.promise) });
    const sessions = service(async () => child);
    const handle = await sessions.start(request());
    const events: Array<{ state: string; message?: string }> = [];
    handle.subscribe((event) => events.push(event));

    prompt.reject(new DOMException('The child input was aborted.', 'AbortError'));

    await vi.waitFor(() => expect(handle.state()).toBe('stopped'));
    expect(events.at(-1)).toMatchObject({ state: 'stopped', message: 'The child input was aborted.' });
  });
  it('rejects duplicate run ids while the first runtime is starting', async () => {
    const created = deferred<PoChildSessionRuntime>();
    const sessions = service(async () => created.promise);
    const first = sessions.start(request());

    await expect(sessions.start(request())).rejects.toThrow("Child run 'run-1' already exists.");
    const child = runtime();
    created.resolve(child);
    const handle = await first;
    await handle.dispose();
  });

  it('disposes a runtime when startup is aborted during factory creation', async () => {
    const created = deferred<PoChildSessionRuntime>();
    const child = runtime();
    const sessions = service(async () => created.promise);
    const controller = new AbortController();
    const pending = sessions.start(request(), controller.signal);

    controller.abort(new Error('cancel startup'));
    created.resolve(child);

    await expect(pending).rejects.toThrow('cancel startup');
    expect(child.prompt).not.toHaveBeenCalled();
    expect(child.dispose).toHaveBeenCalledOnce();
    expect(sessions.get('run-1')).toBeUndefined();
  });

  it('keeps an admitted child running after its launching invocation ends', async () => {
    const child = runtime();
    const sessions = service(async () => child);
    const controller = new AbortController();
    const handle = await sessions.start(request(), controller.signal);

    controller.abort(new Error('launching invocation ended'));
    expect(child.abort).not.toHaveBeenCalled();
    expect(handle.state()).toBe('running');
    await handle.stop();
    expect(child.abort).toHaveBeenCalledOnce();
  });
  it('closes runtimes that finish starting during shutdown and rejects future starts', async () => {
    const created = deferred<PoChildSessionRuntime>();
    const child = runtime();
    const sessions = service(async () => created.promise);
    const pending = sessions.start(request());
    const closing = sessions.close();
    created.resolve(child);

    await expect(pending).rejects.toThrow('Child session startup was cancelled.');
    await closing;
    expect(child.prompt).not.toHaveBeenCalled();
    expect(child.dispose).toHaveBeenCalledOnce();
    await expect(sessions.start(request('run-2'))).rejects.toThrow('The Po child-session service is closed.');
    await expect(sessions.close()).resolves.toBeUndefined();
  });

  it('retains an owned transcript reader after completion and clears it on close', async () => {
    const readTranscriptPage = vi.fn(async () => ({
      entries: [],
      context: [],
      startCursor: null,
      endCursor: null,
      olderCursor: null,
      newerCursor: null,
      generation: 0,
      revision: 0,
    }));
    const child = runtime({ prompt: vi.fn(async () => undefined), readTranscriptPage });
    const sessions = service(async () => child);
    const handle = await sessions.start(request());
    await vi.waitFor(() => expect(handle.state()).toBe('completed'));

    expect(sessions.readTranscriptPage).toBeTypeOf('function');
    await expect(sessions.readTranscriptPage!('run-1', { limit: 10 })).resolves.toMatchObject({ entries: [] });
    expect(readTranscriptPage).toHaveBeenCalledWith({ limit: 10 }, undefined);
    await expect(sessions.start(request())).rejects.toThrow("Child run 'run-1' already exists.");

    await sessions.close();
    await expect(sessions.readTranscriptPage!('run-1', {})).rejects.toThrow('service is closed');
  });

  it('publishes cleanup failure and reports it during service shutdown', async () => {
    const cleanupError = new Error('lease release failed');
    const child = runtime({
      prompt: vi.fn(async () => undefined),
      dispose: vi.fn(async () => {
        throw cleanupError;
      }),
    });
    const sessions = service(async () => child);
    const handle = await sessions.start(request());
    const events: Array<{ state: string; message?: string }> = [];
    handle.subscribe((event) => events.push(event));

    await vi.waitFor(() => expect(handle.state()).toBe('failed'));
    expect(events.at(-1)).toMatchObject({
      state: 'failed',
      message: 'Child session cleanup failed: lease release failed',
    });
    await expect(handle.dispose()).rejects.toBe(cleanupError);
    await expect(sessions.close()).rejects.toMatchObject({
      name: 'AggregateError',
      message: 'Po child-session shutdown failed.',
    });
  });
});

it('restores 100 settled children in one listing without duplicate completion', async () => {
  const rows = Array.from({ length: 100 }, (_, index) => {
    const { source: _source, environment: _environment, ...saved } = request(String(index));
    return { request: saved, settled: true };
  });

  const index = new Map(rows.map((row) => [row.request.runId, row.request]));
  let lists = 0;

  const reports = new Set<string>();
  const sessions = createPoChildSessionService(async () => runtime({ prompt: async () => 'done' }), {
    now: Date.now,
    store: {
      async stored() {
        lists++;
        return rows;
      },
      async request(id) {
        return index.get(id);
      },
      async markReported(id) {
        reports.add(id);
      },
    },
  });
  let completions = 0;
  for (const row of await sessions.stored!()) {
    const handle = await sessions.restore!(row.request.runId);
    await new Promise<void>((resolve) =>
      handle.subscribe((event) => {
        if (event.state === 'completed') {
          completions++;
          resolve();
        }
      }),
    );
    await sessions.markReported!(handle.runId);
  }
  await sessions.close();
  expect(completions).toBe(100);
  expect(reports.size).toBe(100);
  expect(lists).toBe(1);
});

it('rechecks the active handle after a pending restore lookup', async () => {
  const pending = deferred<undefined>();
  const factory = vi.fn(async () => runtime());
  const sessions = createPoChildSessionService(factory, {
    now: Date.now,
    store: { stored: async () => [], request: () => pending.promise, markReported: async () => undefined },
  });
  const restoring = sessions.restore!('run-1');
  const active = await sessions.start(request());
  pending.resolve(undefined);
  await expect(restoring).resolves.toBe(active);
  expect(factory).toHaveBeenCalledOnce();
  await sessions.close();
});
