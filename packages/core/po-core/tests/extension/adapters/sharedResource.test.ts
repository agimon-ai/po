import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Data, Effect, Exit, Scope } from 'effect';
import { expect, expectTypeOf, it } from 'vitest';

import type { PoRefusal } from '../../../src/dataTypes/effectBoundaryErrors';
import {
  defineEffectServerPlugin,
  defineRoot,
  defineService,
  defineSharedResource,
  defineSharedResourceContract,
} from '../../../src/exports/pluginAbi';
import { BrowserCapacityError, PO_BROWSER_CAPACITY_CONTRACT } from '../../../src/exports/serverPlugin';
import { createHubCore } from '../../../src/server/headlessHubCore';
import type { HeadlessHubState } from '../../../src/server/headlessHubState';
import { PoServerScope } from '../../../src/server/serverScope';
import { checkProvider } from '../../../src/server/serverScopeAccess';
import { createHostBrowserCapacity } from '../../../src/services/hostServices';
import { createPoServerHost } from '../../../src/services/serverHost';

it('publishes one protected host authority across concurrent hub opens', async () => {
  const hub = createHubCore({
    workspaceScopes: new Map(),
    workspacePresence: new Map(),
    options: {},
  } as unknown as HeadlessHubState);
  const scopes = await Promise.all(Array.from({ length: 100 }, () => hub.openGlobalScope()));
  const host = scopes[0]!;
  try {
    const authority = host.resolve(PO_BROWSER_CAPACITY_CONTRACT);
    expect(authority).toBeDefined();
    for (const scope of scopes) expect(scope.resolve(PO_BROWSER_CAPACITY_CONTRACT)).toBe(authority);
    expect(() =>
      checkProvider(PO_BROWSER_CAPACITY_CONTRACT, {
        owner: { kind: 'package', packageName: '@agimon-ai/po-browse' },
      } as Parameters<typeof checkProvider>[1]),
    ).toThrow('Unauthorized provider');
  } finally {
    await host.dispose();
  }
});

it('counts process lifetimes across missing plugin ancestors and workspace replacements', async () => {
  const host = await PoServerScope.open('host');
  const capacity = createHostBrowserCapacity({ concurrency: 1, maxWaiters: 0 });
  const lifetime = Scope.makeUnsafe();
  try {
    await host.bind(PO_BROWSER_CAPACITY_CONTRACT, capacity);
    const workspace = await PoServerScope.open('workspace', host);
    const child = await PoServerScope.open('session', workspace);
    const borrow = child.resolve<typeof capacity>(PO_BROWSER_CAPACITY_CONTRACT)!;
    const permit = await Effect.runPromise(Scope.provide(borrow.acquire, lifetime));
    await Effect.runPromise(permit.launched);
    await workspace.dispose();
    const replacement = await PoServerScope.open('workspace', host);
    const next = replacement.resolve<typeof capacity>(PO_BROWSER_CAPACITY_CONTRACT)!;
    await expect(Effect.runPromise(Effect.scoped(next.acquire))).rejects.toMatchObject({ reason: 'queue-full' });
    await Effect.runPromise(Scope.close(lifetime, Exit.void));
    await Effect.runPromise(Effect.scoped(next.acquire));
  } finally {
    await Effect.runPromise(Scope.close(lifetime, Exit.void));
    await host.dispose();
  }
});

it('recovers all admission and launch permits across 1,000 overlapping requests and workspace replacements', async () => {
  const host = await PoServerScope.open('host');
  const capacity = createHostBrowserCapacity({ concurrency: 3, maxWaiters: 7 }, 2, 2_000);
  let completed = 0;
  let cancelled = 0;
  let active = 0;
  let peak = 0;
  try {
    await host.bind(PO_BROWSER_CAPACITY_CONTRACT, capacity);
    for (let generation = 0; generation < 100; generation++) {
      const workspace = await PoServerScope.open('workspace', host);
      const owner = workspace.resolve<typeof capacity>(PO_BROWSER_CAPACITY_CONTRACT)!;
      const lifetimes = Array.from({ length: 3 }, () => Scope.makeUnsafe());
      try {
        for (const lifetime of lifetimes) {
          const permit = await Effect.runPromise(Scope.provide(owner.acquire, lifetime));
          await Effect.runPromise(permit.launched);
          active++;
          completed++;
        }
        const queued = Array.from({ length: 7 }, (_, index) => {
          const controller = new AbortController();
          const run = Effect.runPromise(
            Effect.scoped(
              Effect.gen(function* () {
                const permit = yield* owner.acquire;
                peak = Math.max(peak, ++active);
                try {
                  yield* permit.launched;
                  yield* Effect.yieldNow;
                  completed++;
                } finally {
                  active--;
                }
              }),
            ),
            { signal: controller.signal },
          );
          if (index % 2 === 0) {
            controller.abort();
            cancelled++;
            return expect(run).rejects.toThrow();
          }
          return run;
        });
        await workspace.dispose();
        for (const lifetime of lifetimes) {
          active--;
          await Effect.runPromise(Scope.close(lifetime, Exit.void));
        }
        await Promise.all(queued);
        expect(active).toBe(0);
      } finally {
        for (const lifetime of lifetimes) await Effect.runPromise(Scope.close(lifetime, Exit.void));
      }
    }
    expect(completed).toBe(600);
    expect(cancelled).toBe(400);
    expect(peak).toBeLessThanOrEqual(3);
  } finally {
    await host.dispose();
  }
}, 15_000);
it('bounds simultaneous launches and recovers a cancelled wait', async () => {
  const capacity = createHostBrowserCapacity({ concurrency: 2, maxWaiters: 1 }, 1, 1000);
  const owner = Scope.makeUnsafe();
  try {
    const first = await Effect.runPromise(Scope.provide(capacity.acquire, owner));
    const controller = new AbortController();
    const wait = Effect.runPromise(Effect.scoped(capacity.acquire), { signal: controller.signal });
    controller.abort();
    await expect(wait).rejects.toThrow();
    await Effect.runPromise(first.launched);
    await Effect.runPromise(Effect.scoped(capacity.acquire));
  } finally {
    await Effect.runPromise(Scope.close(owner, Exit.void));
  }
});

it('enforces synchronous atomic context and page caps across scopes and replacements', async () => {
  const host = await PoServerScope.open('host');
  const capacity = createHostBrowserCapacity({ concurrency: 1, maxWaiters: 0, maxContexts: 2, maxPages: 3 });
  try {
    await host.bind(PO_BROWSER_CAPACITY_CONTRACT, capacity);
    const workspace = await PoServerScope.open('workspace', host);
    const session = await PoServerScope.open('session', workspace);
    const first = session.resolve(PO_BROWSER_CAPACITY_CONTRACT)!;
    expect(first.reserve).toBeDefined();

    const releaseCtx1 = first.reserve!('context');
    const releaseCtx2 = first.reserve!('context');
    expect(() => first.reserve!('context')).toThrow(BrowserCapacityError);
    expect(() => first.reserve!('context')).toThrow(expect.objectContaining({ reason: 'context-limit' }));

    // Context saturation does not block page reservations.
    const releasePage1 = first.reserve!('page');
    const releasePage2 = first.reserve!('page');
    const releasePage3 = first.reserve!('page');
    expect(() => first.reserve!('page')).toThrow(expect.objectContaining({ reason: 'page-limit' }));

    // Workspace disposal and replacement preserves active reservations.
    await workspace.dispose();
    const replacement = await PoServerScope.open('workspace', host);
    const second = replacement.resolve(PO_BROWSER_CAPACITY_CONTRACT)!;
    expect(() => second.reserve!('context')).toThrow(expect.objectContaining({ reason: 'context-limit' }));
    expect(() => second.reserve!('page')).toThrow(expect.objectContaining({ reason: 'page-limit' }));

    // Release is idempotent: calling it twice must not free a second slot.
    releaseCtx1();
    releaseCtx1();
    const releaseCtx3 = second.reserve!('context');
    expect(() => second.reserve!('context')).toThrow(expect.objectContaining({ reason: 'context-limit' }));

    releasePage1();
    releasePage1();
    const releasePage4 = second.reserve!('page');
    expect(() => second.reserve!('page')).toThrow(expect.objectContaining({ reason: 'page-limit' }));

    releaseCtx2();
    releaseCtx3();
    releasePage2();
    releasePage3();
    releasePage4();
  } finally {
    await host.dispose();
  }
});

it('validates context/page limits and resource kind', () => {
  expect(() => createHostBrowserCapacity({ concurrency: 1, maxWaiters: 0, maxContexts: 0, maxPages: 1 })).toThrow(
    RangeError,
  );
  expect(() => createHostBrowserCapacity({ concurrency: 1, maxWaiters: 0, maxContexts: 1, maxPages: -1 })).toThrow(
    RangeError,
  );
  expect(() => createHostBrowserCapacity({ concurrency: 1, maxWaiters: 0, maxContexts: 1.5, maxPages: 1 })).toThrow(
    RangeError,
  );

  const capacity = createHostBrowserCapacity();
  expect(() => capacity.reserve('invalid' as 'context')).toThrow(TypeError);
  expect(PO_BROWSER_CAPACITY_CONTRACT.limits.maxContexts).toBeGreaterThan(0);
  expect(PO_BROWSER_CAPACITY_CONTRACT.limits.maxPages).toBeGreaterThan(0);
});
const resource = defineSharedResourceContract<{ id: string }>()('test/render', {
  description: 'One renderer for two concurrent captures.',
  concurrency: 2,
  maxWaiters: 1,
  idleMs: 60000,
});

it('releases only the consumer lease when another plugin is added, replaced and removed', async () => {
  const events: string[] = [];
  const service = defineSharedResource(
    resource,
    Effect.acquireRelease(
      Effect.sync(() => ({ id: 'shared' })),
      () =>
        Effect.sync(() => {
          events.push('disposed');
        }),
    ),
  );
  const owner = defineEffectServerPlugin({
    name: 'owner',
    provides: { host: [resource] },
    host: { roots: [defineRoot(Effect.void, { services: [defineService(resource, service)] })], contributions: {} },
  });
  const consumer = (version: string) =>
    defineEffectServerPlugin({
      name: 'consumer',
      host: {
        roots: [
          defineRoot(
            Effect.gen(function* () {
              const pool = yield* resource;
              const value = yield* pool.acquire;
              events.push(version + ':' + value.id);
              yield* Effect.addFinalizer(() =>
                Effect.sync(() => {
                  events.push('stop:' + version);
                }),
              );
            }),
            { inject: [resource], exclusive: false },
          ),
        ],
        contributions: {},
      },
    });
  const host = createPoServerHost({ scope: 'host', context: { scope: 'host', onNotice() {} } });
  const root = await PoServerScope.open('host');
  try {
    await root.serve({ host, platform: createNodePlatform() });
    await root.install([owner]);
    const original = root.resolve(resource)!;
    await root.reload([consumer('a')]);
    await root.reload([consumer('b')]);
    await expect.poll(() => events).toContain('stop:a');
    await root.uninstall(['consumer']);
    expect(root.resolve(resource)).toBe(original);
    expect(events).toEqual(['a:shared', 'b:shared', 'stop:a', 'stop:b']);
    await root.uninstall(['owner']);
    await expect.poll(() => events.at(-1)).toBe('disposed');
  } finally {
    await root.dispose();
    host.dispose();
  }
});

it('adds, shares, replaces and removes a host resource without disposing a live borrower', async () => {
  const events: string[] = [];
  const provider = (id: string) =>
    defineEffectServerPlugin({
      name: 'test-provider',
      provides: { host: [resource] },
      host: {
        roots: [
          defineRoot(Effect.void, {
            exclusive: false,
            services: [
              defineService(
                resource,
                defineSharedResource(
                  resource,
                  Effect.acquireRelease(
                    Effect.sync(() => {
                      events.push('open:' + id);
                      return { id };
                    }),
                    () =>
                      Effect.sync(() => {
                        events.push('close:' + id);
                      }),
                  ),
                ),
              ),
            ],
          }),
        ],
        contributions: {},
      },
    });
  const host = createPoServerHost({ scope: 'host', context: { scope: 'host', onNotice() {} } });
  const root = await PoServerScope.open('host');
  const scopes = Array.from({ length: 4 }, () => Scope.makeUnsafe());
  const close = (i: number) => Effect.runPromise(Scope.close(scopes[i]!, Exit.void));
  try {
    await root.serve({ host, platform: createNodePlatform() });
    const a = await PoServerScope.open('session', root);
    const b = await PoServerScope.open('session', root);
    expect(a.resolve(resource)).toBeUndefined();
    await root.reload([provider('one')]);
    const first = a.resolve(resource)!;
    expect(first).toBeDefined();
    expect(events).toEqual([]);
    const borrow = (i: number, signal?: AbortSignal) =>
      Effect.runPromise(first.acquire.pipe(Scope.provide(scopes[i]!)), signal ? { signal } : {});
    const [one, two] = await Promise.all([
      borrow(0),
      Effect.runPromise(b.resolve(resource)!.acquire.pipe(Scope.provide(scopes[1]!))),
    ]);
    expect(one).toBe(two);
    expect(events).toEqual(['open:one']);
    const controller = new AbortController();
    const waiting = borrow(2, controller.signal);
    await expect(borrow(3)).rejects.toThrow('queue is full');
    controller.abort();
    await expect(waiting).rejects.toThrow();
    await close(2);
    await close(1);
    const replacing = root.reload([provider('two')]);
    await expect.poll(() => a.resolve(resource) !== first).toBe(true);
    expect(events).toEqual(['open:one']);
    await close(0);
    await replacing;
    await expect(Effect.runPromise(Effect.scoped(first.acquire))).rejects.toThrow();
    const second = b.resolve(resource)!;
    const fresh = await Effect.runPromise(second.acquire.pipe(Scope.provide(scopes[3]!)));
    expect(fresh.id).toBe('two');
    const removing = root.uninstall(['test-provider']);
    // A draining generation may remain visible, but it must refuse new requests immediately.
    await expect
      .poll(async () => Exit.isFailure(await Effect.runPromiseExit(Effect.scoped(second.acquire))))
      .toBe(true);
    expect(events).toEqual(['open:one', 'close:one', 'open:two']);
    await close(3);
    await removing;
    await expect.poll(() => a.resolve(resource)).toBeUndefined();
    await expect(Effect.runPromise(Effect.scoped(second.acquire))).rejects.toThrow();
    await expect.poll(() => events).toEqual(['open:one', 'close:one', 'open:two', 'close:two']);
    await b.dispose();
    await a.dispose();
  } finally {
    await Promise.all(scopes.map((_, i) => close(i)));
    await root.dispose();
    host.dispose();
  }
});

it('infers exact acquire error types for defineSharedResource', () => {
  class InitError extends Data.TaggedError('InitError')<{ readonly message: string }> {}
  const infallible = defineSharedResource(
    resource,
    Effect.acquireRelease(
      Effect.sync(() => ({ id: 'infallible' })),
      () => Effect.void,
    ),
  );
  const fallible = defineSharedResource(
    resource,
    Effect.fail(new InitError({ message: 'boom' })).pipe(Effect.as({ id: 'fallible' })),
  );
  expectTypeOf(Effect.flatMap(infallible, (pool) => pool.acquire)).toEqualTypeOf<
    Effect.Effect<{ id: string }, PoRefusal, Scope.Scope>
  >();
  expectTypeOf(Effect.flatMap(fallible, (pool) => pool.acquire)).toEqualTypeOf<
    Effect.Effect<{ id: string }, InitError | PoRefusal, Scope.Scope>
  >();
});
