import type {
  PoWorkspaceCache,
  PoWorkspaceCacheConfig,
  PoWorkspaceCacheEntry,
  PoWorkspaceCacheFactory,
  PoWorkspaceCacheKey,
  PoWorkspaceCacheOptions,
  PoWorkspaceCacheValue,
} from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';

import { PoWorkspaceCacheError } from '../dataTypes/workspaceCacheErrors';
import type { DoFileStorage } from './doFileSystem';
import { defaultEdgeLogger } from './edgeLogger';
import { r2StreamMetadata, workspaceCacheObjectKey } from './r2Keys';

export const DEFAULT_WORKSPACE_CACHE_MAX_BYTES = 256 * 1024 * 1024;
export const DEFAULT_WORKSPACE_CACHE_MAX_OBJECT_BYTES = 8 * 1024 * 1024;
export const DEFAULT_WORKSPACE_CACHE_IDLE_TTL_DAYS = 30;
export const WORKSPACE_CACHE_GC_TARGET_RATIO = 0.8;
export const WORKSPACE_CACHE_ACCESS_REFRESH_MS = 60_000;
const GC_BATCH_SIZE = 128;
const MAX_CONTENT_TYPE_LENGTH = 128;
const MAX_METADATA_BYTES = 4096;

const NAMESPACE_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/u;
const SHA256_PATTERN = /^[a-f0-9]{64}$/u;
const PACKAGE_NAME_PATTERN = /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/u;
const MIME_PATTERN =
  /^[a-zA-Z0-9!#$&^_.+-]+\/[a-zA-Z0-9!#$&^_.+-]+(\s*;\s*[a-zA-Z0-9!#$&^_.+-]+=[a-zA-Z0-9!#$&^_.+"-]+)*$/u;

const textEncoder = new TextEncoder();

export interface ResolvedWorkspaceCacheLimits {
  readonly maxBytes: number;
  readonly maxObjectBytes: number;
  readonly idleTtlDays: number;
}

export interface WorkspaceCacheIndexRecord {
  readonly digest: string;
  readonly byteLength: number;
  readonly contentType: string;
  readonly metadata?: string;
}

export interface WorkspaceCachePutMeta {
  readonly digest: string;
  readonly byteLength: number;
  readonly contentType: string;
  readonly metadata?: string;
}

export interface WorkspaceCacheRpc {
  cacheGet(
    org: string,
    workspaceId: string,
    packageName: string,
    key: PoWorkspaceCacheKey,
    idleTtlDays?: number,
    now?: number,
  ): Promise<WorkspaceCacheIndexRecord | undefined>;
  cachePut(
    org: string,
    workspaceId: string,
    packageName: string,
    key: PoWorkspaceCacheKey,
    meta: WorkspaceCachePutMeta,
    limits?: PoWorkspaceCacheConfig,
    now?: number,
  ): Promise<{ retiredDigests: string[] }>;
  cacheInvalidate(
    org: string,
    workspaceId: string,
    packageName: string,
    key: PoWorkspaceCacheKey,
  ): Promise<{ retiredDigests: string[] }>;
  cachePruneDigest(
    org: string,
    workspaceId: string,
    packageName: string,
    key: PoWorkspaceCacheKey,
    expectedDigest: string,
  ): Promise<{ retiredDigests: string[] }>;
}

export function resolveWorkspaceCacheLimits(config?: PoWorkspaceCacheConfig): ResolvedWorkspaceCacheLimits {
  const maxBytes = config?.maxBytes ?? DEFAULT_WORKSPACE_CACHE_MAX_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw new PoWorkspaceCacheError({
      code: 'invalid_value',
      message: 'Workspace cache maxBytes must be a non-negative safe integer.',
    });
  }
  const maxObjectBytes = config?.maxObjectBytes ?? DEFAULT_WORKSPACE_CACHE_MAX_OBJECT_BYTES;
  if (!Number.isSafeInteger(maxObjectBytes) || maxObjectBytes < 1024) {
    throw new PoWorkspaceCacheError({
      code: 'invalid_value',
      message: 'Workspace cache maxObjectBytes must be a safe integer >= 1024.',
    });
  }
  if (maxBytes > 0 && maxObjectBytes > maxBytes) {
    throw new PoWorkspaceCacheError({
      code: 'invalid_value',
      message: 'Workspace cache maxObjectBytes cannot exceed maxBytes when caching is enabled.',
    });
  }
  const idleTtlDays = config?.idleTtlDays ?? DEFAULT_WORKSPACE_CACHE_IDLE_TTL_DAYS;
  if (!Number.isSafeInteger(idleTtlDays) || idleTtlDays < 1 || idleTtlDays > 365) {
    throw new PoWorkspaceCacheError({
      code: 'invalid_value',
      message: 'Workspace cache idleTtlDays must be between 1 and 365.',
    });
  }
  return { maxBytes, maxObjectBytes, idleTtlDays };
}

export function validatePackageName(packageName: string): string {
  if (
    typeof packageName !== 'string' ||
    packageName.length === 0 ||
    packageName.length > 214 ||
    !PACKAGE_NAME_PATTERN.test(packageName)
  ) {
    throw new PoWorkspaceCacheError({ code: 'invalid_key', message: 'Invalid workspace cache package name.' });
  }
  return packageName;
}

export function validateCacheKey(key: PoWorkspaceCacheKey): PoWorkspaceCacheKey {
  if (!key || typeof key !== 'object') {
    throw new PoWorkspaceCacheError({ code: 'invalid_key', message: 'Workspace cache key must be an object.' });
  }
  if (typeof key.namespace !== 'string' || !NAMESPACE_PATTERN.test(key.namespace)) {
    throw new PoWorkspaceCacheError({ code: 'invalid_key', message: 'Invalid workspace cache namespace.' });
  }
  if (!Number.isSafeInteger(key.version) || key.version < 1) {
    throw new PoWorkspaceCacheError({
      code: 'invalid_key',
      message: 'Workspace cache version must be a positive safe integer.',
    });
  }
  if (typeof key.fingerprint !== 'string' || !SHA256_PATTERN.test(key.fingerprint)) {
    throw new PoWorkspaceCacheError({
      code: 'invalid_key',
      message: 'Workspace cache fingerprint must be a 64-char lowercase SHA-256 hex string.',
    });
  }
  return {
    namespace: key.namespace,
    version: key.version,
    fingerprint: key.fingerprint,
  };
}

function validateCacheValue(value: PoWorkspaceCacheValue): {
  bytes: Uint8Array;
  contentType: string;
  metadata?: string;
  cacheable: boolean;
} {
  if (!value || typeof value !== 'object') {
    throw new PoWorkspaceCacheError({ code: 'invalid_value', message: 'Workspace cache value must be an object.' });
  }
  if (!(value.bytes instanceof Uint8Array)) {
    throw new PoWorkspaceCacheError({
      code: 'invalid_value',
      message: 'Workspace cache value bytes must be a Uint8Array.',
    });
  }
  if (
    typeof value.contentType !== 'string' ||
    value.contentType.length === 0 ||
    value.contentType.length > MAX_CONTENT_TYPE_LENGTH ||
    !MIME_PATTERN.test(value.contentType)
  ) {
    throw new PoWorkspaceCacheError({ code: 'invalid_value', message: 'Invalid workspace cache contentType.' });
  }
  if (value.metadata !== undefined) {
    if (typeof value.metadata !== 'string' || textEncoder.encode(value.metadata).byteLength > MAX_METADATA_BYTES) {
      throw new PoWorkspaceCacheError({
        code: 'invalid_value',
        message: 'Workspace cache metadata must be a string <= 4096 UTF-8 bytes.',
      });
    }
  }
  if (value.cacheable !== undefined && typeof value.cacheable !== 'boolean') {
    throw new PoWorkspaceCacheError({
      code: 'invalid_value',
      message: 'Workspace cache cacheable flag must be a boolean.',
    });
  }
  // Defensive detached copy so caller mutations cannot corrupt stored or hashed bytes.
  const bytes = new Uint8Array(value.bytes.byteLength);
  bytes.set(value.bytes);
  return {
    bytes,
    contentType: value.contentType,
    ...(value.metadata !== undefined ? { metadata: value.metadata } : {}),
    cacheable: value.cacheable ?? true,
  };
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', copy));
  let hex = '';
  for (let i = 0; i < digest.length; i++) {
    hex += digest[i].toString(16).padStart(2, '0');
  }
  return hex;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new PoWorkspaceCacheError({
      code: 'aborted',
      message: 'Workspace cache operation aborted.',
      cause: signal.reason,
    });
  }
}

/** SQLite-backed workspace cache index stored inside `PoWorkspaceObject`. */
export class WorkspaceCacheIndex {
  constructor(private readonly storage: DoFileStorage) {
    const { sql } = storage;
    sql.exec(
      'CREATE TABLE IF NOT EXISTS ws_cache_objects (' +
        'digest TEXT PRIMARY KEY,' +
        'byte_length INTEGER NOT NULL CHECK(byte_length >= 0),' +
        'content_type TEXT NOT NULL,' +
        'ref_count INTEGER NOT NULL CHECK(ref_count >= 0),' +
        'created_at INTEGER NOT NULL,' +
        'last_accessed_at INTEGER NOT NULL' +
        ')',
    );
    sql.exec(
      'CREATE TABLE IF NOT EXISTS ws_cache_entries (' +
        'package_name TEXT NOT NULL,' +
        'namespace TEXT NOT NULL,' +
        'version INTEGER NOT NULL,' +
        'fingerprint TEXT NOT NULL,' +
        'digest TEXT NOT NULL REFERENCES ws_cache_objects(digest),' +
        'content_type TEXT NOT NULL,' +
        'metadata TEXT,' +
        'created_at INTEGER NOT NULL,' +
        'last_accessed_at INTEGER NOT NULL,' +
        'PRIMARY KEY (package_name, namespace, version, fingerprint)' +
        ')',
    );
    sql.exec('CREATE INDEX IF NOT EXISTS idx_ws_cache_entries_lru ON ws_cache_entries(last_accessed_at)');
    sql.exec('CREATE INDEX IF NOT EXISTS idx_ws_cache_objects_gc ON ws_cache_objects(ref_count, last_accessed_at)');
  }

  get(
    packageName: string,
    key: PoWorkspaceCacheKey,
    idleTtlDays = DEFAULT_WORKSPACE_CACHE_IDLE_TTL_DAYS,
    now = Date.now(),
  ): WorkspaceCacheIndexRecord | undefined {
    const pkg = validatePackageName(packageName);
    const k = validateCacheKey(key);
    const { sql } = this.storage;
    const row = sql
      .exec(
        'SELECT e.digest, o.byte_length, e.content_type, e.metadata, e.last_accessed_at ' +
          'FROM ws_cache_entries e JOIN ws_cache_objects o ON o.digest = e.digest ' +
          'WHERE e.package_name=? AND e.namespace=? AND e.version=? AND e.fingerprint=?',
        pkg,
        k.namespace,
        k.version,
        k.fingerprint,
      )
      .toArray()[0] as
      | {
          digest: string;
          byte_length: number;
          content_type: string;
          metadata: string | null;
          last_accessed_at: number;
        }
      | undefined;
    if (!row) return undefined;
    const cutoff = now - idleTtlDays * 86_400_000;
    if (Number(row.last_accessed_at) < cutoff) {
      return undefined;
    }
    if (now - Number(row.last_accessed_at) >= WORKSPACE_CACHE_ACCESS_REFRESH_MS) {
      this.storage.transactionSync(() => {
        sql.exec(
          'UPDATE ws_cache_entries SET last_accessed_at=? WHERE package_name=? AND namespace=? AND version=? AND fingerprint=?',
          now,
          pkg,
          k.namespace,
          k.version,
          k.fingerprint,
        );
        sql.exec('UPDATE ws_cache_objects SET last_accessed_at=? WHERE digest=?', now, row.digest);
      });
    }
    return {
      digest: row.digest,
      byteLength: Number(row.byte_length),
      contentType: row.content_type,
      ...(row.metadata !== null ? { metadata: row.metadata } : {}),
    };
  }

  put(
    packageName: string,
    key: PoWorkspaceCacheKey,
    meta: WorkspaceCachePutMeta,
    limits?: PoWorkspaceCacheConfig,
    now = Date.now(),
  ): string[] {
    const pkg = validatePackageName(packageName);
    const k = validateCacheKey(key);
    const resolved = resolveWorkspaceCacheLimits(limits);
    if (!SHA256_PATTERN.test(meta.digest)) {
      throw new PoWorkspaceCacheError({ code: 'invalid_value', message: 'Invalid workspace cache digest.' });
    }
    if (!Number.isSafeInteger(meta.byteLength) || meta.byteLength < 0) {
      throw new PoWorkspaceCacheError({ code: 'invalid_value', message: 'Invalid workspace cache byteLength.' });
    }
    if (
      typeof meta.contentType !== 'string' ||
      meta.contentType.length === 0 ||
      meta.contentType.length > MAX_CONTENT_TYPE_LENGTH ||
      !MIME_PATTERN.test(meta.contentType)
    ) {
      throw new PoWorkspaceCacheError({ code: 'invalid_value', message: 'Invalid workspace cache contentType.' });
    }
    if (resolved.maxBytes === 0) return [];
    if (meta.byteLength > resolved.maxObjectBytes) {
      throw new PoWorkspaceCacheError({
        code: 'value_too_large',
        message: 'Workspace cache entry exceeds maxObjectBytes.',
      });
    }

    const { sql } = this.storage;
    return this.storage.transactionSync(() => {
      const existing = sql
        .exec(
          'SELECT digest FROM ws_cache_entries WHERE package_name=? AND namespace=? AND version=? AND fingerprint=?',
          pkg,
          k.namespace,
          k.version,
          k.fingerprint,
        )
        .toArray()[0] as { digest: string } | undefined;

      if (existing && existing.digest === meta.digest) {
        sql.exec(
          'UPDATE ws_cache_entries SET content_type=?, metadata=?, last_accessed_at=? WHERE package_name=? AND namespace=? AND version=? AND fingerprint=?',
          meta.contentType,
          meta.metadata ?? null,
          now,
          pkg,
          k.namespace,
          k.version,
          k.fingerprint,
        );
        sql.exec('UPDATE ws_cache_objects SET last_accessed_at=? WHERE digest=?', now, meta.digest);
      } else {
        sql.exec(
          'INSERT INTO ws_cache_objects(digest, byte_length, content_type, ref_count, created_at, last_accessed_at) ' +
            'VALUES (?, ?, ?, 1, ?, ?) ' +
            'ON CONFLICT(digest) DO UPDATE SET ref_count=ref_count+1, last_accessed_at=excluded.last_accessed_at',
          meta.digest,
          meta.byteLength,
          meta.contentType,
          now,
          now,
        );
        if (existing) {
          sql.exec('UPDATE ws_cache_objects SET ref_count=MAX(0, ref_count-1) WHERE digest=?', existing.digest);
          sql.exec(
            'UPDATE ws_cache_entries SET digest=?, content_type=?, metadata=?, last_accessed_at=? WHERE package_name=? AND namespace=? AND version=? AND fingerprint=?',
            meta.digest,
            meta.contentType,
            meta.metadata ?? null,
            now,
            pkg,
            k.namespace,
            k.version,
            k.fingerprint,
          );
        } else {
          sql.exec(
            'INSERT INTO ws_cache_entries(package_name, namespace, version, fingerprint, digest, content_type, metadata, created_at, last_accessed_at) ' +
              'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
            pkg,
            k.namespace,
            k.version,
            k.fingerprint,
            meta.digest,
            meta.contentType,
            meta.metadata ?? null,
            now,
            now,
          );
        }
      }

      return this.#evictLocked(resolved, now);
    });
  }

  invalidate(packageName: string, key: PoWorkspaceCacheKey): string[] {
    const pkg = validatePackageName(packageName);
    const k = validateCacheKey(key);
    const { sql } = this.storage;
    return this.storage.transactionSync(() => {
      const removed = sql
        .exec(
          'DELETE FROM ws_cache_entries WHERE package_name=? AND namespace=? AND version=? AND fingerprint=? RETURNING digest',
          pkg,
          k.namespace,
          k.version,
          k.fingerprint,
        )
        .toArray() as { digest: string }[];
      if (!removed.length) return [];
      for (const row of removed) {
        sql.exec('UPDATE ws_cache_objects SET ref_count=MAX(0, ref_count-1) WHERE digest=?', row.digest);
      }
      return this.#collectRetiredObjectsLocked();
    });
  }

  pruneDigest(packageName: string, key: PoWorkspaceCacheKey, expectedDigest: string): string[] {
    const pkg = validatePackageName(packageName);
    const k = validateCacheKey(key);
    if (!SHA256_PATTERN.test(expectedDigest)) return [];
    const { sql } = this.storage;
    return this.storage.transactionSync(() => {
      const removed = sql
        .exec(
          'DELETE FROM ws_cache_entries WHERE package_name=? AND namespace=? AND version=? AND fingerprint=? AND digest=? RETURNING digest',
          pkg,
          k.namespace,
          k.version,
          k.fingerprint,
          expectedDigest,
        )
        .toArray() as { digest: string }[];
      if (!removed.length) return [];
      sql.exec('UPDATE ws_cache_objects SET ref_count=MAX(0, ref_count-1) WHERE digest=?', expectedDigest);
      return this.#collectRetiredObjectsLocked();
    });
  }

  purge(): void {
    this.storage.sql.exec('DELETE FROM ws_cache_entries');
    this.storage.sql.exec('DELETE FROM ws_cache_objects');
  }

  #totalBytesLocked(): number {
    const row = this.storage.sql
      .exec('SELECT COALESCE(SUM(byte_length), 0) AS total FROM ws_cache_objects WHERE ref_count > 0')
      .toArray()[0] as { total: number | null } | undefined;
    return Number(row?.total ?? 0);
  }

  #evictLocked(limits: ResolvedWorkspaceCacheLimits, now: number): string[] {
    const { sql } = this.storage;
    const cutoff = now - limits.idleTtlDays * 86_400_000;
    const maxBatches = 16;
    // 1. Delete TTL-expired entries in bounded batches.
    for (let batch = 0; batch < maxBatches; batch++) {
      const expired = sql
        .exec(
          'SELECT package_name, namespace, version, fingerprint, digest FROM ws_cache_entries WHERE last_accessed_at < ? LIMIT ?',
          cutoff,
          GC_BATCH_SIZE,
        )
        .toArray() as {
        package_name: string;
        namespace: string;
        version: number;
        fingerprint: string;
        digest: string;
      }[];
      if (!expired.length) break;
      for (const row of expired) {
        sql.exec(
          'DELETE FROM ws_cache_entries WHERE package_name=? AND namespace=? AND version=? AND fingerprint=?',
          row.package_name,
          row.namespace,
          row.version,
          row.fingerprint,
        );
        sql.exec('UPDATE ws_cache_objects SET ref_count=MAX(0, ref_count-1) WHERE digest=?', row.digest);
      }
    }

    // 2. If still above maxBytes, evict oldest LRU entries down to 80% target, stopping immediately at target.
    if (this.#totalBytesLocked() > limits.maxBytes) {
      const targetBytes = Math.floor(limits.maxBytes * WORKSPACE_CACHE_GC_TARGET_RATIO);
      for (let batch = 0; batch < maxBatches && this.#totalBytesLocked() > targetBytes; batch++) {
        const victims = sql
          .exec(
            'SELECT package_name, namespace, version, fingerprint, digest FROM ws_cache_entries ORDER BY last_accessed_at ASC LIMIT ?',
            GC_BATCH_SIZE,
          )
          .toArray() as {
          package_name: string;
          namespace: string;
          version: number;
          fingerprint: string;
          digest: string;
        }[];
        if (!victims.length) break;
        for (const row of victims) {
          if (this.#totalBytesLocked() <= targetBytes) break;
          sql.exec(
            'DELETE FROM ws_cache_entries WHERE package_name=? AND namespace=? AND version=? AND fingerprint=?',
            row.package_name,
            row.namespace,
            row.version,
            row.fingerprint,
          );
          sql.exec('UPDATE ws_cache_objects SET ref_count=MAX(0, ref_count-1) WHERE digest=?', row.digest);
        }
      }
    }

    return this.#collectRetiredObjectsLocked();
  }

  #collectRetiredObjectsLocked(): string[] {
    const { sql } = this.storage;
    const retired = sql.exec('SELECT digest FROM ws_cache_objects WHERE ref_count <= 0').toArray() as {
      digest: string;
    }[];
    if (!retired.length) return [];
    sql.exec('DELETE FROM ws_cache_objects WHERE ref_count <= 0');
    return retired.map((row) => row.digest);
  }
}

export interface CloudflareWorkspaceCacheOptions {
  readonly org: string;
  readonly workspaceId: string;
  readonly bucket: R2Bucket | undefined;
  readonly workspace: () => WorkspaceCacheRpc;
  readonly config?: PoWorkspaceCacheConfig;
  readonly now?: () => number;
}

interface InFlightFlight {
  readonly controller: AbortController;
  readonly promise: Promise<PoWorkspaceCacheEntry>;
  waiters: number;
}

function detachEntry(entry: PoWorkspaceCacheEntry, hit: boolean): PoWorkspaceCacheEntry {
  const bytes = new Uint8Array(entry.bytes.byteLength);
  bytes.set(entry.bytes);
  return {
    digest: entry.digest,
    bytes,
    contentType: entry.contentType,
    byteLength: entry.byteLength,
    ...(entry.metadata !== undefined ? { metadata: entry.metadata } : {}),
    hit,
  };
}

/**
 * Host-owned workspace cache factory backed by `PoWorkspaceObject` SQLite metadata and
 * dedicated disposable R2 objects under `v2/orgs/<org>/workspaces/<workspace>/cache/v1/`.
 */
export function createCloudflareWorkspaceCacheFactory(
  options: CloudflareWorkspaceCacheOptions,
): PoWorkspaceCacheFactory {
  const limits = resolveWorkspaceCacheLimits(options.config);
  const now = options.now ?? (() => Date.now());
  const inFlight = new Map<string, InFlightFlight>();
  let closed = false;

  const isDisabled = () => closed || limits.maxBytes === 0 || !options.bucket;

  const readStored = async (
    pkg: string,
    key: PoWorkspaceCacheKey,
    signal?: AbortSignal,
  ): Promise<PoWorkspaceCacheEntry | undefined> => {
    if (isDisabled()) return undefined;
    throwIfAborted(signal);
    const meta = await options
      .workspace()
      .cacheGet(options.org, options.workspaceId, pkg, key, limits.idleTtlDays, now());
    if (!meta) return undefined;
    throwIfAborted(signal);
    const r2Key = workspaceCacheObjectKey(options.org, options.workspaceId, meta.digest);
    const object = await options.bucket!.get(r2Key);
    if (!object) {
      await options
        .workspace()
        .cachePruneDigest(options.org, options.workspaceId, pkg, key, meta.digest)
        .catch((error: unknown) => {
          defaultEdgeLogger.warn(`[po-workspace-cache] stale digest prune failed: ${String(error)}`);
        });
      return undefined;
    }
    const buf = await object.arrayBuffer();
    if (buf.byteLength !== meta.byteLength) {
      await options
        .workspace()
        .cachePruneDigest(options.org, options.workspaceId, pkg, key, meta.digest)
        .catch((error: unknown) => {
          defaultEdgeLogger.warn(`[po-workspace-cache] corrupt digest prune failed: ${String(error)}`);
        });
      return undefined;
    }
    const bytes = new Uint8Array(buf.byteLength);
    bytes.set(new Uint8Array(buf));
    if ((await sha256Hex(bytes)) !== meta.digest) {
      await options
        .workspace()
        .cachePruneDigest(options.org, options.workspaceId, pkg, key, meta.digest)
        .catch((error: unknown) => {
          defaultEdgeLogger.warn(`[po-workspace-cache] digest mismatch prune failed: ${String(error)}`);
        });
      return undefined;
    }
    return {
      digest: meta.digest,
      bytes,
      contentType: meta.contentType,
      byteLength: bytes.byteLength,
      ...(meta.metadata !== undefined ? { metadata: meta.metadata } : {}),
      hit: true,
    };
  };

  const writeStored = async (
    pkg: string,
    key: PoWorkspaceCacheKey,
    validated: ReturnType<typeof validateCacheValue>,
    signal?: AbortSignal,
  ): Promise<PoWorkspaceCacheEntry> => {
    throwIfAborted(signal);
    const digest = await sha256Hex(validated.bytes);
    const entryBase: PoWorkspaceCacheEntry = {
      digest,
      bytes: validated.bytes,
      contentType: validated.contentType,
      byteLength: validated.bytes.byteLength,
      ...(validated.metadata !== undefined ? { metadata: validated.metadata } : {}),
      hit: false,
    };
    if (!validated.cacheable || isDisabled()) {
      return detachEntry(entryBase, false);
    }
    if (validated.bytes.byteLength > limits.maxObjectBytes) {
      throw new PoWorkspaceCacheError({
        code: 'value_too_large',
        message: 'Workspace cache entry exceeds maxObjectBytes.',
      });
    }
    const r2Key = workspaceCacheObjectKey(options.org, options.workspaceId, digest);
    const customMetadata = r2StreamMetadata(r2Key, digest);
    await options.bucket!.put(r2Key, validated.bytes, {
      httpMetadata: { contentType: validated.contentType },
      ...(customMetadata ? { customMetadata } : {}),
    });
    await options.workspace().cachePut(
      options.org,
      options.workspaceId,
      pkg,
      key,
      {
        digest,
        byteLength: validated.bytes.byteLength,
        contentType: validated.contentType,
        ...(validated.metadata !== undefined ? { metadata: validated.metadata } : {}),
      },
      limits,
      now(),
    );
    return detachEntry(entryBase, false);
  };

  return {
    forCaller(packageName: string, isActive: () => boolean, own: (dispose: () => void) => void): PoWorkspaceCache {
      const pkg = validatePackageName(packageName);
      let handleActive = true;
      own(() => {
        handleActive = false;
      });

      const ensureActive = () => {
        if (closed || !handleActive || !isActive()) {
          throw new PoWorkspaceCacheError({
            code: 'storage_unavailable',
            message: 'Workspace cache handle is no longer active.',
          });
        }
      };

      const flightKey = (k: PoWorkspaceCacheKey) => `${pkg}\0${k.namespace}\0${k.version}\0${k.fingerprint}`;

      return {
        abiVersion: 1,

        async get(key: PoWorkspaceCacheKey, callOptions?: PoWorkspaceCacheOptions) {
          ensureActive();
          const k = validateCacheKey(key);
          throwIfAborted(callOptions?.signal);
          try {
            return await readStored(pkg, k, callOptions?.signal);
          } catch (error) {
            if (error instanceof PoWorkspaceCacheError && error.code === 'aborted') throw error;
            return undefined;
          }
        },

        async put(key: PoWorkspaceCacheKey, value: PoWorkspaceCacheValue, callOptions?: PoWorkspaceCacheOptions) {
          ensureActive();
          const k = validateCacheKey(key);
          const validated = validateCacheValue(value);
          throwIfAborted(callOptions?.signal);
          try {
            return await writeStored(pkg, k, validated, callOptions?.signal);
          } catch (error) {
            if (error instanceof PoWorkspaceCacheError) throw error;
            const digest = await sha256Hex(validated.bytes);
            return {
              digest,
              bytes: validated.bytes,
              contentType: validated.contentType,
              byteLength: validated.bytes.byteLength,
              ...(validated.metadata !== undefined ? { metadata: validated.metadata } : {}),
              hit: false,
            };
          }
        },

        async getOrCompute(
          key: PoWorkspaceCacheKey,
          produce: (signal: AbortSignal) => Promise<PoWorkspaceCacheValue>,
          callOptions?: PoWorkspaceCacheOptions,
        ) {
          ensureActive();
          const k = validateCacheKey(key);
          const callerSignal = callOptions?.signal;
          throwIfAborted(callerSignal);

          try {
            const cached = await readStored(pkg, k, callerSignal);
            if (cached) return cached;
          } catch (error) {
            if (error instanceof PoWorkspaceCacheError && error.code === 'aborted') throw error;
          }

          const fKey = flightKey(k);
          let flight = inFlight.get(fKey);
          if (!flight) {
            const controller = new AbortController();
            const promise = (async (): Promise<PoWorkspaceCacheEntry> => {
              const produced = await produce(controller.signal);
              const validated = validateCacheValue(produced);
              if (validated.cacheable && !isDisabled() && validated.bytes.byteLength <= limits.maxObjectBytes) {
                try {
                  return await writeStored(pkg, k, validated, controller.signal);
                } catch (error) {
                  if (error instanceof PoWorkspaceCacheError && error.code === 'aborted') throw error;
                }
              }
              const digest = await sha256Hex(validated.bytes);
              return {
                digest,
                bytes: validated.bytes,
                contentType: validated.contentType,
                byteLength: validated.bytes.byteLength,
                ...(validated.metadata !== undefined ? { metadata: validated.metadata } : {}),
                hit: false,
              };
            })();
            flight = { controller, promise, waiters: 0 };
            inFlight.set(fKey, flight);
            const clearFlight = () => {
              if (inFlight.get(fKey) === flight) {
                inFlight.delete(fKey);
              }
            };
            promise.then(clearFlight, clearFlight);
          }

          const activeFlight = flight;
          activeFlight.waiters += 1;

          return await Effect.runPromise(
            Effect.callback<PoWorkspaceCacheEntry, unknown>((resume) => {
              let settled = false;
              const cleanup = () => {
                callerSignal?.removeEventListener('abort', onAbort);
              };
              const onAbort = () => {
                if (settled) return;
                settled = true;
                cleanup();
                activeFlight.waiters -= 1;
                if (activeFlight.waiters <= 0) {
                  activeFlight.controller.abort(callerSignal?.reason);
                }
                resume(
                  Effect.fail(
                    new PoWorkspaceCacheError({
                      code: 'aborted',
                      message: 'Workspace cache operation aborted.',
                      cause: callerSignal?.reason,
                    }),
                  ),
                );
              };
              callerSignal?.addEventListener('abort', onAbort, { once: true });
              activeFlight.promise.then(
                (entry) => {
                  if (settled) return;
                  settled = true;
                  cleanup();
                  activeFlight.waiters -= 1;
                  resume(Effect.succeed(detachEntry(entry, false)));
                },
                (error) => {
                  if (settled) return;
                  settled = true;
                  cleanup();
                  activeFlight.waiters -= 1;
                  resume(Effect.fail(error));
                },
              );
              return Effect.sync(cleanup);
            }),
          );
        },

        async invalidate(key: PoWorkspaceCacheKey, callOptions?: PoWorkspaceCacheOptions) {
          ensureActive();
          const k = validateCacheKey(key);
          throwIfAborted(callOptions?.signal);
          if (isDisabled()) return;
          try {
            await options.workspace().cacheInvalidate(options.org, options.workspaceId, pkg, k);
          } catch (error) {
            if (error instanceof PoWorkspaceCacheError && error.code === 'aborted') throw error;
          }
        },
      };
    },

    async close(): Promise<void> {
      closed = true;
      for (const flight of inFlight.values()) {
        flight.controller.abort(new Error('Workspace cache factory closed.'));
      }
      inFlight.clear();
    },
  };
}
