import { Cause, Effect } from 'effect';

import { PoGitExpectedError, type PoGitErrorCode } from '../../dataTypes/gitErrors';
import { resolveBaseRef } from '../branchDiff';
import { remoteEnv } from '../gitAuth';
import { NETWORK_TIMEOUT_MS, READ_TIMEOUT_MS, REBASE_TIMEOUT_MS, gitCommand } from '../gitCli';
import { runGitProgram } from '../gitEffect';
import { classifyGitFailure } from '../gitFailure';
import { createGitFs, requireGitHost, type GitHostCapabilities } from '../gitHostCapabilities';
import type { GitSync, GitSyncContext, GitSyncOptions, GitSyncOutcome } from './type';

/**
 * Manual pull, push and rebase for a session's checkout.
 *
 * DESIGN PATTERNS:
 * - The workspace's auth goes into the environment of the one fetch or push
 *   that needs it, built fresh per call. Rebase itself runs locally and never
 *   sees a credential.
 * - Fetch and rebase are separate commands, so a hung network can never leave a
 *   rebase half applied.
 * - A conflicted rebase is not an error. It is left paused for the reader to
 *   hand to the agent or abort, and git's own state reports it from then on.
 * - Pull and rebase refuse uncommitted tracked changes rather than stash them.
 *   Untracked files only block when git says they would be overwritten.
 * - Push never forces on its own. A rejection comes back as `push_needs_force`,
 *   and only a confirmed retry sends `--force-with-lease --force-if-includes`,
 *   which git refuses if the remote holds commits this branch never integrated.
 */

const DONE: GitSyncOutcome = { outcome: 'done' };

function expected(code: PoGitErrorCode, message: string, recovery: string): PoGitExpectedError {
  return new PoGitExpectedError({ code: code, detail: message, retryable: false, recovery: recovery });
}

export function createGitSync(options: GitSyncOptions): GitSync {
  const baseEnv = options.baseEnv ?? {};
  const capabilities = () => requireGitHost(options.host as GitHostCapabilities | undefined);
  const readLine = Effect.fnUntraced(function* (cwd: string, args: readonly string[]) {
    const result = yield* gitCommand(cwd, args, { timeout: READ_TIMEOUT_MS, env: baseEnv, host: capabilities() });
    const out = result.stdout.trim();
    return result.code === 0 && out !== '' ? out : undefined;
  });

  const toplevel = Effect.fnUntraced(function* (cwd: string) {
    const root = yield* readLine(cwd, ['rev-parse', '--show-toplevel']);
    if (root === undefined)
      return yield* Effect.fail(
        expected('not_a_repository', 'This session is not in a git checkout.', 'Open the session in a git repository.'),
      );
    return root;
  });

  const rebasing = Effect.fnUntraced(function* (root: string) {
    const host = capabilities();
    const fs = createGitFs(host.fs);
    for (const name of ['rebase-merge', 'rebase-apply']) {
      const gitPath = yield* readLine(root, ['rev-parse', '--git-path', name]);
      if (
        gitPath !== undefined &&
        (yield* Effect.isSuccess(
          Effect.tryPromise({
            try: () => fs.access(host.path.resolve(root, gitPath)),
            catch: (cause) => new Cause.UnknownError(cause),
          }),
        ))
      )
        return true;
    }
    return false;
  });

  const conflicts = Effect.fnUntraced(function* (root: string) {
    const result = yield* gitCommand(root, ['diff', '--name-only', '--diff-filter=U', '-z'], {
      timeout: READ_TIMEOUT_MS,
      env: baseEnv,
      host: capabilities(),
    });
    return result.stdout.split('\0').filter((file) => file !== '');
  });

  const currentBranch = Effect.fnUntraced(function* (root: string) {
    const branch = yield* readLine(root, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
    if (branch === undefined) {
      return yield* Effect.fail(
        expected('detached_head', 'HEAD is detached, so there is no branch to sync.', 'Check out a branch first.'),
      );
    }
    return branch;
  });

  const guard = Effect.fnUntraced(function* (root: string, needsCleanTree: boolean) {
    if (yield* rebasing(root)) {
      return yield* Effect.fail(
        expected(
          'rebase_in_progress',
          'A rebase is paused in this checkout.',
          'Ask the agent to resolve it, or abort the rebase.',
        ),
      );
    }
    const branch = yield* currentBranch(root);
    if (needsCleanTree) {
      const dirty = yield* readLine(root, ['status', '--porcelain', '--untracked-files=no']);
      if (dirty !== undefined)
        return yield* Effect.fail(
          expected('worktree_dirty', 'There are uncommitted changes.', 'Commit or stash your changes first.'),
        );
    }
    return branch;
  });

  const head = Effect.fnUntraced(function* (root: string) {
    const commit = yield* readLine(root, ['rev-parse', '--verify', 'HEAD']);
    if (!commit) return yield* Effect.fail(expected('git_failed', 'Cannot resolve HEAD.', 'Inspect the checkout.'));
    return commit;
  });
  const baselines = new Map<string, string>();

  /** One credentialed network command against `remote`, classified on failure. */
  const network = Effect.fnUntraced(function* (
    root: string,
    context: GitSyncContext,
    remote: string,
    operation: string,
    args: readonly string[],
    urlArgs: readonly string[] = [],
  ) {
    const url = yield* readLine(root, ['remote', 'get-url', ...urlArgs, remote]);
    if (url === undefined)
      return yield* Effect.fail(
        expected('no_remote', `There is no remote named ${remote}.`, 'Add the remote in a terminal first.'),
      );
    const host = capabilities();
    const prepared = remoteEnv(context.auth, url, baseEnv, options.homeDir, host.path);
    const result = yield* gitCommand(root, args, {
      timeout: NETWORK_TIMEOUT_MS,
      env: prepared.env,
      host,
    });
    if (result.code !== 0)
      return yield* Effect.fail(classifyGitFailure(operation, result, prepared.mismatch, context.t));
  });

  /** Rebases onto `onto`; a stop on conflicts leaves the rebase paused and says so. */
  const rebaseOnto = Effect.fnUntraced(function* (root: string, onto: string, context: GitSyncContext) {
    const before = baselines.get(root) ?? (yield* head(root));
    baselines.set(root, before);
    const result = yield* gitCommand(root, ['rebase', onto], {
      timeout: REBASE_TIMEOUT_MS,
      env: { ...baseEnv, GIT_EDITOR: 'true', GIT_TERMINAL_PROMPT: '0' },
      host: capabilities(),
    });
    if (result.code === 0) {
      const after = yield* head(root);
      if (before !== after && options.reapplySparse)
        yield* Effect.tryPromise({
          try: (signal) => options.reapplySparse!(root, signal),
          catch: (cause) => new Cause.UnknownError(cause),
        });
      baselines.delete(root);
      return DONE;
    }
    if (yield* rebasing(root)) return { outcome: 'paused' as const, conflicts: yield* conflicts(root) };
    baselines.delete(root);
    return yield* Effect.fail(classifyGitFailure('rebase', result, undefined, context.t));
  });

  /** The remote a ref like `origin/main` or `refs/remotes/origin/main` belongs to. */
  const remoteOfRef = Effect.fnUntraced(function* (root: string, ref: string) {
    const full = yield* readLine(root, ['rev-parse', '--symbolic-full-name', ref]);
    if (full === undefined || !full.startsWith('refs/remotes/')) return undefined;
    const rest = full.slice('refs/remotes/'.length);
    const cut = rest.indexOf('/');
    return cut > 0 ? rest.slice(0, cut) : undefined;
  });

  const pull = Effect.fn('git.pull')(function* (context: GitSyncContext) {
    const root = yield* toplevel(context.cwd);
    const branch = yield* guard(root, true);
    const [remote, upstream] = yield* Effect.all(
      [
        readLine(root, ['config', `branch.${branch}.remote`]),
        readLine(root, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', `${branch}@{upstream}`]),
      ],
      { concurrency: 2 },
    );
    if (remote === undefined || upstream === undefined) {
      return yield* Effect.fail(
        expected('no_upstream', `${branch} has no upstream to pull from.`, 'Push once to set an upstream.'),
      );
    }
    // A branch tracking another local branch has nothing to fetch.
    if (remote !== '.') yield* network(root, context, remote, 'fetch', ['fetch', '--prune', remote]);
    return yield* rebaseOnto(root, upstream, context);
  });
  const push = Effect.fn('git.push')(function* (context: GitSyncContext, force: boolean) {
    const root = yield* toplevel(context.cwd);
    const branch = yield* guard(root, false);
    const [configuredRemote, merge] = yield* Effect.all(
      [readLine(root, ['config', `branch.${branch}.remote`]), readLine(root, ['config', `branch.${branch}.merge`])],
      { concurrency: 2 },
    );
    let remote = configuredRemote;
    let target = merge;
    const args = ['push', '--porcelain'];
    if (remote === undefined || target === undefined || remote === '.') {
      const remotes = ((yield* readLine(root, ['remote'])) ?? '').split('\n').filter((name) => name !== '');
      remote = remotes.includes('origin') ? 'origin' : remotes.length === 1 ? remotes[0] : undefined;
      if (remote === undefined) {
        return yield* Effect.fail(
          expected(
            'no_remote',
            'There is no remote to push to.',
            remotes.length === 0
              ? 'Add a remote in a terminal first.'
              : 'Push once from a terminal to choose the remote.',
          ),
        );
      }
      target = `refs/heads/${branch}`;
      args.push('--set-upstream');
    }
    if (force) args.push(`--force-with-lease=${target}`, '--force-if-includes');
    args.push(remote, `HEAD:${target}`);
    yield* network(root, context, remote, 'push', args, ['--push']);
    return DONE;
  });
  const rebase = Effect.fn('git.rebase')(function* (context: GitSyncContext) {
    const root = yield* toplevel(context.cwd);
    const branch = yield* guard(root, true);
    const base = yield* resolveBaseRef(baseEnv, root, branch, context.recordedBaseRef, undefined, capabilities());
    if (base === undefined)
      return yield* Effect.fail(
        expected('no_base', 'No base branch to rebase onto.', 'Fetch the remote, or create the worktree from a base.'),
      );
    const remote = yield* remoteOfRef(root, base);
    if (remote !== undefined) yield* network(root, context, remote, 'fetch', ['fetch', '--prune', remote]);
    return yield* rebaseOnto(root, base, context);
  });
  const abortRebase = Effect.fn('git.abortRebase')(function* (context: GitSyncContext) {
    const root = yield* toplevel(context.cwd);
    if (!(yield* rebasing(root))) {
      baselines.delete(root);
      return DONE;
    }
    const result = yield* gitCommand(root, ['rebase', '--abort'], {
      timeout: REBASE_TIMEOUT_MS,
      env: baseEnv,
      host: capabilities(),
    });
    if (result.code !== 0)
      return yield* Effect.fail(classifyGitFailure('rebase --abort', result, undefined, context.t));
    baselines.delete(root);
    return DONE;
  });
  return {
    pull: (context) => runGitProgram(pull(context), options.invocation, context.signal),
    push: (context, force) => runGitProgram(push(context, force), options.invocation, context.signal),
    rebase: (context) => runGitProgram(rebase(context), options.invocation, context.signal),
    abortRebase: (context) => runGitProgram(abortRebase(context), options.invocation, context.signal),
  };
}
