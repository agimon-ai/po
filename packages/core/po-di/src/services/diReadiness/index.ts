import { Clock, Duration, Effect, Fiber, HashMap, Option, Semaphore, TxHashMap, TxRef } from 'effect';

import { diBoundaryCause, runDiPromise, diBoundaryFailure } from '../../schemas/boundaryFailure';
import type {
  DiClosureReadinessResult,
  DiLifecycleMilestone,
  DiReadinessOutcome,
  DiReadinessPolicy,
  DiReadinessRequirement,
  DiReadinessSnapshot,
  DiReadinessState,
  DiReadinessStatus,
  DiReadyOutcome,
} from '../../schemas/readiness';

export interface DiReadyWait {
  readonly signal?: AbortSignal;
  readonly deadlineAt?: number;
  readonly allowDegraded?: boolean;
  readonly expectedGenerationId?: number;
}

export type DiDiscoveryResult = {
  readonly status: 'ready' | 'failed' | 'degraded';
  readonly reason?: string;
};

export interface DiReadinessCellOptions {
  readonly incarnation?: symbol;
  readonly milestone?: DiLifecycleMilestone;
}

export type DiReadinessEntry<K = string> =
  | {
      readonly kind: 'bound';
      readonly key: K;
      readonly token: symbol;
      readonly cell: DiReadinessCell;
      readonly revision: number;
    }
  | {
      readonly kind: 'withdrawn';
      readonly key: K;
      readonly reason?: string;
      readonly generationId?: number;
      readonly revision: number;
    };

export type DiReadinessEntryView =
  | { readonly kind: 'absent' }
  | {
      readonly kind: 'withdrawn';
      readonly reason?: string;
      readonly generationId?: number;
      readonly revision: number;
    }
  | {
      readonly kind: 'bound';
      readonly state: DiReadinessState;
      readonly cell: DiReadinessCell;
      readonly revision: number;
    };

function safeErrorMessage(error: unknown): string {
  try {
    return String(error);
  } catch {
    return 'Discovery failed';
  }
}

function makeState(
  generationId: number,
  status: DiReadinessStatus,
  milestone: DiLifecycleMilestone,
  revision: number,
  options?: { readonly incarnation?: symbol; readonly reason?: string },
): DiReadinessState {
  return Object.freeze({
    generationId,
    status,
    milestone,
    revision,
    ...(options?.incarnation === undefined ? {} : { incarnation: options.incarnation }),
    ...(options?.reason === undefined ? {} : { reason: options.reason }),
  });
}

function snapshotFromState(state: DiReadinessState): DiReadinessSnapshot | undefined {
  if (state.status === 'disposed') return undefined;
  return Object.freeze({
    generationId: state.generationId,
    status: state.status,
    ...(state.reason === undefined ? {} : { reason: state.reason }),
  });
}

function awaitAbortSignal(signal: AbortSignal): Effect.Effect<void> {
  if (signal.aborted) return Effect.void;
  return Effect.callback<void>((resume) => {
    const onAbort = () => resume(Effect.void);
    signal.addEventListener('abort', onAbort, { once: true });
    return Effect.sync(() => {
      signal.removeEventListener('abort', onAbort);
    });
  });
}

function runWithWaitControls<A>(
  effect: Effect.Effect<A>,
  options: {
    readonly signal?: AbortSignal;
    readonly deadlineAt?: number;
    readonly onAbort: () => A;
    readonly onTimeout: () => A;
  },
): Effect.Effect<A> {
  return Effect.gen(function* () {
    if (options.signal?.aborted) return options.onAbort();
    const now = yield* Clock.currentTimeMillis;
    let timed: Effect.Effect<A>;
    if (options.deadlineAt !== undefined) {
      const remaining = options.deadlineAt - now;
      if (remaining <= 0) return options.onTimeout();
      timed = effect.pipe(
        Effect.timeoutOption(Duration.millis(remaining)),
        Effect.map((result) => (Option.isSome(result) ? result.value : options.onTimeout())),
      );
    } else {
      timed = effect;
    }
    if (options.signal === undefined) return yield* timed;
    return yield* Effect.raceFirst(timed, awaitAbortSignal(options.signal).pipe(Effect.as(options.onAbort())));
  });
}

/** Pure predicate checking whether a readiness state permits execution. */
export function isReadinessSatisfied(
  state: DiReadinessState,
  options?: { readonly allowDegraded?: boolean; readonly expectedGenerationId?: number },
): boolean {
  if (options?.expectedGenerationId !== undefined && state.generationId !== options.expectedGenerationId) {
    return false;
  }
  if (state.status === 'ready') return true;
  if (state.status === 'degraded') return options?.allowDegraded === true;
  return false;
}

/** Pure predicate checking whether a readiness state is terminal (no longer pending). */
export function isReadinessTerminal(state: DiReadinessState): boolean {
  return state.status !== 'pending';
}

/** Convert a settled readiness state to a typed outcome, or undefined if still pending. */
export function readinessOutcomeFromState(
  state: DiReadinessState,
  options?: { readonly allowDegraded?: boolean; readonly key?: string; readonly expectedGenerationId?: number },
): DiReadinessOutcome | undefined {
  const key = options?.key;
  const keyField = key === undefined ? {} : { key };
  const incarnationField = state.incarnation === undefined ? {} : { incarnation: state.incarnation };
  const reasonField = state.reason === undefined ? {} : { reason: state.reason };

  if (options?.expectedGenerationId !== undefined && state.generationId !== options.expectedGenerationId) {
    return {
      status: 'superseded',
      generationId: options.expectedGenerationId,
      currentGenerationId: state.generationId,
      ...keyField,
    };
  }

  switch (state.status) {
    case 'pending':
      return undefined;
    case 'ready':
      return {
        status: 'ready',
        generationId: state.generationId,
        ...keyField,
        ...incarnationField,
      };
    case 'degraded':
      if (options?.allowDegraded === false) {
        return {
          status: 'failed',
          generationId: state.generationId,
          reason: state.reason ?? 'Provider is degraded and degraded mode is disallowed',
          ...keyField,
        };
      }
      return {
        status: 'degraded',
        generationId: state.generationId,
        ...reasonField,
        ...keyField,
        ...incarnationField,
      };
    case 'withdrawn':
      return {
        status: 'withdrawn',
        generationId: state.generationId,
        ...reasonField,
        ...keyField,
      };
    case 'disposed':
      return {
        status: 'disposed',
        generationId: state.generationId,
        ...reasonField,
        ...keyField,
      };
    case 'failed':
      return {
        status: 'failed',
        generationId: state.generationId,
        ...reasonField,
        ...keyField,
      };
  }
}

/** STM wait for a single cell until it leaves pending or mismatches expected generation. */
export function awaitCellReadyTx(
  cell: DiReadinessCell,
  options?: { readonly allowDegraded?: boolean; readonly expectedGenerationId?: number; readonly key?: string },
): Effect.Effect<DiReadinessOutcome, never, Effect.Transaction> {
  return Effect.gen(function* () {
    const state = yield* cell.readStateTx();
    const outcome = readinessOutcomeFromState(state, options);
    if (outcome !== undefined) return outcome;
    return yield* Effect.txRetry;
  });
}

/** One operation per generation. The caller owns disposal, not individual waiters. */
export class DiReadinessCell {
  readonly stateRef: TxRef.TxRef<DiReadinessState>;
  readonly generationId: number;
  readonly incarnation: symbol | undefined;
  #fiber?: Fiber.Fiber<void>;
  readonly #lifecycle = Semaphore.makeUnsafe(1);

  constructor(generationId: number, options?: DiReadinessCellOptions) {
    this.generationId = generationId;
    this.incarnation = options?.incarnation;
    this.stateRef = TxRef.makeUnsafe(
      makeState(
        generationId,
        'pending',
        options?.milestone ?? 'published',
        0,
        options?.incarnation === undefined ? {} : { incarnation: options.incarnation },
      ),
    );
  }

  readStateTx(): Effect.Effect<DiReadinessState> {
    return TxRef.get(this.stateRef);
  }

  readState(): DiReadinessState {
    return Effect.runSync(Effect.tx(TxRef.get(this.stateRef)));
  }

  read(): DiReadinessSnapshot | undefined {
    return snapshotFromState(this.readState());
  }

  markReadyTx(reason?: string): Effect.Effect<void> {
    return this.#transitionTx('ready', 'callable', reason);
  }

  markDegradedTx(reason?: string): Effect.Effect<void> {
    return this.#transitionTx('degraded', 'callable', reason);
  }

  markFailedTx(reason?: string): Effect.Effect<void> {
    return this.#transitionTx('failed', 'published', reason);
  }

  markWithdrawnTx(reason?: string): Effect.Effect<void> {
    return this.#transitionTx('withdrawn', 'withdrawn', reason);
  }

  markDisposedTx(reason?: string): Effect.Effect<void> {
    return TxRef.update(this.stateRef, (current) => {
      if (current.status === 'disposed') return current;
      return makeState(current.generationId, 'disposed', 'withdrawn', current.revision + 1, {
        ...(current.incarnation === undefined ? {} : { incarnation: current.incarnation }),
        ...(reason === undefined ? {} : { reason }),
      });
    });
  }

  #transitionTx(status: DiReadinessStatus, milestone: DiLifecycleMilestone, reason?: string): Effect.Effect<void> {
    return TxRef.update(this.stateRef, (current) => {
      if (current.status === 'disposed') return current;
      return makeState(current.generationId, status, milestone, current.revision + 1, {
        ...(current.incarnation === undefined ? {} : { incarnation: current.incarnation }),
        ...(reason === undefined ? {} : { reason }),
      });
    });
  }

  /** The cell owns discovery. Interrupting one caller only stops its wait. */
  mountEffect<E>(
    discover: Effect.Effect<DiDiscoveryResult, E>,
    policy: DiReadinessPolicy = 'publish-immediately',
  ): Effect.Effect<boolean> {
    const start = this.#lifecycle.withPermits(1)(
      Effect.uninterruptible(
        Effect.flatMap(Effect.tx(this.readStateTx()), (state) => {
          if (state.status === 'disposed' || this.#fiber) return Effect.succeed(undefined);
          const publish = Effect.flatMap(
            Effect.match(Effect.mapError(discover, diBoundaryFailure), {
              onSuccess: (result) => result,
              onFailure: (error): DiDiscoveryResult => ({
                status: 'failed',
                reason: safeErrorMessage(diBoundaryCause(error)),
              }),
            }),
            ({ status, reason }) =>
              Effect.tx(this.#transitionTx(status, status === 'failed' ? 'published' : 'callable', reason)),
          );
          return Effect.tap(Effect.forkDetach(publish, { uninterruptible: false }), (fiber) =>
            Effect.sync(() => {
              this.#fiber = fiber;
            }),
          );
        }),
      ),
    );
    return Effect.flatMap(start, (fiber) => {
      if (!fiber) return Effect.succeed(false);
      if (policy === 'publish-immediately') return Effect.succeed(true);
      return Effect.andThen(
        Fiber.await(fiber),
        Effect.map(Effect.tx(this.readStateTx()), (state) => state.status === 'ready'),
      );
    });
  }

  mount(discover: (signal: AbortSignal) => Promise<DiDiscoveryResult>, policy?: DiReadinessPolicy): Promise<boolean> {
    return runDiPromise(this.mountEffect(Effect.tryPromise({ try: discover, catch: diBoundaryFailure }), policy));
  }

  disposeEffect(): Effect.Effect<void> {
    const retiring = this.#lifecycle.withPermits(1)(Effect.map(Effect.tx(this.markDisposedTx()), () => this.#fiber));
    return Effect.uninterruptible(Effect.flatMap(retiring, (fiber) => (fiber ? Fiber.interrupt(fiber) : Effect.void)));
  }

  dispose(): Promise<void> {
    return runDiPromise(this.disposeEffect());
  }
}

/** STM-backed readiness registry. Keep above replaceable registries; bind only the visible owner. */
export class DiReadiness<K = string> {
  readonly #entries: TxHashMap.TxHashMap<K, DiReadinessEntry<K>>;
  readonly #revision = TxRef.makeUnsafe(0);

  constructor() {
    this.#entries = Effect.runSync(TxHashMap.empty<K, DiReadinessEntry<K>>());
  }

  readRevisionTx(): Effect.Effect<number> {
    return TxRef.get(this.#revision);
  }

  readEntryTx(key: K): Effect.Effect<DiReadinessEntryView> {
    return Effect.gen({ self: this }, function* () {
      const entry = yield* TxHashMap.get(this.#entries, key);
      if (Option.isNone(entry)) return { kind: 'absent' } as const;
      const value = entry.value;
      if (value.kind === 'withdrawn') {
        return {
          kind: 'withdrawn',
          revision: value.revision,
          ...(value.reason === undefined ? {} : { reason: value.reason }),
          ...(value.generationId === undefined ? {} : { generationId: value.generationId }),
        } as const;
      }
      const state = yield* TxRef.get(value.cell.stateRef);
      return {
        kind: 'bound',
        state,
        cell: value.cell,
        revision: value.revision,
      } as const;
    });
  }

  /** Single committed pointer for synchronous metadata reads. Never use to validate an STM publication. */
  committedCell(key: K): DiReadinessCell | undefined {
    const entry = HashMap.get(this.#entries.ref.value, key);
    return Option.isSome(entry) && entry.value.kind === 'bound' ? entry.value.cell : undefined;
  }

  readEntry(key: K): DiReadinessEntryView {
    return Effect.runSync(Effect.tx(this.readEntryTx(key)));
  }

  bindTx(key: K, cell: DiReadinessCell): Effect.Effect<() => void> {
    return Effect.gen({ self: this }, function* () {
      const token = Symbol();
      const revision = yield* TxRef.modify(this.#revision, (current) => [current + 1, current + 1] as const);
      yield* TxHashMap.set(this.#entries, key, {
        kind: 'bound',
        key,
        token,
        cell,
        revision,
      });
      return () => {
        Effect.runSync(Effect.tx(this.unbindTokenTx(key, token)));
      };
    });
  }

  unbindTokenTx(key: K, token: symbol): Effect.Effect<boolean> {
    return Effect.gen({ self: this }, function* () {
      const existing = yield* TxHashMap.get(this.#entries, key);
      if (Option.isNone(existing)) return false;
      const value = existing.value;
      if (value.kind !== 'bound' || value.token !== token) return false;
      yield* TxRef.update(this.#revision, (current) => current + 1);
      return yield* TxHashMap.remove(this.#entries, key);
    });
  }

  /** Mark a provider as explicitly withdrawn (distinct from absent/not-yet-published). */
  withdrawTx(key: K, reason?: string, generationId?: number): Effect.Effect<void> {
    return Effect.gen({ self: this }, function* () {
      const revision = yield* TxRef.modify(this.#revision, (current) => [current + 1, current + 1] as const);
      yield* TxHashMap.set(this.#entries, key, {
        kind: 'withdrawn',
        key,
        revision,
        ...(reason === undefined ? {} : { reason }),
        ...(generationId === undefined ? {} : { generationId }),
      });
    });
  }

  clearKeyTx(key: K): Effect.Effect<boolean> {
    return Effect.gen({ self: this }, function* () {
      const removed = yield* TxHashMap.remove(this.#entries, key);
      if (removed) {
        yield* TxRef.update(this.#revision, (current) => current + 1);
      }
      return removed;
    });
  }

  bind(key: K, cell: DiReadinessCell): () => void {
    return Effect.runSync(Effect.tx(this.bindTx(key, cell)));
  }

  withdraw(key: K, reason?: string, generationId?: number): void {
    Effect.runSync(Effect.tx(this.withdrawTx(key, reason, generationId)));
  }

  clearKey(key: K): boolean {
    return Effect.runSync(Effect.tx(this.clearKeyTx(key)));
  }

  /** STM predicate checking whether a single key currently permits execution. */
  isKeySatisfiedTx(
    key: K,
    options?: { readonly allowDegraded?: boolean; readonly expectedGenerationId?: number },
  ): Effect.Effect<boolean> {
    return Effect.gen({ self: this }, function* () {
      const view = yield* this.readEntryTx(key);
      if (view.kind !== 'bound') return false;
      return isReadinessSatisfied(view.state, options);
    });
  }

  /** STM predicate checking whether every mandatory requirement in a closure is currently satisfied. */
  isClosureSatisfiedTx(requirements: readonly DiReadinessRequirement<K>[]): Effect.Effect<boolean> {
    return Effect.gen({ self: this }, function* () {
      for (const req of requirements) {
        if (req.optional) continue;
        const ok = yield* this.isKeySatisfiedTx(req.key, {
          ...(req.allowDegraded === undefined ? {} : { allowDegraded: req.allowDegraded }),
          ...(req.expectedGenerationId === undefined ? {} : { expectedGenerationId: req.expectedGenerationId }),
        });
        if (!ok) return false;
      }
      return true;
    });
  }

  /**
   * STM wait for a single provider key.
   * - Absent (not yet published) suspends via Effect.txRetry.
   * - Withdrawn returns immediately with status 'withdrawn'.
   * - Pending suspends via Effect.txRetry.
   * - Replacement updates TxHashMap, waking and re-evaluating automatically.
   */
  awaitKeyReadyTx(
    key: K,
    options?: { readonly allowDegraded?: boolean; readonly expectedGenerationId?: number },
  ): Effect.Effect<DiReadinessOutcome, never, Effect.Transaction> {
    return Effect.gen({ self: this }, function* () {
      const view = yield* this.readEntryTx(key);
      const keyName = String(key);
      if (view.kind === 'absent') return yield* Effect.txRetry;
      if (view.kind === 'withdrawn') {
        return {
          status: 'withdrawn',
          key: keyName,
          ...(view.reason === undefined ? {} : { reason: view.reason }),
          ...(view.generationId === undefined ? {} : { generationId: view.generationId }),
        } as const;
      }
      const outcome = readinessOutcomeFromState(view.state, {
        key: keyName,
        ...(options?.allowDegraded === undefined ? {} : { allowDegraded: options.allowDegraded }),
        ...(options?.expectedGenerationId === undefined ? {} : { expectedGenerationId: options.expectedGenerationId }),
      });
      if (outcome !== undefined) return outcome;
      return yield* Effect.txRetry;
    });
  }

  /**
   * STM wait for an entire readiness closure atomically.
   * Mandatory withdrawn/failed/disposed/superseded/disallowed-degraded outcomes fail fast immediately
   * without waiting for pending siblings.
   */
  awaitClosureReadyTx(
    requirements: readonly DiReadinessRequirement<K>[],
  ): Effect.Effect<DiClosureReadinessResult<K>, never, Effect.Transaction> {
    return Effect.gen({ self: this }, function* () {
      const outcomes = new Map<K, DiReadinessOutcome>();
      const degradedKeys: K[] = [];
      const unavailableOptionalKeys: K[] = [];
      const missingKeys: K[] = [];
      let hasPendingMandatory = false;

      for (const req of requirements) {
        const keyName = String(req.key);
        const view = yield* this.readEntryTx(req.key);
        if (view.kind === 'absent') {
          if (req.optional) {
            unavailableOptionalKeys.push(req.key);
          } else {
            missingKeys.push(req.key);
            hasPendingMandatory = true;
          }
          continue;
        }
        if (view.kind === 'withdrawn') {
          const outcome: DiReadinessOutcome = {
            status: 'withdrawn',
            key: keyName,
            ...(view.reason === undefined ? {} : { reason: view.reason }),
            ...(view.generationId === undefined ? {} : { generationId: view.generationId }),
          };
          outcomes.set(req.key, outcome);
          if (req.optional) {
            unavailableOptionalKeys.push(req.key);
            continue;
          }
          return {
            status: 'withdrawn',
            blockingKey: req.key,
            outcome,
            outcomes,
            missingKeys: [req.key],
          } as const;
        }

        const outcome = readinessOutcomeFromState(view.state, {
          key: keyName,
          allowDegraded: req.allowDegraded ?? false,
          ...(req.expectedGenerationId === undefined ? {} : { expectedGenerationId: req.expectedGenerationId }),
        });

        if (outcome === undefined) {
          if (req.optional) {
            unavailableOptionalKeys.push(req.key);
          } else {
            missingKeys.push(req.key);
            hasPendingMandatory = true;
          }
          continue;
        }

        outcomes.set(req.key, outcome);

        if (outcome.status === 'ready') continue;
        if (outcome.status === 'degraded') {
          degradedKeys.push(req.key);
          continue;
        }

        if (req.optional) {
          unavailableOptionalKeys.push(req.key);
          continue;
        }

        return {
          status: outcome.status,
          blockingKey: req.key,
          outcome,
          outcomes,
          missingKeys: [req.key],
        } as const;
      }

      if (hasPendingMandatory) {
        return yield* Effect.txRetry;
      }

      return {
        status: degradedKeys.length > 0 ? 'degraded' : 'ready',
        outcomes,
        degradedKeys,
        unavailableOptionalKeys,
      } as const;
    });
  }

  /** Effect-native typed readiness wait using STM + Effect clock (TestClock compatible). */
  awaitOutcomeEffect(key: K, options: DiReadyWait = {}): Effect.Effect<DiReadinessOutcome> {
    const keyName = String(key);
    const waitTx = Effect.tx(
      this.awaitKeyReadyTx(key, {
        ...(options.allowDegraded === undefined ? {} : { allowDegraded: options.allowDegraded }),
        ...(options.expectedGenerationId === undefined ? {} : { expectedGenerationId: options.expectedGenerationId }),
      }),
    );
    return runWithWaitControls(waitTx, {
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      ...(options.deadlineAt === undefined ? {} : { deadlineAt: options.deadlineAt }),
      onAbort: () => ({ status: 'cancelled', key: keyName }),
      onTimeout: () => ({
        status: 'timedOut',
        key: keyName,
        ...(options.deadlineAt === undefined ? {} : { deadlineAt: options.deadlineAt }),
      }),
    });
  }

  /** Effect-native closure wait using STM + Effect clock (TestClock compatible). */
  awaitClosureEffect(
    requirements: readonly DiReadinessRequirement<K>[],
    options: Omit<DiReadyWait, 'allowDegraded' | 'expectedGenerationId'> = {},
  ): Effect.Effect<DiClosureReadinessResult<K>> {
    const waitTx = Effect.tx(this.awaitClosureReadyTx(requirements));
    return runWithWaitControls(waitTx, {
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      ...(options.deadlineAt === undefined ? {} : { deadlineAt: options.deadlineAt }),
      onAbort: () => ({
        status: 'cancelled',
        outcome: { status: 'cancelled' },
        outcomes: new Map(),
        missingKeys: [],
      }),
      onTimeout: () => ({
        status: 'timedOut',
        outcome: {
          status: 'timedOut',
          ...(options.deadlineAt === undefined ? {} : { deadlineAt: options.deadlineAt }),
        },
        outcomes: new Map(),
        missingKeys: [],
      }),
    });
  }

  /** Effect-native legacy-shape wait preserving existing DiReadyOutcome semantics. */
  watchReadyEffect(key: K, options: DiReadyWait = {}): Effect.Effect<DiReadyOutcome> {
    const waitTx = Effect.tx(
      Effect.gen({ self: this }, function* () {
        const view = yield* this.readEntryTx(key);
        if (view.kind === 'absent') return yield* Effect.txRetry;
        if (view.kind === 'withdrawn') {
          return {
            generationId: view.generationId ?? 0,
            status: 'withdrawn',
            ...(view.reason === undefined ? {} : { reason: view.reason }),
          } satisfies DiReadinessSnapshot;
        }
        const snapshot = snapshotFromState(view.state);
        if (snapshot && snapshot.status !== 'pending') return snapshot;
        return yield* Effect.txRetry;
      }),
    );

    return runWithWaitControls<DiReadyOutcome>(waitTx, {
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      ...(options.deadlineAt === undefined ? {} : { deadlineAt: options.deadlineAt }),
      onAbort: () => ({ status: 'aborted' }),
      onTimeout: () => ({ status: 'timeout' }),
    });
  }

  awaitProviderReady(key: K, options?: DiReadyWait): Promise<DiReadyOutcome> {
    return this.watchReady(key, options);
  }

  watchReady(key: K, options: DiReadyWait = {}): Promise<DiReadyOutcome> {
    return runDiPromise(this.watchReadyEffect(key, options));
  }
}
