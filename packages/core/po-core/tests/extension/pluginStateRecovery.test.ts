import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Context, Effect, Exit, Layer, Ref } from 'effect';
import { describe, expect, it } from 'vitest';

import { defineRoot, defineService, type PoRootIdentity } from '../../src/extensions/effectExtensionFile';
import { defineEffectServerPlugin } from '../../src/extensions/effectServerPlugin';
import { PoInvocation, type PoInvocationService } from '../../src/schemas/pluginAbi';
import { defineServiceContract } from '../../src/schemas/serverScope';
import { bindGenerationContext } from '../../src/server/generationGate';
import { PoServerScope } from '../../src/server/serverScope';
import type { PoServerPackageFailure } from '../../src/types/server/serverScope';

bindGenerationContext(createNodePlatform().asyncContext);

const Counter = defineServiceContract<Ref.Ref<number>>('test/counter', { scope: 'session' });
const rootId = 'test/counter-root';
const Root = Context.Service<PoRootIdentity<typeof rootId>, Ref.Ref<number>>(rootId);
const open = Effect.acquireRelease(
  Effect.promise(() => PoServerScope.open('session')),
  (scope) => Effect.promise(() => scope.dispose()),
);

function fixture() {
  const events: string[] = [];
  const failures: PoServerPackageFailure[] = [];
  const options = { onNotice: () => {}, onPackageFailed: (failure: PoServerPackageFailure) => failures.push(failure) };
  let invocation!: PoInvocationService;
  let root!: Ref.Ref<number>;
  const build = (
    version: number,
    behavior: 'normal' | 'backup fails' | 'restore fails' | 'mount fails' | 'fresh' | 'hang' = 'normal',
  ) => {
    const service = Layer.effect(
      Counter,
      Effect.gen(function* () {
        const initial = yield* Ref.get(yield* Root);
        events.push('service sees ' + String(initial));
        return yield* Ref.make(initial);
      }),
    );
    const counter =
      behavior === 'fresh'
        ? defineService(Counter, service)
        : defineService(Counter, service, {
            backup: (value) => Ref.get(value),
            restore: (value, saved) =>
              Effect.gen(function* () {
                events.push('restore service ' + String(saved));
                yield* Ref.set(value, saved);
                if (behavior === 'restore fails') return yield* Effect.fail('service restore failed');
              }),
          });
    const init = Effect.gen(function* () {
      events.push('build ' + String(version));
      if (behavior === 'mount fails') return yield* Effect.fail('bad candidate');
      invocation = yield* PoInvocation;
      root = yield* Ref.make(version);
      return root;
    });
    const config = { id: rootId, services: [counter] } as const;
    const declaration =
      behavior === 'fresh'
        ? defineRoot(init, config)
        : defineRoot(init, {
            ...config,
            backup: (value) =>
              Effect.gen(function* () {
                events.push('backup ' + String(version));
                if (behavior === 'backup fails') return yield* Effect.fail('cannot save');
                if (behavior === 'hang') return yield* Effect.never;
                return { count: yield* Ref.get(value) };
              }),
            restore: (value, saved) => Ref.set(value, saved.count),
          });
    return defineEffectServerPlugin({
      name: 'counter',
      provides: { session: [Counter] },
      session: { roots: [declaration], contributions: {} },
    });
  };
  return {
    build,
    events,
    failures,
    options,
    root: () => root,
    crash: Effect.promise(() => invocation.runExit(Effect.die(new Error('crash')))),
    succeed: Effect.promise(() => invocation.runExit(Effect.void)),
  };
}

describe('opt-in layer backup and restore', () => {
  it.each(['install', 'reload'] as const)(
    'restores the confirmed root before its services after a faulty %s',
    (operation) =>
      Effect.gen(function* () {
        const scope = yield* open;
        const f = fixture();
        yield* Effect.promise(() => scope.install([f.build(1)]));
        const original = scope.resolve(Counter)!;
        yield* Ref.set(f.root(), 12);
        yield* Ref.set(original, 34);
        yield* Effect.promise(() => scope[operation]([f.build(2)], f.options));
        expect(yield* Ref.get(scope.resolve(Counter)!)).toBe(2);
        yield* Ref.set(scope.resolve(Counter)!, 99);
        expect(Exit.isFailure(yield* f.crash)).toBe(true);
        yield* Effect.promise(() => scope.install([]));
        expect(scope.resolve(Counter)).not.toBe(original);
        expect(yield* Ref.get(scope.resolve(Counter)!)).toBe(34);
        expect(f.events).toEqual([
          'build 1',
          'service sees 1',
          'backup 1',
          'build 2',
          'service sees 2',
          'build 1',
          'service sees 12',
          'restore service 34',
        ]);
        expect(f.failures).toMatchObject([{ stage: 'runtime', previous: 'restored' }]);
      }).pipe(Effect.scoped, Effect.runPromise),
  );

  it.each(['backup fails', 'hang'] as const)('keeps the exclusive incumbent live if backup fails: %s', (behavior) =>
    Effect.gen(function* () {
      const scope = yield* open;
      const f = fixture();
      yield* Effect.promise(() => scope.install([f.build(1, behavior)]));
      const original = scope.resolve(Counter)!;
      yield* Effect.promise(() => scope.reload([f.build(2)], { ...f.options, swap: 'replace', factoryTimeoutMs: 50 }));
      expect(scope.resolve(Counter)).toBe(original);
      expect(yield* f.succeed).toEqual(Exit.void);
      expect(f.events).not.toContain('build 2');
      expect(f.failures).toMatchObject([{ reason: expect.stringContaining('Backup failed'), previous: 'restored' }]);
      expect(scope.lifecycleCounts().probation).toBe(0);
    }).pipe(Effect.scoped, Effect.runPromise),
  );

  it('restores the saved state when a stop-first candidate cannot mount', () =>
    Effect.gen(function* () {
      const scope = yield* open;
      const f = fixture();
      yield* Effect.promise(() => scope.install([f.build(1)]));
      yield* Ref.set(scope.resolve(Counter)!, 41);
      yield* Effect.promise(() => scope.install([f.build(2, 'mount fails')], { ...f.options, swap: 'replace' }));
      expect(yield* Ref.get(scope.resolve(Counter)!)).toBe(41);
      expect(f.failures).toMatchObject([{ previous: 'restored' }]);
    }).pipe(Effect.scoped, Effect.runPromise));

  it.each(['atomic', 'replace'] as const)(
    'does not publish a failed restore or restart the quarantined build (%s)',
    (swap) =>
      Effect.gen(function* () {
        const scope = yield* open;
        const f = fixture();
        yield* Effect.promise(() => scope.install([f.build(1, 'restore fails')]));
        yield* Effect.promise(() => scope.install([f.build(2)], { ...f.options, swap }));
        yield* f.crash;
        yield* Effect.promise(() => scope.install([]));
        expect(scope.resolve(Counter)).toBeUndefined();
        expect(f.events.filter((e) => e === 'build 2')).toHaveLength(1);
        expect(f.failures).toMatchObject([
          { stage: 'rollback', previous: 'lost', rollbackReason: expect.stringContaining('service restore failed') },
        ]);
      }).pipe(Effect.scoped, Effect.runPromise),
  );

  it.each([true, false])('keeps the snapshot paired with the last confirmed recipe (v2 confirmed: %s)', (confirmed) =>
    Effect.gen(function* () {
      const scope = yield* open;
      const f = fixture();
      yield* Effect.promise(() => scope.install([f.build(1)]));
      yield* Ref.set(scope.resolve(Counter)!, 11);
      yield* Effect.promise(() => scope.reload([f.build(2)], { ...f.options, probation: { graduateAfter: 1 } }));
      yield* Ref.set(scope.resolve(Counter)!, 22);
      if (confirmed) yield* f.succeed;
      yield* Effect.promise(() => scope.reload([f.build(3)], f.options));
      yield* f.crash;
      yield* Effect.promise(() => scope.install([]));
      expect(yield* Ref.get(scope.resolve(Counter)!)).toBe(confirmed ? 22 : 11);
    }).pipe(Effect.scoped, Effect.runPromise),
  );

  it('keeps snapshots local when two sessions mount the same declaration', () =>
    Effect.gen(function* () {
      const first = yield* open;
      const second = yield* open;
      const shared = fixture().build(1);
      const a = fixture();
      const b = fixture();
      yield* Effect.promise(() => first.install([shared]));
      yield* Effect.promise(() => second.install([shared]));
      yield* Ref.set(first.resolve(Counter)!, 11);
      yield* Ref.set(second.resolve(Counter)!, 22);
      yield* Effect.promise(() => first.reload([a.build(2)], a.options));
      yield* Effect.promise(() => second.reload([b.build(2)], b.options));
      yield* a.crash;
      yield* Effect.promise(() => first.install([]));
      expect(yield* Ref.get(first.resolve(Counter)!)).toBe(11);
      expect(yield* Ref.get(second.resolve(Counter)!)).toBe(2);
      yield* b.crash;
      yield* Effect.promise(() => second.install([]));
      expect(yield* Ref.get(second.resolve(Counter)!)).toBe(22);
    }).pipe(Effect.scoped, Effect.runPromise));

  it('recovers an opted-in service under an ordinary root, including an undefined snapshot', () =>
    Effect.gen(function* () {
      const scope = yield* open;
      const f = fixture();
      const counter = defineService(Counter, Ref.make(0), {
        backup: () => Effect.void,
        restore: (value) => Ref.set(value, 17),
      });
      const plugin = defineEffectServerPlugin({
        name: 'counter',
        provides: { session: [Counter] },
        session: { roots: [defineRoot(Effect.void, { services: [counter] })], contributions: {} },
      });
      yield* Effect.promise(() => scope.install([plugin]));
      expect(yield* Ref.get(scope.resolve(Counter)!)).toBe(0);
      yield* Effect.promise(() => scope.install([f.build(2)], f.options));
      yield* f.crash;
      yield* Effect.promise(() => scope.install([]));
      expect(yield* Ref.get(scope.resolve(Counter)!)).toBe(17);
    }).pipe(Effect.scoped, Effect.runPromise));

  it('does not retry a failed rollback as a fresh mount when a dependency returns', () =>
    Effect.gen(function* () {
      const scope = yield* open;
      const f = fixture();
      const source = defineServiceContract<{ count: number }>('test/source', { scope: 'session' });
      const provider = defineEffectServerPlugin({
        name: 'provider',
        provides: { session: [source] },
        session: {
          roots: [defineRoot(Effect.void, { services: [defineService(source, Effect.succeed({ count: 1 }))] })],
          contributions: {},
        },
      });
      const counter = defineService(
        Counter,
        Effect.flatMap(source, ({ count }) => Ref.make(count)),
        {
          backup: (value) => Ref.get(value),
          restore: (value, saved) => Ref.set(value, saved),
        },
      );
      const plugin = defineEffectServerPlugin({
        name: 'counter',
        provides: { session: [Counter] },
        session: { roots: [defineRoot(Effect.void, { inject: [source], services: [counter] })], contributions: {} },
      });
      yield* Effect.promise(() => scope.install([provider, plugin]));
      yield* Ref.set(scope.resolve(Counter)!, 42);
      yield* Effect.promise(() => scope.install([f.build(2)], f.options));
      yield* Effect.promise(() => scope.uninstall(['provider']));
      yield* f.crash;
      yield* Effect.promise(() => scope.install([provider]));
      expect(f.failures).toMatchObject([{ stage: 'rollback', previous: 'lost' }]);
      expect(scope.resolve(Counter)).toBeUndefined();
    }).pipe(Effect.scoped, Effect.runPromise));

  it('keeps ordinary services fresh when the previous build did not opt in', () =>
    Effect.gen(function* () {
      const scope = yield* open;
      const f = fixture();
      yield* Effect.promise(() => scope.install([f.build(1, 'fresh')]));
      yield* Ref.set(scope.resolve(Counter)!, 13);
      yield* Effect.promise(() => scope.install([f.build(2)], f.options));
      yield* f.crash;
      yield* Effect.promise(() => scope.install([]));
      expect(yield* Ref.get(scope.resolve(Counter)!)).toBe(1);
    }).pipe(Effect.scoped, Effect.runPromise));
});
