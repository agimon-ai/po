import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, expect, it } from 'vitest';

import { RIFT_CONFIG_FILE, createWorktreeRift } from '../../../../src/services/riftCli';
import { createTestGitHost } from '../../../support/gitSandbox';

const savedPath = process.env.PATH;
const testHost = createTestGitHost();
let admittedPath: string;
let root: string | undefined;

afterEach(() => {
  if (root !== undefined) fs.rmSync(root, { recursive: true, force: true });
});

/** A machine without the CLI was never `rift init`ed either, so the install is asked for first. */
it('reports a missing rift CLI before the missing init', async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-rift-'));
  fs.writeFileSync(path.join(root, RIFT_CONFIG_FILE), 'version = 1\n');
  admittedPath = path.join(root, 'no-bin');

  await expect(
    createWorktreeRift({ PATH: admittedPath }, undefined, undefined, testHost).create({
      repositoryRoot: root,
      path: path.join(root, 'wt'),
      branch: 'wt/one',
      baseRef: 'HEAD',
      existing: false,
    }),
  ).rejects.toMatchObject({ code: 'rift_missing' });
});

/** A stand-in rift: `create` makes an empty folder and exits with CREATE_EXIT, `remove` exits with REMOVE_EXIT. */
function fakeRift(createExit: number, removeExit: number): string {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-rift-'));
  fs.writeFileSync(path.join(root, RIFT_CONFIG_FILE), 'version = 1\n');
  fs.mkdirSync(path.join(root, '.rift'));
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(
    path.join(bin, 'rift'),
    `#!/bin/sh\nif [ "$1" = create ]; then mkdir -p "$4/$6"; exit ${String(createExit)}; fi\nif [ "$1" = remove ]; then exit ${String(removeExit)}; fi\n`,
    { mode: 0o755 },
  );
  admittedPath = `${bin}${path.delimiter}${savedPath ?? ''}`;
  return root;
}

const request = (repositoryRoot: string) => ({
  repositoryRoot,
  path: path.join(repositoryRoot, 'trees', 'wt'),
  branch: 'wt/one',
  baseRef: 'HEAD',
  existing: false,
});

it('types each rift failure with a recovery line instead of a bare exit code', async () => {
  const repository = fakeRift(3, 4);
  await expect(
    createWorktreeRift({ PATH: admittedPath }, undefined, undefined, testHost).create(request(repository)),
  ).rejects.toMatchObject({
    code: 'rift_create_failed',
    message: expect.stringContaining('Recovery:'),
  });

  fs.mkdirSync(request(repository).path, { recursive: true });
  await expect(
    createWorktreeRift({ PATH: admittedPath }, undefined, undefined, testHost).create(request(repository)),
  ).rejects.toMatchObject({
    code: 'worktree_exists',
  });
  await expect(
    createWorktreeRift({ PATH: admittedPath }, undefined, undefined, testHost).remove(request(repository).path),
  ).rejects.toMatchObject({
    code: 'rift_remove_failed',
    message: expect.stringContaining('Recovery:'),
  });
});

it('preserves a failed cleanup as the cause of the classified Git error', async () => {
  const repository = fakeRift(0, 1);
  await expect(
    createWorktreeRift({ PATH: admittedPath }, undefined, undefined, testHost).create(request(repository)),
  ).rejects.toMatchObject({
    code: 'git_failed',
    cause: { code: 'rift_remove_failed' },
    message: expect.stringContaining('Cleanup failed'),
  });
});
it('classifies git failures inside a rift copy through the shared git failure rules', async () => {
  const repository = fakeRift(0, 0);
  // The fake copy has no .git, so the branch switch fails the way a broken copy would.
  await expect(
    createWorktreeRift({ PATH: admittedPath }, undefined, undefined, testHost).create(request(repository)),
  ).rejects.toMatchObject({
    code: 'git_failed',
    message: expect.stringContaining('Recovery:'),
  });
  await expect(
    createWorktreeRift({ PATH: admittedPath }, undefined, undefined, testHost).fetchBranch({
      repositoryRoot: repository,
      path: request(repository).path,
      branch: 'wt/one',
    }),
  ).rejects.toMatchObject({ code: 'git_failed' });
});
