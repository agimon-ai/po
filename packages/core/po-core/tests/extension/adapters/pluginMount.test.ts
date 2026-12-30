import { win32 } from 'node:path';

import { HostProcess, HostRuntime } from '@agimon-ai/po-contract';
import { createNodePlatform, createNodePlatformLayer } from '@agimon-ai/po-host-node';
import { Cause, Context, Deferred, Effect, Exit, type Fiber, Option, Path } from 'effect';
import { Digest } from 'effect/crypto';
import { expect, it, vi } from 'vitest';

import { defineRoot, defineService } from '../../../src/extensions/effectExtensionFile';
import { defineEffectServerPlugin } from '../../../src/extensions/effectServerPlugin';
import { PO_HOST_PROCESS_CONTRACT, PO_HOST_RUNTIME_CONTRACT } from '../../../src/schemas/hostServiceContracts';
import type { PoApiHandler } from '../../../src/schemas/packageApi';
import { PoInvocation } from '../../../src/schemas/pluginAbi';
import { defineServiceContract, PO_SERVER_SCOPE_CONTRACT } from '../../../src/schemas/serverScope';
import { makeGenerationGate } from '../../../src/server/generationGate';
import { mountLevel } from '../../../src/server/pluginMount';
import { registerStaged } from '../../../src/server/pluginMountPublish';
import { PoServerScope } from '../../../src/server/serverScope';
import { SessionMounts } from '../../../src/server/sessionMounts';
import { fenceHostApi } from '../../../src/services/hostServices/fence';
import { makePlatform } from '../../../src/services/makePlatform';
import { createPoServerHost } from '../../../src/services/serverHost';

it('reuses the session plan only within one workspace and build, with fresh scope grants and cleanup', async () => {
  const builds = vi.fn();
  const stopped = vi.fn();
  const root = defineRoot(
    Effect.gen(function* () {
      const scope = yield* PO_SERVER_SCOPE_CONTRACT;
      builds(scope);
      yield* Effect.addFinalizer(() => Effect.sync(() => stopped(scope)));
      return {};
    }),
  );
  const load = () => defineEffectServerPlugin({ name: 'scoped', session: { roots: [root], contributions: {} } });
  const plugin = load();
  const plans = new SessionMounts();
  expect(plans.plan(plugin)).toBe(plans.plan(plugin));
  expect(plans.plan(load())).not.toBe(plans.plan(plugin));
  expect(new SessionMounts().plan(plugin)).not.toBe(plans.plan(plugin));
  const workspace = await PoServerScope.open('workspace');
  const routers = ['a', 'b'].map((cwd) =>
    createPoServerHost({ scope: 'session', context: { scope: 'session', cwd, onNotice: vi.fn() } }),
  );
  const spy = vi.spyOn(SessionMounts.prototype, 'plan');
  try {
    const sessions = await Promise.all(
      routers.map(async (host) => {
        const session = await PoServerScope.open('session', workspace);
        await session.serve({ host, platform: createNodePlatform() });
        await session.install([plugin]);
        return session;
      }),
    );
    expect(spy).toHaveBeenCalledTimes(2);
    expect(spy.mock.results[0]!.value).toBe(spy.mock.results[1]!.value);
    expect(builds).toHaveBeenCalledTimes(2);
    expect(builds.mock.calls[0]![0]).not.toBe(builds.mock.calls[1]![0]);
    await sessions[0]!.dispose();
    expect(stopped).toHaveBeenCalledTimes(1);
  } finally {
    spy.mockRestore();
    await workspace.dispose();
    for (const host of routers) host.dispose();
  }
  expect(stopped).toHaveBeenCalledTimes(2);
});

it('inherits the served Windows path dialect but only grants injected host capabilities', async () => {
  const platform = await Effect.runPromise(
    makePlatform.pipe(
      Effect.provideService(
        Path.Path,
        Path.make({ ...Effect.runSync(Effect.provide(Path.Path, Path.layer)), ...win32 }),
      ),
      Effect.provide(createNodePlatformLayer()),
    ),
  );
  const host = await PoServerScope.open('host');
  const router = createPoServerHost({ scope: 'host', context: { scope: 'host', cwd: '/', onNotice: vi.fn() } });
  const sessionHost = createPoServerHost({
    scope: 'session',
    context: { scope: 'session', cwd: '/', onNotice: vi.fn() },
  });
  try {
    await host.serve({ host: router, platform });
    const session = await PoServerScope.open('session', host);
    await session.serve({ host: sessionHost, platform: createNodePlatform() });
    expect(host.service().resolve(PO_HOST_PROCESS_CONTRACT)).toBeDefined();
    const observed = vi.fn();
    const root = defineRoot(
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const scope = yield* PO_SERVER_SCOPE_CONTRACT;
        const runtime = yield* HostRuntime;
        expect(runtime).toBe(scope.resolve(PO_HOST_RUNTIME_CONTRACT));
        expect(runtime).not.toBe(platform.hostRuntime);
        observed(
          path.join('C:\\repo', 'file'),
          runtime.kind,
          yield* Effect.serviceOption(HostProcess),
          scope.resolve(PO_HOST_PROCESS_CONTRACT),
        );
        return {};
      }),
      { inject: [PO_HOST_RUNTIME_CONTRACT] },
    );
    await session.install([
      defineEffectServerPlugin({ name: 'dialect', session: { roots: [root], contributions: {} } }),
    ]);
    expect(platform.hostRuntime).toBeDefined();
    expect(observed).toHaveBeenCalledWith('C:\\repo\\file', platform.hostRuntime?.kind, Option.none(), undefined);
  } finally {
    await host.dispose();
    sessionHost.dispose();
    router.dispose();
  }
});

it.each([false, true])('provides paths and digests to roots and services (host overrides: %s)', async (override) => {
  const observed: string[] = [];
  const read = Effect.gen(function* () {
    const path = yield* Path.Path;
    const digest = yield* Digest.Digest;
    const hex = yield* digest.digestHex(Digest.sha256, new TextEncoder().encode('abc'));
    const id = `${path.join('a', 'b')}:${hex}`;
    observed.push(id);
    return { id };
  });
  const contract = defineServiceContract<{ id: string }>('test/platform', { scope: 'session' });
  const plugin = defineEffectServerPlugin({
    name: 'platform',
    session: {
      roots: [defineRoot(read, { services: [defineService(contract, read)] })],
      contributions: {},
    },
  });
  const host = createPoServerHost({
    scope: 'session',
    context: { scope: 'session', cwd: '/', onNotice: () => {} },
  });
  const path = Effect.runSync(Effect.provide(Path.Path, Path.layer));
  const base = override
    ? Context.make(Path.Path, { ...path, join: () => 'host' }).pipe(
        Context.add(Digest.Digest, {
          digest: () => Effect.succeed(new Uint8Array()),
          digestHex: () => Effect.succeed('hex'),
        }),
      )
    : Context.empty();
  const cleanups: (() => void | Promise<void>)[] = [];
  const signal = new AbortController().signal;
  try {
    await mountLevel({
      plugin,
      level: 'session',
      base,
      host,
      agent: undefined,
      share: {
        outer: () => [],
        run: () => () => {},
        acquire: async () => {
          throw new Error('unexpected lease');
        },
      },
      provide: async () => {},
      own: (cleanup) => cleanups.push(cleanup),
      signal,
      gate: makeGenerationGate(),
      onAbandonFailure: (error) => {
        throw error;
      },
    });
    const expected = override ? 'host:hex' : 'a/b:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
    expect(observed).toEqual([expected, expected]);
  } finally {
    for (const cleanup of cleanups.reverse()) await cleanup();
    host.dispose();
  }
});

it('registers only started handlers and keeps bound hooks on the exact stacked generation', async () => {
  const router = createPoServerHost({ scope: 'session', context: { scope: 'session', cwd: '/', onNotice: vi.fn() } });
  const activity = vi.fn();
  const hooks = new Set<NonNullable<PoApiHandler['retire']>>();
  const lifecycle = {
    registerRetire(retire: NonNullable<PoApiHandler['retire']>) {
      hooks.add(retire);
      return () => {
        hooks.delete(retire);
      };
    },
    onActivity: activity,
  };
  const cleanups: (() => void | Promise<void>)[] = [];
  const input = {
    plugin: { name: 'test' },
    level: 'session' as const,
    agent: undefined,
    gate: makeGenerationGate(),
    signal: new AbortController().signal,
    host: {
      ...router,
      registerApi: (api: Parameters<typeof router.registerApi>[0]) =>
        router.registerApi(
          fenceHostApi(api, () => true, undefined, lifecycle),
          'test',
        ),
    },
    own: (cleanup: () => void | Promise<void>) => cleanups.push(cleanup),
    onAbandonFailure: vi.fn(),
    onActivity: activity,
  };
  class Handler {
    calls: string[] = [];
    fetch() {
      return new Response(null);
    }
    upgrade() {
      this.calls.push('upgrade');
    }
    async retire({ reason }: { reason: string }) {
      this.calls.push(reason);
    }
    close() {
      this.calls.push('close');
    }
  }
  const first = new Handler();
  const api = { basePath: 'voice-media', start: () => first };
  await expect(
    registerStaged(
      {
        api: [
          api,
          {
            basePath: 'failed',
            start: () => {
              throw new Error('failed');
            },
          },
        ],
      },
      input,
      () => true,
    ),
  ).rejects.toThrow();
  expect(hooks.size).toBe(0);
  expect(first.calls).toEqual(['close']);
  const second = new Handler();
  await registerStaged({ api: [api] }, input, () => true);
  const [old] = hooks;
  await registerStaged(
    { api: [{ ...api, start: () => second }] },
    { ...input, gate: makeGenerationGate() },
    () => true,
  );
  const handler = router.handlerFor('voice-media')!;
  expect(hooks.size).toBe(2);
  const request = new Request('http://voice/status');
  handler.upgrade!(request, {} as never);
  await handler.fetch(request);
  expect(activity).not.toHaveBeenCalled();
  await handler.fetch(new Request('http://voice/client/connect', { method: 'POST' }));
  expect(activity).toHaveBeenCalledTimes(1);
  const retirement = { deadlineAtMs: 10, reason: 'reload' };
  await old(retirement);
  await cleanups[0]();
  expect(first.calls).toEqual(['close', 'reload', 'close']);
  expect(hooks.size).toBe(1);
  expect(hooks.has(old)).toBe(false);
  await handler.retire!(retirement);
  router.dispose();
  await cleanups[1]();
  expect(second.calls).toEqual(['upgrade', 'reload', 'close']);
  expect(hooks.size).toBe(0);
});

it.each([false, true])(
  'joins abort, repeated disposal and root finalizers (mount pending: %s)',
  async (duringMount) => {
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const finalizer = vi.fn(() => pending);
    const disposed = vi.fn();
    const contract = defineServiceContract<{ ok: boolean }>('test/joined', { scope: 'session' });
    const root = defineRoot(
      Effect.addFinalizer(() => Effect.promise(finalizer)),
      {
        services: [defineService(contract, Effect.succeed({ ok: true }))],
      },
    );
    const plugin = defineEffectServerPlugin({
      name: 'joined',
      provides: { session: [contract] },
      session: { roots: [root], contributions: {} },
    });
    let publish!: () => void;
    const publishing = new Promise<void>((resolve) => {
      publish = resolve;
    });
    const provide = vi.fn(() => (duringMount ? publishing : Promise.resolve()));
    const controller = new AbortController();
    const host = createPoServerHost({ scope: 'session', context: { scope: 'session', cwd: '/', onNotice: vi.fn() } });
    let close!: () => void | Promise<void>;
    const mounting = mountLevel({
      plugin,
      level: 'session',
      base: Context.empty(),
      host,
      agent: undefined,
      share: {
        outer: () => [],
        run: () => () => {},
        acquire: async () => {
          throw new Error('unexpected');
        },
        disposed,
      },
      provide,
      own: (cleanup) => {
        close = cleanup;
      },
      signal: controller.signal,
      gate: makeGenerationGate(),
      onAbandonFailure: vi.fn(),
    });
    if (duringMount) await vi.waitFor(() => expect(provide).toHaveBeenCalledOnce());
    else await mounting;
    controller.abort();
    const closing = close();
    expect(closing).toBeInstanceOf(Promise);
    expect(close()).toBe(closing);
    await vi.waitFor(() => expect(finalizer).toHaveBeenCalledTimes(1));
    expect(disposed).not.toHaveBeenCalled();
    finish();
    if (duringMount) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(disposed).not.toHaveBeenCalled();
      publish();
      await expect(mounting).rejects.toThrow();
    }
    await closing;
    expect(disposed).toHaveBeenCalledTimes(1);
    host.dispose();
  },
);

it('aborts staged acquisition on input.own disposal and waits for acquired resource finalizers and outer lease release', async () => {
  const events: string[] = [];
  const acquired = Deferred.makeUnsafe<void>();
  let releaseFinalizer!: () => void;
  const finalizerGate = new Promise<void>((resolve) => {
    releaseFinalizer = resolve;
  });
  const root = defineRoot(
    Effect.gen(function* () {
      yield* Effect.addFinalizer(() =>
        Effect.promise(async () => {
          events.push('root-finalizer-start');
          await finalizerGate;
          events.push('root-finalizer-end');
        }),
      );
      yield* Deferred.succeed(acquired, undefined);
      events.push('staging-acquired');
      return yield* Effect.never;
    }),
  );
  const plugin = defineEffectServerPlugin({
    name: 'staged-disposal',
    session: { roots: [root], contributions: {} },
  });
  const outerRelease = vi.fn(async () => {
    events.push('outer-lease-released');
  });
  const disposed = vi.fn(() => {
    events.push('disposed');
  });
  const host = createPoServerHost({ scope: 'session', context: { scope: 'session', cwd: '/', onNotice: vi.fn() } });
  let close!: () => void | Promise<void>;
  const mounting = mountLevel({
    plugin,
    level: 'session',
    base: Context.empty(),
    host,
    agent: undefined,
    share: {
      outer: () => [{ context: Context.empty(), levels: new Set(['host']), acquire: () => outerRelease }],
      run: () => () => {},
      acquire: async () => {
        throw new Error('unexpected');
      },
      disposed,
    },
    provide: async () => {},
    own: (cleanup) => {
      close = cleanup;
    },
    signal: new AbortController().signal,
    gate: makeGenerationGate(),
    onAbandonFailure: vi.fn(),
  });
  try {
    await Effect.runPromise(Deferred.await(acquired));
    const closing = close();
    await vi.waitFor(() => expect(events).toContain('root-finalizer-start'));
    expect(disposed).not.toHaveBeenCalled();
    expect(outerRelease).not.toHaveBeenCalled();
    releaseFinalizer();
    await expect(mounting).rejects.toThrow();
    await closing;
    expect(events).toEqual([
      'staging-acquired',
      'root-finalizer-start',
      'root-finalizer-end',
      'outer-lease-released',
      'disposed',
    ]);
    expect(disposed).toHaveBeenCalledTimes(1);
    expect(outerRelease).toHaveBeenCalledTimes(1);
  } finally {
    releaseFinalizer();
    host.dispose();
  }
});

it('preserves lease drain and returns a reloading exit when gate drain timeout aborts an active invocation', async () => {
  let invocation!: Context.Service.Shape<typeof PoInvocation>;
  const root = defineRoot(
    Effect.gen(function* () {
      invocation = yield* PoInvocation;
      return {};
    }),
  );
  const plugin = defineEffectServerPlugin({
    name: 'drain-timeout',
    session: { roots: [root], contributions: {} },
  });
  const gate = makeGenerationGate();
  const host = createPoServerHost({ scope: 'session', context: { scope: 'session', cwd: '/', onNotice: vi.fn() } });
  const cleanups: (() => void | Promise<void>)[] = [];
  await mountLevel({
    plugin,
    level: 'session',
    base: Context.empty(),
    host,
    agent: undefined,
    share: {
      outer: () => [],
      run: () => () => {},
      acquire: async () => {
        throw new Error('unexpected');
      },
    },
    provide: async () => {},
    own: (cleanup) => cleanups.push(cleanup),
    signal: new AbortController().signal,
    gate,
    onAbandonFailure: vi.fn(),
  });
  try {
    const started = Deferred.makeUnsafe<void>();
    const active = invocation.runExit(Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)));
    await Effect.runPromise(Deferred.await(started));

    const draining = gate.drain(50);
    const rejected = await invocation.runExit(Effect.succeed('late'));
    expect(Exit.isFailure(rejected)).toBe(true);
    if (Exit.isFailure(rejected)) {
      expect(String(Cause.squash(rejected.cause))).toMatch(/RELOADING|reloading/i);
    }

    const drained = await draining;
    expect(drained).toEqual({ drained: false, abandoned: 1 });
    const exit = await active;
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      expect(String(Cause.squash(exit.cause))).toMatch(/RELOADING|reloading/i);
    }
  } finally {
    for (const cleanup of cleanups.reverse()) await cleanup();
    host.dispose();
  }
});

it('returns an interrupted exit when an invocation fiber is interrupted without an aborted signal', async () => {
  let invocation!: Context.Service.Shape<typeof PoInvocation>;
  const root = defineRoot(
    Effect.gen(function* () {
      invocation = yield* PoInvocation;
      return {};
    }),
  );
  const plugin = defineEffectServerPlugin({
    name: 'self-interrupt',
    session: { roots: [root], contributions: {} },
  });
  const host = createPoServerHost({ scope: 'session', context: { scope: 'session', cwd: '/', onNotice: vi.fn() } });
  const cleanups: (() => void | Promise<void>)[] = [];
  await mountLevel({
    plugin,
    level: 'session',
    base: Context.empty(),
    host,
    agent: undefined,
    share: {
      outer: () => [],
      run: () => () => {},
      acquire: async () => {
        throw new Error('unexpected');
      },
    },
    provide: async () => {},
    own: (cleanup) => cleanups.push(cleanup),
    signal: new AbortController().signal,
    gate: makeGenerationGate(),
    onAbandonFailure: vi.fn(),
  });
  try {
    const started = Deferred.makeUnsafe<Fiber.Fiber<unknown, unknown>>();
    const cleaned = vi.fn();
    const active = invocation.runExit(
      Effect.gen(function* () {
        yield* Deferred.succeed(started, yield* Effect.fiber);
        return yield* Effect.never;
      }).pipe(Effect.onInterrupt(() => Effect.sync(cleaned))),
    );
    const fiber = await Effect.runPromise(Deferred.await(started));
    fiber.interruptUnsafe();

    const exit = await active;
    expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    expect(cleaned).toHaveBeenCalledOnce();
    expect(await invocation.runExit(Effect.fail('typed'))).toEqual(Exit.fail('typed'));
    const defect = await invocation.runExit(Effect.die(new Error('boom')));
    expect(Exit.isFailure(defect) && Cause.hasDies(defect.cause) && !Cause.hasInterrupts(defect.cause)).toBe(true);
    expect(Exit.isFailure(defect) && Cause.squash(defect.cause)).toMatchObject({ cause: { message: 'boom' } });

    // Cancelling through the signal stays a plain interrupt, even when a finalizer fails.
    const controller = new AbortController();
    const running = Deferred.makeUnsafe<void>();
    const cancelled = invocation.runExit(
      Deferred.succeed(running, undefined).pipe(
        Effect.andThen(Effect.never),
        Effect.onInterrupt(() => Effect.die(new Error('cleanup'))),
      ),
      { signal: controller.signal },
    );
    await Effect.runPromise(Deferred.await(running));
    controller.abort();
    expect(await cancelled).toEqual(Exit.interrupt());
  } finally {
    for (const cleanup of cleanups.reverse()) await cleanup();
    host.dispose();
  }
});

it('cancels and awaits active invocations on direct input.own disposal before retiring the layer owner', async () => {
  const events: string[] = [];
  let invocation!: Context.Service.Shape<typeof PoInvocation>;
  const root = defineRoot(
    Effect.gen(function* () {
      invocation = yield* PoInvocation;
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          events.push('root-finalized');
        }),
      );
      return {};
    }),
  );
  const plugin = defineEffectServerPlugin({
    name: 'own-disposal-invocation',
    session: { roots: [root], contributions: {} },
  });
  const gate = makeGenerationGate();
  const host = createPoServerHost({ scope: 'session', context: { scope: 'session', cwd: '/', onNotice: vi.fn() } });
  const disposed = vi.fn(() => {
    events.push('disposed');
  });
  let close!: () => void | Promise<void>;
  await mountLevel({
    plugin,
    level: 'session',
    base: Context.empty(),
    host,
    agent: undefined,
    share: {
      outer: () => [],
      run: () => () => {},
      acquire: async () => {
        throw new Error('unexpected');
      },
      disposed,
    },
    provide: async () => {},
    own: (cleanup) => {
      close = cleanup;
    },
    signal: new AbortController().signal,
    gate,
    onAbandonFailure: vi.fn(),
  });
  let releaseInvocationFinalizer!: () => void;
  const invocationFinalizerGate = new Promise<void>((resolve) => {
    releaseInvocationFinalizer = resolve;
  });
  try {
    const started = Deferred.makeUnsafe<void>();
    const active = invocation.runExit(
      Deferred.succeed(started, undefined).pipe(
        Effect.andThen(Effect.never),
        Effect.onInterrupt(() =>
          Effect.promise(async () => {
            events.push('invocation-finalizer-start');
            await invocationFinalizerGate;
            events.push('invocation-finalizer-end');
          }),
        ),
      ),
    );
    await Effect.runPromise(Deferred.await(started));

    const closing = close();
    await vi.waitFor(() => expect(events).toContain('invocation-finalizer-start'));
    expect(events).not.toContain('root-finalized');
    expect(disposed).not.toHaveBeenCalled();

    releaseInvocationFinalizer();
    const exit = await active;
    expect(Exit.isFailure(exit)).toBe(true);
    await closing;
    expect(events).toEqual(['invocation-finalizer-start', 'invocation-finalizer-end', 'root-finalized', 'disposed']);
    expect(disposed).toHaveBeenCalledTimes(1);
  } finally {
    releaseInvocationFinalizer();
    host.dispose();
  }
});
