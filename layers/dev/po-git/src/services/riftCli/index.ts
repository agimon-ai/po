import { Cause, Effect } from 'effect';

import { RIFT_INSTALL_COMMAND } from '../../constants/git';
import { PoGitExpectedError } from '../../dataTypes/gitErrors';
import { READ_TIMEOUT_MS, gitCommand } from '../gitCli';
import { runGitProgram, type GitInvocation } from '../gitEffect';
import { classifyGitFailure } from '../gitFailure';
import { createGitFs, requireGitHost, spawnRift, type GitHostCapabilities } from '../gitHostCapabilities';

/** Present at a repository root, it makes worktrees Rift copy-on-write workspaces instead of git worktrees. */
export const RIFT_CONFIG_FILE = '.rift.toml';
/** Rift's identity marker; a root without it was never `rift init`ed. */
const RIFT_MARKER = '.rift';
/** Cloning is instant, but `.rift.toml` hooks such as an install run inside create. */
const CREATE_TIMEOUT_MS = 600_000;
const REMOVE_TIMEOUT_MS = 300_000;

export interface WorktreeRift {
  /** Whether the repository opted into Rift with a `.rift.toml` at its root. */
  enabled(repositoryRoot: string): Promise<boolean>;
  /**
   * Copies the repository to `path`, then leaves the copy on `branch`. Rift copies the
   * working state; the branch switch and clean put it back on the ref, as a git worktree would be.
   */
  create(input: {
    repositoryRoot: string;
    path: string;
    branch: string;
    baseRef: string;
    existing: boolean;
    remote?: string;
  }): Promise<void>;
  /** Moves the workspace to Rift's trash. A path already gone counts as removed. */
  remove(path: string): Promise<void>;
  /** A Rift copy has its own `.git`, so its branch is fetched into the root before a merge. */
  fetchBranch(input: { repositoryRoot: string; path: string; branch: string }): Promise<void>;
}

/**
 * Runs the rift CLI. Stderr is dropped rather than piped: hooks inherit it and may keep it open
 * after rift exits (a `docker compose up -d`), and raw output never reaches a tool result anyway.
 */
function runRift(
  host: Pick<GitHostCapabilities, 'hostRuntime'>,
  env: Readonly<Record<string, string | undefined>>,
  cwd: string,
  args: readonly string[],
  timeout: number,
) {
  return Effect.acquireUseRelease(
    Effect.try({
      try: () => spawnRift(host, args, cwd, env, timeout),
      catch: (cause) => new Cause.UnknownError(cause),
    }),
    (child) =>
      Effect.callback<{ code: number; stdout: string }, (Error & { code?: string }) | PoGitExpectedError>((resume) => {
        const decoder = new TextDecoder('utf-8');
        let stdout = '';
        child.stdout?.on('data', (chunk: Uint8Array) => {
          stdout += decoder.decode(chunk, { stream: true });
        });
        child.once('error', (error: Error & { code?: string }) =>
          resume(
            Effect.fail(
              error.code === 'ENOENT'
                ? new PoGitExpectedError({
                    code: 'rift_missing',
                    detail: `This repository has ${RIFT_CONFIG_FILE}, but the rift CLI is not installed.`,
                    retryable: false,
                    recovery: `Install it with \`${RIFT_INSTALL_COMMAND}\`, run \`rift init\` in the repository root, then try again. An agent asks the person with ask_user_question before installing. Removing ${RIFT_CONFIG_FILE} falls back to git worktrees.`,
                  })
                : error,
            ),
          ),
        );
        child.once('exit', (code) => resume(Effect.succeed({ code: code ?? 1, stdout: stdout + decoder.decode() })));
      }),
    (child) =>
      Effect.callback<void>((resume) => {
        if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) {
          resume(Effect.void);
          return;
        }
        child.once('exit', () => resume(Effect.void));
        child.kill('SIGKILL');
      }),
  );
}

export function createWorktreeRift(
  env: Readonly<Record<string, string | undefined>> = {},
  invocation?: GitInvocation,
  signal?: AbortSignal,
  host?: Pick<GitHostCapabilities, 'fs' | 'path' | 'hostRuntime'>,
): WorktreeRift {
  const capabilities = () => requireGitHost(host as GitHostCapabilities | undefined);
  const exists = (file: string) =>
    createGitFs(capabilities().fs)
      .access(file)
      .then(
        () => true,
        () => false,
      );
  const rift = (cwd: string, args: readonly string[], timeout: number) =>
    runGitProgram(runRift(capabilities(), env, cwd, args, timeout), invocation, signal);
  const remove = async (target: string): Promise<void> => {
    if (!(await exists(target))) return;
    const result = await rift(capabilities().path.dirname(target), ['remove', target], REMOVE_TIMEOUT_MS);
    if (result.code !== 0) {
      throw new PoGitExpectedError({
        code: 'rift_remove_failed',
        detail: `rift remove ${target} failed (exit ${String(result.code)}).`,
        retryable: false,
        recovery: `Run \`rift remove ${target}\` in a terminal to see why, then try again.`,
      });
    }
  };

  return {
    enabled: (repositoryRoot) => exists(capabilities().path.join(repositoryRoot, RIFT_CONFIG_FILE)),

    async create({ repositoryRoot, path: target, branch, baseRef, existing, remote }) {
      const { path, fs: rawFs } = capabilities();
      const fs = createGitFs(rawFs);
      if (!(await exists(path.join(repositoryRoot, RIFT_MARKER)))) {
        // A machine without the CLI was never initialized either; probing first asks for the install, not the init.
        await rift(repositoryRoot, ['--help'], READ_TIMEOUT_MS);
        throw new PoGitExpectedError({
          code: 'invalid_request',
          detail: `This repository has ${RIFT_CONFIG_FILE}, but Rift is not initialized for ${repositoryRoot}.`,
          retryable: false,
          recovery: 'Run `rift init` in the repository root (not inside a git worktree), then try again.',
        });
      }
      // Checked first so a failure below can only ever remove what this call made.
      if (await exists(target)) {
        throw new PoGitExpectedError({
          code: 'worktree_exists',
          detail: `The worktree path ${target} already exists.`,
          retryable: false,
          recovery: 'Pick another branch name, or run `prune({ dryRun: true })` to find the stale checkout.',
        });
      }
      await fs.mkdir(path.dirname(target), { recursive: true });
      // ponytail: always --copy-all so node_modules and build caches clone instantly; add a
      // filtered option if a repository's artifacts turn out to be unsafe to share across branches.
      const created = await rift(
        repositoryRoot,
        ['create', repositoryRoot, '--into', path.dirname(target), '--name', path.basename(target), '--copy-all'],
        CREATE_TIMEOUT_MS,
      );
      if (created.code !== 0) {
        // A failed postcreate hook leaves the workspace registered and on disk.
        const cleanup = await remove(target).then(
          () => 'the partial workspace was removed.',
          () => `cleanup failed. Inspect ${target} before retrying.`,
        );
        throw new PoGitExpectedError({
          code: 'rift_create_failed',
          detail: `rift create failed (exit ${String(created.code)}); ${cleanup}`,
          retryable: false,
          recovery: `Run \`rift create\` in ${repositoryRoot} in a terminal to see the failing hook in ${RIFT_CONFIG_FILE}, fix it, then try again.`,
        });
      }
      const switchArgs = existing
        ? remote === undefined
          ? ['switch', '--discard-changes', branch]
          : ['switch', '--discard-changes', '--track', '-c', branch, `${remote}/${branch}`]
        : ['switch', '--discard-changes', '-c', branch, baseRef];
      // Untracked work in progress is dropped too; ignored files (env, node_modules) stay.
      for (const args of [switchArgs, ['clean', '-fd']]) {
        const result = await runGitProgram(
          gitCommand(target, args, { env, timeout: READ_TIMEOUT_MS, host: capabilities() }),
          invocation,
          signal,
        );
        if (result.code !== 0) {
          const failure = classifyGitFailure(`${String(args[0])} in the rift`, result);
          try {
            await remove(target);
          } catch (cause) {
            // Keep the classified Git error and its recovery advice; don't expose raw cleanup details in the message.
            throw new PoGitExpectedError({
              code: failure.code,
              detail: failure.detail,
              retryable: failure.retryable,
              recovery: `${failure.recovery} Cleanup failed. Inspect ${target} before retrying.`,
              cause,
            });
          }
          throw failure;
        }
      }
    },

    remove,

    async fetchBranch({ repositoryRoot, path: source, branch }) {
      // No `+`: a branch the root moved on its own is refused rather than overwritten.
      const result = await runGitProgram(
        gitCommand(repositoryRoot, ['fetch', source, `refs/heads/${branch}:refs/heads/${branch}`], {
          env,
          timeout: READ_TIMEOUT_MS,
          host: capabilities(),
        }),
        invocation,
        signal,
      );
      if (result.code !== 0) throw classifyGitFailure('fetch from the rift', result);
    },
  };
}
