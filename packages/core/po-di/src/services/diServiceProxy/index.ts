import { Effect, Exit, Layer, RcRef, Scope, TxRef, type Context, type Duration } from 'effect';

import { DiServiceBindingRetired } from '../../dataTypes/DiServiceBindingRetired';

/** Read-only consumers receive only this capability, never the execution factory. */
export interface DiDataLoader<L, E = never> {
  readonly loader: Effect.Effect<L, E, Scope.Scope>;
}

/** A Context service value. Yield a lease inside the operation scope, not during DI resolution. */
export interface DiServiceProxy<L, A, LE = never, E = never> extends DiDataLoader<L, LE> {
  readonly resource: Effect.Effect<A, E, Scope.Scope>;
}

/** STM-readable lifecycle state for a single generation-owned service binding. */
export interface DiServiceBindingState {
  readonly epoch: number;
  readonly retired: boolean;
}

export interface DiServiceBindingOptions<L, A, LE, E, LR, R> {
  readonly loader: Effect.Effect<L, LE, LR | Scope.Scope>;
  readonly acquire: (data: DiDataLoader<L, LE>) => Effect.Effect<A, E, R | Scope.Scope>;
  readonly idleTimeToLive?: Duration.Input;
  /** Optional generation identity recorded on retirement errors. */
  readonly generationId?: number;
  readonly incarnation?: symbol;
  /** Optional external fence checked at both acquisition start and completion. */
  readonly isCurrent?: () => boolean;
}

export interface DiGenerationLayerCache {
  readonly build: <ROut, E, RIn>(
    dependencyFingerprint: string,
    layer: Layer.Layer<ROut, E, RIn>,
    scope: Scope.Scope,
  ) => Effect.Effect<Context.Context<ROut>, E, RIn>;
  readonly size: Effect.Effect<number>;
  readonly invalidate: Effect.Effect<void>;
}

/** Resolve the published generation at effect execution, even for previously composed operations. */
export function diServiceProxy<L, A, LE, E, F>(
  current: Effect.Effect<DiServiceProxy<L, A, LE, E>, F, Scope.Scope>,
): DiServiceProxy<L, A, LE | F, E | F> {
  return {
    loader: Effect.flatMap(current, (binding) => binding.loader),
    resource: Effect.flatMap(current, (binding) => binding.resource),
  };
}

/**
 * Generation-owned memoized Layer builder keyed by effective staged dependency fingerprint.
 * Different fingerprints never share MemoMap entries, preventing staged candidates from
 * leaking instances across dependency graph revisions.
 */
export function makeDiGenerationLayerCache(): Effect.Effect<DiGenerationLayerCache> {
  return Effect.sync(() => {
    const memoMaps = new Map<string, Layer.MemoMap>();
    const getMemoMap = (fingerprint: string) =>
      Effect.suspend(() => {
        const existing = memoMaps.get(fingerprint);
        if (existing) return Effect.succeed(existing);
        return Effect.tap(Layer.makeMemoMap, (created) =>
          Effect.sync(() => {
            memoMaps.set(fingerprint, created);
          }),
        );
      });
    return {
      build: (fingerprint, layer, scope) =>
        Effect.flatMap(getMemoMap(fingerprint), (memoMap) => Layer.buildWithMemoMap(memoMap, scope)(layer)),
      size: Effect.sync(() => memoMaps.size),
      invalidate: Effect.sync(() => {
        memoMaps.clear();
      }),
    };
  });
}

function makeBindingCore<L, A, LE, E, LR, R>(
  options: DiServiceBindingOptions<L, A, LE, E, LR, R>,
  reacquireOnSuperseded: boolean,
) {
  return Effect.gen(function* () {
    const state = yield* TxRef.make<DiServiceBindingState>({ epoch: 0, retired: false });
    const data = yield* RcRef.make({ acquire: options.loader });
    const loader = RcRef.get(data);
    const retiredError = (reason: 'retired' | 'superseded') =>
      new DiServiceBindingRetired({
        generationId: options.generationId,
        incarnation: options.incarnation,
        reason,
      });

    const acquireFenced: Effect.Effect<A, E | DiServiceBindingRetired, LR | R | Scope.Scope> =
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          while (true) {
            const attempt = yield* Effect.tx(TxRef.get(state));
            if (attempt.retired || (options.isCurrent && !options.isCurrent())) {
              return yield* retiredError(attempt.retired ? 'retired' : 'superseded');
            }
            const childScope = yield* Scope.make();
            const result = yield* Effect.exit(
              Scope.provide(restore(Effect.suspend(() => options.acquire({ loader }))), childScope),
            );
            if (Exit.isFailure(result)) {
              yield* Scope.close(childScope, result);
              return yield* result;
            }
            const after = yield* Effect.tx(TxRef.get(state));
            const stale = after.retired || after.epoch !== attempt.epoch || (options.isCurrent && !options.isCurrent());
            if (stale) {
              // Discard and close superseded acquisition scope unconditionally,
              // even if options.acquire ignored interruption.
              yield* Scope.close(childScope, Exit.void);
              if (!after.retired && reacquireOnSuperseded && (!options.isCurrent || options.isCurrent())) {
                continue;
              }
              return yield* retiredError(after.retired ? 'retired' : 'superseded');
            }
            yield* Effect.addFinalizer((exit) => Scope.close(childScope, exit));
            return result.value;
          }
        }),
      );

    const resource = yield* RcRef.make({
      acquire: acquireFenced,
      idleTimeToLive: options.idleTimeToLive,
    });

    const releaseIdle = Effect.gen(function* () {
      yield* Effect.tx(TxRef.update(state, (current) => ({ ...current, epoch: current.epoch + 1 })));
      yield* RcRef.invalidate(resource);
    });

    const retire = Effect.gen(function* () {
      yield* Effect.tx(TxRef.update(state, (current) => ({ epoch: current.epoch + 1, retired: true })));
      yield* RcRef.invalidate(resource);
    });

    const getResource = Effect.gen(function* () {
      const current = yield* Effect.tx(TxRef.get(state));
      if (current.retired || (options.isCurrent && !options.isCurrent())) {
        return yield* retiredError(current.retired ? 'retired' : 'superseded');
      }
      return yield* RcRef.get(resource);
    });

    const isCallable = (current: DiServiceBindingState) =>
      !current.retired && (!options.isCurrent || options.isCurrent());

    return {
      state,
      isCallable,
      loader,
      getResource,
      releaseIdle,
      retire,
      generationId: options.generationId,
      incarnation: options.incarnation,
    };
  });
}

/**
 * Build in the generation's Layer scope. The loader and resource have independent lifetimes.
 * Only resources that actually use the loader retain its lease. Neither factory runs at bind time.
 *
 * invalidate / releaseIdle releases idle resource residency and fences in-flight acquisitions
 * without marking the binding retired (next execution demand reacquires cleanly).
 * retire permanently closes new execution demands with DiServiceBindingRetired while allowing
 * existing leases to finish against their original resource scope.
 */
export function makeDiServiceBinding<L, A, LE, E, LR, R>(options: {
  readonly loader: Effect.Effect<L, LE, LR | Scope.Scope>;
  readonly acquire: (data: DiDataLoader<L, LE>) => Effect.Effect<A, E, R | Scope.Scope>;
  readonly idleTimeToLive?: Duration.Input;
}) {
  return Effect.map(makeBindingCore(options, true), (core) => ({
    proxy: {
      loader: core.loader,
      resource: core.getResource as Effect.Effect<A, E, Scope.Scope>,
    } satisfies DiServiceProxy<L, A, LE, E>,
    /** Owner-only idle residency release. Fences in-flight acquisitions; next demand reacquires. */
    invalidate: core.releaseIdle,
    /** Explicit alias for idle residency release. */
    releaseIdle: core.releaseIdle,
    /** Owner-only permanent retirement. Existing leases finish against their original resource. */
    retire: core.retire,
    /** STM-readable state ref for composing publication/readiness predicates. */
    state: core.state,
    isCallable: core.isCallable,
  }));
}

/**
 * Generation-fenced binding whose proxy explicitly surfaces DiServiceBindingRetired when
 * execution demand arrives after permanent retirement or when an acquisition is superseded while
 * in flight (even if the acquisition ignores interruption).
 */
export function makeFencedDiServiceBinding<L, A, LE, E, LR, R>(options: DiServiceBindingOptions<L, A, LE, E, LR, R>) {
  return Effect.map(makeBindingCore(options, false), (core) => ({
    proxy: {
      loader: core.loader,
      resource: core.getResource as Effect.Effect<A, E | DiServiceBindingRetired, Scope.Scope>,
    } satisfies DiServiceProxy<L, A, LE, E | DiServiceBindingRetired>,
    /** Owner-only idle residency release. Fences in-flight acquisitions; next demand reacquires. */
    invalidate: core.releaseIdle,
    /** Explicit alias for idle residency release. */
    releaseIdle: core.releaseIdle,
    /** Owner-only permanent retirement. Fails new demands with DiServiceBindingRetired. */
    retire: core.retire,
    /** STM-readable state ref for composing publication/readiness predicates. */
    state: core.state,
    isCallable: core.isCallable,
    generationId: core.generationId,
    incarnation: core.incarnation,
  }));
}
