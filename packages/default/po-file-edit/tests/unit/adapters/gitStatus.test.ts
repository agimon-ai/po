import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createNodePlatform, NodeExecutionEnv } from '@agimon-ai/po-host-node';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { NodeGitStatusAdapter } from '../../../src/services/gitStatus/sync';

let root: string;
const adapter = new NodeGitStatusAdapter(createNodePlatform().path, new NodeExecutionEnv({ cwd: process.cwd() }));

function git(...args: string[]): void {
  execFileSync('git', args, { cwd: root, stdio: 'ignore' });
}

function place(relative: string, content: string): string {
  const filePath = path.join(root, relative);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
  return filePath;
}

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-git-status-')));
  git('init', '--quiet');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  place('committed.txt', 'one\n');
  place('edited.txt', 'one\n');
  git('add', '.');
  git('-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'first');
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('NodeGitStatusAdapter', () => {
  it('reports only the tracked paths whose content git says has not moved', async () => {
    const committed = path.join(root, 'committed.txt');
    const edited = place('edited.txt', 'one\ntwo\n');
    const untracked = place('temp.log', 'noise\n');

    expect(await adapter.unchanged(root, [committed, edited, untracked])).toEqual(new Set([committed]));
  });

  it('claims nothing about a tree that is not a repository', async () => {
    const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-git-status-none-')));
    try {
      // No repository means no answer, so every candidate stays recordable.
      expect(await adapter.unchanged(outside, [place('committed.txt', 'one\n')])).toEqual(new Set());
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('claims nothing about a path outside the repository or an empty request', async () => {
    expect(await adapter.unchanged(root, [])).toEqual(new Set());
    expect(await adapter.unchanged(root, [path.join(os.tmpdir(), 'elsewhere.txt')])).toEqual(new Set());
  });

  it('lists what git calls dirty under cwd, untracked files included and ignored ones left out', async () => {
    place('.gitignore', 'ignored.log\n');
    const edited = place('edited.txt', 'one\ntwo\n');
    const untracked = place('sub/new.ts', 'fresh\n');
    const nested = place('sub/deeper/also.ts', 'fresh\n');
    place('ignored.log', 'noise\n');

    const gitignore = path.join(root, '.gitignore');
    expect([...((await adapter.dirty(root)) ?? [])].sort()).toEqual([gitignore, edited, nested, untracked].sort());
    // From a subdirectory, only what lies under it, still as absolute paths.
    expect([...((await adapter.dirty(path.join(root, 'sub'))) ?? [])].sort()).toEqual([nested, untracked].sort());
  });

  it('cannot say what is dirty outside a repository', async () => {
    const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-git-status-none-')));
    try {
      expect(await adapter.dirty(outside)).toBeUndefined();
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });
});
