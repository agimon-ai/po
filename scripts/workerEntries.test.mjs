import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

// Run after the six package builds. Resolve self-references from each package so
// the check exercises the published map rather than workspace source aliases.
const packages = {
  'layers/automation/po-calendar': ['.', './extensions/server'],
  'layers/web/po-browse': ['.', './extensions/server'],
  'packages/core/po-session': ['.', './attachments', './history'],
  'packages/foundations/po-author': ['.', './extensions/server'],
  'packages/foundations/po-domain': [
    '.',
    './agentArchive',
    './apply',
    './extensions/server',
    './mcp',
    './plugins',
    './resources',
  ],
  'packages/foundations/po-skill': ['.', './catalog', './extensions/server'],
};

function resolve(cwd, conditions, names) {
  const args = conditions.map((condition) => '--conditions=' + condition);
  const program = 'console.log(JSON.stringify(process.argv.slice(1).map(name => import.meta.resolve(name))))';
  return JSON.parse(execFileSync(process.execPath, [...args, '--input-type=module', '-e', program, ...names], { cwd }));
}

for (const [directory, keys] of Object.entries(packages)) {
  test(directory + ' preserves Node exports under both Worker conditions', async () => {
    const cwd = new URL('../' + directory + '/', import.meta.url);
    const manifest = JSON.parse(readFileSync(new URL('package.json', cwd), 'utf8'));
    const names = keys.map((key) => manifest.name + key.slice(1));
    const require = createRequire(new URL('package.json', cwd));
    const output = new URL('dist/worker/', cwd);
    for (const file of readdirSync(output, { recursive: true })) {
      if (!file.endsWith('.mjs')) continue;
      // The archive adapter uses node:buffer under workerd's nodejs_compat.
      const code = readFileSync(new URL(file, output), 'utf8');
      assert.doesNotMatch(code, /['"](?:virtual:po-worker-|node:(?!buffer['"]))/u, file);
    }
    const node = resolve(cwd, [], names);
    const worker = resolve(cwd, ['workerd'], names);
    const declarations = resolve(cwd, ['workerd', 'types'], names);
    assert.deepEqual(resolve(cwd, ['edge'], names), worker);
    assert.deepEqual(resolve(cwd, ['edge', 'types'], names), declarations);
    for (const [i, key] of keys.entries()) {
      const target = manifest.exports[key];
      assert.equal(require.resolve(names[i]), fileURLToPath(new URL(target.require, cwd)));
      assert.equal(node[i], new URL(target.import, cwd).href);
      assert.notEqual(worker[i], node[i]);
      assert.equal(declarations[i], worker[i].replace(/\.mjs$/, '.d.ts'));
      assert.ok(readFileSync(new URL(declarations[i]), 'utf8').trim());
      const runtime = await import(worker[i]);
      assert.deepEqual(Object.keys(runtime), Object.keys(await import(node[i])), key);
      if (key === './attachments') {
        assert.throws(() => runtime.sessionAttachmentRoot('session', {}), /unsupported on the edge/);
      }
      if (key === './apply') await assert.rejects(runtime.applyDomains([], {}), /not available on the edge/);
    }
  });
}
