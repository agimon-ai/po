import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { poEdgePortable } from '../../src/rules/edgePortable.js';
import {
  poDbMigrationsLocked,
  poDbModelLayout,
  poDbPortableQuery,
  poDbDialectRuntimeBoundary,
  poDbModelImportBoundary,
  poDbNoMutateHandle,
  poDbNoRawDrizzleDrivers,
  poDbNoRawSqlite,
} from '../../src/rules/poDb.js';
import allowlist from '../../src/rules/poDbRawSqliteAllowlist.json' with { type: 'json' };

const roots: string[] = [];
function pkg(name: string, files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-db-rules-'));
  roots.push(root);
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name }));
  for (const [relative, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
    fs.writeFileSync(path.join(root, relative), text);
  }
  return root;
}
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

const ownerManifest = JSON.stringify({
  name: '@agimon-ai/po-thing',
  poServer: { migrations: { namespaces: [{ prefix: 'notes', dialects: ['sqlite', 'postgres'] }] } },
});

describe('po-db lint rules', () => {
  it('requires ownership and lock artifacts even when no lock exists to lint', () => {
    const root = pkg('@agimon-ai/po-thing', {
      'src/extensions/(backend)/model/notes.server.ts': 'export default {};',
    });
    const file = path.join(root, 'package.json');
    expect(poDbMigrationsLocked.check?.(file, root)).toContain('ownership');
    fs.writeFileSync(file, ownerManifest);
    expect(poDbMigrationsLocked.check?.(file, root)).toContain('Missing');
  });

  it('requires stores using po-db to declare migration ownership', () => {
    const root = pkg('@agimon-ai/po-thing', { 'src/store.ts': 'usePoDb(scope, options)' });
    expect(poDbMigrationsLocked.check?.(path.join(root, 'src/store.ts'), root)).toContain('ownership');
  });

  it('restricts issuer storage to the injected contract at the issuer composition root', () => {
    const root = pkg('@agimon-ai/po-auth-server', {
      'src/extensions/server.ts': 'PO_SQLITE_CONTRACT',
      'src/store.ts': 'PO_SQLITE_CONTRACT',
    });
    const server = path.join(root, 'src/extensions/server.ts');
    expect(poDbNoRawSqlite.check?.(server, root)).toBeNull();
    expect(poDbNoRawSqlite.check?.(path.join(root, 'src/store.ts'), root)).toContain('Keep host rows');
    fs.writeFileSync(server, "await import('node:sqlite')");
    expect(poDbNoRawSqlite.check?.(server, root)).toContain('node:sqlite');
  });

  it('rejects direct runtime drivers in portable stores', () => {
    const root = pkg('@agimon-ai/po-thing', {
      'src/store.ts': "require('better-sqlite3'); import('drizzle-orm/pglite')",
    });
    const store = path.join(root, 'src/store.ts');
    expect(poDbNoRawSqlite.check?.(store, root)).toContain('better-sqlite3');
    expect(poDbNoRawDrizzleDrivers.check?.(store, root)).toContain('pglite');
  });
  it('bans raw Drizzle drivers in src and allows the po-db bridge', () => {
    const root = pkg('@agimon-ai/po-thing', {
      'src/bad.ts': "import { drizzle } from 'drizzle-orm/better-sqlite3';",
      'src/good.ts': "import { sqliteTable } from 'drizzle-orm/sqlite-core';",
    });
    expect(poDbNoRawDrizzleDrivers.check?.(path.join(root, 'src/bad.ts'), root)).toContain(
      'drizzle-orm/better-sqlite3',
    );
    expect(poDbNoRawDrizzleDrivers.check?.(path.join(root, 'src/good.ts'), root)).toBeNull();
  });

  it('refuses PO_SQLITE_CONTRACT in a plugin unless grandfathered, and owners are exempt', () => {
    const plugin = pkg('@agimon-ai/po-new-plugin', {
      'src/root.ts': "import { PO_SQLITE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';",
    });
    expect(poDbNoRawSqlite.check?.(path.join(plugin, 'src/root.ts'), plugin)).toContain('Keep host rows in po/db');
    for (const key of allowlist.shrinkOnly as string[]) {
      const split = key.indexOf('/src/');
      const file = key.slice(split + 1);
      const grandfathered = pkg(key.slice(0, split), { [file]: 'const x = 1;' });
      expect(poDbNoRawSqlite.check?.(path.join(grandfathered, file), grandfathered)).toContain(
        'Remove it from poDbRawSqliteAllowlist.json',
      );
    }
    const owner = pkg('@agimon-ai/po-db', { 'src/a.ts': 'PO_SQLITE_CONTRACT' });
    expect(poDbNoRawSqlite.check?.(path.join(owner, 'src/a.ts'), owner)).toBeNull();
  });

  it('ratchets legacy raw SQLite imports by exact driver and file', () => {
    for (const [key, driver] of Object.entries(allowlist.drivers)) {
      const index = key.indexOf('/src/');
      const relative = key.slice(index + 1);
      const root = pkg(key.slice(0, index), { [relative]: "import '" + driver + "';" });
      const file = path.join(root, relative);
      expect(poDbNoRawSqlite.check?.(file, root)).toBeNull();
      fs.appendFileSync(file, "import 'better-sqlite3';");
      expect(poDbNoRawSqlite.check?.(file, root)).toContain('better-sqlite3');
      fs.writeFileSync(file, 'export {};');
      expect(poDbNoRawSqlite.check?.(file, root)).toContain('Remove it');
    }
  });

  it('flags a mutated PoDb handle', () => {
    const root = pkg('@agimon-ai/po-thing', {
      'src/bad.ts':
        "import type { PoDb } from '@agimon-ai/po-db';\nconst MIGRATED = Symbol();\n(db as never)[MIGRATED] = true;",
      'src/good.ts': "import type { PoDb } from '@agimon-ai/po-db';\nconst cache = new WeakMap<PoDb, true>();",
    });
    expect(poDbNoMutateHandle.check?.(path.join(root, 'src/bad.ts'), root)).toContain('WeakMap');
    expect(poDbNoMutateHandle.check?.(path.join(root, 'src/good.ts'), root)).toBeNull();
  });

  it('requires matching generated dual-dialect revisions', () => {
    const rev = { id: 'v1', checksum: 'aaa', extensions: [] };
    const data = {
      version: 1,
      ownerPackage: '@agimon-ai/po-thing',
      prefix: 'notes',
      revisions: { sqlite: [rev], postgres: [rev] },
    };
    const root = pkg(data.ownerPackage, {
      'package.json': ownerManifest,
      'src/extensions/(backend)/model/notes.server.ts': '',
      'drizzle/migrations.lock.json': JSON.stringify(data),
    });
    const lock = path.join(root, 'drizzle/migrations.lock.json');
    const check = () => poDbMigrationsLocked.check?.(lock, root);
    expect(check()).toBeNull();
    for (const change of [
      { prefix: 'other' },
      { ownerPackage: 'foreign' },
      { revisions: { sqlite: [rev] } },
      { revisions: { sqlite: [rev, rev], postgres: [rev] } },
    ]) {
      fs.writeFileSync(lock, JSON.stringify({ ...data, ...change }));
      expect(check()).toBeTruthy();
    }
    fs.writeFileSync(lock, '{');
    expect(check()).toContain('not valid JSON');
  });
  it.each([
    "import { PO_DB_CONTRACT as raw } from '@agimon-ai/po-db'",
    "import {createPoDb} from '@agimon-ai/po-db'",
    "db.namespace('other')",
    "import type { DbConnection as Raw } from '@agimon-ai/po-contract/db'",
    "import {poPgDrizzle} from '@agimon-ai/po-db/drizzle'",
    "usePoDb(scope,{ownerPackage:'other'})",
    "import('@agimon-ai/po-other/schema')",
    "export * from '../../other/src/services/store/schema.js'",
    "import schema from './extensions/(backend)/model/store.server'",
  ])('rejects unscoped storage: %s', (source) => {
    const root = pkg('@agimon-ai/po-thing', { 'src/store.ts': source });
    expect(poDbMigrationsLocked.check?.(path.join(root, 'src/store.ts'), root)).toBeTruthy();
  });
  it('allows local bound queries and host composition', () => {
    for (const [name, source] of [
      ['@agimon-ai/po-thing', "import {schema} from './services/store/schema'; db.sqlite(schema).select()"],
      ['@agimon-ai/po-cli', 'scope.resolve(PO_DB_CONTRACT)'],
    ] as const) {
      const root = pkg(name, { 'src/store.ts': source });
      expect(poDbMigrationsLocked.check?.(path.join(root, 'src/store.ts'), root)).toBeNull();
    }
  });
});

describe('split models', () => {
  const route = 'src/extensions/(backend)/model/';
  it.each(['notes.server.ts', 'notes.mysql.server.ts', 'notes.postgres.server.ts', 'nested/notes.sqlite.server.ts'])(
    'rejects invalid route %s',
    (file) => {
      const root = pkg('third-party', {
        [route + file]: '',
        ...(file.startsWith('nested') ? { [route + 'notes.sqlite.server.ts']: '' } : {}),
      });
      expect(poDbModelLayout.check?.(path.join(root, 'package.json'), root)).toBeTruthy();
    },
  );
  it('allows SQLite only ownership and version 2 manifests', () => {
    const root = pkg('third-party', {
      'package.json': JSON.stringify({
        name: 'third-party',
        poServer: { migrations: { version: 2, namespaces: [{ prefix: 'notes', dialects: ['sqlite'] }] } },
      }),
      [route + 'notes.sqlite.server.ts']:
        "import {schema} from '../../../services/store/schema.sqlite'; export default schema;",
      'src/services/store/schema.sqlite.ts': "import {defineSqliteModel} from '@agimon-ai/po-db-sqlite/schema';",
      'drizzle/migrations.lock.json': JSON.stringify({
        version: 1,
        ownerPackage: 'third-party',
        prefix: 'notes',
        revisions: { sqlite: [{ id: 'v1', checksum: 'x', extensions: [] }] },
      }),
    });
    for (const relative of ['package.json', route + 'notes.sqlite.server.ts', 'src/services/store/schema.sqlite.ts'])
      for (const rule of [poDbModelLayout, poDbMigrationsLocked, poDbModelImportBoundary])
        expect(rule.check?.(path.join(root, relative), root)).toBeNull();
  });
  it.each([
    "export {schema as data} from './schema.sqlite'",
    "import * as x from './schema.postgres.js'",
    "export * from './notes.sqlite.server'",
    "import('../../generated/models.postgres')",
  ])('blocks physical values: %s', (source) => {
    const root = pkg('third-party', {
      'src/index.ts': source,
      'src/types.ts': "import type * as data from './schema.sqlite'; export type {schema} from './schema.postgres'",
    });
    expect(poDbModelImportBoundary.check?.(path.join(root, 'src/index.ts'), root)).toBeTruthy();
    expect(poDbModelImportBoundary.check?.(path.join(root, 'src/types.ts'), root)).toBeNull();
  });
  it.each([
    ['@agimon-ai/po-db', 'drizzle-orm/sqlite-core'],
    ['third-party', 'pg'],
    ['third-party', '@agimon-ai/po-db-postgres'],
  ])('isolates dialect imports %s %s', (name, spec) => {
    const root = pkg(name, {
      'src/store.edge.ts': "export * as data from '" + spec + "'",
      'src/types.edge.ts': "import type * as data from '" + spec + "'",
    });
    expect(poDbDialectRuntimeBoundary.check?.(path.join(root, 'src/store.edge.ts'), root)).toBeTruthy();
    expect(poDbDialectRuntimeBoundary.check?.(path.join(root, 'src/types.edge.ts'), root)).toBeNull();
  });
  it.each([
    "import {PgDialect as D} from 'drizzle-orm/pg-core';new D()",
    "import type {ScopedPoDbTransaction as T} from '@agimon-ai/po-db';function f(t:T){t.sqlite()}",
  ])('rejects aliases: %s', (source) => {
    const root = pkg('third-party', { 'src/store.ts': source });
    expect(poDbPortableQuery.check?.(path.join(root, 'src/store.ts'), root)).toBeTruthy();
  });
  function query(source: string) {
    const root = pkg('third-party', {
      'src/api.ts': "export {usePoDb as connect} from '@agimon-ai/po-db';",
      'src/store.ts':
        "import * as api from './api'; api.connect(scope,{onBind(handle){const q=handle.query<Model>('notes'); const {db:store}=q;" +
        source +
        '}});',
    });
    return poDbPortableQuery.check?.(path.join(root, 'src/store.ts'), root);
  }
  it.each([
    'handle.sqlite()',
    'handle.postgres()',
    'handle.drizzle()',
    'store.select().all()',
    'store.insert(t).values(x).run()',
    'q.db.select().get()',
    "if(handle.dialect==='sqlite'){}",

    'handle.transaction(tx=>tx.sqlite())',
  ])('rejects nonportable query %s', (source) => expect(query(source)).toBeTruthy());
  it('allows variant callbacks, values and unrelated receivers', () =>
    expect(
      query(
        'store.insert(t).values(x); q.variant({sqlite:({db})=>db.select().all()});function f(handle){handle.sqlite();} const db=other();db.get();',
      ),
    ).toBeNull());
});

describe('database host boundaries', () => {
  it.each([
    ['po-cli', 'src/builders/server/hostDatabase.ts', '../../../generated/migrations.postgres'],
    ['po-cloudflare', 'src/composition/registry.ts', '@agimon-ai/po-registry/extensions/models.sqlite'],
  ])('permits generated artifacts only at %s composition', (name, file, spec) => {
    const source = "import data from '" + spec + "'";
    const root = pkg('@agimon-ai/' + name, { [file]: source, 'src/services/store.ts': source });
    expect(poDbModelImportBoundary.check?.(path.join(root, file), root)).toBeNull();
    expect(poDbModelImportBoundary.check?.(path.join(root, 'src/services/store.ts'), root)).toBeTruthy();
    fs.writeFileSync(path.join(root, file), "import {schema} from './schema.sqlite'");
    expect(poDbModelImportBoundary.check?.(path.join(root, file), root)).toBeTruthy();
  });
  it('permits session persistence to use the host connection', () => {
    const root = pkg('@agimon-ai/po-persist', {
      'src/store.ts': "import type {DbConnection} from '@agimon-ai/po-contract/db'",
    });
    expect(poDbMigrationsLocked.check?.(path.join(root, 'src/store.ts'), root)).toBeNull();
  });
  it.each([
    ['po-db-postgres', 'src/services/postgresAdapter/index.ts', "import pg from 'pg'", poEdgePortable],
    ['po-logsink', 'src/models/schema.ts', "import {sqliteTable} from 'drizzle-orm/sqlite-core'", poDbPortableQuery],
  ] as const)('permits only the designated %s module', (name, file, source, rule) => {
    const root = pkg('@agimon-ai/' + name, { [file]: source, 'src/services/store.ts': source });
    expect(rule.check?.(path.join(root, file), root)).toBeNull();
    expect(rule.check?.(path.join(root, 'src/services/store.ts'), root)).toBeTruthy();
  });
});
