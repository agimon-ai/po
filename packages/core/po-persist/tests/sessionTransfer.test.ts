import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

import {
  type ConversationId,
  type DocumentId,
  type EntryId,
  MemoryStorage,
  type Storage,
  type StorageWrite,
} from '@agimon-ai/po-agent';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import { describe, expect, it } from 'vitest';

import { SqliteStorage } from '../src/exports/sqlite';
import { copySessionStorage, StorageSnapshotError, verifySessionCopy } from '../src/exports/transfer';
import { DurableObjectSqliteDatabase, type DurableObjectSqliteStorage } from '../src/services/sqliteCloudflare';

type Row = Record<string, ArrayBuffer | string | number | null>;

/** The structural Durable Object storage of sqliteDurableObject.test.ts over an in-memory node:sqlite database. */
function fakeStorage(): { readonly storage: DurableObjectSqliteStorage; readonly database: DatabaseSync } {
  const database = new DatabaseSync(':memory:');
  const storage: DurableObjectSqliteStorage = {
    sql: {
      exec(query, ...values) {
        const bindings = values as SQLInputValue[];
        const statement = database.prepare(query);
        const rows = (
          statement.columns().length > 0 ? statement.all(...bindings) : (statement.run(...bindings), [])
        ) as Row[];
        let index = 0;
        return {
          next: () => (index < rows.length ? { value: rows[index++]! } : { done: true as const }),
          toArray: () => rows.slice(index),
        };
      },
    },
    async transaction(closure) {
      database.exec('BEGIN');
      try {
        const result = await closure();
        database.exec('COMMIT');
        return result;
      } catch (error) {
        database.exec('ROLLBACK');
        throw error;
      }
    },
  };
  return { storage, database };
}

const openSqlite = async () => {
  const fake = fakeStorage();
  return { ...fake, store: await SqliteStorage.open(new DurableObjectSqliteDatabase(fake.storage)) };
};

const conversationId = 2 as ConversationId;
const commit = async (storage: Storage, ...batches: StorageWrite[][]) => {
  const result = await storage.commit(batches, () => undefined, BACKGROUND_CONTEXT);
  expect(result).toEqual({ kind: 'stored', stored: batches.length });
};

/** Two commits of entries, a session document changed later and a rewindable conversation document. */
async function seed(storage: Storage): Promise<void> {
  const ids: number[] = [];
  for (let index = 0; index < 6; index++) ids.push(await storage.mintId());
  const [, entryA, entryB, sessionDoc, entryC, convDoc] = ids as [number, number, number, number, number, number];
  await commit(
    storage,
    [
      { type: 'conversation', value: { id: conversationId } },
      { type: 'entry', value: { id: entryA as EntryId, conversationId, kind: 'note', data: { text: 'a' } } },
    ],
    [
      { type: 'entry', value: { id: entryB as EntryId, conversationId, kind: 'note', data: { text: 'b' } } },
      {
        type: 'document.create',
        record: { id: sessionDoc as DocumentId, kind: 'test.settings', scope: { kind: 'session' } },
        content: { kind: 'base', version: 1, value: { mode: 'one' } },
      },
    ],
  );
  await commit(
    storage,
    [
      { type: 'entry', value: { id: entryC as EntryId, conversationId, kind: 'note', data: { text: 'c' } } },
      {
        type: 'document.create',
        record: {
          id: convDoc as DocumentId,
          kind: 'test.notes',
          scope: { kind: 'conversation', conversationId },
          history: 'rewindable',
          fork: 'asOf',
        },
        content: { kind: 'base', version: 1, value: { items: [] } },
      },
    ],
    [
      {
        type: 'document.change',
        id: sessionDoc as DocumentId,
        content: { kind: 'base', version: 1, value: { mode: 'two' } },
      },
      { type: 'document.change', id: convDoc as DocumentId, content: { kind: 'delta', version: 1, ops: [] } },
    ],
  );
}

const counters = (database: DatabaseSync) =>
  database.prepare('SELECT next_id, next_seq FROM durable_metadata WHERE singleton = 1').get();
const rowsOf = (database: DatabaseSync, table: string) =>
  database.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all();

describe('copySessionStorage', () => {
  it('copies rowid-paged operation receipts, rejects malformed keys and fences concurrent expiry', async () => {
    const source = await openSqlite();
    const target = await openSqlite();
    const value = {
      orgId: '999999',
      actorId: 'person',
      opId: 'operation',
      conversationId,
      requestDigest: 'digest',
      kind: 'input',
      submissionId: null,
      heldId: 'held',
      state: 'held',
      outcomeJson: null,
      createdAtMs: 1,
      updatedAtMs: 2,
      expiresAtMs: 100,
    };
    await commit(source.store, [{ type: 'promptReceipt.upsert', value }]);
    const snapshot = await source.store.exportSnapshot();
    const chunk = (await snapshot.chunks[Symbol.asyncIterator]().next()).value!;
    expect(chunk.table).toBe('promptOpReceipts');
    const bad = async function* () {
      yield { ...chunk, rows: [[5, ...chunk.rows[0].slice(1)]] };
    };
    await expect(target.store.importSnapshot({ ...snapshot, chunks: bad() })).rejects.toMatchObject({
      reason: 'invalid-snapshot',
    });
    await copySessionStorage(source.store, target.store);
    expect(await target.store.promptReceipt(value, BACKGROUND_CONTEXT)).toEqual(value);
    // A receipt alone still occupies the destination, even with pristine counters.
    target.database.exec("UPDATE durable_metadata SET next_seq=1, next_id='2'");
    await expect(target.store.importSnapshot(await source.store.exportSnapshot())).rejects.toMatchObject({
      reason: 'not-empty',
    });
    const during = await source.store.exportSnapshot();
    expect(await source.store.prunePromptReceipts(99)).toBe(0);
    expect(await source.store.prunePromptReceipts(100)).toBe(1);
    expect(await source.store.promptReceipt(value, BACKGROUND_CONTEXT)).toBeUndefined();
    await expect(during.chunks[Symbol.asyncIterator]().next()).rejects.toMatchObject({ reason: 'source-changed' });
    expect((await source.store.exportSnapshot()).nextSeq).toBe(snapshot.nextSeq + 1);
  });
  it('copies SqliteStorage to SqliteStorage exactly through StorageImport', async () => {
    const source = await openSqlite();
    const target = await openSqlite();
    await seed(source.store);

    await expect(copySessionStorage(source.store, target.store)).resolves.toEqual({ mode: 'snapshot' });

    expect(counters(target.database)).toEqual(counters(source.database));
    for (const table of ['record_ids', 'conversations', 'entries', 'documents', 'document_revisions']) {
      expect(rowsOf(target.database, table)).toEqual(rowsOf(source.database, table));
    }
    await expect(verifySessionCopy(source.store, target.store)).resolves.toEqual({ equal: true, differences: [] });
    // The next mint continues where the source would.
    expect(await target.store.mintId()).toBe(await source.store.mintId());
  });

  it('refuses a snapshot import into a store that is not empty, writing nothing', async () => {
    const source = await openSqlite();
    const target = await openSqlite();
    await seed(source.store);
    await commit(target.store, [{ type: 'conversation', value: { id: 9 as ConversationId } }]);
    const before = rowsOf(target.database, 'conversations');

    await expect(copySessionStorage(source.store, target.store)).rejects.toBeInstanceOf(StorageSnapshotError);
    expect(rowsOf(target.database, 'conversations')).toEqual(before);
  });

  it('replays into MemoryStorage keeping IDs and renumbering seqs', async () => {
    const source = await openSqlite();
    const target = new MemoryStorage();
    await seed(source.store);

    const result = await copySessionStorage(source.store, target);
    expect(result.mode).toBe('replay');
    if (result.mode !== 'replay') return;
    const mapped = [...result.seqMap.entries()];
    expect(mapped.map(([from]) => from)).toEqual([1, 2, 3]);
    // Target seqs strictly increase with source seqs.
    expect(mapped.every(([, to], index) => index === 0 || to > mapped[index - 1]![1])).toBe(true);

    await expect(verifySessionCopy(source.store, target, { seqMap: result.seqMap })).resolves.toEqual({
      equal: true,
      differences: [],
    });
  });
});

describe('verifySessionCopy', () => {
  it('reports a tampered copy', async () => {
    const source = await openSqlite();
    const target = await openSqlite();
    await seed(source.store);
    await copySessionStorage(source.store, target.store);

    target.database
      .prepare("UPDATE entries SET record = json_set(record, '$.data.text', 'tampered') WHERE id = 3")
      .run();
    target.database.prepare('UPDATE entries SET commit_seq = 7 WHERE id = 6').run();
    target.database.prepare("UPDATE conversations SET record = json_set(record, '$.tampered', 1)").run();
    target.database.prepare('DELETE FROM documents WHERE id = 5').run();

    const report = await verifySessionCopy(source.store, target.store);
    expect(report.equal).toBe(false);
    expect(report.differences).toEqual(
      expect.arrayContaining([
        { table: 'conversation', id: 2, problem: 'mismatch' },
        { table: 'document', id: 5, problem: 'missing' },
        { table: 'entry', id: 3, problem: 'mismatch' },
        { table: 'entry', id: 6, problem: 'mismatch' },
      ]),
    );
  });
});
