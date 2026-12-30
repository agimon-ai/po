import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { resolveTarget, validateSecrets, verifyTarget } from './deploy.mjs';

const base = {
  CLOUDFLARE_ACCOUNT_ID: '1'.repeat(32),
  PO_CF_INSTALL_ID: '2'.repeat(32),
  PO_CF_ACTION: 'create',
  PO_CF_MODEL: 'vendor/model:free',
};
const target = resolveTarget(base);
const status = (code, body) => async () => Response.json(body, { status: code });
const missing = status(404, { success: false, errors: [{ code: 10007 }] });
const owned = status(200, {
  success: true,
  result: { bindings: [{ type: 'plain_text', name: 'PO_SELFHOST_INSTALL_ID', text: target.installId }] },
});

test('only a fresh Worker can be created and only a marked Worker can be updated', async () => {
  const update = { ...target, action: 'update' };
  await verifyTarget(target, 'dummy', async (url, opts) => {
    assert.equal(
      url,
      `https://api.cloudflare.com/client/v4/accounts/${target.account}/workers/scripts/${target.worker}/settings`,
    );
    assert.equal(opts.headers.Authorization, 'Bearer dummy');
    assert.equal(opts.redirect, 'error');
    return missing();
  });
  await assert.rejects(verifyTarget(target, 'dummy', owned), /already exists/);
  await assert.rejects(verifyTarget(update, 'dummy', missing), /replacement storage/);
  await assert.rejects(
    verifyTarget(update, 'dummy', status(200, { success: true, result: { bindings: [] } })),
    /does not belong/,
  );
  await verifyTarget(update, 'dummy', owned);
  for (const response of [
    status(401, { success: false }),
    status(404, { success: false, errors: [{ code: 10000 }] }),
    status(200, {}),
  ]) {
    await assert.rejects(verifyTarget(target, 'dummy', response), /did not confirm/);
  }
  await assert.rejects(
    verifyTarget(target, 'dummy', async () => {
      throw new Error('dummy');
    }),
    /No deploy was attempted/,
  );
});

test('creation needs a private file with the attach token, provider key and a distinct wrapping key', () => {
  const root = mkdtempSync(join(tmpdir(), 'po-cf-secrets-'));
  try {
    const path = join(root, 'secrets.json');
    const valid = {
      PO_ATTACH_TOKEN: 'x'.repeat(32),
      PO_PROVIDER_API_KEY: 'local-key',
      PO_ORG_KEY_WRAP: 'y'.repeat(32),
    };
    writeFileSync(path, JSON.stringify(valid), { mode: 0o600 });
    validateSecrets(path);
    chmodSync(path, 0o644);
    assert.throws(() => validateSecrets(path), /private JSON file/);
    chmodSync(path, 0o600);
    writeFileSync(path, JSON.stringify({ ...valid, PO_ATTACH_TOKEN: 'short' }));
    assert.throws(() => validateSecrets(path), /private JSON file/);
    writeFileSync(path, JSON.stringify({ ...valid, UNINTENDED: 'secret' }));
    assert.throws(() => validateSecrets(path), /private JSON file/);
    writeFileSync(path, JSON.stringify({ ...valid, PO_ORG_KEY_WRAP: valid.PO_ATTACH_TOKEN }));
    assert.throws(() => validateSecrets(path), /private JSON file/);
    assert.throws(() => validateSecrets('secrets.json'), /absolute path/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the pinned Worker and Wrangler preserve Worker-first assets and public migrations', () => {
  const url = new URL('./node_modules/@agimon-ai/po-cloudflare/wrangler.jsonc', import.meta.url);
  // The pinned upstream file uses only whole-line comments and trailing commas.
  const config = JSON.parse(
    readFileSync(url, 'utf8')
      .replace(/^\s*\/\/.*$/gm, '')
      .replace(/,\s*([}\]])/g, '$1'),
  );
  assert.deepEqual(config.assets, {
    directory: 'dist/assets',
    binding: 'ASSETS',
    run_worker_first: true,
    not_found_handling: 'single-page-application',
  });
  assert.deepEqual(
    config.durable_objects.bindings.map((b) => b.name),
    ['PO_SESSIONS', 'PO_IDENTITY', 'PO_WORKSPACES', 'PO_NETWORKS', 'PO_OWNER'],
  );
  const migrations = config.migrations.flatMap(({ new_sqlite_classes: classes }) => classes);
  assert.deepEqual(
    config.migrations.map((m) => m.tag),
    ['v1', 'v2', 'v3', 'v4', 'v5'],
  );
  assert.deepEqual(migrations.sort(), config.durable_objects.bindings.map((b) => b.class_name).sort());
  const result = spawnSync(process.execPath, ['deploy.mjs', '--dry-run'], {
    cwd: import.meta.dirname,
    encoding: 'utf8',
    timeout: 30_000,
    env: { PATH: process.env.PATH, HOME: process.env.HOME },
  });
  const output = result.stdout + result.stderr;
  assert.equal(result.status, 0, output);
  assert.match(output, /--dry-run: exiting now/);
  for (const { name } of config.durable_objects.bindings) assert.ok(output.includes(`env.${name}`), name);
  const kib = Number(/Total Upload: ([\d.]+) KiB/.exec(output)?.[1]);
  assert.ok(kib > 0 && kib <= 64 * 1024, `Worker upload is ${kib} KiB`);
});

test('Alchemy plans one command without credentials or running the deploy script', () => {
  const root = mkdtempSync(join(tmpdir(), 'po-cf-plan-'));
  const home = join(root, 'home');
  try {
    mkdirSync(home);
    for (const name of ['package.json', 'alchemy.run.ts'])
      copyFileSync(join(import.meta.dirname, name), join(root, name));
    // The CLI path throws if it is executed, but importing its validator is safe.
    copyFileSync(join(import.meta.dirname, 'deploy.mjs'), join(root, 'deploy.mjs'));
    symlinkSync(join(import.meta.dirname, 'node_modules'), join(root, 'node_modules'), 'dir');
    const plan = (settings) =>
      spawnSync(process.execPath, ['node_modules/alchemy/bin/cli.js', 'plan', '--no-input'], {
        cwd: root,
        encoding: 'utf8',
        timeout: 30_000,
        env: { PATH: process.env.PATH, HOME: home, ...settings },
      });
    const ok = plan(base);
    assert.equal(ok.status, 0, ok.stderr || ok.stdout);
    assert.match(ok.stdout, /Plan: .*create/);
    const openAI = plan({ ...base, PO_CF_PROVIDER: 'openai', PO_CF_MODEL: 'gpt-4.1-mini' });
    assert.equal(openAI.status, 0, openAI.stderr || openAI.stdout);
    const mismatchedModel = plan({ ...base, PO_CF_PROVIDER: 'openai' });
    assert.notEqual(mismatchedModel.status, 0);
    assert.match(mismatchedModel.stdout + mismatchedModel.stderr, /PO_CF_MODEL/);
    const bad = plan({ ...base, PO_CF_INSTALL_ID: 'bad/name' });
    assert.notEqual(bad.status, 0);
    assert.match(bad.stdout + bad.stderr, /PO_CF_INSTALL_ID/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
