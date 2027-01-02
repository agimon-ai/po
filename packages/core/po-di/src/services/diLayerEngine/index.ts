import { Cause, Deferred, Duration, Effect, Exit, Layer, Option, Scope, TxRef, type Context } from 'effect';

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
  readonly scope: Scope.Closeable;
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
    return runDiPromise(DiLayerEngine.stageEffect(metadata, layer, options, this.timeoutMs, this.report, this), {
      signal: options.signal,
    });
  }

  /** One private generation. The enclosing mount owns publication and all external leases. */
  static stageIsolated<R, E>(
    metadata: DiLayerMetadata & { readonly stopFirst: false },
    layer: Layer.Layer<R, E>,
    options: DiLayerOptions & { readonly timeoutMs: number; readonly report: (issue: DiUnresolvedRetirement) => void },
  ): Promise<DiLayerOwner<R>> {
    const { timeoutMs, report } = options;
    if (!Number.isFinite(timeoutMs) || timeoutMs < 0) throw new Error('Invalid retirement timeout');
    return runDiPromise(DiLayerEngine.stageEffect(metadata, layer, options, timeoutMs, report), {
      signal: options.signal,
    });
  }

  private static stageEffect<R, E>(
    metadata: DiLayerMetadata,
    layer: Layer.Layer<R, E>,
    options: DiLayerOptions,
    timeoutMs: number,
    report: (issue: DiUnresolvedRetirement) => void,
    engine?: DiLayerEngine,
  ): Effect.Effect<DiLayerOwner<R>, DiBoundaryFailure> {
    const pending = engine?.pending;
    return Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        yield* Effect.try({
          try: () => {
            if (engine && metadata.ownerScopeId !== engine.scopeId) throw new Error('Wrong layer scope');
            options.signal?.throwIfAborted();
          },
          catch: diBoundaryFailure,
        });
        const reservation = yield* Effect.try({
          try: () => engine?.pool.reserve(metadata),
          catch: diBoundaryFailure,
        });
        // Each generation builds once. Only its context and lifetime survive staging.
        const scope = Scope.makeUnsafe('sequential');
        const { nodeKey, ownerGenerationId: generationId } = metadata;
        let state: 'provisional' | 'committed' | 'retiring' = 'provisional';
        const closing = yield* TxRef.make<Deferred.Deferred<void, DiBoundaryFailure> | undefined>(undefined);

        const shutdown: Effect.Effect<void, DiBoundaryFailure> = Effect.gen(function* () {
          const errors: unknown[] = [];
          const stages: readonly {
            readonly issue: DiUnresolvedRetirement;
            readonly run: Effect.Effect<void, DiBoundaryFailure>;
          }[] = [
            {
              issue: { nodeKey, generationId, reason: 'runtime disposal' },
              run: Scope.close(scope, Exit.void),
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
                  if (pending && !(yield* TxRef.get(stageDone))) {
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
                            if (pending)
                              yield* TxRef.update(pending, (current) => {
                                if (!current.has(issue)) return current;
                                const next = new Set(current);
                                next.delete(issue);
                                return next;
                              });
                            return yield* TxRef.modify(remaining, (count) => [count === 1, count - 1]);
                          }),
                        );
                        if (isLast) reservation?.finish();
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
              if (engine && state === 'committed' && (yield* TxRef.get(engine.committed)).get(nodeKey) === owner) {
                engine.publication.commit(
                  [],
                  [],
                  TxRef.update(engine.committed, (current) => {
                    const next = new Map(current);
                    next.delete(nodeKey);
                    return next;
                  }),
                );
              }
              state = 'retiring';
              yield* Effect.try({
                try: () => reservation?.retire(),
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
          restore(
            Layer.buildWithMemoMap(layer, Layer.makeMemoMapUnsafe(), scope).pipe(Effect.mapError(diBoundaryFailure)),
          ).pipe(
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
                try: () => reservation?.publish(context),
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
          // Layer rollback can run inside the interrupted build, before the outer scope closes.
          if (Cause.hasInterrupts(buildExit.cause) && Cause.hasDies(buildExit.cause)) {
            report({ nodeKey, generationId, reason: 'runtime disposal' });
          }
          return yield* Effect.failCause(buildExit.cause);
        }

        const owner: DiLayerOwner<R> = {
          ...metadata,
          context: buildExit.value,
          scope,
          retire: () => runDiPromise(retireEffect()),
          commit: () => {
            if (state !== 'provisional') throw new Error('Invalid layer commit');
            reservation?.commit();
            state = 'committed';
            if (!engine) return;
            engine.publication.commit(
              [],
              [],
              TxRef.update(engine.committed, (current) => new Map(current).set(nodeKey, owner)),
            );
          },
        };
        return owner;
      }),
    );
  }
}
