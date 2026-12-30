#!/usr/bin/env node
// Keeps every @earendil-works/* pin on one version and reports when Earendil publishes a newer one.
//
//   node scripts/earendil-deps.mjs --check      fail when any pin differs from the root pin
//   node scripts/earendil-deps.mjs --set 1.6.0  rewrite every pin (then run pnpm install)
//   node scripts/earendil-deps.mjs --latest     report newer releases; exit 1 when one exists
//
// Assumes Earendil releases the whole family at one version, so the root
// "@earendil-works/pi-coding-agent" pin is the single source. If that stops being true,
// replace the single source with a per-package map here.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

const SOURCE_PACKAGE = '@earendil-works/pi-coding-agent';
const SEMVER = String.raw`\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?`;
// Each spot captures the package name (when known) and the version.
const SPOTS = [
  // A quoted family name mapped to a quoted exact version, in manifests and in code.
  {
    pattern: new RegExp(String.raw`(["'])@earendil-works/([a-z0-9-]+)\1(\s*:\s*)(["'])(${SEMVER})\4`, 'gu'),
    name: 2,
    version: 5,
  },
  // name@version keys in pnpm-workspace.yaml.
  { pattern: new RegExp(String.raw`@earendil-works/([a-z0-9-]+)@(${SEMVER})`, 'gu'), name: 1, version: 2 },
  // The pnpm patch file reference.
  { pattern: new RegExp(String.raw`@earendil-works__([a-z0-9-]+)@(${SEMVER})`, 'gu'), name: 1, version: 2 },
  // Package contract tests asserting a peer or dev dependency version.
  {
    pattern: new RegExp(String.raw`Dependencies[^\n]*\.toBe\((['"])(${SEMVER})\1\)`, 'gu'),
    version: 2,
    needsFamily: true,
  },
  { pattern: new RegExp(String.raw`const PI_VERSION = (['"])(${SEMVER})\1`, 'gu'), version: 2 },
  // Prose that names the Pi version.
  { pattern: new RegExp(String.raw`Pi(?: coding agent)? (${SEMVER})`, 'gu'), version: 1, needsFamily: true },
];
// A line carrying this marker keeps its version: test fixtures and citations of older releases.
const IGNORE_MARKER = 'earendil-deps-ignore';
const SKIPPED = [
  /^scripts\/earendil-deps\.test\.mjs$/u,
  /(^|\/)pnpm-lock\.yaml$/u,
  /(^|\/)CHANGELOG\.md$/u,
  /\.(png|jpg|ico|onnx|woff2?|ttf|gz|tgz|zip)$/u,
];

export function sourceVersion(root) {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const version = manifest.devDependencies?.[SOURCE_PACKAGE] ?? manifest.dependencies?.[SOURCE_PACKAGE];
  if (!version) throw new Error(`The root package.json does not pin ${SOURCE_PACKAGE}.`);
  return version;
}

function ignored(text, index) {
  const start = text.lastIndexOf('\n', index) + 1;
  const end = text.indexOf('\n', index);
  return text.slice(start, end < 0 ? undefined : end).includes(IGNORE_MARKER);
}

function trackedFiles(root) {
  return (
    execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard'], {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
    })
      .split('\n')
      // Regular files only: a tracked symlink to a folder (templates/po-extension) exists but cannot be read.
      .filter(
        (file) =>
          file &&
          !SKIPPED.some((skip) => skip.test(file)) &&
          fs.statSync(path.join(root, file), { throwIfNoEntry: false })?.isFile(),
      )
  );
}

/** Every pinned version in the repository, with where it was found. */
export function findPins(root) {
  const pins = [];
  for (const file of trackedFiles(root)) {
    if (file.includes('@earendil-works__')) {
      const match = new RegExp(`@earendil-works__([a-z0-9-]+)@(${SEMVER})\\.patch$`, 'u').exec(file);
      if (match) pins.push({ file, line: 0, name: match[1], version: match[2], fileName: true });
    }
    const text = fs.readFileSync(path.join(root, file), 'utf8');
    if (text.includes('\0') || !/earendil|PI_VERSION/u.test(text)) continue;
    const family = text.includes('@earendil-works');
    for (const spot of SPOTS) {
      if (spot.needsFamily && !family) continue;
      for (const match of text.matchAll(spot.pattern)) {
        if (ignored(text, match.index)) continue;
        const line = text.slice(0, match.index).split('\n').length;
        pins.push({ file, line, name: spot.name ? match[spot.name] : undefined, version: match[spot.version] });
      }
    }
  }
  return pins;
}

export function check(root) {
  const version = sourceVersion(root);
  return findPins(root).filter((pin) => pin.version !== version);
}

/** Rewrites every pin to `version` and renames the patch files. Running it twice changes nothing more. */
export function setVersion(root, version) {
  if (!new RegExp(`^${SEMVER}$`, 'u').test(version)) throw new Error(`Not a version: ${version}`);
  const changed = new Set();
  for (const file of trackedFiles(root)) {
    const full = path.join(root, file);
    const text = fs.readFileSync(full, 'utf8');
    if (text.includes('\0') || !/earendil|PI_VERSION/u.test(text)) continue;
    const family = text.includes('@earendil-works');
    let next = text;
    for (const spot of SPOTS) {
      if (spot.needsFamily && !family) continue;
      next = next.replace(spot.pattern, (...match) => {
        const whole = match[0];
        if (ignored(next, match.at(-2))) return whole;
        const old = match[spot.version];
        // Replace the captured version only, keeping the rest of the match.
        const at = whole.lastIndexOf(old);
        return at < 0 ? whole : whole.slice(0, at) + version + whole.slice(at + old.length);
      });
    }
    if (next !== text) {
      fs.writeFileSync(full, next);
      changed.add(file);
    }
  }
  for (const file of trackedFiles(root)) {
    const renamed = file.replace(
      new RegExp(`(@earendil-works__[a-z0-9-]+@)${SEMVER}(\\.patch)$`, 'u'),
      `$1${version}$2`,
    );
    if (renamed !== file) {
      fs.renameSync(path.join(root, file), path.join(root, renamed));
      changed.add(renamed);
    }
  }
  return [...changed].sort((a, b) => a.localeCompare(b));
}

function compareVersions(left, right) {
  const parse = (value) => value.split(/[.-]/u).map((part) => (/^\d+$/u.test(part) ? Number(part) : part));
  const [a, b] = [parse(left), parse(right)];
  for (let index = 0; index < Math.max(a.length, b.length); index++) {
    if (a[index] === b[index]) continue;
    if (a[index] === undefined) return 1; // 1.5.0 > 1.5.0-rc.1
    if (b[index] === undefined) return -1;
    return typeof a[index] === 'number' && typeof b[index] === 'number'
      ? a[index] - b[index]
      : String(a[index]).localeCompare(String(b[index]));
  }
  return 0;
}

const keys = (value) => Object.keys(value ?? {}).sort((a, b) => a.localeCompare(b));

/** What a consumer has to re-check between two published manifests. */
export function diffManifests(current, next) {
  const exportsOf = (manifest) =>
    typeof manifest.exports === 'object' && manifest.exports ? keys(manifest.exports) : ['.'];
  const changed = (field) => {
    const [a, b] = [current[field] ?? {}, next[field] ?? {}];
    return keys({ ...a, ...b })
      .filter((name) => a[name] !== b[name])
      .map((name) => `${name}: ${a[name] ?? '(none)'} -> ${b[name] ?? '(none)'}`);
  };
  const [before, after] = [exportsOf(current), exportsOf(next)];
  return {
    removedExports: before.filter((entry) => !after.includes(entry)),
    addedExports: after.filter((entry) => !before.includes(entry)),
    peerDependencies: changed('peerDependencies'),
    dependencies: changed('dependencies'),
  };
}

/** The "Breaking Changes" sections of every changelog entry newer than `since`. */
export function breakingChanges(changelog, since) {
  const sections = [];
  for (const entry of changelog.split(/^## /mu).slice(1)) {
    const version = entry.match(new RegExp(`^\\[?(${SEMVER})`, 'u'))?.[1];
    if (!version || compareVersions(version, since) <= 0) continue;
    const breaking = entry.match(/^###\s*Breaking Changes?\s*\n([\s\S]*?)(?=^###? |$(?![\s\S]))/mu)?.[1]?.trim();
    if (breaking) sections.push(`${version}:\n${breaking}`);
  }
  return sections;
}

/** Files of an npm tarball, by path inside `package/`. */
function untar(buffer) {
  const files = new Map();
  for (let offset = 0; offset + 512 <= buffer.length;) {
    const header = buffer.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const field = (start, length) =>
      header
        .subarray(start, start + length)
        .toString('utf8')
        .replace(/\0.*$/su, '');
    const size = Number.parseInt(field(124, 12).trim() || '0', 8);
    const name = [field(345, 155), field(0, 100)].filter(Boolean).join('/');
    if (field(156, 1) === '0' || field(156, 1) === '')
      files.set(name.replace(/^[^/]+\//u, ''), buffer.subarray(offset + 512, offset + 512 + size));
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return files;
}

async function fetchJson(fetcher, url) {
  const response = await fetcher(url);
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return response.json();
}

function patchApplies(root, files, patch) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'earendil-patch-'));
  try {
    for (const [name, content] of files) {
      fs.mkdirSync(path.dirname(path.join(directory, name)), { recursive: true });
      fs.writeFileSync(path.join(directory, name), content);
    }
    execFileSync('git', ['apply', '--check', path.join(root, patch)], { cwd: directory, stdio: 'pipe' });
    return true;
  } catch (error) {
    // Exit 1 means the patch does not apply. Anything else (no git, unreadable or corrupt patch) is a real failure.
    if (error.status === 1) return false;
    throw error;
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

/** Asks npm about every family package in use. `problems` is empty when everything is current. */
export async function latest(root, { fetcher = fetch, registry = 'https://registry.npmjs.org' } = {}) {
  const version = sourceVersion(root);
  const pins = findPins(root);
  const names = [...new Set(pins.map((pin) => pin.name).filter(Boolean))].sort((a, b) => a.localeCompare(b));
  const patches = pins.filter((pin) => pin.fileName);
  const problems = [];
  const report = [`Pinned @earendil-works version: ${version}`];
  const mismatched = pins.filter((pin) => pin.version !== version);
  if (mismatched.length) problems.push(`${mismatched.length} pin(s) differ from ${version}; run --check.`);
  const latestVersions = new Map();
  for (const name of names) {
    let packument;
    try {
      packument = await fetchJson(fetcher, `${registry}/@earendil-works%2F${name}`);
    } catch (error) {
      problems.push(`@earendil-works/${name}: npm request failed (${error.message})`);
      continue;
    }
    const newest = packument['dist-tags']?.latest;
    if (!newest) {
      problems.push(`@earendil-works/${name}: npm has no latest tag`);
      continue;
    }
    latestVersions.set(name, newest);
    if (compareVersions(newest, version) <= 0) continue;
    problems.push(`@earendil-works/${name} ${newest} is newer than ${version}`);
    const diff = diffManifests(packument.versions?.[version] ?? {}, packument.versions?.[newest] ?? {});
    report.push(`\n## @earendil-works/${name} ${version} -> ${newest}`);
    for (const [label, entries] of Object.entries(diff))
      if (entries.length) report.push(`- ${label}: ${entries.join(', ')}`);
    try {
      const tarball = packument.versions[newest].dist.tarball;
      const response = await fetcher(tarball);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const files = untar(gunzipSync(Buffer.from(await response.arrayBuffer())));
      const changelog = files.get('CHANGELOG.md')?.toString('utf8');
      const breaking = changelog ? breakingChanges(changelog, version) : [];
      report.push(
        breaking.length ? `- Breaking changes:\n${breaking.join('\n\n')}` : '- Breaking changes: none listed',
      );
      for (const patch of patches.filter((pin) => pin.name === name))
        report.push(`- ${patch.file} ${patchApplies(root, files, patch.file) ? 'still applies' : 'NO LONGER APPLIES'}`);
    } catch (error) {
      problems.push(`@earendil-works/${name} ${newest}: tarball unavailable (${error.message})`);
    }
  }
  if (new Set(latestVersions.values()).size > 1)
    problems.push(
      `The family's latest versions disagree: ${[...latestVersions].map(([name, v]) => `${name}@${v}`).join(', ')}`,
    );
  return { problems, report: report.join('\n') };
}

async function main(argv) {
  const root = process.cwd();
  const [command, value] = argv;
  if (command === '--check') {
    const stale = check(root);
    for (const pin of stale)
      console.error(
        `${pin.file}${pin.line ? `:${pin.line}` : ''}: ${pin.name ? `@earendil-works/${pin.name} ` : ''}${pin.version}`,
      );
    if (stale.length) {
      console.error(
        `${stale.length} pin(s) differ from ${sourceVersion(root)}. Run: node scripts/earendil-deps.mjs --set ${sourceVersion(root)}`,
      );
      return 1;
    }
    console.log(`Every @earendil-works pin is ${sourceVersion(root)}.`);
    return 0;
  }
  if (command === '--set' && value) {
    const changed = setVersion(root, value);
    console.log(changed.length ? `Updated ${changed.length} file(s). Now run: pnpm install` : 'Already up to date.');
    for (const file of changed) console.log(`  ${file}`);
    return 0;
  }
  if (command === '--latest') {
    const { problems, report } = await latest(root);
    console.log(report);
    for (const problem of problems) console.error(problem);
    return problems.length ? 1 : 0;
  }
  console.error('Usage: node scripts/earendil-deps.mjs --check | --set <version> | --latest');
  return 2;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  process.exitCode = await main(process.argv.slice(2));
