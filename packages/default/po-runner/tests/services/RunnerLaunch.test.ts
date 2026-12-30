import { describe, expect, it, vi } from 'vitest';

import type { RunnerLaunchInput, RunnerLaunchOperations } from '../../src/exports/launch';
import { createRunnerLaunch } from '../../src/services/runnerLaunch';
import type { BashRunRequest, BashRunResult } from '../../src/types/bashRunService';
import type { RunnerRecord } from '../../src/types/runnerRegistry';

interface FixtureOptions {
  sessionId?: string;
  ownerSessionId?: string;
  getOwner?: (sessionId: string) => RunnerLaunchOperations | undefined;
}

function fixture(options: FixtureOptions = {}) {
  const record: RunnerRecord = {
    id: 'run-1',
    name: 'app',
    pid: 123,
    command: 'pnpm nx dev-start app',
    cwd: '/repo',
    logPath: '/logs/run-1.log',
    interactive: false,
    sessionId: 'owner',
    startedAt: 'now',
    state: 'running',
    promoted: true,
    backend: 'native',
    hostPid: 456,
  };
  let changed: () => void = () => undefined;
  const unsubscribe = vi.fn();
  const registry = {
    get: vi.fn(async () => record as RunnerRecord | undefined),
    listAll: vi.fn(async () => [record]),
    subscribe: vi.fn((listener: () => void, _sessionId: string) => {
      changed = listener;
      return unsubscribe;
    }),
  };
  const run = vi.fn(async (_request: BashRunRequest): Promise<BashRunResult> => ({
    kind: 'promoted',
    id: record.id,
    name: record.name,
    pid: record.pid,
    logPath: record.logPath,
    backend: 'native',
    reason: 'requested',
  }));
  const operations = {
    stop: vi.fn(async () => {
      record.state = 'completed';
      return { id: record.id, stopped: true };
    }),
    logs: vi.fn(async () => ({
      text: 'listening',
      lineCount: 1,
      totalLines: 1,
      fileSize: 9,
      completeBytes: 9,
      path: record.logPath,
      exists: true,
      truncated: false,
    })),
  };
  const ensureSession = vi.fn(async () => undefined);
  const watchRunner = vi.fn();
  const sessionId = options.sessionId ?? 'owner';
  const service = createRunnerLaunch({
    sessionId,
    ownerSessionId: options.ownerSessionId ?? sessionId,
    getOwner: options.getOwner ?? (() => undefined),
    runService: { run },
    registry,
    operations,
    ensureSession,
    watchRunner,
    assertAvailable: () => undefined,
  });
  const input: RunnerLaunchInput = {
    name: 'app',
    command: ['pnpm nx dev-start app'],
    cwd: '/repo',
    env: { SERVICE_PORT: '49123' },
    wakeOnExit: true,
  };
  return {
    service,
    input,
    record,
    registry,
    operations,
    run,
    ensureSession,
    watchRunner,
    unsubscribe,
    changed: () => changed(),
  };
}

describe('session-bound package launches', () => {
  it('uses native supervision and owner exit notices, returning detached views', async () => {
    const f = fixture();
    const view = await f.service.start(f.input);
    expect(f.ensureSession).toHaveBeenCalledWith('owner');
    expect(f.run).toHaveBeenCalledWith(
      expect.objectContaining({
        command: f.input.command[0],
        backend: 'native',
        background: true,
        sessionId: 'owner',
        env: f.input.env,
      }),
    );
    expect(f.watchRunner).toHaveBeenCalledWith('run-1');
    view.name = 'changed';
    expect(f.record.name).toBe('app');
    expect(await f.service.list()).toHaveLength(1);
    expect(f.registry.listAll).toHaveBeenCalledWith('owner');
    expect(await f.service.logs('run-1', { tail: 20 })).toBe('listening');
    expect(f.operations.logs).toHaveBeenCalledWith('run-1', { lines: 20 }, expect.any(Function));
    expect(await f.service.stop('run-1', 'done')).toMatchObject({ state: 'completed' });
    f.record.sessionId = 'foreign';
    await expect(f.service.get('run-1')).rejects.toThrow(/owned by this session/u);
    await expect(f.service.stop('run-1')).rejects.toThrow();
    expect(f.operations.stop).toHaveBeenCalledTimes(1);
  });

  it('rejects malformed input before lifeline or process side effects', async () => {
    const f = fixture();
    for (const bad of [
      null,
      { ...f.input, command: 'echo hello' },
      { ...f.input, command: [123] },
      { ...f.input, command: [] },
      { ...f.input, command: ['a', 'b'] },
      { ...f.input, command: [' '] },
      { ...f.input, name: 123 },
      { ...f.input, name: ' ' },
      { ...f.input, cwd: 123 },
      { ...f.input, cwd: ' ' },
      { ...f.input, wakeOnExit: 'yes' },
      { ...f.input, env: 'invalid' },
      { ...f.input, env: null },
      { ...f.input, env: [] },
      { ...f.input, env: { GOOD: 123 } },
      { ...f.input, env: { 'bad=name': 'x' } },
      { ...f.input, env: { GOOD: '\0' } },
    ])
      await expect(f.service.start(bad as RunnerLaunchInput)).rejects.toThrow();
    expect(f.ensureSession).not.toHaveBeenCalled();
    expect(f.run).not.toHaveBeenCalled();
    await expect(f.service.start(f.input, AbortSignal.abort())).rejects.toThrow();
    expect(f.run).not.toHaveBeenCalled();
  });

  it('rejects a promoted runner on a non-native backend without registering exit notices', async () => {
    const f = fixture();
    f.run.mockResolvedValueOnce({
      kind: 'promoted',
      id: 'run-1',
      name: 'app',
      pid: 123,
      logPath: '/logs/run-1.log',
      backend: 'rmux',
      reason: 'requested',
    });
    await expect(f.service.start(f.input)).rejects.toThrow(/failed to enter supervision/u);
    expect(f.watchRunner).not.toHaveBeenCalled();
    expect(f.registry.get).not.toHaveBeenCalled();
  });

  it('unsubscribes on disposal and refuses future operations', async () => {
    const f = fixture();
    const listener = vi.fn();
    f.service.onChange(listener);
    f.changed();
    expect(listener).toHaveBeenCalledTimes(1);
    expect(f.registry.subscribe).toHaveBeenCalledWith(expect.any(Function), 'owner');
    await f.service.dispose();
    f.changed();
    expect(listener).toHaveBeenCalledTimes(1);
    expect(f.unsubscribe).toHaveBeenCalledTimes(1);
    await expect(f.service.start(f.input)).rejects.toThrow(/disposed/u);
    await expect(f.service.list()).rejects.toThrow(/disposed/u);
    await expect(f.service.get('run-1')).rejects.toThrow(/disposed/u);
  });

  it('drains a racing launch before the session registry can close', async () => {
    const f = fixture();
    let finish: (result: BashRunResult) => void = () => undefined;
    const gate = new Promise<BashRunResult>((resolve) => {
      finish = resolve;
    });
    f.run.mockReturnValueOnce(gate);
    const launch = f.service.start(f.input);
    const rejected = expect(launch).rejects.toThrow(/cancelled/u);
    await vi.waitFor(() => expect(f.run).toHaveBeenCalledTimes(1));
    let drained = false;
    const dispose = f.service.dispose().then(() => {
      drained = true;
    });
    await Promise.resolve();
    expect(drained).toBe(false);
    finish({
      kind: 'promoted',
      id: 'run-1',
      name: 'app',
      pid: 123,
      logPath: '/logs/run-1.log',
      backend: 'native',
      reason: 'requested',
    });
    await rejected;
    await dispose;
    expect(f.operations.stop).toHaveBeenCalledWith('run-1', 'launch cancelled');
    expect(f.watchRunner).not.toHaveBeenCalled();
  });
});

const promoted: BashRunResult = {
  kind: 'promoted',
  id: 'run-1',
  name: 'app',
  pid: 123,
  logPath: '/logs/run-1.log',
  backend: 'native',
  reason: 'requested',
};

/** A child session whose launch routes to the owner session registered under `owner`. */
function routedFixture() {
  const owners = new Map<string, RunnerLaunchOperations>();
  const getOwner = vi.fn((sessionId: string) => owners.get(sessionId));
  const owner = fixture();
  owners.set('owner', owner.service);
  const child = fixture({ sessionId: 'child', ownerSessionId: 'owner', getOwner });
  return { owners, getOwner, owner, child, routed: child.service.forOwner() };
}

/** Holds the owner's next spawn until the test lets it finish. */
function gateNextRun(f: ReturnType<typeof fixture>) {
  let finish: (result: BashRunResult) => void = () => undefined;
  f.run.mockReturnValueOnce(
    new Promise<BashRunResult>((resolve) => {
      finish = resolve;
    }),
  );
  return { finish: () => finish(promoted) };
}

describe('trusted owner routing', () => {
  it('is feature-detectable, takes no owner argument, and exposes only the six operations', () => {
    const f = fixture();
    expect(typeof f.service.forOwner).toBe('function');
    expect(f.service.forOwner.length).toBe(0);
    expect(Object.keys(f.service.forOwner()).sort()).toEqual(['get', 'list', 'logs', 'onChange', 'start', 'stop']);
  });

  it('routes start, get, list, stop, logs and onChange to the owner and never to the child', async () => {
    const f = routedFixture();
    expect(await f.routed.start(f.owner.input)).toMatchObject({ id: 'run-1', backend: 'native' });
    expect(f.owner.ensureSession).toHaveBeenCalledWith('owner');
    expect(f.owner.run).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'owner', backend: 'native', env: f.owner.input.env }),
    );
    expect(await f.routed.get('run-1')).toMatchObject({ id: 'run-1' });
    expect(await f.routed.list()).toHaveLength(1);
    expect(await f.routed.logs('run-1', { tail: 20 })).toBe('listening');
    expect(await f.routed.stop('run-1', 'done')).toMatchObject({ state: 'completed' });
    expect(f.owner.operations.stop).toHaveBeenCalledWith('run-1', 'done', expect.any(Function));
    const listener = vi.fn();
    const unsubscribe = f.routed.onChange(listener);
    expect(f.owner.registry.subscribe).toHaveBeenCalledWith(expect.any(Function), 'owner');
    f.owner.changed();
    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
    expect(f.owner.unsubscribe).toHaveBeenCalledTimes(1);

    expect(f.getOwner).toHaveBeenCalledTimes(6);
    for (const [sessionId] of f.getOwner.mock.calls) expect(sessionId).toBe('owner');
    expect(f.child.run).not.toHaveBeenCalled();
    expect(f.child.ensureSession).not.toHaveBeenCalled();
    expect(f.child.watchRunner).not.toHaveBeenCalled();
    expect(f.child.registry.get).not.toHaveBeenCalled();
    expect(f.child.registry.listAll).not.toHaveBeenCalled();
    expect(f.child.registry.subscribe).not.toHaveBeenCalled();
    expect(f.child.operations.stop).not.toHaveBeenCalled();
    expect(f.child.operations.logs).not.toHaveBeenCalled();
  });

  it('resolves the owner on every call, so a replacement receives later calls', async () => {
    const f = routedFixture();
    await f.routed.list();
    const replacement = fixture();
    f.owners.set('owner', replacement.service);
    await f.routed.list();
    expect(f.owner.registry.listAll).toHaveBeenCalledTimes(1);
    expect(replacement.registry.listAll).toHaveBeenCalledTimes(1);
  });

  it('never takes an owner id from the caller', async () => {
    const f = routedFixture();
    f.owners.set('victim', fixture({ sessionId: 'victim' }).service);
    const forOwner = f.child.service.forOwner as (sessionId: string) => RunnerLaunchOperations;
    await forOwner('victim').list();
    expect(f.getOwner).toHaveBeenCalledExactlyOnceWith('owner');
    expect(f.owner.registry.listAll).toHaveBeenCalledTimes(1);
  });

  it('forces exit notices off on routed starts and still validates the caller input', async () => {
    const f = routedFixture();
    await f.routed.start({ ...f.owner.input, wakeOnExit: true });
    expect(f.owner.watchRunner).not.toHaveBeenCalled();
    expect(f.child.watchRunner).not.toHaveBeenCalled();
    await expect(
      f.routed.start({ ...f.owner.input, wakeOnExit: 'yes' } as unknown as RunnerLaunchInput),
    ).rejects.toThrow(/wakeOnExit/u);
    await expect(f.routed.start(null as unknown as RunnerLaunchInput)).rejects.toThrow();
    expect(f.owner.run).toHaveBeenCalledTimes(1);
    // The owner's own launches keep their notices.
    await f.owner.service.start(f.owner.input);
    expect(f.owner.watchRunner).toHaveBeenCalledWith('run-1');
  });

  it('lets a plain session target itself, with exit notices forced off', async () => {
    const holder: { service?: RunnerLaunchOperations } = {};
    const f = fixture({ getOwner: (sessionId) => (sessionId === 'owner' ? holder.service : undefined) });
    holder.service = f.service;
    await f.service.forOwner().start(f.input);
    expect(f.run).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'owner' }));
    expect(f.watchRunner).not.toHaveBeenCalled();
    expect(await f.service.forOwner().list()).toHaveLength(1);
  });

  it('refuses every routed operation when the owner is unavailable, before any spawn or child fallback', async () => {
    const f = routedFixture();
    f.owners.delete('owner');
    await expect(f.routed.start(f.owner.input)).rejects.toThrow('owner unavailable');
    await expect(f.routed.get('run-1')).rejects.toThrow('owner unavailable');
    await expect(f.routed.list()).rejects.toThrow('owner unavailable');
    await expect(f.routed.stop('run-1')).rejects.toThrow('owner unavailable');
    await expect(f.routed.logs('run-1')).rejects.toThrow('owner unavailable');
    expect(() => f.routed.onChange(vi.fn())).toThrow('owner unavailable');
    for (const side of [f.owner, f.child]) {
      expect(side.ensureSession).not.toHaveBeenCalled();
      expect(side.run).not.toHaveBeenCalled();
      expect(side.registry.get).not.toHaveBeenCalled();
      expect(side.registry.listAll).not.toHaveBeenCalled();
      expect(side.registry.subscribe).not.toHaveBeenCalled();
    }
  });

  it('fails closed without a registered owner, even for a session that is its own owner', async () => {
    const f = fixture();
    await expect(f.service.forOwner().start(f.input)).rejects.toThrow('owner unavailable');
    await expect(f.service.forOwner().list()).rejects.toThrow('owner unavailable');
    expect(f.run).not.toHaveBeenCalled();
    expect(f.registry.listAll).not.toHaveBeenCalled();
  });

  it('refuses a routed start to an owner that is closing but not yet unregistered, before any spawn', async () => {
    const f = routedFixture();
    await f.owner.service.dispose();
    await expect(f.routed.start(f.owner.input)).rejects.toThrow(/disposed/u);
    await expect(f.routed.list()).rejects.toThrow(/disposed/u);
    expect(f.owner.run).not.toHaveBeenCalled();
    expect(f.child.run).not.toHaveBeenCalled();
  });

  it('aborts a routed start still before handoff when the child disposes, and stops a late promotion', async () => {
    const f = routedFixture();
    const gate = gateNextRun(f.owner);
    const launch = f.routed.start(f.owner.input);
    const rejected = expect(launch).rejects.toThrow(/cancelled/u);
    await vi.waitFor(() => expect(f.owner.run).toHaveBeenCalledTimes(1));
    const signal = f.owner.run.mock.calls[0]?.[0].signal;
    expect(signal?.aborted).toBe(false);

    let drained = false;
    const disposing = f.child.service.dispose().then(() => {
      drained = true;
    });
    await Promise.resolve();
    expect(signal?.aborted).toBe(true);
    expect(drained).toBe(false);
    gate.finish();
    await rejected;
    await disposing;

    expect(f.owner.operations.stop).toHaveBeenCalledExactlyOnceWith('run-1', 'launch cancelled');
    expect(f.owner.watchRunner).not.toHaveBeenCalled();
    // Only the child's launch was released: the owner still serves and still launches.
    expect(await f.owner.service.list()).toHaveLength(1);
    await expect(f.owner.service.start(f.owner.input)).resolves.toMatchObject({ id: 'run-1' });
  });

  it('aborts a routed start from the caller signal and stops a late promotion', async () => {
    const f = routedFixture();
    const gate = gateNextRun(f.owner);
    const controller = new AbortController();
    const rejected = expect(f.routed.start(f.owner.input, controller.signal)).rejects.toThrow(/cancelled/u);
    await vi.waitFor(() => expect(f.owner.run).toHaveBeenCalledTimes(1));
    controller.abort();
    gate.finish();
    await rejected;
    expect(f.owner.operations.stop).toHaveBeenCalledExactlyOnceWith('run-1', 'launch cancelled');
    await expect(f.routed.start(f.owner.input, AbortSignal.abort())).rejects.toThrow();
    expect(f.owner.run).toHaveBeenCalledTimes(1);
  });

  it('stops the runner when the child releases while the owner is still reading the launched view', async () => {
    const f = routedFixture();
    let release: () => void = () => undefined;
    f.owner.registry.get.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve(f.owner.record);
        }),
    );
    const rejected = expect(f.routed.start(f.owner.input)).rejects.toThrow(/cancelled/u);
    await vi.waitFor(() => expect(f.owner.registry.get).toHaveBeenCalledTimes(1));
    // The runner is promoted but the caller has not received it: still before handoff.
    const replacement = fixture();
    f.owners.set('owner', replacement.service);
    const disposing = f.child.service.dispose();
    release();
    await rejected;
    await disposing;

    // Cleanup uses the owner the call resolved, not whichever owner is registered now.
    expect(f.owner.operations.stop).toHaveBeenCalledExactlyOnceWith('run-1', 'launch cancelled');
    expect(replacement.operations.stop).not.toHaveBeenCalled();
  });

  it('keeps handed-off runners and the owner when the child disposes, releasing only its own subscriptions', async () => {
    const f = routedFixture();
    await f.routed.start(f.owner.input);
    f.routed.onChange(vi.fn());
    const ownerListener = vi.fn();
    f.owner.service.onChange(ownerListener);

    await f.child.service.dispose();

    expect(f.owner.unsubscribe).toHaveBeenCalledTimes(1);
    expect(f.owner.operations.stop).not.toHaveBeenCalled();
    expect(await f.owner.service.get('run-1')).toMatchObject({ state: 'running' });
    f.owner.changed();
    expect(ownerListener).toHaveBeenCalledTimes(1);
    await expect(f.routed.get('run-1')).rejects.toThrow(/disposed/u);
    await expect(f.routed.start(f.owner.input)).rejects.toThrow(/disposed/u);
    expect(() => f.routed.onChange(vi.fn())).toThrow(/disposed/u);
    expect(f.owner.run).toHaveBeenCalledTimes(1);
  });

  it('reports every subscription cleanup failure after releasing all subscriptions', async () => {
    const f = routedFixture();
    const failures = [new Error('first cleanup failed'), new Error('second cleanup failed')];
    const releaseOther = vi.fn();
    f.owner.registry.subscribe
      .mockReturnValueOnce(
        vi.fn(() => {
          throw failures[0];
        }),
      )
      .mockReturnValueOnce(
        vi.fn(() => {
          throw failures[1];
        }),
      )
      .mockReturnValueOnce(releaseOther);
    f.routed.onChange(vi.fn());
    f.routed.onChange(vi.fn());
    f.routed.onChange(vi.fn());

    await expect(f.child.service.dispose()).rejects.toMatchObject({ errors: failures });
    expect(releaseOther).toHaveBeenCalledExactlyOnceWith();
  });

  it('wraps a non-Error subscription failure and preserves its cause', async () => {
    const f = fixture();
    const cause = 'unsubscribe failed';
    // A disposer can propagate an arbitrary AbortSignal reason from external code.
    const signal = AbortSignal.abort(cause);
    f.unsubscribe.mockImplementation(() => signal.throwIfAborted());
    f.service.onChange(vi.fn());

    const disposal = f.service.dispose();
    await expect(disposal).rejects.toBeInstanceOf(Error);
    await expect(disposal).rejects.toHaveProperty('cause', cause);
  });
  it('drains pending routed starts and releases other subscriptions even when one cleanup throws', async () => {
    const f = routedFixture();
    const cleanupFailure = new Error('unsubscribe failed');
    const releaseOther = vi.fn();
    f.owner.registry.subscribe
      .mockReturnValueOnce(
        vi.fn(() => {
          throw cleanupFailure;
        }),
      )
      .mockReturnValueOnce(releaseOther);
    f.routed.onChange(vi.fn());
    f.routed.onChange(vi.fn());
    const gate = gateNextRun(f.owner);
    const rejected = expect(f.routed.start(f.owner.input)).rejects.toThrow(/cancelled/u);
    await vi.waitFor(() => expect(f.owner.run).toHaveBeenCalledTimes(1));

    let settled = false;
    const disposing = f.child.service.dispose().finally(() => {
      settled = true;
    });
    const disposalError = disposing.catch((error: unknown) => error);
    await Promise.resolve();
    await Promise.resolve();
    const settledBeforePromotion = settled;
    gate.finish();
    await rejected;
    expect(await disposalError).toBe(cleanupFailure);

    expect(settledBeforePromotion).toBe(false);
    expect(releaseOther).toHaveBeenCalledExactlyOnceWith();
    expect(f.owner.operations.stop).toHaveBeenCalledExactlyOnceWith('run-1', 'launch cancelled');
    expect(await f.owner.service.list()).toHaveLength(1);
  });

  it('drains a routed start still in flight when the owner disposes', async () => {
    const f = routedFixture();
    const gate = gateNextRun(f.owner);
    const rejected = expect(f.routed.start(f.owner.input)).rejects.toThrow(/cancelled/u);
    await vi.waitFor(() => expect(f.owner.run).toHaveBeenCalledTimes(1));
    let drained = false;
    const disposing = f.owner.service.dispose().then(() => {
      drained = true;
    });
    await Promise.resolve();
    expect(drained).toBe(false);
    gate.finish();
    await rejected;
    await disposing;
    expect(drained).toBe(true);
    expect(f.owner.operations.stop).toHaveBeenCalledExactlyOnceWith('run-1', 'launch cancelled');
    expect(f.owner.watchRunner).not.toHaveBeenCalled();
  });
});
