import { describe, expect, it } from 'vitest';

import { GitClient, parseWorktreeList } from '../../src/services/index.js';
import type { CommandOptions, CommandResult, ICommandRunner } from '../../src/types/index.js';

class FixedRunner implements ICommandRunner {
  readonly calls: string[][] = [];
  constructor(private readonly result: CommandResult) {}

  async run(_command: string, args: readonly string[], _options: CommandOptions): Promise<CommandResult> {
    this.calls.push([...args]);
    return this.result;
  }
}

describe('parseWorktreeList', () => {
  it('parses porcelain output including detached worktrees', () => {
    const porcelain = [
      'worktree /repo',
      'HEAD aaa',
      'branch refs/heads/main',
      '',
      'worktree /wt/x y',
      'HEAD bbb',
      'detached',
      '',
    ].join('\n');
    expect(parseWorktreeList(porcelain)).toEqual([
      { path: '/repo', head: 'aaa', branch: 'main' },
      { path: '/wt/x y', head: 'bbb' },
    ]);
  });
});

describe('GitClient', () => {
  it('treats exit 1 from git config as unset and other failures as errors', async () => {
    expect(
      await new GitClient(new FixedRunner({ exitCode: 1, stdout: '', stderr: '' })).getLocalConfig('/r', 'a.b'),
    ).toBeUndefined();
    await expect(
      new GitClient(new FixedRunner({ exitCode: 128, stdout: '', stderr: 'bad' })).getLocalConfig('/r', 'a.b'),
    ).rejects.toMatchObject({
      code: 'COMMAND_FAILED',
      exitCode: 128,
    });
    expect(
      await new GitClient(new FixedRunner({ exitCode: 0, stdout: 'true\n', stderr: '' })).isWorktreeConfigEnabled('/r'),
    ).toBe(true);
  });

  it('reads core.sparseCheckout from every config scope', async () => {
    const sparse = new FixedRunner({ exitCode: 0, stdout: 'true\n', stderr: '' });
    expect(await new GitClient(sparse).isSparseCheckout('/r')).toBe(true);
    expect(sparse.calls).toEqual([['config', '--get', 'core.sparseCheckout']]);
    expect(await new GitClient(new FixedRunner({ exitCode: 1, stdout: '', stderr: '' })).isSparseCheckout('/r')).toBe(
      false,
    );
  });

  it('builds worktree add arguments for new and existing branches', async () => {
    const runner = new FixedRunner({ exitCode: 0, stdout: '', stderr: '' });
    const git = new GitClient(runner);
    await git.worktreeAdd('/r', '/wt', 'feat', 'abc', true);
    await git.worktreeAdd('/r', '/wt', 'feat', 'abc', false);
    await git.worktreeRemove('/r', '/wt', true);
    expect(runner.calls).toEqual([
      ['worktree', 'add', '--no-checkout', '-b', 'feat', '/wt', 'abc'],
      ['worktree', 'add', '--no-checkout', '/wt', 'feat'],
      ['worktree', 'remove', '--force', '/wt'],
    ]);
  });

  it('returns empty lists and no branch for empty output', async () => {
    const git = new GitClient(new FixedRunner({ exitCode: 0, stdout: '', stderr: '' }));
    expect(await git.changedFiles('/r')).toEqual([]);
    expect(await git.listFiles('/r', 'HEAD', '.release')).toEqual([]);
    expect(await git.currentBranch('/r')).toBeUndefined();
  });

  it('surfaces git show failures after cat-file found the path', async () => {
    let call = 0;
    const runner: ICommandRunner = {
      run: async () =>
        call++ === 0 ? { exitCode: 0, stdout: '', stderr: '' } : { exitCode: 128, stdout: '', stderr: 'boom' },
    };
    await expect(new GitClient(runner).showFile('/r', 'HEAD', 'f')).rejects.toMatchObject({ code: 'COMMAND_FAILED' });
  });
});
