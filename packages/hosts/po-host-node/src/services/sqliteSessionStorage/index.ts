import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { createSession, type Storage } from '@agimon-ai/po-agent';
import { BACKGROUND_CONTEXT, type Context } from '@agimon-ai/po-contract/context';
import type { PoSessionStorageRequest } from '@agimon-ai/po-persist';
import { DURABLE_DIRECTORY, initializeSessionIdentity } from '@agimon-ai/po-persist';
import type { HistoryOwnership } from '@agimon-ai/po-persist';
import {
  CURRENT_SQLITE_SCHEMA_VERSION,
  openReadOnlySqliteStorage,
  SqliteStorage,
  validateSqliteSchemaPrefix,
} from '@agimon-ai/po-persist/sqlite';

import { SessionFormatError } from '../../dataTypes/SessionFormatError';
import { NodeSqliteDatabase, openNodeSqliteDatabase } from '../sqliteNode';

export { DURABLE_DIRECTORY, SessionIdentityDoc } from '@agimon-ai/po-persist';

export const DURABLE_BACKGROUND_CONTEXT = BACKGROUND_CONTEXT;

/**
 * Validate existing files without admitting a writer or applying schema upgrades. Returns the file's schema version.
 * `prefix` names a writer that stored its tables under a schema prefix (Durable Object slots use `pc<slot>_`).
 */
const DEFAULT_SESSION_FORMAT_MESSAGE = 'Unsupported or legacy SQLite session format';

// sync: exported validator returns a schema number synchronously; phase 2 must migrate its consumers.
export function validateDurableSessionFile(file: string, prefix = ''): number {
  if (prefix !== '') validateSqliteSchemaPrefix(prefix);
  if (!existsSync(file)) throw new Error(`SQLite session not found: ${path.basename(file, '.sqlite')}`);
  const database = new DatabaseSync(file, { readOnly: true });
  try {
    // Inspect structure explicitly. Operational SQLite failures must retain their original codes.
    const versionTable = `${prefix}durable_schema`;
    const columns = database.prepare(`PRAGMA table_info(${versionTable})`).all();
    if (!['singleton', 'version'].every((name) => columns.some((column) => column.name === name)))
      throw new SessionFormatError({ message: DEFAULT_SESSION_FORMAT_MESSAGE });
    const version = database.prepare(`SELECT version FROM ${versionTable} WHERE singleton = 1`).get()?.version;
    // Writers upgrade v3 on open. Read-only history needs only the v3 transcript tables.
    if (typeof version !== 'number' || !Number.isInteger(version) || version < 1)
      throw new SessionFormatError({ message: DEFAULT_SESSION_FORMAT_MESSAGE });
    if (version > CURRENT_SQLITE_SCHEMA_VERSION)
      throw new SessionFormatError({ message: 'This session was written by a newer Po. Update Po to open it.' });
    const tables = database.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all();
    for (const name of [
      'durable_metadata',
      'record_ids',
      'conversations',
      'entries',
      'tasks',
      'submissions',
      'documents',
      'document_revisions',
    ]) {
      if (!tables.some((table) => table.name === `${prefix}${name}`))
        throw new SessionFormatError({ message: DEFAULT_SESSION_FORMAT_MESSAGE });
    }
    return version;
  } finally {
    database.close();
  }
}

/** Completed histories use a read-only connection. Initialization cannot write or migrate. */
export async function openReadOnlyDurableStorage(file: string): Promise<Storage> {
  const version = validateDurableSessionFile(file);
  if (version < 3) throw new SessionFormatError({ message: DEFAULT_SESSION_FORMAT_MESSAGE });
  const native = new DatabaseSync(file, { readOnly: true });
  // The read-only adapter never checkpoints WAL on close, which read-only connections cannot do.
  const database = new NodeSqliteDatabase(native, 'read-only');
  try {
    return await openReadOnlySqliteStorage(database);
  } catch (error) {
    try {
      await database.close();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'Read-only storage initialization cleanup failed');
    }
    throw error instanceof Error ? error : new Error(String(error), { cause: error });
  }
}

export interface SqliteSessionStorageOptions extends PoSessionStorageRequest {
  /** The sessions directory the launching entry chose; files live under its `durable-v1`. */
  readonly sessionsRoot: string;
  readonly historyOwnership: HistoryOwnership;
}

const SESSION_ID = /^[a-zA-Z0-9_-]+$/u;

/** The durable-v1 file that holds one session. */
export function sqliteSessionFile(sessionsRoot: string, sessionId: string): string {
  if (!SESSION_ID.test(sessionId)) throw new Error('Invalid SQLite session id');
  return path.resolve(sessionsRoot, DURABLE_DIRECTORY, `${sessionId}.sqlite`);
}

/** Opens the one fresh-format SQLite container owned by a server session. */
export async function openSqliteSessionStorage(options: SqliteSessionStorageOptions, context: Context) {
  const id = options.sessionId ?? randomUUID();
  const sessionFile = sqliteSessionFile(options.sessionsRoot, id);
  const historyLease = await options.historyOwnership.acquire(sessionFile);
  let storage: Storage | undefined;
  let database: NodeSqliteDatabase | undefined;
  let writerOpenAttempted = false;
  try {
    await historyLease.assertQuiescent();
    let existing: boolean;
    try {
      await fs.access(sessionFile);
      existing = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') existing = false;
      else throw error instanceof Error ? error : new Error(String(error), { cause: error });
    }
    if (options.existing && !existing) throw new Error(`SQLite session not found: ${id}`);
    if (existing) validateDurableSessionFile(sessionFile);
    else await fs.mkdir(path.dirname(sessionFile), { recursive: true, mode: 0o700 });
    writerOpenAttempted = true;
    database = await openNodeSqliteDatabase(sessionFile);
    // Each live session owns a writer. Target 256 KiB of page cache per writer, not per host.
    await database.exec('PRAGMA cache_size = -256');
    storage = await SqliteStorage.open(database);
    const session = createSession(storage);
    await initializeSessionIdentity(session, { id, existing, parentSessionId: options.parentSessionId }, context);
    if (!existing) await fs.chmod(sessionFile, 0o600);
    return { storage, session, historyLease };
  } catch (error) {
    // ponytail: An upstream open rejection has no closure receipt, so retain ownership until shutdown is confirmed.
    if (writerOpenAttempted && !database)
      throw error instanceof Error ? error : new Error(String(error), { cause: error });
    try {
      if (storage) await storage.close(context);
      else if (database) await database.close();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'SQLite storage initialization cleanup failed');
    }
    try {
      await historyLease.release();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'SQLite storage ownership cleanup failed');
    }
    throw error instanceof Error ? error : new Error(String(error), { cause: error });
  }
}
