import { createHash } from 'node:crypto';

import type {
  PoWorkspaceCache,
  PoWorkspaceCacheConfig,
  PoWorkspaceCacheEntry,
  PoWorkspaceCacheFactory,
  PoWorkspaceCacheKey,
  PoWorkspaceCacheOptions,
  PoWorkspaceCacheValue,
} from '@agimon-ai/po-contract';
import { Effect } from 'effect';

import { WorkspaceCacheError } from '../../dataTypes/WorkspaceCacheError';
import { ensureWorkspaceCacheDirectories } from './paths';
import { WorkspaceCacheStore } from './store';

export {
  computeWorkspaceKey,
  ensureWorkspaceCacheDirectories,
  objectPathForDigest,
  resolveWorkspaceCachePaths,
  type WorkspaceCachePaths,
} from './paths';
export { WorkspaceCacheStore } from './store';

export const DEFAULT_WORKSPACE_CACHE_MAX_BYTES = 256 * 1024 * 1024;
export const DEFAULT_WORKSPACE_CACHE_MAX_OBJECT_BYTES = 8 * 1024 * 1024;
export const DEFAULT_WORKSPACE_CACHE_IDLE_TTL_DAYS = 30;

const GC_TARGET_RATIO = 0.8;
const DAY_MS = 24 * 60 * 60 * 1000;
const STALE_TMP_AGE_MS = 5 * 60 * 1000;
const MAX_CONTENT_TYPE_LENGTH = 128;
const MAX_METADATA_BYTES = 4096;

const KEY_NAMESPACE_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const KEY_FINGERPRINT_RE = /^[0-9a-f]{64}$/;
const CONTENT_TYPE_RE =
  /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+(?:\s*;\s*[a-z0-9!#$&^_.+-]+=(?:[a-z0-9!#$&^_.+-]+|"[^"]*"))*$/i;

const textEncoder = new TextEncoder();

export interface NormalizedWorkspaceCacheConfig {
  readonly maxBytes: number;
  readonly maxObjectBytes: number;
  readonly idleTtlDays: number;
  readonly targetBytes: number;
  readonly idleTtlMs: number;
}

export interface OpenNodeWorkspaceCacheInput {
  readonly poHomeDirectory: string;
  readonly workspaceId: string;
  readonly workspaceRoot?: string;
  readonly config?: PoWorkspaceCacheConfig;
  /** Clock override for deterministic testing. Defaults to Date.now. */
  readonly now?: () => number;
}

interface InFlightComputation {
  readonly controller: AbortController;
  readonly promise: Promise<PoWorkspaceCacheEntry>;
  activeWaiters: number;
}

function normalizeConfig(config?: PoWorkspaceCacheConfig): NormalizedWorkspaceCacheConfig {
  const maxBytes = config?.maxBytes ?? DEFAULT_WORKSPACE_CACHE_MAX_BYTES;
  const maxObjectBytes = config?.maxObjectBytes ?? DEFAULT_WORKSPACE_CACHE_MAX_OBJECT_BYTES;
  const idleTtlDays = config?.idleTtlDays ?? DEFAULT_WORKSPACE_CACHE_IDLE_TTL_DAYS;

  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw new WorkspaceCacheError({
      code: 'invalid_value',
      message: 'Workspace cache maxBytes must be a non-negative integer.',
    });
  }
  if (!Number.isSafeInteger(maxObjectBytes) || maxObjectBytes < 0) {
    throw new WorkspaceCacheError({
      code: 'invalid_value',
      message: 'Workspace cache maxObjectBytes must be a non-negative integer.',
    });
  }
  if (!Number.isSafeInteger(idleTtlDays) || idleTtlDays < 1 || idleTtlDays > 365) {
    throw new WorkspaceCacheError({
      code: 'invalid_value',
      message: 'Workspace cache idleTtlDays must be an integer between 1 and 365.',
    });
  }

  return {
    maxBytes,
    maxObjectBytes: maxBytes === 0 ? 0 : Math.min(maxObjectBytes, maxBytes),
    idleTtlDays,
    targetBytes: Math.floor(maxBytes * GC_TARGET_RATIO),
    idleTtlMs: idleTtlDays * DAY_MS,
  };
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function detachBytes(bytes: Uint8Array): Uint8Array {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
}

function validateKey(key: PoWorkspaceCacheKey): void {
  if (!key || typeof key !== 'object') {
    throw new WorkspaceCacheError({ code: 'invalid_key', message: 'Cache key must be an object.' });
  }
  if (typeof key.namespace !== 'string' || !KEY_NAMESPACE_RE.test(key.namespace)) {
    throw new WorkspaceCacheError({ code: 'invalid_key', message: 'Cache key namespace is invalid.' });
  }
  if (typeof key.version !== 'number' || !Number.isSafeInteger(key.version) || key.version < 1) {
    throw new WorkspaceCacheError({
      code: 'invalid_key',
      message: 'Cache key version must be a positive safe integer.',
    });
  }
  if (typeof key.fingerprint !== 'string' || !KEY_FINGERPRINT_RE.test(key.fingerprint)) {
    throw new WorkspaceCacheError({
      code: 'invalid_key',
      message: 'Cache key fingerprint must be 64-character lowercase hex SHA-256.',
    });
  }
}

function validateValue(value: PoWorkspaceCacheValue): Uint8Array {
  if (!value || typeof value !== 'object') {
    throw new WorkspaceCacheError({ code: 'invalid_value', message: 'Cache value must be an object.' });
  }
  if (!(value.bytes instanceof Uint8Array)) {
    throw new WorkspaceCacheError({ code: 'invalid_value', message: 'Cache value bytes must be a Uint8Array.' });
  }
  if (
    typeof value.contentType !== 'string' ||
    value.contentType.length === 0 ||
    value.contentType.length > MAX_CONTENT_TYPE_LENGTH ||
    !CONTENT_TYPE_RE.test(value.contentType)
  ) {
    throw new WorkspaceCacheError({
      code: 'invalid_value',
      message: 'Cache value contentType must be a valid MIME token.',
    });
  }
  if (value.metadata !== undefined) {
    if (typeof value.metadata !== 'string') {
      throw new WorkspaceCacheError({ code: 'invalid_value', message: 'Cache value metadata must be a string.' });
    }
    if (textEncoder.encode(value.metadata).byteLength > MAX_METADATA_BYTES) {
      throw new WorkspaceCacheError({
        code: 'invalid_value',
        message: 'Cache value metadata exceeds 4096 UTF-8 bytes.',
      });
    }
  }
  return detachBytes(value.bytes);
}

function validatePackageName(packageName: string): string {
  if (typeof packageName !== 'string' || packageName.trim().length === 0) {
    throw new WorkspaceCacheError({
      code: 'invalid_key',
      message: 'Workspace cache caller package name must be a non-empty string.',
    });
  }
  return packageName;
}

function makeAbortError(signal?: AbortSignal): WorkspaceCacheError {
  return new WorkspaceCacheError({
    code: 'aborted',
    message: 'Workspace cache operation was aborted.',
    cause: signal?.reason,
  });
}

function assertNotAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw makeAbortError(signal);
  }
}

function flightKey(packageName: string, key: PoWorkspaceCacheKey): string {
  return `${packageName}\0${key.namespace}\0${key.version}\0${key.fingerprint}`;
}

function buildEntry(
  digest: string,
  bytes: Uint8Array,
  contentType: string,
  metadata: string | undefined,
  hit: boolean,
): PoWorkspaceCacheEntry {
  return {
    digest,
    bytes: detachBytes(bytes),
    contentType,
    byteLength: bytes.byteLength,
    ...(metadata !== undefined ? { metadata } : {}),
    hit,
  };
}

/**
 * Opens a disposable, workspace-scoped, content-addressable cache on the Node host.
 * Returns a factory that projects package-isolated cache handles via `forCaller`.
 */
export async function openNodeWorkspaceCache(input: OpenNodeWorkspaceCacheInput): Promise<PoWorkspaceCacheFactory> {
  const config = normalizeConfig(input.config);
  const now = input.now ?? Date.now;
  const inFlight = new Map<string, InFlightComputation>();

  let store: WorkspaceCacheStore | undefined;
  let closed = false;
  let pendingGc: Promise<void> | undefined;
  // If maintenance cannot reclaim space, stop growing this cache until it reopens.
  // Existing hits remain readable and producers still return their computed bytes.
  let writesPaused = false;
  function pausePersistence(): void {
    writesPaused = true;
  }

  if (config.maxBytes > 0) {
    try {
      const paths = await ensureWorkspaceCacheDirectories(input.poHomeDirectory, input.workspaceId);
      store = await WorkspaceCacheStore.open(paths);
      void store.sweepStaleTempFiles(now(), STALE_TMP_AGE_MS).catch(pausePersistence);
      if (store.totalStoredBytes() > config.maxBytes) {
        scheduleGc();
      }
    } catch {
      // Transiently unavailable storage degrades cleanly to pass-through misses.
      pausePersistence();
      store = undefined;
    }
  }

  function scheduleGc(): void {
    if (closed || !store || store.isClosed || pendingGc) return;
    const activeStore = store;
    pendingGc = activeStore
      .collectGarbage({
        maxBytes: config.maxBytes,
        targetBytes: config.targetBytes,
        idleTtlMs: config.idleTtlMs,
        nowMs: now(),
      })
      .then(() => undefined, pausePersistence)
      .finally(() => {
        pendingGc = undefined;
      });
  }

  function activeStore(): WorkspaceCacheStore | undefined {
    if (closed || !store || store.isClosed) return undefined;
    return store;
  }

  async function readFromStore(
    packageName: string,
    key: PoWorkspaceCacheKey,
  ): Promise<PoWorkspaceCacheEntry | undefined> {
    const s = activeStore();
    if (!s) return undefined;
    let row;
    try {
      row = s.lookupEntry(packageName, key.namespace, key.version, key.fingerprint);
    } catch {
      pausePersistence();
      return undefined;
    }
    if (!row) return undefined;

    const currentNow = now();
    if (currentNow - row.lastAccessedAt > config.idleTtlMs) {
      try {
        const unref = s.deleteEntry(packageName, key.namespace, key.version, key.fingerprint);
        if (unref.length > 0) {
          void s.unlinkObjectDigests(unref).catch(pausePersistence);
        }
      } catch {
        pausePersistence();
      }
      return undefined;
    }

    let bytes: Uint8Array | undefined;
    try {
      bytes = await s.readObjectBytes(row.digest, row.byteLength);
    } catch {
      pausePersistence();
      return undefined;
    }
    if (!bytes) {
      // Self-heal broken index entry on missing or corrupt object file.
      try {
        const unref = s.deleteEntry(packageName, key.namespace, key.version, key.fingerprint);
        if (unref.length > 0) {
          void s.unlinkObjectDigests(unref).catch(pausePersistence);
        }
      } catch {
        pausePersistence();
      }
      return undefined;
    }

    try {
      s.touchEntryAndObject(packageName, key.namespace, key.version, key.fingerprint, row.digest, currentNow);
    } catch {
      // Touch failure should not turn a valid hit into a miss.
      pausePersistence();
    }

    return buildEntry(row.digest, bytes, row.contentType, row.metadata, true);
  }

  async function writeToStore(
    packageName: string,
    key: PoWorkspaceCacheKey,
    digest: string,
    bytes: Uint8Array,
    contentType: string,
    metadata: string | undefined,
  ): Promise<void> {
    const s = activeStore();
    if (!s || writesPaused) return;
    await s.writeObjectAtomic(digest, bytes);
    const unreferenced = s.upsertEntry({
      packageName,
      namespace: key.namespace,
      version: key.version,
      fingerprint: key.fingerprint,
      digest,
      byteLength: bytes.byteLength,
      contentType,
      ...(metadata !== undefined ? { metadata } : {}),
      nowMs: now(),
    });
    if (unreferenced.length > 0) {
      void s.unlinkObjectDigests(unreferenced).catch(pausePersistence);
    }
    if (s.totalStoredBytes() > config.maxBytes) {
      scheduleGc();
    }
  }

  function awaitWithCallerSignal(entry: InFlightComputation, signal?: AbortSignal): Promise<PoWorkspaceCacheEntry> {
    entry.activeWaiters += 1;
    let settled = false;

    const releaseWaiter = () => {
      if (settled) return;
      settled = true;
      entry.activeWaiters -= 1;
    };

    if (!signal) {
      return entry.promise.then(
        (result) => {
          releaseWaiter();
          return buildEntry(result.digest, result.bytes, result.contentType, result.metadata, result.hit);
        },
        (error) => {
          releaseWaiter();
          throw error;
        },
      );
    }

    return Effect.runPromise(
      Effect.callback<PoWorkspaceCacheEntry, unknown>((resume) => {
        const onAbort = () => {
          if (settled) return;
          releaseWaiter();
          if (entry.activeWaiters === 0) {
            entry.controller.abort(signal.reason);
          }
          resume(Effect.fail(makeAbortError(signal)));
        };

        if (signal.aborted) {
          onAbort();
          return;
        }

        signal.addEventListener('abort', onAbort, { once: true });

        entry.promise.then(
          (result) => {
            signal.removeEventListener('abort', onAbort);
            if (settled) return;
            releaseWaiter();
            resume(
              Effect.succeed(buildEntry(result.digest, result.bytes, result.contentType, result.metadata, result.hit)),
            );
          },
          (error) => {
            signal.removeEventListener('abort', onAbort);
            if (settled) return;
            releaseWaiter();
            resume(Effect.fail(error));
          },
        );

        return Effect.sync(() => {
          signal.removeEventListener('abort', onAbort);
        });
      }),
    );
  }

  function createHandle(
    rawPackageName: string,
    isActive?: () => boolean,
    own?: (dispose: () => void) => void,
  ): PoWorkspaceCache {
    const packageName = validatePackageName(rawPackageName);
    let withdrawn = false;
    own?.(() => {
      withdrawn = true;
    });

    const assertActive = () => {
      if (withdrawn || (isActive && !isActive())) {
        throw new WorkspaceCacheError({
          code: 'storage_unavailable',
          message: 'Workspace cache handle has been withdrawn.',
        });
      }
    };

    return {
      abiVersion: 1,

      async get(key: PoWorkspaceCacheKey, options?: PoWorkspaceCacheOptions) {
        assertActive();
        validateKey(key);
        assertNotAborted(options?.signal);
        if (config.maxBytes === 0) return undefined;
        return readFromStore(packageName, key);
      },

      async put(key: PoWorkspaceCacheKey, value: PoWorkspaceCacheValue, options?: PoWorkspaceCacheOptions) {
        assertActive();
        validateKey(key);
        assertNotAborted(options?.signal);
        const bytes = validateValue(value);
        if (config.maxBytes > 0 && bytes.byteLength > config.maxObjectBytes) {
          throw new WorkspaceCacheError({
            code: 'value_too_large',
            message: `Cache value (${bytes.byteLength} bytes) exceeds maxObjectBytes (${config.maxObjectBytes}).`,
          });
        }
        const digest = sha256Hex(bytes);
        if (config.maxBytes > 0 && value.cacheable !== false) {
          try {
            await writeToStore(packageName, key, digest, bytes, value.contentType, value.metadata);
          } catch {
            // Storage failure degrades cleanly: return usable detached bytes with hit: false.
            pausePersistence();
          }
        }
        return buildEntry(digest, bytes, value.contentType, value.metadata, false);
      },

      async getOrCompute(
        key: PoWorkspaceCacheKey,
        produce: (signal: AbortSignal) => Promise<PoWorkspaceCacheValue>,
        options?: PoWorkspaceCacheOptions,
      ) {
        assertActive();
        validateKey(key);
        assertNotAborted(options?.signal);

        if (config.maxBytes > 0) {
          const hit = await readFromStore(packageName, key);
          if (hit) {
            assertNotAborted(options?.signal);
            return hit;
          }
        }

        const fKey = flightKey(packageName, key);
        let existing = inFlight.get(fKey);
        if (!existing || existing.controller.signal.aborted) {
          const controller = new AbortController();
          const promise = (async () => {
            const produced = await produce(controller.signal);
            const bytes = validateValue(produced);
            const digest = sha256Hex(bytes);
            if (config.maxBytes > 0 && produced.cacheable !== false && bytes.byteLength <= config.maxObjectBytes) {
              try {
                await writeToStore(packageName, key, digest, bytes, produced.contentType, produced.metadata);
              } catch {
                // Storage failure never blocks returning computed bytes to callers.
                pausePersistence();
              }
            }
            return buildEntry(digest, bytes, produced.contentType, produced.metadata, false);
          })().finally(() => {
            if (inFlight.get(fKey) === existing) {
              inFlight.delete(fKey);
            }
          });
          // Prevent unhandled rejection if every caller aborts before the producer settles.
          promise.then(undefined, () => undefined);

          existing = { controller, promise, activeWaiters: 0 };
          inFlight.set(fKey, existing);
        }

        return awaitWithCallerSignal(existing, options?.signal);
      },

      async invalidate(key: PoWorkspaceCacheKey, options?: PoWorkspaceCacheOptions) {
        assertActive();
        validateKey(key);
        assertNotAborted(options?.signal);
        const s = activeStore();
        if (!s) return;
        try {
          const unref = s.deleteEntry(packageName, key.namespace, key.version, key.fingerprint);
          if (unref.length > 0) {
            await s.unlinkObjectDigests(unref);
          }
        } catch {
          // Best-effort invalidation when storage is transiently unavailable.
          pausePersistence();
        }
      },
    };
  }

  return {
    forCaller(packageName, isActive, own) {
      return createHandle(packageName, isActive, own);
    },

    async close() {
      if (closed) return;
      closed = true;
      for (const flight of inFlight.values()) {
        flight.controller.abort(new WorkspaceCacheError({ code: 'aborted', message: 'Workspace cache is closing.' }));
      }
      inFlight.clear();
      try {
        await pendingGc;
      } finally {
        store?.close();
      }
    },
  };
}
