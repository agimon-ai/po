import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import { NewerSchemaError } from '@agimon-ai/po-contract/db';
import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';

import { attentionReaderFor, collaborationStoresFor } from '../src/exports';
import { openReadOnlySqliteStorage, SqliteStorage } from '../src/exports/sqlite';
import { DurableObjectSqliteDatabase, type DurableObjectSqliteStorage } from '../src/services/sqliteCloudflare';
import { applySqliteMigrationsForSchema, createSqliteMigrations } from '../src/services/sqliteStorage/migrations';
import { createSqliteSchema } from '../src/services/sqliteStorage/schema';
import { access, checkStores } from './collaborationChecks';

type Row = Record<string, ArrayBuffer | string | number | null>;

/** A structural Durable Object storage over an in-memory node:sqlite database, enough to drive the adapter. */
function fakeStorage(): DurableObjectSqliteStorage {
  const database = new DatabaseSync(':memory:');
  return {
    sql: {
      exec(query, ...values) {
        // ArrayBuffer blobs are not bound by these tests; every other value is a valid node:sqlite input.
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
}

describe('DurableObjectSqliteDatabase', () => {
  it('reads only one raw positional row from a Durable Object cursor', async () => {
    const db = new DurableObjectSqliteDatabase({
      ...fakeStorage(),
      sql: {
        exec() {
          return {
            next: () => ({ done: true as const }),
            toArray: () => [],
            *raw() {
              yield [1, 2];
              throw new Error('read past first row');
            },
          };
        },
      },
    });
    expect(await db.getRow('SELECT 1 AS x,2 AS x')).toEqual([1, 2]);
  });
  it('waits for queued work on close and keeps the Durable Object handle usable, since the object owns its storage', async () => {
    const storage = fakeStorage();
    const reused = new DurableObjectSqliteDatabase(storage);
    const sibling = new DurableObjectSqliteDatabase(storage);
    await reused.exec('CREATE TABLE t (v INTEGER)');
    const queued = reused.run('INSERT INTO t VALUES (1)');
    await reused.close();
    await queued;

    // The Durable Object composition reopens storage on the same handle, so close never fences it.
    await reused.run('INSERT INTO t VALUES (2)');
    await expect(reused.transaction(async (tx) => tx.all('SELECT v FROM t ORDER BY v'))).resolves.toEqual([
      { v: 1 },
      { v: 2 },
    ]);
    await expect(sibling.all('SELECT v FROM t ORDER BY v')).resolves.toEqual([{ v: 1 }, { v: 2 }]);
  });

  it('opens prefixed v3 storage read-only without writing', async () => {
    const storage = fakeStorage();
    const writer = await SqliteStorage.open(new DurableObjectSqliteDatabase(storage), { prefix: 'pc1_' });
    await writer.close(BACKGROUND_CONTEXT);

    const before = new DurableObjectSqliteDatabase(storage);
    const tables = await before.all<{ name: string; sql: string }>('SELECT name, sql FROM sqlite_master ORDER BY name');
    const reader = await openReadOnlySqliteStorage(new DurableObjectSqliteDatabase(storage), { prefix: 'pc1_' });
    await reader.close(BACKGROUND_CONTEXT);
    expect(await before.all('SELECT name, sql FROM sqlite_master ORDER BY name')).toEqual(tables);
    expect(tables.some(({ name }) => name === 'pc1_durable_schema')).toBe(true);
  });

  it('refuses a read-only open under the wrong prefix without creating tables', async () => {
    const storage = fakeStorage();
    const writer = await SqliteStorage.open(new DurableObjectSqliteDatabase(storage), { prefix: 'pc1_' });
    await writer.close(BACKGROUND_CONTEXT);
    await expect(openReadOnlySqliteStorage(new DurableObjectSqliteDatabase(storage))).rejects.toThrow();
    const names = await new DurableObjectSqliteDatabase(storage).all<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND substr(name, 1, 4) <> 'pc1_'",
    );
    expect(names).toEqual([]);
  });
});

describe('SqliteStorage migration ledger', () => {
  describe.each([undefined, 'pc1_'])('prefix %s', (prefix) => {
    it.each([3, 4])('upgrades v%i with duplicate request IDs intact', async (version) => {
      const db = new DurableObjectSqliteDatabase(fakeStorage());
      const schema = createSqliteSchema(prefix);
      await applySqliteMigrationsForSchema(db, schema, createSqliteMigrations(schema).slice(0, version));
      const reader = await openReadOnlySqliteStorage(db, { prefix });
      expect(
        await reader.promptReceipt({ orgId: 'org', actorId: 'actor', opId: 'operation' }, BACKGROUND_CONTEXT),
      ).toBeUndefined();
      if (version < 4) expect(attentionReaderFor(reader, 'room')).toBeUndefined();
      else expect(attentionReaderFor(reader, 'room')).toBeDefined();
      const history = await reader.exportSnapshot();
      expect((await history.chunks[Symbol.asyncIterator]().next()).done).toBe(true);
      await reader.close(BACKGROUND_CONTEXT);
      await db.run(
        `INSERT INTO ${schema.tables.submissions}(id,conversation_id,request_id,status,record) VALUES (2,1,'same','queued','{}'),(3,1,'same','queued','{}')`,
      );
      const writer = await SqliteStorage.open(db, { prefix });
      expect(await db.get(`SELECT min_reader FROM ${schema.tables.durableSchema}_log WHERE version=5`)).toEqual({
        min_reader: 4,
      });
      await writer.close(BACKGROUND_CONTEXT);
      expect(await db.all(`SELECT version FROM ${schema.tables.durableSchema}`)).toEqual([{ version: 5 }]);
      expect(
        await db.all(`SELECT id FROM ${schema.tables.submissions} WHERE request_id=? ORDER BY id`, 'same'),
      ).toEqual([{ id: 2 }, { id: 3 }]);
    });
  });
  it('records the shipped migrations in a ledger shared by every slot prefix', async () => {
    const storage = fakeStorage();
    for (const prefix of ['pc1_', 'pc2_'])
      await (await SqliteStorage.open(new DurableObjectSqliteDatabase(storage), { prefix })).close(BACKGROUND_CONTEXT);
    const db = new DurableObjectSqliteDatabase(storage);
    const one = await db.all<{ version: number; checksum: string }>(
      'SELECT version, checksum FROM pc1_durable_schema_log',
    );
    const two = await db.all<{ version: number; checksum: string }>(
      'SELECT version, checksum FROM pc2_durable_schema_log',
    );
    expect(one.map(({ version }) => version)).toEqual([1, 2, 3, 4, 5]);
    expect(two).toEqual(one);
  });

  it('opens a newer session only when every newer migration names this code a reader', async () => {
    const additive = { version: 6, statements: ['CREATE TABLE pc1_extra (id INTEGER)'], readableBy: 5 };
    const storage = fakeStorage();
    await (
      await SqliteStorage.open(new DurableObjectSqliteDatabase(storage), { prefix: 'pc1_' })
    ).close(BACKGROUND_CONTEXT);
    const schema = createSqliteSchema('pc1_');
    await applySqliteMigrationsForSchema(new DurableObjectSqliteDatabase(storage), schema, [
      ...createSqliteMigrations(schema),
      additive,
    ]);
    const reopened = await SqliteStorage.open(new DurableObjectSqliteDatabase(storage), { prefix: 'pc1_' });
    await reopened.close(BACKGROUND_CONTEXT);

    const breaking = fakeStorage();
    await (
      await SqliteStorage.open(new DurableObjectSqliteDatabase(breaking), { prefix: 'pc1_' })
    ).close(BACKGROUND_CONTEXT);
    await applySqliteMigrationsForSchema(new DurableObjectSqliteDatabase(breaking), schema, [
      ...createSqliteMigrations(schema),
      { version: 6, statements: ['CREATE TABLE pc1_extra (id INTEGER)'] },
    ]);
    const refused = SqliteStorage.open(new DurableObjectSqliteDatabase(breaking), { prefix: 'pc1_' });
    await expect(refused).rejects.toBeInstanceOf(NewerSchemaError);
    await expect(refused).rejects.toMatchObject({ version: 6, minReader: 6 });
  });
});

it.each([undefined, 'pc42_'])('keeps collaboration atomic across SQLite reopens (prefix %s)', async (prefix) => {
  const object = fakeStorage();
  const options = prefix ? { prefix } : {};
  const storage = await SqliteStorage.open(new DurableObjectSqliteDatabase(object), options);
  await checkStores(collaborationStoresFor(storage, 'room')!);
  await storage.close(BACKGROUND_CONTEXT);
  const db = new DurableObjectSqliteDatabase(object);
  const readOnly = await openReadOnlySqliteStorage(new DurableObjectSqliteDatabase(object), options);
  expect(collaborationStoresFor(readOnly, 'room')).toBeUndefined();
  const reader = attentionReaderFor(readOnly, 'room')!;
  expect(Object.keys(reader).sort()).toEqual(['current', 'list']);
  expect(await Effect.runPromise(reader.current('room', 'author'))).toBe(1);
  expect(await Effect.runPromise(reader.list({ ...access, accessEpoch: 1 }))).toEqual([]);
  await readOnly.close(BACKGROUND_CONTEXT);
  const reopened = await SqliteStorage.open(db, options);
  const stores = collaborationStoresFor(reopened, 'room')!;
  expect(await Effect.runPromise(stores.participation.readInternal())).toEqual({
    state: 'off',
    revision: 4,
    heldIds: ['b'],
  });
  expect(await Effect.runPromise(stores.epochs.current('room', 'author'))).toBe(1);
  expect(await Effect.runPromise(stores.journal.page({ ...access, accessEpoch: 1 }, { limit: 5 }))).toHaveLength(1);
  const recipient = { ...access, actorId: 'recipient' };
  await Effect.runPromise(stores.participation.compareAndSet(recipient, 4, 'on'));
  const target = { journal: 'assistant', eventId: 'receipt' } as const;
  expect(await Effect.runPromise(stores.attention.author(recipient, target))).toBe(access.actorId);
  expect(await Effect.runPromise(stores.attention.list(recipient))).toEqual([]);
  await db.run('UPDATE ' + createSqliteSchema(prefix).tables.assistantParticipation + " SET record='{}'");
  expect(await Effect.runPromise(Effect.flip(stores.participation.readInternal()))).toMatchObject({
    code: 'unavailable',
  });
  await reopened.close(BACKGROUND_CONTEXT);
});
