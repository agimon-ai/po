import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Data, Deferred, Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { defineRoot } from '../../../src/extensions/effectExtensionFile';
import { defineEffectServerPlugin } from '../../../src/extensions/effectServerPlugin';
import { PoHeadlessHost } from '../../../src/schemas/headless';
import { PoInvocation } from '../../../src/schemas/pluginAbi';
import { defineServiceContract } from '../../../src/schemas/serverScope';
import { bindGenerationContext } from '../../../src/server/generationGate';
import type { LoadedServerPackage } from '../../../src/server/serverPackages';
import { PoServerScope } from '../../../src/server/serverScope';
import type { PoServerPackageFailure } from '../../../src/types/server/serverScope';
import { scopePlugin } from '../../support/effectPlugin';

bindGenerationContext(createNodePlatform().asyncContext);

class TestFailure extends Data.TaggedError('TestFailure')<{ readonly message: string }> {}

const deferredEntry = (name: string, plugin: LoadedServerPackage['plugin']): LoadedServerPackage => ({
  plugin,
  retained: true,
  initiallyEligible: false,
  declaration: {
    packageName: name,
    entry: './index.ts',
    module: `/${name}.mjs`,
    scopes: ['session'],
    owners: [{ preset: 'coding', layer: 'tools' }],
    required: false,
  },
});

const headlessStub = {
  forOwner() {
    return this;
  },
} as never;

describe('on-demand plugin additions in live scope tree', () => {
  it('adds a provider to a running host and wakes a waiting consumer in an existing session', async () => {
    const cap = defineServiceContract<string>('test/on-demand-cap', { scope: 'host' });
    const seen: string[] = [];
    const host = await PoServerScope.open('host');
    const session = await PoServerScope.open('session', host);
    try {
      await host.install([scopePlugin('host-base', undefined, { level: 'host' })]);
      await session.install([
        scopePlugin(
          'session-consumer',
          (view) => {
            const value = view.resolve(cap);
            if (value !== undefined) seen.push(value);
          },
          { inject: [cap] },
        ),
      ]);
      expect(seen).toEqual([]);

      await host.install([
        scopePlugin(
          'host-late-provider',
          async (view) => {
            await view.provide(cap, 'v1');
          },
          { level: 'host' },
        ),
      ]);

      await vi.waitFor(() => expect(seen).toEqual(['v1']));
      expect(session.resolve(cap)).toBe('v1');
    } finally {
      await host.dispose();
    }
  });

  it('isolates an on-demand plugin added to one session from a sibling session', async () => {
    const localCap = defineServiceContract<string>('test/session-local-cap', { scope: 'session' });
    const host = await PoServerScope.open('host');
    const s1 = await PoServerScope.open('session', host);
    const s2 = await PoServerScope.open('session', host);
    try {
      await s1.install([
        scopePlugin('session-only', async (view) => {
          await view.provide(localCap, 's1-value');
        }),
      ]);
      expect(s1.resolve(localCap)).toBe('s1-value');
      expect(s2.resolve(localCap)).toBeUndefined();
      // host.resolve throws for a narrower-scope contract; verify only via sibling isolation.
      expect(s1.loadedPackages().map((p) => p.packageName)).toEqual(['session-only']);
      expect(s2.loadedPackages()).toEqual([]);
    } finally {
      await host.dispose();
    }
  });

  it('activates a deferred retained root on demand from an existing session and deduplicates concurrent activations', async () => {
    const mounted = vi.fn();
    const host = await PoServerScope.open('host');
    const session = await PoServerScope.open('session', host);
    try {
      await session.bind(PoHeadlessHost, headlessStub);
      const plugin = defineEffectServerPlugin({
        name: 'on-demand-root',
        session: {
          roots: [defineRoot(Effect.sync(() => mounted()))],
          contributions: {},
        },
      });
      await expect(session.install([deferredEntry('on-demand-root', plugin)])).resolves.toEqual([]);
      expect(mounted).not.toHaveBeenCalled();

      // Non-matching selection does not activate it.
      expect(session.installDeferred({ preset: 'coding', activeLayers: [] })).toBeUndefined();
      expect(mounted).not.toHaveBeenCalled();

      // Concurrent matching demand activations mount it once.
      const selection = { preset: 'coding', activeLayers: ['tools'] };
      const p1 = session.installDeferred(selection);
      const p2 = session.installDeferred(selection);
      expect(p1).toBeDefined();
      expect(p2).toBeDefined();
      const [r1, r2] = await Promise.all([p1!, p2!]);
      expect(r1).toContain('on-demand-root');
      expect(r2).toContain('on-demand-root');
      expect(mounted).toHaveBeenCalledTimes(1);
      expect(session.installDeferred(selection)).toBeUndefined();
    } finally {
      await host.dispose();
    }
  });

  it('borrows a compatible ancestor build during demand activation when host added a different build after defer', async () => {
    const events: string[] = [];
    const makeBuild = (version: string) => {
      const hostRoot = defineRoot(
        Effect.acquireRelease(
          Effect.sync(() => {
            events.push(`host:init:${version}`);
            return { version };
          }),
          () => Effect.sync(() => void events.push(`host:dispose:${version}`)),
        ),
      );
      const sessionRoot = defineRoot(
        Effect.gen(function* () {
          const outer = yield* hostRoot.tag;
          events.push(`session:init:${version}->${outer.version}`);
          return { version, outer: outer.version };
        }),
      );
      return defineEffectServerPlugin({
        name: 'deferred-mixed-pkg',
        host: { roots: [hostRoot], contributions: {} },
        session: { roots: [sessionRoot], contributions: {} },
      });
    };

    const host = await PoServerScope.open('host');
    const session = await PoServerScope.open('session', host);
    const notices: string[] = [];
    try {
      await session.bind(PoHeadlessHost, headlessStub);
      const buildA = makeBuild('A');
      const buildB = makeBuild('B');

      // Defer buildA on the session while host does not have the package yet.
      await session.install([deferredEntry('deferred-mixed-pkg', buildA)], {
        onNotice: (m) => notices.push(m),
      });
      expect(events).toEqual([]);

      // Host later installs buildB on demand.
      await host.install([buildB], { onNotice: (m) => notices.push(m) });
      expect(events).toEqual(['host:init:B']);

      // Now session activates its deferred root on demand: it must borrow buildB, not conflict or mount buildA.
      const activated = await session.installDeferred({ preset: 'coding', activeLayers: ['tools'] });
      expect(activated).toContain('deferred-mixed-pkg');
      expect(events).toEqual(['host:init:B', 'session:init:B->B']);
    } finally {
      await host.dispose();
    }
  });

  it('coordinates replacement of a provider together with a newly added plugin and rolls back both on descendant failure', async () => {
    const cap = defineServiceContract<number>('test/coord-cap', { scope: 'host' });
    const extraCap = defineServiceContract<string>('test/coord-extra', { scope: 'host' });
    const host = await PoServerScope.open('host');
    const session = await PoServerScope.open('session', host);
    const provider = (value: number) =>
      scopePlugin(
        'coord-provider',
        async (view) => {
          await view.provide(cap, value);
        },
        { level: 'host' },
      );
    const newcomer = scopePlugin(
      'coord-newcomer',
      async (view) => {
        await view.provide(extraCap, 'new');
      },
      { level: 'host' },
    );
    try {
      await host.install([provider(1)]);
      await session.install([
        scopePlugin(
          'coord-consumer',
          (view) => {
            if (view.resolve(cap) === 2) throw new Error('reject-v2');
          },
          { inject: [cap] },
        ),
      ]);

      // Mixed batch: replacement + new plugin. Descendant rejects v2 -> both roll back.
      await expect(host.reload([provider(2), newcomer])).rejects.toThrow();
      expect(session.resolve(cap)).toBe(1);
      expect(host.resolve(extraCap)).toBeUndefined();

      // Valid mixed batch commits both atomically.
      await host.reload([provider(3), newcomer]);
      expect(session.resolve(cap)).toBe(3);
      expect(host.resolve(extraCap)).toBe('new');
    } finally {
      await host.dispose();
    }
  });

  it('coordinates replacement of a package with host and session roots when session holds a structural lease', async () => {
    const events: string[] = [];
    const makeBuild = (version: string) => {
      const hostRoot = defineRoot(
        Effect.acquireRelease(
          Effect.sync(() => {
            events.push(`host:init:${version}`);
            return { version };
          }),
          () => Effect.sync(() => void events.push(`host:dispose:${version}`)),
        ),
      );
      const sessionRoot = defineRoot(
        Effect.acquireRelease(
          Effect.gen(function* () {
            const outer = yield* hostRoot.tag;
            events.push(`session:init:${version}->${outer.version}`);
            return { version, outer: outer.version };
          }),
          (state) => Effect.sync(() => void events.push(`session:dispose:${state.version}->${state.outer}`)),
        ),
      );
      return defineEffectServerPlugin({
        name: 'struct-coord-pkg',
        host: { roots: [hostRoot], contributions: {} },
        session: { roots: [sessionRoot], contributions: {} },
      });
    };

    const host = await PoServerScope.open('host');
    const session = await PoServerScope.open('session', host);
    const notices: string[] = [];
    try {
      const buildA = makeBuild('A');
      const buildB = makeBuild('B');
      await host.install([buildA], { onNotice: (m) => notices.push(m) });
      await session.install([buildA], { onNotice: (m) => notices.push(m) });
      expect(events).toEqual(['host:init:A', 'session:init:A->A']);

      // Cross-build guard: session trying to replace with buildB while host runs buildA must be refused.
      const failures: PoServerPackageFailure[] = [];
      await session.install([buildB], {
        onNotice: (m) => notices.push(m),
        onPackageFailed: (f) => failures.push(f),
      });
      expect(failures).toHaveLength(1);
      expect(failures[0]).toMatchObject({ packageName: 'struct-coord-pkg', previous: 'restored' });

      // Coordinated host reload upgrades both host and structural holder session to buildB.
      await host.reload([buildB], { onNotice: (m) => notices.push(m) });
      expect(events).toContain('host:init:B');
      expect(events).toContain('session:init:B->B');
    } finally {
      await host.dispose();
    }
  });

  it('keeps 100 live sessions working with a pinned PoInvocation operation and rolls back a failed replacement without forced cancellation or replay', async () => {
    const SESSION_COUNT = 100;
    const invocations = new Map<string, number>();

    const targetCap = defineServiceContract<number>('test/target-version', { scope: 'session' });
    const makeTargetPlugin = (version: number, failInit = false) =>
      scopePlugin('target-pkg', async (view) => {
        if (failInit) throw new Error(`target-fail-v${version}`);
        await view.provide(targetCap, version);
      });

    // Store invocation handles per session so we can drive a real PoInvocation lease.
    const handles = new Map<
      PoServerScope,
      { runPinned: (g: Deferred.Deferred<void>, s: Deferred.Deferred<void>) => Promise<string>; ping: () => string }
    >();
    const makeTrackedWorker = (version: string, session: PoServerScope, failInit = false) =>
      defineEffectServerPlugin({
        name: 'agent-worker',
        session: {
          roots: [
            defineRoot(
              Effect.gen(function* () {
                if (failInit) return yield* Effect.fail(new TestFailure({ message: `init-fail-${version}` }));
                const invocation = yield* PoInvocation;
                handles.set(session, {
                  runPinned: async (gate, started) => {
                    const exit = await invocation.runExit(
                      Effect.gen(function* () {
                        invocations.set(version, (invocations.get(version) ?? 0) + 1);
                        yield* Deferred.succeed(started, undefined);
                        yield* Deferred.await(gate);
                        return `completed-${version}`;
                      }),
                    );
                    if (exit._tag === 'Failure') throw new Error(`pinned-cancelled-${version}`);
                    return exit.value;
                  },
                  ping: () => `ok-${version}`,
                });
                return { version };
              }),
            ),
          ],
          contributions: {},
        },
      });

    const host = await PoServerScope.open('host');
    const sessions: PoServerScope[] = [];
    try {
      await host.install([scopePlugin('host-shared', undefined, { level: 'host' })]);
      const targetV1 = makeTargetPlugin(1);
      for (let i = 0; i < SESSION_COUNT; i++) {
        const s = await PoServerScope.open('session', host);
        sessions.push(s);
      }

      await Promise.all(sessions.map((s) => s.install([makeTrackedWorker('v1', s), targetV1])));
      for (const s of sessions) {
        expect(handles.get(s)?.ping()).toBe('ok-v1');
        expect(s.resolve(targetCap)).toBe(1);
      }

      // Start a pinned operation inside PoInvocation's generation gate on session 0.
      const pinnedStarted = Effect.runSync(Deferred.make<void>());
      const pinnedRelease = Effect.runSync(Deferred.make<void>());
      const pinnedResult = handles.get(sessions[0]!)!.runPinned(pinnedRelease, pinnedStarted);
      await Effect.runPromise(Deferred.await(pinnedStarted));
      expect(invocations.get('v1')).toBe(1);

      // Failed coordinated replacement on session 0 rolls back to v1 cleanly without interrupting the pinned call.
      const failures: PoServerPackageFailure[] = [];
      await expect(
        sessions[0]!.reload([makeTargetPlugin(2, true)], {
          onNotice: () => undefined,
          onPackageFailed: (f) => failures.push(f),
        }),
      ).resolves.toBeDefined();
      expect(failures).toHaveLength(1);
      expect(failures[0]).toMatchObject({ packageName: 'target-pkg', previous: 'restored' });
      expect(sessions[0]!.resolve(targetCap)).toBe(1);

      // Failed replacement of agent-worker itself on session 0 also leaves the pinned v1 operation alive.
      const workerFailures: PoServerPackageFailure[] = [];
      await sessions[0]!.reload([makeTrackedWorker('v2', sessions[0]!, true)], {
        onNotice: () => undefined,
        onPackageFailed: (f) => workerFailures.push(f),
      });
      expect(workerFailures).toHaveLength(1);
      expect(workerFailures[0]).toMatchObject({ packageName: 'agent-worker', previous: 'restored' });

      // All 99 unaffected sessions keep working with zero interruption.
      for (let i = 1; i < SESSION_COUNT; i++) {
        expect(handles.get(sessions[i]!)?.ping()).toBe('ok-v1');
        expect(sessions[i]!.resolve(targetCap)).toBe(1);
      }

      // Release the pinned operation: completes on v1 with no forced cancellation or replay.
      Effect.runSync(Deferred.succeed(pinnedRelease, undefined));
      await expect(pinnedResult).resolves.toBe('completed-v1');
      expect(invocations.get('v1')).toBe(1);

      // Valid on-demand addition to session 50 does not disturb any other session.
      const extraCap = defineServiceContract<string>('test/s50-extra', { scope: 'session' });
      await sessions[50]!.install([
        scopePlugin('s50-addon', async (view) => {
          await view.provide(extraCap, 'addon-ready');
        }),
      ]);
      expect(sessions[50]!.resolve(extraCap)).toBe('addon-ready');
      for (let i = 0; i < SESSION_COUNT; i++) {
        if (i === 50) continue;
        expect(sessions[i]!.resolve(extraCap)).toBeUndefined();
        expect(handles.get(sessions[i]!)?.ping()).toBe('ok-v1');
      }
    } finally {
      await host.dispose();
    }
  });

  it('suspends required and transitive consumers on host provider uninstall, restores on re-install, and notifies optional follower without disturbing unaffected siblings', async () => {
    const hostCap = defineServiceContract<string>('test/remove-readd-host-cap', { scope: 'host' });
    const derivedCap = defineServiceContract<string>('test/remove-readd-derived-cap', { scope: 'session' });
    const events: string[] = [];
    const host = await PoServerScope.open('host');
    const session = await PoServerScope.open('session', host);
    const otherSession = await PoServerScope.open('session', host);

    const makeHostProvider = (value: string) =>
      scopePlugin(
        'host-provider',
        async (view) => {
          events.push(`host:start:${value}`);
          await view.provide(hostCap, value);
          return () => {
            events.push(`host:stop:${value}`);
          };
        },
        { level: 'host' },
      );

    try {
      await host.install([makeHostProvider('v1')]);
      await session.install([
        scopePlugin(
          'required-consumer',
          async (view) => {
            const value = view.resolve(hostCap);
            events.push(`req:start:${value}`);
            await view.provide(derivedCap, `derived:${value}`);
            return () => {
              events.push(`req:stop:${value}`);
            };
          },
          { inject: [hostCap] },
        ),
        scopePlugin(
          'transitive-consumer',
          (view) => {
            const value = view.resolve(derivedCap);
            events.push(`trans:start:${value}`);
            return () => {
              events.push(`trans:stop:${value}`);
            };
          },
          { inject: [derivedCap] },
        ),
        scopePlugin('optional-follower', (view) => {
          events.push('opt:start');
          const stopFollow = view.follow(hostCap, (value) => {
            events.push(`opt:follow:${value}`);
            return () => {
              events.push(`opt:unfollow:${value}`);
            };
          });
          return () => {
            stopFollow();
            events.push('opt:stop');
          };
        }),
        scopePlugin('unaffected-sibling', () => {
          events.push('sibling:start');
          return () => {
            events.push('sibling:stop');
          };
        }),
      ]);
      await otherSession.install([
        scopePlugin('other-session-sibling', () => {
          events.push('other:start');
          return () => {
            events.push('other:stop');
          };
        }),
      ]);

      expect(session.resolve(hostCap)).toBe('v1');
      expect(session.resolve(derivedCap)).toBe('derived:v1');
      expect([...events].sort()).toEqual(
        [
          'host:start:v1',
          'req:start:v1',
          'trans:start:derived:v1',
          'opt:start',
          'opt:follow:v1',
          'sibling:start',
          'other:start',
        ].sort(),
      );

      // Remove the host provider: required and transitive consumers suspend, optional follower clears, siblings keep running.
      events.length = 0;
      await host.uninstall(['host-provider']);

      await vi.waitFor(() => {
        expect(session.resolve(hostCap)).toBeUndefined();
        expect(session.resolve(derivedCap)).toBeUndefined();
        expect(events).toContain('req:stop:v1');
        expect(events).toContain('trans:stop:derived:v1');
        expect(events).toContain('opt:unfollow:v1');
      });
      expect([...events].sort()).toEqual(
        ['host:stop:v1', 'opt:unfollow:v1', 'req:stop:v1', 'trans:stop:derived:v1'].sort(),
      );
      expect(session.loadedPackages().map((p) => p.packageName)).toEqual(['optional-follower', 'unaffected-sibling']);
      expect(session.snapshot().edges).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: hostCap.name, status: 'waiting', service: null }),
          expect.objectContaining({ name: derivedCap.name, status: 'waiting', service: null }),
        ]),
      );

      // Re-add the host provider with a new value: required and transitive consumers restore, optional follower receives v2.
      events.length = 0;
      await host.install([makeHostProvider('v2')]);

      await vi.waitFor(() => {
        expect(session.resolve(hostCap)).toBe('v2');
        expect(session.resolve(derivedCap)).toBe('derived:v2');
        expect(events).toContain('req:start:v2');
        expect(events).toContain('trans:start:derived:v2');
        expect(events).toContain('opt:follow:v2');
      });
      expect([...events].sort()).toEqual(
        ['host:start:v2', 'opt:follow:v2', 'req:start:v2', 'trans:start:derived:v2'].sort(),
      );
      expect(session.loadedPackages().map((p) => p.packageName)).toEqual([
        'required-consumer',
        'transitive-consumer',
        'optional-follower',
        'unaffected-sibling',
      ]);
    } finally {
      await host.dispose();
    }
  });
});
