import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

import type { PoSqliteService } from '@agimon-ai/po-core/platform';
import { createPoDb, type ScopedPoDbNamespace, type PoDbHandle } from '@agimon-ai/po-db';
import { sqliteDbRuntime } from '@agimon-ai/po-db-sqlite';
import { testNamespace } from '@agimon-ai/po-db/testing';
import { Cause, Effect, Exit } from 'effect';

import migrations, { models } from '../../../generated/migrations';
import { calendarDatabase } from '../../../src/services/calendarModel';
import { createCalendarStore } from '../../../src/services/calendarStore';
import type { CalendarStoreOptions } from '../../../src/services/calendarStore/type';
import type { CalendarEventInput } from '../../../src/types/calendar';

export const prefix = migrations[0].prefix;
export const eventInput = (patch: Partial<CalendarEventInput> = {}): CalendarEventInput => ({
  title: 'Check status',
  prompt: 'Check the status',
  owner: { level: 'global' },
  schedule: { kind: 'interval', seconds: 30 },
  target: { kind: 'existingSession', sessionId: 'session' },
  ...patch,
});
/** An interface, not an alias, so declaration emit names it instead of po-contract's unreachable `SqliteDatabase`. */
export interface FixtureDatabase extends Awaited<ReturnType<PoSqliteService['open']>> {}
/**
 * Real SQLite with a serial asynchronous portable adapter, not an in-memory store substitute.
 *
 * The store runs on a po-db view of that connection, the way the Node root runs it, so
 * `store.close()` leaves the connection open; `poDb.close()` ends it. `native` is the same
 * connection, for synchronous reads and triggers inside a running transaction.
 */
export async function fixtureStore(
  file = ':memory:',
  onChanged?: () => void,
  options: Pick<CalendarStoreOptions, 'hostId' | 'owner'> = {},
) {
  const fixture = fixtureDatabase(file);
  const namespace = await calendarNamespace(fixture.poDb);
  const store = await createCalendarStore({
    ...options,
    run: async (program, signal) => {
      const exit = await Effect.runPromiseExit(program, { signal });
      if (Exit.isFailure(exit)) {
        const error = Cause.squash(exit.cause);
        throw Cause.isUnknownError(error) ? error.cause : error;
      }
      return exit.value;
    },
    database: namespace.connection,
    now: fixture.now,
    id: randomUUID,
    onChanged,
  });
  return { ...fixture, store, database: namespace.connection };
}

/** Raw port for Durable Objects, without a host namespace or migration ledger. */
export function fixtureDatabase(file = ':memory:') {
  type Executor = Parameters<Parameters<FixtureDatabase['transaction']>[0]>[0];
  const native = new DatabaseSync(file);
  let chain: Promise<unknown> = Promise.resolve();
  const serial = <T>(operation: () => Promise<T>): Promise<T> => {
    const result = chain.then(operation);
    chain = result.catch(() => undefined); // A failed test operation must not poison later rollback assertions.
    return result;
  };
  const executor: Executor = {
    async allRows(sql, ...params) {
      const stmt = native.prepare(sql);
      stmt.setReturnArrays(true);
      return stmt.all(...params) as unknown as Awaited<ReturnType<NonNullable<Executor['allRows']>>>;
    },
    async exec(sql) {
      native.exec(sql);
    },
    async run(sql, ...params) {
      native.prepare(sql).run(...params);
    },
    async runCounted(sql, ...params) {
      return Number(native.prepare(sql).run(...params).changes);
    },
    async get<T extends object>(
      sql: string,
      ...params: Parameters<Executor['run']> extends [string, ...infer P] ? P : never
    ) {
      return native.prepare(sql).get(...params) as T | undefined;
    },
    async all<T extends object>(
      sql: string,
      ...params: Parameters<Executor['run']> extends [string, ...infer P] ? P : never
    ) {
      return native.prepare(sql).all(...params) as T[];
    },
  };
  const db: FixtureDatabase = {
    dialectRuntime: sqliteDbRuntime,
    allRows: (sql, ...params) => serial(() => executor.allRows!(sql, ...params)),
    exec: (sql) => serial(() => executor.exec(sql)),
    run: (sql, ...params) => serial(() => executor.run(sql, ...params)),
    runCounted: (sql, ...params) => serial(() => executor.runCounted(sql, ...params)),
    get: (sql, ...params) => serial(() => executor.get(sql, ...params)),
    all: (sql, ...params) => serial(() => executor.all(sql, ...params)),
    transaction: (operation) =>
      serial(async () => {
        native.exec('BEGIN');
        try {
          const result = await operation(executor);
          native.exec('COMMIT');
          return result;
        } catch (error) {
          native.exec('ROLLBACK');
          throw error;
        }
      }),
    async close() {
      native.close();
    },
  };
  let timestamp = 100000;
  const poDb = createPoDb({ database: db });
  return {
    native,
    db,
    poDb,
    now: () => timestamp,
    setNow: (value: number) => {
      timestamp = value;
    },
  };
}

/** The calendar namespace of a test po-db. */
export async function calendarNamespace(
  db: PoDbHandle,
): Promise<ScopedPoDbNamespace & { connection: CalendarStoreOptions['database'] }> {
  const scoped = await testNamespace(db, migrations[0], models);
  return { ...scoped, connection: calendarDatabase(scoped) };
}
