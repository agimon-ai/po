import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../src/bin/cli.mjs', import.meta.url));

test('the CLI previews both packaged stacks without contacting a provider', () => {
  const root = mkdtempSync(join(tmpdir(), 'po-deploy-'));
  try {
    const home = join(root, 'home');
    mkdirSync(home);
    const marker = join(root, 'ssh-called');
    writeFileSync(join(root, 'ssh'), '#!/bin/sh\ntouch "$(dirname "$0")/ssh-called"\nexit 1\n', { mode: 0o700 });
    const plan = (args, settings = {}) =>
      spawnSync(process.execPath, [cli, ...args, '--plan'], {
        cwd: root,
        env: { HOME: home, PATH: `${root}:${process.env.PATH}`, ...settings },
        encoding: 'utf8',
        timeout: 30_000,
      });
    const vps = plan(['vps', 'operator@192.0.2.1']);
    assert.equal(vps.status, 0, vps.stderr || vps.stdout);
    assert.match(vps.stdout, /\[PoHost\] create/);
    assert.equal(existsSync(marker), false);
    assert.equal(existsSync(join(root, '.po-deploy/vps/.po-selfhost/install-id')), false);
    const cloud = plan(['cloudflare'], {
      CLOUDFLARE_ACCOUNT_ID: '1'.repeat(32),
      PO_CF_INSTALL_ID: '2'.repeat(32),
      PO_CF_ACTION: 'create',
      PO_CF_PROVIDER: 'openai',
      PO_CF_MODEL: 'gpt-4.1-mini',
    });
    assert.equal(cloud.status, 0, cloud.stderr || cloud.stdout);
    assert.match(cloud.stdout, /\[PoWorker\] create/);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test('VPS requires approval and reuses the same installation after applying', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'po-deploy-apply-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const home = join(root, 'home');
  const calls = join(root, 'ssh-calls');
  const id = join(root, '.po-deploy/vps/.po-selfhost/install-id');
  mkdirSync(home);
  writeFileSync(join(root, 'ssh'), '#!/bin/sh\ncat >/dev/null\nprintf "%s\\n" "$@" >> "$(dirname "$0")/ssh-calls"\n', {
    mode: 0o700,
  });
  const deploy = (...flags) =>
    spawnSync(process.execPath, [cli, 'vps', 'operator@192.0.2.1', ...flags], {
      cwd: root,
      env: { HOME: home, PATH: `${root}:${process.env.PATH}` },
      encoding: 'utf8',
      timeout: 30_000,
    });
  const blocked = deploy();
  assert.notEqual(blocked.status, 0);
  assert.match(blocked.stdout + blocked.stderr, /Cannot prompt for approval/);
  assert.equal(existsSync(calls), false);
  assert.equal(existsSync(id), false);

  const approved = deploy('--yes');
  assert.equal(approved.status, 0, approved.stderr || approved.stdout);
  const ssh = readFileSync(calls, 'utf8');
  const installId = readFileSync(id, 'utf8').trim();
  assert.equal(ssh.split('\n').filter((arg) => arg === 'operator@192.0.2.1').length, 1);
  assert.ok(ssh.includes(`PO_SELFHOST_INSTALL_ID=${installId}`));

  const repeat = deploy('--yes');
  assert.equal(repeat.status, 0, repeat.stderr || repeat.stdout);
  assert.match(repeat.stdout, /\[PoHost\] noop/);
  assert.equal(readFileSync(calls, 'utf8'), ssh);
  assert.equal(readFileSync(id, 'utf8').trim(), installId);
});
import manifest from '../package.json' with { type: 'json' };
test('inspection and invalid arguments never create deployment state', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'po-deploy-info-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8', env: { HOME: cwd } });
  for (const args of [
    [],
    ['-h'],
    ['cloudflare', '--help'],
    ['vps', 'operator@example.org', '--help'],
    ['--version'],
    ['vps', '-v'],
    ['cloudflare', '-V'],
  ]) {
    const result = run(...args);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, '');
    if (['--version', '-v', '-V'].includes(args.at(-1))) assert.equal(result.stdout.trim(), manifest.version);
    else assert.match(result.stdout, /Examples:/);
  }
  for (const args of [
    ['cloudflare', '--plan', '--yes'],
    ['vps', '--secret=private-value'],
  ]) {
    const result = run(...args);
    assert.equal(result.status, 1);
    assert.doesNotMatch(result.stderr, /private-value/);
  }
  assert.equal(existsSync(join(cwd, '.po-deploy')), false);
});
