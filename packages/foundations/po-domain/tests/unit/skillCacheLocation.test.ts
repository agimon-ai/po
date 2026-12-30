import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';

import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { resolveSkillCacheDirectory, sanitizeSyncLabel } from '../../src/services/skillCacheLocation';

const platform = createNodePlatform();
const path = platform.path;

describe('resolveSkillCacheDirectory', () => {
  let workspace: string;
  let home: string;
  let fileSystem: ReturnType<typeof platform.env>;
  beforeEach(() => {
    workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'domain-cache-')));
    home = path.join(workspace, 'home');
    fileSystem = platform.env(workspace);
  });

  afterEach(() => {
    fs.rmSync(workspace, { recursive: true, force: true });
  });

  it('lands under the home-scoped sync namespace, keyed by repository and worktree', async () => {
    const root = path.join(workspace, 'my repo');
    fs.mkdirSync(root, { recursive: true });

    const directory = await resolveSkillCacheDirectory(root, home, undefined, path, fileSystem);

    expect(directory.startsWith(path.join(home, '.po', 'sync'))).toBe(true);
    expect(directory.endsWith(path.join('cache', 'skills'))).toBe(true);
    const canonical = fs.realpathSync.native(root);
    const token = `root:${canonical}`;
    const repository = createHash('sha256').update(token).digest('hex').slice(0, 32);
    const worktree = createHash('sha256').update(`${token}\0worktree:${canonical}`).digest('hex').slice(0, 32);
    expect(repositoryAndWorktree(directory)).toEqual([`my-repo--${repository}`, `my-repo--${worktree}`]);
    expect(directory.split(path.sep)).toContain('worktrees');
  });

  it('gives two worktrees of one repository the same repository segment and different worktrees', async () => {
    const main = path.join(workspace, 'main');
    const linked = path.join(workspace, 'linked');
    const gitDirectory = path.join(main, '.git');
    const worktreeGit = path.join(gitDirectory, 'worktrees', 'linked');
    fs.mkdirSync(worktreeGit, { recursive: true });
    fs.mkdirSync(linked, { recursive: true });
    fs.writeFileSync(path.join(worktreeGit, 'commondir'), '../..\n');
    fs.writeFileSync(path.join(linked, '.git'), `gitdir: ${worktreeGit}\n`);

    const [mainRepo, mainWorktree] = repositoryAndWorktree(
      await resolveSkillCacheDirectory(main, home, undefined, path, fileSystem),
    );
    const [linkedRepo, linkedWorktree] = repositoryAndWorktree(
      await resolveSkillCacheDirectory(linked, home, undefined, path, fileSystem),
    );

    expect(linkedRepo).toBe(mainRepo);
    expect(linkedWorktree).not.toBe(mainWorktree);
  });

  it('resolves a checkout reached through a symlink to the same identity', async () => {
    const root = path.join(workspace, 'repo');
    const alias = path.join(workspace, 'alias');
    fs.mkdirSync(root, { recursive: true });
    fs.symlinkSync(root, alias);

    expect(await resolveSkillCacheDirectory(alias, home, undefined, path, fileSystem)).toBe(
      await resolveSkillCacheDirectory(root, home, undefined, path, fileSystem),
    );
  });

  it('falls back to the path identity when .git is neither a directory nor a gitdir file', async () => {
    const root = path.join(workspace, 'no-git');
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, '.git'), 'not a gitdir pointer\n');

    expect(await resolveSkillCacheDirectory(root, home, undefined, path, fileSystem)).toContain('no-git--');
  });

  it('treats a git directory with no commondir as its own common directory', async () => {
    const root = path.join(workspace, 'plain');
    fs.mkdirSync(path.join(root, '.git'), { recursive: true });

    expect(await resolveSkillCacheDirectory(root, home, undefined, path, fileSystem)).toContain('plain--');
  });
});

function repositoryAndWorktree(directory: string): [string, string] {
  const segments = directory.split(path.sep);
  const worktreesIndex = segments.indexOf('worktrees');
  return [segments[worktreesIndex - 1]!, segments[worktreesIndex + 1]!];
}

describe('sanitizeSyncLabel', () => {
  it('keeps a name usable as exactly one path segment', () => {
    expect(sanitizeSyncLabel('My Repo/v2', 'repo')).toBe('My-Repo-v2');
    expect(sanitizeSyncLabel('café', 'repo')).toBe('cafe');
  });

  it('falls back rather than emitting an empty or traversal segment', () => {
    expect(sanitizeSyncLabel('///', 'repo')).toBe('repo');
    expect(sanitizeSyncLabel('..', 'repo')).toBe('repo');
    expect(sanitizeSyncLabel('.', 'repo')).toBe('repo');
  });

  it('bounds the segment length', () => {
    expect(sanitizeSyncLabel('a'.repeat(200), 'repo')).toHaveLength(48);
  });
});
