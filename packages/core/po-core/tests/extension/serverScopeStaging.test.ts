import { DiReloadingError, DiSharedPool } from '@agimon-ai/po-di/lifecycle';
import { DiTransactionCoordinator } from '@agimon-ai/po-di/transaction';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Context, Deferred, Effect, Exit } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { defineRoot, defineRoute } from '../../src/extensions/effectExtensionFile';
import { defineEffectServerPlugin } from '../../src/extensions/effectServerPlugin';
import type { PoApi, PoApiContext } from '../../src/schemas/packageApi';
import { PoInvocation } from '../../src/schemas/pluginAbi';
import {
  defineServiceContract,
  PO_SERVER_SCOPE_CONTRACT,
  type PoServerScopeService,
} from '../../src/schemas/serverScope';
import { bindGenerationContext, makeGenerationGate } from '../../src/server/generationGate';
import { makePluginCell } from '../../src/server/pluginCell';
import { mountLevel, type HeldLevel } from '../../src/server/pluginMount';
import { PoServerScope } from '../../src/server/serverScope';
import { pluginShare, ScopeShares, type PluginShare } from '../../src/server/serverScopeShare';
import { createPoServerHost } from '../../src/services/serverHost';

bindGenerationContext(createNodePlatform().asyncContext);

const DYNAMIC_CONTRACT = defineServiceContract<{ readonly value: string }>('test/staging/dynamic', {
  scope: 'host',
});

describe('serverScope staging, dynamic provide, followLeased, and cleanup', () => {
  it('releases DiSharedPool reservation even when mountLevel cleanup throws', async () => {
    const plugin = defineEffectServerPlugin({
      name: 'test-cleanup-throw',
      host: {
        contributions: {},
        roots: [defineRoot(Effect.addFinalizer(() => Effect.die(new Error('boom during finalizer'))))],
      },
    });
    const pool = new DiSharedPool();
    const stores = new Map<object, PluginShare>();
    const held = new Set<{ ownerScopeId: string; nodeKey: string; ownerGenerationId: number }>();
    const scope = { level: 'host' as const, label: 'host#cleanup', disposed: false };
    const share = pluginShare<HeldLevel>({
      owner: plugin,
      scope,
      outer: [],
      stores,
      pool,
      held,
      generationId: 1,
      metadata: { packageName: plugin.name, effectiveBuildIdentity: 'build-1' },
    });
    const cleanups: Array<() => void | Promise<void>> = [];
    const controller = new AbortController();
    const gate = makeGenerationGate({ generationId: 1 });
    const host = createPoServerHost({ scope: 'host', context: { onNotice: vi.fn() } as unknown as PoApiContext });

    await mountLevel({
      plugin,
      level: 'host',
      base: Context.empty(),
      share,
      provide: async () => undefined,
      host,
      agent: undefined,
      own: (fn) => cleanups.push(fn),
      signal: controller.signal,
      gate,
      onAbandonFailure: () => undefined,
    });

    expect(held.size).toBe(1);
    let threw = false;
    for (const cleanup of cleanups.reverse()) {
      try {
        await cleanup();
      } catch {
        threw = true;
      }
    }
    expect(threw).toBe(true);
    expect(held.size).toBe(0);
    expect(stores.size).toBe(0);
  });

  it('releases pool borrow in leasedLevel even when underlying release throws', async () => {
    const pool = new DiSharedPool();
    const stores = new Map<object, PluginShare>();
    const owner = { name: 'test-leased-level' };
    const hostScope = { level: 'host' as const, label: 'host#1', disposed: false };
    const childScope = { level: 'session' as const, label: 'session#1', disposed: false };
    const hostShare = pluginShare<HeldLevel>({
      owner,
      scope: hostScope,
      outer: [],
      stores,
      pool,
      generationId: 1,
      metadata: { packageName: owner.name, effectiveBuildIdentity: 'b1' },
    });
    const childShare = pluginShare<HeldLevel>({
      owner,
      scope: childScope,
      outer: [hostScope],
      stores,
      pool,
      generationId: 2,
      metadata: { packageName: owner.name, effectiveBuildIdentity: 'b1' },
    });

    hostShare.prepare!(['host']);
    const stopRun = hostShare.run({
      levels: new Set(['host']),
      context: Context.empty(),
      acquire: () => async () => {
        expect(pool.inspect(key)?.structuralLeaseHolders.size).toBe(0);
        throw new Error('underlying release failed');
      },
    });
    hostShare.commit!();

    const [leased] = childShare.outer('host');
    expect(leased).toBeDefined();
    const release = leased!.acquire();
    const key = { ownerScopeId: 'host#1', nodeKey: owner.name, ownerGenerationId: 1 };
    expect(pool.inspect(key)?.structuralLeaseHolders.size).toBe(1);

    await expect(release()).rejects.toThrow('underlying release failed');
    expect(pool.inspect(key)?.structuralLeaseHolders.size).toBe(0);

    stopRun();
    hostShare.disposed!();
  });

  it('keeps staged surfaces inactive and background Latch closed until activation commits', async () => {
    let invocation!: Context.Service.Shape<typeof PoInvocation>;
    let bgOpened = false;
    const publication = Effect.runSync(Deferred.make<void>());
    const apiStarted = vi.fn();
    const plugin = defineEffectServerPlugin({
      name: 'test-staged-activation',
      host: {
        roots: [
          defineRoot(
            Effect.gen(function* () {
              invocation = yield* PoInvocation;
              yield* invocation.background!.ready.pipe(
                Effect.tap(() => Effect.sync(() => void (bgOpened = true))),
                Effect.forkScoped,
              );
            }),
          ),
        ],
        contributions: {
          api: [
            defineRoute({
              basePath: 'staged',
              start: () => {
                apiStarted();
                return { close() {}, fetch: async () => new Response('ok', { status: 200 }) };
              },
            } satisfies PoApi),
          ],
        },
      },
    });

    const pool = new DiSharedPool();
    const stores = new Map<object, PluginShare>();
    const scope = { level: 'host' as const, label: 'host#staged', disposed: false };
    const share = pluginShare<HeldLevel>({
      owner: plugin,
      scope,
      outer: [],
      stores,
      pool,
      generationId: 1,
      metadata: { packageName: plugin.name, effectiveBuildIdentity: 'b1' },
    });
    const host = createPoServerHost({ scope: 'host', context: { onNotice: vi.fn() } as unknown as PoApiContext });
    let activate!: () => void;
    const cleanups: Array<() => void | Promise<void>> = [];

    await mountLevel({
      plugin,
      level: 'host',
      base: Context.empty(),
      share,
      provide: async () => undefined,
      host,
      agent: undefined,
      own: (fn) => cleanups.push(fn),
      signal: new AbortController().signal,
      gate: makeGenerationGate({ generationId: 1 }),
      pendingPublications: () => Deferred.await(publication),
      registerActivation: (fn) => {
        activate = fn;
      },
      onAbandonFailure: () => undefined,
    });

    expect(apiStarted).toHaveBeenCalledOnce();
    expect(bgOpened).toBe(false);

    const handler = host.handlerFor('staged');
    expect(handler).toBeDefined();
    await expect(handler!.fetch(new Request('http://localhost/staged'), {} as never)).rejects.toBeInstanceOf(
      DiReloadingError,
    );

    activate();
    const res = await handler!.fetch(new Request('http://localhost/staged'), {} as never);
    expect(res.status).toBe(200);

    const entered = vi.fn(() => 42);
    const sender = makeGenerationGate({ generationId: 7 });
    const lease = sender.admitRequest()!;
    const detached = lease.run(() =>
      invocation.runExit(Effect.sync(entered), { detached: true, awaitPublication: true }),
    );
    lease.release();
    const cancel = new AbortController();
    const cancelled = invocation.runExit(Effect.sync(entered), {
      detached: true,
      awaitPublication: true,
      signal: cancel.signal,
    });
    cancel.abort();
    expect(Exit.isFailure(await cancelled)).toBe(true);
    expect(entered).not.toHaveBeenCalled();
    Effect.runSync(Deferred.succeed(publication, undefined));
    expect(await detached).toEqual(Exit.succeed(42));
    expect(entered).toHaveBeenCalledOnce();

    // A timer inherits the async context of the request that armed it, even after release.
    const origin = sender.admitRequest()!;
    const later = origin.run(async () => {
      await Promise.resolve();
      return invocation.runExit(Effect.sync(entered), { detached: true });
    });
    origin.release();
    expect(await later).toEqual(Exit.succeed(42));
    expect(entered).toHaveBeenCalledTimes(2);

    for (const cleanup of cleanups.reverse()) await cleanup();
  });

  it('uses staged dependencyResolver in ScopeShares.open when computing fingerprints', async () => {
    const shares = new ScopeShares();
    const liveScope = {
      level: 'host' as const,
      label: 'host#fp',
      disposed: false,
      key: 'host' as const,
      runtime: {
        bindingVersion: () => ({
          scopeId: 'host',
          generationId: 1,
          structuralVersion: 1,
          bindingToken: Symbol('live'),
        }),
      } as never,
    };
    const seen: string[] = [];
    const share = shares.open<HeldLevel>({ name: 'fp-plugin' }, liveScope, [], {
      generationId: 2,
      packageName: 'fp-plugin',
      effectiveBuildIdentity: 'b2',
      injected: new Map([['test/dep', 1]]),
      dependencyResolver: (id) => {
        seen.push(id);
        return { contractId: id, scopeId: 'host', generationId: 99, structuralVersion: 7 };
      },
    });
    expect(seen).toEqual(['test/dep']);
    expect(share).toBeDefined();
  });

  it('publishes the graph with the serving binding and retains both on a rejected replacement', async () => {
    const scope = await PoServerScope.open('host');
    const host = createPoServerHost({ scope: 'host', context: { onNotice: vi.fn() } as unknown as PoApiContext });
    await scope.serve({
      host,
      platform: { env: () => ({ cleanup: async () => undefined }), homeDirectory: '/tmp' } as never,
    });
    const current = () => [
      scope.snapshot().packages.find((pkg) => pkg.owner.packageName === 'graph-owner')?.declaredHooks,
      scope.resolve(DYNAMIC_CONTRACT)?.value,
    ];
    const candidate = (value: string, prepare: () => Promise<void>) => {
      const plugin = defineEffectServerPlugin({
        name: 'graph-owner',
        host: {
          contributions: {},
          roots: [
            defineRoot(
              Effect.gen(function* () {
                const service = yield* PO_SERVER_SCOPE_CONTRACT;
                yield* Effect.promise(async () => {
                  await service.provide(DYNAMIC_CONTRACT, { value });
                  await prepare();
                });
              }),
              { inject: [PO_SERVER_SCOPE_CONTRACT] },
            ),
          ],
        },
      });
      const entry = 'dist/server.mjs';
      const serverGraph = {
        version: 1 as const,
        packageName: plugin.name,
        entry,
        modules: { [entry]: { sha256: 'a'.repeat(64), imports: [] } },
        scopes: { host: { provides: [], injects: [PO_SERVER_SCOPE_CONTRACT.po.id], follows: [], hooks: [value] } },
      };
      return {
        plugin,
        declaration: {
          serverGraph,
          packageName: plugin.name,
          entry,
          module: entry,
          scopes: ['host'] as const,
          owners: [],
          required: true,
          contentRevision: value,
        },
      };
    };
    try {
      await scope.reload([candidate('old', async () => undefined)]);
      expect(current()).toEqual([['old'], 'old']);
      await expect(
        scope.reload([
          candidate('bad', async () => {
            throw new Error('refused');
          }),
        ]),
      ).rejects.toThrow();
      expect(current()).toEqual([['old'], 'old']);
      const started = Effect.runSync(Deferred.make<void>());
      const release = Effect.runSync(Deferred.make<void>());
      const reload = scope.reload([
        candidate('new', () => {
          Effect.runSync(Deferred.succeed(started, undefined));
          return Effect.runPromise(Deferred.await(release));
        }),
      ]);
      await Effect.runPromise(Deferred.await(started));
      try {
        expect(current()).toEqual([['old'], 'old']);
      } finally {
        Effect.runSync(Deferred.succeed(release, undefined));
      }
      await reload;
      expect(current()).toEqual([['new'], 'new']);
      await scope.uninstall(['graph-owner']);
      expect(current()).toEqual([undefined, undefined]);
    } finally {
      await scope.dispose();
    }
  });

  it('attaches generation gate to late dynamic provide and supports add-only reload and uninstall', async () => {
    const scope = await PoServerScope.open('host');
    let scopeService!: PoServerScopeService;
    const provider = defineEffectServerPlugin({
      name: 'test-dynamic-provider',
      host: {
        contributions: {},
        roots: [
          defineRoot(
            Effect.gen(function* () {
              scopeService = yield* PO_SERVER_SCOPE_CONTRACT;
            }),
            { inject: [PO_SERVER_SCOPE_CONTRACT] },
          ),
        ],
      },
    });
    const host = createPoServerHost({ scope: 'host', context: { onNotice: vi.fn() } as unknown as PoApiContext });
    await scope.serve({
      host,
      platform: { env: () => ({ cleanup: async () => undefined }), homeDirectory: '/tmp' } as never,
    });
    try {
      await scope.reload([provider]);
      await scopeService.provide(DYNAMIC_CONTRACT, { value: 'live' });
      expect(scope.resolve(DYNAMIC_CONTRACT)).toEqual({ value: 'live' });
      await scope.uninstall(['test-dynamic-provider']);
      expect(scope.resolve(DYNAMIC_CONTRACT)).toBeUndefined();
    } finally {
      await scope.dispose();
    }
  });

  it('allows makePluginCell to share an external DiTransactionCoordinator', async () => {
    const coordinator = new DiTransactionCoordinator(() => false);
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const cell = yield* makePluginCell<number, never>({
            id: 'shared-coordinator-cell',
            coordinator,
          });
          const ready = yield* Deferred.make<number>();
          const result = yield* cell.swap(Effect.succeed(42).pipe(Effect.tap((n) => Deferred.succeed(ready, n))));
          expect(result.generation).toBe(1);
          expect(yield* Deferred.await(ready)).toBe(42);
          const stopExit = yield* Effect.exit(cell.stop);
          expect(Exit.isSuccess(stopExit)).toBe(true);
        }),
      ),
    );
  });
});
