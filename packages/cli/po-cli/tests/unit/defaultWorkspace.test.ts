import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  createNamedWorkspaceFolder,
  createSessionWorkspaceFolder,
  discardEmptySessionFolder,
} from '../../src/builders/server/defaultWorkspace';
import { findRepositoryRoot } from '../../src/composition/repository';

const homes: string[] = [];

function temporaryHome(): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'po-default-workspace-'));
  homes.push(home);
  // Po's home folder makes home itself a repository root, which is why the default folder needs git.
  fs.mkdirSync(path.join(home, '.po'), { recursive: true });
  return home;
}

afterEach(() => {
  for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true });
});

describe('createSessionWorkspaceFolder', () => {
  it('allocates distinct durable working folders under one neutral Po boundary without Git', async () => {
    const home = temporaryHome();
    const serverDirectory = path.join(home, '.po', 'agent', 'server');
    const [first, second] = await Promise.all([
      createSessionWorkspaceFolder(serverDirectory),
      createSessionWorkspaceFolder(serverDirectory),
    ]);
    expect(first.root).toBe(second.root);
    expect(first.cwd).not.toBe(second.cwd);
    expect(await findRepositoryRoot(first.cwd)).toBe(first.root);
    expect(await findRepositoryRoot(second.cwd)).toBe(second.root);
    expect(fs.existsSync(path.join(first.root, '.git'))).toBe(false);
    expect(fs.existsSync(path.join(first.cwd, '.git'))).toBe(false);
    fs.writeFileSync(path.join(first.cwd, 'notes.txt'), 'first');
    fs.writeFileSync(path.join(second.cwd, 'notes.txt'), 'second');
    await discardEmptySessionFolder(first.cwd);
    expect(fs.readFileSync(path.join(first.cwd, 'notes.txt'), 'utf8')).toBe('first');
    expect(fs.readFileSync(path.join(second.cwd, 'notes.txt'), 'utf8')).toBe('second');
    const empty = await createSessionWorkspaceFolder(serverDirectory);
    await discardEmptySessionFolder(empty.cwd);
    expect(fs.existsSync(empty.cwd)).toBe(false);
    expect(fs.existsSync(first.root)).toBe(true);
  });
});

describe('createNamedWorkspaceFolder', () => {
  it('creates ~/.po/workspace/<name> as a git repository that resolves to itself', async () => {
    const home = temporaryHome();
    const folder = await createNamedWorkspaceFolder('My notes', home);

    expect(folder).toBe(path.join(home, '.po', 'workspace', 'My notes'));
    expect(fs.existsSync(path.join(folder, '.git'))).toBe(true);
    expect(await findRepositoryRoot(folder)).toBe(folder);
  });

  it('reuses an existing folder without initializing it again', async () => {
    const home = temporaryHome();
    const folder = await createNamedWorkspaceFolder('notes', home);
    fs.writeFileSync(path.join(folder, '.git', 'marker'), 'kept');

    await expect(createNamedWorkspaceFolder('notes', home)).resolves.toBe(folder);
    expect(fs.readFileSync(path.join(folder, '.git', 'marker'), 'utf8')).toBe('kept');
  });

  it('refuses names that are not a single folder', async () => {
    const home = temporaryHome();
    for (const name of ['', '..', '.', 'a/b', '../escape']) {
      await expect(createNamedWorkspaceFolder(name, home), name).rejects.toThrow('cannot be used');
    }
    expect(fs.existsSync(path.join(home, '.po', 'workspace'))).toBe(false);
  });
});
