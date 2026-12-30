import { Context, Effect, Layer, Ref } from 'effect';
import { expect, it } from 'vitest';

import {
  DiTree,
  diNodeId,
  diServiceProxy,
  makeDiServiceBinding,
  planDiGraph,
  type DiServiceProxy,
} from '../../src/exports/graph';
import { DiTransactionCoordinator } from '../../src/exports/transaction';

const tree = new DiTree('test', 'host', new DiTransactionCoordinator(() => false));
const id = (key: string) => diNodeId('test', 'host', key);
const plan = planDiGraph(tree, [
  { scopeId: 'host', nodeKey: 'tools', dependencies: [] },
  ...Array.from({ length: 100 }, (_, index) => ({
    scopeId: 'host',
    nodeKey: String(index),
    dependencies: [{ provider: 'tools', kind: 'inject' as const }],
  })),
]);

it('resolves 100 proxies without loading, pages independently, and shares only demanded execution leases', async () => {
  const events: string[] = [];
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const services = yield* plan.bindServices<string, string>({
          loader: (key, providers) => {
            expect(providers.get(id('tools'))).not.toHaveProperty('resource');
            events.push('loader');
            return Effect.succeed(key);
          },
          acquire: (key, data, providers) =>
            Effect.gen(function* () {
              if (key !== id('tools')) {
                yield* data.loader;
                yield* providers.get(id('tools'))!.resource;
              }
              return yield* Effect.acquireRelease(
                Effect.sync(() => {
                  events.push(key);
                  return key;
                }),
                () =>
                  Effect.sync(() => {
                    events.push('release:' + key);
                  }),
              );
            }),
        });
        const proxies = yield* Effect.forEach(plan.order, services.resolve);
        expect(proxies).toHaveLength(101);
        const first = yield* services.resolve(id('0'));
        expect(yield* services.resolve(id('0'))).toBe(first);
        expect(events).toEqual([]);
        expect(yield* Effect.scoped(first.loader)).toBe(id('0'));
        expect(events).toEqual(['loader']);
        yield* Effect.scoped(Effect.all([first.resource, first.resource], { concurrency: 'unbounded' }));
        expect(events).toEqual([
          'loader',
          'loader',
          id('tools'),
          id('0'),
          'release:' + id('0'),
          'release:' + id('tools'),
        ]);
        expect((yield* Effect.flip(services.resolve('absent')))._tag).toBe('DiNodeUnavailable');
      }),
    ),
  );
});

class Session extends Context.Service<Session, DiServiceProxy<string, number>>()('test/Session') {}

it('publishes a stable Effect service, routes retained operations to the current generation and drains leases', async () => {
  const events: string[] = [];
  const binding = (generation: number) =>
    makeDiServiceBinding({
      loader: Effect.succeed(String(generation)),
      acquire: () =>
        Effect.acquireRelease(
          Effect.sync(() => {
            events.push('open:' + generation);
            return generation;
          }),
          () =>
            Effect.sync(() => {
              events.push('close:' + generation);
            }),
        ),
      idleTimeToLive: '1 hour',
    });
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const one = yield* binding(1);
        const two = yield* binding(2);
        const active = yield* Ref.make(one.proxy);
        const layer = Layer.succeed(Session, diServiceProxy(Ref.get(active)));
        yield* Effect.provide(
          Effect.gen(function* () {
            const proxy = yield* Session;
            const send = proxy.resource;
            expect(events).toEqual([]);
            yield* Effect.scoped(
              Effect.gen(function* () {
                expect(yield* send).toBe(1);
                yield* Ref.set(active, two.proxy);
                yield* one.invalidate;
                expect(yield* proxy.loader).toBe('2');
                expect(yield* send).toBe(2);
                expect(events).toEqual(['open:1', 'open:2']);
              }),
            );
            expect(events).toEqual(['open:1', 'open:2', 'close:1']);
            expect(yield* Effect.scoped(send)).toBe(2);
            yield* two.invalidate;
            expect(yield* Effect.scoped(send)).toBe(2);
            expect(yield* Session).toBe(proxy);
          }),
          layer,
        );
      }),
    ),
  );
  expect(events).toEqual(['open:1', 'open:2', 'close:1', 'close:2', 'open:2', 'close:2']);
});

it('keeps reads available after a failed execution acquisition and retries only on execution demand', async () => {
  let attempts = 0;
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const { proxy } = yield* makeDiServiceBinding({
          loader: Effect.succeed('page'),
          acquire: () => (++attempts === 1 ? Effect.fail('not ready') : Effect.succeed('ready')),
        });
        expect(yield* Effect.flip(Effect.scoped(proxy.resource))).toBe('not ready');
        expect(yield* Effect.scoped(proxy.loader)).toBe('page');
        expect(attempts).toBe(1);
        expect(yield* Effect.scoped(proxy.resource)).toBe('ready');
      }),
    ),
  );
});
