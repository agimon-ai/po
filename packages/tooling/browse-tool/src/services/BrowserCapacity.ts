/**
 * Standalone scoped browser permit ledger (Effect 4.2.1).
 *
 * Enforces a configurable finite process count with a bounded FIFO pending queue,
 * abort- and interruption-safe waiting, owner isolation, and quarantine-on-failed-close
 * semantics where a failed close holds its capacity slot until termination is confirmed.
 *
 * Pure Effect module: no Node built-ins, no ambient env reads, no host contract coupling.
 */

import { Context, Deferred, Effect, Exit, Layer, Scope } from 'effect';

import { BrowserCapacityError } from '../dataTypes/BrowserCapacityError.js';

export const DEFAULT_MAX_BROWSER_PROCESSES = 8;
export const DEFAULT_MAX_BROWSER_PENDING = 64;

export type BrowserPermitState = 'active' | 'quarantined' | 'released';

export type BrowserCapacityErrorReason = 'invalid-owner' | 'queue-full' | 'aborted' | 'owner-mismatch';

export interface BrowserCapacityOptions {
  /** Maximum concurrent browser processes (active + quarantined). Finite integer >= 1. */
  readonly maxProcesses?: number;
  /** Maximum queued waiters when at capacity. Finite integer >= 0. */
  readonly maxPending?: number;
}

export interface AcquirePermitOptions {
  /** Opaque non-empty identifier isolating permit ownership. */
  readonly ownerId: string;
  /** Optional abort signal to cancel acquisition before a permit is granted. */
  readonly signal?: AbortSignal;
}

export interface BrowserPermit {
  readonly id: string;
  readonly ownerId: string;
  readonly state: Effect.Effect<BrowserPermitState>;
  /**
   * Mark close as failed so scope release keeps holding capacity
   * until `confirmTerminated` is run.
   */
  readonly markCloseFailed: (reason?: unknown) => Effect.Effect<void>;
  /**
   * Confirm that a quarantined browser process has terminated and release its slot.
   * Returns `true` if a quarantined slot was freed, `false` otherwise.
   */
  readonly confirmTerminated: Effect.Effect<boolean>;
}

export interface BrowserCapacitySnapshot {
  readonly maxProcesses: number;
  readonly maxPending: number;
  readonly active: number;
  readonly quarantined: number;
  readonly occupied: number;
  readonly available: number;
  readonly pending: number;
}

export interface OwnerCapacitySnapshot {
  readonly ownerId: string;
  readonly active: number;
  readonly quarantined: number;
  readonly pending: number;
}

export interface BrowserCapacityService {
  readonly acquire: (options: AcquirePermitOptions) => Effect.Effect<BrowserPermit, BrowserCapacityError, Scope.Scope>;
  readonly confirmTerminated: (permitId: string, ownerId: string) => Effect.Effect<boolean, BrowserCapacityError>;
  readonly snapshot: Effect.Effect<BrowserCapacitySnapshot>;
  readonly ownerSnapshot: (ownerId: string) => Effect.Effect<OwnerCapacitySnapshot>;
}

export class BrowserCapacity extends Context.Service<BrowserCapacity, BrowserCapacityService>()(
  'browse/BrowserCapacity',
) {}

interface OwnerCounts {
  active: number;
  quarantined: number;
  pending: number;
}

interface PermitRecord {
  readonly id: string;
  readonly ownerId: string;
  state: BrowserPermitState;
  failureReason: unknown;
  readonly permit: BrowserPermit;
}

interface PendingWaiter {
  readonly ownerId: string;
  readonly deferred: Deferred.Deferred<PermitRecord, BrowserCapacityError>;
  readonly signal: AbortSignal | undefined;
  readonly onAbort: (() => void) | undefined;
  settled: boolean;
  grantedRecord: PermitRecord | undefined;
}

function validatePositiveInt(value: number, name: string): number {
  if (!Number.isFinite(value) || !Number.isInteger(value) || value < 1) {
    throw new RangeError(`BrowserCapacity ${name} must be a finite integer >= 1, received ${value}`);
  }
  return value;
}

function validateNonNegativeInt(value: number, name: string): number {
  if (!Number.isFinite(value) || !Number.isInteger(value) || value < 0) {
    throw new RangeError(`BrowserCapacity ${name} must be a finite integer >= 0, received ${value}`);
  }
  return value;
}

function normalizeOwnerId(ownerId: string): string | undefined {
  const trimmed = ownerId.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function makeBrowserCapacity(options: BrowserCapacityOptions = {}): Effect.Effect<BrowserCapacityService> {
  return Effect.sync(() => {
    const maxProcesses = validatePositiveInt(options.maxProcesses ?? DEFAULT_MAX_BROWSER_PROCESSES, 'maxProcesses');
    const maxPending = validateNonNegativeInt(options.maxPending ?? DEFAULT_MAX_BROWSER_PENDING, 'maxPending');

    let nextPermitSeq = 0;
    let activeCount = 0;
    let quarantinedCount = 0;

    const permits = new Map<string, PermitRecord>();
    const owners = new Map<string, OwnerCounts>();
    const pending: PendingWaiter[] = [];

    const getOrCreateOwner = (ownerId: string): OwnerCounts => {
      let counts = owners.get(ownerId);
      if (!counts) {
        counts = { active: 0, quarantined: 0, pending: 0 };
        owners.set(ownerId, counts);
      }
      return counts;
    };

    const pruneOwner = (ownerId: string): void => {
      const counts = owners.get(ownerId);
      if (counts && counts.active === 0 && counts.quarantined === 0 && counts.pending === 0) {
        owners.delete(ownerId);
      }
    };

    const detachAbortListener = (waiter: PendingWaiter): void => {
      if (waiter.signal && waiter.onAbort) {
        waiter.signal.removeEventListener('abort', waiter.onAbort);
      }
    };

    const createPermitRecord = (ownerId: string): PermitRecord => {
      const id = `permit-${++nextPermitSeq}`;
      const record: PermitRecord = {
        id,
        ownerId,
        state: 'active',
        failureReason: undefined,
        permit: undefined as unknown as BrowserPermit,
      };
      const permit: BrowserPermit = {
        id,
        ownerId,
        state: Effect.sync(() => record.state),
        markCloseFailed: (reason?: unknown) =>
          Effect.sync(() => {
            if (record.state !== 'active') {
              return;
            }
            record.state = 'quarantined';
            record.failureReason = reason;
            activeCount -= 1;
            quarantinedCount += 1;
            const counts = getOrCreateOwner(ownerId);
            counts.active -= 1;
            counts.quarantined += 1;
          }),
        confirmTerminated: Effect.sync(() => confirmRecordTerminated(record)),
      };
      (record as { permit: BrowserPermit }).permit = permit;

      permits.set(id, record);
      activeCount += 1;
      getOrCreateOwner(ownerId).active += 1;
      return record;
    };

    const cancelWaiter = (waiter: PendingWaiter): void => {
      if (waiter.settled) {
        return;
      }
      waiter.settled = true;
      detachAbortListener(waiter);
      const index = pending.indexOf(waiter);
      if (index !== -1) {
        pending.splice(index, 1);
      }
      const counts = owners.get(waiter.ownerId);
      if (counts && counts.pending > 0) {
        counts.pending -= 1;
        pruneOwner(waiter.ownerId);
      }
    };

    const dispatchNext = (): void => {
      while (activeCount + quarantinedCount < maxProcesses && pending.length > 0) {
        const waiter = pending.shift();
        if (!waiter || waiter.settled) {
          continue;
        }
        waiter.settled = true;
        detachAbortListener(waiter);
        const counts = owners.get(waiter.ownerId);
        if (counts && counts.pending > 0) {
          counts.pending -= 1;
        }
        const record = createPermitRecord(waiter.ownerId);
        waiter.grantedRecord = record;
        Deferred.doneUnsafe(waiter.deferred, Exit.succeed(record));
      }
    };

    const releaseActiveRecord = (record: PermitRecord): void => {
      if (record.state !== 'active') {
        return;
      }
      record.state = 'released';
      activeCount -= 1;
      permits.delete(record.id);
      const counts = owners.get(record.ownerId);
      if (counts && counts.active > 0) {
        counts.active -= 1;
        pruneOwner(record.ownerId);
      }
      dispatchNext();
    };

    const confirmRecordTerminated = (record: PermitRecord): boolean => {
      if (record.state !== 'quarantined') {
        return false;
      }
      record.state = 'released';
      quarantinedCount -= 1;
      permits.delete(record.id);
      const counts = owners.get(record.ownerId);
      if (counts && counts.quarantined > 0) {
        counts.quarantined -= 1;
        pruneOwner(record.ownerId);
      }
      dispatchNext();
      return true;
    };

    const acquireWithScope = (
      acquireOptions: AcquirePermitOptions,
      scope: Scope.Scope,
    ): Effect.Effect<BrowserPermit, BrowserCapacityError> =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const bindFinalizer = (record: PermitRecord) =>
            Scope.addFinalizer(
              scope,
              Effect.sync(() => {
                if (record.state === 'active') {
                  releaseActiveRecord(record);
                }
              }),
            ).pipe(Effect.as(record.permit));

          const ownerId = normalizeOwnerId(acquireOptions.ownerId);
          if (!ownerId) {
            return yield* new BrowserCapacityError({
              reason: 'invalid-owner',
              message: 'Browser permit ownerId must be a non-empty string.',
            });
          }

          if (acquireOptions.signal?.aborted) {
            return yield* new BrowserCapacityError({
              reason: 'aborted',
              message: `Browser permit acquisition aborted for owner "${ownerId}".`,
              ownerId,
            });
          }

          if (activeCount + quarantinedCount < maxProcesses && pending.length === 0) {
            return yield* bindFinalizer(createPermitRecord(ownerId));
          }

          if (pending.length >= maxPending) {
            return yield* new BrowserCapacityError({
              reason: 'queue-full',
              message: `Browser capacity queue is full (${pending.length}/${maxPending}).`,
              ownerId,
            });
          }

          const deferred = Deferred.makeUnsafe<PermitRecord, BrowserCapacityError>();
          const waiter: PendingWaiter = {
            ownerId,
            deferred,
            signal: acquireOptions.signal,
            onAbort: undefined,
            settled: false,
            grantedRecord: undefined,
          };

          if (acquireOptions.signal) {
            const onAbort = () => {
              if (waiter.settled) {
                return;
              }
              cancelWaiter(waiter);
              Deferred.doneUnsafe(
                deferred,
                Exit.fail(
                  new BrowserCapacityError({
                    reason: 'aborted',
                    message: `Browser permit acquisition aborted for owner "${ownerId}".`,
                    ownerId,
                  }),
                ),
              );
            };
            (waiter as { onAbort: () => void }).onAbort = onAbort;
            acquireOptions.signal.addEventListener('abort', onAbort, { once: true });
          }

          pending.push(waiter);
          getOrCreateOwner(ownerId).pending += 1;

          const record = yield* Effect.onInterrupt(restore(Deferred.await(deferred)), () =>
            Effect.sync(() => {
              if (waiter.settled) {
                if (waiter.grantedRecord) {
                  releaseActiveRecord(waiter.grantedRecord);
                }
                return;
              }
              cancelWaiter(waiter);
            }),
          );
          return yield* bindFinalizer(record);
        }),
      );

    return {
      acquire: (acquireOptions: AcquirePermitOptions) =>
        Effect.flatMap(Effect.scope, (scope) => acquireWithScope(acquireOptions, scope)),

      confirmTerminated: (permitId: string, ownerId: string) =>
        Effect.gen(function* () {
          const normalized = normalizeOwnerId(ownerId);
          if (!normalized) {
            return yield* new BrowserCapacityError({
              reason: 'invalid-owner',
              message: 'Browser permit ownerId must be a non-empty string.',
            });
          }
          const record = permits.get(permitId);
          if (!record) {
            return false;
          }
          if (record.ownerId !== normalized) {
            return yield* new BrowserCapacityError({
              reason: 'owner-mismatch',
              message: `Owner "${normalized}" cannot confirm termination of permit "${permitId}".`,
              ownerId: normalized,
            });
          }
          return confirmRecordTerminated(record);
        }),

      snapshot: Effect.sync(() => {
        const occupied = activeCount + quarantinedCount;
        return {
          maxProcesses,
          maxPending,
          active: activeCount,
          quarantined: quarantinedCount,
          occupied,
          available: Math.max(0, maxProcesses - occupied),
          pending: pending.length,
        };
      }),

      ownerSnapshot: (ownerId: string) =>
        Effect.sync(() => {
          const normalized = normalizeOwnerId(ownerId);
          const counts = normalized ? owners.get(normalized) : undefined;
          return {
            ownerId: normalized ?? ownerId,
            active: counts?.active ?? 0,
            quarantined: counts?.quarantined ?? 0,
            pending: counts?.pending ?? 0,
          };
        }),
    };
  });
}

export function browserCapacityLayer(options: BrowserCapacityOptions = {}): Layer.Layer<BrowserCapacity> {
  return Layer.effect(BrowserCapacity, makeBrowserCapacity(options));
}
