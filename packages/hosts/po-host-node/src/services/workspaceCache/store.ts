import { createHash, randomUUID } from 'node:crypto';
import { readdir, readFile, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';

import {
  assertIndexSidecarsSafe,
  assertOwnedNoSymlinkDirectory,
  assertRegularNoSymlinkFile,
  ensureObjectShardDir,
  isDigestHex,
  verifyExistingObjectShards,
  type WorkspaceCachePaths,
} from './paths';

const BUSY_TIMEOUT_MS = 5_000;
const DEFAULT_GC_BATCH_SIZE = 50;
const DEFAULT_STALE_TMP_AGE_MS = 5 * 60 * 1000;
const SHARD_DIR_RE = /^[0-9a-f]{2}$/;

export interface StoredEntryRow {
  readonly packageName: string;
  readonly namespace: string;
  readonly version: number;
  readonly fingerprint: string;
  readonly digest: string;
  readonly byteLength: number;
  readonly contentType: string;
  readonly metadata?: string;
  readonly createdAt: number;
  readonly lastAccessedAt: number;
}

export interface UpsertEntryInput {
  readonly packageName: string;
  readonly namespace: string;
  readonly version: number;
  readonly fingerprint: string;
  readonly digest: string;
  readonly byteLength: number;
  readonly contentType: string;
  readonly metadata?: string;
  readonly nowMs: number;
}

export interface GarbageCollectionOptions {
  readonly maxBytes: number;
  readonly targetBytes: number;
  readonly idleTtlMs: number;
  readonly nowMs: number;
  readonly batchSize?: number;
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS objects (
  digest TEXT PRIMARY KEY,
  byte_length INTEGER NOT NULL,
  content_type TEXT NOT NULL,
  ref_count INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  last_accessed_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS entries (
  package_name TEXT NOT NULL,
  namespace TEXT NOT NULL,
  version INTEGER NOT NULL,
  fingerprint TEXT NOT NULL,
  digest TEXT NOT NULL REFERENCES objects(digest),
  content_type TEXT NOT NULL,
  metadata TEXT,
  created_at INTEGER NOT NULL,
  last_accessed_at INTEGER NOT NULL,
  PRIMARY KEY (package_name, namespace, version, fingerprint)
);

CREATE INDEX IF NOT EXISTS idx_entries_last_accessed
  ON entries(last_accessed_at);

CREATE INDEX IF NOT EXISTS idx_objects_gc
  ON objects(ref_count, last_accessed_at);
`;

function isErrno(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code;
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function isSqliteCorruptionError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const msg = error.message.toLowerCase();
  if (
    msg.includes('database disk image is malformed') ||
    msg.includes('file is not a database') ||
    msg.includes('sqlite_corrupt') ||
    msg.includes('sqlite_notadb') ||
    msg.includes('quick_check failed')
  ) {
    return true;
  }
  if ('errcode' in error) {
    const code = Number(error.errcode);
    // SQLITE_CORRUPT = 11, SQLITE_NOTADB = 26
    if (code === 11 || code === 26) return true;
  }
  return false;
}

function openAndInitDb(indexPath: string): DatabaseSync {
  const db = new DatabaseSync(indexPath);
  try {
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS};`);
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA foreign_keys = ON;');
    const check = db.prepare('PRAGMA quick_check(1)').get() as { quick_check?: string } | undefined;
    if (!check || check.quick_check !== 'ok') {
      throw new Error('SQLite quick_check failed for workspace cache index.');
    }
    db.exec(SCHEMA_SQL);
    return db;
  } catch (error) {
    try {
      db.close();
    } catch (closeError) {
      throw new AggregateError([error, closeError], 'Failed to initialize and close workspace cache index.');
    }
    throw error;
  }
}

async function unlinkIfPresent(filePath: string): Promise<void> {
  try {
    await unlink(filePath);
  } catch (error) {
    if (!isErrno(error, 'ENOENT')) throw error;
  }
}

async function removeSqliteFiles(indexPath: string): Promise<void> {
  await Promise.all([
    unlinkIfPresent(indexPath),
    unlinkIfPresent(`${indexPath}-wal`),
    unlinkIfPresent(`${indexPath}-shm`),
  ]);
}

function runTransaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    if (db.isTransaction) {
      try {
        db.exec('ROLLBACK');
      } catch (rollbackError) {
        throw new AggregateError([error, rollbackError], 'Workspace cache transaction and rollback failed.');
      }
    }
    throw error;
  }
}

/**
 * Disposable SQLite index + two-level sharded SHA-256 object store for a single workspace.
 * Kept strictly separate from authoritative po.sqlite (po-db).
 */
export class WorkspaceCacheStore {
  private db: DatabaseSync;
  private closed = false;
  readonly paths: WorkspaceCachePaths;

  private constructor(paths: WorkspaceCachePaths, db: DatabaseSync) {
    this.paths = paths;
    this.db = db;
  }

  static async open(paths: WorkspaceCachePaths): Promise<WorkspaceCacheStore> {
    await assertOwnedNoSymlinkDirectory(paths.rootDir);
    await assertIndexSidecarsSafe(paths.indexPath);
    let recovered = false;
    let db: DatabaseSync;
    try {
      db = openAndInitDb(paths.indexPath);
    } catch (error) {
      if (!isSqliteCorruptionError(error)) throw error;
      await assertIndexSidecarsSafe(paths.indexPath);
      await removeSqliteFiles(paths.indexPath);
      db = openAndInitDb(paths.indexPath);
      recovered = true;
    }
    const store = new WorkspaceCacheStore(paths, db);
    if (recovered) {
      try {
        await store.sweepUnreferencedObjects();
      } catch (error) {
        store.close();
        throw error;
      }
    }
    return store;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  private assertOpen(): DatabaseSync {
    if (this.closed) {
      throw new Error('Workspace cache store is closed.');
    }
    return this.db;
  }

  lookupEntry(
    packageName: string,
    namespace: string,
    version: number,
    fingerprint: string,
  ): StoredEntryRow | undefined {
    const db = this.assertOpen();
    const row = db
      .prepare(
        `SELECT e.package_name, e.namespace, e.version, e.fingerprint, e.digest,
                e.content_type, e.metadata, e.created_at, e.last_accessed_at,
                o.byte_length
         FROM entries e
         JOIN objects o ON o.digest = e.digest
         WHERE e.package_name = ? AND e.namespace = ? AND e.version = ? AND e.fingerprint = ?`,
      )
      .get(packageName, namespace, version, fingerprint) as
      | {
          package_name: string;
          namespace: string;
          version: number;
          fingerprint: string;
          digest: string;
          metadata: string | null;
          created_at: number;
          last_accessed_at: number;
          byte_length: number;
          content_type: string;
        }
      | undefined;
    if (!row) return undefined;
    return {
      packageName: row.package_name,
      namespace: row.namespace,
      version: row.version,
      fingerprint: row.fingerprint,
      digest: row.digest,
      byteLength: row.byte_length,
      contentType: row.content_type,
      ...(row.metadata !== null ? { metadata: row.metadata } : {}),
      createdAt: row.created_at,
      lastAccessedAt: row.last_accessed_at,
    };
  }

  touchEntryAndObject(
    packageName: string,
    namespace: string,
    version: number,
    fingerprint: string,
    digest: string,
    nowMs: number,
  ): void {
    const db = this.assertOpen();
    runTransaction(db, () => {
      db.prepare(
        `UPDATE entries SET last_accessed_at = ?
         WHERE package_name = ? AND namespace = ? AND version = ? AND fingerprint = ?`,
      ).run(nowMs, packageName, namespace, version, fingerprint);
      db.prepare(`UPDATE objects SET last_accessed_at = ? WHERE digest = ?`).run(nowMs, digest);
    });
  }

  /**
   * Reads an object file, checking containment, non-symlink regularity, expected byte length,
   * and SHA-256 digest. Returns undefined if missing or corrupt.
   */
  async readObjectBytes(digest: string, expectedByteLength: number): Promise<Uint8Array | undefined> {
    this.assertOpen();
    if (!isDigestHex(digest)) return undefined;
    const filePath = await verifyExistingObjectShards(this.paths.objectsDir, digest);
    if (!filePath) return undefined;
    const info = await assertRegularNoSymlinkFile(filePath);
    if (!info || info.size !== expectedByteLength) return undefined;
    let buf: Buffer;
    try {
      buf = await readFile(filePath);
    } catch (error) {
      if (isErrno(error, 'ENOENT')) return undefined;
      throw error;
    }
    if (buf.byteLength !== expectedByteLength) return undefined;
    if (sha256Hex(buf) !== digest) return undefined;
    return Uint8Array.from(buf);
  }

  /**
   * Writes immutable content-addressed bytes via a mode-0600 temp file and atomic rename.
   * Deduplicates when a valid object already exists at the destination path.
   */
  async writeObjectAtomic(digest: string, bytes: Uint8Array): Promise<void> {
    this.assertOpen();
    const destPath = await ensureObjectShardDir(this.paths.objectsDir, digest);
    const tmpPath = path.join(this.paths.tmpDir, `${randomUUID()}.tmp`);
    await writeFile(tmpPath, bytes, { mode: 0o600, flag: 'wx' });
    try {
      const existing = await assertRegularNoSymlinkFile(destPath);
      if (existing && existing.size === bytes.byteLength) {
        try {
          const existingBytes = await readFile(destPath);
          if (existingBytes.byteLength === bytes.byteLength && sha256Hex(existingBytes) === digest) {
            await unlinkIfPresent(tmpPath);
            return;
          }
        } catch (error) {
          if (!isErrno(error, 'ENOENT')) throw error;
        }
      }
      await rename(tmpPath, destPath);
    } catch (error) {
      try {
        await unlinkIfPresent(tmpPath);
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], 'Workspace cache write and temp cleanup failed.');
      }
      throw error;
    }
  }

  upsertEntry(input: UpsertEntryInput): string[] {
    const db = this.assertOpen();
    return runTransaction(db, () => {
      const unreferenced: string[] = [];
      const existing = db
        .prepare(
          `SELECT digest FROM entries
           WHERE package_name = ? AND namespace = ? AND version = ? AND fingerprint = ?`,
        )
        .get(input.packageName, input.namespace, input.version, input.fingerprint) as { digest: string } | undefined;

      const sameDigest = existing?.digest === input.digest;

      // Step 1: Ensure the target object row exists before pointing the entry at it (FK safety).
      if (sameDigest) {
        db.prepare(`UPDATE objects SET last_accessed_at = ? WHERE digest = ?`).run(input.nowMs, input.digest);
      } else {
        db.prepare(
          `INSERT INTO objects (digest, byte_length, content_type, ref_count, created_at, last_accessed_at)
           VALUES (?, ?, ?, 1, ?, ?)
           ON CONFLICT(digest) DO UPDATE SET
             ref_count = ref_count + 1,
             last_accessed_at = excluded.last_accessed_at`,
        ).run(input.digest, input.byteLength, input.contentType, input.nowMs, input.nowMs);
      }

      // Step 2: Upsert the entry with its own content_type so packages cannot overwrite each other's MIME type.
      db.prepare(
        `INSERT INTO entries (
           package_name, namespace, version, fingerprint, digest, content_type, metadata, created_at, last_accessed_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(package_name, namespace, version, fingerprint) DO UPDATE SET
           digest = excluded.digest,
           content_type = excluded.content_type,
           metadata = excluded.metadata,
           last_accessed_at = excluded.last_accessed_at`,
      ).run(
        input.packageName,
        input.namespace,
        input.version,
        input.fingerprint,
        input.digest,
        input.contentType,
        input.metadata ?? null,
        input.nowMs,
        input.nowMs,
      );

      // Step 3: Only after the FK no longer references the old digest, decrement and remove if unreferenced.
      if (existing && !sameDigest) {
        db.prepare(`UPDATE objects SET ref_count = ref_count - 1 WHERE digest = ?`).run(existing.digest);
        const oldObj = db.prepare(`SELECT ref_count FROM objects WHERE digest = ?`).get(existing.digest) as
          | { ref_count: number }
          | undefined;
        if (oldObj && oldObj.ref_count <= 0) {
          db.prepare(`DELETE FROM objects WHERE digest = ?`).run(existing.digest);
          unreferenced.push(existing.digest);
        }
      }

      return unreferenced;
    });
  }

  deleteEntry(packageName: string, namespace: string, version: number, fingerprint: string): string[] {
    const db = this.assertOpen();
    return runTransaction(db, () => {
      const existing = db
        .prepare(
          `SELECT digest FROM entries
           WHERE package_name = ? AND namespace = ? AND version = ? AND fingerprint = ?`,
        )
        .get(packageName, namespace, version, fingerprint) as { digest: string } | undefined;
      if (!existing) return [];
      db.prepare(
        `DELETE FROM entries
         WHERE package_name = ? AND namespace = ? AND version = ? AND fingerprint = ?`,
      ).run(packageName, namespace, version, fingerprint);
      db.prepare(`UPDATE objects SET ref_count = ref_count - 1 WHERE digest = ?`).run(existing.digest);
      const obj = db.prepare(`SELECT ref_count FROM objects WHERE digest = ?`).get(existing.digest) as
        | { ref_count: number }
        | undefined;
      if (obj && obj.ref_count <= 0) {
        db.prepare(`DELETE FROM objects WHERE digest = ?`).run(existing.digest);
        return [existing.digest];
      }
      return [];
    });
  }

  totalStoredBytes(): number {
    const db = this.assertOpen();
    const row = db.prepare(`SELECT COALESCE(SUM(byte_length), 0) AS total FROM objects`).get() as {
      total: number;
    };
    return Number(row.total);
  }

  async unlinkObjectDigests(digests: readonly string[]): Promise<void> {
    let firstError: unknown;
    for (const digest of digests) {
      if (!isDigestHex(digest)) continue;
      try {
        const filePath = await verifyExistingObjectShards(this.paths.objectsDir, digest);
        if (!filePath) continue;
        const info = await assertRegularNoSymlinkFile(filePath);
        if (!info) continue;
        await unlinkIfPresent(filePath);
      } catch (error) {
        if (firstError === undefined) firstError = error;
      }
    }
    if (firstError !== undefined) throw firstError;
  }

  /**
   * Bounded incremental GC:
   * 1. Deletes entries idle longer than idleTtlMs.
   * 2. If total stored bytes exceed maxBytes, evicts oldest entries in batches until <= targetBytes.
   * 3. Removes unreferenced objects from SQLite and disk.
   */
  async collectGarbage(options: GarbageCollectionOptions): Promise<number> {
    if (this.closed) return 0;
    const db = this.assertOpen();
    const batchSize = Math.max(1, options.batchSize ?? DEFAULT_GC_BATCH_SIZE);
    const cutoffMs = options.nowMs - options.idleTtlMs;
    const toUnlink = new Set<string>();

    // Step 1: TTL sweep
    for (;;) {
      if (this.closed) break;
      const evicted = runTransaction(db, () => {
        const expired = db
          .prepare(
            `SELECT package_name, namespace, version, fingerprint, digest
             FROM entries
             WHERE last_accessed_at < ?
             ORDER BY last_accessed_at ASC
             LIMIT ?`,
          )
          .all(cutoffMs, batchSize) as Array<{
          package_name: string;
          namespace: string;
          version: number;
          fingerprint: string;
          digest: string;
        }>;
        if (expired.length === 0) return 0;
        const delEntry = db.prepare(
          `DELETE FROM entries
           WHERE package_name = ? AND namespace = ? AND version = ? AND fingerprint = ?`,
        );
        const decRef = db.prepare(`UPDATE objects SET ref_count = ref_count - 1 WHERE digest = ?`);
        for (const row of expired) {
          delEntry.run(row.package_name, row.namespace, row.version, row.fingerprint);
          decRef.run(row.digest);
        }
        const orphans = db.prepare(`SELECT digest FROM objects WHERE ref_count <= 0`).all() as Array<{
          digest: string;
        }>;
        for (const orphan of orphans) {
          db.prepare(`DELETE FROM objects WHERE digest = ?`).run(orphan.digest);
          toUnlink.add(orphan.digest);
        }
        return expired.length;
      });
      if (evicted < batchSize) break;
      await yieldToEventLoop();
    }

    // Step 2: LRU sweep when over maxBytes, stopping as soon as total bytes <= targetBytes
    let currentBytes = this.totalStoredBytes();
    if (!this.closed && currentBytes > options.maxBytes) {
      while (!this.closed && currentBytes > options.targetBytes) {
        const evicted = runTransaction(db, () => {
          const oldest = db
            .prepare(
              `SELECT package_name, namespace, version, fingerprint, digest
               FROM entries
               ORDER BY last_accessed_at ASC
               LIMIT ?`,
            )
            .all(batchSize) as Array<{
            package_name: string;
            namespace: string;
            version: number;
            fingerprint: string;
            digest: string;
          }>;
          if (oldest.length === 0) return 0;
          const delEntry = db.prepare(
            `DELETE FROM entries
             WHERE package_name = ? AND namespace = ? AND version = ? AND fingerprint = ?`,
          );
          const decRef = db.prepare(`UPDATE objects SET ref_count = ref_count - 1 WHERE digest = ?`);
          const readObj = db.prepare(`SELECT ref_count, byte_length FROM objects WHERE digest = ?`);
          const delObj = db.prepare(`DELETE FROM objects WHERE digest = ?`);
          let removed = 0;
          for (const row of oldest) {
            if (currentBytes <= options.targetBytes) break;
            delEntry.run(row.package_name, row.namespace, row.version, row.fingerprint);
            decRef.run(row.digest);
            removed += 1;
            const obj = readObj.get(row.digest) as { ref_count: number; byte_length: number } | undefined;
            if (obj && obj.ref_count <= 0) {
              delObj.run(row.digest);
              toUnlink.add(row.digest);
              currentBytes -= Number(obj.byte_length);
            }
          }
          return removed;
        });
        if (evicted === 0) break;
        if (!this.closed && currentBytes > options.targetBytes) {
          await yieldToEventLoop();
        }
      }
    }

    // Step 3: Clean any leftover ref_count <= 0 rows
    if (!this.closed) {
      runTransaction(db, () => {
        const orphans = db.prepare(`SELECT digest FROM objects WHERE ref_count <= 0`).all() as Array<{
          digest: string;
        }>;
        for (const orphan of orphans) {
          db.prepare(`DELETE FROM objects WHERE digest = ?`).run(orphan.digest);
          toUnlink.add(orphan.digest);
        }
      });
    }

    if (toUnlink.size > 0) {
      await this.unlinkObjectDigests([...toUnlink]);
    }
    return toUnlink.size;
  }

  /** Removes stale temp files older than maxAgeMs (default 5 minutes). */
  async sweepStaleTempFiles(nowMs: number, maxAgeMs = DEFAULT_STALE_TMP_AGE_MS): Promise<void> {
    if (!(await assertOwnedNoSymlinkDirectory(this.paths.tmpDir))) return;
    let entries: string[];
    try {
      entries = await readdir(this.paths.tmpDir);
    } catch (error) {
      if (isErrno(error, 'ENOENT')) return;
      throw error;
    }
    let firstError: unknown;
    for (const name of entries) {
      const fullPath = path.join(this.paths.tmpDir, name);
      try {
        const info = await stat(fullPath);
        if (nowMs - info.mtimeMs > maxAgeMs) {
          await rm(fullPath, { force: true });
        }
      } catch (error) {
        if (!isErrno(error, 'ENOENT') && firstError === undefined) {
          firstError = error;
        }
      }
    }
    if (firstError !== undefined) throw firstError;
  }

  /** Removes object files on disk that have no row in the objects table. */
  async sweepUnreferencedObjects(): Promise<void> {
    if (this.closed) return;
    const db = this.assertOpen();
    if (!(await assertOwnedNoSymlinkDirectory(this.paths.objectsDir))) return;
    let level1Names: string[];
    try {
      level1Names = await readdir(this.paths.objectsDir);
    } catch (error) {
      if (isErrno(error, 'ENOENT')) return;
      throw error;
    }
    const existsStmt = db.prepare(`SELECT 1 FROM objects WHERE digest = ?`);
    let firstError: unknown;
    const recordError = (error: unknown) => {
      if (firstError === undefined) firstError = error;
    };
    for (const l1 of level1Names) {
      if (!SHARD_DIR_RE.test(l1)) continue;
      const l1Path = path.join(this.paths.objectsDir, l1);
      let level2Names: string[];
      try {
        if (!(await assertOwnedNoSymlinkDirectory(l1Path))) continue;
        level2Names = await readdir(l1Path);
      } catch (error) {
        if (!isErrno(error, 'ENOENT')) recordError(error);
        continue;
      }
      for (const l2 of level2Names) {
        if (!SHARD_DIR_RE.test(l2)) continue;
        const l2Path = path.join(l1Path, l2);
        let digests: string[];
        try {
          if (!(await assertOwnedNoSymlinkDirectory(l2Path))) continue;
          digests = await readdir(l2Path);
        } catch (error) {
          if (!isErrno(error, 'ENOENT')) recordError(error);
          continue;
        }
        for (const digest of digests) {
          if (!isDigestHex(digest)) continue;
          const present = existsStmt.get(digest);
          if (!present) {
            const filePath = path.join(l2Path, digest);
            try {
              const info = await assertRegularNoSymlinkFile(filePath);
              if (!info) continue;
              await unlinkIfPresent(filePath);
            } catch (error) {
              if (!isErrno(error, 'ENOENT')) recordError(error);
            }
          }
        }
      }
    }
    if (firstError !== undefined) throw firstError;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}
