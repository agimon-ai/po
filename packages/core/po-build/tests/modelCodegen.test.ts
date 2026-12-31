import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, it, expect } from 'vitest';

import { generateExtension } from '../src/services/generate';
import { route, setupModel, setupSplitModel } from './modelFixture';
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
function fixture(setup: (dir: string) => void = setupModel) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'po-model-'));
  dirs.push(dir);
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'fixture', type: 'module' }));
  setup(dir);
  return dir;
}
function generate(packageDir: string, check = false) {
  return generateExtension({ packageDir, check });
}
it('generates deterministic snapshots, SQL and entries without rewriting unchanged files', () => {
  const a = fixture();
  const b = fixture();
  expect(generate(a).files).toEqual(generate(b).files);
  const paths = fs.globSync('drizzle/**/*.*', { cwd: a });
  expect(paths).toHaveLength(5);
  const postgres = fs.readFileSync(path.join(a, 'drizzle/postgres/0001_baseline.sql'), 'utf8');
  expect(postgres).toMatch(/REFERENCES "\w+_items"/u);
  paths.push('generated/migrations.ts');
  const stamps = () => paths.map((file) => fs.statSync(path.join(a, file)).mtimeMs);
  const before = stamps();
  for (const file of paths)
    expect(fs.readFileSync(path.join(a, file), 'utf8')).toBe(fs.readFileSync(path.join(b, file), 'utf8'));
  expect(generate(a).changed).toEqual([]);
  expect(stamps()).toEqual(before);
  generate(a, true);
}, 120000);
it('blocks destructive changes, drift and tampering without writes', () => {
  const dir = fixture();
  generate(dir);
  const schemas = ['sqlite', 'postgres'].map((dialect) => path.join(dir, `src/services/store/schema.${dialect}.ts`));
  const sources = schemas.map((file) => fs.readFileSync(file, 'utf8'));
  const change = (from: string, to: string) =>
    schemas.forEach((file, index) =>
      fs.writeFileSync(
        file,
        sources[index]!.replace(from, to).replace('items.id', to.includes('renamed') ? 'items.renamed' : 'items.id'),
      ),
    );
  const lock = path.join(dir, 'drizzle/migrations.lock.json');
  const initial = fs.readFileSync(lock, 'utf8');
  change('{id:', '{renamed:');
  expect(() => generate(dir)).toThrow(/rename/u);
  change('{id:', '{extra:d.text(),id:');
  expect(() => generate(dir, true)).toThrow(/stale/u);
  expect(fs.readFileSync(lock, 'utf8')).toBe(initial);
  generate(dir);
  generate(dir, true);
  const revisions = JSON.parse(fs.readFileSync(lock, 'utf8')).revisions;
  expect(revisions.sqlite).toHaveLength(2);
  expect(revisions.postgres).toHaveLength(2);
  const sql = path.join(dir, 'drizzle/sqlite/0001_baseline.sql');
  const original = fs.readFileSync(sql, 'utf8');
  fs.appendFileSync(sql, '--tamper');
  expect(() => generate(dir, true)).toThrow(/Tampered/u);
  fs.writeFileSync(sql, original);
  const history = JSON.parse(fs.readFileSync(lock, 'utf8'));
  history.revisions.postgres[0].checksum = '0'.repeat(64);
  const altered = JSON.stringify(history, null, 2) + '\n';
  fs.writeFileSync(lock, altered);
  expect(() => generate(dir, true)).toThrow(/Tampered migration lock/u);
  expect(fs.readFileSync(lock, 'utf8')).toBe(altered);
}, 120000);
it('rejects duplicate models and misplaced routes', () => {
  const dir = fixture();
  const file = path.join(dir, route, 'items.sqlite.server.ts');
  const duplicates = ['sqlite', 'postgres'].map((dialect) => path.join(dir, route, `other.${dialect}.server.ts`));
  for (const duplicate of duplicates)
    fs.copyFileSync(path.join(dir, route, path.basename(duplicate).replace('other', 'items')), duplicate);
  expect(() => generate(dir)).toThrow(/Duplicate model/u);
  for (const duplicate of duplicates) fs.unlinkSync(duplicate);
  for (const folder of [
    'workspaces/(backend)/model',
    'workspaces/sessions/(backend)/model',
    '(backend)/mode/demo/model',
    '(backend)/domain/demo/model',
  ]) {
    const misplaced = path.join(dir, 'src/extensions', folder, 'items.sqlite.server.ts');
    fs.mkdirSync(path.dirname(misplaced), { recursive: true });
    fs.copyFileSync(file, misplaced);
    expect(() => generate(dir)).toThrow(/models belong/u);
    fs.unlinkSync(misplaced);
  }
}, 15000);

const split = (options?: Parameters<typeof setupSplitModel>[1]) => fixture((dir) => setupSplitModel(dir, options));
const setupSplitAgain = (dir: string, options: Parameters<typeof setupSplitModel>[1]) => {
  fs.rmSync(path.join(dir, 'node_modules'), { recursive: true });
  setupSplitModel(dir, options);
};
const rename = (dir: string, from: string, to: string) =>
  fs.renameSync(path.join(dir, route, from), path.join(dir, route, to));

it('generates each dialect into its own entry and keeps the committed history unchanged', () => {
  const dir = split();
  const { files, database } = generate(dir);
  const sqlite = files.get('generated/migrations.sqlite.ts')!;
  expect(sqlite).toContain('"sqlite": [');
  expect(sqlite).not.toMatch(/postgres/u);
  expect(files.get('generated/migrations.postgres.ts')).not.toMatch(/sqlite/u);
  expect(files.get('generated/models.sqlite.ts')).toContain('items.sqlite.server');
  expect(files.get('generated/models.sqlite.ts')).not.toMatch(/postgres/u);
  expect(database).toMatchObject({ dialects: ['sqlite', 'postgres'], contracts: [{ name: 'items' }] });
  expect(database!.contracts[0]!.contract).toMatch(/^[0-9a-f]{64}$/u);
  const lock = fs.readFileSync(path.join(dir, 'drizzle/migrations.lock.json'), 'utf8');
  expect(generate(dir).changed).toEqual([]);
  expect(fs.readFileSync(path.join(dir, 'drizzle/migrations.lock.json'), 'utf8')).toBe(lock);
}, 30000);

it('builds a SQLite-only package without naming PostgreSQL anywhere', () => {
  const dir = split({ postgres: false });
  const { files, database } = generate(dir);
  expect(database!.dialects).toEqual(['sqlite']);
  expect([...files.keys()].filter((file) => file.includes('postgres'))).toEqual([]);
  expect(JSON.parse(fs.readFileSync(path.join(dir, 'drizzle/migrations.lock.json'), 'utf8')).revisions).toHaveProperty(
    'sqlite',
  );
  expect(fs.existsSync(path.join(dir, 'drizzle/postgres'))).toBe(false);
}, 30000);

it('rejects PostgreSQL tables that differ from SQLite unless the model declares the exception', () => {
  expect(() => generate(split({ postgresId: 'd.bigint({ mode: "number" }).primaryKey()' }))).toThrow(
    /do not match the canonical SQLite tables/u,
  );
  const extra = 'd.text().primaryKey(), rowid: d.bigint({ mode: "number" }).generatedAlwaysAsIdentity()';
  expect(() => generate(split({ postgresId: extra }))).toThrow(/do not match/u);
  const declared = split({ postgresId: extra, exceptions: "postgresOnlyColumns: ['items.rowid']" });
  expect(generate(declared).database!.contracts).toEqual(generate(split()).database!.contracts);
}, 60000);

it('refuses to drop a shipped dialect or to append an unpaired revision', () => {
  const dir = split();
  generate(dir);
  fs.unlinkSync(path.join(dir, route, 'items.postgres.server.ts'));
  expect(() => generate(dir)).toThrow(/Missing models for shipped postgres history/u);
  const sqlite = split({ postgres: false });
  generate(sqlite);
  setupSplitAgain(sqlite, { postgres: false, extra: 'note: d.text(),' });
  generate(sqlite);
  setupSplitAgain(sqlite, { extra: 'note: d.text(),' });
  expect(() => generate(sqlite)).toThrow(/Unpaired dialect histories/u);
}, 60000);

it.each([
  ['an unknown dialect', 'items.postgres.server.ts', 'items.mysql.server.ts', /'mysql' is not a database dialect/u],
  [
    'a missing canonical model',
    'items.sqlite.server.ts',
    'gone.txt',
    /missing its canonical items\.sqlite\.server\.ts/u,
  ],
])('rejects %s', (_, from, to, message) => {
  const dir = split();
  rename(dir, from, to);
  expect(() => generate(dir)).toThrow(message);
});

it('rejects a package whose models support different dialects', () => {
  const dir = split();
  const file = (name: string) => path.join(dir, route, name);
  fs.copyFileSync(file('items.sqlite.server.ts'), file('notes.sqlite.server.ts'));
  expect(() => generate(dir)).toThrow(/notes\.sqlite\.server\.ts: missing notes\.postgres\.server\.ts/u);
});

it('rejects a model that names no dialect, and one dialect in the other file', () => {
  const dir = split();
  fs.writeFileSync(path.join(dir, route, 'items.server.ts'), 'export default {};');
  expect(() => generate(dir)).toThrow(/a model names its dialect/u);
  const swapped = split();
  fs.copyFileSync(
    path.join(swapped, route, 'items.sqlite.server.ts'),
    path.join(swapped, route, 'items.postgres.server.ts'),
  );
  expect(() => generate(swapped)).toThrow(/items\.postgres\.server\.ts: expected default definePostgresModel/u);
}, 30000);
