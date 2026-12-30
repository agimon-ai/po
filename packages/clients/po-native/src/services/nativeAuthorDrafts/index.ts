import { splitHostId } from '@agimon-ai/po-web-dashboard/core';

const MAX_DOCUMENT_BYTES = 64 * 1024;
const MAX_SESSION_BYTES = 4 * 1024 * 1024;
const MAX_DOCUMENTS = 64;
const TABLE = 'native_author_drafts_v1';

/** The SQLite subset used by Expo and the in-memory SQLite test adapter. */
export interface NativeAuthorDraftQueries {
  getFirstAsync<T>(sql: string, ...params: string[]): Promise<T | null>;
  runAsync(sql: string, ...params: string[]): Promise<unknown>;
}

export interface NativeAuthorDraftDatabase extends NativeAuthorDraftQueries {
  execAsync(sql: string): Promise<void>;
  withExclusiveTransactionAsync(run: (transaction: NativeAuthorDraftQueries) => Promise<void>): Promise<void>;
}

function boundedString(value: string, name: string, maxLength: number): void {
  // Reject lone surrogates too: SQLite UTF-8 conversion would otherwise alias distinct keys.
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    value.length > maxLength ||
    // oxlint-disable-next-line no-control-regex -- Control characters are deliberately refused in storage keys.
    /[\u0000-\u001f\u007f-\u009f\ud800-\udfff]/u.test(value)
  ) {
    throw new Error(`Invalid Author draft ${name}.`);
  }
}

function scopeKey(hostId: string, sessionId: string, path: string, partition: string): string {
  boundedString(hostId, 'host', 128);
  boundedString(sessionId, 'session', 1024);
  boundedString(path, 'path', 4096);
  const owner = splitHostId(sessionId);
  if (!owner || owner.hostId !== hostId) throw new Error('Author drafts require a matching qualified host/session.');
  // Path is an opaque SQL key, never a filesystem path. Tuple encoding prevents delimiter collisions.
  return JSON.stringify(['po.author.drafts.v2', partition, hostId, sessionId]);
}

/** Copy only JSON data, without invoking accessors or toJSON hooks or silently dropping values. */
function detachJson(value: unknown, ancestors = new Set<object>()): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'object' || value === null || ancestors.has(value)) {
    throw new Error('Author draft must contain only acyclic JSON data.');
  }
  const array = Array.isArray(value);
  if (!array && Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) {
    throw new Error('Author draft must contain only plain JSON objects.');
  }
  ancestors.add(value);
  try {
    const copy: Record<string, unknown> = Object.create(null);
    const keys = Reflect.ownKeys(value).filter((key) => !array || key !== 'length');
    if (array && keys.length !== value.length)
      throw new Error('Author draft arrays must not be sparse or have extra properties.');
    for (const key of keys) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (typeof key !== 'string' || !descriptor?.enumerable || !('value' in descriptor)) {
        throw new Error('Author draft must contain only enumerable JSON data properties.');
      }
      if (array && (!/^(0|[1-9][0-9]*)$/u.test(key) || Number(key) >= value.length)) {
        throw new Error('Author draft arrays must not have extra properties.');
      }
      copy[key] = detachJson(descriptor.value, ancestors);
    }
    return array ? Array.from({ length: value.length }, (_, index) => copy[String(index)]) : copy;
  } finally {
    ancestors.delete(value);
  }
}

function jsonText(value: unknown): string {
  const text = JSON.stringify(detachJson(value));
  if (new TextEncoder().encode(text).byteLength > MAX_DOCUMENT_BYTES) {
    throw new Error('Author draft exceeds the 64 KiB document limit.');
  }
  return text;
}

/** Inject only database opening, not identity, quota checks, serialization, or transaction behavior. */
export function createNativeAuthorDraftStore(openDatabase: () => Promise<NativeAuthorDraftDatabase>) {
  let database: Promise<NativeAuthorDraftDatabase> | undefined;
  let tail: Promise<void> = Promise.resolve();
  function connection(): Promise<NativeAuthorDraftDatabase> {
    if (!database) {
      database = (async () => {
        const db = await openDatabase();
        await db.execAsync(`CREATE TABLE IF NOT EXISTS ${TABLE} (
          scope TEXT NOT NULL, path TEXT NOT NULL, value TEXT NOT NULL,
          PRIMARY KEY (scope, path)
        ) WITHOUT ROWID`);
        return db;
      })();
      // A failed open is not cached: the next draft read or write tries again instead of failing until restart.
      database.catch(() => {
        database = undefined;
      });
    }
    return database;
  }
  function serialized<T>(run: () => Promise<T>): Promise<T> {
    const result = tail.then(run);
    // A caller receives the original rejection; one failed write must not poison subsequent operations.
    tail = result.then(
      () => {},
      () => {},
    );
    return result;
  }
  return {
    async loadNativeAuthorDraft(
      hostId: string,
      sessionId: string,
      path: string,
      partition = 'paired',
    ): Promise<unknown> {
      const scope = scopeKey(hostId, sessionId, path, partition);
      return serialized(async () => {
        const db = await connection();
        const row = await db.getFirstAsync<{ value: string }>(
          `SELECT value FROM ${TABLE} WHERE scope = ? AND path = ?`,
          scope,
          path,
        );
        if (!row) return null;
        try {
          const restored: unknown = JSON.parse(row.value);
          if (restored === null) throw new Error('Stored null is not a draft.');
          jsonText(restored);
          return restored;
        } catch (cause) {
          // Surface corruption to the caller/UI. Never delete or replace the stored evidence.
          throw new Error('Unable to restore the stored Author draft.', { cause });
        }
      });
    },
    async saveNativeAuthorDraft(
      hostId: string,
      sessionId: string,
      path: string,
      value: unknown,
      partition = 'paired',
    ): Promise<void> {
      const scope = scopeKey(hostId, sessionId, path, partition);
      // Serialize before yielding so caller mutations cannot alter the pending write.
      const text = value === null ? null : jsonText(value);
      await serialized(async () => {
        const db = await connection();
        await db.withExclusiveTransactionAsync(async (tx) => {
          if (text === null) {
            await tx.runAsync(`DELETE FROM ${TABLE} WHERE scope = ? AND path = ?`, scope, path);
            return;
          }
          const usage = await tx.getFirstAsync<{ documents: number; bytes: number }>(
            `SELECT COUNT(*) AS documents, COALESCE(SUM(length(CAST(value AS BLOB))), 0) AS bytes
             FROM ${TABLE} WHERE scope = ? AND path <> ?`,
            scope,
            path,
          );
          if (!usage) throw new Error('Unable to check Author draft storage usage.');
          if (
            usage.documents + 1 > MAX_DOCUMENTS ||
            usage.bytes + new TextEncoder().encode(text).byteLength > MAX_SESSION_BYTES
          ) {
            throw new Error(
              'Author draft storage limit reached (64 documents / 4 MiB per host/session). Existing drafts were kept.',
            );
          }
          await tx.runAsync(
            `INSERT INTO ${TABLE} (scope, path, value) VALUES (?, ?, ?)
             ON CONFLICT (scope, path) DO UPDATE SET value = excluded.value`,
            scope,
            path,
            text,
          );
        });
      });
    },
  };
}

const nativeStore = createNativeAuthorDraftStore(async () => {
  const { openDatabaseAsync } = await import('expo-sqlite');
  // Fixed app-private database, no caller-controlled filename or directory.
  return openDatabaseAsync('po-author-drafts-v1.db');
});

export async function loadNativeAuthorDraft(
  hostId: string,
  sessionId: string,
  path: string,
  partition = 'paired',
): Promise<unknown> {
  return nativeStore.loadNativeAuthorDraft(hostId, sessionId, path, partition);
}

export async function saveNativeAuthorDraft(
  hostId: string,
  sessionId: string,
  path: string,
  value: unknown,
  partition = 'paired',
): Promise<void> {
  return nativeStore.saveNativeAuthorDraft(hostId, sessionId, path, value, partition);
}
