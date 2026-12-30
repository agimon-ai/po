import { createHash } from 'node:crypto';

import { getTableColumns, type Table } from 'drizzle-orm';

import type { Model } from './history';

/** Drizzle's own bytes type and a custom one hold the same application value. */
const kind = (dataType: string) => (dataType === 'buffer' || dataType === 'custom' ? 'binary' : dataType);

const describe = (tables: Record<string, Table>, exceptions: readonly string[]) =>
  Object.entries(tables)
    .filter(([table]) => !exceptions.includes(table))
    .map(([table, value]) => ({
      table,
      columns: Object.entries(getTableColumns(value))
        .filter(([column]) => !exceptions.includes(`${table}.${column}`))
        .map(([column, { dataType, notNull }]) => ({ column, kind: kind(dataType), notNull }))
        .sort((a, b) => (a.column < b.column ? -1 : 1)),
    }))
    .sort((a, b) => (a.table < b.table ? -1 : 1));

/**
 * Hashes the tables, columns, value kinds and nullability services may rely on. The types already prove both dialects
 * match; this repeats the check on the built values, which an override compiled elsewhere must also satisfy.
 */
export function portableContract({ name, sqlite, postgres }: Model): string {
  const exceptions = [...(sqlite?.exceptions ?? []), ...(postgres?.exceptions ?? [])];
  // A host override holds only PostgreSQL. Its hash is then compared with the one the package published.
  const canonical = JSON.stringify(describe((sqlite ?? postgres)!.tables, exceptions));
  if (sqlite && postgres && JSON.stringify(describe(postgres.tables, exceptions)) !== canonical)
    throw new Error(`Model ${name}: the PostgreSQL tables do not match the canonical SQLite tables`);
  return createHash('sha256').update(canonical).digest('hex');
}
