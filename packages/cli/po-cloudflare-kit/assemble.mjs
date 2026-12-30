import fs from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import path from 'node:path';

import { packageSourceFiles } from '@agimon-ai/po-core/platform';
import { createNodePlatform } from '@agimon-ai/po-host-node';

import { workspacePackages } from '../po-cloudflare/edgeBuild.ts';
import manifest from './package.json' with { type: 'json' };

const repo = path.resolve(import.meta.dirname, '../../..');
const platform = createNodePlatform().env(repo);
const dist = path.join(import.meta.dirname, 'dist');
fs.rmSync(dist, { force: true, recursive: true });
function copy(file) {
  const relative = path.relative(repo, file);
  if (relative.startsWith('..')) throw new Error('Invalid kit input: ' + file);
  const target = path.join(dist, relative);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.copyFileSync(file, target);
  return target;
}
copy(path.join(repo, 'scripts/po-plugin-catalog.json'));
const sources = {};
for (const [name, { dir }] of workspacePackages()) {
  if (!(name in manifest.dependencies)) continue;
  sources[name] = path.relative(repo, dir);
  // Copy the whole inventory: the runtime identity lists every source file, and a missing one voids it.
  for (const file of await packageSourceFiles(dir, platform)) copy(path.join(dir, file));
  const identity = path.join(dir, 'dist/po-runtime-identity.json');
  if (fs.existsSync(identity)) copy(identity);
}
fs.writeFileSync(path.join(dist, 'sources.json'), JSON.stringify(sources));
const host = path.join(repo, 'packages/cli/po-cloudflare');
for (const pattern of [
  'src/**/*',
  'worker*.ts',
  'wrangler.jsonc',
  'container/Dockerfile',
  'tests/budgets/*.json',
  'tests/edgeCost/measureRuntime.mjs',
]) {
  for (const file of fs.globSync(pattern, { cwd: host }))
    if (fs.statSync(path.join(host, file)).isFile()) copy(path.join(host, file));
}
// Node does not strip TypeScript under node_modules. Only build helpers execute in Node.
for (const file of [
  'edgeBuild.ts',
  'src/composition/composedPackages.ts',
  'src/composition/parityPolicy.ts',
  'src/composition/parityInventory.ts',
  'scripts/copyShell.mjs',
  'scripts/buildPlugins.mjs',
  'scripts/signShell.mjs',
]) {
  const target = path.join(dist, 'packages/cli/po-cloudflare', file.replace(/.ts$/, '.mjs'));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const text = fs.readFileSync(path.join(host, file), 'utf8');
  const js = file.endsWith('.ts') ? stripTypeScriptTypes(text) : text;
  fs.writeFileSync(target, js.replaceAll(/from '([.][^']+).ts'/g, "from '$1.mjs'"));
}
