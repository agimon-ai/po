import type { PO_VAULT_KEY_FILES_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import type { Effect } from 'effect';

import { VaultError } from '../../dataTypes/VaultError';
import type { VaultKeyFiles } from '../vault/type';

type HostVaultKeyFiles = Effect.Success<typeof PO_VAULT_KEY_FILES_CONTRACT>;

/** Edge runtimes have no private folder; a key lives only where a keyring keeps it. */
export async function preparePrivateDirectory(_directory: string, _keyFiles?: HostVaultKeyFiles): Promise<void> {
  throw new VaultError({ code: 'unavailable' });
}

export function createVaultKeyFiles(_keyFiles?: HostVaultKeyFiles): VaultKeyFiles {
  async function readKeyFile(_directory: string): Promise<Uint8Array | undefined> {
    throw new VaultError({ code: 'unavailable' });
  }

  async function createKeyFile(_directory: string, _key: Uint8Array): Promise<void> {
    throw new VaultError({ code: 'unavailable' });
  }

  async function removeKeyFile(_directory: string): Promise<void> {
    throw new VaultError({ code: 'unavailable' });
  }

  return { readKeyFile, createKeyFile, removeKeyFile };
}
