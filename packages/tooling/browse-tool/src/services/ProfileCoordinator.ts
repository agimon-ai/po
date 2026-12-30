/**
 * Standalone Effect 4.2.1 profile coordinator.
 *
 * Computes canonical collision-free partition keys from (profilesDir, environmentId, name)
 * and serializes profile operations (create, update, markUsed, get, save/load storage state,
 * delete, launch) per canonical key with bounded waiting, interruption-safe permit release,
 * and automatic map pruning once a key goes idle.
 *
 * Pure Effect module: no Node built-ins, no ambient env reads, no host contract coupling.
 */

import { Cause, Context, Effect, Exit, Layer, Semaphore } from 'effect';

import { ProfileCoordinatorError, ProfileOperationError } from '../dataTypes/profileCoordinatorErrors.js';

export const DEFAULT_MAX_PENDING_PER_PROFILE = 64;

export type ProfileCoordinatorErrorReason = 'invalid-key' | 'queue-full' | 'aborted';

export interface ProfileKeyInput {
  /** Resolved (and, when applicable, environment-partitioned) profiles root directory. */
  readonly profilesDir: string;
  /** Profile name within the profiles directory. */
  readonly name: string;
  /** Optional stable environment ID scoping the profile partition. */
  readonly environmentId?: string;
}

export interface ProfileCoordinatorOptions {
  /** Maximum concurrent in-flight + queued operations per canonical profile key. Finite integer >= 1. */
  readonly maxPendingPerKey?: number;
}

export interface ProfileLockOptions {
  /** Optional abort signal checked before acquisition and again before starting the guarded operation. */
  readonly signal?: AbortSignal;
}

export interface ProfileCoordinatorSnapshot {
  readonly activeKeys: number;
  readonly totalPending: number;
  readonly maxPendingPerKey: number;
}

export interface ProfileCoordinatorService {
  readonly keyFor: (input: ProfileKeyInput) => Effect.Effect<string, ProfileCoordinatorError>;
  readonly withLock: <A, E, R>(
    input: ProfileKeyInput,
    effect: Effect.Effect<A, E, R>,
    options?: ProfileLockOptions,
  ) => Effect.Effect<A, E | ProfileCoordinatorError, R>;
  readonly withPromise: <A>(
    input: ProfileKeyInput,
    operation: () => Promise<A>,
    options?: ProfileLockOptions,
  ) => Promise<A>;
  readonly snapshot: Effect.Effect<ProfileCoordinatorSnapshot>;
  readonly pendingFor: (input: ProfileKeyInput) => Effect.Effect<number, ProfileCoordinatorError>;
}

export class ProfileCoordinator extends Context.Service<ProfileCoordinator, ProfileCoordinatorService>()(
  'browse/ProfileCoordinator',
) {}

interface LockEntry {
  readonly semaphore: Semaphore.Semaphore;
  pending: number;
}

function validatePositiveInt(value: number, name: string): number {
  if (!Number.isFinite(value) || !Number.isInteger(value) || value < 1) {
    throw new RangeError(`ProfileCoordinator ${name} must be a finite integer >= 1, received ${value}`);
  }
  return value;
}

function normalizeProfilesDir(profilesDir: string): string {
  const trimmed = profilesDir.trim();
  if (trimmed.length === 0) return '';
  // Preserve filesystem roots such as "/" or "C:\\".
  if (/^[\\/]+$/.test(trimmed)) return trimmed[0];
  if (/^[a-zA-Z]:[\\/]+$/.test(trimmed)) return `${trimmed.slice(0, 2)}${trimmed[2]}`;
  return trimmed.replace(/[\\/]+$/, '');
}

/**
 * Produces a canonical, separator-collision-free key identifying a single profile partition.
 * Returns undefined if required fields are missing or whitespace-only.
 */
export function canonicalProfileKey(input: ProfileKeyInput): string | undefined {
  if (typeof input.profilesDir !== 'string' || typeof input.name !== 'string') {
    return undefined;
  }
  const normalizedDir = normalizeProfilesDir(input.profilesDir);
  const normalizedName = input.name.trim();
  if (normalizedDir.length === 0 || normalizedName.length === 0) {
    return undefined;
  }
  if (input.environmentId !== undefined && input.environmentId.trim().length === 0) {
    return undefined;
  }
  const normalizedEnv = input.environmentId === undefined ? null : input.environmentId;
  return JSON.stringify([normalizedDir, normalizedEnv, normalizedName]);
}

function makeInvalidKeyError(input: ProfileKeyInput): ProfileCoordinatorError {
  return new ProfileCoordinatorError({
    reason: 'invalid-key',
    message: `Invalid profile coordination key for profile "${String(input.name)}".`,
  });
}

function makeAbortedError(key: string): ProfileCoordinatorError {
  return new ProfileCoordinatorError({
    reason: 'aborted',
    message: 'Profile coordination wait was aborted before execution started.',
    key,
  });
}

export function makeProfileCoordinator(
  options: ProfileCoordinatorOptions = {},
): Effect.Effect<ProfileCoordinatorService> {
  return Effect.sync(() => {
    const maxPendingPerKey = validatePositiveInt(
      options.maxPendingPerKey ?? DEFAULT_MAX_PENDING_PER_PROFILE,
      'maxPendingPerKey',
    );
    const locks = new Map<string, LockEntry>();

    const resolveKey = (input: ProfileKeyInput): Effect.Effect<string, ProfileCoordinatorError> =>
      Effect.suspend(() => {
        const key = canonicalProfileKey(input);
        if (key === undefined) {
          return Effect.fail(makeInvalidKeyError(input));
        }
        return Effect.succeed(key);
      });

    const withLock = <A, E, R>(
      input: ProfileKeyInput,
      effect: Effect.Effect<A, E, R>,
      lockOptions?: ProfileLockOptions,
    ): Effect.Effect<A, E | ProfileCoordinatorError, R> =>
      Effect.suspend(() => {
        const key = canonicalProfileKey(input);
        if (key === undefined) {
          return Effect.fail(makeInvalidKeyError(input));
        }
        const signal = lockOptions?.signal;
        if (signal?.aborted) {
          return Effect.fail(makeAbortedError(key));
        }
        let entry = locks.get(key);
        if (entry && entry.pending >= maxPendingPerKey) {
          return Effect.fail(
            new ProfileCoordinatorError({
              reason: 'queue-full',
              message: `Profile coordination queue is full (max ${maxPendingPerKey}).`,
              key,
            }),
          );
        }
        if (!entry) {
          entry = { semaphore: Semaphore.makeUnsafe(1), pending: 0 };
          locks.set(key, entry);
        }
        const activeEntry = entry;
        activeEntry.pending += 1;

        const guarded = Effect.suspend((): Effect.Effect<A, E | ProfileCoordinatorError, R> => {
          if (signal?.aborted) {
            return Effect.fail(makeAbortedError(key));
          }
          return effect;
        });

        return guarded.pipe(
          activeEntry.semaphore.withPermits(1),
          Effect.ensuring(
            Effect.sync(() => {
              activeEntry.pending -= 1;
              if (activeEntry.pending === 0 && locks.get(key) === activeEntry) {
                locks.delete(key);
              }
            }),
          ),
        );
      });

    const withPromise = async <A>(
      input: ProfileKeyInput,
      operation: () => Promise<A>,
      lockOptions?: ProfileLockOptions,
    ): Promise<A> => {
      const exit = await Effect.runPromiseExit(
        withLock(
          input,
          Effect.tryPromise({
            try: operation,
            catch: (cause) => new ProfileOperationError({ cause }),
          }),
          lockOptions,
        ),
      );
      if (Exit.isSuccess(exit)) {
        return exit.value;
      }
      const error = Cause.squash(exit.cause);
      throw error instanceof ProfileOperationError ? error.cause : error;
    };

    const snapshot: Effect.Effect<ProfileCoordinatorSnapshot> = Effect.sync(() => {
      let totalPending = 0;
      for (const entry of locks.values()) {
        totalPending += entry.pending;
      }
      return {
        activeKeys: locks.size,
        totalPending,
        maxPendingPerKey,
      };
    });

    const pendingFor = (input: ProfileKeyInput): Effect.Effect<number, ProfileCoordinatorError> =>
      Effect.map(resolveKey(input), (key) => locks.get(key)?.pending ?? 0);

    return {
      keyFor: resolveKey,
      withLock,
      withPromise,
      snapshot,
      pendingFor,
    };
  });
}

export function profileCoordinatorLayer(options: ProfileCoordinatorOptions = {}): Layer.Layer<ProfileCoordinator> {
  return Layer.effect(ProfileCoordinator, makeProfileCoordinator(options));
}

let defaultCoordinator: ProfileCoordinatorService | undefined;

/**
 * Returns the process-local default ProfileCoordinator shared by ProfileService instances
 * that do not inject a dedicated coordinator. Idle keys are pruned automatically.
 */
export function getDefaultProfileCoordinator(): ProfileCoordinatorService {
  defaultCoordinator ??= Effect.runSync(makeProfileCoordinator());
  return defaultCoordinator;
}
