import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import { applySqliteMigrations, BOUND_LIMIT } from '@agimon-ai/po-contract/sqlite';
// Better Auth 1.7.12 schema and adapter over the host-admitted SQLite service.
import type { PoSqliteService } from '@agimon-ai/po-core/platform';
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from '@agimon-ai/po-persist/sqlite';
import type { BetterAuthOptions } from 'better-auth';
import {
  createAdapterFactory,
  type CleanedWhere,
  type CustomAdapter,
  type DBAdapter,
  type ModelTarget,
} from 'better-auth/adapters';
import { getSchema } from 'better-auth/db';

function identifier(name: string): string {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name)) throw new Error(`Invalid identifier: ${name}`);
  return `"${name}"`;
}

function value(input: unknown): SqliteValue {
  if (input === null || typeof input === 'string' || typeof input === 'number') return input;
  throw new Error(`Unsupported SQL value type: ${typeof input}`);
}

function whereSql(where: CleanedWhere[] = []): { sql: string; params: SqliteValue[] } {
  const params: SqliteValue[] = [];
  const clauses = where.map((item, index) => {
    const field = item.mode === 'insensitive' ? `LOWER(${identifier(item.field)})` : identifier(item.field);
    const placeholder = item.mode === 'insensitive' ? 'LOWER(?)' : '?';
    const prefix = index ? ` ${item.connector === 'OR' ? 'OR' : 'AND'} ` : '';
    if (item.value === null) return `${prefix}${field} IS ${item.operator === 'ne' ? 'NOT ' : ''}NULL`;
    if (item.operator === 'in' || item.operator === 'not_in') {
      if (!Array.isArray(item.value)) throw new Error('Expected array predicate');
      if (!item.value.length) return `${prefix}${item.operator === 'in' ? '0' : '1'}`;
      params.push(...item.value.map(value));
      return `${prefix}${field} ${item.operator === 'in' ? 'IN' : 'NOT IN'} (${item.value.map(() => placeholder).join(', ')})`;
    }
    if (['contains', 'starts_with', 'ends_with'].includes(item.operator)) {
      if (typeof item.value !== 'string') throw new Error('Expected string predicate');
      if (item.value === '') return `${prefix}${field} IS NOT NULL`;
      params.push(item.value);
      if (item.operator === 'contains') return `${prefix}instr(${field}, ${placeholder}) > 0`;
      if (item.operator === 'starts_with') return `${prefix}instr(${field}, ${placeholder}) = 1`;
      params.push(item.value);
      return `${prefix}substr(${field}, -length(${placeholder})) = ${placeholder}`;
    }
    const operators: Record<string, string> = { eq: '=', ne: '!=', gt: '>', gte: '>=', lt: '<', lte: '<=' };
    const operator = operators[item.operator];
    if (!operator) throw new Error(`Unsupported operator: ${item.operator}`);
    params.push(value(item.value));
    return `${prefix}${field} ${operator} ${placeholder}`;
  });
  return { sql: clauses.length ? ` WHERE ${clauses.join('')}` : '', params };
}

function custom(executor: SqliteExecutor): CustomAdapter {
  const rows = async <T>(sql: string, params: SqliteValue[]): Promise<T[]> =>
    (await executor.all(sql, ...params)) as T[];
  const mutate = async (model: string, where: CleanedWhere[], update?: Record<string, unknown>, many = false) => {
    const predicate = whereSql(where);
    const entries = Object.entries(update ?? {}).filter(([, entry]) => entry !== undefined);
    const sql = update
      ? `UPDATE ${identifier(model)} SET ${entries.map(([key]) => `${identifier(key)} = ?`).join(', ')}`
      : `DELETE FROM ${identifier(model)}`;
    const target = many
      ? predicate.sql
      : ` WHERE rowid IN (SELECT rowid FROM ${identifier(model)}${predicate.sql} LIMIT 1)`;
    return rows<Record<string, unknown>>(`${sql}${target} RETURNING *`, [
      ...entries.map(([, entry]) => value(entry)),
      ...predicate.params,
    ]);
  };
  return {
    async create({ model, data }) {
      const entries = Object.entries(data).filter(([, entry]) => entry !== undefined);
      const result = await rows<typeof data>(
        `INSERT INTO ${identifier(model)} (${entries.map(([key]) => identifier(key)).join(', ')}) VALUES (${entries.map(() => '?').join(', ')}) RETURNING *`,
        entries.map(([, entry]) => value(entry)),
      );
      return result[0]!;
    },
    async findOne<T>({ model, where }: ModelTarget & { where: CleanedWhere[] }): Promise<T | null> {
      const predicate = whereSql(where);
      return (await rows<T>(`SELECT * FROM ${identifier(model)}${predicate.sql} LIMIT 1`, predicate.params))[0] ?? null;
    },
    async findMany({ model, where, limit, offset, sortBy }) {
      const predicate = whereSql(where);
      const order = sortBy
        ? ` ORDER BY ${identifier(sortBy.field)} ${sortBy.direction === 'desc' ? 'DESC' : 'ASC'}`
        : '';
      return rows(`SELECT * FROM ${identifier(model)}${predicate.sql}${order} ${BOUND_LIMIT} OFFSET ?`, [
        ...predicate.params,
        limit ?? -1,
        offset ?? 0,
      ]);
    },
    async update({ model, where, update }) {
      return ((await mutate(model, where, update as Record<string, unknown>))[0] as typeof update) ?? null;
    },
    async updateMany({ model, where, update }) {
      return (await mutate(model, where, update, true)).length;
    },
    async delete({ model, where }) {
      await mutate(model, where);
    },
    async deleteMany({ model, where }) {
      return (await mutate(model, where, undefined, true)).length;
    },
    async count({ model, where }) {
      const predicate = whereSql(where);
      const result = await executor.get<{ n: number }>(
        `SELECT COUNT(*) AS n FROM ${identifier(model)}${predicate.sql}`,
        ...predicate.params,
      );
      return result!.n;
    },
  };
}

export function poAdapter(
  database: SqliteDatabase,
  scoped?: SqliteExecutor,
): (options: BetterAuthOptions) => DBAdapter {
  return (options: BetterAuthOptions) =>
    createAdapterFactory({
      config: {
        adapterId: 'po-sqlite',
        supportsDates: false,
        supportsBooleans: false,
        supportsJSON: false,
        supportsArrays: false,
        // Never re-enter the database from the transaction callback. Nested adapter
        // transactions reuse its executor instead of waiting on their own outer lock.
        transaction: async (callback) =>
          scoped
            ? callback(poAdapter(database, scoped)(options))
            : database.transaction((executor) => callback(poAdapter(database, executor)(options))),
      },
      adapter: () => custom(scoped ?? database),
    })(options);
}

// Plugins may be enabled on a later open. Only index fields admitted by this schema.
const authIndexes: Record<string, string[][]> = {
  member: [
    ['organizationId', 'userId'],
    ['userId', 'organizationId'],
  ],
  session: [['userId'], ['expiresAt']],
  account: [['userId'], ['providerId', 'accountId']],
  verification: [['identifier'], ['expiresAt']],
  invitation: [['organizationId'], ['email', 'status']],
  passkey: [['userId'], ['credentialID']],
  twoFactor: [['userId']],
  deviceCode: [['deviceCode'], ['userCode']],
};

export async function openIdentity(
  service: PoSqliteService,
  options: BetterAuthOptions,
  filename = 'identity.sqlite',
): Promise<SqliteDatabase> {
  const schema = Object.entries(getSchema(options));
  const tables = schema.map(([model, table]) => {
    const columns = [
      '"id" TEXT PRIMARY KEY',
      ...Object.entries(table.fields).map(([field, attribute]) => {
        const type = attribute.type === 'number' || attribute.type === 'boolean' ? 'INTEGER' : 'TEXT';
        return `${identifier(field)} ${type}${attribute.required ? ' NOT NULL' : ''}${attribute.unique ? ' UNIQUE' : ''}`;
      }),
    ];
    return `CREATE TABLE IF NOT EXISTS ${identifier(model)} (${columns.join(', ')})`;
  });
  // The first-workspace marker is durable and unique, not an in-memory mutex.
  const statements = [
    ...tables,
    'CREATE TABLE first_workspace (marker TEXT PRIMARY KEY, organizationId TEXT NOT NULL)',
  ];
  const database = await service.open(filename, BACKGROUND_CONTEXT);
  try {
    await applySqliteMigrations(database, [{ version: 1, statements }], { table: 'identity_migrations' });
    // A plugin enabled after the first open brings its tables here.
    for (const table of tables) await database.run(table);
    // A plugin field added later becomes a nullable column: SQLite cannot add NOT NULL without a default.
    for (const [model, table] of schema) {
      const present = new Set(
        (await database.all<{ name: string }>(`PRAGMA table_info(${identifier(model)})`)).map((column) => column.name),
      );
      for (const [field, attribute] of Object.entries(table.fields))
        if (!present.has(field))
          await database.run(
            `ALTER TABLE ${identifier(model)} ADD COLUMN ${identifier(field)} ${attribute.type === 'number' || attribute.type === 'boolean' ? 'INTEGER' : 'TEXT'}`,
          );
      for (const fields of authIndexes[model] ?? [])
        if (fields.every((field) => Object.hasOwn(table.fields, field))) {
          const name = identifier(['identity_auth', model, ...fields].join('_'));
          await database.run(
            `CREATE INDEX IF NOT EXISTS ${name} ON ${identifier(model)}(${fields.map(identifier).join(',')})`,
          );
        }
    }
  } catch (error) {
    await database.close();
    throw error;
  }
  return database;
}
