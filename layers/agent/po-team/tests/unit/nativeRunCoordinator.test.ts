import type {
  PoChildSessionEvent,
  PoChildSessionHandle,
  PoChildSessionIntercom,
  PoChildSessionRequest,
  PoChildSessionService,
  PoChildSessionServiceProvider,
  PoStoredChildRun,
} from '@agimon-ai/po-core/childSession';
import type { TranscriptPage } from '@agimon-ai/po-core/sessionProtocol';
import { Effect, Exit } from 'effect';
import { describe, expect, it } from 'vitest';

import { AsyncJobTracker, type NativeAsyncJobProjection } from '../../src/services/asyncJobTracker';
import { NativeRunCoordinator, storedRunIdentity } from '../../src/services/nativeRunCoordinator';
import type { NativeRunProjectionSink } from '../../src/services/nativeRunProjection';
import type { CompletionNotifierContract } from '../../src/services/notify';
import type { RunResultFile } from '../../src/services/resultWatcher';
import { createSessionScope } from '../../src/services/sessionPaths';

class FakeHandle implements PoChildSessionHandle {
  readonly runId: string;
  private current: PoChildSessionEvent;
  private readonly listeners = new Set<(event: PoChildSessionEvent) => void>();
  readonly steerCalls: string[] = [];
  readonly stopCalls: Array<string | undefined> = [];
  disposeCalls = 0;
  subscribeFailure: Error | undefined;
  disposeFailure: Error | undefined;

  constructor(runId: string, timestamp: number) {
    this.runId = runId;
    this.current = { runId, state: 'running', timestamp };
  }

  state() {
    return this.current.state;
  }

  subscribe(listener: (event: PoChildSessionEvent) => void): () => void {
    if (this.subscribeFailure) throw this.subscribeFailure;
    this.listeners.add(listener);
    listener(this.current);
    return () => this.listeners.delete(listener);
  }

  async steer(message: string): Promise<void> {
    this.steerCalls.push(message);
  }

  async stop(reason?: string): Promise<void> {
    this.stopCalls.push(reason);
    this.emit({ runId: this.runId, state: 'stopped', timestamp: 40, message: reason });
  }

  async dispose(): Promise<void> {
    this.disposeCalls += 1;
    if (this.disposeFailure) throw this.disposeFailure;
    // A real handle finishes as stopped when disposed.
    this.emit({ runId: this.runId, state: 'stopped', timestamp: 50, message: 'Child session disposed.' });
  }

  emit(event: PoChildSessionEvent): void {
    this.current = event;
    for (const listener of this.listeners) listener(event);
  }
}

class FakeService implements PoChildSessionService {
  readonly handles = new Map<string, FakeHandle>();
  readonly requests: PoChildSessionRequest[] = [];
  readonly restoreCalls: Array<{ runId: string; live?: { readonly intercom?: PoChildSessionIntercom } }> = [];
  readonly markedReported: string[] = [];
  readonly abandoned: string[] = [];
  /** Run IDs with a stored conversation, readable after their handle is gone. */
  readonly transcripts = new Map<string, unknown[]>();
  closeCalls = 0;

  async readTranscriptPage(runId: string): Promise<TranscriptPage> {
    const entries = this.transcripts.get(runId);
    if (!entries) throw new Error(`Child run '${runId}' has no readable transcript.`);
    return { entries } as unknown as TranscriptPage;
  }

  async start(request: PoChildSessionRequest): Promise<PoChildSessionHandle> {
    this.requests.push(request);
    const handle = new FakeHandle(request.runId, 10);
    this.handles.set(request.runId, handle);
    return handle;
  }

  async restore(runId: string, live?: { readonly intercom?: PoChildSessionIntercom }): Promise<PoChildSessionHandle> {
    this.restoreCalls.push({ runId, ...(live ? { live } : {}) });
    const handle = new FakeHandle(runId, 10);
    this.handles.set(runId, handle);
    return handle;
  }

  async resume(runId: string): Promise<PoChildSessionHandle> {
    return this.start(request(runId, 'session-a'));
  }

  async abandon(runId: string): Promise<void> {
    this.abandoned.push(runId);
  }

  async markReported(runId: string): Promise<void> {
    this.markedReported.push(runId);
  }

  get(runId: string): PoChildSessionHandle | undefined {
    return this.handles.get(runId);
  }

  async close(): Promise<void> {
    this.closeCalls += 1;
  }
}

class FakeNotifier implements CompletionNotifierContract {
  readonly results: RunResultFile[] = [];
  delivered = true;
  attachHost(): void {}
  dispose(): void {}
  async deliver(result: RunResultFile): Promise<boolean> {
    this.results.push(result);
    return this.delivered;
  }
}

class FakeProjection implements NativeRunProjectionSink {
  readonly runs = new Map<string, NativeAsyncJobProjection>();

  publish(sessionId: string, projection: NativeAsyncJobProjection): void {
    this.runs.set(`${sessionId}:${projection.runId}`, projection);
  }

  dispose(sessionId: string): void {
    for (const key of this.runs.keys()) if (key.startsWith(`${sessionId}:`)) this.runs.delete(key);
  }
}

function request(runId: string, sessionId: string): PoChildSessionRequest {
  return {
    runId,
    parentSessionId: sessionId,
    scope: createSessionScope(sessionId),
    source: { kind: 'fresh' },
    agent: 'worker',
    task: `task-${runId}`,
    cwd: '/tmp',
    environment: {},
  };
}

function setup() {
  const service = new FakeService();
  const tracker = new AsyncJobTracker();
  const notifier = new FakeNotifier();
  const projection = new FakeProjection();
  const coordinator = new NativeRunCoordinator(
    { get: () => service } satisfies PoChildSessionServiceProvider,
    tracker,
    notifier,
    projection,
  );
  return { service, tracker, notifier, projection, coordinator };
}

describe('NativeRunCoordinator', () => {
  it.each([true, false])('fences delivery during resume (success: %s)', async (success) => {
    const { service, coordinator, tracker } = setup();
    const run = request('run-a', 'session-a');
    await coordinator.start('session-a', run);
    let release!: () => void;
    service.resume = async () => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      if (!success) throw new Error('resume failed');
      return service.start(run);
    };
    service.handles.get('run-a')!.emit({ runId: 'run-a', state: 'completed', timestamp: 30 });
    const resumed = coordinator.resume('session-a', run.scope, run, 'continue');
    await new Promise((resolve) => setImmediate(resolve));
    expect(service.markedReported).toEqual([]);
    expect(tracker.listBackgroundWork('session-a')).toHaveLength(1);
    release();
    if (success) await resumed;
    else await expect(resumed).rejects.toThrow('resume failed');
    await coordinator.close();
    expect(service.markedReported).toEqual(success ? [] : ['run-a']);
  });

  it('waits for an in-flight report before reusing its run id', async () => {
    const { service, coordinator } = setup();
    const run = request('run-a', 'session-a');
    await coordinator.start('session-a', run);
    const original = service.handles.get('run-a')!;
    let release!: () => void;
    service.markReported = () =>
      new Promise<void>((resolve) => {
        release = resolve;
      });
    original.emit({ runId: 'run-a', state: 'completed', timestamp: 30 });
    await new Promise((resolve) => setImmediate(resolve));
    const resumed = coordinator.resume('session-a', run.scope, run, 'continue');
    await new Promise((resolve) => setImmediate(resolve));
    expect(service.handles.get('run-a')).toBe(original);
    release();
    expect(await resumed).not.toBe(original);
    await coordinator.close();
  });

  it('keeps a resumed terminal leg and its waiter isolated from late delivery', async () => {
    const { service, tracker, notifier, coordinator } = setup();
    let deliver!: (value: boolean) => void;
    notifier.deliver = () =>
      new Promise((resolve) => {
        deliver = resolve;
      });
    const run = request('run-a', 'session-a');
    await coordinator.start('session-a', run);
    service.handles.get('run-a')!.emit({ runId: 'run-a', state: 'completed', timestamp: 30 });
    const waiter = coordinator.waitFor('session-a', 'run-a');
    await coordinator.resume('session-a', run.scope, run, 'continue', {
      identity: 'worker',
      inline: true,
      awaited: true,
    });
    let report!: () => void;
    service.markReported = () => {
      service.markedReported.push('run-a');
      return new Promise<void>((resolve) => {
        report = resolve;
      });
    };
    service.handles.get('run-a')!.emit({ runId: 'run-a', state: 'completed', timestamp: 40, message: 'second' });
    deliver(true);
    await new Promise((resolve) => setImmediate(resolve));
    expect(service.markedReported).toEqual(['run-a']);
    expect(tracker.listBackgroundWork('session-a')).toHaveLength(1);
    report();
    await expect(waiter.result).resolves.toMatchObject({ output: 'second' });
    expect(tracker.listBackgroundWork('session-a')).toEqual([]);
    await coordinator.close();
  });

  it.each(['missing', 'declined', 'rejected', 'persistence', 'task'])(
    'releases %s handoffs without reporting',
    async (mode) => {
      const { service, tracker, notifier } = setup();
      const coordinator = new NativeRunCoordinator(
        { get: () => service },
        tracker,
        mode === 'missing' ? undefined : notifier,
      );
      if (mode === 'declined') notifier.delivered = false;
      if (mode === 'rejected')
        notifier.deliver = async () => {
          throw new Error('offline');
        };
      if (mode === 'persistence')
        service.markReported = async () => {
          throw new Error('offline');
        };
      await coordinator.start('session-a', request('run-a', 'session-a'), {
        identity: 'worker',
        inline: false,
        ...(mode === 'task' ? { teamTask: { id: '1', subject: 'review' } } : {}),
      });
      service.handles.get('run-a')!.emit({ runId: 'run-a', state: 'completed', timestamp: 30 });
      await coordinator.close();
      if (mode === 'task') expect(notifier.results).toEqual([]);
      expect(service.markedReported).toEqual([]);
      expect(tracker.listBackgroundWork('session-a')).toEqual([]);
    },
  );

  it('releases a terminal notification already queued when close unsubscribes', async () => {
    const { service, tracker, notifier, coordinator } = setup();
    const handle = new FakeHandle('run-a', 10);
    // Model a callback already captured by the host before unsubscribe.
    const subscribe = handle.subscribe.bind(handle);
    handle.subscribe = (listener) => {
      subscribe(listener);
      return () => {};
    };
    service.start = async () => handle;
    await coordinator.start('session-a', request('run-a', 'session-a'));
    await coordinator.close();
    expect(notifier.results).toEqual([]);
    expect(service.markedReported).toEqual([]);
    expect(tracker.listBackgroundWork('session-a')).toEqual([]);
  });

  it('drains ordinary notifier deliveries and their acknowledgements on close', async () => {
    const { service, notifier, coordinator, tracker } = setup();
    let report!: () => void;
    service.markReported = async (runId) => {
      await new Promise<void>((resolve) => {
        report = resolve;
      });
      service.markedReported.push(runId);
    };
    let finish!: (value: boolean) => void;
    let closed = false;
    let closing!: Promise<void>;
    notifier.deliver = () => {
      closing = coordinator.close().then(() => {
        closed = true;
      });
      return new Promise((resolve) => {
        finish = resolve;
      });
    };
    await coordinator.start('session-a', request('run-a', 'session-a'));
    service.handles.get('run-a')!.emit({ runId: 'run-a', state: 'completed', timestamp: 30 });

    await new Promise((resolve) => setImmediate(resolve));
    expect(closed).toBe(false);
    expect(tracker.listBackgroundWork('session-a')).toHaveLength(1);
    finish(true);
    await new Promise((resolve) => setImmediate(resolve));
    expect(closed).toBe(false);
    expect(tracker.listBackgroundWork('session-a')).toHaveLength(1);
    report();
    await closing;
    expect(tracker.listBackgroundWork('session-a')).toEqual([]);
    expect(service.markedReported).toEqual(['run-a']);
  });
  it('settles a preinstalled awaited waiter only after silent durable acknowledgement', async () => {
    const { service, tracker, notifier, coordinator } = setup();
    let report!: () => void;
    service.markReported = async (runId) => {
      await new Promise<void>((resolve) => {
        report = resolve;
      });
      service.markedReported.push(runId);
    };
    const waiter = coordinator.waitFor('session-a', 'run-a');
    expect(() => coordinator.waitFor('session-a', 'run-a')).toThrow('already has a completion waiter');
    await coordinator.start('session-a', request('run-a', 'session-a'), {
      identity: 'inline-1',
      inline: true,
      awaited: true,
    });
    expect(service.requests[0]?.meta).toMatchObject({ awaited: true });
    let settled = false;
    const pending = waiter.result.then((value) => {
      settled = true;
      return value;
    });
    service.handles
      .get('run-a')!
      .emit({ runId: 'run-a', state: 'completed', timestamp: 30, message: 'Final assistant text' });
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(notifier.results).toEqual([]);
    report();
    await expect(pending).resolves.toEqual({ runId: 'run-a', status: 'completed', output: 'Final assistant text' });
    expect(service.markedReported).toEqual(['run-a']);
    expect(tracker.forSession('session-a', createSessionScope('session-a')).list()[0]).toMatchObject({
      status: 'completed',
    });
  });

  it('stops awaited children during shutdown while leaving ordinary children resumable', async () => {
    const { service, notifier, coordinator } = setup();
    const waiter = coordinator.waitFor('session-a', 'awaited');
    await coordinator.start('session-a', request('awaited', 'session-a'), {
      identity: 'inline-1',
      inline: true,
      awaited: true,
    });
    await coordinator.start('session-a', request('ordinary', 'session-a'));
    await coordinator.close();
    await expect(waiter.result).resolves.toMatchObject({
      status: 'stopped',
      error: expect.stringContaining('shutting down'),
    });
    expect(service.handles.get('awaited')?.stopCalls).toHaveLength(1);
    expect(service.handles.get('awaited')?.disposeCalls).toBe(0);
    expect(service.handles.get('ordinary')?.stopCalls).toHaveLength(0);
    expect(service.handles.get('ordinary')?.disposeCalls).toBe(1);
    expect(service.markedReported).toEqual(['awaited']);
    expect(notifier.results).toEqual([]);
  });

  it('settles an awaited waiter from its stopped child after the plugin invocation retires', async () => {
    const service = new FakeService();
    const retired = new AbortController();
    const coordinator = new NativeRunCoordinator({ get: () => service }, new AsyncJobTracker(), undefined, undefined, {
      runExit: async (program) => {
        const exit = await Effect.runPromiseExit(program, { signal: retired.signal });
        return retired.signal.aborted ? Exit.die(new Error('reloading')) : exit;
      },
    });
    const waiter = coordinator.waitFor('session-a', 'awaited');
    await coordinator.start('session-a', request('awaited', 'session-a'), {
      identity: 'inline-1',
      inline: true,
      awaited: true,
    });
    const closing = coordinator.waitFor('session-a', 'closing');
    await coordinator.start('session-a', request('closing', 'session-a'), {
      identity: 'inline-2',
      inline: true,
      awaited: true,
    });
    retired.abort();

    await service.handles.get('awaited')!.stop('retired');
    await expect(waiter.result).resolves.toMatchObject({ runId: 'awaited', status: 'stopped' });
    // A settled waiter is gone, so the same run can be awaited again.
    coordinator.waitFor('session-a', 'awaited').dispose();

    await coordinator.close();
    await expect(closing.result).resolves.toMatchObject({ runId: 'closing', status: 'stopped' });
    expect(coordinator.get('session-a', 'closing')).toBeUndefined();
  });

  it('classifies orphaned awaited children interrupted without restoring or notifying them', async () => {
    const { service, tracker, notifier, coordinator } = setup();
    const { source: _source, environment: _environment, ...stored } = request('run-a', 'session-a');
    const run: PoStoredChildRun = {
      request: { ...stored, meta: { identity: 'inline-1', inline: true, awaited: true } },
      settled: false,
    };
    await expect(coordinator.restore('session-a', run)).resolves.toBeUndefined();
    expect(service.restoreCalls).toEqual([]);
    expect(service.abandoned).toEqual(['run-a']);
    expect(service.markedReported).toEqual([]);
    expect(notifier.results).toEqual([]);
    expect(tracker.getNative('session-a', 'run-a')).toMatchObject({
      status: 'stopped',
      error: expect.stringContaining('Interrupted'),
    });
  });

  it('does not acknowledge orphaned awaited children when the host cannot abandon them', async () => {
    const { service, tracker, coordinator } = setup();
    const { source: _source, environment: _environment, ...stored } = request('run-a', 'session-a');
    const run: PoStoredChildRun = {
      request: { ...stored, meta: { identity: 'inline-1', inline: true, awaited: true } },
      settled: false,
    };
    const serviceWithoutAbandon: PoChildSessionService = service;
    serviceWithoutAbandon.abandon = undefined;
    const provider: PoChildSessionServiceProvider = { get: () => serviceWithoutAbandon };
    const unsupportedCoordinator = new NativeRunCoordinator(provider, tracker);
    await expect(unsupportedCoordinator.restore('session-a', run)).rejects.toThrow('cannot abandon');
    expect(service.markedReported).toEqual([]);
    expect(tracker.getNative('session-a', 'run-a')).toBeUndefined();
    await coordinator.close();
  });

  it('keeps review purpose on restored live, failed and request-trimmed projections', async () => {
    const { service, tracker, projection, coordinator } = setup();
    const { source: _source, environment: _environment, ...stored } = request('review', 'session-a');
    const meta = { identity: 'worker', inline: true, delivery: 'silent', purpose: 'background-review' };
    await coordinator.restore('session-a', { request: { ...stored, meta }, settled: false });
    for (const state of ['running', 'failed'] as const) {
      service.handles.get('review')!.emit({ runId: 'review', state, timestamp: 30 });
      expect(tracker.getNative('session-a', 'review')?.purpose).toBe(meta.purpose);
      expect(projection.runs.get('session-a:review')?.purpose).toBe(meta.purpose);
    }
    Object.assign(service, {
      finished: async () => [{ request: { ...stored, runId: 'old', meta: { purpose: meta.purpose } } }],
    });
    await coordinator.showFinished('session-a');
    expect(projection.runs.get('session-a:old')?.purpose).toBe(meta.purpose);
    await coordinator.close();
  });

  it('allows silent named completion independently of awaited child ownership', async () => {
    const { service, notifier, coordinator } = setup();
    const waiter = coordinator.waitFor('session-a', 'named');
    await coordinator.start('session-a', request('named', 'session-a'), {
      identity: 'worker-1',
      inline: false,
      delivery: 'silent',
    });
    service.handles.get('named')!.emit({ runId: 'named', state: 'completed', timestamp: 30, message: 'named output' });
    await expect(waiter.result).resolves.toMatchObject({ status: 'completed', output: 'named output' });
    expect(notifier.results).toEqual([]);
    expect(service.markedReported).toEqual(['named']);
    await coordinator.start('session-a', request('resumable', 'session-a'), {
      identity: 'worker-2',
      inline: false,
      delivery: 'silent',
    });
    await coordinator.close();
    expect(service.handles.get('resumable')?.stopCalls).toHaveLength(0);
    expect(service.handles.get('resumable')?.disposeCalls).toBe(1);
  });

  it('resolves an acknowledgement failure as a failed awaited result', async () => {
    const { service, coordinator, tracker } = setup();
    service.markReported = async () => {
      throw new Error('journal unavailable');
    };
    const waiter = coordinator.waitFor('session-a', 'run-a');
    await coordinator.start('session-a', request('run-a', 'session-a'), {
      identity: 'inline-1',
      inline: true,
      awaited: true,
    });
    service.handles.get('run-a')!.emit({ runId: 'run-a', state: 'completed', timestamp: 30, message: 'text' });
    await expect(waiter.result).resolves.toMatchObject({
      status: 'failed',
      error: expect.stringContaining('journal unavailable'),
    });
    expect(tracker.listBackgroundWork('session-a')).toEqual([]);
  });

  it('projects direct events and delivers one completion with the first event timestamp', async () => {
    const { service, tracker, notifier, projection, coordinator } = setup();
    await coordinator.start('session-a', request('run-a', 'session-a'));
    service.handles.get('run-a')!.emit({ runId: 'run-a', state: 'running', timestamp: 10 });
    service.handles.get('run-a')!.emit({ runId: 'run-a', state: 'completed', timestamp: 30, message: 'done' });
    service.handles.get('run-a')!.emit({ runId: 'run-a', state: 'completed', timestamp: 31, message: 'duplicate' });
    await new Promise((resolve) => setImmediate(resolve));

    expect(projection.runs.get('session-a:run-a')).toMatchObject({ status: 'completed', updatedAt: 30 });

    expect(tracker.getNative('session-a', 'run-a')).toMatchObject({
      status: 'completed',
      startedAt: 10,
      updatedAt: 30,
    });
    expect(coordinator.get('session-a', 'run-a')).toBeUndefined();
    expect(notifier.results).toHaveLength(1);
    expect(notifier.results[0]).toMatchObject({ runId: 'run-a', success: true, durationMs: 20 });
  });

  it('carries cumulative child usage, its reported config and the launch definition through every projection', async () => {
    const { service, tracker, projection, coordinator } = setup();
    await coordinator.start('session-a', request('run-a', 'session-a'), {
      identity: 'alan-worker-1',
      inline: false,
      agentDescription: 'Reviews changes.',
      agentFilePath: '/workspace/.po/agents/worker.md',
    });
    service.handles.get('run-a')!.emit({
      runId: 'run-a',
      state: 'running',
      timestamp: 20,
      cost: 1.25,
      tokens: 900,
      toolCount: 2,
      model: 'anthropic/claude-sonnet-5',
      thinking: 'off',
    });
    service.handles.get('run-a')!.emit({
      runId: 'run-a',
      state: 'completed',
      timestamp: 30,
      cost: 1.5,
      tokens: 1200,
      toolCount: 3,
      model: 'anthropic/claude-sonnet-5',
      thinking: 'off',
    });

    const expected = {
      cost: 1.5,
      tokens: 1200,
      toolCount: 3,
      model: 'anthropic/claude-sonnet-5',
      // Explicit off is a reported value, not an absent one.
      thinking: 'off',
      agentDescription: 'Reviews changes.',
      agentFilePath: '/workspace/.po/agents/worker.md',
    };
    expect(projection.runs.get('session-a:run-a')).toMatchObject(expected);
    expect(tracker.getNative('session-a', 'run-a')).toMatchObject(expected);
  });

  it('stores the run identity in the child request meta beside the launcher meta', async () => {
    const { service, coordinator } = setup();
    await coordinator.start(
      'session-a',
      { ...request('run-a', 'session-a'), meta: { launcher: 'tool' } },
      {
        identity: 'alan-worker-1',
        inline: true,
        agentFilePath: '/workspace/.po/agents/worker.md',
      },
    );
    await coordinator.start('session-a', request('run-b', 'session-a'));

    expect(service.requests[0]?.meta).toEqual({
      launcher: 'tool',
      identity: 'alan-worker-1',
      inline: true,
      agentFilePath: '/workspace/.po/agents/worker.md',
    });
    expect(service.requests[1]?.meta).toBeUndefined();
  });

  it('restores a stored run and tracks its handle with the stored identity', async () => {
    const { service, tracker, notifier, coordinator } = setup();
    const { source: _source, environment: _environment, ...stored } = request('run-a', 'session-a');
    const run: PoStoredChildRun = {
      request: { ...stored, meta: { identity: 'alan-worker-1', inline: false, agentDescription: 'Reviews changes.' } },
      settled: false,
    };
    const intercom = { bindRuntime: () => undefined } as unknown as PoChildSessionIntercom;

    const handle = await coordinator.restore('session-a', run, intercom);

    expect(service.restoreCalls).toEqual([{ runId: 'run-a', live: { intercom } }]);
    expect(coordinator.get('session-a', 'run-a')).toBe(handle);
    expect(storedRunIdentity(run)).toEqual({
      identity: 'alan-worker-1',
      inline: false,
      agentDescription: 'Reviews changes.',
    });
    service.handles.get('run-a')!.emit({ runId: 'run-a', state: 'completed', timestamp: 30, message: 'done' });
    await new Promise((resolve) => setImmediate(resolve));

    expect(tracker.getNative('session-a', 'run-a')).toMatchObject({
      identity: 'alan-worker-1',
      inline: false,
      agentDescription: 'Reviews changes.',
      status: 'completed',
    });
    expect(notifier.results[0]).toMatchObject({ runId: 'run-a', identity: 'alan-worker-1', summary: 'done' });

    // A settled run has no live child to talk to, so it is restored without an intercom.
    await coordinator.restore('session-a', { ...run, request: { ...run.request, runId: 'run-b' }, settled: true });
    expect(service.restoreCalls[1]).toEqual({ runId: 'run-b' });
  });

  it.each(['silent', 'notify'])('preserves %s delivery when replaying a settled background leg', async (delivery) => {
    const { service, notifier, coordinator } = setup();
    const { source: _source, environment: _environment, ...stored } = request('run-a', 'session-a');
    const meta = { identity: 'worker', inline: false, leg: 'resume', ...(delivery === 'silent' ? { delivery } : {}) };
    await coordinator.restore('session-a', { request: { ...stored, meta }, settled: true });
    const handle = service.handles.get('run-a')!;
    for (let i = 0; i < 2; i++) handle.emit({ runId: 'run-a', state: 'completed', timestamp: 30, message: 'done' });
    await coordinator.close();
    expect(service.markedReported).toEqual(['run-a']);
    expect(notifier.results).toEqual(
      delivery === 'silent' ? [] : [expect.objectContaining({ runId: 'run-a', leg: 'resume', summary: 'done' })],
    );
  });

  it('marks a run reported only after its completion was delivered', async () => {
    const { service, notifier, coordinator } = setup();
    await coordinator.start('session-a', request('run-a', 'session-a'));
    service.handles.get('run-a')!.emit({ runId: 'run-a', state: 'completed', timestamp: 30 });
    await new Promise((resolve) => setImmediate(resolve));
    expect(service.markedReported).toEqual(['run-a']);

    notifier.delivered = false;
    await coordinator.start('session-a', request('run-b', 'session-a'));
    service.handles.get('run-b')!.emit({ runId: 'run-b', state: 'failed', timestamp: 30, message: 'boom' });
    await new Promise((resolve) => setImmediate(resolve));
    expect(notifier.results.map((result) => result.runId)).toEqual(['run-a', 'run-b']);
    expect(service.markedReported).toEqual(['run-a']);
  });

  it('routes steer and stop through the typed handle and projects cancellation', async () => {
    const { service, tracker, coordinator } = setup();
    await coordinator.start('session-a', request('run-a', 'session-a'));
    await coordinator.steer('session-a', 'run-a', 'continue');
    await coordinator.stop('session-a', 'run-a', 'cancelled');

    expect(service.handles.get('run-a')?.steerCalls).toEqual(['continue']);
    expect(service.handles.get('run-a')?.stopCalls).toEqual(['cancelled']);
    expect(tracker.getNative('session-a', 'run-a')?.status).toBe('stopped');
  });

  it('isolates identical run identifiers across sessions', async () => {
    const { tracker, coordinator } = setup();
    const [first, second] = await Promise.all([
      coordinator.start('session-a', request('shared-run', 'session-a')),
      coordinator.start('session-b', request('shared-run', 'session-b')),
    ]);

    expect(
      tracker
        .forSession('session-a', createSessionScope('session-a'))
        .list()
        .map((job) => job.runId),
    ).toEqual(['shared-run']);
    expect(
      tracker
        .forSession('session-b', createSessionScope('session-b'))
        .list()
        .map((job) => job.runId),
    ).toEqual(['shared-run']);
    expect(coordinator.get('session-a', 'shared-run')).toBe(first);
    expect(coordinator.get('session-b', 'shared-run')).toBe(second);
  });

  it('disposes owned handles without closing the host-owned child service', async () => {
    const { service, coordinator } = setup();
    await coordinator.start('session-a', request('run-a', 'session-a'));

    await coordinator.close();
    await coordinator.close();

    expect(service.handles.get('run-a')?.disposeCalls).toBe(1);
    expect(service.closeCalls).toBe(0);
    expect(coordinator.get('session-a', 'run-a')).toBeUndefined();
  });
  it('never reports a run because the coordinator shut down', async () => {
    const { service, tracker, notifier, coordinator } = setup();
    await coordinator.start('session-a', request('run-a', 'session-a'));

    await coordinator.close();
    await new Promise((resolve) => setImmediate(resolve));

    expect(service.handles.get('run-a')?.disposeCalls).toBe(1);
    expect(notifier.results).toEqual([]);
    expect(service.markedReported).toEqual([]);
    expect(tracker.getNative('session-a', 'run-a')?.status).toBe('running');
  });

  it('reads a finished or restored run from its stored conversation and leaves other runs unread', async () => {
    const { service, coordinator } = setup();
    await coordinator.start('session-a', request('run-a', 'session-a'));
    service.transcripts.set('run-a', [{ type: 'message' }]);
    service.handles.get('run-a')!.emit({ runId: 'run-a', state: 'completed', timestamp: 30 });
    // Stored before a restart: this coordinator never held it.
    service.transcripts.set('run-old', [{ type: 'custom' }]);

    await expect(coordinator.readTranscript('session-a', 'run-a', 10)).resolves.toEqual([{ type: 'message' }]);
    await expect(coordinator.readTranscript('session-a', 'run-old', 10)).resolves.toEqual([{ type: 'custom' }]);
    await expect(coordinator.readTranscript('session-a', 'external-run', 10)).resolves.toBeUndefined();

    await coordinator.start('session-a', request('run-live', 'session-a'));
    await expect(coordinator.readTranscript('session-a', 'run-live', 10)).rejects.toThrow('no readable transcript');
  });

  it('rejects new children after shutdown', async () => {
    const { coordinator } = setup();
    await coordinator.close();

    await expect(coordinator.start('session-a', request('run-a', 'session-a'))).rejects.toThrow(
      'native Team run coordinator is closed',
    );
  });

  it('disposes a child when shutdown wins an in-flight start', async () => {
    const { service, coordinator } = setup();
    const originalStart = service.start.bind(service);
    let releaseStart!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseStart = resolve;
    });
    service.start = async (childRequest) => {
      await gate;
      return originalStart(childRequest);
    };

    const starting = coordinator.start('session-a', request('run-a', 'session-a'));
    await Promise.resolve();
    await coordinator.close();
    releaseStart();

    await expect(starting).rejects.toThrow('closed during child startup');
    expect(service.handles.get('run-a')?.disposeCalls).toBe(1);
    expect(coordinator.get('session-a', 'run-a')).toBeUndefined();
  });

  it('rejects missing session identity and missing child providers', async () => {
    const { tracker } = setup();
    const withoutProvider = new NativeRunCoordinator(undefined, tracker);

    await expect(withoutProvider.start('', request('run-a', 'session-a'))).rejects.toThrow('session identity');
    await expect(withoutProvider.start('session-a', request('run-a', 'session-a'))).rejects.toThrow(
      'child-session service is unavailable',
    );
  });

  it('cleans up a child when run registration cannot subscribe', async () => {
    const { service, coordinator } = setup();
    const originalStart = service.start.bind(service);
    service.start = async (childRequest) => {
      const handle = (await originalStart(childRequest)) as FakeHandle;
      handle.subscribeFailure = new Error('subscribe failed');
      return handle;
    };

    await expect(coordinator.start('session-a', request('run-a', 'session-a'))).rejects.toThrow('subscribe failed');
    expect(service.handles.get('run-a')?.disposeCalls).toBe(1);
    expect(coordinator.get('session-a', 'run-a')).toBeUndefined();
  });

  it('reports aggregate shutdown failures after releasing every run', async () => {
    const { service, coordinator } = setup();
    await coordinator.start('session-a', request('run-a', 'session-a'));
    await coordinator.start('session-a', request('run-b', 'session-a'));
    service.handles.get('run-a')!.disposeFailure = new Error('dispose a');
    service.handles.get('run-b')!.disposeFailure = new Error('dispose b');

    await expect(coordinator.close()).rejects.toThrow('Native Team run shutdown failed');
    expect(coordinator.get('session-a', 'run-a')).toBeUndefined();
    expect(coordinator.get('session-a', 'run-b')).toBeUndefined();
  });

  it('rejects control for missing native runs', async () => {
    const { coordinator } = setup();

    await expect(coordinator.steer('session-a', 'missing', 'continue')).rejects.toThrow('No active native run');
    await expect(coordinator.stop('session-a', 'missing')).rejects.toThrow('No active native run');
  });

  it('projects session ownership and a default completion summary', async () => {
    const { service, tracker, notifier, coordinator } = setup();
    await coordinator.start('session-a', request('run-a', 'session-a'));
    service.handles.get('run-a')!.emit({ runId: 'run-a', state: 'completed', timestamp: 25 });
    await new Promise((resolve) => setImmediate(resolve));

    expect(coordinator.status('session-a', 'run-a')).toMatchObject({ status: 'completed' });
    expect(coordinator.status('session-a', 'run-a')?.summary).toBeUndefined();
    expect(coordinator.status('session-b', 'run-a')).toBeUndefined();
    expect(tracker.getNative('session-a', 'run-a')?.error).toBeUndefined();
    expect(notifier.results[0]).toMatchObject({ summary: 'Native child run completed.' });
  });

  it('projects provider failure events without polling a status file', async () => {
    const { service, tracker, notifier, coordinator } = setup();
    await coordinator.start('session-a', request('run-a', 'session-a'));
    service.handles.get('run-a')!.emit({ runId: 'run-a', state: 'failed', timestamp: 25, message: 'boom' });
    await new Promise((resolve) => setImmediate(resolve));

    expect(tracker.getNative('session-a', 'run-a')).toMatchObject({ status: 'failed', error: 'boom' });
    expect(notifier.results[0]).toMatchObject({ success: false, summary: 'boom' });
  });
});
