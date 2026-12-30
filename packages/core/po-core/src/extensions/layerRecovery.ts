import { Context, Effect, Layer, Option } from 'effect';

import type { PoBoundaryFailure } from '../dataTypes/effectBoundaryErrors';
import { poBoundaryFailure } from '../schemas/effectBoundary';

/** Capture immutable, detached plugin-owned data. Restore only into a new instance of the same declaration. */
export interface PoRecovery<Value, Snapshot, RestoreError = unknown> {
  readonly backup: (value: Value) => Effect.Effect<Snapshot, unknown>;
  readonly restore: (value: Value, snapshot: NoInfer<Snapshot>) => Effect.Effect<void, RestoreError>;
}

export type LayerSnapshot = ReadonlyMap<symbol, unknown>;

/** Local to one mounting generation. Only the returned data, never the live callbacks, goes on probation. */
export class LayerRecovery {
  private readonly backups = new Map<symbol, Effect.Effect<unknown, PoBoundaryFailure>>();

  constructor(private snapshot?: LayerSnapshot) {}

  get enabled() {
    return this.backups.size > 0;
  }

  /** Make registration available during layer construction, never in the mounted or shared context. */
  mount<E>(layer: Layer.Layer<never, E>) {
    return Layer.provide(layer, Layer.succeed(RegisterRecovery, this.register.bind(this)));
  }

  private register<Value, Snapshot, E>(key: symbol, value: Value, recovery: PoRecovery<Value, Snapshot, E>) {
    this.backups.set(
      key,
      Effect.suspend(() =>
        (recovery as { readonly backup: (v: Value) => Effect.Effect<Snapshot, PoBoundaryFailure> }).backup(value),
      ).pipe(Effect.mapError(poBoundaryFailure)),
    );
    // Each declaration owns a unique key and the confirmed recipe retains that same declaration.
    return this.snapshot?.has(key) ? recovery.restore(value, this.snapshot.get(key) as Snapshot) : Effect.void;
  }

  ready(): void {
    const snapshot = this.snapshot;
    this.snapshot = undefined;
    if (!snapshot) return;
    for (const key of snapshot.keys()) {
      if (!this.backups.has(key)) throw new Error('A backed-up layer was not rebuilt during restore');
    }
  }

  capture(
    timeoutMs: number,
  ): Effect.Effect<LayerSnapshot, Error & { readonly _tag: 'PoBoundaryFailure'; readonly cause: unknown }> {
    const collect = Effect.forEach(this.backups, ([key, backup]) => Effect.map(backup, (data) => [key, data] as const));
    return collect.pipe(
      Effect.timeout(timeoutMs),
      Effect.map((entries) => new Map(entries)),
      Effect.mapError(poBoundaryFailure),
    );
  }
}

// Private build input. A plugin bundle and its host may load different copies of this module.
const RegisterRecovery =
  Context.Service<
    <Value, Snapshot, E>(key: symbol, value: Value, recovery: PoRecovery<Value, Snapshot, E>) => Effect.Effect<void, E>
  >('po/internal/layer-recovery');

/** Tap each layer before the next layer or surface can observe it. Leave ordinary layers untouched. */
export function recoverableLayer<Id, Value, E, R, Snapshot, RestoreError>(
  tag: Context.Key<Id, Value>,
  layer: Layer.Layer<Id, E, R>,
  recovery?: PoRecovery<Value, Snapshot, RestoreError> | { readonly backup?: never; readonly restore?: never },
): Layer.Layer<Id, E | RestoreError, R> {
  if (recovery?.backup === undefined && recovery?.restore === undefined) return layer;
  if (typeof recovery.backup !== 'function' || typeof recovery.restore !== 'function')
    throw new Error('backup and restore must be provided together');
  const key = Symbol();
  return Layer.tap(layer, (context) =>
    Effect.gen(function* () {
      const register = yield* Effect.serviceOption(RegisterRecovery);
      if (Option.isSome(register)) yield* register.value(key, Context.get(context, tag), recovery);
    }),
  );
}
