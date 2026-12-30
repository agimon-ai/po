import { createDecipheriv, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';

import { createNodePlatform, nodeVaultKeyFiles } from '@agimon-ai/po-host-node';
import { Bytes, Result } from 'effect';
import { Base64, Hex } from 'effect/encoding';
import { afterEach, describe, expect, it } from 'vitest';

import contributions, { models } from '../../generated/migrations';
import { VaultError } from '../../src/dataTypes/VaultError';
const [migration] = contributions;
import { packBox, seal } from '../../src/services/vaultCrypto';
import { createVaultKeyFiles } from '../../src/services/vaultDirectory';
import { createHarness, fakeKeyring, type Harness } from '../support/vaultHarness';

const { path } = createNodePlatform();

const { createKeyFile, readKeyFile, removeKeyFile } = createVaultKeyFiles(nodeVaultKeyFiles);
const POSIX = process.platform !== 'win32';
const harnesses: Harness[] = [];

afterEach(async () => {
  for (const harness of harnesses.splice(0)) await harness.dispose();
});

async function harnessWith(keyring: ReturnType<typeof fakeKeyring> | null): Promise<Harness> {
  const harness = await createHarness({ keyring });
  harnesses.push(harness);
  return harness;
}

function keyFile(harness: Harness): string {
  return path.join(harness.directory, 'key.bin');
}

async function codeOf(promise: Promise<unknown>): Promise<string | undefined> {
  return promise.then(
    () => undefined,
    (error: unknown) => (error instanceof VaultError ? error.code : String(error)),
  );
}

describe('data-encryption key', () => {
  it('touches no keyring and no folder until first use', async () => {
    const keyring = fakeKeyring();
    const harness = await harnessWith(keyring);
    const vault = harness.open();
    expect(vault.status()).toEqual({ backend: undefined });
    expect(keyring.reads).toBe(0);
    expect(existsSync(harness.directory)).toBe(false);
  });

  it('keeps the key in the keyring on a first run and writes no key.bin', async () => {
    const keyring = fakeKeyring();
    const harness = await harnessWith(keyring);
    const vault = harness.open();
    await vault.put('agiflow', 'global', 'v');
    expect(vault.status()).toEqual({ backend: 'keyring' });
    expect(existsSync(keyFile(harness))).toBe(false);
    const [account, password] = [...keyring.passwords][0] ?? [];
    expect(account).toMatch(/^dek:[0-9a-f]{32}$/u);
    expect(Result.getOrThrow(Base64.decode(password ?? ''))).toHaveLength(32);
    expect(await harness.open().get('agiflow', 'global')).toMatchObject({ value: 'v' });
  });

  it('creates an owner-only key.bin when there is no keyring module', async () => {
    const harness = await harnessWith(null);
    const vault = harness.open();
    await vault.put('agiflow', 'global', 'v');
    expect(vault.status()).toEqual({ backend: 'file' });
    expect(readFileSync(keyFile(harness))).toHaveLength(32);
    if (POSIX) {
      expect(statSync(keyFile(harness)).mode & 0o777).toBe(0o600);
      expect(statSync(harness.directory).mode & 0o777).toBe(0o700);
    }
    expect(await harness.open().get('agiflow', 'global')).toMatchObject({ value: 'v' });
  });

  it('waits for an initializing writer before rejecting its incomplete key.bin', async () => {
    const harness = await harnessWith(null);
    let signalStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      signalStarted = resolve;
    });
    let signalFinish!: () => void;
    const finish = new Promise<void>((resolve) => {
      signalFinish = resolve;
    });
    let signalRead!: () => void;
    const read = new Promise<void>((resolve) => {
      signalRead = resolve;
    });
    const writer = harness.open({
      keyFiles: {
        readKeyFile,
        removeKeyFile,
        async createKeyFile(directory, key) {
          mkdirSync(directory, { recursive: true, mode: 0o700 });
          writeFileSync(keyFile(harness), new Uint8Array(), { flag: 'wx', mode: 0o600 });
          signalStarted();
          await finish;
          writeFileSync(keyFile(harness), key);
        },
      },
    });
    const reader = harness.open({
      keyFiles: {
        createKeyFile,
        removeKeyFile,
        async readKeyFile(directory) {
          try {
            return await readKeyFile(directory);
          } finally {
            signalRead();
          }
        },
      },
    });
    const writing = writer.put('agiflow', 'writer', 'first');
    await started;
    const reading = codeOf(reader.put('agiflow', 'reader', 'second'));
    try {
      await read;
    } finally {
      signalFinish();
    }
    await writing;
    expect(await reading).toBeUndefined();
    expect(await harness.open().get('agiflow', 'writer')).toMatchObject({ value: 'first' });
    expect(await harness.open().get('agiflow', 'reader')).toMatchObject({ value: 'second' });
    expect(harness.notices).toEqual([]);
  });

  it('falls back to key.bin on a first run when the keyring throws', async () => {
    const keyring = fakeKeyring();
    keyring.fail = true;
    const harness = await harnessWith(keyring);
    const vault = harness.open();
    await vault.put('agiflow', 'global', 'v');
    expect(vault.status()).toEqual({ backend: 'file' });
    expect(existsSync(keyFile(harness))).toBe(true);
    expect(await harness.open().get('agiflow', 'global')).toMatchObject({ value: 'v' });
  });

  it('falls back to key.bin when the keyring does not read back what it stored', async () => {
    const keyring = fakeKeyring();
    keyring.setPassword = async () => undefined;
    const harness = await harnessWith(keyring);
    const vault = harness.open();
    await vault.put('agiflow', 'global', 'v');
    expect(vault.status()).toEqual({ backend: 'file' });
  });

  it('is locked, and makes no new key, when the keyring throws and there is no key.bin', async () => {
    const keyring = fakeKeyring();
    const harness = await harnessWith(keyring);
    await harness.open().put('agiflow', 'global', 'v');
    keyring.fail = true;
    const vault = harness.open();
    expect(await codeOf(vault.get('agiflow', 'global'))).toBe('locked');
    expect(await codeOf(vault.put('agiflow', 'other', 'v'))).toBe('locked');
    expect(existsSync(keyFile(harness))).toBe(false);
    keyring.fail = false;
    expect(await vault.get('agiflow', 'global')).toMatchObject({ value: 'v' });
    expect(harness.notices).toEqual([]);
  });

  it('is locked when key.bin has loose permissions or the wrong size', async () => {
    const harness = await harnessWith(null);
    await harness.open().put('agiflow', 'global', 'v');
    if (POSIX) {
      chmodSync(keyFile(harness), 0o644);
      expect(await codeOf(harness.open().get('agiflow', 'global'))).toBe('locked');
      chmodSync(keyFile(harness), 0o600);
    }
    const original = readFileSync(keyFile(harness));
    writeFileSync(keyFile(harness), Bytes.concat([original, Uint8Array.of(1)]));
    expect(await codeOf(harness.open().get('agiflow', 'global'))).toBe('locked');
    writeFileSync(keyFile(harness), original);
    expect(await harness.open().get('agiflow', 'global')).toMatchObject({ value: 'v' });
    expect(harness.notices).toEqual([]);
  });

  it('preserves the key check and ciphertext until the original keyring is restored', async () => {
    const keyring = fakeKeyring();
    const harness = await harnessWith(keyring);
    await harness.open().put('agiflow', 'global', 'v');
    await harness.open().put('unsendbox', 'session', 'w');
    const snapshot = async () => ({
      meta: await harness.db.connection.all(`SELECT * FROM ${migration.prefix}_meta`),
      rows: await harness.db.connection.all(`SELECT * FROM ${migration.prefix}_entries`),
    });
    const before = await snapshot();
    const original = new Map(keyring.passwords);
    keyring.passwords.clear();
    const vault = harness.open();
    expect(await codeOf(vault.get('agiflow', 'global'))).toBe('locked');
    expect(harness.notices[0]).toContain('preserved');
    expect(await codeOf(vault.put('agiflow', 'global', 'new'))).toBe('locked');
    expect(await codeOf(vault.delete('agiflow', 'global'))).toBe('locked');
    expect(await snapshot()).toEqual(before);
    expect(keyring.passwords.size).toBe(0);
    for (const [account, password] of original) keyring.passwords.set(account, password);
    expect(await vault.get('agiflow', 'global')).toMatchObject({ value: 'v', revision: 1 });
  });

  it('does not replace a mismatched key file', async () => {
    const harness = await harnessWith(null);
    await harness.open().put('agiflow', 'global', 'v');
    const original = readFileSync(keyFile(harness));
    const other = randomBytes(32);
    writeFileSync(keyFile(harness), other);
    const vault = harness.open();
    expect(await codeOf(vault.get('agiflow', 'global'))).toBe('locked');
    expect(await codeOf(vault.put('agiflow', 'global', 'again'))).toBe('locked');
    expect(readFileSync(keyFile(harness))).toEqual(other);
    writeFileSync(keyFile(harness), original);
    expect(await vault.get('agiflow', 'global')).toMatchObject({ value: 'v' });
  });

  it('picks the candidate that decrypts the check row', async () => {
    const fileOnly = await harnessWith(null);
    await fileOnly.open().put('agiflow', 'global', 'v');
    const account = `dek:${Hex.encode(
      (await fileOnly.db.connection.get<{ value: Uint8Array }>(
        `SELECT value FROM ${migration.prefix}_meta WHERE name = 'vault_id'`,
      ))!.value,
    )}`;
    const keyring = fakeKeyring();
    keyring.passwords.set(account, Base64.encode(randomBytes(32)));
    const vault = fileOnly.open({ keyring: async () => keyring });
    expect(await vault.get('agiflow', 'global')).toMatchObject({ value: 'v' });
    expect(vault.status()).toEqual({ backend: 'file' });
    expect(fileOnly.notices).toEqual([]);
  });

  it('refuses to reseed a missing check over existing entries even with a cached key', async () => {
    const harness = await harnessWith(null);
    const vault = harness.open();
    await vault.put('agiflow', 'a', 'v');
    await harness.db.connection.run(`DELETE FROM ${migration.prefix}_meta WHERE name = 'dek_check'`);
    expect(await codeOf(vault.put('agiflow', 'b', 'new'))).toBe('corrupt');
    expect(await codeOf(harness.open().get('agiflow', 'a'))).toBe('corrupt');
    expect(await vault.list()).toHaveLength(1);
  });

  it.each(['sqlite', 'postgres'] as const)(
    'reapplies the baseline on a %s database without losing the ciphertext or changing the revision',
    async (dialect) => {
      const harness = await createHarness({ dialect });
      harnesses.push(harness);
      const key = randomBytes(32);
      await createKeyFile(harness.directory, key);
      const check = packBox(await seal(key, 'po-vault-v1', 'po-vault:check'));
      await harness.db.connection.run(`INSERT INTO ${migration.prefix}_meta VALUES ('dek_check', ?)`, check);
      const box = await seal(key, JSON.stringify('original'), 'mcp.oauth\0server');
      await harness.db.connection.run(
        `INSERT INTO ${migration.prefix}_entries (namespace,key,revision,updated_at,iv,tag,ciphertext) VALUES ('mcp.oauth','server',8,500,?,?,?)`,
        box.iv,
        box.tag,
        box.ciphertext,
      );
      const original = await harness.db.connection.get(`SELECT iv, tag, ciphertext FROM ${migration.prefix}_entries`);
      await harness.db
        .namespace(migration.prefix, { ownerPackage: '@agimon-ai/po-vault' })
        .migrate(migration.migrations, models);
      const vault = harness.open();
      expect(await vault.get('mcp.oauth', 'server')).toEqual({ revision: 8, updatedAt: 500, value: 'original' });
      expect(await harness.db.connection.get(`SELECT iv, tag, ciphertext FROM ${migration.prefix}_entries`)).toEqual(
        original,
      );
      expect(readFileSync(keyFile(harness))).toEqual(key);
      await vault.withLease!('mcp.oauth', 'server', (lease) => lease.beginRedemption(8));
      expect(await codeOf(harness.open().withLease!('mcp.oauth', 'server', (lease) => lease.beginRedemption(8)))).toBe(
        'uncertain',
      );
      const pending = await vault.removals.schedule('mcp.oauth', 'server', 8);
      expect(pending.undoUntil).toBeGreaterThan(Date.now());
      await vault.put('mcp.oauth', 'server', 'replacement', { expectRevision: 8 });
      expect(await vault.removals.list()).toEqual([expect.not.objectContaining({ pendingRemoval: expect.anything() })]);
      await vault.withLease!('mcp.oauth', 'server', (lease) => lease.beginRedemption(9));
    },
    30000,
  );

  it('stores rows in the documented format', async () => {
    const harness = await harnessWith(null);
    const vault = harness.open();
    const written = await vault.put('mcp.oauth', 'user/server', { token: 't' });
    const key = readFileSync(keyFile(harness));
    const row = (await harness.db.connection.get<{
      namespace: string;
      key: string;
      revision: number;
      updated_at: number;
      iv: Uint8Array;
      tag: Uint8Array;
      ciphertext: Uint8Array;
    }>(`SELECT * FROM ${migration.prefix}_entries`))!;
    expect(row).toMatchObject({
      namespace: 'mcp.oauth',
      key: 'user/server',
      revision: 1,
      updated_at: written.updatedAt,
    });
    expect(row.iv).toHaveLength(12);
    expect(row.tag).toHaveLength(16);
    const decipher = createDecipheriv('aes-256-gcm', key, row.iv);
    decipher.setAAD(new TextEncoder().encode('mcp.oauth\0user/server'));
    decipher.setAuthTag(row.tag);
    expect(new TextDecoder().decode(Bytes.concat([decipher.update(row.ciphertext), decipher.final()]))).toBe(
      '{"token":"t"}',
    );

    const check = new Uint8Array(
      (await harness.db.connection.get<{ value: Uint8Array }>(
        `SELECT value FROM ${migration.prefix}_meta WHERE name = 'dek_check'`,
      ))!.value,
    );
    const checkDecipher = createDecipheriv('aes-256-gcm', key, check.subarray(0, 12));
    checkDecipher.setAAD(new TextEncoder().encode('po-vault:check'));
    checkDecipher.setAuthTag(check.subarray(12, 28));
    expect(
      new TextDecoder().decode(Bytes.concat([checkDecipher.update(check.subarray(28)), checkDecipher.final()])),
    ).toBe('po-vault-v1');
    expect(
      (await harness.db.connection.get<{ value: Uint8Array }>(
        `SELECT value FROM ${migration.prefix}_meta WHERE name = 'vault_id'`,
      ))!.value,
    ).toHaveLength(16);
    expect(await harness.db.connection.get(`SELECT version FROM ${migration.prefix}_migrations`)).toEqual({
      version: 1,
    });
  });

  it('refuses a key.bin reached through a symlinked folder entry', async () => {
    if (!POSIX) return;
    const harness = await harnessWith(null);
    mkdirSync(harness.directory, { recursive: true, mode: 0o700 });
    const target = path.join(path.dirname(harness.directory), 'elsewhere.bin');
    writeFileSync(target, randomBytes(32), { mode: 0o600 });
    const { symlinkSync } = await import('node:fs');
    symlinkSync(target, keyFile(harness));
    expect(await codeOf(harness.open().put('agiflow', 'global', 'v'))).toBe('unavailable');
  });
});
