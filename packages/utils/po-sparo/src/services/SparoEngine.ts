import { Schema } from 'effect';

import {
  CONFIG_BACKUP_FILE_NAME,
  GIT_TRUE,
  PNPM_COMMAND,
  PNPM_INSTALL_ARGS,
  PNPM_LOCKFILE,
  SPARO_DIR_NAME,
  STATE_VERSION,
  WORKTREE_CONFIG_KEY,
} from '../constants/index.js';
import { CommandFailedError, SparoError } from '../dataTypes/sparoErrors.js';
import { ConeFolder } from '../schemas/index.js';
import type { WorktreeStateType } from '../schemas/index.js';
import type { SparsePolicyType } from '../schemas/SparsePolicy.js';
import type { CreateWorktreeInput, DoctorCheck, ICommandRunner, SparoPlan, WorktreeStatus } from '../types/index.js';
import type { Logger } from '../types/logging/index.js';
import type { ScopedFileSystem } from './fileSystem.js';
import { GitClient } from './GitClient.js';
import { LockfilePruner } from './LockfilePruner.js';
import { buildCone, isExcludedFolder, ProfileService } from './ProfileService.js';
import { WorktreeStateStore } from './WorktreeStateStore.js';

const SHARED_CONFIG_FILE = 'config';
const SPARSE_CHECKOUT_KEY = 'core.sparseCheckout';
const CORE_WORKTREE_KEY = 'core.worktree';
const CORE_BARE_KEY = 'core.bare';
const HEAD_REF = 'HEAD';

export interface SparoEngineDeps {
  fs: ScopedFileSystem;
  policy: SparsePolicyType;
  runner: ICommandRunner;
  git: GitClient;
  cleanupGit: GitClient;
  profiles: ProfileService;
  pruner: LockfilePruner;
  state: WorktreeStateStore;
  logger: Logger;
}

interface LoadedWorktree {
  root: string;
  gitDir: string;
  state: WorktreeStateType;
}

/** Sparse Git worktrees: one shared object store, per-worktree cone sparse-checkout, scoped pnpm installs. */
export class SparoEngine {
  constructor(private readonly deps: SparoEngineDeps) {}

  /**
   * One-time repository setup. Sparse rules must stay per-worktree, otherwise `git sparse-checkout set` in a
   * linked worktree would write the shared config and make the main checkout sparse as well.
   */
  async init(repoRoot: string): Promise<{ changed: boolean; backup?: string }> {
    const { git } = this.deps;
    if (await git.isWorktreeConfigEnabled(repoRoot)) return { changed: false };
    const blockers = await this.worktreeConfigBlockers(repoRoot);
    if (blockers.length > 0) throw new SparoError({ code: 'WORKTREE_CONFIG_DISABLED', message: blockers.join('; ') });

    const commonDir = await git.commonDir(repoRoot);
    const backup = await this.deps.fs.join(commonDir, SPARO_DIR_NAME, CONFIG_BACKUP_FILE_NAME);
    await this.deps.fs.createDir(await this.deps.fs.join(commonDir, SPARO_DIR_NAME), true);
    await this.deps.state.withLock(commonDir, async () => {
      if (!(await this.deps.fs.exists(backup))) {
        await this.deps.fs.write(
          backup,
          await this.deps.fs.read(await this.deps.fs.join(commonDir, SHARED_CONFIG_FILE)),
        );
      }
      await git.setLocalConfig(repoRoot, WORKTREE_CONFIG_KEY, GIT_TRUE);
    });
    return { changed: true, backup };
  }

  profiles(repoRoot: string, ref = HEAD_REF): Promise<string[]> {
    return this.deps.profiles.list(repoRoot, ref);
  }

  plan(repoRoot: string, profile: string, ref = HEAD_REF): Promise<SparoPlan> {
    return this.deps.profiles.plan(repoRoot, ref, profile);
  }

  async create(input: CreateWorktreeInput): Promise<WorktreeStatus> {
    const { git, state, logger } = this.deps;
    const repoRoot = await git.toplevel(input.repoRoot);
    const worktreePath = await this.deps.fs.absolute(input.path);
    const createBranch = !(await git.branchExists(repoRoot, input.branch));
    const ref = createBranch ? input.base : input.branch;
    const extras = buildCone(
      (input.extraFolders ?? [])
        .map((folder) => Schema.decodeUnknownSync(ConeFolder)(folder))
        .filter((folder) => !isExcludedFolder(folder, this.deps.policy)),
    );
    const plan = await this.deps.profiles.plan(repoRoot, ref, input.profile, extras);
    if (!plan.full) await this.requireWorktreeConfig(repoRoot);
    const base = await git.resolveCommit(repoRoot, ref);

    await state.withLock(await git.commonDir(repoRoot), async () => {
      const owner = (await git.worktreeList(repoRoot)).find((entry) => entry.branch === input.branch);
      if (owner)
        throw new SparoError({
          code: 'BRANCH_IN_USE',
          message: `Branch ${input.branch} is already checked out at ${owner.path}`,
        });

      await git.worktreeAdd(repoRoot, worktreePath, input.branch, base, createBranch);
      try {
        if (!plan.full) await git.sparseSet(worktreePath, plan.coneFolders);
        await git.checkoutHead(worktreePath);
        await state.write(await git.gitDir(worktreePath), {
          version: STATE_VERSION,
          profile: plan.profile,
          full: plan.full,
          coneFolders: plan.coneFolders,
          extraFolders: plan.full ? [] : extras,
          base,
          createdAt: new Date().toISOString(),
        });
      } catch (error) {
        logger.warn(`Removing half-created worktree ${worktreePath}`);
        await this.deps.cleanupGit.worktreeRemove(repoRoot, worktreePath, true);
        throw error;
      }
    });

    if (input.install) await this.install(worktreePath);
    return this.status(worktreePath);
  }

  /**
   * Installs with a lockfile pruned to the cone, then restores the committed lockfile so the checkout stays clean.
   * Dependency changes still have to be resolved in a full checkout.
   */
  async install(worktreePath: string): Promise<void> {
    const { root, state } = await this.load(worktreePath);
    if (state.full) {
      await this.runPnpm(root);
      return;
    }

    const lockfilePath = await this.deps.fs.join(root, PNPM_LOCKFILE);
    const original = await this.deps.fs.read(lockfilePath);
    const { lockfile, stats } = this.deps.pruner.prune(this.deps.pruner.parse(original), state.coneFolders);
    this.deps.logger.debug?.(
      `lockfile importers ${stats.importers}, packages ${stats.packages}, snapshots ${stats.snapshots}`,
    );
    for (const link of stats.outOfConeLinks) this.deps.logger.warn(`out-of-cone workspace link ${link}`);

    try {
      await this.deps.fs.write(lockfilePath, this.deps.pruner.stringify(lockfile));
      await this.runPnpm(root);
    } finally {
      await this.deps.fs.write(lockfilePath, original, true);
    }
  }

  async status(worktreePath: string): Promise<WorktreeStatus> {
    const { root, state } = await this.load(worktreePath);
    return {
      path: root,
      branch: await this.deps.git.currentBranch(root),
      profile: state.profile,
      full: state.full,
      coneFolders: state.coneFolders,
      changedFiles: (await this.deps.git.changedFiles(root)).length,
    };
  }

  /** Every sparo-managed worktree of the repository. */
  async list(repoRoot: string): Promise<WorktreeStatus[]> {
    const statuses: WorktreeStatus[] = [];
    for (const entry of await this.deps.git.worktreeList(repoRoot)) {
      const gitDir = await this.deps.git.gitDir(entry.path).catch(() => undefined);
      if (gitDir && (await this.deps.state.read(gitDir))) statuses.push(await this.status(entry.path));
    }
    return statuses;
  }

  /** Adds folders to the cone and remembers them so `reapply` keeps them. */
  async expand(worktreePath: string, folders: readonly string[]): Promise<WorktreeStatus> {
    const loaded = await this.load(worktreePath);
    if (loaded.state.full)
      throw new SparoError({ code: 'INVALID_PROFILE', message: 'The full profile has no cone to expand' });
    const added = folders.map((folder) => Schema.decodeUnknownSync(ConeFolder)(folder));
    const excluded = added.filter((folder) => isExcludedFolder(folder, this.deps.policy));
    if (excluded.length > 0)
      throw new SparoError({
        code: 'EXCLUDED_FOLDER',
        message: `${excluded.join(', ')}: folders excluded by sparse policy. Use the full profile to edit them.`,
      });
    return this.applyCone(
      loaded,
      buildCone([...loaded.state.coneFolders, ...added]),
      buildCone([...loaded.state.extraFolders, ...added]),
    );
  }

  /** Re-reads the profile from the worktree HEAD, for example after a rebase changed the profile. */
  async reapply(worktreePath: string): Promise<WorktreeStatus> {
    const loaded = await this.load(worktreePath);
    if (loaded.state.full) return this.status(loaded.root);
    const plan = await this.deps.profiles.plan(loaded.root, HEAD_REF, loaded.state.profile, loaded.state.extraFolders);
    return this.applyCone(loaded, plan.coneFolders, loaded.state.extraFolders);
  }

  async remove(worktreePath: string, force: boolean): Promise<void> {
    const { git, state } = this.deps;
    const { root } = await this.load(worktreePath);
    const changed = await git.changedFiles(root);
    if (changed.length > 0 && !force) {
      throw new SparoError({
        code: 'DIRTY_WORKTREE',
        message: `${root} has ${changed.length} changed files. Commit them or pass --force.`,
      });
    }
    const [main] = await git.worktreeList(root);
    if (!main || main.path === root)
      throw new SparoError({ code: 'NOT_A_SPARO_WORKTREE', message: `${root} is the main checkout` });
    await state.withLock(await git.commonDir(main.path), () => git.worktreeRemove(main.path, root, force));
  }

  async doctor(repoRoot: string): Promise<DoctorCheck[]> {
    const { git } = this.deps;
    const enabled = await git.isWorktreeConfigEnabled(repoRoot);
    const sharedSparse = await git.getLocalConfig(repoRoot, SPARSE_CHECKOUT_KEY);
    const blockers = await this.worktreeConfigBlockers(repoRoot);
    const checks: DoctorCheck[] = [
      {
        name: WORKTREE_CONFIG_KEY,
        ok: enabled,
        detail: enabled ? 'enabled' : 'disabled: run sparo init before creating sparse worktrees',
      },
      {
        name: 'shared sparse config',
        ok: sharedSparse !== GIT_TRUE,
        detail:
          sharedSparse === GIT_TRUE
            ? `${SPARSE_CHECKOUT_KEY}=true in the shared config makes every checkout sparse`
            : 'not set',
      },
      {
        name: 'worktree config blockers',
        ok: blockers.length === 0,
        detail: blockers.length === 0 ? 'none' : blockers.join('; '),
      },
    ];
    for (const entry of await git.worktreeList(repoRoot)) {
      // Stale entries without a directory are `git worktree prune` work, not sparo state.
      if (!(await this.deps.fs.exists(entry.path))) continue;
      try {
        const gitDir = await git.gitDir(entry.path);
        const stored = await this.deps.state.read(gitDir);
        if (stored) checks.push({ name: entry.path, ok: true, detail: `profile ${stored.profile}` });
      } catch (error) {
        checks.push({ name: entry.path, ok: false, detail: error instanceof Error ? error.message : String(error) });
      }
    }
    return checks;
  }

  private async applyCone(
    loaded: LoadedWorktree,
    coneFolders: string[],
    extraFolders: string[],
  ): Promise<WorktreeStatus> {
    await this.deps.git.sparseSet(loaded.root, coneFolders);
    await this.deps.state.write(loaded.gitDir, { ...loaded.state, coneFolders, extraFolders });
    return this.status(loaded.root);
  }

  private async load(worktreePath: string): Promise<LoadedWorktree> {
    const root = await this.deps.git.toplevel(await this.deps.fs.absolute(worktreePath));
    const gitDir = await this.deps.git.gitDir(root);
    const state = await this.deps.state.read(gitDir);
    if (!state) throw new SparoError({ code: 'NOT_A_SPARO_WORKTREE', message: `${root} was not created by sparo` });
    return { root, gitDir, state };
  }

  private async requireWorktreeConfig(repoRoot: string): Promise<void> {
    if (!(await this.deps.git.isWorktreeConfigEnabled(repoRoot))) {
      throw new SparoError({
        code: 'WORKTREE_CONFIG_DISABLED',
        message: `${WORKTREE_CONFIG_KEY} is not enabled. Run sparo init first.`,
      });
    }
  }

  /** Settings git requires to move into config.worktree before extensions.worktreeConfig is enabled. */
  private async worktreeConfigBlockers(repoRoot: string): Promise<string[]> {
    const blockers: string[] = [];
    if (await this.deps.git.getLocalConfig(repoRoot, CORE_WORKTREE_KEY))
      blockers.push(`${CORE_WORKTREE_KEY} is set in the shared config`);
    if ((await this.deps.git.getLocalConfig(repoRoot, CORE_BARE_KEY)) === GIT_TRUE)
      blockers.push(`${CORE_BARE_KEY}=true in the shared config`);
    return blockers;
  }

  private async runPnpm(cwd: string): Promise<void> {
    const result = await this.deps.runner.run(PNPM_COMMAND, PNPM_INSTALL_ARGS, { cwd, inherit: true });
    if (result.exitCode !== 0)
      throw new CommandFailedError({
        command: PNPM_COMMAND,
        args: PNPM_INSTALL_ARGS,
        exitCode: result.exitCode,
        stderr: result.stderr,
      });
  }
}
