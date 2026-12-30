import { type ChildProcess, spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';

import { createTestPoDb, scopedNamespace } from '@agimon-ai/po-db/testing';
import { createNodePlatform, nodeVaultKeyFiles } from '@agimon-ai/po-host-node';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import contributions, { models } from '../../generated/migrations';
const [migration] = contributions;
import { createVault } from '../../src/services/vault';
import type { VaultHandle } from '../../src/services/vault/type';
import { createVaultKeyFiles } from '../../src/services/vaultDirectory';

const { path } = createNodePlatform();

/**
 * Child processes load the source through strip-types, which does not resolve
 * its extensionless relative imports; this hook maps them to the `.ts` file.
 */
const SOURCE_RESOLVER = `import {registerHooks} from 'node:module';
import {existsSync} from 'node:fs';
registerHooks({resolve(specifier, context, next) {
  if (specifier.startsWith('.') && !/\\.[cm]?[jt]s$/.test(specifier)) {
    for (const suffix of ['.ts', '/index.ts']) {
      const candidate = new URL(specifier + suffix, context.parentURL);
      if (existsSync(candidate)) return next(candidate.href, context);
    }
  }
  return next(specifier, context);
}});`;

const PACKAGE_DIRECTORY = path.resolve(import.meta.dirname, '../..');
const PROCESSES = 8;
const ROUNDS = 3;

let root: string;
let file: string;
let directory: string;
const children: ChildProcess[] = [];

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'po-vault-locks-'));
  file = path.join(root, 'po.sqlite');
  directory = path.join(root, 'vault');
});

afterEach(() => {
  for (const child of children.splice(0)) child.kill('SIGKILL');
  rmSync(root, { recursive: true, force: true });
});

/** A child with a vault on the shared file and no OS keyring, running `body` with `vault` in scope. */
function child(body: string, lease: { ttl: number; renew: number } = { ttl: 30_000, renew: 10_000 }) {
  const source = (relative: string) => JSON.stringify(new URL(`../../src/services/${relative}`, import.meta.url).href);
  const script = `${SOURCE_RESOLVER}
const {Effect} = await import('effect');
const {createTestPoDb,scopedNamespace} = await import('@agimon-ai/po-db/testing');
const {default: [migration], models} = await import(${source('../../generated/migrations.ts')});
const {createVault} = await import(${source('vault/index.ts')});
const {nodeVaultKeyFiles} = await import('@agimon-ai/po-host-node');
const {createVaultKeyFiles} = await import(${source('vaultDirectory/index.ts')});
const keyFiles = createVaultKeyFiles(nodeVaultKeyFiles);
const db = await createTestPoDb(${JSON.stringify(file)});
const namespace = db.namespace(migration.prefix, {ownerPackage: '@agimon-ai/po-vault'});
await namespace.migrate(migration.migrations, models);
const vault = createVault({
  runExit: Effect.runPromiseExit,
  database: scopedNamespace(namespace), directory: ${JSON.stringify(directory)}, keyring: async () => null, keyFiles, onNotice: (m) => console.error('notice', m),
  leaseTtlMs: ${lease.ttl}, leaseRenewMs: ${lease.renew},
});
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
${body}
vault.close();
await db.close();`;
  const process_ = spawn(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', script], {
    cwd: PACKAGE_DIRECTORY,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(process_);
  let stdout = '';
  let stderr = '';
  process_.stdout?.setEncoding('utf8').on('data', (data: string) => {
    stdout += data;
  });
  process_.stderr?.setEncoding('utf8').on('data', (data: string) => {
    stderr += data;
  });
  const exited = new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    process_.on('error', reject);
    process_.on('exit', (code) => resolve({ code, stdout, stderr }));
  });
  const printed = (text: string) =>
    new Promise<void>((resolve) => {
      const check = () => {
        if (stdout.includes(text)) resolve();
        else setTimeout(check, 10);
      };
      check();
    });
  return { process: process_, exited, printed };
}

async function parentVault(): Promise<{ vault: VaultHandle; close: () => Promise<void> }> {
  const db = await createTestPoDb(file);
  const namespace = db.namespace(migration.prefix, { ownerPackage: '@agimon-ai/po-vault' });
  await namespace.migrate(migration.migrations, models);
  const vault = createVault({
    runExit: Effect.runPromiseExit,
    database: scopedNamespace(namespace),
    directory,
    keyring: async () => null,
    keyFiles: createVaultKeyFiles(nodeVaultKeyFiles),
    onNotice: () => undefined,
  });
  return {
    vault,
    close: async () => {
      vault.close();
      await db.close();
    },
  };
}

describe('po-vault across processes', () => {
  it('serializes read, wait, write under withLock so no two writes start from one revision', async () => {
    const body = `for (let round = 0; round < ${ROUNDS}; round += 1) {
  await vault.withLock('agiflow', 'counter', async () => {
    const current = await vault.get('agiflow', 'counter');
    await sleep(15);
    const next = (current?.value ?? 0) + 1;
    await vault.put('agiflow', 'counter', next, { expectRevision: current?.revision ?? null });
  });
}`;
    const results = await Promise.all(Array.from({ length: PROCESSES }, () => child(body).exited));
    for (const result of results) {
      expect(result.code, result.stderr).toBe(0);
      expect(result.stderr).not.toContain('notice');
    }
    const { vault, close } = await parentVault();
    expect(await vault.get('agiflow', 'counter')).toMatchObject({
      value: PROCESSES * ROUNDS,
      revision: PROCESSES * ROUNDS,
    });
    expect(vault.status()).toEqual({ backend: 'file' });
    await close();
  }, 60_000);

  it('ends with one key when two processes create it for the first time', async () => {
    const results = await Promise.all(
      ['first', 'second'].map(
        (name) => child(`await vault.put('agiflow', ${JSON.stringify(name)}, ${JSON.stringify(name)});`).exited,
      ),
    );
    for (const result of results) expect(result.code, result.stderr).toBe(0);
    const { vault, close } = await parentVault();
    expect(await vault.get('agiflow', 'first')).toMatchObject({ value: 'first' });
    expect(await vault.get('agiflow', 'second')).toMatchObject({ value: 'second' });
    await close();
  }, 30_000);

  it('recovers a lease from a killed holder after its TTL', async () => {
    const lease = { ttl: 1_000, renew: 300 };
    const holder = child(
      `await vault.withLock('agiflow', 'global', async () => { console.log('held'); await sleep(60_000); });`,
      lease,
    );
    await holder.printed('held');
    holder.process.kill('SIGKILL');
    await holder.exited;
    const started = Date.now();
    const waiter = await child(
      `const value = await vault.withLock('agiflow', 'global', async () => 'mine'); console.log(value);`,
      lease,
    ).exited;
    expect(waiter.code, waiter.stderr).toBe(0);
    expect(waiter.stdout).toContain('mine');
    expect(Date.now() - started).toBeLessThan(10_000);
  }, 30_000);
});

describe('po-vault on a shared connection', () => {
  it('completes a put while a calendar-style transaction holds the connection', async () => {
    const db = await createTestPoDb();
    const namespace = db.namespace(migration.prefix, { ownerPackage: '@agimon-ai/po-vault' });
    await namespace.migrate(migration.migrations, models);
    const vault = createVault({
      runExit: Effect.runPromiseExit,
      database: scopedNamespace(namespace),
      directory,
      keyring: async () => null,
      keyFiles: createVaultKeyFiles(nodeVaultKeyFiles),
      onNotice: () => undefined,
    });
    await vault.put('agiflow', 'warm', 'up');
    await db.connection.exec('CREATE TABLE calendar_events (id TEXT) STRICT');
    const order: string[] = [];
    const transaction = db.connection.transaction(async (tx) => {
      await tx.get('SELECT COUNT(*) AS n FROM calendar_events');
      await new Promise((resolve) => setTimeout(resolve, 50));
      await tx.run(`INSERT INTO calendar_events VALUES ('e1')`);
      order.push('transaction');
    });
    const put = vault.put('agiflow', 'global', 'v').then((record) => {
      order.push('put');
      return record;
    });
    await Promise.all([transaction, put]);
    expect(order).toEqual(['transaction', 'put']);
    expect(await vault.get('agiflow', 'global')).toMatchObject({ value: 'v' });
    expect(await db.connection.all('SELECT id FROM calendar_events')).toEqual([{ id: 'e1' }]);
    vault.close();
    await db.close();
  });
});
