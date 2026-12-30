import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';

import type { PoDbHandle } from '@agimon-ai/po-db';
import { openPgliteConnection } from '@agimon-ai/po-db-postgres/testing';
import { createTestPoDb, scopedNamespace } from '@agimon-ai/po-db/testing';
import { createNodePlatform, nodeVaultKeyFiles } from '@agimon-ai/po-host-node';
import { Effect } from 'effect';

import contributions, { models } from '../../generated/migrations';
const [migration] = contributions;
import { createVault } from '../../src/services/vault';
import type { CreateVaultOptions, VaultHandle, VaultKeyring } from '../../src/services/vault/type';
import { createVaultKeyFiles } from '../../src/services/vaultDirectory';

const { path } = createNodePlatform();

/** An in-memory OS keyring; `fail` makes every call throw, like a keyring with no daemon behind it. */
export function fakeKeyring(): VaultKeyring & { passwords: Map<string, string>; fail: boolean; reads: number } {
  const passwords = new Map<string, string>();
  const keyring = {
    passwords,
    fail: false,
    reads: 0,
    async getPassword(account: string) {
      keyring.reads += 1;
      if (keyring.fail) throw new Error('keyring offline');
      return passwords.get(account) ?? null;
    },
    async setPassword(account: string, password: string) {
      if (keyring.fail) throw new Error('keyring offline');
      passwords.set(account, password);
    },
  };
  return keyring;
}

export interface Harness {
  readonly db: PoDbHandle;
  readonly directory: string;
  readonly notices: string[];
  open(overrides?: Partial<CreateVaultOptions>): VaultHandle;
  dispose(): Promise<void>;
}

/** A po-db (memory or `file`) plus a private temp folder for `key.bin`, and a factory for vaults on them. */
export async function createHarness(
  options: { file?: string; keyring?: VaultKeyring | null; dialect?: 'sqlite' | 'postgres' } = {},
): Promise<Harness> {
  const root = mkdtempSync(path.join(os.tmpdir(), 'po-vault-test-'));
  const db = await createTestPoDb(options.dialect === 'postgres' ? await openPgliteConnection() : options.file);
  const namespace = db.namespace(migration.prefix, { ownerPackage: '@agimon-ai/po-vault' });
  await namespace.migrate(migration.migrations, models);
  const directory = path.join(root, 'vault');
  const notices: string[] = [];
  const vaults: VaultHandle[] = [];
  const keyring = options.keyring === undefined ? null : options.keyring;
  return {
    db,
    directory,
    notices,
    open(overrides = {}) {
      const vault = createVault({
        runExit: Effect.runPromiseExit,
        database: scopedNamespace(namespace),
        directory,
        keyring: async () => keyring,
        keyFiles: createVaultKeyFiles(nodeVaultKeyFiles),
        onNotice: (message) => notices.push(message),
        ...overrides,
      });
      vaults.push(vault);
      return vault;
    },
    async dispose() {
      for (const vault of vaults) vault.close();
      await db.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}
