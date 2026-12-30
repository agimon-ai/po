import { readFileSync } from 'node:fs';

import { sanitizePluginDbPrefix, type DbConnection, type DbValue } from '@agimon-ai/po-contract/db';
import { postgresDrizzle } from '@agimon-ai/po-db-postgres';
import { sqliteDrizzle } from '@agimon-ai/po-db-sqlite';
import { createTestPoDb } from '@agimon-ai/po-db/testing';
import { and, eq, getTableName, type SQL } from 'drizzle-orm';
import { getTableConfig as pgConfig } from 'drizzle-orm/pg-core';
import { getTableConfig as sqliteConfig } from 'drizzle-orm/sqlite-core';
import { it, expect } from 'vitest';

import { schema as postgres } from '../src/services/registry/schema.postgres';
import { schema as sqlite } from '../src/services/registry/schema.sqlite';
import { postgresUrl, withPostgres } from './contentionDatabase';

const prefix = sanitizePluginDbPrefix('@agimon-ai/po-registry');
const tables = { sqlite: sqlite.bind(prefix), postgres: postgres.bind(prefix) };
async function verify(connection: DbConnection) {
  const pg = connection.dialect === 'postgres';
  const t = pg ? tables.postgres : tables.sqlite;
  const { openSessions: s, ports: p, processes: r, runtimeLocks: l } = t;
  const fixtures = [
    [s, "'home', k, 1,1,k,k,k,'/test',null,null,'[]',null,null,null,'{}',null,i,i"],
    [p, "'scope',k,'tool',k,1,null,i,k,k,'claimed',45000,null"],
    [r, "'scope',k,'tool',k,1,null,k,k,i,k,null,0,'active','test'"],
    [l, "'scope',k,k,1,k,'starting',45000,null"],
  ] as const;
  for (const [table, values] of fixtures) {
    const name = getTableName(table);
    await connection.exec(
      'WITH RECURSIVE ids(i) AS (VALUES (1) UNION ALL SELECT i+1 FROM ids WHERE i<4096) INSERT INTO ' +
        name +
        ' SELECT ' +
        values +
        " FROM (SELECT i,'key-' || i AS k FROM ids) AS data",
    );
    await connection.exec('ANALYZE ' + name);
  }
  const key = 'key-1234';
  const probes: ['openSessions' | 'ports' | 'processes' | 'runtimeLocks', SQL, string | number, string][] = [
    ['openSessions', eq(s.sessionId, key), key, 'session_id'],
    ['openSessions', eq(s.workspaceId, key), key, 'workspace_id'],
    ['openSessions', eq(s.parentSessionId, key), key, 'parent_session_id'],
    ['openSessions', eq(s.coordinatorSessionId, key), key, 'coordinator_session_id'],
    ['ports', eq(p.port, 1234), 1234, 'port'],
    ['ports', eq(p.serviceKey, key), key, 'service_key'],
    ['ports', eq(p.leaseId, key), key, 'lease_id'],
    ['processes', eq(r.resourceKey, key), key, 'resource_key'],
    ['processes', eq(r.leaseId, key), key, 'lease_id'],
    ['runtimeLocks', eq(l.lockKey, key), key, 'lock_key'],
  ];
  for (const [name, condition, value, column] of probes) {
    const scope = name === 'openSessions' ? 'home' : 'scope';
    const where = and(name === 'openSessions' ? eq(s.homeScope, scope) : eq(t[name].authorityScope, scope), condition);
    const { sql, params } = pg
      ? postgresDrizzle(connection).select().from(tables.postgres[name]).where(where).toSQL()
      : sqliteDrizzle(connection).select().from(tables.sqlite[name]).where(where).toSQL();
    expect(params).toEqual([scope, value]);
    expect(await connection.all(sql, ...(params as DbValue[]))).toHaveLength(1);
    if (pg) {
      const rows = await connection.all('EXPLAIN (FORMAT JSON) ' + sql, ...(params as DbValue[]));
      const plan = JSON.stringify(rows);
      expect(plan).toContain('Index Name');
      expect(plan).toMatch(new RegExp('Index Cond[^}]*' + column + ' ='));
    } else {
      const rows = await connection.all<{ detail: string }>('EXPLAIN QUERY PLAN ' + sql, ...(params as DbValue[]));
      expect(rows[0].detail).toContain('SEARCH ' + getTableName(t[name]) + ' USING INDEX');
      expect(rows[0].detail).toContain('AND ' + column + '=?');
    }
  }
}
it('uses selective SQLite registry indexes', async () => {
  const db = await createTestPoDb();
  try {
    await db.connection.exec(readFileSync(new URL('../drizzle/sqlite/0001_baseline.sql', import.meta.url), 'utf8'));
    await verify(db.connection);
  } finally {
    await db.close();
  }
});
it.skipIf(!postgresUrl)('uses selective PostgreSQL registry indexes', () => withPostgres(verify), 30000);

it('binds matching registry indexes and uniqueness constraints for both dialects', () => {
  for (const key of Object.keys(tables.sqlite) as (keyof typeof tables.sqlite)[]) {
    const sqlite = sqliteConfig(tables.sqlite[key]);
    const pg = pgConfig(tables.postgres[key]);
    expect(
      pg.indexes.map(({ config }) => [
        config.name,
        config.unique,
        config.columns.map((c) => ('name' in c ? c.name : null)),
      ]),
    ).toEqual(
      sqlite.indexes.map(({ config }) => [
        config.name,
        config.unique,
        config.columns.map((c) => ('name' in c ? c.name : null)),
      ]),
    );
  }
});
