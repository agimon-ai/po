/**
 * Standalone Effect 4.2.1 browser generation lifecycle state machine.
 *
 * Manages explicit browser generation states:
 *   Reserved -> Launching -> Ready -> Closing -> Closed
 * with terminal/recovery paths:
 *   Reserved/Launching -> Failed
 *   Reserved/Launching/Ready/Closing -> Quarantined -> Closed (via confirmTerminated)
 *
 * Invariants:
 * - Zero locks or semaphores are held across external awaits or capacity waits.
 * - Equivalent concurrent launches coalesce onto a single generation and Deferred.
 * - Failed launches release their key slot immediately so subsequent launches retry.
 * - Every mutation and callback is fenced by generation identity so stale or late
 *   settlements never mutate or remove a replacement generation.
 * - Non-interruptible external Promises remain pinned until settlement or confirmed
 *   termination; late results after cancellation/shutdown invoke onLateResult cleanup.
 * - Pure Effect module: no Node built-ins, no ambient env reads, no host coupling.
 */

import { Context, Deferred, Effect, Exit, Layer } from 'effect';

import { BrowserLifecycleError } from '../dataTypes/BrowserLifecycleError.js';

export type BrowserLifecycleState =
  | 'Reserved'
  | 'Launching'
  | 'Ready'
  | 'Closing'
  | 'Closed'
  | 'Failed'
  | 'Quarantined';

export type BrowserLifecycleErrorReason =
  | 'invalid-key'
  | 'invalid-transition'
  | 'shutting-down'
  | 'disposed'
  | 'already-reserved'
  | 'quarantined'
  | 'cancelled'
  | 'aborted'
  | 'stale-generation'
  | 'not-found';

const ALLOWED_TRANSITIONS: Readonly<Record<BrowserLifecycleState, ReadonlySet<BrowserLifecycleState>>> = {
  Reserved: new Set(['Launching', 'Closing', 'Closed', 'Failed', 'Quarantined']),
  Launching: new Set(['Ready', 'Closing', 'Failed', 'Quarantined']),
  Ready: new Set(['Closing', 'Closed', 'Quarantined']),
  Closing: new Set(['Closed', 'Failed', 'Quarantined']),
  Quarantined: new Set(['Closed']),
  Closed: new Set(),
  Failed: new Set(),
};

function isTerminalState(state: BrowserLifecycleState): boolean {
  return state === 'Closed' || state === 'Failed';
}

export interface ReserveGenerationOptions {
  /** Opaque canonical isolation key (e.g. environment + profile/shared key + launch policy). */
  readonly key: string;
  /** Optional browser identifier bound to this generation. */
  readonly browserId?: string;
  /** Allow reserving even while an earlier generation with the same key is still closing? Defaults to false. */
  readonly allowDuplicateKey?: boolean;
}

export interface GenerationHandle<T = unknown> {
  readonly generation: number;
  readonly key: string;
  readonly browserId?: string;
  /** Current state of this generation. */
  readonly state: () => BrowserLifecycleState;
  /** True iff this generation is still the active entry for its key (and browserId if bound). */
  readonly isCurrent: () => boolean;
  /** True iff cancellation or shutdown has fenced this generation. */
  readonly isCancelled: () => boolean;
  /** True iff a non-interruptible external Promise is still pinned to this generation. */
  readonly isPinned: () => boolean;
  /** Transition Reserved -> Launching. */
  readonly beginLaunch: () => void;
  /** Transition Launching -> Ready iff still current and not cancelled. Returns true if published. */
  readonly markReady: (value?: T) => boolean;
  /** Transition to Failed (terminal) and release key/browserId iff still current. */
  readonly markFailed: (error?: unknown) => void;
  /** Transition to Closing. Returns false if already Closed/Failed. */
  readonly beginClose: () => boolean;
  /** Transition to Closed (terminal) and release key/browserId iff still current. */
  readonly markClosed: () => void;
  /** Transition to Quarantined (retains slot until confirmTerminated). */
  readonly markQuarantined: (error?: unknown) => void;
  /** Confirm termination of a Quarantined (or live) generation and release its slot iff still current. */
  readonly confirmTerminated: () => boolean;
  /** Mark this generation cancelled so any late launch result is cleaned up instead of published. */
  readonly cancel: (reason?: unknown) => void;
  /** Pin an external non-interruptible Promise until it settles. */
  readonly pin: (promise: Promise<unknown>) => void;
}

export interface CoalesceLaunchOptions<T> {
  /** Opaque canonical isolation key (must include environment, profile/shared scope, and launch policy). */
  readonly key: string;
  /** Optional browser identifier to bind to the new generation. */
  readonly browserId?: string;
  /** Optional AbortSignal for this caller only (aborting one waiter never cancels the shared launch). */
  readonly signal?: AbortSignal;
  /** Optional handler invoked when a cancelled or superseded launch resolves late. Must clean up the resource. */
  readonly onLateResult?: (value: T, handle: GenerationHandle<T>) => Promise<void> | void;
  /** Optional error callback when late cleanup fails. */
  readonly onLateCleanupError?: (error: unknown, handle: GenerationHandle<T>) => void;
  /** Optional handler when joining an already-Ready generation. If omitted, returns the Ready value. */
  readonly onReuse?: (value: T, handle: GenerationHandle<T>) => Promise<T>;
  /** Optional predicate to verify an already-Ready generation is still usable before reusing it. */
  readonly isReusable?: (value: T, handle: GenerationHandle<T>) => boolean;
}

export interface BrowserLifecycleSnapshot {
  readonly activeKeys: number;
  readonly activeBrowserIds: number;
  readonly reserved: number;
  readonly launching: number;
  readonly ready: number;
  readonly closing: number;
  readonly quarantined: number;
  readonly closed: number;
  readonly failed: number;
  readonly pinned: number;
  readonly shuttingDown: boolean;
  readonly disposed: boolean;
}

export interface BrowserLifecycleService {
  /** Reserve a new generation synchronously without holding any lock over external awaits. */
  readonly reserveSync: <T = unknown>(options: ReserveGenerationOptions) => GenerationHandle<T>;
  /** Reserve a new generation as an Effect. */
  readonly reserve: <T = unknown>(
    options: ReserveGenerationOptions,
  ) => Effect.Effect<GenerationHandle<T>, BrowserLifecycleError>;
  /**
   * Coalesce concurrent equivalent launches for `key` onto a single generation and Deferred.
   * No lock is held across `runLaunch`, `onReuse`, or `onLateResult`.
   */
  readonly coalesceLaunchPromise: <T>(
    options: CoalesceLaunchOptions<T>,
    runLaunch: (handle: GenerationHandle<T>) => Promise<T>,
  ) => Promise<T>;
  /** Effect wrapper around `coalesceLaunchPromise`. */
  readonly coalesceLaunch: <T, E = never>(
    options: CoalesceLaunchOptions<T>,
    runLaunch: (handle: GenerationHandle<T>) => Effect.Effect<T, E>,
  ) => Effect.Effect<T, E>;
  /** Close a specific generation (joining any in-flight close Deferred for that generation). */
  readonly closeGenerationPromise: (
    generation: number,
    closeFn: (handle: GenerationHandle) => Promise<void>,
  ) => Promise<void>;
  /** Close the currently active generation for `key`, if any. */
  readonly closeKeyPromise: (key: string, closeFn: (handle: GenerationHandle) => Promise<void>) => Promise<void>;
  /** Confirm termination of a quarantined generation by generation ID. */
  readonly confirmTerminatedSync: (generation: number) => boolean;
  /** Retrieve the currently active generation handle for `key`. */
  readonly getByKeySync: <T = unknown>(key: string) => GenerationHandle<T> | undefined;
  /** Retrieve the currently active generation handle for `browserId`. */
  readonly getByBrowserIdSync: <T = unknown>(browserId: string) => GenerationHandle<T> | undefined;
  /** Retrieve a generation handle by its monotonic generation ID. */
  readonly getByGenerationSync: <T = unknown>(generation: number) => GenerationHandle<T> | undefined;
  /** Cancel the active generation for `key`, if any. */
  readonly cancelKeySync: (key: string, reason?: unknown) => boolean;
  /** Atomically fence new admissions during shutdown. */
  readonly beginShutdownSync: () => void;
  /** Reopen admissions after a non-disposed shutdown finishes. */
  readonly endShutdownSync: () => void;
  /** Permanently seal admissions on runtime disposal. */
  readonly markDisposedSync: () => void;
  /** True iff currently shutting down or permanently disposed. */
  readonly isShuttingDownSync: () => boolean;
  /** True iff permanently disposed. */
  readonly isDisposedSync: () => boolean;
  /** Await all currently pinned external Promises (launch, close, late cleanup). */
  readonly awaitPinned: () => Promise<void>;
  /** Effect snapshot of current lifecycle state. */
  readonly snapshot: Effect.Effect<BrowserLifecycleSnapshot>;
  /** Synchronous snapshot of current lifecycle state. */
  readonly snapshotSync: () => BrowserLifecycleSnapshot;
}

export class BrowserLifecycle extends Context.Service<BrowserLifecycle, BrowserLifecycleService>()(
  'browse/BrowserLifecycle',
) {}

type CloseOutcome = { readonly ok: true } | { readonly ok: false; readonly error: unknown };

interface GenerationRecord<T = unknown> {
  readonly generation: number;
  readonly key: string;
  readonly browserId: string | undefined;
  state: BrowserLifecycleState;
  cancelled: boolean;
  cancelReason: unknown;
  value: T | undefined;
  error: unknown;
  hasValue: boolean;
  launchDeferred: Deferred.Deferred<T, unknown> | undefined;
  closeDeferred: Deferred.Deferred<CloseOutcome> | undefined;
  readonly pinnedPromises: Set<Promise<unknown>>;
  readonly handle: GenerationHandle<T>;
}

function validateKey(key: string): string {
  if (typeof key !== 'string' || key.length === 0) {
    throw new BrowserLifecycleError({
      reason: 'invalid-key',
      message: 'BrowserLifecycle key must be a non-empty string.',
      key,
    });
  }
  return key;
}

function createAbortError(key: string, signal: AbortSignal): BrowserLifecycleError {
  const detail = signal.reason instanceof Error ? signal.reason.message : String(signal.reason ?? 'Launch aborted');
  return new BrowserLifecycleError({
    reason: 'aborted',
    message: `Browser launch waiter aborted for key "${key}": ${detail}`,
    key,
  });
}

function awaitDeferredWithSignal<T, E>(
  deferred: Deferred.Deferred<T, E>,
  key: string,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError(key, signal));
  }
  if (!signal) return Effect.runPromise(Deferred.await(deferred));
  return Effect.runPromise(
    Effect.raceFirst(
      Deferred.await(deferred),
      Effect.callback<never, { readonly _tag: 'DeferredAbortError'; readonly error: unknown }>((resume) => {
        const onAbort = () => {
          resume(Effect.fail({ _tag: 'DeferredAbortError', error: createAbortError(key, signal) }));
        };
        signal.addEventListener('abort', onAbort, { once: true });
        return Effect.sync(() => {
          signal.removeEventListener('abort', onAbort);
        });
      }),
    ),
  ).catch((failure: unknown) => {
    throw typeof failure === 'object' && failure !== null && '_tag' in failure && 'error' in failure
      ? failure.error
      : failure;
  });
}

export function makeBrowserLifecycle(): Effect.Effect<BrowserLifecycleService> {
  return Effect.sync(() => {
    let nextGeneration = 0;
    let shuttingDown = false;
    let disposed = false;

    let closedCount = 0;
    let failedCount = 0;

    const activeByKey = new Map<string, GenerationRecord>();
    const activeByBrowserId = new Map<string, GenerationRecord>();
    const trackedGenerations = new Map<number, GenerationRecord>();
    const allPinned = new Set<Promise<unknown>>();

    const isCurrentRecord = (record: GenerationRecord): boolean => {
      if (isTerminalState(record.state)) return false;
      const keyMatch = activeByKey.get(record.key) === record;
      if (record.browserId !== undefined) {
        return keyMatch && activeByBrowserId.get(record.browserId) === record;
      }
      return keyMatch;
    };

    const detachRecord = (record: GenerationRecord): void => {
      if (activeByKey.get(record.key) === record) {
        activeByKey.delete(record.key);
      }
      if (record.browserId !== undefined && activeByBrowserId.get(record.browserId) === record) {
        activeByBrowserId.delete(record.browserId);
      }
      if (record.pinnedPromises.size === 0) {
        trackedGenerations.delete(record.generation);
      }
    };

    const transition = (record: GenerationRecord, next: BrowserLifecycleState): boolean => {
      if (record.state === next) return false;
      const allowed = ALLOWED_TRANSITIONS[record.state];
      if (!allowed.has(next)) {
        throw new BrowserLifecycleError({
          reason: 'invalid-transition',
          message: `Invalid BrowserLifecycle transition ${record.state} -> ${next} for generation ${record.generation}`,
          key: record.key,
          browserId: record.browserId,
          generation: record.generation,
        });
      }
      record.state = next;
      if (next === 'Closed') {
        closedCount++;
        detachRecord(record);
      } else if (next === 'Failed') {
        failedCount++;
        detachRecord(record);
      }
      return true;
    };

    const trackPin = (record: GenerationRecord, promise: Promise<unknown>): void => {
      record.pinnedPromises.add(promise);
      allPinned.add(promise);
      const release = () => {
        record.pinnedPromises.delete(promise);
        allPinned.delete(promise);
        if (isTerminalState(record.state) && record.pinnedPromises.size === 0) {
          trackedGenerations.delete(record.generation);
        }
      };
      void promise.then(release, release);
    };

    const createRecord = <T>(
      key: string,
      browserId: string | undefined,
      launchDeferred?: Deferred.Deferred<T, unknown>,
    ): GenerationRecord<T> => {
      const generation = ++nextGeneration;
      const record: GenerationRecord<T> = {
        generation,
        key,
        browserId,
        state: 'Reserved',
        cancelled: false,
        cancelReason: undefined,
        value: undefined,
        error: undefined,
        hasValue: false,
        launchDeferred,
        closeDeferred: undefined,
        pinnedPromises: new Set(),
        handle: undefined as unknown as GenerationHandle<T>,
      };

      const handle: GenerationHandle<T> = {
        generation,
        key,
        browserId,
        state: () => record.state,
        isCurrent: () => isCurrentRecord(record as GenerationRecord),
        isCancelled: () => record.cancelled,
        isPinned: () => record.pinnedPromises.size > 0,
        beginLaunch: () => {
          transition(record as GenerationRecord, 'Launching');
        },
        markReady: (value?: T) => {
          if (record.cancelled || !isCurrentRecord(record as GenerationRecord)) {
            return false;
          }
          if (record.state !== 'Launching') {
            return false;
          }
          transition(record as GenerationRecord, 'Ready');
          if (value !== undefined) {
            record.value = value;
            record.hasValue = true;
          }
          return true;
        },
        markFailed: (error?: unknown) => {
          if (isTerminalState(record.state) || record.state === 'Quarantined') return;
          record.error = error;
          transition(record as GenerationRecord, 'Failed');
        },
        beginClose: () => {
          if (isTerminalState(record.state)) return false;
          if (record.state === 'Closing' || record.state === 'Quarantined') return true;
          transition(record as GenerationRecord, 'Closing');
          return true;
        },
        markClosed: () => {
          if (isTerminalState(record.state)) return;
          transition(record as GenerationRecord, 'Closed');
        },
        markQuarantined: (error?: unknown) => {
          if (isTerminalState(record.state) || record.state === 'Quarantined') return;
          record.error = error;
          transition(record as GenerationRecord, 'Quarantined');
        },
        confirmTerminated: () => {
          if (isTerminalState(record.state)) return false;
          if (!isCurrentRecord(record as GenerationRecord) && record.state !== 'Quarantined') {
            // Even a stale quarantined record can still transition cleanly to Closed.
            return false;
          }
          if (record.state !== 'Closing' && record.state !== 'Quarantined') {
            transition(record as GenerationRecord, 'Closing');
          }
          transition(record as GenerationRecord, 'Closed');
          return true;
        },
        cancel: (reason?: unknown) => {
          if (record.cancelled) return;
          record.cancelled = true;
          record.cancelReason = reason;
        },
        pin: (promise: Promise<unknown>) => {
          trackPin(record as GenerationRecord, promise);
        },
      };

      (record as { handle: GenerationHandle<T> }).handle = handle;
      return record;
    };

    const assertAdmissible = (key?: string, browserId?: string): void => {
      if (disposed) {
        throw new BrowserLifecycleError({
          reason: 'disposed',
          message: 'Browsers are shutting down.',
          key,
          browserId,
        });
      }
      if (shuttingDown) {
        throw new BrowserLifecycleError({
          reason: 'shutting-down',
          message: 'Browsers are shutting down.',
          key,
          browserId,
        });
      }
    };

    const reserveInternal = <T>(
      options: ReserveGenerationOptions,
      launchDeferred?: Deferred.Deferred<T, unknown>,
    ): GenerationRecord<T> => {
      const key = validateKey(options.key);
      const browserId = options.browserId;
      assertAdmissible(key, browserId);

      if (!options.allowDuplicateKey) {
        const existing = activeByKey.get(key);
        if (existing) {
          if (existing.state === 'Quarantined') {
            throw new BrowserLifecycleError({
              reason: 'quarantined',
              message: `Browser lifecycle key "${key}" is quarantined awaiting confirmed termination.`,
              key,
              browserId: existing.browserId,
              generation: existing.generation,
            });
          }
          throw new BrowserLifecycleError({
            reason: 'already-reserved',
            message: `Browser lifecycle key "${key}" is already active in state ${existing.state}.`,
            key,
            browserId: existing.browserId,
            generation: existing.generation,
          });
        }
      }

      if (browserId !== undefined) {
        const existingById = activeByBrowserId.get(browserId);
        if (existingById) {
          throw new BrowserLifecycleError({
            reason: 'already-reserved',
            message: `Browser ID "${browserId}" is already in use`,
            key,
            browserId,
            generation: existingById.generation,
          });
        }
      }

      const record = createRecord<T>(key, browserId, launchDeferred);
      if (!options.allowDuplicateKey || !activeByKey.has(key)) {
        activeByKey.set(key, record as GenerationRecord);
      }
      if (browserId !== undefined) {
        activeByBrowserId.set(browserId, record as GenerationRecord);
      }
      trackedGenerations.set(record.generation, record as GenerationRecord);
      return record;
    };

    const reserveSync = <T = unknown>(options: ReserveGenerationOptions): GenerationHandle<T> => {
      return reserveInternal<T>(options).handle;
    };

    const reserve = <T = unknown>(
      options: ReserveGenerationOptions,
    ): Effect.Effect<GenerationHandle<T>, BrowserLifecycleError> =>
      Effect.try({
        try: () => reserveSync<T>(options),
        catch: (error) =>
          error instanceof BrowserLifecycleError
            ? error
            : new BrowserLifecycleError({
                reason: 'invalid-key',
                message: error instanceof Error ? error.message : String(error),
                key: options.key,
              }),
      });

    const closeRecordPromise = (
      record: GenerationRecord,
      closeFn: (handle: GenerationHandle) => Promise<void>,
    ): Promise<void> => {
      if (isTerminalState(record.state)) {
        return Promise.resolve();
      }
      if (record.state === 'Closing' && record.closeDeferred) {
        return Effect.runPromise(Deferred.await(record.closeDeferred)).then((outcome) => {
          if (!outcome.ok) throw outcome.error;
        });
      }
      const closeDeferred = Deferred.makeUnsafe<CloseOutcome>();
      record.closeDeferred = closeDeferred;
      transition(record, 'Closing');

      const closePromise = (async () => {
        try {
          await closeFn(record.handle);
          if (!isTerminalState(record.state)) {
            transition(record, 'Closed');
          }
          await Effect.runPromise(Deferred.succeed(closeDeferred, { ok: true }));
        } catch (error) {
          if (!isTerminalState(record.state) && record.state !== 'Quarantined') {
            record.error = error;
            transition(record, 'Quarantined');
          }
          await Effect.runPromise(Deferred.succeed(closeDeferred, { ok: false, error }));
          throw error;
        } finally {
          if (record.closeDeferred === closeDeferred) {
            record.closeDeferred = undefined;
          }
        }
      })();

      trackPin(record, closePromise);
      return closePromise;
    };

    const coalesceLaunchPromise = async <T>(
      options: CoalesceLaunchOptions<T>,
      runLaunch: (handle: GenerationHandle<T>) => Promise<T>,
    ): Promise<T> => {
      const key = validateKey(options.key);
      if (options.signal?.aborted) {
        throw createAbortError(key, options.signal);
      }

      while (true) {
        assertAdmissible(key, options.browserId);
        if (options.signal?.aborted) {
          throw createAbortError(key, options.signal);
        }

        const existing = activeByKey.get(key) as GenerationRecord<T> | undefined;
        if (existing) {
          if (existing.state === 'Reserved' || existing.state === 'Launching') {
            if (existing.cancelled) {
              // Wait for the pinned cancelled launch to settle outside any lock, then retry.
              const waitDeferred = existing.launchDeferred;
              if (waitDeferred) {
                await awaitDeferredWithSignal(waitDeferred, key, options.signal).catch(() => undefined);
              }
              continue;
            }
            if (existing.launchDeferred) {
              const value = await awaitDeferredWithSignal(existing.launchDeferred, key, options.signal);
              if (
                options.onReuse &&
                isCurrentRecord(existing as GenerationRecord) &&
                existing.handle.state() === 'Ready'
              ) {
                return options.onReuse(value, existing.handle);
              }
              return value;
            }
          }

          if (existing.state === 'Ready' && !existing.cancelled) {
            if (
              existing.hasValue &&
              (!options.isReusable || options.isReusable(existing.value as T, existing.handle))
            ) {
              if (options.onReuse) {
                return options.onReuse(existing.value as T, existing.handle);
              }
              return existing.value as T;
            }
            // Existing Ready generation is no longer reusable: detach only if still current and retry.
            existing.handle.beginClose();
            existing.handle.markClosed();
            continue;
          }

          if (existing.state === 'Closing' && existing.closeDeferred) {
            await awaitDeferredWithSignal(existing.closeDeferred, key, options.signal).catch(() => undefined);
            continue;
          }

          if (existing.state === 'Quarantined') {
            throw new BrowserLifecycleError({
              reason: 'quarantined',
              message: `Browser lifecycle key "${key}" is quarantined awaiting confirmed termination.`,
              key,
              browserId: existing.browserId,
              generation: existing.generation,
            });
          }
        }

        // No active generation for this key: allocate a new generation and launch outside any lock.
        const launchDeferred = Deferred.makeUnsafe<T, unknown>();
        const record = reserveInternal<T>({ key, browserId: options.browserId }, launchDeferred);
        record.handle.beginLaunch();

        const launchPromise = (async () => {
          try {
            const result = await runLaunch(record.handle);
            const published = record.handle.markReady(result);
            if (published) {
              await Effect.runPromise(Deferred.succeed(launchDeferred, result));
              return result;
            }

            // Late or cancelled result: never publish into a replacement generation.
            record.handle.beginClose();
            let cleanupFailed = false;
            let cleanupError: unknown;
            if (options.onLateResult) {
              try {
                await options.onLateResult(result, record.handle);
              } catch (error) {
                cleanupFailed = true;
                cleanupError = error;
                options.onLateCleanupError?.(error, record.handle);
              }
            }

            if (cleanupFailed) {
              record.handle.markQuarantined(cleanupError);
            } else if (!isTerminalState(record.state)) {
              record.handle.markClosed();
            }

            const cancelError =
              record.cancelReason instanceof Error
                ? record.cancelReason
                : new BrowserLifecycleError({
                    reason: shuttingDown || disposed ? 'shutting-down' : 'cancelled',
                    message: `Browser launch for key "${key}" was cancelled before completion.`,
                    key,
                    browserId: record.browserId,
                    generation: record.generation,
                  });
            await Effect.runPromise(Deferred.fail(launchDeferred, cancelError));
            throw cancelError;
          } catch (error) {
            if (!isTerminalState(record.state) && record.state !== 'Quarantined') {
              record.handle.markFailed(error);
            }
            const done = await Effect.runPromise(Deferred.isDone(launchDeferred));
            if (!done) {
              await Effect.runPromise(Deferred.fail(launchDeferred, error));
            }
            throw error;
          }
        })();

        trackPin(record as GenerationRecord, launchPromise);
        return awaitDeferredWithSignal(launchDeferred, key, options.signal);
      }
    };

    const coalesceLaunch = <T, E = never>(
      options: CoalesceLaunchOptions<T>,
      runLaunch: (handle: GenerationHandle<T>) => Effect.Effect<T, E>,
    ): Effect.Effect<T, E> =>
      Effect.promise(() =>
        coalesceLaunchPromise(options, async (handle) => {
          const exit = await Effect.runPromiseExit(runLaunch(handle));
          if (Exit.isSuccess(exit)) return exit.value;
          throw exit.cause;
        }),
      );

    const closeGenerationPromise = (
      generation: number,
      closeFn: (handle: GenerationHandle) => Promise<void>,
    ): Promise<void> => {
      const record = trackedGenerations.get(generation);
      if (!record) return Promise.resolve();
      return closeRecordPromise(record, closeFn);
    };

    const closeKeyPromise = (key: string, closeFn: (handle: GenerationHandle) => Promise<void>): Promise<void> => {
      const record = activeByKey.get(key);
      if (!record) return Promise.resolve();
      return closeRecordPromise(record, closeFn);
    };

    const confirmTerminatedSync = (generation: number): boolean => {
      const record = trackedGenerations.get(generation);
      if (!record) return false;
      return record.handle.confirmTerminated();
    };

    const getByKeySync = <T = unknown>(key: string): GenerationHandle<T> | undefined => {
      return activeByKey.get(key)?.handle as GenerationHandle<T> | undefined;
    };

    const getByBrowserIdSync = <T = unknown>(browserId: string): GenerationHandle<T> | undefined => {
      return activeByBrowserId.get(browserId)?.handle as GenerationHandle<T> | undefined;
    };

    const getByGenerationSync = <T = unknown>(generation: number): GenerationHandle<T> | undefined => {
      return trackedGenerations.get(generation)?.handle as GenerationHandle<T> | undefined;
    };

    const cancelKeySync = (key: string, reason?: unknown): boolean => {
      const record = activeByKey.get(key);
      if (!record || isTerminalState(record.state)) return false;
      record.handle.cancel(reason);
      return true;
    };

    const beginShutdownSync = (): void => {
      shuttingDown = true;
    };

    const endShutdownSync = (): void => {
      if (!disposed) {
        shuttingDown = false;
      }
    };

    const markDisposedSync = (): void => {
      disposed = true;
      shuttingDown = true;
    };

    const isShuttingDownSync = (): boolean => shuttingDown || disposed;

    const isDisposedSync = (): boolean => disposed;

    const awaitPinned = async (): Promise<void> => {
      while (allPinned.size > 0) {
        const batch = Array.from(allPinned);
        await Promise.allSettled(batch);
      }
    };

    const snapshotSync = (): BrowserLifecycleSnapshot => {
      let reserved = 0;
      let launching = 0;
      let ready = 0;
      let closing = 0;
      let quarantined = 0;
      for (const record of trackedGenerations.values()) {
        switch (record.state) {
          case 'Reserved':
            reserved++;
            break;
          case 'Launching':
            launching++;
            break;
          case 'Ready':
            ready++;
            break;
          case 'Closing':
            closing++;
            break;
          case 'Quarantined':
            quarantined++;
            break;
          default:
            break;
        }
      }
      return {
        activeKeys: activeByKey.size,
        activeBrowserIds: activeByBrowserId.size,
        reserved,
        launching,
        ready,
        closing,
        quarantined,
        closed: closedCount,
        failed: failedCount,
        pinned: allPinned.size,
        shuttingDown,
        disposed,
      };
    };

    return {
      reserveSync,
      reserve,
      coalesceLaunchPromise,
      coalesceLaunch,
      closeGenerationPromise,
      closeKeyPromise,
      confirmTerminatedSync,
      getByKeySync,
      getByBrowserIdSync,
      getByGenerationSync,
      cancelKeySync,
      beginShutdownSync,
      endShutdownSync,
      markDisposedSync,
      isShuttingDownSync,
      isDisposedSync,
      awaitPinned,
      snapshot: Effect.sync(snapshotSync),
      snapshotSync,
    } satisfies BrowserLifecycleService;
  });
}

export const BrowserLifecycleLive: Layer.Layer<BrowserLifecycle> = Layer.effect(
  BrowserLifecycle,
  makeBrowserLifecycle(),
);
