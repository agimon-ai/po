import {
  Cause,
  Deferred,
  Duration,
  Effect,
  Exit,
  ManagedRuntime,
  Option,
  TxRef,
  type Context,
  type Layer,
} from 'effect';

import type { DiBoundaryFailure } from '../../dataTypes/boundaryFailureErrors';
import { diBoundaryCause, diBoundaryFailure, runDiPromise } from '../../schemas/boundaryFailure';
import type { DiUnresolvedRetirement } from '../../schemas/lifecycle';
import { DiPublicationOwner } from '../diPublicationOwner';
import type { DiLayerMetadata, DiSharedPool } from '../diSharedPool';

/** Restore interruption only for acquisition, never between success and registration. */
export function diAcquireRelease<A, E, R>(
  acquire: Effect.Effect<A, E, R>,
  release: (value: A, exit: Exit.Exit<unknown, unknown>) => Effect.Effect<void>,
) {
  return Effect.uninterruptibleMask((restore) =>
    Effect.tap(restore(acquire), (value) => Effect.addFinalizer((exit) => release(value, exit))),
  );
}

function runCleanup(cleanup: () => void | Promise<void>): Effect.Effect<void, DiBoundaryFailure> {
  return Effect.suspend(() => {
    try {
      const result = cleanup();
      if (result !== null && typeof result === 'object' && 'then' in result && typeof result.then === 'function') {
        return Effect.tryPromise({ try: () => result as Promise<void>, catch: diBoundaryFailure });
      }
      return Effect.void;
    } catch (error) {
      return Effect.fail(diBoundaryFailure(error));
    }
  });
}

export interface DiLayerOwner<R = never> extends DiLayerMetadata {
  readonly context: Context.Context<R>;
  readonly scope: ManagedRuntime.ManagedRuntime<R, unknown>['scope'];
  commit(): void;
  retire(): Promise<void>;
}
export interface DiLayerOptions {
  readonly signal?: AbortSignal;
  readonly cleanups?: readonly (() => void | Promise<void>)[];
}

/** One flat committed index per scope. The caller owns displaced generations until retirement. */
export class DiLayerEngine {
  private readonly committed = Effect.runSync(TxRef.make(new Map<string, DiLayerOwner>()));
  private readonly pending = Effect.runSync(TxRef.make<ReadonlySet<DiUnresolvedRetirement>>(new Set()));
  constructor(
    readonly pool: DiSharedPool,
    readonly scopeId: string,
    readonly timeoutMs: number,
    private readonly report: (issue: DiUnresolvedRetirement) => void,
    readonly publication = new DiPublicationOwner(),
  ) {
    if (!Number.isFinite(timeoutMs) || timeoutMs < 0) throw new Error('Invalid retirement timeout');
  }
  get unresolved() {
    return [...Effect.runSync(Effect.tx(TxRef.get(this.pending)))];
  }
  current(nodeKey: string) {
    return Effect.runSync(Effect.tx(TxRef.get(this.committed))).get(nodeKey);
  }

  stage<R, E>(
    metadata: DiLayerMetadata,
    layer: Layer.Layer<R, E>,
    options: DiLayerOptions = {},
  ): Promise<DiLayerOwner<R>> {
    return runDiPromise(this.stageEffect(metadata, layer, options), { signal: options.signal });
  }

  private stageEffect<R, E>(
    metadata: DiLayerMetadata,
    layer: Layer.Layer<R, E>,
    options: DiLayerOptions,
  ): Effect.Effect<DiLayerOwner<R>, DiBoundaryFailure> {
    const { pool, scopeId, timeoutMs, report, publication, committed, pending } = this;
    return Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        yield* Effect.try({
          try: () => {
            if (metadata.ownerScopeId !== scopeId) throw new Error('Wrong layer scope');
            options.signal?.throwIfAborted();
          },
          catch: diBoundaryFailure,
        });
        const reservation = yield* Effect.try({
          try: () => pool.reserve(metadata),
          catch: diBoundaryFailure,
        });
        const runtime = ManagedRuntime.make(layer);
        const { nodeKey, ownerGenerationId: generationId } = metadata;
        const published = yield* TxRef.make<DiLayerOwner | undefined>(undefined);
        const closing = yield* TxRef.make<Deferred.Deferred<void, DiBoundaryFailure> | undefined>(undefined);

        const shutdown: Effect.Effect<void, DiBoundaryFailure> = Effect.gen(function* () {
          const errors: unknown[] = [];
          const stages: readonly {
            readonly issue: DiUnresolvedRetirement;
            readonly run: Effect.Effect<void, DiBoundaryFailure>;
          }[] = [
            {
              issue: { nodeKey, generationId, reason: 'runtime disposal' },
              run: runtime.disposeEffect.pipe(Effect.mapError(diBoundaryFailure)),
            },
            ...[...(options.cleanups ?? [])].reverse().map((cleanup, index) => ({
              issue: { nodeKey, generationId, reason: 'outer cleanup ' + (index + 1) },
              run: runCleanup(cleanup),
            })),
          ];
          const remaining = yield* TxRef.make(stages.length);
          const recordUnresolved = (issue: DiUnresolvedRetirement, stageDone: TxRef.TxRef<boolean>) =>
            Effect.gen(function* () {
              yield* Effect.tx(
                Effect.gen(function* () {
                  if (!(yield* TxRef.get(stageDone))) {
                    yield* TxRef.update(pending, (current) => new Set(current).add(issue));
                  }
                }),
              );
              try {
                report(issue);
              } catch (diagnosticError) {
                errors.push(diagnosticError);
              }
            });

          yield* Effect.forEach(stages, ({ issue, run }) =>
            Effect.gen(function* () {
              const stageDone = yield* TxRef.make(false);
              const settled = yield* Deferred.make<void, DiBoundaryFailure>();
              yield* Effect.forkDetach(
                run.pipe(
                  Effect.tap(() =>
                    Effect.uninterruptible(
                      Effect.gen(function* () {
                        const isLast = yield* Effect.tx(
                          Effect.gen(function* () {
                            yield* TxRef.set(stageDone, true);
                            yield* TxRef.update(pending, (current) => {
                              if (!current.has(issue)) return current;
                              const next = new Set(current);
                              next.delete(issue);
                              return next;
                            });
                            return yield* TxRef.modify(remaining, (count) => [count === 1, count - 1]);
                          }),
                        );
                        if (isLast) reservation.finish();
                      }),
                    ),
                  ),
                  Deferred.into(settled),
                ),
              );
              const outcome = yield* Deferred.await(settled).pipe(
                Effect.timeoutOption(Duration.millis(timeoutMs)),
                Effect.exit,
              );
              if (Exit.isFailure(outcome)) {
                errors.push(diBoundaryCause(Cause.squash(outcome.cause)));
                yield* recordUnresolved(issue, stageDone);
              } else if (Option.isNone(outcome.value)) {
                errors.push(new Error(issue.reason + ' timed out'));
                yield* recordUnresolved(issue, stageDone);
              }
            }),
          );
          if (errors.length)
            return yield* Effect.fail(diBoundaryFailure(new AggregateError(errors, 'Unresolved layer retirement')));
        });

        const retireEffect = (): Effect.Effect<void, DiBoundaryFailure> =>
          Effect.uninterruptible(
            Effect.gen(function* () {
              const existing = yield* TxRef.get(closing);
              if (existing) return yield* Deferred.await(existing);
              const currentPublished = yield* TxRef.get(published);
              if (currentPublished && (yield* TxRef.get(committed)).get(nodeKey) === currentPublished) {
                publication.commit(
                  [],
                  [],
                  TxRef.update(committed, (current) => {
                    const next = new Map(current);
                    next.delete(nodeKey);
                    return next;
                  }),
                );
              }
              yield* Effect.try({
                try: () => reservation.retire(),
                catch: diBoundaryFailure,
              });
              const done = yield* Deferred.make<void, DiBoundaryFailure>();
              const winner = yield* Effect.tx(
                Effect.gen(function* () {
                  const raced = yield* TxRef.get(closing);
                  if (raced) return raced;
                  yield* TxRef.set(closing, done);
                  return undefined;
                }),
              );
              if (winner) return yield* Deferred.await(winner);
              yield* shutdown.pipe(Deferred.into(done));
              return yield* Deferred.await(done);
            }),
          );

        const buildExit = yield* Effect.exit(
          restore(runtime.contextEffect.pipe(Effect.mapError(diBoundaryFailure))).pipe(
            Effect.tap(() =>
              Effect.try({
                try: () => {
                  options.signal?.throwIfAborted();
                },
                catch: diBoundaryFailure,
              }),
            ),
            Effect.tap((context) =>
              Effect.try({
                try: () => reservation.publish(context),
                catch: diBoundaryFailure,
              }),
            ),
          ),
        );
        if (Exit.isFailure(buildExit)) {
          const retireExit = yield* Effect.exit(retireEffect());
          if (Exit.isFailure(retireExit)) {
            return yield* Effect.fail(
              diBoundaryFailure(
                new AggregateError(
                  [diBoundaryCause(Cause.squash(buildExit.cause)), diBoundaryCause(Cause.squash(retireExit.cause))],
                  'Layer build and retirement failed',
                ),
              ),
            );
          }
          return yield* Effect.failCause(buildExit.cause);
        }

        const owner: DiLayerOwner<R> = {
          ...metadata,
          context: buildExit.value,
          scope: runtime.scope,
          retire: () => runDiPromise(retireEffect()),
          commit: () => {
            reservation.commit();
            Effect.runSync(TxRef.set(published, owner));
            publication.commit(
              [],
              [],
              TxRef.update(committed, (current) => new Map(current).set(nodeKey, owner)),
            );
          },
        };
        return owner;
      }),
    );
  }
}
