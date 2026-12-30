import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { compileModelOverride } from '@agimon-ai/po-build';
import { poExtension } from '@agimon-ai/po-build/tsdown';
import { sanitizePluginDbPrefix } from '@agimon-ai/po-contract/db';
import { defineEffectServerPlugin } from '@agimon-ai/po-core/pluginAbi';
import { createPoDb, migrationRunner } from '@agimon-ai/po-db';
import { openPgliteConnection } from '@agimon-ai/po-db-postgres/testing';
import { build } from 'tsdown';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';

import { cliHost } from '../../src/bin/hostBootstrap';
import { rootCompositions } from '../../src/builders/cli/sessionComposition';
import { createBundlerService } from '../../src/builders/server/bundlerService';
import { readHostDatabaseModels } from '../../src/builders/server/databaseAdapter';
import * as reload from '../../src/builders/server/packageReloadCheck';
import { runDb } from '../../src/cli/commands/db';
import { databaseSources } from '../../src/cli/commands/db/sources';

vi.mock('../../src/builders/cli/sessionComposition', () => ({ rootCompositions: vi.fn() }));

const OWNER = 'notes-plugin';
const PREFIX = sanitizePluginDbPrefix(OWNER);
const modules = path.resolve('node_modules');
const built = fs.mkdtempSync(path.join(os.tmpdir(), 'po-db-models-plugin-'));
let home: string;
let environment: { HOME: string; PO_HOME: string };

const model = (dialect: 'sqlite' | 'postgres', columns = '', title = 'd.text().notNull()') => {
  const [core, create] = dialect === 'sqlite' ? ['sqlite-core', 'sqliteTable'] : ['pg-core', 'pgTable'];
  return [
    `import * as d from 'drizzle-orm/${core}';`,
    `const bind = (prefix) => ({ notes: d.${create}(prefix + '_notes', { id: d.text().primaryKey(), title: ${title}, ${columns} }) });`,
    `export default { dialect: '${dialect}', tables: () => ({}), bind };`,
  ].join('\n');
};

beforeAll(async () => {
  const route = path.join(built, 'src/extensions/(backend)/model');
  fs.mkdirSync(route, { recursive: true });
  fs.symlinkSync(modules, path.join(built, 'node_modules'), 'junction');
  fs.writeFileSync(path.join(route, 'notes.sqlite.server.ts'), model('sqlite'));
  fs.writeFileSync(
    path.join(built, 'package.json'),
    JSON.stringify({ name: OWNER, version: '1.0.0', type: 'module', poServer: { scopes: ['host'] } }),
  );
  for (const config of [poExtension({ packageDir: built })].flat())
    await build({ ...config, cwd: built, config: false, dts: false, logLevel: 'silent' });
}, 60_000);

beforeEach(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-db-models-')));
  environment = { HOME: home, PO_HOME: path.join(home, 'custom') };
  fs.mkdirSync(path.join(environment.PO_HOME, 'database-models'), { recursive: true });
  fs.symlinkSync(modules, path.join(environment.PO_HOME, 'node_modules'), 'junction');
  fs.writeFileSync(
    path.join(environment.PO_HOME, 'presets.yaml'),
    'defaultPreset: minimal\nlayers: {}\npreset:\n  minimal: []\n',
  );
  const plugin = path.join(home, 'plugin');
  fs.cpSync(built, plugin, { recursive: true, filter: (file) => path.basename(file) !== 'node_modules' });
  fs.symlinkSync(modules, path.join(plugin, 'node_modules'), 'junction');
  vi.mocked(rootCompositions).mockImplementation(async () => [
    {
      preset: { name: 'minimal' },
      selections: [],
      layers: [],
      fingerprint: OWNER,
      packageEntries: [path.join(plugin, manifest().poServer.dist)],
    } as never,
  ]);
  const server = manifest().poServer.dist.slice(2);
  const cache = reload.createLiveModuleCache(async (url) =>
    url.includes(server)
      ? { default: defineEffectServerPlugin({ name: OWNER, host: { roots: [], contributions: {} } }) }
      : ((await import(/* @vite-ignore */ url)) as object),
  );
  vi.spyOn(reload, 'createLiveModuleCache').mockReturnValue(cache);
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(home, { recursive: true, force: true });
});

const manifestFile = () => path.join(home, 'plugin/package.json');
const manifest = () => JSON.parse(fs.readFileSync(manifestFile(), 'utf8'));
const updateManifest = (change: (value: ReturnType<typeof manifest>) => void) => {
  const value = manifest();
  change(value);
  fs.writeFileSync(manifestFile(), JSON.stringify(value));
};
const config = (models?: unknown, adapter = 'postgres') =>
  fs.writeFileSync(
    path.join(environment.PO_HOME, 'config.yaml'),
    JSON.stringify({ database: { adapter, ...(models === undefined ? {} : { models }) } }),
  );
const ENTRY = './database-models/notes.postgres.server.ts';
const configured = { [OWNER]: { notes: { postgres: { entry: ENTRY } } } };
const writeModel = (source: string) => fs.writeFileSync(path.join(environment.PO_HOME, ENTRY), source);
const storage = () => path.join(environment.PO_HOME, 'db-models', `${PREFIX}.postgres`);

async function run(...args: string[]) {
  const chunks: string[] = [];
  const code = await runDb(['db', ...args], environment, { write: (chunk) => void chunks.push(chunk) });
  return { code, text: chunks.join('') };
}
async function prepare(): Promise<{ digest: string; approved: boolean; pending: { statements: string[] }[] }> {
  const { code, text } = await run('prepare', OWNER, '--json');
  expect(text).not.toContain('"error"');
  expect(code).toBe(0);
  return JSON.parse(text);
}
/** What the running server would see for the plugin. */
async function entry(dbDialect: 'sqlite' | 'postgres' = 'postgres') {
  const bundler = createBundlerService({
    homeDirectory: home,
    environment,
    files: cliHost.files(environment.PO_HOME),
    readOnly: true,
    dbDialect,
    databaseModels: await readHostDatabaseModels(home, environment),
  });
  return (await bundler.packageEntries(environment.PO_HOME)).find(({ packageName }) => packageName === OWNER)!;
}
const plugin = async () =>
  (await databaseSources(home, environment)).filter(({ ownerPackage }) => ownerPackage === OWNER);

it('runs a SQLite-only plugin on SQLite with no configuration', async () => {
  expect(await entry('sqlite')).not.toHaveProperty('graphError');
  expect(await plugin()).toMatchObject([{ contributions: [{ prefix: PREFIX }] }]);
});

it('stops the plugin on PostgreSQL until its models are configured, prepared and approved', async () => {
  config();
  expect((await entry()).graphError).toContain('ships no postgres model');
  config(configured);
  writeModel(model('postgres'));
  expect((await entry()).graphError).toMatch(/nothing is approved.*po db prepare notes-plugin/u);
  const { digest, pending, approved } = await prepare();
  expect(approved).toBe(false);
  expect(pending.flatMap(({ statements }) => statements).join()).toContain(`CREATE TABLE "${PREFIX}_notes"`);
  // Preparing is not permission to use the result.
  expect((await entry()).graphError).toContain('nothing is approved');
  expect(await plugin()).toEqual([]);
  expect(await run('approve', OWNER, digest)).toMatchObject({ code: 0 });
  expect((await prepare()).approved).toBe(true);

  const admitted = await entry();
  expect(admitted).not.toHaveProperty('graphError');
  expect(admitted.databaseOverride).toMatchObject({ dialect: 'postgres', digest });
  const sources = await plugin();
  expect(sources).toMatchObject([{ contributions: [{ ownerPackage: OWNER, prefix: PREFIX }] }]);
  const db = createPoDb({ connection: await openPgliteConnection() });
  try {
    const rows = await migrationRunner(db, sources).apply();
    expect(rows.find(({ prefix }) => prefix === PREFIX)).toMatchObject({ installedVersion: 1, pending: [] });
    await db.connection.run(`INSERT INTO ${PREFIX}_notes (id, title) VALUES ('a', 'first')`);
    expect(await db.connection.all(`SELECT * FROM ${PREFIX}_notes`)).toEqual([{ id: 'a', title: 'first' }]);
  } finally {
    await db.close();
  }
}, 60_000);

it('refuses files outside the config folder, links that leave it, and remote entries', async () => {
  config(configured);
  const outside = path.join(home, 'outside.postgres.server.ts');
  fs.writeFileSync(outside, model('postgres'));
  fs.symlinkSync(outside, path.join(environment.PO_HOME, ENTRY));
  expect(await run('prepare', OWNER)).toMatchObject({ code: 1, text: expect.stringContaining('leaves the folder') });
  for (const bad of [
    '../outside.postgres.server.ts',
    './database-models/../../outside.postgres.server.ts',
    outside,
    'https://example.com/notes.postgres.server.ts',
    './notes.ts',
  ]) {
    config({ [OWNER]: { notes: { postgres: { entry: bad } } } });
    expect((await run('prepare', OWNER)).code, bad).toBe(1);
  }
  expect(fs.existsSync(storage()) ? fs.readdirSync(storage()) : []).toEqual([]);
});

it('fills gaps only: no Po package, shipped dialect, unknown or partial model', async () => {
  writeModel(model('postgres'));
  config({ '@agimon-ai/po-task': configured[OWNER] });
  expect((await run('prepare', '@agimon-ai/po-task')).code).toBe(1);
  config({ [OWNER]: { ...configured[OWNER], other: { postgres: { entry: ENTRY } } } });
  expect((await run('prepare', OWNER)).text).toContain('no model named "other"');
  config({ [OWNER]: { notes: {} } });
  expect((await run('prepare', OWNER)).text).toContain('model notes needs a postgres entry');
  config({ [OWNER]: { notes: { sqlite: { entry: ENTRY } } } });
  expect((await run('prepare', OWNER)).code).toBe(1);
});

it('refuses models that differ from the tables the package declares', async () => {
  config(configured);
  for (const source of [model('postgres', 'extra: d.text()'), model('postgres', '', 'd.text()')]) {
    writeModel(source);
    expect(await run('prepare', OWNER)).toMatchObject({ code: 1, text: expect.stringContaining('does not match') });
  }
}, 60_000);

it('stops the plugin when approved files, their record or the approval change', async () => {
  config(configured);
  writeModel(model('postgres'));
  const { digest } = await prepare();
  expect((await run('approve', OWNER, 'f'.repeat(64))).text).toContain('no prepared files have that digest');
  expect((await run('approve', OWNER, '../' + digest)).text).toContain('64 characters');
  await run('approve', OWNER, digest);
  const directory = path.join(storage(), digest);
  for (const file of ['models.mjs', 'migrations.mjs', 'override.json']) {
    const target = path.join(directory, file);
    const original = fs.readFileSync(target, 'utf8');
    fs.writeFileSync(
      target,
      file === 'override.json' ? original.replace('"version":1', '"version":1,"x":1') : original + '\n',
    );
    expect((await entry()).graphError, file).toContain('changed');
    fs.writeFileSync(target, original);
  }
  expect(await entry()).not.toHaveProperty('graphError');
}, 60_000);

it('stops before activation when the package changes its tables or ships the dialect itself', async () => {
  config(configured);
  writeModel(model('postgres'));
  await run('approve', OWNER, (await prepare()).digest);
  updateManifest(({ poServer }) => (poServer.migrations.models[0].contract = 'a'.repeat(64)));
  expect((await entry()).graphError).toContain('tables changed since this override was approved');
  updateManifest(({ poServer }) => {
    poServer.migrations.dialects.postgres = poServer.migrations.dialects.sqlite;
    poServer.migrations.namespaces[0].dialects.push('postgres');
  });
  expect((await entry()).graphError).toContain('now ships its own postgres models');
  expect(await plugin()).toEqual([]);
}, 60_000);

it('extends the approved history when the package adds a column, and refuses to rewrite it', async () => {
  config(configured);
  writeModel(model('postgres'));
  const first = await prepare();
  await run('approve', OWNER, first.digest);
  writeModel(model('postgres', '', "d.text('renamed').notNull()"));
  expect(await run('prepare', OWNER)).toMatchObject({
    code: 1,
    text: expect.stringContaining('could not be compiled'),
  });

  writeModel(model('postgres', 'extra: d.text()'));
  const scratch = path.join(environment.PO_HOME, 'scratch');
  fs.mkdirSync(scratch);
  const { contracts } = await compileModelOverride({
    ownerPackage: OWNER,
    dialect: 'postgres',
    entries: [{ name: 'notes', file: path.join(environment.PO_HOME, ENTRY) }],
    directory: scratch,
  });
  updateManifest(({ poServer }) => (poServer.migrations.models[0].contract = contracts[0]!.contract));
  const second = await prepare();
  expect(second.digest).not.toBe(first.digest);
  expect(second.pending).toHaveLength(1);
  expect(second.pending[0]!.statements.join()).toContain('ADD COLUMN "extra"');
  // The earlier approval no longer matches the package, and cannot be restored over a longer history.
  expect((await entry()).graphError).toContain('tables changed');
  expect(await run('approve', OWNER, second.digest)).toMatchObject({ code: 0 });
  expect(await entry()).not.toHaveProperty('graphError');
  expect((await run('approve', OWNER, first.digest)).text).toContain('older history');
  const db = createPoDb({ connection: await openPgliteConnection() });
  try {
    const rows = await migrationRunner(db, await plugin()).apply();
    expect(rows.find(({ prefix }) => prefix === PREFIX)).toMatchObject({ installedVersion: 2, pending: [] });
  } finally {
    await db.close();
  }
}, 60_000);

it('names an unexpected failure without quoting config.yaml', async () => {
  fs.writeFileSync(
    path.join(environment.PO_HOME, 'config.yaml'),
    'database:\n  url: postgres://owner:hunter2@example.com/db\n',
  );
  const { code, text } = await run('prepare', OWNER);
  expect(code).toBe(1);
  expect(text).toMatch(/could not be read \(\w+\)/u);
  expect(text).not.toContain('hunter2');
});
