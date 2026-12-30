#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { stageRuntime } from '../dist/stageRuntime.mjs';
import { stageCatalog } from './catalog.mjs';
import { assertSupportedDesktopTarget } from './desktopTarget.mjs';

const target = assertSupportedDesktopTarget();
const outDir = path.resolve(process.env.PO_RUNTIME_OUT_DIR || 'build/runtime');
// Build into a clean sibling. A failed download cannot leave a half-updated runtime.
fs.mkdirSync(path.dirname(outDir), { recursive: true });
const stage = fs.mkdtempSync(outDir + '.stage-');
try {
  process.env.PO_RUNTIME_OUT_DIR = stage;
  stageRuntime(stage, target);
  stageCatalog(path.join(stage, 'catalog'), target);
  await import('./downloadCloudflared.mjs');
  await import('./downloadTailcat.mjs');
  // Keep the disposable build profile inside the payload so preparation can enforce containment.
  const home = path.join(stage, 'prebuilt');
  fs.mkdirSync(home);
  const cli = path.join(stage, 'node_modules/@agimon-ai/po-cli');
  const env = {
    HOME: home,
    PATH: process.env.PATH,
    PO_DISTRIBUTION: 'desktop',
    PO_PACKAGE_ROOT: cli,
    PO_PACKAGE_CATALOG: path.join(stage, 'catalog/index.json'),
    PO_WEB_PACKAGE_ROOT: path.join(stage, 'po-web'),
    PO_WEB_MODULE: pathToFileURL(path.join(stage, 'po-web/dist/index.mjs')).href,
  };
  for (const args of [['init'], ['sync', '--global', '--prepare-server']]) {
    execFileSync(process.execPath, [path.join(cli, 'dist/bin/cli.mjs'), ...args], { cwd: home, env, stdio: 'inherit' });
  }
  const profile = path.join(home, '.po');
  const build = path.join(profile, 'build');
  const pin = createHash('sha256')
    .update(fs.readFileSync(path.join(build, 'server-packages.json')))
    .digest('hex');
  // Ship only installed dependencies and generated artifacts, never a profile or trust records.
  for (const [dir, keep] of [
    [home, ['.po']],
    [profile, ['runtime', 'build', 'store']],
    [build, ['web', 'native', 'mcp-app', 'current.json', 'server-packages.json']],
  ]) {
    for (const file of fs.readdirSync(dir))
      if (!keep.includes(file)) fs.rmSync(path.join(dir, file), { recursive: true });
  }
  fs.writeFileSync(path.join(home, 'server.sha256'), pin);
  if (fs.existsSync(outDir)) {
    if (fs.readdirSync(outDir).length && !fs.existsSync(path.join(outDir, 'catalog', 'index.json'))) {
      throw new Error('Refusing to replace a non-runtime directory: ' + outDir);
    }
    fs.rmSync(outDir, { recursive: true });
  }
  fs.renameSync(stage, outDir);
} finally {
  fs.rmSync(stage, { recursive: true, force: true });
}
