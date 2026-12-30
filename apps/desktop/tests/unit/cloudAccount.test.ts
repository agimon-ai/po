import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { type SecretStorage, secretFileAccountStore } from '../../src/adapters/cloudAccount';

/** Reversible stand-in for safeStorage that still keeps the file unreadable as plain text. */
const sealed: SecretStorage = {
  isEncryptionAvailable: () => true,
  encryptString: (text) => Buffer.from(`sealed:${Buffer.from(text).toString('base64')}`),
  decryptString: (value) => {
    if (!value.toString().startsWith('sealed:')) throw new Error('Not sealed by this keychain');
    return Buffer.from(value.toString().replace(/^sealed:/u, ''), 'base64').toString();
  },
};

const directories: string[] = [];
afterEach(async () => {
  for (const directory of directories.splice(0)) await fs.rm(directory, { recursive: true, force: true });
});
async function accountFile(): Promise<string> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'po-cloud-account-'));
  directories.push(directory);
  return path.join(directory, 'cloud-account.bin');
}

describe('Po Cloud account file', () => {
  it('keeps the opaque value encrypted, owner-only, and gone after clear', async () => {
    const file = await accountFile();
    const store = secretFileAccountStore(file, sealed);
    await expect(store.load()).resolves.toBeUndefined();
    await store.save('{"cookie":"abc.sig"}');
    expect(await fs.readFile(file, 'utf8')).not.toContain('abc.sig');
    expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
    await expect(store.load()).resolves.toBe('{"cookie":"abc.sig"}');
    await store.clear();
    await store.clear();
    await expect(store.load()).resolves.toBeUndefined();
  });

  it('refuses to save without the keychain, and reads a file it cannot open as signed out', async () => {
    const file = await accountFile();
    const locked: SecretStorage = { ...sealed, isEncryptionAvailable: () => false };
    await expect(secretFileAccountStore(file, locked).save('value')).rejects.toThrow('Secure storage is unavailable');
    await expect(fs.access(file)).rejects.toThrow();
    await fs.writeFile(file, 'written by another keychain');
    await expect(secretFileAccountStore(file, sealed).load()).resolves.toBeUndefined();
    await expect(secretFileAccountStore(file, locked).load()).resolves.toBeUndefined();
  });
});
