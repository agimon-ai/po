import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { isDeepStrictEqual } from 'node:util';

import { formatPluginDbObjectName, migrationChecksum, type DbGeneratedMigration } from '@agimon-ai/po-contract/db';
import {
  type DrizzleSnapshotJSON,
  type DrizzleSQLiteSnapshotJSON,
  generateDrizzleJson,
  generateMigration,
  generateSQLiteDrizzleJson,
  generateSQLiteMigration,
} from 'drizzle-kit/api';
import { getTableName, type Table } from 'drizzle-orm';

import { portableContract } from './contract';
import type { ModelDialect as Dialect, ModelRoutes } from './routes';

export interface DialectTables {
  readonly tables: Record<string, Table>;
  readonly extensions: readonly string[];
  /** Tables or `table.column` names this dialect declares for itself. */
  readonly exceptions: readonly string[];
}
export type Model = { readonly name: string } & { [D in Dialect]?: DialectTables };
type Snapshot = { postgres: DrizzleSnapshotJSON; sqlite: DrizzleSQLiteSnapshotJSON }[Dialect];
interface Revision {
  id: string;
  checksum: string;
  extensions: string[];
}
const lock = 'migrations.lock.json';
const json = (value: unknown) => JSON.stringify(value, null, 2) + '\n';
const lf = (s: string) => s.replace(/\r\n?/gu, '\n');
function identify(snapshot: Snapshot, prevId: string, extensions: string[]) {
  snapshot.prevId = prevId;
  snapshot.id = '';
  const hash = createHash('sha256')
    .update(json([snapshot, extensions]))
    .digest('hex');
  snapshot.id = [hash.slice(0, 8), hash.slice(8, 12), hash.slice(12, 16), hash.slice(16, 20), hash.slice(20, 32)].join(
    '-',
  );
}
const tableOptions = /^-- po-table-options (\w+) (STRICT, WITHOUT ROWID|STRICT|WITHOUT ROWID)$/u;
function withExtensions(ddl: string[], extensions: string[]) {
  const statements = ddl.map(lf);
  for (const extension of extensions) {
    const match = tableOptions.exec(extension);
    if (!match) {
      statements.push(extension);
      continue;
    }
    const table = match[1]!;
    const index = statements.findIndex(
      (sql) =>
        /^CREATE TABLE\s+/iu.test(sql) && sql.split(/\s+/u)[2]?.replaceAll(String.fromCharCode(96), '') === table,
    );
    if (index < 0 || !/\);\s*$/u.test(statements[index]!))
      throw new Error('Expected new SQLite table for ' + extension);
    statements[index] = statements[index]!.replace(/\);(\s*)$/u, ') ' + match[2] + ';$1');
  }
  return statements;
}
function validate(prefix: string, dialect: Dialect, snapshot: Snapshot, extensions: string[]) {
  const names = new Set<string>();
  function claim(name: string) {
    if (!name.startsWith(prefix + '_') || !/^[a-z][a-z0-9_]{0,62}$/u.test(name) || names.has(name))
      throw new Error('Invalid or duplicate ' + dialect + ' schema object: ' + name);
    names.add(name);
  }
  for (const table of Object.values<Snapshot['tables'][string]>(snapshot.tables)) {
    if ('schema' in table && table.schema) throw new Error('Explicit schema outside model: ' + table.schema);
    claim(table.name);
    // Kit synthesizes constraint names from every participating column, including referenced tables.
    for (const group of [table.foreignKeys, table.compositePrimaryKeys, table.uniqueConstraints]) {
      const constraints: Record<string, { name: string }> = group ?? {};
      for (const [key, value] of Object.entries(constraints)) {
        if (!key.startsWith(prefix + '_') || key.length <= 63) continue;
        const short = formatPluginDbObjectName(prefix, key.slice(prefix.length + 1));
        if (Object.hasOwn(constraints, short)) throw new Error('Duplicate constraint: ' + short);
        delete constraints[key];
        constraints[short] = { ...value, name: short };
      }
    }
    for (const objects of [
      table.indexes,
      table.foreignKeys,
      table.compositePrimaryKeys,
      table.uniqueConstraints,
      table.checkConstraints,
    ])
      for (const name of Object.keys(objects ?? {})) claim(name);
    for (const fk of Object.values<{ tableTo: string; schemaTo?: string }>(table.foreignKeys))
      if (fk.schemaTo || !fk.tableTo.startsWith(prefix + '_'))
        throw new Error('Foreign key outside model: ' + fk.tableTo);
  }
  for (const statement of extensions) {
    const sql = statement.trim().replaceAll('"', '').replaceAll(String.fromCharCode(96), '');
    if (dialect === 'sqlite' && tableOptions.test(statement)) continue;
    const generated =
      dialect === 'postgres' &&
      /^ALTER\s+TABLE\s+(\w+)\s+ADD\s+COLUMN\s+\w+\s+tsvector\s+GENERATED\s+ALWAYS\s+AS\s*\(.+\)\s+STORED;?$/isu.exec(
        sql,
      );
    if (generated && !generated[1]!.startsWith(prefix + '_')) throw new Error('Generated column outside namespace');
    const create =
      /^CREATE\s+((?:UNIQUE\s+)?INDEX|TRIGGER|VIEW|VIRTUAL\s+TABLE)\s+(?:IF\s+NOT\s+EXISTS\s+)?(\w+)\b/iu.exec(sql);
    const seed = /^INSERT\s+(?:OR\s+IGNORE\s+)?INTO\s+(\w+)\b/iu.exec(sql);
    const trigger = create?.[1]?.toUpperCase() === 'TRIGGER';
    if (
      statement.includes('\0') ||
      (!create && !seed && !generated) ||
      (trigger ? !/\bEND\s*;?$/iu.test(sql) : sql.replace(/;$/u, '').includes(';')) ||
      (/VIRTUAL\s+TABLE/iu.test(sql) && (dialect !== 'sqlite' || !/\bUSING\s+fts5\s*\(/iu.test(sql)))
    )
      throw new Error('Unsupported ' + dialect + ' dialect extension: ' + statement);
    if (create) claim(create[2]!);
    for (const match of sql.matchAll(/\b(?:INTO|FROM|JOIN|UPDATE|ON)\s+(\w+)/giu)) {
      const target = match[1]!;
      if (!/^(?:conflict|delete|update|insert|of|on|set)$/iu.test(target) && !target.startsWith(prefix + '_'))
        throw new Error('Dialect extension outside model namespace: ' + target);
    }
  }
}
/** Never enter Kit's interactive rename resolvers. */
function additive(previous: Snapshot, next: Snapshot) {
  for (const [key, table] of Object.entries<Snapshot['tables'][string]>(previous.tables)) {
    const updated = next.tables[key];
    if (!updated) throw new Error('Destructive table drop or rename requires review: ' + key);
    for (const field of [
      'columns',
      'indexes',
      'foreignKeys',
      'uniqueConstraints',
      'compositePrimaryKeys',
      'checkConstraints',
    ] as const) {
      const current = updated[field] as Record<string, unknown>;
      for (const [name, value] of Object.entries(table[field] ?? {}))
        if (!isDeepStrictEqual(value, current?.[name]))
          throw new Error('Destructive change or rename requires review: ' + key + '.' + name);
    }
  }
}
export async function compileHistory(
  ownerPackage: string,
  prefix: string,
  models: Model[],
  { dialects }: Pick<ModelRoutes, 'dialects'>,
) {
  const files: Record<string, string> = {};
  const migrations: { [D in Dialect]?: DbGeneratedMigration[] } = {};
  const revisions: { [D in Dialect]?: Revision[] } = {};
  const old = fs.existsSync('drizzle/' + lock) ? fs.readFileSync('drizzle/' + lock, 'utf8') : undefined;
  const committed: typeof revisions = old === undefined ? {} : JSON.parse(old).revisions;
  const dropped = Object.keys(committed).find((dialect) => !dialects.includes(dialect as Dialect));
  if (dropped) throw new Error('Missing models for shipped ' + dropped + ' history');
  for (const dialect of dialects) {
    const shipped = committed[dialect] ?? [];
    const appended: Revision[] = [];
    const steps: DbGeneratedMigration[] = [];
    if (!Array.isArray(shipped) || (dialect in committed && !shipped.length))
      throw new Error('Invalid migration lock: ' + dialect);
    const schema: Record<string, Table> = Object.create(null);
    const logical = new Set<string>();
    for (const model of models)
      for (const [key, table] of Object.entries(model[dialect]!.tables)) {
        const name = getTableName(table);
        if (logical.has(key) || schema[name]) throw new Error('Duplicate model table: ' + key + ' (' + name + ')');
        logical.add(key);
        schema[name] = table;
      }
    const snapshot = async (tables: Record<string, Table>): Promise<Snapshot> =>
      JSON.parse(json(await (dialect === 'sqlite' ? generateSQLiteDrizzleJson(tables) : generateDrizzleJson(tables))));
    let previous = await snapshot({});
    identify(previous, '00000000-0000-0000-0000-000000000000', []);
    let prior: string[] = [];
    // Replay every committed diff to verify exact SQL and statement boundaries before appending.
    for (let i = 0; i <= shipped.length; i++) {
      const revision = shipped[i];
      const version = i + 1;
      const name = i === 0 ? 'baseline' : 'additive';
      const base = dialect + '/' + String(version).padStart(4, '0') + '_' + name;
      const file = base + '.snapshot.json';
      if (revision && !fs.existsSync('drizzle/' + base + '.sql')) throw new Error('Missing committed SQL: ' + base);
      const extensions = revision?.extensions ?? models.flatMap((model) => model[dialect]!.extensions.map(lf));
      const next: Snapshot = revision ? JSON.parse(fs.readFileSync('drizzle/' + file, 'utf8')) : await snapshot(schema);
      if (!revision && (!logical.size || Object.keys(next.tables).length !== logical.size))
        throw new Error('Expected ' + dialect + ' model tables');
      validate(prefix, dialect, next, extensions);
      if (prior.some((sql, index) => extensions[index] !== sql))
        throw new Error('Destructive extension change requires review');
      additive(previous, next);
      identify(next, previous.id, extensions);
      if (
        !revision &&
        isDeepStrictEqual({ ...next, id: '', prevId: '' }, { ...previous, id: '', prevId: '' }) &&
        extensions.length === prior.length
      )
        break;
      const ddl =
        previous.dialect === 'sqlite' && next.dialect === 'sqlite'
          ? await generateSQLiteMigration(previous, next)
          : previous.dialect === 'postgresql' && next.dialect === 'postgresql'
            ? (await generateMigration(previous, next)).map((sql) =>
                // Kit qualifies default-schema FKs, but the host selects the schema via search_path.
                sql.startsWith('ALTER TABLE ') && sql.includes(' FOREIGN KEY ')
                  ? sql.replace(' REFERENCES "public".', ' REFERENCES ')
                  : sql,
              )
            : [];
      const statements = withExtensions(ddl, extensions.slice(prior.length));
      if (!statements.length || ddl.some((sql) => /^\s*(?:DROP|ALTER\s+TABLE\s+\S+\s+(?:RENAME|DROP))\b/iu.test(sql)))
        throw new Error('Unsupported or destructive ' + dialect + ' migration requires review');
      const migration = { version, name, statements };
      const checksum = await migrationChecksum(migration);
      const entry = { id: next.id, checksum, extensions };
      if (revision && !isDeepStrictEqual(entry, revision)) throw new Error('Tampered migration lock: ' + base);
      appended.push(entry);
      steps.push({ ...migration, checksum });
      files[file] = json(next);
      files[base + '.sql'] = statements.join('\n--> statement-breakpoint\n') + '\n';
      previous = next;
      prior = extensions;
    }
    revisions[dialect] = appended;
    migrations[dialect] = steps;
  }
  if (migrations.sqlite && migrations.postgres && migrations.postgres.length !== migrations.sqlite.length)
    throw new Error('Unpaired dialect histories: every revision needs a SQLite and a PostgreSQL migration');
  files[lock] = json({ version: 1, ownerPackage, prefix, revisions });
  if (old !== undefined && old !== json({ version: 1, ownerPackage, prefix, revisions: committed }))
    throw new Error('Invalid migration lock');
  return {
    files,
    contribution: { ownerPackage, prefix, migrations },
    models: models.map((model) => ({ name: model.name, contract: portableContract(model) })),
  };
}
