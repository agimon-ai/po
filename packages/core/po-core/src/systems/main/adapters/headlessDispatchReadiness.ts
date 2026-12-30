import type { AsyncContextCarrier, PoAsyncContextService } from '@agimon-ai/po-contract';
import { Effect, TxRef } from 'effect';

import { PoRefusal } from '../../../dataTypes/effectBoundaryErrors';
import { GENERATION_LEASE_DRAIN_TIMEOUT_MS } from '../../../server/generationGate';
import type { HeadlessDispatchReadinessState, HeadlessSelectionStatus } from '../types/headlessHost';
import { toError } from './headlessHostSupport';

interface SelectionCallback {
  readonly host: HeadlessDispatchReadiness;
  settled: boolean;
}
/** Revision tracking, STM readiness publication, and selection status shared by the headless host layers. */
export abstract class HeadlessDispatchReadiness {
  readonly #activeSelectionCallbacks: AsyncContextCarrier<readonly SelectionCallback[] | undefined>;

  constructor(asyncContext: PoAsyncContextService | undefined) {
    if (!asyncContext) throw new Error('This operation requires the host AsyncContext service.');
    this.#activeSelectionCallbacks = asyncContext.create<readonly SelectionCallback[] | undefined>();
  }
  protected requestedRevision = 0;
  protected applyingRevision = 0;
  protected appliedRevision = 0;
  protected committedRevision = 0;
  protected failedRevision = 0;
  protected ready = false;
  protected disposed = false;
  protected failure: unknown;
  readonly dispatchReadinessRef = Effect.runSync(
    TxRef.make<HeadlessDispatchReadinessState>({
      ready: false,
      disposed: false,
      requestedRevision: 0,
      applyingRevision: 0,
      appliedRevision: 0,
      committedRevision: 0,
    }),
  );

  protected syncDispatchReadiness(): void {
    Effect.runSync(
      Effect.tx(
        TxRef.set(this.dispatchReadinessRef, {
          ready: this.ready,
          disposed: this.disposed,
          requestedRevision: this.requestedRevision,
          applyingRevision: this.applyingRevision,
          appliedRevision: this.appliedRevision,
          committedRevision: this.committedRevision,
          failedRevision: this.failedRevision,
          ...(this.failure === undefined ? {} : { failure: this.failure }),
        }),
      ),
    );
  }

  /** STM predicate for external publication owners: retries until coherent dispatch readiness commits or fails. */
  readonly dispatchReadinessEffect: Effect.Effect<void, Error> = Effect.tx(
    Effect.gen({ self: this }, function* () {
      const state = yield* TxRef.get(this.dispatchReadinessRef);
      if (state.disposed) return 'disposed' as const;
      if (
        state.ready &&
        state.committedRevision === state.requestedRevision &&
        state.appliedRevision === state.requestedRevision
      ) {
        return 'ready' as const;
      }
      if (
        state.failure !== undefined &&
        state.applyingRevision === 0 &&
        state.failedRevision === state.requestedRevision
      ) {
        return { _tag: 'failed' as const, error: state.failure };
      }
      return yield* Effect.txRetry;
    }),
  ).pipe(
    Effect.flatMap((outcome) => {
      if (outcome === 'ready') return Effect.void;
      if (outcome === 'disposed') return Effect.fail(new PoRefusal({ message: 'The headless host is disposed' }));
      return Effect.fail(toError(outcome.error));
    }),
  );

  /** Run a selection callback so re-entrant dispatch on this host fails fast instead of deadlocking. */
  protected runInSelectionCallback<T>(fn: () => T): T {
    if (this.inSelectionCallback()) return fn();
    // Work the callback leaves running keeps this context. Once the callback is done, waiting cannot deadlock.
    const callback: SelectionCallback = { host: this, settled: false };
    const settle = (): void => {
      callback.settled = true;
    };
    let result: T;
    try {
      result = this.#activeSelectionCallbacks.run([...(this.#activeSelectionCallbacks.current() ?? []), callback], fn);
    } catch (error) {
      settle();
      throw error;
    }
    if (result instanceof Promise) void result.then(settle, settle);
    else settle();
    return result;
  }

  private inSelectionCallback(): boolean {
    return this.#activeSelectionCallbacks.current()?.some(({ host, settled }) => host === this && !settled) === true;
  }

  /** Wait until selection listeners and onApplied settle for the current revision, or fail on abort/error/disposal. */
  awaitDispatchReady(options?: { signal?: AbortSignal; timeoutMs?: number }): Promise<void> {
    const signal = options?.signal;
    if (signal?.aborted) {
      return Promise.reject(signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'));
    }
    const readiness =
      options?.timeoutMs === undefined
        ? this.dispatchReadinessEffect
        : this.dispatchReadinessEffect.pipe(Effect.timeout(options.timeoutMs));
    return Effect.runPromise(readiness, signal === undefined ? undefined : { signal }).catch((error: unknown) => {
      signal?.throwIfAborted();
      throw toError(error);
    });
  }

  /** Bounded, abortable pre-entry admission for external async dispatch through the current selection revision. */
  async admitDispatch(options?: { signal?: AbortSignal; timeoutMs?: number }): Promise<void> {
    const signal = options?.signal;
    signal?.throwIfAborted();
    if (this.disposed) {
      throw new Error('Headless dispatch is blocked until selection is coherently applied');
    }
    const canWait = !this.inSelectionCallback();
    const timeoutMs = options?.timeoutMs ?? GENERATION_LEASE_DRAIN_TIMEOUT_MS;
    const deadline = performance.now() + timeoutMs;
    while (!this.ready && !this.disposed && canWait) {
      if (this.failure !== undefined && this.applyingRevision === 0 && this.failedRevision === this.requestedRevision) {
        throw toError(this.failure);
      }
      if (this.requestedRevision <= this.committedRevision) break;
      const remaining = deadline - performance.now();
      if (remaining <= 0) {
        throw new Error(`Timed out after ${timeoutMs}ms waiting for headless dispatch readiness`);
      }
      await this.awaitDispatchReady({ signal, timeoutMs: remaining });
      signal?.throwIfAborted();
    }
    if (this.disposed || !this.ready) {
      throw new Error('Headless dispatch is blocked until selection is coherently applied');
    }
  }

  get status(): HeadlessSelectionStatus {
    return {
      requestedRevision: this.requestedRevision,
      appliedRevision: this.appliedRevision,
      applyingRevision: this.applyingRevision,
      committedRevision: this.committedRevision,
      ready: this.ready,
      ...(this.failure === undefined
        ? {}
        : {
            error:
              this.failure instanceof Error
                ? this.failure.message
                : typeof this.failure === 'string'
                  ? this.failure
                  : 'Headless selection failed',
          }),
    };
  }
}
