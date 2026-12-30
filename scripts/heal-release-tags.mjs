import { execFileSync } from 'node:child_process';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { listPublicPackages } from './list-packages.mjs';

const git = (cwd, args, input) =>
  execFileSync('git', args, { cwd, input, encoding: 'utf8', maxBuffer: 1 << 30, stdio: ['pipe', 'pipe', 'inherit'] });

/** Maps `name@version` to the first commit whose package.json records it. */
function firstReleaseCommits(cwd, names) {
  const touched = [];
  let commit;
  for (const line of git(cwd, [
    'log',
    '--reverse',
    '--format=commit %H',
    '--name-only',
    '--diff-filter=AMR',
    '--',
    '*package.json',
  ]).split('\n')) {
    if (line.startsWith('commit ')) commit = line.slice(7);
    else if (line.endsWith('package.json')) touched.push([commit, line]);
  }
  if (touched.length === 0) return new Map();

  // One batch read: `<sha> blob <size>\n<content>\n` per object, `<spec> missing\n` otherwise.
  const out = Buffer.from(
    execFileSync('git', ['cat-file', '--batch'], {
      cwd,
      input: touched.map(([sha, file]) => `${sha}:${file}`).join('\n') + '\n',
      maxBuffer: 1 << 30,
    }),
  );
  const first = new Map();
  let offset = 0;
  for (const [sha] of touched) {
    const end = out.indexOf(10, offset);
    const header = out.subarray(offset, end).toString().split(' ');
    offset = end + 1;
    if (header[1] !== 'blob') continue;
    const size = Number(header[2]);
    const text = out.subarray(offset, offset + size).toString();
    offset += size + 1;
    let manifest;
    try {
      manifest = JSON.parse(text);
    } catch (error) {
      // A historical package.json that does not parse cannot record a release.
      if (error instanceof SyntaxError) continue;
      throw error instanceof Error ? error : new Error(String(error), { cause: error });
    }
    if (!manifest || typeof manifest !== 'object') continue;
    const { name, version } = manifest;
    const tag = `${name}@${version}`;
    if (names.has(name) && !first.has(tag)) first.set(tag, sha);
  }
  return first;
}

/**
 * Plans tags for published versions that origin lacks. An existing local tag is pushed
 * as is; otherwise the tag goes on the first commit that recorded the version.
 */
export function planReleaseTags({ cwd, published, remoteTags }) {
  const names = new Set(published.keys());
  const localTags = new Set(git(cwd, ['tag', '--list']).split('\n').filter(Boolean));
  const firstCommits = firstReleaseCommits(cwd, names);
  const create = [];
  const push = [];
  const unresolved = [];
  for (const [name, versions] of published) {
    for (const version of versions) {
      const tag = `${name}@${version}`;
      if (remoteTags.has(tag)) continue;
      if (localTags.has(tag)) push.push(tag);
      else if (firstCommits.has(tag)) create.push([tag, firstCommits.get(tag)]);
      else unresolved.push(tag);
    }
  }
  return { create, push: [...push, ...create.map(([tag]) => tag)], unresolved };
}

function isNpmNotFound(error) {
  const streams = [error?.stdout, error?.stderr].filter(
    (value) => typeof value === 'string' && value.trim().length > 0,
  );
  for (const stream of streams) {
    try {
      const parsed = JSON.parse(stream);
      if (parsed?.error?.code === 'E404') return true;
    } catch {
      if (/\bE404\b/u.test(stream)) return true;
    }
  }
  return false;
}

export function publishedVersions(name, exec = execFileSync) {
  try {
    const versions = JSON.parse(
      exec('npm', ['view', name, 'versions', '--json', '--prefer-online'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }),
    );
    return Array.isArray(versions) ? versions : [versions];
  } catch (error) {
    if (isNpmNotFound(error)) return [];
    throw error instanceof Error ? error : new Error(String(error), { cause: error });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const cwd = process.cwd();
  const dryRun = process.argv.includes('--dry-run');
  const published = new Map(
    listPublicPackages(cwd).map(({ manifest }) => [manifest.name, publishedVersions(manifest.name)]),
  );
  const remoteTags = new Set(
    git(cwd, ['ls-remote', '--tags', 'origin'])
      .split('\n')
      .map((line) => line.split('\trefs/tags/')[1]?.replace(/\^\{\}$/, ''))
      .filter(Boolean),
  );
  const plan = planReleaseTags({ cwd, published, remoteTags });
  if (plan.unresolved.length > 0)
    console.error(
      `::warning::${plan.unresolved.length} npm version(s) have no recording commit and stay untagged: ${plan.unresolved.join(', ')}`,
    );
  for (const [tag, sha] of plan.create) {
    console.error(`Tagging ${tag} at ${sha}.`);
    if (!dryRun) git(cwd, ['tag', tag, sha]);
  }
  // Stdout is only the refs to push, one per line.
  for (const tag of plan.push) console.log(`refs/tags/${tag}`);
}
