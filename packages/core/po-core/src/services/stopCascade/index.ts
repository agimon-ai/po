/**
 * Stop cascade: owns abort listeners for provider sessions (main and owned child lanes) and the
 * fibers of turn-owned work, so a person's Stop reaches every live bridged query concurrently.
 * Scope finalizers interrupt everything still registered when the session scope closes.
 */
import { Context, Effect, FiberMap, Layer, Ref } from 'effect';

import { StopCascadeAbortFailed } from '../../dataTypes/stopCascadeErrors';

export type CascadeScope = 'owned' | 'all';

export interface OwnedLane {
  readonly providerSessionId: string;
  /** Detached lanes survive Stop and are only reached by Stop all. */
  readonly detached: boolean;
  /** Cancel the live provider turn. Must not wait for the turn to settle. */
  readonly abort: () => Promise<void> | void;
}

export interface CascadeReport {
  readonly operationId: string;
  readonly reached: readonly string[];
  readonly failed: readonly string[];
  readonly interruptedFibers: number;
}

export interface StopCascadeShape {
  /** Register a provider lane. Returns an unregister function. */
  register(lane: OwnedLane): Effect.Effect<() => void>;
  /** Run turn-owned work that Stop interrupts; detached work is interrupted only by Stop all. */
  fork<A, E>(key: string, work: Effect.Effect<A, E>, options?: { readonly detached?: boolean }): Effect.Effect<void>;
  cascade(operationId: string, scope: CascadeScope): Effect.Effect<CascadeReport>;
  readonly size: Effect.Effect<number>;
}

export class StopCascade extends Context.Service<StopCascade, StopCascadeShape>()('@agimon-ai/po-core/StopCascade') {
  static readonly layer = Layer.effect(StopCascade, makeStopCascade());
}

export function makeStopCascade() {
  return Effect.gen(function* () {
    const lanes = yield* Ref.make<ReadonlyMap<string, OwnedLane>>(new Map());
    const owned = yield* FiberMap.make<string>();
    const detached = yield* FiberMap.make<string>();

    const register = Effect.fnUntraced(function* (lane: OwnedLane) {
      yield* Ref.update(lanes, (map) => new Map(map).set(lane.providerSessionId, lane));
      return () => {
        Effect.runSync(
          Ref.update(lanes, (map) => {
            if (map.get(lane.providerSessionId) !== lane) return map;
            const next = new Map(map);
            next.delete(lane.providerSessionId);
            return next;
          }),
        );
      };
    });

    const fork = <A, E>(key: string, work: Effect.Effect<A, E>, options?: { readonly detached?: boolean }) =>
      FiberMap.run(options?.detached ? detached : owned, key, work).pipe(Effect.asVoid);

    const cascade = Effect.fn('StopCascade.cascade')(function* (operationId: string, scope: CascadeScope) {
      const targets = [...(yield* Ref.get(lanes)).values()].filter((lane) => scope === 'all' || !lane.detached);
      const results = yield* Effect.forEach(
        targets,
        (lane) =>
          Effect.tryPromise({
            try: async () => lane.abort(),
            catch: (cause) => new StopCascadeAbortFailed({ cause }),
          }).pipe(
            Effect.as({ id: lane.providerSessionId, ok: true as const }),
            Effect.catch(() => Effect.succeed({ id: lane.providerSessionId, ok: false as const })),
          ),
        { concurrency: 'unbounded' },
      );
      const ownedCount = yield* FiberMap.size(owned);
      const detachedCount = scope === 'all' ? yield* FiberMap.size(detached) : 0;
      yield* FiberMap.clear(owned);
      if (scope === 'all') yield* FiberMap.clear(detached);
      return {
        operationId,
        reached: results.filter((r) => r.ok).map((r) => r.id),
        failed: results.filter((r) => !r.ok).map((r) => r.id),
        interruptedFibers: ownedCount + detachedCount,
      } satisfies CascadeReport;
    });

    return StopCascade.of({
      register,
      fork,
      cascade,
      size: Effect.map(Ref.get(lanes), (map) => map.size),
    });
  });
}
