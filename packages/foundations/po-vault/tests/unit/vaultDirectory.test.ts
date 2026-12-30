import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';

import { createNodePlatform, createNodeVaultKeyFiles, nodeVaultKeyFiles } from '@agimon-ai/po-host-node';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { VaultError } from '../../src/dataTypes/VaultError';
import { createVaultKeyFiles, preparePrivateDirectory } from '../../src/services/vaultDirectory';
import * as edge from '../../src/services/vaultDirectory/index.edge';
import { loadKeyring } from '../../src/services/vaultKeyring';
import { loadKeyring as loadEdgeKeyring } from '../../src/services/vaultKeyring/index.edge';
import { nodeProcess } from '../support/hostProcess';

const { path } = createNodePlatform();

const { createKeyFile, readKeyFile, removeKeyFile } = createVaultKeyFiles(nodeVaultKeyFiles);
const POSIX = process.platform !== 'win32';
let root: string;
let directory: string;

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'po-vault-dir-'));
  directory = path.join(root, 'vault');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

async function unavailable(promise: Promise<unknown>): Promise<void> {
  await expect(promise).rejects.toSatisfy(
    (error: unknown) => error instanceof VaultError && error.code === 'unavailable',
  );
}

describe.runIf(POSIX)('vault directory', () => {
  it('creates the folder owner-only and repairs loose permissions', async () => {
    await preparePrivateDirectory(directory, nodeVaultKeyFiles);
    expect(statSync(directory).mode & 0o777).toBe(0o700);
    chmodSync(directory, 0o755);
    await preparePrivateDirectory(directory, nodeVaultKeyFiles);
    expect(statSync(directory).mode & 0o777).toBe(0o700);
  });

  it('refuses a symlinked folder and a file in its place', async () => {
    const real = path.join(root, 'real');
    mkdirSync(real, { mode: 0o700 });
    symlinkSync(real, directory);
    await unavailable(preparePrivateDirectory(directory, nodeVaultKeyFiles));
    await unavailable(createKeyFile(directory, randomBytes(32)));
    rmSync(directory);
    writeFileSync(directory, 'not a folder');
    await unavailable(preparePrivateDirectory(directory, nodeVaultKeyFiles));
  });

  it('writes key.bin at 0600 exactly once and reads it back', async () => {
    const key = randomBytes(32);
    expect(await readKeyFile(directory)).toBeUndefined();
    await createKeyFile(directory, key);
    expect(statSync(path.join(directory, 'key.bin')).mode & 0o777).toBe(0o600);
    expect(await readKeyFile(directory)).toEqual(new Uint8Array(key));
    expect(readFileSync(path.join(directory, 'key.bin'))).toEqual(key);
    await unavailable(createKeyFile(directory, randomBytes(32)));
    await expect(createKeyFile(directory, randomBytes(16))).rejects.toSatisfy(
      (error: unknown) => error instanceof VaultError && error.code === 'invalid',
    );
  });

  it('refuses a key.bin of the wrong size, mode, link count or kind', async () => {
    await preparePrivateDirectory(directory, nodeVaultKeyFiles);
    const file = path.join(directory, 'key.bin');

    writeFileSync(file, randomBytes(31), { mode: 0o600 });
    await unavailable(readKeyFile(directory));

    writeFileSync(file, randomBytes(32), { mode: 0o600 });
    chmodSync(file, 0o640);
    await unavailable(readKeyFile(directory));
    chmodSync(file, 0o600);
    expect(await readKeyFile(directory)).toHaveLength(32);

    linkSync(file, path.join(root, 'second-link'));
    await unavailable(readKeyFile(directory));
    rmSync(path.join(root, 'second-link'));

    rmSync(file);
    const target = path.join(root, 'target.bin');
    writeFileSync(target, randomBytes(32), { mode: 0o600 });
    symlinkSync(target, file);
    await unavailable(readKeyFile(directory));

    rmSync(file);
    mkdirSync(file);
    await unavailable(readKeyFile(directory));
  });

  it('fails closed when host mode inspection or repair is unavailable', async () => {
    const host = nodeProcess();
    mkdirSync(directory);
    chmodSync(directory, 0o755);
    await unavailable(
      preparePrivateDirectory(directory, createNodeVaultKeyFiles({ ...host, setFileMode: async () => {} })),
    );
    await unavailable(preparePrivateDirectory(directory, createNodeVaultKeyFiles({ ...host, getuid: () => -1 })));
    expect(statSync(directory).mode & 0o777).toBe(0o755);
    await createKeyFile(directory, randomBytes(32));
    await unavailable(
      createVaultKeyFiles(createNodeVaultKeyFiles({ ...host, fileMode: async () => 0o644 })).readKeyFile(directory),
    );
    await unavailable(
      createVaultKeyFiles(createNodeVaultKeyFiles({ ...host, getuid: () => -1 })).readKeyFile(directory),
    );
  });

  it('refuses to repair a directory replaced during mode inspection', async () => {
    mkdirSync(directory);
    const target = path.join(root, 'other');
    mkdirSync(target);
    chmodSync(target, 0o755);
    await unavailable(
      preparePrivateDirectory(
        directory,
        createNodeVaultKeyFiles({
          ...nodeProcess(),
          async fileMode() {
            renameSync(directory, path.join(root, 'old'));
            symlinkSync(target, directory);
            return 0o755;
          },
        }),
      ),
    );
    expect(statSync(target).mode & 0o777).toBe(0o755);
  });

  it('rejects a different private inode swapped in during a path mode check', async () => {
    await createKeyFile(directory, randomBytes(32));
    const files = createVaultKeyFiles(
      createNodeVaultKeyFiles({
        ...nodeProcess(),
        async fileMode(file) {
          renameSync(file, path.join(root, 'old'));
          writeFileSync(file, randomBytes(32), { mode: 0o600 });
          return 0o600;
        },
      }),
    );
    await unavailable(files.readKeyFile(directory));
  });

  it('removes a key file, and a missing one is fine', async () => {
    await createKeyFile(directory, randomBytes(32));
    await removeKeyFile(directory);
    expect(await readKeyFile(directory)).toBeUndefined();
    await removeKeyFile(directory);
  });
});

describe('edge siblings', () => {
  it('have no private folder and no keyring', async () => {
    const files = edge.createVaultKeyFiles(nodeVaultKeyFiles);
    await unavailable(edge.preparePrivateDirectory(directory, nodeVaultKeyFiles));
    await unavailable(files.readKeyFile(directory));
    await unavailable(files.createKeyFile(directory, randomBytes(32)));
    await unavailable(files.removeKeyFile(directory));
    expect(await loadEdgeKeyring()).toBeNull();
  });

  it('loads the Node keyring module lazily as an adapter', async () => {
    const keyring = await loadKeyring();
    // The module ships for this platform in the workspace; the adapter exposes only the two calls.
    expect(
      keyring === null || (typeof keyring.getPassword === 'function' && typeof keyring.setPassword === 'function'),
    ).toBe(true);
  });
});

it('does not require POSIX ownership or mode services on Windows', async () => {
  const files = createVaultKeyFiles(createNodeVaultKeyFiles({ platform: 'win32' }));
  const key = randomBytes(32);
  await files.createKeyFile(directory, key);
  expect(await files.readKeyFile(directory)).toEqual(new Uint8Array(key));
  await unavailable(files.createKeyFile(directory, randomBytes(32)));
});
