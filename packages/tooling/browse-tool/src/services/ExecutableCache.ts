/**
 * Scoped executable and immutable metadata cache (Effect 4.2.1).
 *
 * Provides bounded single-flight coalescing for Chrome for Testing resolution
 * and version metadata lookups, immediate expiry on failure for safe retry,
 * bounded concurrent distinct lookups, and path / cache-directory invalidation.
 *
 * Pure Effect module: no Node built-ins, no ambient env reads, no host contract coupling.
 */

import { Cache, Context, Duration, Effect, Exit, Layer, Option, Semaphore } from 'effect';

import { ExecutableCacheError } from '../dataTypes/ExecutableCacheError.js';

export const DEFAULT_EXECUTABLE_CACHE_CAPACITY = 16;
export const DEFAULT_EXECUTABLE_CACHE_TTL_MS = 5 * 60 * 1000;
export const DEFAULT_METADATA_CACHE_CAPACITY = 16;
export const DEFAULT_METADATA_CACHE_TTL_MS = 10 * 60 * 1000;
export const DEFAULT_MAX_CONCURRENT_LOOKUPS = 4;

export interface ExecutableCacheKey {
  /** Canonical cache directory for the executable install. */
  readonly cacheDir: string;
  /** Platform/architecture identifier (e.g. "darwin-arm64", "linux-x64"). */
  readonly platform: string;
  /** Requested executable version. */
  readonly version: string;
  /** Strict version enforcement policy. */
  readonly strictVersion: boolean;
  /** Optional environment qualifier to isolate distinct runtime environments. */
  readonly environment?: string;
}

export interface ExecutableCacheConfig<TMetadata = unknown, E = ExecutableCacheError> {
  /** Maximum cached executable entries. Finite integer >= 1. */
  readonly executableCapacity?: number;
  /** TTL for successful executable resolutions. Failed lookups always expire immediately. */
  readonly executableTtl?: Duration.Input;
  /** Maximum cached metadata entries. Finite integer >= 1. */
  readonly metadataCapacity?: number;
  /** TTL for successful metadata lookups. Failed lookups always expire immediately. */
  readonly metadataTtl?: Duration.Input;
  /** Maximum concurrent distinct lookups (downloads/installs/fetches). Finite integer >= 1. */
  readonly maxConcurrentLookups?: number;
  /** Lookup invoked on executable cache miss. */
  readonly resolveExecutable: (key: ExecutableCacheKey) => Effect.Effect<string, E>;
  /** Lookup invoked on metadata cache miss. */
  readonly resolveMetadata: (key: string) => Effect.Effect<TMetadata, E>;
  /**
   * Optional validation hook run on executable cache hits (not misses).
   * Returning false invalidates the cached entry and triggers one re-resolution.
   */
  readonly validateExecutable?: (executablePath: string, key: ExecutableCacheKey) => Effect.Effect<boolean>;
}

export interface ExecutableCacheSnapshot {
  readonly executables: number;
  readonly metadata: number;
}

export interface ExecutableCacheService<TMetadata = unknown, E = ExecutableCacheError> {
  readonly getExecutable: (key: ExecutableCacheKey) => Effect.Effect<string, E | ExecutableCacheError>;
  readonly getMetadata: (key: string) => Effect.Effect<TMetadata, E>;
  readonly invalidateExecutable: (key: ExecutableCacheKey) => Effect.Effect<void>;
  readonly invalidatePath: (executablePath: string) => Effect.Effect<number>;
  readonly invalidateCacheDir: (cacheDir: string) => Effect.Effect<number>;
  readonly invalidateMetadata: (key: string) => Effect.Effect<void>;
  readonly invalidateAll: Effect.Effect<void>;
  readonly snapshot: Effect.Effect<ExecutableCacheSnapshot>;
}

export class ExecutableCache extends Context.Service<ExecutableCache, ExecutableCacheService>()(
  'browse/ExecutableCache',
) {}

function validatePositiveInt(value: number, name: string): number {
  if (!Number.isFinite(value) || !Number.isInteger(value) || value < 1) {
    throw new RangeError(`ExecutableCache ${name} must be a finite integer >= 1, received ${value}`);
  }
  return value;
}

export function formatExecutableCacheKey(key: ExecutableCacheKey): string {
  return JSON.stringify([key.cacheDir, key.platform, key.version, Boolean(key.strictVersion), key.environment ?? null]);
}

function parseExecutableCacheKey(serializedKey: string): Effect.Effect<ExecutableCacheKey, ExecutableCacheError> {
  return Effect.try({
    try: () => {
      const parsed: unknown = JSON.parse(serializedKey);
      if (
        !Array.isArray(parsed) ||
        parsed.length !== 5 ||
        typeof parsed[0] !== 'string' ||
        typeof parsed[1] !== 'string' ||
        typeof parsed[2] !== 'string' ||
        typeof parsed[3] !== 'boolean' ||
        (parsed[4] !== null && typeof parsed[4] !== 'string')
      ) {
        throw new Error('Malformed executable cache key shape');
      }
      return {
        cacheDir: parsed[0],
        platform: parsed[1],
        version: parsed[2],
        strictVersion: parsed[3],
        ...(parsed[4] !== null ? { environment: parsed[4] } : {}),
      };
    },
    catch: (cause) =>
      new ExecutableCacheError({
        message: `Invalid executable cache key: ${serializedKey}`,
        key: serializedKey,
        cause,
      }),
  });
}

/**
 * Create an isolated Effect ExecutableCache instance with bounded capacity,
 * TTL expiry, single-flight coalescing, immediate failure expiry for safe retry,
 * bounded concurrent distinct lookups, and path / cache-dir invalidation.
 */
export function makeExecutableCache<TMetadata = unknown, E = ExecutableCacheError>(
  config: ExecutableCacheConfig<TMetadata, E>,
): Effect.Effect<ExecutableCacheService<TMetadata, E>> {
  return Effect.gen(function* () {
    const executableCapacity = validatePositiveInt(
      config.executableCapacity ?? DEFAULT_EXECUTABLE_CACHE_CAPACITY,
      'executableCapacity',
    );
    const metadataCapacity = validatePositiveInt(
      config.metadataCapacity ?? DEFAULT_METADATA_CACHE_CAPACITY,
      'metadataCapacity',
    );
    const maxConcurrentLookups = validatePositiveInt(
      config.maxConcurrentLookups ?? DEFAULT_MAX_CONCURRENT_LOOKUPS,
      'maxConcurrentLookups',
    );

    const executableTtl = Duration.fromInputUnsafe(config.executableTtl ?? DEFAULT_EXECUTABLE_CACHE_TTL_MS);
    const metadataTtl = Duration.fromInputUnsafe(config.metadataTtl ?? DEFAULT_METADATA_CACHE_TTL_MS);

    const lookupSemaphore = yield* Semaphore.make(maxConcurrentLookups);

    const executableCache = yield* Cache.makeWith<string, string, E | ExecutableCacheError>(
      (serializedKey) =>
        parseExecutableCacheKey(serializedKey).pipe(
          Effect.flatMap((key) => lookupSemaphore.withPermit(config.resolveExecutable(key))),
        ),
      {
        capacity: executableCapacity,
        timeToLive: (exit) => (Exit.isSuccess(exit) ? executableTtl : Duration.zero),
      },
    );

    const metadataCache = yield* Cache.makeWith<string, TMetadata, E>(
      (key) => lookupSemaphore.withPermit(config.resolveMetadata(key)),
      {
        capacity: metadataCapacity,
        timeToLive: (exit) => (Exit.isSuccess(exit) ? metadataTtl : Duration.zero),
      },
    );

    const getExecutable = (key: ExecutableCacheKey): Effect.Effect<string, E | ExecutableCacheError> =>
      Effect.gen(function* () {
        const serializedKey = formatExecutableCacheKey(key);

        if (config.validateExecutable) {
          const existing = yield* Cache.getSuccess(executableCache, serializedKey);
          if (Option.isSome(existing)) {
            const isValid = yield* config.validateExecutable(existing.value, key);
            if (isValid) {
              return existing.value;
            }
            yield* Cache.invalidate(executableCache, serializedKey);
          }
        }

        // Miss, invalidated stale hit, or in-flight: join single-flight lookup.
        return yield* Cache.get(executableCache, serializedKey);
      });

    const getMetadata = (key: string): Effect.Effect<TMetadata, E> => Cache.get(metadataCache, key);

    const invalidateExecutable = (key: ExecutableCacheKey): Effect.Effect<void> =>
      Cache.invalidate(executableCache, formatExecutableCacheKey(key));

    const invalidatePath = (executablePath: string): Effect.Effect<number> =>
      Effect.gen(function* () {
        const keys = yield* Cache.keys(executableCache);
        let invalidated = 0;
        for (const key of keys) {
          const removed = yield* Cache.invalidateWhen(
            executableCache,
            key,
            (cachedPath) => cachedPath === executablePath,
          );
          if (removed) {
            invalidated += 1;
          }
        }
        return invalidated;
      });

    const invalidateCacheDir = (cacheDir: string): Effect.Effect<number> =>
      Effect.gen(function* () {
        const keys = yield* Cache.keys(executableCache);
        let invalidated = 0;
        for (const key of keys) {
          const parsed = yield* parseExecutableCacheKey(key).pipe(
            Effect.catch((error) =>
              Effect.logWarning('Skipping malformed executable cache key during cache-dir invalidation', {
                keyLength: key.length,
                error: error.cause instanceof Error ? error.cause.name : error._tag,
              }).pipe(Effect.as(undefined)),
            ),
          );
          if (parsed?.cacheDir === cacheDir) {
            yield* Cache.invalidate(executableCache, key);
            invalidated += 1;
          }
        }
        return invalidated;
      });

    const invalidateMetadata = (key: string): Effect.Effect<void> => Cache.invalidate(metadataCache, key);

    const invalidateAll: Effect.Effect<void> = Effect.gen(function* () {
      yield* Cache.invalidateAll(executableCache);
      yield* Cache.invalidateAll(metadataCache);
    });

    const snapshot: Effect.Effect<ExecutableCacheSnapshot> = Effect.gen(function* () {
      const executables = yield* Cache.size(executableCache);
      const metadata = yield* Cache.size(metadataCache);
      return { executables, metadata };
    });

    return {
      getExecutable,
      getMetadata,
      invalidateExecutable,
      invalidatePath,
      invalidateCacheDir,
      invalidateMetadata,
      invalidateAll,
      snapshot,
    };
  });
}

export function executableCacheLayer<TMetadata = unknown, E = ExecutableCacheError>(
  config: ExecutableCacheConfig<TMetadata, E>,
): Layer.Layer<ExecutableCache> {
  return Layer.effect(ExecutableCache, makeExecutableCache(config) as Effect.Effect<ExecutableCacheService>);
}
