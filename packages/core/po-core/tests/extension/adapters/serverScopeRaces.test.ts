import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Cause, Context, Effect, Exit } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { defineRoot, defineRoute, defineService } from '../../../src/extensions/effectExtensionFile';
import { defineEffectServerPlugin } from '../../../src/extensions/effectServerPlugin';
import type { PoApiContext } from '../../../src/schemas/packageApi';
import { PoInvocation } from '../../../src/schemas/pluginAbi';
import { defineServiceContract } from '../../../src/schemas/serverScope';
import { PoServerScope } from '../../../src/server/serverScope';
import { disposeShares, pluginShare, type PluginShare } from '../../../src/server/serverScopeShare';
import { createPoServerHost } from '../../../src/services/serverHost';
import { scopePlugin } from '../../support/effectPlugin';

const LATE = defineServiceContract<{ late: true }>('test.late', { scope: 'session' });

async function served() {
  const context: PoApiContext = { scope: 'session', sessionId: 'session-1', cwd: '/repo', onNotice: vi.fn() };
  const host = createPoServerHost({ scope: 'session', context });
  const scope = await PoServerScope.open('session');
  await scope.serve({ host, platform: createNodePlatform() });
  return { host, scope };
}

/** A promise the test settles, and a signal that the plugin reached it. */
function barrier() {
  let arrive = (): void => undefined;
  let open = (): void => undefined;
  const reached = new Promise<void>((resolve) => (arrive = resolve));
  const gate = new Promise<void>((resolve) => (open = resolve));
  return {
    reached,
    wait: () => {
      arrive();
      return gate;
    },
    release: () => open(),
  };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

describe('PoServerScope mount races', () => {
  it('limits concurrent roots and holds the install queue until they finish', async () => {
    const { scope } = await served();
    const gates = Array.from({ length: 12 }, () => barrier());
    const names = gates.map((_, i) => 'worker-' + String(i));
    const reports: string[] = [];
    let running = 0;
    let peak = 0;
    const installing = scope.install(
      gates.map((gate, i) =>
        scopePlugin(names[i]!, async () => {
          peak = Math.max(peak, ++running);
          await gate.wait();
          running--;
        }),
      ),
      { onPackageSettled: ({ packageName }) => reports.push(packageName) },
    );
    const queued = vi.fn();
    const next = scope.install([
      scopePlugin('queued', () => {
        queued();
      }),
    ]);
    try {
      await Promise.all(gates.slice(0, 8).map((gate) => gate.reached));
      gates[2]!.release();
      await gates[8]!.reached;
      expect(peak).toBe(8);
      expect(queued).not.toHaveBeenCalled();
      for (const gate of gates) gate.release();
      expect(await installing).toEqual(names);
      expect(reports).toEqual(names);
      await next;
      expect(queued).toHaveBeenCalledTimes(1);
    } finally {
      for (const gate of gates) gate.release();
      await scope.dispose();
    }
  });
  it('publishes an independent branch while a slower provider holds back only its own reader', async () => {
    const { scope } = await served();
    const slow = barrier();
    const ready = barrier();
    const reader = vi.fn();
    const other = defineServiceContract<{ ok: true }>('test/other', { scope: 'session' });
    const installing = scope.install([
      defineEffectServerPlugin({
        name: 'slow',
        provides: { session: [LATE] },
        session: {
          roots: [
            defineRoot(Effect.promise(slow.wait), {
              services: [defineService(LATE, Effect.succeed({ late: true as const }))],
            }),
          ],
          contributions: {},
        },
      }),
      scopePlugin(
        'reader',
        () => {
          reader();
        },
        { inject: [LATE] },
      ),
      defineEffectServerPlugin({
        name: 'fast',
        provides: { session: [other] },
        session: {
          roots: [defineRoot(Effect.void, { services: [defineService(other, Effect.succeed({ ok: true as const }))] })],
          contributions: {},
        },
      }),
      scopePlugin(
        'fast-reader',
        () => {
          void ready.wait();
        },
        { inject: [other] },
      ),
    ]);
    try {
      await Promise.all([slow.reached, ready.reached]);
      expect(scope.resolve(other)).toEqual({ ok: true });
      expect(scope.resolve(LATE)).toBeUndefined();
      expect(reader).not.toHaveBeenCalled();
      slow.release();
      expect(await installing).toEqual(['slow', 'reader', 'fast', 'fast-reader']);
      expect(reader).toHaveBeenCalledTimes(1);
    } finally {
      slow.release();
      ready.release();
      await scope.dispose();
    }
  });
  it('retires invocation callbacks before a leased parent runtime is disposed', async () => {
    const host = await PoServerScope.open('host');
    const session = await PoServerScope.open('session', host);
    const released = vi.fn();
    const called = vi.fn();
    const capture = vi.fn<(invocation: Context.Service.Shape<typeof PoInvocation>) => void>();
    const captureInvocation = Effect.gen(function* () {
      const invocation = yield* PoInvocation;
      capture(invocation);
      const early = yield* Effect.promise(() => invocation.runExit(Effect.sync(called)));
      expect(Exit.isFailure(early) && Cause.hasInterruptsOnly(early.cause)).toBe(true);
    });
    const plugin = defineEffectServerPlugin({
      name: 'invocations',
      host: {
        roots: [defineRoot(captureInvocation.pipe(Effect.andThen(Effect.addFinalizer(() => Effect.sync(released)))))],
        contributions: {},
      },
      session: { roots: [defineRoot(captureInvocation)], contributions: {} },
    });
    const late = barrier();
    try {
      await host.install([plugin]);
      await session.install([plugin]);
      const [[outer], [inner]] = capture.mock.calls;
      expect(inner).not.toBe(outer);
      expect(await outer.runExit(Effect.fail('typed'))).toEqual(Exit.fail('typed'));
      const traceparent = `00-${'1'.repeat(32)}-${'2'.repeat(16)}-01`;
      const parent = await inner.runExit(Effect.currentParentSpan, { parent: { traceparent } });
      expect(parent).toMatchObject({ value: { traceId: '1'.repeat(32), spanId: '2'.repeat(16) } });
      const caller = new AbortController();
      caller.abort();
      const cancelled = await outer.runExit(Effect.sync(called), { signal: caller.signal });
      expect(Exit.isFailure(cancelled) && Cause.hasInterruptsOnly(cancelled.cause)).toBe(true);
      const running = outer.runExit(Effect.promise(late.wait).pipe(Effect.andThen(Effect.sync(called))));
      await late.reached;
      // Retiring closes admission at once and drains the in-flight call instead of cutting it off.
      const uninstalling = host.uninstall([plugin.name]);
      await new Promise((resolve) => setTimeout(resolve, 0));
      // A retiring generation answers typed RELOADING, so the caller can tell a swap gap from its own cancel.
      const stale = await outer.runExit(Effect.sync(called));
      expect(Exit.isFailure(stale) && Cause.squash(stale.cause)).toMatchObject({ code: 'reloading' });
      expect(released).not.toHaveBeenCalled();
      late.release();
      // The in-flight call finishes on the generation it started on.
      expect(await running).toEqual(Exit.void);
      await uninstalling;
      expect(await inner.runExit(Effect.succeed('alive'))).toEqual(Exit.succeed('alive'));
      expect(called).toHaveBeenCalledOnce();
    } finally {
      late.release();
      await host.dispose();
    }
    expect(released).toHaveBeenCalledOnce();
  });
  it('marks the scope closing before any teardown work runs', async () => {
    const { host, scope } = await served();
    const closing = scope.dispose();
    expect(scope.disposed).toBe(true);
    await expect(scope.install([scopePlugin('after-close')])).rejects.toThrow('disposed');
    await closing;
    host.dispose();
  });

  it('withdraws what a mount registered when the scope closes before the mount settles', async () => {
    const { host, scope } = await served();
    const gate = barrier();
    const cleanup = vi.fn();
    const plugin = scopePlugin('slow', async (_scope, mountHost) => {
      const registration = mountHost.registerApi({
        basePath: 'slow',
        start: () => ({ fetch: () => new Response('slow'), close: () => undefined }),
      });
      await gate.wait();
      return () => {
        cleanup();
        registration.dispose();
      };
    });

    const installing = expect(scope.install([plugin])).rejects.toThrow('disposed');
    await gate.reached;
    expect(host.mounted()).toEqual(['slow']);
    const closing = scope.dispose();
    gate.release();
    await closing;
    await installing;

    expect(host.mounted()).toEqual([]);
    expect(scope.loadedPackages()).toEqual([]);
    host.dispose();
  });

  it('releases a cleanup a timed-out mount owns late, and refuses its late binding', async () => {
    const { host, scope } = await served();
    const gate = barrier();
    const lateCleanup = vi.fn();
    let lateProvide: Promise<unknown> | undefined;
    const plugin = scopePlugin('late', async (pluginScope) => {
      await gate.wait();
      pluginScope.own(lateCleanup);
      lateProvide = pluginScope.provide(LATE, { late: true }).catch((error: unknown) => error);
    });
    const reports: string[] = [];

    await scope.install([plugin], {
      factoryTimeoutMs: 20,
      onNotice: vi.fn(),
      onPackageSettled: (report) => reports.push(report.outcome),
    });
    expect(reports).toEqual(['timed_out']);

    gate.release();
    await settle();
    expect(lateCleanup).toHaveBeenCalledTimes(1);
    await expect(lateProvide).resolves.toBeInstanceOf(Error);
    expect(scope.resolve(LATE)).toBeUndefined();

    await scope.dispose();
    expect(lateCleanup).toHaveBeenCalledTimes(1);
    host.dispose();
  });

  it('never publishes the surfaces of a mount that timed out', async () => {
    const { host, scope } = await served();
    const gate = barrier();
    const plugin = scopePlugin('late-surface', () => gate.wait(), {
      contributions: {
        api: [
          defineRoute({
            basePath: 'late-surface',
            start: () => ({ fetch: () => new Response('late'), close: () => undefined }),
          }),
        ],
      },
    });

    await scope.install([plugin], { factoryTimeoutMs: 20, onNotice: vi.fn() });
    gate.release();
    await settle();

    expect(host.mounted()).toEqual([]);
    await scope.dispose();
    host.dispose();
  });

  it('observes a late rejection from a timed-out mount without an unhandled rejection', async () => {
    const { host, scope } = await served();
    const gate = barrier();
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const plugin = scopePlugin('rejects-late', async () => {
        await gate.wait();
        throw new Error('late failure');
      });
      await scope.install([plugin], { factoryTimeoutMs: 20, onNotice: vi.fn() });
      gate.release();
      await settle();
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
      await scope.dispose();
      host.dispose();
    }
  });

  it('keeps a sibling scope running when one closes mid-mount', async () => {
    const parent = await PoServerScope.open('workspace');
    const context: PoApiContext = { scope: 'session', sessionId: 'a', cwd: '/repo', onNotice: vi.fn() };
    const hostA = createPoServerHost({ scope: 'session', context });
    const hostB = createPoServerHost({ scope: 'session', context: { ...context, sessionId: 'b' } });
    const a = await PoServerScope.open('session', parent);
    const b = await PoServerScope.open('session', parent);
    await a.serve({ host: hostA, platform: createNodePlatform() });
    await b.serve({ host: hostB, platform: createNodePlatform() });
    const gate = barrier();
    const registering = (name: string, wait?: () => Promise<void>) =>
      scopePlugin(name, async (_scope, mountHost) => {
        const registration = mountHost.registerApi({
          basePath: name,
          start: () => ({ fetch: () => new Response(name), close: () => undefined }),
        });
        await wait?.();
        return () => registration.dispose();
      });

    await b.install([registering('steady')]);
    const installing = expect(a.install([registering('slow', gate.wait)])).rejects.toThrow('disposed');
    await gate.reached;
    const closing = a.dispose();
    gate.release();
    await closing;
    await installing;

    expect(hostA.mounted()).toEqual([]);
    expect(hostB.mounted()).toEqual(['steady']);
    expect(b.loadedPackages().map((entry) => entry.packageName)).toEqual(['steady']);
    await parent.dispose();
    hostA.dispose();
    hostB.dispose();
  });
});

describe('keyed root retirement', () => {
  it('disposes a value that arrives after its tree closed exactly once and rejects the late acquire', async () => {
    const scope = await PoServerScope.open('host');
    let arrive = (_value: string): void => undefined;
    const pending = new Promise<string>((resolve) => (arrive = resolve));
    const dispose = vi.fn();
    const acquiring = scope.share<unknown>({}).acquire('late', () => pending, dispose);
    const rejected = expect(acquiring).rejects.toThrow('disposed');
    const closing = scope.dispose();
    arrive('value');
    await closing;
    await rejected;
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(dispose).toHaveBeenCalledWith('value');
  });

  it('bounds the wait for a value that never arrives and still disposes the rest', async () => {
    const stores = new Map<object, PluginShare>();
    const level = { level: 'host' as const, label: 'host', disposed: false };
    const share = pluginShare<unknown>({ owner: {}, scope: level, outer: [], stores, notice: vi.fn() });
    const dispose = vi.fn();
    await share.acquire('ready', () => 'ready', dispose);
    void share.acquire('stuck', () => new Promise<string>(() => undefined), dispose);
    const errors: unknown[] = [];
    await disposeShares(stores, (error) => errors.push(error), 10);
    expect(String(errors[0])).toContain('timed out after 10 ms');
    expect(dispose).toHaveBeenCalledWith('ready');
    expect(stores.size).toBe(0);
  });
});

describe('transaction follower visibility', () => {
  it('releases a follower stopped inside attach without stopping its sibling', async () => {
    const scope = await PoServerScope.open('session');
    const service = defineServiceContract<{ revision: number }>('test.stop-during-attach', { scope: 'session' });
    const stopped: number[] = [];
    const sibling: number[] = [];
    try {
      const stop = scope.follow(service, ({ revision }) => {
        stopped.push(revision);
        stop();
        return () => void stopped.push(-revision);
      });
      const stopSibling = scope.follow(service, ({ revision }) => {
        sibling.push(revision);
        return () => void sibling.push(-revision);
      });
      const withdraw = await scope.bind(service, { revision: 1 });
      expect(stopped).toEqual([1, -1]);
      expect(sibling).toEqual([1]);
      await withdraw();
      await scope.bind(service, { revision: 2 });
      stop();
      stopSibling();
      expect(stopped).toEqual([1, -1]);
      expect(sibling).toEqual([1, -1, 2, -2]);
    } finally {
      await scope.dispose();
    }
  });

  it('detaches a live follower once per binding and stops following after explicit release', async () => {
    const { scope, host } = await served();
    const provider = defineServiceContract<{ revision: number }>('test.live', { scope: 'session' });
    const seen: number[] = [];
    const value = { revision: 1 };
    let stop = (): void => undefined;
    try {
      const withdraw = await scope.bind(provider, value);
      await scope.install([
        scopePlugin('observer', (candidate) => {
          stop = candidate.follow(provider, (current) => {
            const revision = current.revision;
            seen.push(revision);
            return () => void seen.push(-revision);
          });
        }),
      ]);
      await withdraw();
      value.revision = 2;
      const withdrawAgain = await scope.bind(provider, value);
      stop();
      stop();
      await withdrawAgain();
      await scope.bind(provider, { revision: 3 });
    } finally {
      await scope.dispose();
      host.dispose();
    }
    expect(seen).toEqual([1, -1, 2, -2]);
  });

  it('keeps paired candidates isolated from outgoing followers', async () => {
    const { scope, host } = await served();
    const provider = defineServiceContract<{ revision: number }>('test.provider', { scope: 'session' });
    const seen: string[] = [];
    const detached: number[] = [];
    const install = (revision: number) =>
      scope.install([
        scopePlugin('paired', async (candidate) => {
          await candidate.provide(provider, { revision });
          candidate.follow(provider, (value) => {
            seen.push('P' + value.revision + '/C' + revision);
            return () => void detached.push(value.revision);
          });
        }),
      ]);
    try {
      await install(1);
      await install(2);
      expect(seen).toEqual(['P1/C1', 'P2/C2']);
      expect(detached).toEqual([1]);
    } finally {
      await scope.dispose();
      host.dispose();
    }
    expect(detached).toEqual([1, 2]);
  });

  it('clears a followed handle during a suspended request', async () => {
    const scope = await PoServerScope.open('session');
    const service = defineServiceContract<{ handle: object }>('test.request-handle', { scope: 'session' });
    const pause = barrier();
    const handle = {};
    let current: object | undefined;
    try {
      const withdraw = await scope.bind(service, { handle });
      const stop = scope.follow(service, (bound) => {
        current = bound.handle;
        return () => {
          current = undefined;
        };
      });
      const request = async () => {
        const before = current;
        await pause.wait();
        return { before, after: current };
      };
      const pending = request();
      await pause.reached;
      await withdraw();
      pause.release();
      expect(await pending).toEqual({ before: handle, after: undefined });
      stop();
    } finally {
      pause.release();
      await scope.dispose();
    }
  });
});
