import type { PO_VAULT_KEY_FILES_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import type { Effect } from 'effect';

import { VAULT_KEY_BYTES } from '../../constants/vault';
import { VaultError } from '../../dataTypes/VaultError';
import type { VaultKeyFiles } from '../vault/type';

type HostVaultKeyFiles = Effect.Success<typeof PO_VAULT_KEY_FILES_CONTRACT>;

function mapKeyFileError(error: unknown): VaultError {
  if (error instanceof VaultError) return error;
  if (error !== null && typeof error === 'object' && 'code' in error && error.code === 'invalid') {
    return new VaultError({ code: 'invalid' });
  }
  return new VaultError({ code: 'unavailable' });
}

/**
 * Ensures `directory` is an owner-only, non-symlink vault directory using the injected host service.
 */
export async function preparePrivateDirectory(directory: string, keyFiles: HostVaultKeyFiles): Promise<void> {
  try {
    await keyFiles.preparePrivateDirectory(directory);
  } catch (error) {
    throw mapKeyFileError(error);
  }
}

/**
 * Adapts the host's dedicated vault key-files service to `VaultKeyFiles`, mapping failures to `VaultError`.
 */
export function createVaultKeyFiles(keyFiles: HostVaultKeyFiles): VaultKeyFiles {
  async function readKeyFile(directory: string): Promise<Uint8Array | undefined> {
    try {
      return await keyFiles.readKeyFile(directory);
    } catch (error) {
      throw mapKeyFileError(error);
    }
  }

  async function createKeyFile(directory: string, key: Uint8Array): Promise<void> {
    if (key.length !== VAULT_KEY_BYTES) throw new VaultError({ code: 'invalid' });
    try {
      await keyFiles.createKeyFile(directory, key);
    } catch (error) {
      throw mapKeyFileError(error);
    }
  }

  async function removeKeyFile(directory: string): Promise<void> {
    try {
      await keyFiles.removeKeyFile(directory);
    } catch (error) {
      throw mapKeyFileError(error);
    }
  }

  return { readKeyFile, createKeyFile, removeKeyFile };
}
