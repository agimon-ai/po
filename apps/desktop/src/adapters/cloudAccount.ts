import fs from 'node:fs/promises';

import type { CloudAccountStore } from '@agimon-ai/po-identity/desktopAccount';

/** The subset of Electron's `safeStorage` this module needs. */
export interface SecretStorage {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

// Share the queue across adapters for the same file in Electron's main process.
const operations = new Map<string, Promise<unknown>>();

/** Keeps Po Identity's opaque account value encrypted by the operating system keychain in one file. */
export function secretFileAccountStore(file: string, storage: SecretStorage): CloudAccountStore {
  const serialize = <T>(operation: () => Promise<T>): Promise<T> => {
    const result = (operations.get(file) ?? Promise.resolve()).then(operation);
    const settled = result.then(
      () => undefined,
      () => undefined,
    );
    operations.set(file, settled);
    void settled.then(() => {
      if (operations.get(file) === settled) operations.delete(file);
    });
    return result;
  };
  const load = async (): Promise<string | undefined> => {
    let encrypted: Buffer;
    try {
      encrypted = await fs.readFile(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
    if (!storage.isEncryptionAvailable()) return undefined;
    try {
      return storage.decryptString(encrypted);
    } catch {
      return undefined; // A file this keychain cannot open reads as signed out.
    }
  };
  const clear = () => fs.rm(file, { force: true });
  return {
    load: () => serialize(load),
    save: (value) =>
      serialize(async () => {
        if (!storage.isEncryptionAvailable())
          throw new Error('Secure storage is unavailable, so Po Cloud cannot stay signed in.');
        await fs.writeFile(file, storage.encryptString(value), { mode: 0o600 });
        await fs.chmod(file, 0o600);
      }),
    clear: () => serialize(clear),
    clearIfMatches: (expectedRecordId) =>
      serialize(async () => {
        const value = await load();
        if (value === undefined) return false;
        let parsed: { recordId?: unknown } | null;
        try {
          parsed = JSON.parse(value) as typeof parsed;
        } catch {
          return false;
        }
        if (parsed?.recordId !== expectedRecordId) return false;
        await clear();
        return true;
      }),
  };
}
