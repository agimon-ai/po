import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

import { migrationChecksum, sanitizePluginDbPrefix } from '../packages/core/po-contract/dist/db.js';
import { migrationCatalog } from '../packages/foundations/po-db/dist/index.mjs';

const allowlist = 'packages/tooling/vibe-lint-plugin-po-extension/src/rules/poDbRawSqliteAllowlist.json';
const lock = 'drizzle/migrations.lock.json';
function hasServerFiles(directory, route) {
  const folder = path.join(directory, 'src/extensions/(backend)', route);
  return fs.existsSync(folder) && fs.readdirSync(folder).some((file) => file.endsWith('.server.ts'));
}
const dialects = ['sqlite', 'postgres'];
const read = (file) => fs.readFileSync(file, 'utf8');

const blobId = (bytes) =>
  createHash('sha1')
    .update('blob ' + bytes.length + '\0')
    .update(bytes)
    .digest('hex');

/** With `cutover`, also pins every history file, so a refactor cannot append even a legitimate revision. */
export function trustedBaseline(root, ref, { cutover = false } = {}) {
  // The tracked file list alone passes Node's 1 MB default.
  const maxBuffer = 64 * 1024 * 1024;
  const git = (...args) =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const base = git('merge-base', 'HEAD', '--', ref);
  const files = git('ls-tree', '-r', '--name-only', base).split('\n');
  const previous = (file) => git('show', base + ':' + file);
  const owners = new Map();
  for (const file of files.filter((file) => file.endsWith('/' + lock))) {
    const directory = file.slice(0, -lock.length - 1);
    owners.set(directory, {
      name: JSON.parse(previous(directory + '/package.json')).name,
      lock: JSON.parse(previous(file)),
      ...(cutover ? { history: committedHistory(git('ls-tree', '-r', base, '--', directory + '/drizzle')) } : {}),
    });
  }
  return { owners, allowed: parseAllowlist(previous(allowlist)), cutover };
}

function committedHistory(listing) {
  return Object.fromEntries(
    listing.split('\n').map((line) => {
      const [, id, file] = /^\d+ blob ([0-9a-f]{40})\t.*?\/drizzle\/(.+)$/u.exec(line) ?? [];
      if (!id) throw new Error('Unreadable baseline history entry: ' + line);
      return [file, id];
    }),
  );
}

function checkHistoryUnchanged(directory, committed) {
  const folder = path.join(directory, 'drizzle');
  const current = Object.fromEntries(
    fs
      .globSync('**/*', { cwd: folder, withFileTypes: true })
      .filter((file) => !file.isDirectory())
      .map((file) => {
        const full = path.join(file.parentPath, file.name);
        return [path.relative(folder, full).split(path.sep).join('/'), blobId(fs.readFileSync(full))];
      }),
  );
  const differences = [...new Set([...Object.keys(committed), ...Object.keys(current)])]
    .filter((file) => committed[file] !== current[file])
    .sort()
    .map((file) => (!committed[file] ? 'added ' : !current[file] ? 'removed ' : 'changed ') + file);
  if (differences.length) throw new Error('Cutover must not alter migration history: ' + differences.join(', '));
}

function parseAllowlist(text) {
  const { shrinkOnly } = JSON.parse(text);
  if (
    !Array.isArray(shrinkOnly) ||
    shrinkOnly.some((key) => typeof key !== 'string' || !key) ||
    new Set(shrinkOnly).size !== shrinkOnly.length
  )
    throw new Error('Invalid shrinkOnly SQLite allowlist');
  return shrinkOnly;
}

async function checkOwner(root, directory, manifest, prior, cutover) {
  const ownerPackage = manifest.name;
  if (cutover && !prior) throw new Error('Cutover must not add a migration owner');
  if (prior && prior.name !== ownerPackage) throw new Error('Shipped migration owner changed: ' + prior.name);
  if (cutover) checkHistoryUnchanged(directory, prior.history);
  const prefix = sanitizePluginDbPrefix(ownerPackage);
  const recorded = JSON.parse(read(path.join(directory, lock)));
  if (recorded.version !== 1 || recorded.ownerPackage !== ownerPackage || recorded.prefix !== prefix)
    throw new Error('Invalid migration lock identity');
  // Use the build generator to check SQL and snapshots without writing artifacts.
  const output = JSON.parse(
    execFileSync(
      process.execPath,
      [path.join(root, 'packages/core/po-build/dist/bin/cli.mjs'), '--models', directory, '--check'],
      { cwd: root, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] },
    ),
  );
  const declaration = manifest.poServer?.migrations;
  if (
    !isDeepStrictEqual(declaration?.namespaces, [{ prefix, dialects }]) ||
    !isDeepStrictEqual(declaration, output.manifest)
  )
    throw new Error('Missing or outdated poServer.migrations declaration; every dialect needs its own model file');
  if (!manifest.files?.includes('dist')) throw new Error('Migration entries must ship in package dist');

  const parts = [];
  for (const dialect of dialects) {
    const { models, migrations: history } = declaration.dialects[dialect];
    const [built, tables] = [history, models].map((dist) => path.join(directory, dist));
    for (const entry of [built, tables]) {
      if (!fs.existsSync(entry)) throw new Error('Missing packaged entry ' + entry + '; build the package first');
      if (fs.realpathSync(entry) !== entry) throw new Error('Migration entries must ship in package dist');
    }
    const part = (await import(pathToFileURL(built))).default;
    const generated = (await import(pathToFileURL(path.join(directory, 'generated/migrations.' + dialect + '.ts'))))
      .default;
    if (!isDeepStrictEqual(generated, part)) throw new Error('Built migrations differ from generated migrations');
    if (part.length !== 1 || part[0].ownerPackage !== ownerPackage || part[0].prefix !== prefix)
      throw new Error('Expected one migration contribution matching the package');
    if (!isDeepStrictEqual(Object.keys(part[0].migrations), [dialect]))
      throw new Error('Expected only ' + dialect + ' migrations in ' + history);
    parts.push(part[0]);
  }
  const contributions = [
    { ownerPackage, prefix, migrations: Object.assign({}, ...parts.map((part) => part.migrations)) },
  ];
  const { migrations } = contributions[0];
  for (const dialect of dialects) {
    const revisions = recorded.revisions[dialect];
    const steps = migrations[dialect];
    if (!Array.isArray(steps) || !steps.length || !Array.isArray(revisions) || revisions.length !== steps.length)
      throw new Error('Incomplete ' + dialect + ' history');
    if (prior) {
      const shipped = prior.lock.revisions[dialect];
      if (!isDeepStrictEqual(shipped, revisions.slice(0, shipped.length)))
        throw new Error('Shipped ' + dialect + ' revisions changed');
    }
    for (const [index, step] of steps.entries()) {
      if (
        step.version !== index + 1 ||
        !step.name?.trim() ||
        (step.readableBy !== undefined &&
          (!Number.isSafeInteger(step.readableBy) || step.readableBy < 0 || step.readableBy > step.version)) ||
        !Array.isArray(step.statements) ||
        !step.statements.length ||
        step.statements.some((sql) => !sql.trim() || sql.includes('\0')) ||
        step.checksum !== revisions[index].checksum ||
        step.checksum !== (await migrationChecksum(step))
      )
        throw new Error('Invalid ' + dialect + ' migration v' + (index + 1));
    }
  }
  if (!isDeepStrictEqual(output.contributions, contributions))
    throw new Error('Generated migrations differ from model history');
  return { ownerPackage, required: true, contributions };
}

export async function checkRepository(root, baseline) {
  const problems = [];
  const allowed = new Set(baseline.allowed);
  for (const key of parseAllowlist(read(path.join(root, allowlist))))
    if (!allowed.has(key)) problems.push('SQLite allowlist is shrinkOnly: ' + key);
  const sources = [];
  const hasInternalDir = fs.existsSync(path.join(root, 'internal'));
  const owners = new Map(
    [...baseline.owners].filter(([directory]) => hasInternalDir || !directory.startsWith('internal/')),
  );
  const directories = new Set(owners.keys());
  const packageGlobs = ['packages/*/*', 'layers/*/*', 'tests/*'];
  if (hasInternalDir) {
    packageGlobs.push('internal/apps/*', 'internal/apps/cloud/packages/*', 'internal/tests/*');
  }
  for (const pattern of packageGlobs) {
    for (const relative of fs.globSync(pattern, { cwd: root })) directories.add(relative);
  }
  try {
    for (const relative of directories) {
      try {
        const directory = path.join(root, relative);
        const prior = owners.get(relative);
        const file = path.join(directory, 'package.json');
        const manifest = fs.existsSync(file) ? JSON.parse(read(file)) : {};
        if (
          ['src/db/migrations.lock.json', 'src/db/migrations.lock.baseline.json'].some((file) =>
            fs.existsSync(path.join(directory, file)),
          ) ||
          hasServerFiles(directory, 'migration')
        )
          throw new Error('Remove legacy migration sources and locks');
        const models = hasServerFiles(directory, 'model');
        if (
          !prior &&
          !models &&
          !manifest.poServer?.migrations &&
          !fs.existsSync(path.join(directory, 'drizzle')) &&
          !fs.existsSync(path.join(directory, 'generated/migrations.ts'))
        )
          continue;
        if (!models) throw new Error('Missing model source');
        sources.push(await checkOwner(root, directory, manifest, prior, baseline.cutover));
      } catch (error) {
        problems.push(relative + ': ' + error.message);
      }
    }
    if (new Set(sources.map((source) => source.ownerPackage)).size !== sources.length)
      problems.push('Duplicate migration package owner');
    migrationCatalog(sources);
  } catch (error) {
    problems.push(error.message);
  }
  return problems;
}

if (import.meta.main) {
  const root = fs.realpathSync(process.cwd());
  const ref = process.env.PO_DB_BASE || 'origin/main';
  const cutover = process.argv.includes('--cutover');
  const problems = await checkRepository(root, trustedBaseline(root, ref, { cutover }));
  if (problems.length) {
    console.error(problems.join('\n'));
    process.exitCode = 1;
  }
}
