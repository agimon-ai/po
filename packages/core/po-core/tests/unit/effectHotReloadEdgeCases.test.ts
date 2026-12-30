import { defineServiceContract } from '@agimon-ai/po-contract/serverContract';
import { Effect, Exit, Fiber, Option, Scope } from 'effect';
import { describe, expect, it } from 'vitest';

import { ScopeViolationError } from '../../src/dataTypes/effectErrors';
import type { PoHostContribution } from '../../src/schemas/hostServices';
import type { PoServerHostService } from '../../src/schemas/serverPlugin';
import type { PoServerScopeService } from '../../src/schemas/serverScope';
import { makeScopeRuntime } from '../../src/server/effectScopeRuntime';
import { makePluginCell } from '../../src/server/pluginCell';
import { createHostServicesRegistry, type CreateHostServicesRegistryOptions } from '../../src/services/hostServices';

const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(effect));

/** A generation whose open and close are logged, so ordering is visible. */
const generation = (log: string[], name: string, fail = false) =>
  Effect.acquireRelease(
    Effect.suspend(() => {
      log.push(`open ${name}`);
      return fail ? Effect.fail(`${name} broke`) : Effect.succeed(name);
    }),
    () => Effect.sync(() => void log.push(`close ${name}`)),
  );

describe('PluginCell', () => {
  it('keeps the running generation when a candidate fails, closing only the candidate', async () => {
    const log: string[] = [];
    await run(
      Effect.gen(function* () {
        const cell = yield* makePluginCell<string, string>({ id: 'p' });
        yield* cell.swap(generation(log, 'v1'));
        const broken = yield* Effect.exit(
          cell.swap(
            Effect.gen(function* () {
              yield* generation(log, 'half');
              return yield* generation(log, 'v2', true);
            }),
          ),
        );
        expect(Exit.isFailure(broken)).toBe(true);
        expect(yield* cell.current).toEqual(Option.some('v1'));
        expect(yield* cell.generation).toBe(1);
      }),
    );
    expect(log).toEqual(['open v1', 'open half', 'open v2', 'close half', 'close v1']);
  });

  it('publishes the new generation before retiring the old, and the old waits for its leases', async () => {
    const log: string[] = [];
    await run(
      Effect.gen(function* () {
        const cell = yield* makePluginCell<string, string>({ id: 'p' });
        yield* cell.swap(generation(log, 'v1'));
        const round = yield* Scope.make();
        const held = yield* Effect.provideService(cell.lease, Scope.Scope, round);
        const swapping = yield* Effect.forkChild(cell.swap(generation(log, 'v2')));
        yield* Effect.sleep(10);
        // The new generation serves new rounds while the in-flight round still runs on v1.
        expect(yield* cell.current).toEqual(Option.some('v2'));
        expect(held).toBe('v1');
        expect(log).not.toContain('close v1');
        yield* Scope.close(round, Exit.void);
        const result = yield* Fiber.await(swapping);
        expect(Exit.isSuccess(result) && result.value.drained).toEqual({ kind: 'drained', generation: 1 });
      }),
    );
    expect(log).toEqual(['open v1', 'open v2', 'close v1', 'close v2']);
  });

  it('restores the previous recipe when an exclusive candidate fails', async () => {
    const log: string[] = [];
    await run(
      Effect.gen(function* () {
        const cell = yield* makePluginCell<string, string>({ id: 'port', exclusive: true });
        yield* cell.swap(generation(log, 'v1'));
        const broken = yield* Effect.exit(cell.swap(generation(log, 'v2', true)));
        expect(Exit.isFailure(broken)).toBe(true);
        expect(yield* cell.current).toEqual(Option.some('v1'));
      }),
    );
    expect(log).toEqual(['open v1', 'close v1', 'open v2', 'open v1', 'close v1']);
  });

  it('reports a hung finalizer instead of blocking the next reload', async () => {
    await run(
      Effect.gen(function* () {
        const cell = yield* makePluginCell<string, never>({ id: 'hung', drainTimeoutMs: 20 });
        yield* cell.swap(Effect.acquireRelease(Effect.succeed('v1'), () => Effect.never));
        const result = yield* cell.swap(Effect.succeed('v2'));
        expect(result.drained?.kind).toBe('timeout');
        expect(yield* cell.current).toEqual(Option.some('v2'));
      }),
    );
  });

  it('reports a failing finalizer as a failed drain, never as drained', async () => {
    await run(
      Effect.gen(function* () {
        const cell = yield* makePluginCell<string, never>({ id: 'failing' });
        yield* cell.swap(Effect.acquireRelease(Effect.succeed('v1'), () => Effect.die(new Error('close broke'))));
        const result = yield* cell.swap(Effect.succeed('v2'));
        expect(result.drained).toMatchObject({ kind: 'failed', generation: 1 });
        expect(yield* cell.current).toEqual(Option.some('v2'));
      }),
    );
  });

  it('bounds the cleanup of a failed candidate so a hung finalizer never holds the next swap', async () => {
    await run(
      Effect.gen(function* () {
        const cell = yield* makePluginCell<string, string>({ id: 'hung-candidate', drainTimeoutMs: 20 });
        const broken = yield* Effect.exit(
          cell.swap(
            Effect.gen(function* () {
              yield* Effect.acquireRelease(Effect.succeed('half'), () => Effect.never);
              return yield* Effect.fail('broke');
            }),
          ),
        );
        expect(Exit.isFailure(broken)).toBe(true);
        expect((yield* cell.swap(Effect.succeed('v2'))).generation).toBe(1);
        expect(yield* cell.current).toEqual(Option.some('v2'));
      }),
    );
  });
});

const Catalog = defineServiceContract<{ readonly owner: string }>()('test/catalog', {
  scope: 'workspace',
  description: 'A test catalog',
});
const SessionOnly = defineServiceContract<string>()('test/session-only', {
  scope: 'session',
  description: 'Per session',
});

describe('PoScopeRuntime', () => {
  it('lets a session shadow its workspace and restores the outer binding when the inner scope closes', async () => {
    const scopes = makeScopeRuntime();
    const workspace = scopes.openWorkspace('w');
    const session = scopes.openSession('s', 'w');
    const changes: string[] = [];
    const notified: string[] = [];
    scopes.subscribe((change) => {
      changes.push(`${change.scope} ${change.owner ?? '-'}`);
      notified.push(...change.dependents);
    });
    await run(
      Effect.gen(function* () {
        yield* scopes.bind(workspace, Catalog, { owner: 'workspace' }, 'a');
        yield* scopes.dependOn('tool/search', session, Catalog.po.id);
        const inner = yield* Scope.make();
        yield* Effect.provideService(scopes.bind(session, Catalog, { owner: 'session' }, 'b'), Scope.Scope, inner);
        expect(Option.map(scopes.lookup(session, Catalog.po.id), (b) => b.owner)).toEqual(Option.some('b'));
        expect(Option.map(scopes.lookup(workspace, Catalog.po.id), (b) => b.owner)).toEqual(Option.some('a'));
        yield* Scope.close(inner, Exit.void);
        expect(Option.map(scopes.lookup(session, Catalog.po.id), (b) => b.owner)).toEqual(Option.some('a'));
        // The session's reader heard both the shadowing binding and its removal.
        expect(notified).toEqual(['tool/search', 'tool/search']);
      }),
    );
    expect(Option.isNone(scopes.lookup(session, Catalog.po.id))).toBe(true);
    // The workspace never saw the session binding come and go.
    expect(changes.filter((c) => c.startsWith('workspace'))).toEqual(['workspace:w a', 'workspace:w -']);
  });

  it('refuses a session service bound at the host, where it would leak into every session', async () => {
    const scopes = makeScopeRuntime();
    const exit = await Effect.runPromiseExit(Effect.scoped(scopes.bind('host', SessionOnly, 'x', 'a')));
    expect(Exit.isFailure(exit) && Option.getOrUndefined(Exit.findErrorOption(exit))).toBeInstanceOf(
      ScopeViolationError,
    );
  });

  it('commits a change before any listener runs and isolates throwing and reentrant listeners', async () => {
    const scopes = makeScopeRuntime();
    const workspace = scopes.openWorkspace('w');
    const session = scopes.openSession('s', 'w');
    const heard: string[] = [];
    scopes.subscribe(() => {
      throw new Error('broken listener');
    });
    scopes.subscribe((change) => {
      // A reentrant read sees the committed binding, and a nested bind is announced on its own.
      const owner = Option.getOrUndefined(scopes.lookup(change.scope, change.tagId))?.owner ?? '-';
      heard.push(`${change.scope} ${change.tagId} ${owner}`);
      if (change.scope === workspace && change.owner === 'a')
        Effect.runSync(Effect.scoped(scopes.bind(session, SessionOnly, 'x', 'nested').pipe(Effect.orDie)));
    });
    await run(scopes.bind(workspace, Catalog, { owner: 'a' }, 'a'));
    expect(heard).toEqual([
      'workspace:w test/catalog a',
      'session:s test/session-only nested',
      'session:s test/session-only -',
      'session:s test/catalog a',
      'workspace:w test/catalog -',
      'session:s test/catalog -',
    ]);
  });

  it('releases each subscription and dependency registration on its own', async () => {
    const scopes = makeScopeRuntime();
    const workspace = scopes.openWorkspace('w');
    const heard: string[] = [];
    const listener = () => void heard.push('heard');
    const first = scopes.subscribe(listener);
    scopes.subscribe(listener);
    first();
    const one = Effect.runSync(Scope.make());
    const two = Effect.runSync(Scope.make());
    Effect.runSync(Scope.provide(one)(scopes.dependOn('tool/search', workspace, Catalog.po.id)));
    Effect.runSync(Scope.provide(two)(scopes.dependOn('tool/search', workspace, Catalog.po.id)));
    Effect.runSync(Scope.close(one, Exit.void));
    expect(scopes.snapshot().dependents).toEqual([
      { scope: workspace, tagId: Catalog.po.id, dependent: 'tool/search', kind: 'inject' },
    ]);
    await run(scopes.bind(workspace, Catalog, { owner: 'a' }, 'a'));
    expect(heard).toEqual(['heard', 'heard']);
    Effect.runSync(Scope.close(two, Exit.void));
    expect(scopes.snapshot().dependents).toEqual([]);
  });

  it('raises the version a session reports when an inherited binding changes', async () => {
    const scopes = makeScopeRuntime();
    const workspace = scopes.openWorkspace('w');
    const session = scopes.openSession('s', 'w');
    const versions: number[] = [];
    scopes.subscribe((change) => {
      if (change.scope === session) versions.push(change.version);
    });
    expect(scopes.version(session, Catalog.po.id)).toBe(0);
    await run(scopes.bind(workspace, Catalog, { owner: 'a' }, 'a'));
    expect(versions).toEqual([1, 2]);
    expect(scopes.version(session, Catalog.po.id)).toBe(2);
  });
});

describe('createHostServicesRegistry', () => {
  const owner = (id: string) => ({ scope: 'workspace', context: { id } }) as unknown as PoServerHostService;

  function setup(overrides: Partial<CreateHostServicesRegistryOptions> = {}) {
    const log: string[] = [];
    const notices: string[] = [];
    const registry = createHostServicesRegistry({
      identify: (host) => (host.context as unknown as { id: string }).id,
      rank: () => 0,
      onNotice: (message) => notices.push(message),
      onOwnersChanged: (name, id) => log.push(`owner ${name} ${id ?? '-'}`),
      async open() {
        return {
          scope: {} as PoServerScopeService,
          host: {
            context: {} as PoServerHostService['context'],
            registerApi: () => ({ dispose: () => {} }),
          },
          provide: async () => async () => {},
          dispose: async () => {},
        };
      },
      ...overrides,
    });
    const contribution = (build: string, fail = false): PoHostContribution => ({
      packageName: 'a',
      async activate() {
        if (fail) throw new Error(`${build} broke`);
        log.push(`activate ${build}`);
        return async () => void log.push(`cleanup ${build}`);
      },
    });
    return { registry, log, notices, contribution };
  }

  it('runs the withdrawn build again when the reload that replaced it fails', async () => {
    const { registry, log, notices, contribution } = setup();
    const withdraw = registry.register(owner('w'), contribution('v1'));
    await registry.reconcile();
    withdraw();
    await registry.reconcile();
    registry.register(owner('w'), contribution('v2', true));
    await registry.reconcile();
    expect(registry.owner('a')).toBe('w');
    expect(log).toEqual(['activate v1', 'owner a w', 'cleanup v1', 'owner a -', 'activate v1', 'owner a w']);
    expect(notices.some((n) => n.includes('v2 broke'))).toBe(true);
  });

  it('never brings back a build another owner withdrew', async () => {
    const { registry, log, contribution } = setup();
    const withdraw = registry.register(owner('x'), contribution('x1'));
    await registry.reconcile();
    withdraw();
    await registry.reconcile();
    registry.register(owner('w'), contribution('w1', true));
    await registry.reconcile();
    expect(registry.owner('a')).toBeUndefined();
    expect(log).toEqual(['activate x1', 'owner a x', 'cleanup x1', 'owner a -']);
  });

  it('stops every activation on close, once, and refuses later offers', async () => {
    const { registry, log, notices, contribution } = setup();
    registry.register(owner('w'), contribution('v1'));
    await registry.reconcile();
    const closing = registry.close();
    expect(registry.close()).toBe(closing);
    await closing;
    expect(registry.owner('a')).toBeUndefined();
    registry.register(owner('w'), contribution('v2'));
    await registry.reconcile();
    expect(log).toEqual(['activate v1', 'owner a w', 'cleanup v1', 'owner a -']);
    expect(notices).toContain('a offered a host surface after the host stopped');
  });

  it('disposes a site that opens after the bound and runs a late activation cleanup', async () => {
    const late = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    const disposed: string[] = [];
    let slowOpen = true;
    const { registry, log, notices } = setup({
      timeoutMs: 20,
      async open() {
        if (slowOpen) await late(40);
        return {
          scope: {} as PoServerScopeService,
          host: { context: {} as PoServerHostService['context'], registerApi: () => ({ dispose: () => {} }) },
          provide: async () => async () => {},
          dispose: async () => void disposed.push(slowOpen ? 'slow site' : 'site'),
        };
      },
    });
    const slow: PoHostContribution = {
      packageName: 'a',
      async activate() {
        await late(40);
        return () => void log.push('late cleanup');
      },
    };
    registry.register(owner('w'), slow);
    await registry.reconcile();
    expect(notices.some((n) => n.includes('host activation site timed out'))).toBe(true);
    await late(60);
    expect(disposed).toEqual(['slow site']);
    slowOpen = false;
    // A failed offer is retried only when its owner offers anew.
    registry.register(owner('w'), slow);
    await registry.reconcile();
    expect(notices.some((n) => n.includes('host activation timed out'))).toBe(true);
    await late(60);
    expect(disposed).toEqual(['slow site', 'site']);
    expect(log).toContain('late cleanup');
    await registry.close();
  });

  it('keeps stopping an activation after one of its API disposers throws', async () => {
    const disposed: string[] = [];
    const { registry, log, notices } = setup({
      async open() {
        return {
          scope: {} as PoServerScopeService,
          host: {
            context: {} as PoServerHostService['context'],
            registerApi: () => ({
              dispose: () => {
                throw new Error('api dispose broke');
              },
            }),
          },
          provide: async () => async () => void disposed.push('binding'),
          dispose: async () => void disposed.push('site'),
        };
      },
    });
    const withdraw = registry.register(owner('w'), {
      packageName: 'a',
      async activate(context) {
        context.host.registerApi({ basePath: 'a', start: () => ({ fetch: () => new Response(), close: () => {} }) });
        await context.provide({ name: 'test/a' } as never, {});
        return () => void log.push('cleanup');
      },
    });
    await registry.reconcile();
    withdraw();
    await registry.reconcile();
    expect(log).toContain('cleanup');
    expect(disposed).toEqual(['binding', 'site']);
    expect(notices).toContain('api dispose broke');
  });
});
