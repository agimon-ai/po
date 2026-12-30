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
import path from 'node:path';

import { VaultKeyFiles } from '@agimon-ai/po-contract';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { nodeHostProcess } from '../../src/services/nodeHostProcess';
import { createNodePlatform, createNodePlatformLayer } from '../../src/services/nodePlatform';
import { createNodeVaultKeyFiles, nodeVaultKeyFiles } from '../../src/services/nodeVaultKeyFiles';

const POSIX = process.platform !== 'win32';
let root: string;
let directory: string;

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'po-host-node-vault-'));
  directory = path.join(root, 'vault');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

async function rejectsWithCode(promise: Promise<unknown>, code: 'invalid' | 'unavailable'): Promise<void> {
  await expect(promise).rejects.toSatisfy(
    (error: unknown) => error instanceof Error && 'code' in error && error.code === code,
  );
}

describe.runIf(POSIX)('nodeVaultKeyFiles', () => {
  it('creates owner-only directory and repairs loose permissions', async () => {
    await nodeVaultKeyFiles.preparePrivateDirectory(directory);
    expect(statSync(directory).mode & 0o777).toBe(0o700);

    chmodSync(directory, 0o755);
    await nodeVaultKeyFiles.preparePrivateDirectory(directory);
    expect(statSync(directory).mode & 0o777).toBe(0o700);
  });

  it('refuses a symlinked directory and a file in its place', async () => {
    const real = path.join(root, 'real');
    mkdirSync(real, { mode: 0o700 });
    symlinkSync(real, directory);
    await rejectsWithCode(nodeVaultKeyFiles.preparePrivateDirectory(directory), 'unavailable');
    await rejectsWithCode(nodeVaultKeyFiles.createKeyFile(directory, randomBytes(32)), 'unavailable');

    rmSync(directory);
    writeFileSync(directory, 'not a directory');
    await rejectsWithCode(nodeVaultKeyFiles.preparePrivateDirectory(directory), 'unavailable');
    expect(await nodeVaultKeyFiles.readKeyFile(directory)).toBeUndefined();
  });

  it('writes key.bin at 0600 exclusively, reads it back, and rejects invalid length', async () => {
    const key = randomBytes(32);
    expect(await nodeVaultKeyFiles.readKeyFile(directory)).toBeUndefined();

    await nodeVaultKeyFiles.createKeyFile(directory, key);
    expect(statSync(path.join(directory, 'key.bin')).mode & 0o777).toBe(0o600);
    expect(await nodeVaultKeyFiles.readKeyFile(directory)).toEqual(new Uint8Array(key));
    expect(readFileSync(path.join(directory, 'key.bin'))).toEqual(key);

    await rejectsWithCode(nodeVaultKeyFiles.createKeyFile(directory, randomBytes(32)), 'unavailable');
    await rejectsWithCode(nodeVaultKeyFiles.createKeyFile(directory, randomBytes(16)), 'invalid');
  });

  it('refuses key.bin with wrong size, loose mode, hard link, symlink, or directory kind', async () => {
    await nodeVaultKeyFiles.preparePrivateDirectory(directory);
    const file = path.join(directory, 'key.bin');

    writeFileSync(file, randomBytes(31), { mode: 0o600 });
    await rejectsWithCode(nodeVaultKeyFiles.readKeyFile(directory), 'unavailable');

    writeFileSync(file, randomBytes(32), { mode: 0o600 });
    chmodSync(file, 0o640);
    await rejectsWithCode(nodeVaultKeyFiles.readKeyFile(directory), 'unavailable');
    chmodSync(file, 0o600);
    expect(await nodeVaultKeyFiles.readKeyFile(directory)).toHaveLength(32);

    const secondLink = path.join(root, 'second-link');
    linkSync(file, secondLink);
    await rejectsWithCode(nodeVaultKeyFiles.readKeyFile(directory), 'unavailable');
    rmSync(secondLink);

    rmSync(file);
    const target = path.join(root, 'target.bin');
    writeFileSync(target, randomBytes(32), { mode: 0o600 });
    symlinkSync(target, file);
    await rejectsWithCode(nodeVaultKeyFiles.readKeyFile(directory), 'unavailable');

    rmSync(file);
    mkdirSync(file);
    await rejectsWithCode(nodeVaultKeyFiles.readKeyFile(directory), 'unavailable');
  });

  it('fails closed when host mode inspection, repair, or ownership fails', async () => {
    mkdirSync(directory);
    chmodSync(directory, 0o755);

    const noopRepair = createNodeVaultKeyFiles({ ...nodeHostProcess, setFileMode: async () => {} });
    await rejectsWithCode(noopRepair.preparePrivateDirectory(directory), 'unavailable');

    const missingMode = createNodeVaultKeyFiles({ ...nodeHostProcess, fileMode: undefined });
    await rejectsWithCode(missingMode.preparePrivateDirectory(directory), 'unavailable');

    const foreignUid = createNodeVaultKeyFiles({ ...nodeHostProcess, getuid: () => -1 });
    await rejectsWithCode(foreignUid.preparePrivateDirectory(directory), 'unavailable');
    expect(statSync(directory).mode & 0o777).toBe(0o755);

    await nodeVaultKeyFiles.createKeyFile(directory, randomBytes(32));
    const looseMode = createNodeVaultKeyFiles({ ...nodeHostProcess, fileMode: async () => 0o644 });
    await rejectsWithCode(looseMode.readKeyFile(directory), 'unavailable');
    await rejectsWithCode(foreignUid.readKeyFile(directory), 'unavailable');
  });

  it('refuses to repair a directory replaced during mode inspection', async () => {
    mkdirSync(directory);
    const target = path.join(root, 'other');
    mkdirSync(target);
    chmodSync(target, 0o755);

    const files = createNodeVaultKeyFiles({
      ...nodeHostProcess,
      async fileMode() {
        renameSync(directory, path.join(root, 'old'));
        symlinkSync(target, directory);
        return 0o755;
      },
    });

    await rejectsWithCode(files.preparePrivateDirectory(directory), 'unavailable');
    expect(statSync(target).mode & 0o777).toBe(0o755);
  });

  it('rejects a different private inode swapped in during path mode check', async () => {
    await nodeVaultKeyFiles.createKeyFile(directory, randomBytes(32));

    const files = createNodeVaultKeyFiles({
      ...nodeHostProcess,
      async fileMode(file) {
        renameSync(file, path.join(root, 'old'));
        writeFileSync(file, randomBytes(32), { mode: 0o600 });
        return 0o600;
      },
    });

    await rejectsWithCode(files.readKeyFile(directory), 'unavailable');
  });

  it('removes key.bin and treats a missing file as a no-op', async () => {
    await nodeVaultKeyFiles.createKeyFile(directory, randomBytes(32));
    await nodeVaultKeyFiles.removeKeyFile(directory);
    expect(await nodeVaultKeyFiles.readKeyFile(directory)).toBeUndefined();
    await nodeVaultKeyFiles.removeKeyFile(directory);
  });
});

it('does not require POSIX ownership or mode services on Windows', async () => {
  const files = createNodeVaultKeyFiles({ platform: 'win32' });
  const key = randomBytes(32);
  await files.createKeyFile(directory, key);
  expect(await files.readKeyFile(directory)).toEqual(new Uint8Array(key));
  await rejectsWithCode(files.createKeyFile(directory, randomBytes(32)), 'unavailable');
});

it('binds vaultKeyFiles on createNodePlatform and VaultKeyFiles in createNodePlatformLayer', async () => {
  expect(createNodePlatform().vaultKeyFiles).toBe(nodeVaultKeyFiles);
  const service = await Effect.runPromise(Effect.provide(VaultKeyFiles, createNodePlatformLayer()));
  expect(service).toBe(nodeVaultKeyFiles);
});
