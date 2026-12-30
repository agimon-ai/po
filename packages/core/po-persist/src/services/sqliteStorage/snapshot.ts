// SqliteStorage's StorageExport and StorageImport: raw rows paged by rowid, loaded into an empty store in one
// transaction with the exact counters.

import { BOUND_LIMIT, type SqliteDatabase, type SqliteExecutor } from '@agimon-ai/po-contract/sqlite';

import { StorageSnapshotError } from '../../dataTypes/persistErrors';
import {
  STORAGE_SNAPSHOT_TABLES,
  type StorageSnapshot,
  type StorageSnapshotCell,
  type StorageSnapshotChunk,
  type StorageSnapshotTable,
} from '../../schemas/storageImport';
import { RECEIPT_COLUMNS } from './rows';
import type { SqliteSchema } from './schema';
import { insertRows } from './statements';

/** Stored columns in portable snapshot order. */
export const SNAPSHOT_COLUMNS: { readonly [T in StorageSnapshotTable]: readonly string[] } = {
  recordIds: ['id', 'record_type'],
  conversations: ['id', 'owner_conversation_id', 'owner_task_id', 'record'],
  entries: ['id', 'conversation_id', 'head', 'commit_seq', 'record'],
  tasks: ['id', 'conversation_id', 'kind', 'status', 'abort_requested', 'background', 'record'],
  promptOpReceipts: RECEIPT_COLUMNS,
  submissions: ['id', 'conversation_id', 'request_id', 'status', 'record'],
  documents: ['id', 'kind', 'family', 'key_value', 'scope_kind', 'owner_id', 'created_at', 'retired_at', 'record'],
  documentRevisions: ['document_id', 'seq', 'kind', 'version', 'content'],
};

const PAGE_SIZE = 256;
const INITIAL_NEXT_ID = 2;
const INITIAL_NEXT_SEQ = 1;

type MetadataRow = { readonly next_id: string; readonly next_seq: number };

const readCounters = async (executor: SqliteExecutor, schema: SqliteSchema) => {
  const row = await executor.get<MetadataRow>(
    `SELECT next_id, next_seq FROM ${schema.tables.durableMetadata} WHERE singleton = 1`,
  );
  if (row === undefined) throw new Error('Durable SQLite metadata is missing');
  return { nextId: Number(row.next_id), nextSeq: row.next_seq };
};

/** Stream every row, table by table, then refuse if a commit landed while it was read. */
export async function exportSqliteSnapshot(
  db: SqliteDatabase,
  schema: SqliteSchema,
  hasPromptReceipts: boolean,
): Promise<StorageSnapshot> {
  const counters = await readCounters(db, schema);
  async function* chunks(): AsyncGenerator<StorageSnapshotChunk> {
    for (const table of STORAGE_SNAPSHOT_TABLES) {
      if (table === 'promptOpReceipts' && !hasPromptReceipts) continue;
      const columns = SNAPSHOT_COLUMNS[table];
      let after = -1;
      while (true) {
        const rows = await db.all<Record<string, StorageSnapshotCell>>(
          `SELECT rowid AS snapshot_rowid, ${columns.join(', ')} FROM ${schema.tables[table]}
            WHERE rowid > ? ORDER BY rowid ${BOUND_LIMIT}`,
          after,
          PAGE_SIZE,
        );
        if (rows.length === 0) break;
        after = rows.at(-1)!.snapshot_rowid as number;
        yield { table, columns, rows: rows.map((row) => columns.map((column) => row[column] ?? null)) };
        if (rows.length < PAGE_SIZE) break;
      }
    }
    const end = await readCounters(db, schema);
    if (end.nextSeq !== counters.nextSeq || end.nextId !== counters.nextId) {
      throw new StorageSnapshotError({
        reason: 'source-changed',
        message: 'The source session committed while its snapshot was read',
      });
    }
  }
  return { ...counters, chunks: chunks() };
}

const invalid = (message: string) => new StorageSnapshotError({ reason: 'invalid-snapshot', message });

const isCounter = (value: number) => Number.isSafeInteger(value) && value >= 1;

/**
 * Load `snapshot` into an empty store inside one transaction and set its exact counters. Refuses a store that holds
 * any row or has committed; a rejected import writes nothing.
 */
export async function importSqliteSnapshot(
  db: SqliteDatabase,
  schema: SqliteSchema,
  snapshot: StorageSnapshot,
): Promise<void> {
  await db.transaction(async (transaction) => {
    const counters = await readCounters(transaction, schema);
    const occupied = await transaction.get<{ readonly occupied: number }>(
      `SELECT ${STORAGE_SNAPSHOT_TABLES.map((table) => `EXISTS (SELECT 1 FROM ${schema.tables[table]})`).join(' + ')} AS occupied`,
    );
    if (counters.nextId !== INITIAL_NEXT_ID || counters.nextSeq !== INITIAL_NEXT_SEQ || (occupied?.occupied ?? 0) > 0) {
      throw new StorageSnapshotError({ reason: 'not-empty', message: 'A snapshot imports only into an empty store' });
    }
    for await (const chunk of validatedSnapshotChunks(snapshot)) {
      await insertRows(transaction, schema.tables[chunk.table], chunk.columns, chunk.rows);
    }
    await transaction.run(
      `UPDATE ${schema.tables.durableMetadata} SET next_id = ?, next_seq = ? WHERE singleton = 1`,
      String(snapshot.nextId),
      snapshot.nextSeq,
    );
  });
}

export async function* validatedSnapshotChunks(snapshot: StorageSnapshot): AsyncGenerator<StorageSnapshotChunk> {
  if (!isCounter(snapshot.nextId) || !isCounter(snapshot.nextSeq)) {
    throw invalid('Snapshot counters must be positive safe integers');
  }
  let maxId = 0;
  let maxSeq = 0;
  for await (const chunk of snapshot.chunks) {
    const columns = SNAPSHOT_COLUMNS[chunk.table];
    if (!STORAGE_SNAPSHOT_TABLES.includes(chunk.table) || chunk.columns.join(',') !== columns.join(',')) {
      throw invalid(`Snapshot chunk for ${String(chunk.table)} has unexpected columns`);
    }
    for (const row of chunk.rows) {
      if (row.length !== columns.length) throw invalid(`Snapshot row for ${chunk.table} has the wrong width`);
      if (chunk.table === 'promptOpReceipts') {
        if (row.slice(0, 3).some((cell) => typeof cell !== 'string' || cell.length === 0))
          throw invalid('Invalid receipt key');
      } else if (chunk.table !== 'documentRevisions') maxId = Math.max(maxId, Number(row[0]));
      if (chunk.table === 'entries') maxSeq = Math.max(maxSeq, Number(row[3]));
      if (chunk.table === 'documentRevisions') maxSeq = Math.max(maxSeq, Number(row[1]));
      if (chunk.table === 'documents') maxSeq = Math.max(maxSeq, Number(row[6]), Number(row[7] ?? 0));
    }
    yield { ...chunk, columns };
  }
  if (snapshot.nextId <= maxId || snapshot.nextSeq <= maxSeq) {
    throw invalid('Snapshot counters are behind its rows');
  }
}
