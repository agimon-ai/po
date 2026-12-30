import { constants } from 'node:fs';
import { lstat, mkdir, open, unlink } from 'node:fs/promises';
import path from 'node:path';

import type { PoHostProcessService, PoVaultKeyFiles } from '@agimon-ai/po-contract';

import { nodeHostProcess } from '../nodeHostProcess';

const VAULT_KEY_FILE = 'key.bin';
const VAULT_DIRECTORY_MODE = 0o700;
const VAULT_KEY_FILE_MODE = 0o600;
const VAULT_KEY_BYTES = 32;
/** Windows has no O_NOFOLLOW; there a plain open stands in. */
const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;
const GROUP_OTHER_BITS = 0o077;

export type VaultKeyFilesHost = Pick<PoHostProcessService, 'platform' | 'getuid' | 'fileMode' | 'setFileMode'>;

interface KeyFileError extends Error {
  readonly code: 'invalid' | 'unavailable';
}

function keyFileError(code: 'invalid' | 'unavailable', message: string, cause?: unknown): KeyFileError {
  const error = new Error(message, cause === undefined ? undefined : { cause });
  return Object.assign(error, { code });
}

function isKeyFileError(error: unknown): error is KeyFileError {
  return error instanceof Error && 'code' in error && (error.code === 'invalid' || error.code === 'unavailable');
}

function ownedByUser(host: VaultKeyFilesHost, uid: number): boolean {
  return host.platform === 'win32' || host.getuid?.() === uid;
}

async function privateMode(host: VaultKeyFilesHost, file: string): Promise<boolean> {
  const mode = await host.fileMode?.(file);
  if (mode === undefined || !Number.isInteger(mode)) {
    throw keyFileError('unavailable', 'Host file mode inspection is unavailable');
  }
  return (mode & GROUP_OTHER_BITS) === 0;
}

function errorCode(error: unknown): string | undefined {
  return error !== null && typeof error === 'object' && 'code' in error ? String(error.code) : undefined;
}

/**
 * Owner-only vault key-file operations on this Node host's disk without exposing raw handles.
 */
export function createNodeVaultKeyFiles(host: VaultKeyFilesHost = nodeHostProcess): PoVaultKeyFiles {
  async function preparePrivateDirectory(directory: string): Promise<void> {
    try {
      await mkdir(directory, { recursive: true, mode: VAULT_DIRECTORY_MODE });
      const stats = await lstat(directory);
      if (stats.isSymbolicLink() || !stats.isDirectory() || !ownedByUser(host, stats.uid)) {
        throw keyFileError('unavailable', 'Vault directory must be a non-symlink directory owned by the current user');
      }
      if (host.platform !== 'win32') {
        const checkIdentity = async () => {
          const current = await lstat(directory);
          if (
            current.dev !== stats.dev ||
            current.ino !== stats.ino ||
            !current.isDirectory() ||
            !ownedByUser(host, current.uid)
          ) {
            throw keyFileError('unavailable', 'Vault directory identity changed during verification');
          }
          return current.mode;
        };
        const privateDirectory = await privateMode(host, directory);
        const mode = await checkIdentity();
        if (!privateDirectory || (mode & GROUP_OTHER_BITS) !== 0) {
          if (!host.setFileMode) {
            throw keyFileError('unavailable', 'Host file mode repair is unavailable');
          }
          await host.setFileMode(directory, VAULT_DIRECTORY_MODE);
          if (!(await privateMode(host, directory)) || ((await checkIdentity()) & GROUP_OTHER_BITS) !== 0) {
            throw keyFileError('unavailable', 'Vault directory permissions could not be restricted to owner-only');
          }
        }
      }
    } catch (error) {
      throw isKeyFileError(error) ? error : keyFileError('unavailable', 'Vault directory is unavailable', error);
    }
  }

  async function readKeyFile(directory: string): Promise<Uint8Array | undefined> {
    const file = path.join(directory, VAULT_KEY_FILE);
    let handle;
    try {
      handle = await open(file, constants.O_RDONLY | NO_FOLLOW);
    } catch (error) {
      if (errorCode(error) === 'ENOENT' || errorCode(error) === 'ENOTDIR') return undefined;
      throw keyFileError('unavailable', 'Vault key file could not be opened', error);
    }
    try {
      // Path-based permission checks cannot attest to the inode opened above.
      if (host.platform !== 'win32' && !(await privateMode(host, file))) {
        throw keyFileError('unavailable', 'Vault key file permissions are not owner-only');
      }
      const stats = await handle.stat();
      const current = await lstat(file);
      if (
        !stats.isFile() ||
        !current.isFile() ||
        current.dev !== stats.dev ||
        current.ino !== stats.ino ||
        stats.nlink !== 1 ||
        !ownedByUser(host, stats.uid) ||
        (host.platform !== 'win32' && (stats.mode & GROUP_OTHER_BITS) !== 0) ||
        stats.size !== VAULT_KEY_BYTES
      ) {
        throw keyFileError('unavailable', 'Vault key file failed security checks');
      }
      const key = new Uint8Array(VAULT_KEY_BYTES);
      const { bytesRead } = await handle.read(key, 0, VAULT_KEY_BYTES, 0);
      if (bytesRead !== VAULT_KEY_BYTES) {
        throw keyFileError('unavailable', 'Vault key file read was incomplete');
      }
      return key;
    } catch (error) {
      throw isKeyFileError(error) ? error : keyFileError('unavailable', 'Vault key file is unavailable', error);
    } finally {
      await handle.close();
    }
  }

  async function createKeyFile(directory: string, key: Uint8Array): Promise<void> {
    if (key.length !== VAULT_KEY_BYTES) {
      throw keyFileError('invalid', 'Vault key must be exactly 32 bytes');
    }
    await preparePrivateDirectory(directory);
    try {
      const handle = await open(
        path.join(directory, VAULT_KEY_FILE),
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NO_FOLLOW,
        VAULT_KEY_FILE_MODE,
      );
      try {
        await handle.write(key, 0, key.length, 0);
        await handle.sync();
      } finally {
        await handle.close();
      }
    } catch (error) {
      throw keyFileError('unavailable', 'Vault key file could not be created', error);
    }
  }

  async function removeKeyFile(directory: string): Promise<void> {
    try {
      await unlink(path.join(directory, VAULT_KEY_FILE));
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') {
        throw keyFileError('unavailable', 'Vault key file could not be removed', error);
      }
    }
  }

  return { preparePrivateDirectory, readKeyFile, createKeyFile, removeKeyFile };
}

export const nodeVaultKeyFiles: PoVaultKeyFiles = createNodeVaultKeyFiles();
