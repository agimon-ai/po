import { GIT_COMMAND, GIT_TRUE, SPARSE_CHECKOUT_KEY, WORKTREE_CONFIG_KEY } from '../constants/sparo.js';
import { CommandFailedError } from '../dataTypes/sparoErrors.js';
import type { ICommandRunner, WorktreeEntry } from '../types/index.js';
import { runChecked } from './CommandRunner.js';

const BRANCH_REF_PREFIX = 'refs/heads/';
const CONFIG_KEY_MISSING_EXIT = 1;

/** Thin typed wrapper over the git commands sparo needs. Every call names its cwd explicitly. */
export class GitClient {
  private readonly runner: ICommandRunner;

  constructor(runner: ICommandRunner) {
    this.runner = runner;
  }

  private git(cwd: string, args: readonly string[]): Promise<string> {
    return runChecked(this.runner, GIT_COMMAND, args, { cwd });
  }

  toplevel(cwd: string): Promise<string> {
    return this.git(cwd, ['rev-parse', '--show-toplevel']);
  }

  commonDir(cwd: string): Promise<string> {
    return this.git(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  }

  gitDir(cwd: string): Promise<string> {
    return this.git(cwd, ['rev-parse', '--path-format=absolute', '--git-dir']);
  }

  resolveCommit(cwd: string, ref: string): Promise<string> {
    return this.git(cwd, ['rev-parse', '--verify', `${ref}^{commit}`]);
  }

  /** Reads a key from the shared repository config (`--local`), undefined when unset. */
  getLocalConfig(cwd: string, key: string): Promise<string | undefined> {
    return this.getConfig(cwd, ['--local', '--get', key]);
  }

  async setLocalConfig(cwd: string, key: string, value: string): Promise<void> {
    await this.git(cwd, ['config', '--local', key, value]);
  }

  async isWorktreeConfigEnabled(cwd: string): Promise<boolean> {
    return (await this.getLocalConfig(cwd, WORKTREE_CONFIG_KEY)) === GIT_TRUE;
  }

  /** True when the checkout at cwd uses sparse-checkout, whichever config file (shared or per worktree) sets it. */
  async isSparseCheckout(cwd: string): Promise<boolean> {
    return (await this.getConfig(cwd, ['--get', SPARSE_CHECKOUT_KEY])) === GIT_TRUE;
  }

  private async getConfig(cwd: string, configArgs: readonly string[]): Promise<string | undefined> {
    const args = ['config', ...configArgs];
    const result = await this.runner.run(GIT_COMMAND, args, { cwd });
    if (result.exitCode === CONFIG_KEY_MISSING_EXIT) return undefined;
    if (result.exitCode !== 0)
      throw new CommandFailedError({ command: GIT_COMMAND, args, exitCode: result.exitCode, stderr: result.stderr });
    return result.stdout.trim();
  }

  /** File content at `<ref>:<path>`, undefined when the path does not exist at that ref. */
  async showFile(cwd: string, ref: string, filePath: string): Promise<string | undefined> {
    const spec = `${ref}:${filePath}`;
    const exists = await this.runner.run(GIT_COMMAND, ['cat-file', '-e', spec], { cwd });
    if (exists.exitCode !== 0) return undefined;
    const args = ['show', spec];
    const result = await this.runner.run(GIT_COMMAND, args, { cwd });
    if (result.exitCode !== 0)
      throw new CommandFailedError({ command: GIT_COMMAND, args, exitCode: result.exitCode, stderr: result.stderr });
    return result.stdout;
  }

  async listFiles(cwd: string, ref: string, folder: string): Promise<string[]> {
    const output = await this.git(cwd, ['ls-tree', '-r', '--name-only', ref, '--', folder]);
    return output === '' ? [] : output.split('\n');
  }

  async branchExists(cwd: string, branch: string): Promise<boolean> {
    const result = await this.runner.run(
      GIT_COMMAND,
      ['show-ref', '--verify', '--quiet', `${BRANCH_REF_PREFIX}${branch}`],
      { cwd },
    );
    return result.exitCode === 0;
  }

  async worktreeList(cwd: string): Promise<WorktreeEntry[]> {
    return parseWorktreeList(await this.git(cwd, ['worktree', 'list', '--porcelain']));
  }

  /** Adds a worktree without populating files so sparse rules apply before the first checkout. */
  async worktreeAdd(
    cwd: string,
    worktreePath: string,
    branch: string,
    base: string,
    createBranch: boolean,
  ): Promise<void> {
    const branchArgs = createBranch ? ['-b', branch, worktreePath, base] : [worktreePath, branch];
    await this.git(cwd, ['worktree', 'add', '--no-checkout', ...branchArgs]);
  }

  async worktreeRemove(cwd: string, worktreePath: string, force: boolean): Promise<void> {
    await this.git(cwd, ['worktree', 'remove', ...(force ? ['--force'] : []), worktreePath]);
  }

  async sparseSet(cwd: string, folders: readonly string[]): Promise<void> {
    await this.git(cwd, ['sparse-checkout', 'set', '--cone', '--', ...folders]);
  }

  /** Populates the index and working tree from HEAD, honouring sparse rules. */
  async checkoutHead(cwd: string): Promise<void> {
    await this.git(cwd, ['read-tree', '-mu', 'HEAD']);
  }

  async changedFiles(cwd: string): Promise<string[]> {
    const output = await this.git(cwd, ['status', '--porcelain']);
    return output === '' ? [] : output.split('\n');
  }

  async currentBranch(cwd: string): Promise<string | undefined> {
    const branch = await this.git(cwd, ['branch', '--show-current']);
    return branch === '' ? undefined : branch;
  }
}

export function parseWorktreeList(porcelain: string): WorktreeEntry[] {
  const entries: WorktreeEntry[] = [];
  let current: WorktreeEntry | undefined;
  for (const line of porcelain.split('\n')) {
    const [key, ...rest] = line.split(' ');
    const value = rest.join(' ');
    if (key === 'worktree') {
      current = { path: value };
      entries.push(current);
    } else if (current && key === 'HEAD') {
      current.head = value;
    } else if (current && key === 'branch') {
      current.branch = value.startsWith(BRANCH_REF_PREFIX) ? value.slice(BRANCH_REF_PREFIX.length) : value;
    }
  }
  return entries;
}
