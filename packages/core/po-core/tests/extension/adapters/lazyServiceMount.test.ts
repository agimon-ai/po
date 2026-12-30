import { DiServiceBindingRetired } from '@agimon-ai/po-di/graph';
import { Context, Effect, Exit, Layer, ManagedRuntime, Scope } from 'effect';
import { describe, expect, it } from 'vitest';

import {
  acquireLazyServiceExecution,
  defineLazyService,
  defineLazyServiceContract,
  defineRoot,
  getLazyServiceRuntime,
  withLazyServiceExecution,
} from '../../../src/extensions/effectExtensionFile';
import { defineEffectServerPlugin } from '../../../src/extensions/effectServerPlugin';
import type { AnyPoServiceTag } from '../../../src/schemas/serviceTag';
import { makeGenerationGate } from '../../../src/server/generationGate';
import { mountLevel } from '../../../src/server/pluginMount';
import { readyActivity } from '../../../src/server/pluginMountReadiness';
import { createPoServerHost } from '../../../src/services/serverHost';

const LazyStore = defineLazyServiceContract<{ describe(): string }, { id: number; run(): string }>()(
  'test/lazy-store',
  {
    scope: 'session',
    description: 'Test lazy service with cold metadata loader and scoped execution resource.',
  },
);

describe('defineLazyService runtime fulfillment', () => {
  it('mounts cold loader only, exposes non-throwing execution handle, holds gate lease during execution, and shares scoped RcRef', async () => {
    const events: string[] = [];
    let execCounter = 0;

    const lazyLayer = defineLazyService(LazyStore, {
      loader: Effect.sync(() => {
        events.push('loader');
        return { describe: () => 'cold-metadata' };
      }),
      execution: Effect.acquireRelease(
        Effect.sync(() => {
          const id = ++execCounter;
          events.push(`acquire:${id}`);
          return { id, run: () => `warm-${id}` };
        }),
        (resource) =>
          Effect.sync(() => {
            events.push(`release:${resource.id}`);
          }),
      ),
    });

    const plugin = defineEffectServerPlugin({
      name: 'lazy-plugin',
      provides: { session: [LazyStore] },
      session: {
        roots: [defineRoot(Effect.succeed({ ok: true }), { services: [lazyLayer] })],
        contributions: {},
      },
    });

    const host = createPoServerHost({
      scope: 'session',
      context: { scope: 'session', cwd: '/', onNotice: () => {} },
    });
    const provided = new Map<string, unknown>();
    const cleanups: (() => void | Promise<void>)[] = [];
    const gate = makeGenerationGate();
    const signal = new AbortController().signal;

    try {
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
            throw new Error('unexpected lease');
          },
        },
        provide: async (tag: AnyPoServiceTag, value: unknown) => {
          provided.set(tag.po.id, value);
        },
        own: (cleanup) => cleanups.push(cleanup),
        signal,
        gate,
        onAbandonFailure: (error) => {
          throw error;
        },
      });

      expect(events).toEqual(['loader']);
      const service = provided.get(LazyStore.po.id) as Context.Service.Shape<typeof LazyStore>;
      expect(service.loader.describe()).toBe('cold-metadata');

      // Accessing execution must not throw and must not eagerly acquire the execution resource.
      expect(() => service.execution).not.toThrow();
      expect(service.execution).toBeDefined();
      expect(events).toEqual(['loader']);
      expect(getLazyServiceRuntime(service)).toBeDefined();
      expect(gate.active).toBe(0);

      // Overlapping scoped execution leases share one RcRef instance and hold generation gate leases.
      const results = await Effect.runPromise(
        Effect.gen(function* () {
          const scopeA = yield* Scope.make();
          const scopeB = yield* Scope.make();
          const execA = yield* acquireLazyServiceExecution(service).pipe(Scope.provide(scopeA));
          expect(gate.active).toBe(1);
          const execB = yield* acquireLazyServiceExecution(service).pipe(Scope.provide(scopeB));
          expect(gate.active).toBe(2);
          expect(execA).toBe(execB);

          yield* Scope.close(scopeA, Exit.void);
          expect(gate.active).toBe(1);
          expect(events).toEqual(['loader', 'acquire:1']);

          yield* Scope.close(scopeB, Exit.void);
          expect(gate.active).toBe(0);
          return [execA.run(), execB.run()] as const;
        }),
      );

      expect(results).toEqual(['warm-1', 'warm-1']);
      expect(events).toEqual(['loader', 'acquire:1', 'release:1']);

      // Helper wrapper acquires and releases cleanly around a single execution.
      const single = await Effect.runPromise(
        withLazyServiceExecution(service, (exec) =>
          Effect.sync(() => {
            expect(gate.active).toBe(1);
            return exec.run();
          }),
        ),
      );
      expect(single).toBe('warm-2');
      expect(gate.active).toBe(0);
      expect(events).toEqual(['loader', 'acquire:1', 'release:1', 'acquire:2', 'release:2']);

      const activity = readyActivity(
        {
          name: 'test',
          start: async () => {
            expect(gate.active).toBe(1);
            expect(events.at(-1)).toBe('acquire:3');
            return () => {};
          },
        },
        [LazyStore, LazyStore],
        Context.make(LazyStore, service),
      );
      expect(gate.active).toBe(0);
      expect(events.at(-1)).toBe('release:2');
      await activity.start({ signal: new AbortController().signal } as Parameters<typeof activity.start>[0]);
      expect(events.at(-1)).toBe('release:3');
      expect(gate.active).toBe(0);

      // Retiring/unmounting the generation rejects further execution demand with DiServiceBindingRetired.
      for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
      const afterRetire = await Effect.runPromiseExit(
        withLazyServiceExecution(service, (exec) => Effect.sync(() => exec.run())),
      );
      expect(Exit.isFailure(afterRetire)).toBe(true);
      if (Exit.isFailure(afterRetire)) {
        const failure = afterRetire.cause.reasons[0];
        expect(failure && 'error' in failure ? failure.error : undefined).toBeInstanceOf(DiServiceBindingRetired);
      }
    } finally {
      for (const cleanup of cleanups.reverse()) await cleanup();
      host.dispose();
    }
  });

  it('uses a layer-scoped RcRef with no throwing placeholder when built outside pluginMount', async () => {
    const events: string[] = [];
    const DepTag = Context.Service<{ readonly prefix: string }>('test/lazy-dep');

    const lazyLayer = defineLazyService(LazyStore, {
      loader: Effect.sync(() => {
        events.push('loader');
        return { describe: () => 'standalone' };
      }),
      execution: Effect.gen(function* () {
        const dep = yield* DepTag;
        return yield* Effect.acquireRelease(
          Effect.sync(() => {
            events.push('acquire');
            return { id: 1, run: () => `${dep.prefix}:warm` };
          }),
          () =>
            Effect.sync(() => {
              events.push('release');
            }),
        );
      }),
    });

    const runtime = ManagedRuntime.make(Layer.provide(lazyLayer, Layer.succeed(DepTag, { prefix: 'ctx' })));
    try {
      const service = await runtime.runPromise(LazyStore);
      expect(events).toEqual(['loader']);
      expect(service.loader.describe()).toBe('standalone');
      expect(() => service.execution).not.toThrow();
      expect(events).toEqual(['loader']);

      const value = await Effect.runPromise(withLazyServiceExecution(service, (exec) => Effect.sync(() => exec.run())));
      expect(value).toBe('ctx:warm');
      expect(events).toEqual(['loader', 'acquire', 'release']);
    } finally {
      await runtime.dispose();
    }
  });
});
