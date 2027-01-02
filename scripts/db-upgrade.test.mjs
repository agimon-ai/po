import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

import { migrationChecksum, sanitizePluginDbPrefix } from '../packages/core/po-contract/dist/db.js';
import { migrationRunner } from '../packages/foundations/po-db/dist/index.mjs';
import { createTestPoDb } from '../packages/foundations/po-db/dist/testing.mjs';
import { createPostgresDbAdapter } from '../packages/hosts/po-db-postgres/dist/index.mjs';
import { pglitePool } from '../packages/hosts/po-db-postgres/dist/testing.mjs';

// Keep the approval roster independent of discovery: a missing bundle must fail the gate.
const owners = [
  'layers/agent/po-task',
  'layers/agent/po-user-feedback',
  'layers/automation/po-calendar',
  'layers/automation/po-workflow',
  'layers/dev/po-ios',
  'packages/cli/po-cli',
  'packages/default/po-log',
  'packages/foundations/po-approval',
  'packages/foundations/po-audit-trail',
  'packages/foundations/po-blocker',
  'packages/foundations/po-environment',
  'packages/foundations/po-federation',
  'packages/foundations/po-home',
  'packages/foundations/po-intelligence',
  'packages/foundations/po-network',
  'packages/foundations/po-profile',
  'packages/foundations/po-registry',
  'packages/foundations/po-session-mcp',
  'packages/foundations/po-vault',
  'packages/foundations/po-wake',
  'packages/modes/po-help',
];
// Owners past their baseline, stated here so a missing later migration also fails the gate.
const latestVersions = { '@agimon-ai/po-workflow': 2 };
const latestVersion = (ownerPackage) => latestVersions[ownerPackage] ?? 1;

async function generatedSource(directory, dialect) {
  const root = new URL('../' + directory + '/', import.meta.url);
  const { name: ownerPackage } = JSON.parse(await readFile(new URL('package.json', root), 'utf8'));
  // db:check separately verifies the packaged entries against these generated bundles.
  const contributions = (await import(new URL('generated/migrations.' + dialect + '.ts', root))).default;
  return { ownerPackage, required: true, contributions };
}

async function step(version, ...statements) {
  const migration = { version, name: 'step ' + version, statements };
  return { ...migration, checksum: await migrationChecksum(migration) };
}

for (const dialect of ['sqlite', 'postgres']) {
  async function open(t) {
    const db = await createTestPoDb(
      dialect === 'sqlite'
        ? ':memory:'
        : await createPostgresDbAdapter({ pool: pglitePool() }).open({ kind: 'remote', schema: 'po_host' }, {}),
    );
    t.after(() => db.close());
    return db;
  }

  await test(dialect + ': admit every generated migration together on a fresh database', async (t) => {
    const sources = await Promise.all(owners.map((directory) => generatedSource(directory, dialect)));
    const runner = migrationRunner(await open(t), sources);
    const plan = await runner.plan();
    assert.equal(plan.length, owners.length);
    for (const row of plan) {
      assert.equal(row.dialect, dialect);
      assert.equal(row.installedVersion, 0, JSON.stringify(row));
      const versions = Array.from({ length: latestVersion(row.ownerPackage) }, (_, index) => index + 1);
      assert.deepEqual(row.pending, versions, row.ownerPackage);
    }
    for (const row of await runner.apply()) assert.ok(row.committed, JSON.stringify(row));
    const installed = await runner.plan();
    assert.equal(installed.length, owners.length);
    for (const row of installed) {
      assert.equal(row.status, 'active', JSON.stringify(row));
      assert.equal(row.installedVersion, latestVersion(row.ownerPackage), JSON.stringify(row));
      assert.deepEqual(row.pending, []);
    }
  });

  await test(dialect + ': rollback a partial upgrade and retry from v1 without losing data', async (t) => {
    const db = await open(t);
    const ownerPackage = 'upgrade';
    const prefix = sanitizePluginDbPrefix(ownerPackage);
    const table = prefix + '_items';
    const runner = (...steps) =>
      migrationRunner(db, [
        {
          ownerPackage,
          required: true,
          contributions: [{ ownerPackage, prefix, migrations: { sqlite: steps, postgres: steps } }],
        },
      ]);
    const v1 = await step(1, 'CREATE TABLE ' + table + ' (id INTEGER PRIMARY KEY)');
    assert.equal((await runner(v1).apply())[0].committed, true);
    await db.connection.run('INSERT INTO ' + table + ' (id) VALUES (1)');
    const changes = [
      'ALTER TABLE ' + table + ' ADD COLUMN label TEXT',
      'UPDATE ' + table + " SET label = 'kept'",
      'INSERT INTO ' + table + ' (id) VALUES (2)',
    ];
    const broken = await step(2, ...changes, 'CREATE TABLE ' + table + ' (id INTEGER)');
    const [failure] = await runner(v1, broken).apply();
    assert.match(failure.failure, /^MigrationFailed:apply:AlreadyExists/);
    const rows = (columns) => db.connection.allRows('SELECT ' + columns + ' FROM ' + table + ' ORDER BY id');
    assert.deepEqual(await rows('*'), [[1]]);
    const upgrade = runner(v1, await step(2, ...changes));
    const [retry] = await upgrade.plan();
    assert.equal(retry.installedVersion, 1);
    assert.deepEqual(retry.pending, [2]);
    assert.equal((await upgrade.apply())[0].committed, true);
    assert.deepEqual(await rows('id, label'), [
      [1, 'kept'],
      [2, null],
    ]);
    assert.deepEqual((await upgrade.plan())[0].pending, []);
  });
}
