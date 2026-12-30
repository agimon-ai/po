import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Cause, Context, Deferred, Effect, Exit } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { defineRoot } from '../../src/extensions/effectExtensionFile';
import { defineEffectServerPlugin, type PoEffectServerPlugin } from '../../src/extensions/effectServerPlugin';
import type { PoApiContext } from '../../src/schemas/packageApi';
import { PoInvocation } from '../../src/schemas/pluginAbi';
import {
  defineServiceContract,
  PO_SERVER_SCOPE_CONTRACT,
  type PoServerScopeService,
} from '../../src/schemas/serverScope';
import { bindGenerationContext } from '../../src/server/generationGate';
import { PoServerScope } from '../../src/server/serverScope';
import { createPoServerHost } from '../../src/services/serverHost';
import { scopePlugin } from '../support/effectPlugin';

bindGenerationContext(createNodePlatform().asyncContext);

// Step 0 characterization harness for the fault-tolerant per-plugin reload plan (P1, P2, P4).
// Every it.fails documents a defect today and names the plan step expected to flip it to a plain it.

type Invocation = Context.Service.Shape<typeof PoInvocation>;
interface Version {
  readonly version: string;
}

const A = defineServiceContract<Version>('test/reload-faults/a', { scope: 'session' });
const B = defineServiceContract<Version>('test/reload-faults/b', { scope: 'session' });
const C = defineServiceContract<Version>('test/reload-faults/c', { scope: 'session' });

async function served() {
  const context: PoApiContext = { scope: 'session', sessionId: 'faults', cwd: '/repo', onNotice: vi.fn() };
  const host = createPoServerHost({ scope: 'session', context });
  const scope = await PoServerScope.open('session');
  await scope.serve({ host, platform: createNodePlatform() });
  return {
    scope,
    close: async () => {
      await scope.dispose();
      host.dispose();
    },
  };
}

const delay = <T>(ms: number, value: T) => new Promise<T>((resolve) => setTimeout(() => resolve(value), ms));

/**
 * Plugin A at `version`: provides contract A and hands its invocation runner to `capture`, so a test can
 * call into a specific generation the way a tool, API route, or Effect handler would.
 */
function pluginA(version: string, capture: (version: string, invocation: Invocation) => void, exclusive = false) {
  return defineEffectServerPlugin({
    name: 'a',
    session: {
      roots: [
        defineRoot(
          Effect.gen(function* () {
            const scope = (yield* PO_SERVER_SCOPE_CONTRACT) as PoServerScopeService;
            const invocation = yield* PoInvocation;
            yield* Effect.promise(() => scope.provide(A, { version }));
            capture(version, invocation);
          }),
          { exclusive },
        ),
      ],
      contributions: {},
    },
  });
}

function recorder() {
  const generations = new Map<string, Invocation>();
  return {
    generations,
    capture: (version: string, invocation: Invocation) => void generations.set(version, invocation),
    call: (version: string) => {
      const invocation = generations.get(version);
      if (invocation === undefined) throw new Error(`generation ${version} never mounted`);
      return invocation;
    },
  };
}

/** Slow Effect handler (a) and slow Promise tool/API handler (a), both answering with the generation. */
const slowEffect = (version: string) => Effect.sleep(60).pipe(Effect.as(version));
const slowPromise = (version: string) => Effect.promise(() => delay(60, version));

describe('plugin reload faults', () => {
  it.each(['install', 'reload'] as const)(
    'rolls back a host %s when its result breaks a transitive session invocation',
    async (operation) => {
      const host = await PoServerScope.open('host');
      const workspace = await PoServerScope.open('workspace', host);
      const session = await PoServerScope.open('session', workspace);
      type Source = Version & { next(): number };
      const source = defineServiceContract<Source>('test/source', { scope: 'host' });
      const derived = defineServiceContract<Source>('test/derived', { scope: 'workspace' });
      const provide = (version: string) =>
        scopePlugin(
          'source',
          async (view) => {
            let count = 0;
            await view.provide(source, { version, next: () => ++count });
          },
          { level: 'host' },
        );
      const versions: string[] = [];
      const committed: string[] = [];
      const failures: string[] = [];
      let call!: () => Promise<Exit.Exit<string, never>>;
      const consumer = defineEffectServerPlugin({
        name: 'consumer',
        session: {
          roots: [
            defineRoot(
              Effect.gen(function* () {
                const invocation = yield* PoInvocation;
                const value = yield* derived;
                versions.push(value.version);
                call = () =>
                  invocation.runExit(
                    Effect.sync(() => {
                      committed.push(`${value.version}:${value.next()}`);
                      if (value.version === 'bad') throw new Error('unexpected provider result');
                      return value.version;
                    }),
                  );
              }),
              { inject: [derived] },
            ),
          ],
          contributions: {},
        },
      });
      try {
        await host.install([provide('stable')]);
        await workspace.install([
          scopePlugin(
            'derived',
            async (view) => {
              await view.provide(derived, view.resolve(source)!);
            },
            { level: 'workspace', inject: [source] },
          ),
        ]);
        await session.install([
          consumer,
          scopePlugin('sibling', async (view) => {
            await view.provide(B, { version: 'unchanged' });
          }),
        ]);
        const sibling = session.resolve(B);
        expect(await call()).toEqual(Exit.succeed('stable'));
        const bad = provide('bad');
        await host[operation]([bad], { onPackageFailed: (failure) => failures.push(failure.packageName) });
        await vi.waitFor(() => expect(versions).toEqual(['stable', 'bad']));
        expect(Exit.isFailure(await call())).toBe(true);
        await vi.waitFor(() => expect(versions).toEqual(['stable', 'bad', 'stable']));
        expect(await call()).toEqual(Exit.succeed('stable'));
        expect(failures).toEqual(['source']);
        // The restored provider mounts fresh. Completed writes, including the failed call's, are not rewound.
        expect(committed).toEqual(['stable:1', 'bad:1', 'stable:1']);
        expect(host.lifecycleCounts()).toMatchObject({ quarantine: 1, probation: 0 });
        expect(workspace.lifecycleCounts().quarantine).toBe(0);
        expect(session.lifecycleCounts().quarantine).toBe(0);
        expect(session.resolve(B)).toBe(sibling);
        await host.install([bad]);
        expect(host.resolve(source)?.version).toBe('stable');
      } finally {
        await host.dispose();
      }
    },
  );

  it.each(['direct', 'transitive'])('does not guess between two replaced providers on %s paths', async (path) => {
    const { scope, close } = await served();
    const build = (version: string) =>
      [A, B].map((tag) =>
        scopePlugin(tag.name, async (view) => {
          await view.provide(tag, { version });
        }),
      );
    const joined = scopePlugin(
      'joined',
      async (view) => {
        await view.provide(C, view.resolve(B)!);
      },
      { inject: [A, B] },
    );
    let call!: Invocation;
    const consumer = defineEffectServerPlugin({
      name: 'both',
      session: {
        roots: [
          defineRoot(
            Effect.gen(function* () {
              call = yield* PoInvocation;
            }),
            { inject: path === 'direct' ? [A, B] : [A, C] },
          ),
        ],
        contributions: {},
      },
    });
    try {
      await scope.install(build('old'));
      if (path === 'transitive') await scope.install([joined]);
      await scope.install([consumer]);
      await scope.reload(build('new'));
      expect(Exit.isFailure(await call.runExit(Effect.die(new Error('ambiguous'))))).toBe(true);
      await scope.install([]);
      expect(scope.lifecycleCounts()).toMatchObject({ probation: 2, quarantine: 0 });
      expect(scope.resolve(A)?.version).toBe('new');
      expect(scope.resolve(B)?.version).toBe('new');
    } finally {
      await close();
    }
  });

  it('does not charge a late defect from an old dependency graph to a newer provider', async () => {
    const { scope, close } = await served();
    const calls = recorder();
    const consumer = defineEffectServerPlugin({
      name: 'dependent',
      session: {
        roots: [
          defineRoot(
            Effect.gen(function* () {
              const value = yield* A;
              calls.capture(value.version, yield* PoInvocation);
            }),
            { inject: [A] },
          ),
        ],
        contributions: {},
      },
    });
    const build = (version: string) => pluginA(version, () => {});
    let release!: () => void;
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      await scope.install([build('v1'), consumer]);
      await scope.reload([build('v2')]);
      const running = calls
        .call('v2')
        .runExit(Effect.promise(() => wait).pipe(Effect.andThen(Effect.die(new Error('late')))));
      await scope.reload([build('v3')]);
      release();
      expect(Exit.isFailure(await running)).toBe(true);
      await scope.install([]);
      expect(scope.resolve(A)?.version).toBe('v3');
      expect(scope.lifecycleCounts()).toMatchObject({ probation: 1, quarantine: 0 });
      // A fresh defect on v3 restores confirmed v1, skipping unconfirmed v2.
      await calls.call('v3').runExit(Effect.die(new Error('current')));
      await vi.waitFor(() => expect(scope.resolve(A)?.version).toBe('v1'));
    } finally {
      release();
      await close();
    }
  });

  describe('P1 zero-gap swap and drain', () => {
    it('keeps timers and unrelated services live while retiring scoped background work', async () => {
      const { scope, close } = await served();
      const a = recorder();
      let builds = 0;
      const unrelated = scopePlugin('b', async (mounted) => {
        builds++;
        await mounted.provide(B, { version: 'stable' });
      });
      let turns = 0;
      let interrupted = false;
      // Bound the loop so a scheduler that starves timers fails instead of hanging the suite.
      const limit = 10_000;
      const work = Effect.gen(function* () {
        while (turns < limit) {
          turns++;
          yield* Effect.yieldNow;
        }
      }).pipe(
        Effect.onInterrupt(() =>
          Effect.sync(() => {
            interrupted = true;
          }),
        ),
      );
      const original = defineEffectServerPlugin({
        name: 'a',
        session: {
          roots: [
            defineRoot(
              Effect.gen(function* () {
                yield* Effect.forkScoped(work, { startImmediately: true });
              }),
            ),
          ],
          contributions: {},
        },
      });
      try {
        await scope.install([unrelated, original]);
        const stable = scope.resolve(B);
        expect(stable?.version).toBe('stable');
        await vi.waitFor(() => expect(turns).toBeGreaterThan(1), { interval: 1 });
        await delay(0, undefined);
        expect(turns).toBeLessThan(limit);
        expect(interrupted).toBe(false);

        await scope.install([pluginA('v2', a.capture)]);
        await vi.waitFor(() => expect(interrupted).toBe(true));
        expect(scope.resolve(B)).toBe(stable);
        expect(builds).toBe(1);
        expect(scope.resolve(A)?.version).toBe('v2');
        expect(await a.call('v2').runExit(Effect.succeed('ready'))).toEqual(Exit.succeed('ready'));
      } finally {
        await close();
      }
    });

    it('routes the next call to the new generation after a reload', async () => {
      const { scope, close } = await served();
      const a = recorder();
      try {
        await scope.install([pluginA('v1', a.capture)]);
        await scope.install([pluginA('v2', a.capture)]);
        expect(scope.resolve(A)).toEqual({ version: 'v2' });
        expect(await a.call('v2').runExit(slowEffect('v2'))).toEqual(Exit.succeed('v2'));
      } finally {
        await close();
      }
    });

    // Flipped in Steps 3 and 4: the candidate mounts beside v1 and v1 drains its leases before it retires, so
    // in-flight calls finish on v1.
    it('lets in-flight Effect and Promise calls finish on the old generation during a reload', async () => {
      const { scope, close } = await served();
      const a = recorder();
      try {
        await scope.install([pluginA('v1', a.capture)]);
        const effectCall = a.call('v1').runExit(slowEffect('v1'));
        const promiseCall = a.call('v1').runExit(slowPromise('v1'));
        await scope.install([pluginA('v2', a.capture)]);
        expect(await effectCall).toEqual(Exit.succeed('v1'));
        expect(await promiseCall).toEqual(Exit.succeed('v1'));
        expect(await a.call('v2').runExit(Effect.succeed('next'))).toEqual(Exit.succeed('next'));
      } finally {
        await close();
      }
    });

    // Flipped in Step 1: a retirement interrupt surfaces as a typed 'reloading' failure (wire RELOADING),
    // not a bare interrupt that po-transport server.ts maps to the generic 'failed' message.
    it(
      'reports a retirement interrupt as code reloading rather than a generic failure',
      { timeout: 15_000 },
      async () => {
        const { scope, close } = await served();
        const a = recorder();
        try {
          await scope.install([pluginA('v1', a.capture)]);
          const running = a.call('v1').runExit(Effect.never);
          await scope.uninstall(['a']);
          const exit = await running;
          expect(Exit.isFailure(exit)).toBe(true);
          if (!Exit.isFailure(exit)) return;
          expect(Cause.hasInterruptsOnly(exit.cause)).toBe(false);
          expect(Cause.squash(exit.cause)).toMatchObject({ code: 'reloading' });
        } finally {
          await close();
        }
      },
    );
  });

  describe('P2 topological diff with inject and follow', () => {
    async function chain() {
      const served_ = await served();
      const mounts: string[] = [];
      const followed: { readonly event: string; readonly visible: string | undefined }[] = [];
      const a = recorder();
      const provider = (name: string, contract: typeof B, inject: typeof A) =>
        scopePlugin(
          name,
          async (scope) => {
            mounts.push(name);
            await scope.provide(contract, { version: `${name}:${String(scope.resolve(inject)?.version)}` });
          },
          { inject: [inject] },
        );
      const follower = scopePlugin('f', (scope) => {
        mounts.push('f');
        scope.follow(A, (value) => {
          followed.push({ event: `attach ${value.version}`, visible: scope.resolve(A)?.version });
          return () => followed.push({ event: `detach ${value.version}`, visible: scope.resolve(A)?.version });
        });
      });
      const unrelated = scopePlugin('d', () => void mounts.push('d'));
      await served_.scope.install([
        pluginA('v1', a.capture),
        provider('b', B, A),
        provider('c', C, B),
        follower,
        unrelated,
      ]);
      await vi.waitFor(() => expect(served_.scope.resolve(C)).toBeDefined());
      mounts.length = 0;
      followed.length = 0;
      return { ...served_, mounts, followed, a };
    }

    it('leaves the unrelated plugin D untouched and settles C on the new A', async () => {
      const { scope, close, mounts, a } = await chain();
      try {
        await scope.install([pluginA('v2', a.capture)]);
        await vi.waitFor(() => expect(scope.resolve(C)?.version).toBe('c:b:v2'));
        expect(mounts).not.toContain('d');
        expect(mounts).not.toContain('f');
      } finally {
        await close();
      }
    });

    // Regression guard, passes today: for this linear chain the Map-order reconcile at serverScope.ts:350-369
    // already remounts B once then C once (also with C installed before B). Steps 2 and 6 must keep it green.
    it('remounts B exactly once and then C exactly once when A reloads', async () => {
      const { scope, close, mounts, a } = await chain();
      try {
        await scope.install([pluginA('v2', a.capture)]);
        await vi.waitFor(() => expect(scope.resolve(C)?.version).toBe('c:b:v2'));
        await delay(30, undefined);
        expect(mounts).toEqual(['b', 'c']);
      } finally {
        await close();
      }
    });

    // Flipped in Steps 2 and 3: the candidate's binding stacks over v1 before v1 retires, so F moves from v1 to
    // v2 in place and never resolves A as undefined.
    it('notifies F in place once without F ever seeing A undefined', async () => {
      const { scope, close, followed, a } = await chain();
      try {
        await scope.install([pluginA('v2', a.capture)]);
        await vi.waitFor(() => expect(followed.map(({ event }) => event)).toContain('attach v2'));
        expect(followed.map(({ event }) => event)).toEqual(['detach v1', 'attach v2']);
        expect(followed.every(({ visible }) => visible !== undefined)).toBe(true);
      } finally {
        await close();
      }
    });

    it('swaps an exclusive root provider and lands consumers on the new value', async () => {
      const { scope, close } = await served();
      const a = recorder();
      try {
        await scope.install([pluginA('v1', a.capture, true)]);
        await scope.install([pluginA('v2', a.capture, true)]);
        expect(scope.resolve(A)).toEqual({ version: 'v2' });
        expect(await a.call('v2').runExit(Effect.succeed('ok'))).toEqual(Exit.succeed('ok'));
      } finally {
        await close();
      }
    });
  });

  it.each([true, false])(
    'keeps the last confirmed build when v2 trips during staging (v3 accepted: %s)',
    async (accepted) => {
      const { scope, close } = await served();
      const a = recorder();
      const staged = Deferred.makeUnsafe<void>();
      const release = Deferred.makeUnsafe<void>();
      const v3 = defineEffectServerPlugin({
        name: 'a',
        session: {
          roots: [
            defineRoot(
              Effect.gen(function* () {
                yield* Deferred.succeed(staged, undefined);
                yield* Deferred.await(release);
                if (!accepted) return yield* Effect.die(new Error('bad edit'));
                const view = yield* PO_SERVER_SCOPE_CONTRACT;
                a.capture('v3', yield* PoInvocation);
                yield* Effect.promise(() => view.provide(A, { version: 'v3' }));
              }),
            ),
          ],
          contributions: {},
        },
      });
      try {
        await scope.install([pluginA('v1', a.capture)]);
        await scope.install([pluginA('v2', a.capture)]);
        const v2 = a.call('v2');
        expect(await v2.runExit(Effect.succeed('scheduled'))).toEqual(Exit.succeed('scheduled'));
        const update = scope.reload([v3]);
        await Effect.runPromise(Deferred.await(staged));
        // A scheduled operation starts after the request that created it has returned.
        expect(Exit.isFailure(await v2.runExit(Effect.die(new Error('background defect'))))).toBe(true);
        await Effect.runPromise(Deferred.succeed(release, undefined));
        if (accepted) await update;
        else await expect(update).rejects.toThrow('bad edit');
        await scope.install([]);
        expect(scope.resolve(A)?.version).toBe(accepted ? 'v3' : 'v1');
        expect(Exit.isFailure(await v2.runExit(Effect.die(new Error('late callback'))))).toBe(true);
        await scope.install([]);
        expect(scope.resolve(A)?.version).toBe(accepted ? 'v3' : 'v1');
        if (accepted) {
          expect(Exit.isFailure(await a.call('v3').runExit(Effect.die(new Error('v3 defect'))))).toBe(true);
          await scope.install([]);
          expect(scope.resolve(A)?.version).toBe('v1');
        }
      } finally {
        await Effect.runPromise(Deferred.succeed(release, undefined));
        await close();
      }
    },
  );

  it('keeps a healthy session serving when another cannot rebind after rollback', async () => {
    const host = await PoServerScope.open('host');
    const source = defineServiceContract<Version>('test/shared', { scope: 'host' });
    const build = (version: string) =>
      scopePlugin(
        'shared',
        async (view) => {
          await view.provide(source, { version });
        },
        { level: 'host' },
      );
    const failures: string[] = [];
    const open = async (rejectRestore: boolean) => {
      const session = await PoServerScope.open('session', host);
      let replaced = false;
      let checkout!: () => Promise<Exit.Exit<string>>;
      const consumer = defineEffectServerPlugin({
        name: 'checkout',
        session: {
          roots: [
            defineRoot(
              Effect.gen(function* () {
                const { version } = yield* source;
                if (version === 'v2') replaced = true;
                else if (replaced && rejectRestore) return yield* Effect.die(new Error('cannot rebind'));
                const invocation = yield* PoInvocation;
                checkout = () =>
                  invocation.runExit(version === 'v2' ? Effect.die(new Error('bad result')) : Effect.succeed(version));
              }),
              { inject: [source] },
            ),
          ],
          contributions: {},
        },
      });
      await session.install([consumer], {
        onPackageFailed: (f) => failures.push(String(rejectRestore) + ':' + f.packageName),
      });
      return { session, call: () => checkout() };
    };
    try {
      await host.install([build('v1')]);
      const broken = await open(true);
      const healthy = await open(false);
      await host.reload([build('v2')]);
      expect(Exit.isFailure(await healthy.call())).toBe(true);
      await host.install([]);
      await Promise.all([broken.session.install([]), healthy.session.install([])]);
      expect(await healthy.call()).toEqual(Exit.succeed('v1'));
      expect(failures).toContain('true:checkout');
      expect(failures).not.toContain('false:checkout');
    } finally {
      await host.dispose();
    }
  });

  describe('P4 in-flight fault containment and rollback', () => {
    const faulty = async (fault: Effect.Effect<never>) => {
      const served_ = await served();
      const a = recorder();
      const plugins: PoEffectServerPlugin[] = [pluginA('v1', a.capture), scopePlugin('d', () => undefined)];
      await served_.scope.install(plugins);
      await served_.scope.install([pluginA('v2', a.capture)]);
      const exit = await a.call('v2').runExit(fault);
      return { ...served_, a, exit };
    };

    it('contains a Cause.Die defect to the caller and keeps the host serving', async () => {
      const { scope, close, exit } = await faulty(Effect.die(new Error('v2 defect')));
      try {
        expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBe(true);
        expect(scope.disposed).toBe(false);
        expect(scope.loadedPackages?.() ?? [...scope.snapshot().services]).toBeDefined();
      } finally {
        await close();
      }
    });

    it('survives a forked daemon defect without crashing the host', async () => {
      const daemon = Effect.forkDetach(Effect.die(new Error('daemon defect'))).pipe(
        Effect.andThen(Effect.sleep(10)),
        Effect.andThen(Effect.die(new Error('after daemon'))),
      );
      const { scope, close, exit } = await faulty(daemon);
      try {
        expect(Exit.isFailure(exit)).toBe(true);
        expect(scope.disposed).toBe(false);
      } finally {
        await close();
      }
    });

    // Flipped in Step 5 (with the typed fault from Step 4): a v2 defect during probation trips the breaker,
    // which remounts the confirmed v1 recipe; A resolves to v1, not v2, and the next call succeeds on v1.
    it('automatically rolls back to v1 identity after v2 dies on invocation', async () => {
      const { scope, close, a } = await faulty(Effect.die(new Error('v2 defect')));
      try {
        await vi.waitFor(() => expect(scope.resolve(A)).toEqual({ version: 'v1' }), { timeout: 2000 });
        expect(scope.resolve(A)?.version).not.toBe('v2');
        // The restored generation answers once its mount finished.
        await vi.waitFor(
          async () => expect(await a.call('v1').runExit(Effect.succeed('restored'))).toEqual(Exit.succeed('restored')),
          { timeout: 2000 },
        );
      } finally {
        await close();
      }
    });
  });
});
