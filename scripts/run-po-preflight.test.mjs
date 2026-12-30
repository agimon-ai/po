import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { pluginsBuilt, staleEntries } from './check-node-di-boundary.mjs';
import { collectDefaultTargets, checkContent, runFixtureSelfCheck } from './run-po-preflight.mjs';

await test('runtime inventory includes both roots and bridge sources', () => {
  const targets = collectDefaultTargets();
  for (const file of [
    'README.md',
    'packages/utils/po-claude-bridge/config.ts',
    'packages/utils/po-antigravity-bridge/provider.ts',
    'layers/dev/po-git/src/services/worktreeOperations/index.ts',
  ])
    assert.ok(targets.includes(file), file);
  assert.ok(!targets.some((f) => f.includes('/node_modules/')));
});
await test('CLI exclusions are path segments and block comments are ignored', () => {
  const check = (suffix, text) => checkContent('packages/core/example/src/' + suffix, text);
  for (const file of ['cli/a.ts', 'bin/a.ts', 'cli.ts']) assert.deepEqual(check(file, 'process.cwd()'), []);
  for (const source of ['process.cwd()', 'globalThis.process.env', 'process["env"]'])
    assert.equal(check('client/a.ts', source).length, 1);
  assert.deepEqual(check('a.ts', '/* process.cwd() */'), []);
});
await test('removed files fail the shrink-only ratchet', () => {
  assert.equal(staleEntries('globals', ['old', 'current'], new Set(['current'])).length, 1);
});
await test(
  'compiled preflight rejects new bare bridge imports and ambient globals',
  { skip: !pluginsBuilt() },
  async (t) => {
    const { default: plugin } = await import('@agimon-ai/vibe-lint-plugin-po-extension');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-di-test-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: '@agimon-ai/po-claude-bridge' }));
    const file = path.join(root, 'synthetic.ts');
    fs.writeFileSync(file, "import fs from 'fs'; export const dir=globalThis.process.cwd();");
    assert.ok(plugin.rules['no-direct-node-builtins'].check(file, root));
    assert.match(plugin.rules['po-edge-portable'].check(file, root), /process/);
  },
);

await test('fixture self-check rejects known-invalid fixtures and passes valid ones', () => {
  const res = runFixtureSelfCheck();
  assert.equal(res.ok, true, res.errors.join('; '));
});

await test('allowlisted external terms pass assistant terminology rule', () => {
  const findings = checkContent('docs/example.md', 'Dependabot and anti-bot detection and bot_idle are allowed.');
  assert.equal(findings.length, 0);
});
