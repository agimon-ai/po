import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { realpathSync, cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

test('strict install exposes the wrapper-only web package', (t) => {
  const cwd = mkdtempSync(join(realpathSync(tmpdir()), 'po-wrapper-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  cpSync(new URL('../bin', import.meta.url), join(cwd, 'bin'), { recursive: true });
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({ version: '1.2.3' }));
  const web = join(cwd, 'node_modules/@agimon-ai/po-web');
  mkdirSync(web, { recursive: true });
  writeFileSync(join(web, 'package.json'), '{}');
  function run(env) {
    const child = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        "import './bin/web-package.mjs'; console.log(JSON.stringify([process.env.PO_WEB_PACKAGE_ROOT,process.env.PO_DISTRIBUTION_VERSION]))",
      ],
      { cwd, env, encoding: 'utf8' },
    );
    assert.equal(child.status, 0, child.stderr);
    assert.equal(child.stderr, '');
    return JSON.parse(child.stdout);
  }
  assert.deepEqual(run({}), [web, '1.2.3']);
  assert.deepEqual(run({ PO_DISTRIBUTION_VERSION: '2.0.0', PO_WEB_PACKAGE_ROOT: 'pin' }), ['pin', '2.0.0']);
});
