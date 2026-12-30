import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Cause, Data, Deferred, Effect, Exit, Ref, Schema } from 'effect';
import { describe, expect, it } from 'vitest';

import { PluginGenerationFaultError } from '../../src/dataTypes/effectErrors';
import { defineRoot } from '../../src/extensions/effectExtensionFile';
import { defineEffectServerPlugin } from '../../src/extensions/effectServerPlugin';
import { PoInvocation, type PoInvocationService } from '../../src/schemas/pluginAbi';
import { defineServiceContract, PO_SERVER_SCOPE_CONTRACT } from '../../src/schemas/serverScope';
import { bindGenerationContext, makeGenerationGate } from '../../src/server/generationGate';
import { faultExit } from '../../src/server/reloadErrors';
import { PoServerScope } from '../../src/server/serverScope';
import type { PoServerPackageFailure } from '../../src/types/server/serverScope';
import { scopePlugin } from '../support/effectPlugin';

bindGenerationContext(createNodePlatform().asyncContext);

const price = defineServiceContract<number>('test/price', { scope: 'host' });
const openHost = Effect.acquireRelease(
  Effect.promise(() => PoServerScope.open('host')),
  (host) => Effect.promise(() => host.dispose()),
);

function pricing(cents: number, mounted?: (cents: number) => void) {
  return scopePlugin(
    'pricing',
    async (view) => {
      mounted?.(cents);
      await view.provide(price, cents);
    },
    { level: 'host' },
  );
}

class PaymentTimeout extends Data.TaggedError('PaymentTimeout') {}

describe('runtime probation across plugin boundaries', () => {
  it('counts one common provider across a diamond but not a typed failure or a previously attributed defect', () => {
    const reports: string[] = [];
    const provider = makeGenerationGate({ watching: () => true, record: (kind) => reports.push(kind) });
    const cart = makeGenerationGate({ providers: [provider] });
    cart.inheritProbation();
    const checkout = makeGenerationGate({ providers: [provider, cart] });
    checkout.inheritProbation();
    faultExit(Exit.fail(new PaymentTimeout()), 'checkout', checkout);
    const nested = faultExit(Exit.die(new Error('gateway')), 'payments', makeGenerationGate());
    faultExit(nested, 'checkout', checkout);
    expect(reports).toEqual([]);
    faultExit(Exit.die(new Error('negative price')), 'checkout', checkout);
    expect(reports).toEqual(['defect']);
    faultExit(Exit.fail(new PaymentTimeout()), 'pricing', provider);
    expect(reports).toEqual(['defect', 'failure']);
  });

  it.each(['timeout', 'nested defect', 'unmarked defect'])('does not blame new pricing for a payment %s', (problem) =>
    Effect.gen(function* () {
      const host = yield* openHost;
      const session = yield* Effect.promise(() => PoServerScope.open('session', host));
      const charges: number[] = [];
      const payments = defineServiceContract<{ charge(cents: number): Effect.Effect<never, PaymentTimeout> }>(
        'test/payments',
        { scope: 'session' },
      );
      const gateway = defineEffectServerPlugin({
        name: 'payments',
        session: {
          roots: [
            defineRoot(
              Effect.gen(function* () {
                const view = yield* PO_SERVER_SCOPE_CONTRACT;
                const invocation = yield* PoInvocation;
                const charge = (cents: number) =>
                  Effect.suspend(() => {
                    charges.push(cents);
                    if (problem === 'timeout') return Effect.fail(new PaymentTimeout());
                    const crash = Effect.die(new Error('payment crashed'));
                    return problem === 'nested defect'
                      ? Effect.flatten(Effect.promise(() => invocation.runExit(crash)))
                      : crash;
                  });
                yield* Effect.promise(() => view.provide(payments, { charge }));
              }),
            ),
          ],
          contributions: {},
        },
      });
      let checkout!: () => Promise<Exit.Exit<never, PaymentTimeout>>;
      const consumer = defineEffectServerPlugin({
        name: 'checkout',
        session: {
          roots: [
            defineRoot(
              Effect.gen(function* () {
                const invocation = yield* PoInvocation;
                const payment = yield* payments;
                const cents = yield* price;
                checkout = () => invocation.runExit(payment.charge(cents));
              }),
              { inject: [price, payments] },
            ),
          ],
          contributions: {},
        },
      });
      yield* Effect.promise(() => host.install([pricing(100)]));
      yield* Effect.promise(() => session.install([gateway]));
      yield* Effect.promise(() => session.install([consumer]));
      yield* Effect.promise(() => host.reload([pricing(125)]));
      for (let attempt = 0; attempt < (problem === 'timeout' ? 3 : 1); attempt++) {
        const result = yield* Effect.promise(checkout);
        if (Exit.isSuccess(result)) throw new Error('payment unexpectedly succeeded');
        const failure = Cause.squash(result.cause);
        if (problem === 'timeout') expect(failure).toBeInstanceOf(PaymentTimeout);
        else expect(failure).toBeInstanceOf(PluginGenerationFaultError);
      }
      yield* Effect.promise(() => host.install([]));
      expect(charges).toEqual(problem === 'timeout' ? [125, 125, 125] : [125]);
      expect(host.resolve(price)).toBe(125);
      expect(host.lifecycleCounts()).toMatchObject({ probation: 1, quarantine: 0 });
    }).pipe(Effect.scoped, Effect.runPromise),
  );

  it('rolls back once when 100 sessions concurrently reject the same host replacement', { timeout: 20_000 }, () =>
    Effect.gen(function* () {
      const host = yield* openHost;
      const count = 100;
      const entered = yield* Ref.make(0);
      const release = yield* Deferred.make<void>();
      const mounts: number[] = [];
      const failures: PoServerPackageFailure[] = [];
      const build = (cents: number) => pricing(cents, (value) => mounts.push(value));
      yield* Effect.promise(() => host.install([build(100)]));
      // No invocation can trip probation before all 100 have been admitted on B.
      const rejectPrice = Effect.gen(function* () {
        if ((yield* Ref.updateAndGet(entered, (n) => n + 1)) === count) yield* Deferred.succeed(release, undefined);
        yield* Deferred.await(release);
        return yield* Effect.die(new Error('negative price'));
      });
      const sessions = yield* Effect.forEach(
        Array.from({ length: count }),
        () =>
          Effect.gen(function* () {
            const session = yield* Effect.promise(() => PoServerScope.open('session', host));
            const seen: number[] = [];
            let checkout!: (signal: AbortSignal) => Promise<Exit.Exit<number>>;
            const consumer = defineEffectServerPlugin({
              name: 'checkout',
              session: {
                roots: [
                  defineRoot(
                    Effect.gen(function* () {
                      const invocation = yield* PoInvocation;
                      const cents = yield* price;
                      seen.push(cents);
                      checkout = (signal) =>
                        invocation.runExit(cents < 0 ? rejectPrice : Effect.succeed(cents), { signal });
                    }),
                    { inject: [price] },
                  ),
                ],
                contributions: {},
              },
            });
            yield* Effect.promise(() => session.install([consumer]));
            return { session, seen, call: Effect.promise((signal) => checkout(signal)) };
          }),
        { concurrency: 10 },
      );
      yield* Effect.promise(() => host.reload([build(-10)], { onPackageFailed: (f) => failures.push(f) }));
      const results = yield* Effect.forEach(sessions, (s) => s.call, { concurrency: 'unbounded' }).pipe(
        Effect.timeout('5 seconds'),
      );
      for (const result of results) {
        expect(Exit.isFailure(result) && Cause.squash(result.cause)).toBeInstanceOf(PluginGenerationFaultError);
      }
      // Drain the scope queues before exercising the new bindings, without polling or replaying a failed request.
      yield* Effect.promise(() => host.install([]));
      yield* Effect.forEach(
        sessions,
        ({ session, seen, call }) =>
          Effect.gen(function* () {
            yield* Effect.promise(() => session.install([]));
            expect(yield* call).toEqual(Exit.succeed(100));
            expect(seen).toEqual([100, -10, 100]);
            expect(session.lifecycleCounts().quarantine).toBe(0);
          }),
        { concurrency: 10 },
      );
      expect(yield* Ref.get(entered)).toBe(count);
      expect(mounts).toEqual([100, -10, 100]);
      expect(failures).toMatchObject([{ packageName: 'pricing', stage: 'runtime', previous: 'restored' }]);
      expect(host.lifecycleCounts()).toMatchObject({ quarantine: 1, probation: 0 });
    }).pipe(Effect.scoped, Effect.runPromise),
  );

  it.each(['atomic', 'replace'] as const)(
    'leaves incompatible plugin state untouched when restore fails (swap: %s)',
    (swap) =>
      Effect.gen(function* () {
        const directory = yield* Effect.acquireRelease(
          Effect.promise(() => mkdtemp(join(tmpdir(), 'po-probation-'))),
          (path) => Effect.promise(() => rm(path, { recursive: true, force: true })),
        );
        const file = join(directory, 'state.json');
        const write = (format: number) => Effect.promise(() => writeFile(file, JSON.stringify({ format })));
        const read = Effect.promise(() => readFile(file, 'utf8'));
        const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({ format: Schema.Literal(1) })));
        yield* write(1);
        const host = yield* openHost;
        const mounts: number[] = [];
        const failures: PoServerPackageFailure[] = [];
        let invocation!: PoInvocationService;
        const build = (version: number) =>
          defineEffectServerPlugin({
            name: 'stateful',
            host: {
              roots: [
                defineRoot(
                  Effect.gen(function* () {
                    mounts.push(version);
                    // Only the plugin knows its file format. Validate before exposing any service or writing.
                    if (version === 1) yield* decode(yield* read);
                    const view = yield* PO_SERVER_SCOPE_CONTRACT;
                    invocation = yield* PoInvocation;
                    yield* Effect.promise(() => view.provide(price, version));
                  }),
                ),
              ],
              contributions: {},
            },
          });
        const bad = build(2);
        yield* Effect.promise(() => host.install([build(1)]));
        yield* Effect.promise(() => host.install([bad], { swap, onPackageFailed: (f) => failures.push(f) }));
        const result = yield* Effect.promise(() =>
          invocation.runExit(write(2).pipe(Effect.andThen(Effect.die(new Error('crash after write'))))),
        );
        expect(Exit.isFailure(result)).toBe(true);
        yield* Effect.promise(() => host.install([]));
        expect(failures).toMatchObject([
          {
            packageName: 'stateful',
            previous: 'lost',
            stage: 'rollback',
            rollbackReason: expect.stringContaining('format'),
          },
        ]);
        expect(host.resolve(price)).toBeUndefined();
        expect(host.lifecycleCounts()).toMatchObject({ quarantine: 1, probation: 0 });
        yield* Effect.promise(() => host.install([bad]));
        expect(mounts).toEqual([1, 2, 1]);
        expect(yield* read).toBe(JSON.stringify({ format: 2 }));
      }).pipe(Effect.scoped, Effect.runPromise),
  );
});
