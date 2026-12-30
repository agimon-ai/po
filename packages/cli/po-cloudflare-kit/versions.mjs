import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

import sources from './dist/sources.json' with { type: 'json' };
import manifest from './package.json' with { type: 'json' };

function packageRoot(name, from) {
  for (const base of createRequire(path.join(from, 'package.json')).resolve.paths(name) ?? []) {
    const dir = path.join(base, name);
    if (fs.existsSync(path.join(dir, 'package.json'))) return fs.realpathSync(dir);
  }
}
function readPackage(dir) {
  return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
}
export function checkVersions(root, plugins) {
  const installedRoots = new Map();
  const mismatches = new Set();
  for (const [name, version] of Object.entries(manifest.dependencies)) {
    const expected = sources[name]
      ? readPackage(path.join(import.meta.dirname, 'dist', sources[name])).version
      : version;
    const installed = packageRoot(name, import.meta.dirname);
    if (!installed) throw new Error('Missing kit dependency: ' + name);
    installedRoots.set(name, installed);
    for (const dir of new Set([installed, ...[root, ...plugins].map((from) => packageRoot(name, from))])) {
      if (!dir) continue;
      const actual = readPackage(dir).version;
      if (expected !== 'workspace:*' && actual !== expected)
        mismatches.add(name + ': expected ' + expected + ', found ' + actual);
    }
  }
  if (mismatches.size) throw new Error('Incompatible Cloudflare build dependencies: ' + [...mismatches].join('; '));
  return installedRoots;
}
