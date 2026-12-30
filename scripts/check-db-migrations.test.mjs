import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { migrationChecksum, sanitizePluginDbPrefix } from '../packages/core/po-contract/dist/db.js';
import { checkRepository, trustedBaseline } from './check-db-migrations.mjs';

const allowlist = 'packages/tooling/vibe-lint-plugin-po-extension/src/rules/poDbRawSqliteAllowlist.json';
const directory = 'layers/demo/notes';
const lock = 'drizzle/migrations.lock.json';
const dialects = ['sqlite', 'postgres'];
const source = 'src/extensions/(backend)/model/notes.sqlite.server.ts';
const entry = './dist/extensions/migrations.sqlite.mjs';
const models = './dist/extensions/models.postgres.mjs';
const ownerPackage = '@example/notes';
const prefix = sanitizePluginDbPrefix(ownerPackage);
const statements = ['CREATE TABLE ' + prefix + '_items (id INTEGER)', 'SELECT 2'];
const step = { version: 1, name: 'baseline', statements, checksum: await migrationChecksum({ statements }) };
const contribution = { ownerPackage, prefix, migrations: { sqlite: [step], postgres: [step] } };
const revision = { id: 'first', extensions: [], checksum: step.checksum };
const recorded = { version: 1, ownerPackage, prefix, revisions: { sqlite: [revision], postgres: [revision] } };
const declaration = {
  version: 2,
  namespaces: [{ prefix, dialects }],
  models: [{ name: 'notes', contract: 'a'.repeat(64) }],
  dialects: Object.fromEntries(
    dialects.map((dialect) => [
      dialect,
      {
        models: './dist/extensions/models.' + dialect + '.mjs',
        migrations: './dist/extensions/migrations.' + dialect + '.mjs',
        checksums: [step.checksum],
      },
    ]),
  ),
};
/** Each dialect's own module, as the build writes it. */
const only = (contributions, dialect) =>
  contributions.map((item) => ({ ...item, migrations: { [dialect]: item.migrations[dialect] } }));
const manifest = {
  name: ownerPackage,
  type: 'module',
  files: ['dist'],
  poServer: { migrations: declaration },
};

function fixture(t, options = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'db-check-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const write = (relative, value) => {
    const file = path.join(root, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
  };
  write(allowlist, { shrinkOnly: options.allowed ?? [] });
  const prior = { name: ownerPackage, lock: options.prior ?? recorded, history: options.history };
  const baseline = {
    allowed: ['legacy'],
    cutover: options.cutover ?? false,
    owners: new Map(options.fresh ? [] : [[directory, prior]]),
  };
  write(
    'packages/core/po-build/dist/bin/cli.mjs',
    [
      "import assert from 'node:assert/strict';",
      "import fs from 'node:fs';",
      'const [mode,dir,check]=process.argv.slice(2);',
      "assert.equal(mode,'--models'); assert.equal(check,'--check');",
      "assert.ok(fs.existsSync(dir+'/" + source + "'));",
      options.stale
        ? "throw Error('stale model artifacts')"
        : 'console.log(' +
          JSON.stringify(JSON.stringify({ contributions: [contribution], manifest: declaration })) +
          ');',
    ].join('\n'),
  );
  function owner(folder) {
    const pkg = structuredClone(manifest);
    options.modify?.(pkg);
    write(folder + '/package.json', pkg);
    if (options.omit !== lock) write(folder + '/' + lock, options.recorded ?? recorded);
    for (const [file, contents] of Object.entries(options.files ?? {})) write(folder + '/drizzle/' + file, contents);
    if (options.omit !== source) write(folder + '/' + source, 'export default {};');
    const generated = options.generated ?? [contribution];
    for (const dialect of dialects) {
      const part = (contributions) =>
        'export default ' + JSON.stringify(options.combined ? contributions : only(contributions, dialect));
      const artifacts = declaration.dialects[dialect];
      write(folder + '/generated/migrations.' + dialect + '.ts', part(generated) + ' as const;');
      if (options.omit !== artifacts.migrations)
        write(folder + '/' + artifacts.migrations, part(options.packed ?? generated));
      if (options.omit !== artifacts.models) write(folder + '/' + artifacts.models, 'export default {};');
    }
    if (options.legacy) write(folder + '/' + options.legacy, '{}');
  }
  if (!options.deleted) owner(directory);
  if (options.second) owner('packages/foundations/other');
  return checkRepository(root, baseline);
}

await test('accepts a fresh baseline and a smaller allowlist', async (t) =>
  assert.deepEqual(await fixture(t, { fresh: true }), []));
await test('accepts unchanged shipped revisions', async (t) => assert.deepEqual(await fixture(t), []));
const changed = {
  ...contribution,
  migrations: { ...contribution.migrations, sqlite: [{ ...step, statements: ['SELECT 1'] }] },
};
const history = structuredClone(recorded);
history.revisions.sqlite[0].id = 'original';
/** @type {ReadonlyArray<[string, object, RegExp]>} */
const failures = Object.freeze([
  ['changed snapshot', { prior: history }, /Shipped sqlite/],
  ['removed revision', { prior: { ...recorded, revisions: { sqlite: [revision, revision] } } }, /Shipped sqlite/],
  ['deleted owner', { deleted: true }, /Missing model/],
  ['renamed owner', { modify: (pkg) => (pkg.name = 'other') }, /owner changed/],
  ['duplicate owner', { second: true }, /Duplicate migration package/],
  ['allowlist growth', { allowed: ['new'] }, /shrinkOnly/],
  ['missing lock', { omit: lock }, /migrations.lock.json/],
  ['wrong lock owner', { recorded: { ...recorded, ownerPackage: 'other' } }, /lock identity/],
  ['legacy lock', { legacy: 'src/db/migrations.lock.baseline.json' }, /legacy/],
  ['authored migration', { legacy: 'src/extensions/(backend)/migration/notes.server.ts' }, /legacy/],
  ['missing source', { omit: source }, /Missing model/],
  ['missing built entry', { omit: entry }, /Missing packaged entry .*migrations\.sqlite\.mjs/],
  ['missing built model', { omit: models }, /Missing packaged entry .*models\.postgres\.mjs/],
  ['one module holding both dialects', { combined: true }, /Expected only sqlite/],
  ['changed checksum list', { modify: (pkg) => (pkg.poServer.migrations.dialects.sqlite.checksums = []) }, /outdated/],
  ['unpackaged entry', { modify: (pkg) => (pkg.files = []) }, /must ship/],
  ['undeclared owner', { modify: (pkg) => delete pkg.poServer }, /poServer.migrations/],
  [
    'wrong manifest prefix',
    { modify: (pkg) => (pkg.poServer.migrations.namespaces[0].prefix = 'other') },
    /poServer.migrations/,
  ],
  [
    'missing declared dialect',
    { modify: (pkg) => pkg.poServer.migrations.namespaces[0].dialects.pop() },
    /poServer.migrations/,
  ],
  ['model drift', { stale: true }, /stale model artifacts/],
  ['built drift', { packed: [changed] }, /Built migrations differ/],
  ['spoofed owner', { generated: [{ ...contribution, ownerPackage: 'other' }] }, /matching the package/],
  ['duplicate contribution', { generated: [contribution, contribution] }, /matching the package/],
  ['missing dialect', { generated: [{ ...contribution, migrations: { sqlite: [step] } }] }, /Expected only postgres/],
  [
    'version gap',
    { generated: [{ ...contribution, migrations: { sqlite: [{ ...step, version: 2 }], postgres: [step] } }] },
    /Invalid sqlite/,
  ],
  [
    'coordinated generated and built edits',
    { generated: [{ ...contribution, migrations: { sqlite: [{ ...step, name: 'other' }], postgres: [step] } }] },
    /differ from model history/,
  ],
  ['checksum drift', { generated: [changed] }, /Invalid sqlite/],
]);
for (const [name, options, pattern] of failures)
  await test('rejects ' + name, async (t) => assert.match((await fixture(t, options)).join('\n'), pattern));

const sqlFile = 'sqlite/0001_baseline.sql';
const ordered = statements.join('\n');
const blobId = (text) =>
  createHash('sha1')
    .update('blob ' + Buffer.byteLength(text) + '\0' + text)
    .digest('hex');
const pinned = {
  cutover: true,
  files: { [sqlFile]: ordered },
  history: { 'migrations.lock.json': blobId(JSON.stringify(recorded)), [sqlFile]: blobId(ordered) },
};
await test('cutover accepts byte-identical history', async (t) => assert.deepEqual(await fixture(t, pinned), []));
/** @type {ReadonlyArray<[string, object, RegExp]>} */
const cutoverFailures = Object.freeze([
  ['one changed byte', { files: { [sqlFile]: ordered + '\n' } }, /changed sqlite\/0001_baseline\.sql/],
  ['reordered statements', { files: { [sqlFile]: statements.toReversed().join('\n') } }, /changed sqlite\/0001/],
  [
    'an appended revision',
    { files: { ...pinned.files, 'sqlite/0002_additive.sql': 'SELECT 3' } },
    /added sqlite\/0002/,
  ],
  ['a removed file', { files: {} }, /removed sqlite\/0001/],
  ['a new owner', { fresh: true }, /must not add a migration owner/],
]);
for (const [name, options, pattern] of cutoverFailures)
  await test('cutover rejects ' + name, async (t) =>
    assert.match((await fixture(t, { ...pinned, ...options })).join('\n'), pattern),
  );

await test('cannot silently fall back when the trusted merge base is unavailable', () => {
  assert.throws(() => trustedBaseline(process.cwd(), 'refs/heads/missing-db-check-baseline'), /merge-base/);
});
