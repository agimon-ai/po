import { describe, expect, it } from 'vitest';

import {
  createPostgresConnection,
  createPostgresDbAdapter,
  parsePostgresInt8,
  parsePostgresNumeric,
  type PgClientLike,
  type PgPoolLike,
  type PgQueryConfig,
  POSTGRES_DB_CAPABILITIES,
  PostgresRetryExhaustedError,
} from '../../src/exports';

/** A pool whose one client records every query and fails the statements `fail` picks. */
function fakePool(fail: (text: string, count: number) => string | undefined = () => undefined) {
  const log: { text: string; values?: readonly unknown[]; rowMode?: string }[] = [];
  const releases: (boolean | Error | undefined)[] = [];
  let count = 0;
  const client: PgClientLike = {
    async query(config: PgQueryConfig) {
      count += 1;
      log.push({
        text: config.text,
        ...(config.values === undefined ? {} : { values: config.values }),
        ...(config.rowMode === undefined ? {} : { rowMode: config.rowMode }),
      });
      const code = fail(config.text, count);
      if (code !== undefined) throw Object.assign(new Error(`failed ${code}`), { code });
      return { rows: config.rowMode === 'array' ? [[1, 2n]] : [{ id: 1, big: 3n }], rowCount: 4 };
    },
    release: (destroy) => void releases.push(destroy),
  };
  const pool: PgPoolLike = { connect: async () => client, end: async () => undefined };
  return { pool, log, releases };
}

const noWait = { sleep: async () => undefined, random: () => 0.5 };

describe('createPostgresConnection', () => {
  it('rewrites placeholders, binds portable values and maps results', async () => {
    const { pool, log } = fakePool();
    const db = createPostgresConnection(pool, { schema: 'po_host' });
    expect(db.capabilities).toBe(POSTGRES_DB_CAPABILITIES);
    const bytes = new Uint8Array([42, 0, 255, 42]).subarray(1, 3);
    expect(await db.get('SELECT * FROM t WHERE a = ? AND b = ?', 9n, bytes)).toEqual({ id: 1, big: 3 });
    expect(await db.allRows('SELECT ?', true)).toEqual([[1, 2]]);
    expect(await db.runCounted('DELETE FROM t')).toBe(4);
    expect(log[0]).toEqual({ text: 'SET search_path TO "po_host", public' });
    expect(log[1]?.text).toBe('SELECT * FROM t WHERE a = $1 AND b = $2');
    expect(log[1]?.values?.[0]).toBe('9');
    expect(log[1]?.values?.[1]).toEqual(new Uint8Array([0, 255]));
    expect(log[2]).toMatchObject({ text: 'SELECT $1', rowMode: 'array', values: [true] });
    // The search path is set once per pooled client.
    expect(log.filter((entry) => entry.text.startsWith('SET search_path'))).toHaveLength(1);
  });

  it('re-runs the callback once after a serialization failure and commits', async () => {
    let commits = 0;
    const { pool, log } = fakePool((text) => (text === 'COMMIT' && ++commits === 1 ? '40001' : undefined));
    const db = createPostgresConnection(pool, { schema: 'po_host', retry: noWait });
    let runs = 0;
    const result = await db.transaction(async (tx) => {
      runs += 1;
      await tx.run('UPDATE t SET a = ?', runs);
      return runs;
    });
    expect(result).toBe(2);
    expect(log.map((entry) => entry.text)).toEqual([
      'BEGIN ISOLATION LEVEL SERIALIZABLE',
      'SET LOCAL search_path TO "po_host", public',
      'UPDATE t SET a = $1',
      'COMMIT',
      'ROLLBACK',
      'BEGIN ISOLATION LEVEL SERIALIZABLE',
      'SET LOCAL search_path TO "po_host", public',
      'UPDATE t SET a = $1',
      'COMMIT',
    ]);
  });

  it('gives up with a tagged error after the bounded attempts, sleeping with jitter between them', async () => {
    const { pool } = fakePool((text) => (text.startsWith('UPDATE') ? '40P01' : undefined));
    const delays: number[] = [];
    const db = createPostgresConnection(pool, {
      schema: 'po_host',
      retry: {
        maxAttempts: 3,
        baseDelayMs: 10,
        maxDelayMs: 15,
        random: () => 1,
        sleep: async (ms) => void delays.push(ms),
      },
    });
    const error = await db.transaction((tx) => tx.run('UPDATE t SET a = 1')).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(PostgresRetryExhaustedError);
    expect(error).toMatchObject({ attempts: 3, sqlState: '40P01' });
    expect(delays).toEqual([10, 15]);
  });

  it('does not retry other failures and refuses a handle used after the callback', async () => {
    const { pool } = fakePool((text) => (text.startsWith('INSERT') ? '23505' : undefined));
    const db = createPostgresConnection(pool, { schema: 'po_host', retry: noWait });
    let runs = 0;
    await expect(
      db.transaction(async (tx) => {
        runs += 1;
        await tx.run('INSERT INTO t VALUES (1)');
      }),
    ).rejects.toMatchObject({ code: '23505' });
    expect(runs).toBe(1);
    let leaked: Parameters<Parameters<typeof db.transaction>[0]>[0] | undefined;
    await db.transaction(async (tx) => {
      leaked = tx;
    });
    await expect(leaked!.run('SELECT 1')).rejects.toMatchObject({ _tag: 'PostgresTransactionClosedError' });
  });

  it('refuses a schema that is not a plain identifier', () => {
    const { pool } = fakePool();
    expect(() => createPostgresConnection(pool, { schema: 'x"; DROP' })).toThrow('lowercase identifier');
  });
});

describe('createPostgresDbAdapter', () => {
  it('inspects an uninitialized schema without creating it or reading public tables', async () => {
    const { pool, log } = fakePool();
    const adapter = createPostgresDbAdapter({ pool, initializeSchema: false });
    const connection = await adapter.open({ kind: 'remote', schema: 'po_host' }, {} as never);
    await connection.all('SELECT 1');
    await connection.close();
    expect(log.map((entry) => entry.text)).toEqual(['SET search_path TO "po_host"', 'SELECT 1']);
  });

  it('opens remote targets in their schema and leaves a caller-owned pool open', async () => {
    let ended = false;
    const { pool, log } = fakePool();
    const adapter = createPostgresDbAdapter({ pool: { ...pool, end: async () => void (ended = true) } });
    expect(adapter).toMatchObject({ abiVersion: 1, dialect: 'postgres' });
    const connection = await adapter.open({ kind: 'remote', schema: 'po_sessions' }, {} as never);
    expect(log.map((entry) => entry.text)).toContain('CREATE SCHEMA IF NOT EXISTS "po_sessions"');
    await connection.close();
    expect(ended).toBe(false);
    await expect(adapter.open({ kind: 'sqlite-memory' }, {} as never)).rejects.toMatchObject({
      _tag: 'UnsupportedDialectError',
    });
  });

  it('maps int8 and numeric to numbers only where a double is exact', () => {
    expect(parsePostgresInt8('42')).toBe(42);
    expect(parsePostgresInt8('9223372036854775807')).toBe(9_223_372_036_854_775_807n);
    expect(parsePostgresNumeric('1.50')).toBe(1.5);
    expect(parsePostgresNumeric('12345678901234567.1')).toBe('12345678901234567.1');
  });
});
