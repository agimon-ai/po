import type { DbConnection, DbExecutor } from '@agimon-ai/po-contract/db';

import { StorageSnapshotError } from '../../dataTypes/persistErrors';
import {
  STORAGE_SNAPSHOT_TABLES,
  type StorageSnapshot,
  type StorageSnapshotCell,
  type StorageSnapshotChunk,
} from '../../schemas/storageImport';
import { SNAPSHOT_COLUMNS, validatedSnapshotChunks } from '../sqliteStorage/snapshot';
import { insertSessionRows } from './commitStore';
import { type SessionLease, verifySessionLease } from './lease';
import { POSTGRES_SESSION_TABLES } from './schema';

const PAGE_SIZE = 256;

async function counters(db: DbExecutor, id: string) {
  const row = await db.get<{ next_id: number; next_seq: number }>(
    'SELECT next_id, next_seq FROM sessions WHERE session_id = ?',
    id,
  );
  if (!row) throw new Error('Postgres session not found');
  return { nextId: Number(row.next_id), nextSeq: Number(row.next_seq) };
}

export async function exportPostgresSnapshot(db: DbConnection, id: string): Promise<StorageSnapshot> {
  const start = await counters(db, id);
  async function* chunks(): AsyncGenerator<StorageSnapshotChunk> {
    for (const table of STORAGE_SNAPSHOT_TABLES) {
      const columns = SNAPSHOT_COLUMNS[table];
      const keys =
        table === 'promptOpReceipts'
          ? ['org_id', 'actor_id', 'op_id']
          : table === 'documentRevisions'
            ? ['document_id', 'seq']
            : ['id'];
      const order = keys.join(', ');
      let after: StorageSnapshotCell[] = [];
      while (true) {
        const cursor = after.length ? ` AND (${order}) > (${keys.map(() => '?').join(', ')})` : '';
        const result = await db.all<Record<string, StorageSnapshotCell>>(
          `SELECT ${columns.join(', ')} FROM ${POSTGRES_SESSION_TABLES[table]} WHERE session_id = ?${cursor} ORDER BY ${order} LIMIT ?`,
          id,
          ...after,
          PAGE_SIZE,
        );
        const last = result.at(-1);
        if (!last) break;
        after = keys.map((key) => last[key]!);
        yield { table, columns, rows: result.map((row) => columns.map((column) => row[column] ?? null)) };
        if (result.length < PAGE_SIZE) break;
      }
    }
    const end = await counters(db, id);
    if (start.nextId !== end.nextId || start.nextSeq !== end.nextSeq)
      throw new StorageSnapshotError({
        reason: 'source-changed',
        message: 'The source session committed while its snapshot was read',
      });
  }
  return { ...start, chunks: chunks() };
}

export async function importPostgresSnapshot(
  db: DbConnection,
  lease: SessionLease,
  snapshot: StorageSnapshot,
): Promise<void> {
  let consumed = false;
  await db.transaction(async (tx) => {
    await verifySessionLease(tx, lease);
    const id = lease.sessionId;
    const start = await counters(tx, id);
    const occupied = await tx.get<{ occupied: boolean }>(
      `SELECT ${STORAGE_SNAPSHOT_TABLES.map((table) => `EXISTS (SELECT 1 FROM ${POSTGRES_SESSION_TABLES[table]} WHERE session_id = ?)`).join(' OR ')} AS occupied`,
      ...STORAGE_SNAPSHOT_TABLES.map(() => id),
    );
    if (start.nextId !== 2 || start.nextSeq !== 1 || occupied?.occupied)
      throw new StorageSnapshotError({ reason: 'not-empty', message: 'A snapshot imports only into an empty store' });
    // A SERIALIZABLE retry must never replay only the tail of a one-shot stream.
    if (consumed) throw new Error('Retry the import with a fresh snapshot');
    consumed = true;
    for await (const chunk of validatedSnapshotChunks(snapshot))
      await insertSessionRows(tx, id, chunk.table, chunk.columns, chunk.rows, '');
    await tx.run(
      'UPDATE sessions SET next_id = ?, next_seq = ?, updated_at = ? WHERE session_id = ?',
      snapshot.nextId,
      snapshot.nextSeq,
      Date.now(),
      id,
    );
  });
}
