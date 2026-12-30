import { Cause, Effect } from 'effect';

import { ReviewFileError } from '../../dataTypes/branchDiffErrors';
import type { GitChangesView, GitReviewFileDiff, GitReviewFileEntry, GitReviewFileStatus } from '../../types/gitReview';
import { READ_TIMEOUT_MS, gitCommand } from '../gitCli';
import { runGitProgram, type GitInvocation } from '../gitEffect';
import type { GitHost } from '../gitHost';
import { createGitFs, requireGitHost, type GitHostCapabilities } from '../gitHostCapabilities';
import { parseUnifiedDiff } from './parse';
import type { BranchDiff, BranchDiffOptions, BranchReview } from './type';

export { parseUnifiedDiff } from './parse';

/**
 * What a session's checkout changed against its base, the way a pull request
 * shows it: every commit since the branch left its base, plus staged, unstaged
 * and untracked work.
 *
 * DESIGN PATTERNS:
 * - git computes every diff. The counts come from `--numstat` and the hunks
 *   from the same unified diff, so the two always agree.
 * - The base is the worktree's own recorded base when there is one, then the
 *   remote's default branch, then the branch's upstream, and with none of those
 *   only uncommitted work counts. It is always named in the UI.
 * - Untracked files are read only when they are small regular files; a symlink
 *   shows its link text and is never followed.
 *
 * AVOID:
 * - Passing a browser path to git without checking it against the change set.
 */

/** git's well-known empty tree, the base of a repository with no commits. */
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const MAX_LISTED_FILES = 500;
const MAX_UNTRACKED_COUNTED = 200;
const MAX_FILE_BYTES = 1_048_576;
const MAX_ROWS = 5_000;
const BINARY_PROBE_BYTES = 8_192;
const SHORT_SHA = 7;
const DEFAULT_BRANCHES = ['main', 'master'];

type GitEnvironment = Readonly<Record<string, string | undefined>>;
const UTF8_DECODER = new TextDecoder('utf-8');

const read = Effect.fnUntraced(function* (
  env: GitEnvironment,
  cwd: string,
  args: readonly string[],
  host?: Pick<GitHostCapabilities, 'hostRuntime'>,
) {
  const result = yield* gitCommand(cwd, args, { env, timeout: READ_TIMEOUT_MS, host });
  return result.code === 0 ? result.stdout : undefined;
});

const readLine = Effect.fnUntraced(function* (
  env: GitEnvironment,
  cwd: string,
  args: readonly string[],
  host?: Pick<GitHostCapabilities, 'hostRuntime'>,
) {
  const out = (yield* read(env, cwd, args, host))?.trim();
  return out === undefined || out === '' ? undefined : out;
});

const commitExists = Effect.fnUntraced(function* (
  env: GitEnvironment,
  cwd: string,
  ref: string,
  host?: Pick<GitHostCapabilities, 'hostRuntime'>,
) {
  return (yield* readLine(env, cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], host)) !== undefined;
});

/** A local branch's upstream, so the review measures against what fetch keeps current. */
const upstreamOf = Effect.fnUntraced(function* (
  env: GitEnvironment,
  cwd: string,
  ref: string,
  host?: Pick<GitHostCapabilities, 'hostRuntime'>,
) {
  return yield* readLine(env, cwd, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', `${ref}@{upstream}`], host);
});

/** The ref the review is measured against. Exported for sync, whose rebase uses the same base. */
export const resolveBaseRef = Effect.fnUntraced(function* (
  env: GitEnvironment,
  cwd: string,
  branch: string | undefined,
  recordedBaseRef?: string,
  fallback?: ReturnType<typeof upstreamOf>,
  host?: Pick<GitHostCapabilities, 'hostRuntime'>,
) {
  // An existing-branch worktree records the branch itself as its base, which
  // would make every review empty.
  const recordedIsSelf =
    recordedBaseRef === undefined ||
    (branch !== undefined && (recordedBaseRef === branch || recordedBaseRef.endsWith(`/${branch}`)));
  if (!recordedIsSelf && recordedBaseRef !== undefined && (yield* commitExists(env, cwd, recordedBaseRef, host))) {
    const isLocal =
      (yield* readLine(env, cwd, ['rev-parse', '--verify', '--quiet', `refs/heads/${recordedBaseRef}`], host)) !==
      undefined;
    return (isLocal ? yield* upstreamOf(env, cwd, recordedBaseRef, host) : undefined) ?? recordedBaseRef;
  }
  const originHead = yield* readLine(
    env,
    cwd,
    ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'],
    host,
  );
  if (originHead !== undefined) return originHead;
  for (const name of DEFAULT_BRANCHES) {
    if (yield* commitExists(env, cwd, `origin/${name}`, host)) return `origin/${name}`;
  }
  return branch === undefined ? undefined : yield* fallback ?? upstreamOf(env, cwd, branch, host);
});

const resolveBase = Effect.fnUntraced(function* (
  env: GitEnvironment,
  cwd: string,
  branch: string | undefined,
  recordedBaseRef?: string,
  host?: Pick<GitHostCapabilities, 'hostRuntime'>,
) {
  // The same upstream can supply both the fallback base and the ahead/behind badge.
  const upstream = yield* Effect.cached(branch === undefined ? Effect.undefined : upstreamOf(env, cwd, branch, host));
  const [ref, head, upstreamRef] = yield* Effect.all(
    [resolveBaseRef(env, cwd, branch, recordedBaseRef, upstream, host), commitExists(env, cwd, 'HEAD', host), upstream],
    { concurrency: 3 },
  );
  if (ref !== undefined && head) {
    const mergeBase = yield* readLine(env, cwd, ['merge-base', ref, 'HEAD'], host);
    if (mergeBase !== undefined)
      return { upstreamRef, base: { ref, from: mergeBase, mergeBase: mergeBase.slice(0, SHORT_SHA) } };
  }
  return { upstreamRef, base: { from: head ? 'HEAD' : EMPTY_TREE } };
});

/** NUL-separated fields from a `-z` listing, without the trailing empty one. */
function zFields(out: string | undefined): string[] {
  if (out === undefined || out === '') return [];
  const fields = out.split('\0');
  if (fields.at(-1) === '') fields.pop();
  return fields;
}

const NAME_STATUS: Readonly<Record<string, GitReviewFileStatus>> = {
  A: 'added',
  D: 'deleted',
  M: 'modified',
  T: 'modified',
};

/** Line count of a small regular file, or undefined when it is binary, large, or not a regular file. */
const untrackedLines = Effect.fnUntraced(function* (
  root: string,
  relPath: string,
  host: Pick<GitHostCapabilities, 'fs' | 'path'>,
) {
  const fs = createGitFs(host.fs);
  const absolute = host.path.join(root, relPath);
  const stat = yield* Effect.tryPromise({
    try: () => fs.lstat(absolute),
    catch: (cause) => new Cause.UnknownError(cause),
  }).pipe(Effect.orElseSucceed(() => undefined));
  if (!stat) return undefined;
  if (stat.isSymbolicLink()) return { lines: 1, binary: false };
  if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return undefined;
  const content = yield* Effect.tryPromise({
    try: (signal) => fs.readBinaryFile(absolute, signal),
    catch: (cause) => new Cause.UnknownError(cause),
  });
  if (content.subarray(0, BINARY_PROBE_BYTES).includes(0)) return { lines: 0, binary: true };
  if (content.length === 0) return { lines: 0, binary: false };
  const text = UTF8_DECODER.decode(content);
  const newlines = text.split('\n').length - 1;
  return { lines: text.endsWith('\n') ? newlines : newlines + 1, binary: false };
});

export function createBranchDiff(
  env: GitEnvironment = {},
  invocation?: GitInvocation,
  _gitHost?: GitHost,
  host?: Pick<GitHostCapabilities, 'fs' | 'path' | 'hostRuntime'>,
): BranchDiff {
  const capabilities = () => requireGitHost(host as GitHostCapabilities | undefined);
  const review = Effect.fn('git.review')(function* (cwd: string, options: BranchDiffOptions = {}) {
    const resolvedHost = capabilities();
    const { path } = resolvedHost;
    const fs = createGitFs(resolvedHost.fs);
    const root = yield* readLine(env, cwd, ['rev-parse', '--show-toplevel'], resolvedHost);
    if (root === undefined) return undefined;
    const branch = yield* readLine(env, root, ['symbolic-ref', '--quiet', '--short', 'HEAD'], resolvedHost);
    const { base, upstreamRef } = yield* resolveBase(env, root, branch, options.recordedBaseRef, resolvedHost);

    const [numstat, nameStatus, conflictsList, others, rebasePaths] = yield* Effect.forEach(
      [
        ['diff', '--numstat', '-z', '--no-renames', base.from],
        ['diff', '--name-status', '-z', '--no-renames', base.from],
        ['diff', '--name-only', '--diff-filter=U', '-z'],
        ['ls-files', '--others', '--exclude-standard', '-z'],
        ['rev-parse', '--git-path', 'rebase-merge', '--git-path', 'rebase-apply'],
      ] as const,
      (args) => read(env, root, args, resolvedHost),
      { concurrency: 4 },
    );
    const names = zFields(nameStatus);
    const unmerged = new Set(zFields(conflictsList));
    const statusOf = new Map<string, GitReviewFileStatus>();
    for (let index = 0; index + 1 < names.length; index += 2) {
      statusOf.set(names[index + 1] ?? '', NAME_STATUS[(names[index] ?? '').charAt(0)] ?? 'modified');
    }

    const entries: GitReviewFileEntry[] = [];
    for (const field of zFields(numstat)) {
      const [added = '', removed = '', ...rest] = field.split('\t');
      const filePath = rest.join('\t');
      if (filePath === '') continue;
      const binary = added === '-' && removed === '-';
      entries.push({
        path: filePath,
        status: unmerged.has(filePath) ? 'conflicted' : (statusOf.get(filePath) ?? 'modified'),
        added: binary ? 0 : Number(added),
        removed: binary ? 0 : Number(removed),
        ...(binary ? { binary: true } : {}),
      });
    }

    const untracked = zFields(others);
    const counts = yield* Effect.forEach(
      untracked.slice(0, MAX_UNTRACKED_COUNTED),
      (relPath) => untrackedLines(root, relPath, resolvedHost),
      { concurrency: 8 },
    );
    for (const [index, relPath] of untracked.entries()) {
      const counted = counts[index];
      entries.push({
        path: relPath,
        status: 'untracked',
        added: counted?.lines ?? 0,
        removed: 0,
        ...(counted?.binary ? { binary: true } : {}),
      });
    }
    entries.sort((left, right) => left.path.localeCompare(right.path));

    const conflicts = [...unmerged];
    let rebase: GitChangesView['rebase'];
    for (const gitPath of rebasePaths?.trim().split('\n') ?? []) {
      if (!gitPath || rebase) continue;
      const directory = path.resolve(root, gitPath);
      if (
        !(yield* Effect.isSuccess(
          Effect.tryPromise({ try: () => fs.access(directory), catch: (cause) => new Cause.UnknownError(cause) }),
        ))
      )
        continue;
      const headName = (yield* Effect.tryPromise({
        try: () => fs.readTextFile(path.join(directory, 'head-name')),
        catch: (cause) => new Cause.UnknownError(cause),
      }).pipe(Effect.orElseSucceed(() => '')))
        .trim()
        .replace(/^refs\/heads\//u, '');
      rebase = { conflicts, ...(headName === '' || headName === 'detached HEAD' ? {} : { branch: headName }) };
    }

    let upstream: GitChangesView['upstream'];
    if (upstreamRef !== undefined) {
      const counts = yield* readLine(
        env,
        root,
        ['rev-list', '--left-right', '--count', `${upstreamRef}...HEAD`],
        resolvedHost,
      );
      const [behind, ahead] = (counts ?? '').split(/\s+/u).map(Number);
      if (Number.isInteger(ahead) && Number.isInteger(behind))
        upstream = { ref: upstreamRef, ahead: ahead!, behind: behind! };
    }

    const truncated = entries.length > MAX_LISTED_FILES || untracked.length > MAX_UNTRACKED_COUNTED;
    const added = entries.reduce((sum, entry) => sum + entry.added, 0);
    const removed = entries.reduce((sum, entry) => sum + entry.removed, 0);
    const changes: GitChangesView = {
      added,
      removed,
      files: entries.length,
      ...(branch === undefined ? {} : { branch }),
      ...(base.ref === undefined ? {} : { base: base.ref }),
      ...(truncated ? { truncated: true } : {}),
      ...(upstream === undefined ? {} : { upstream }),
      ...(rebase === undefined ? {} : { rebase }),
    };
    return {
      root,
      base,
      changes,
      summary: {
        repository: true,
        files: entries.slice(0, MAX_LISTED_FILES),
        ...(branch === undefined ? {} : { branch }),
        ...(base.ref === undefined ? {} : { base: base.ref }),
        ...(base.mergeBase === undefined ? {} : { mergeBase: base.mergeBase }),
        ...(truncated ? { truncated: true } : {}),
      },
    };
  });
  const fileDiff = Effect.fn('git.fileDiff')(function* (review: BranchReview, filePath: string) {
    const resolvedHost = capabilities();
    const { path } = resolvedHost;
    const fs = createGitFs(resolvedHost.fs);
    const entry = review.summary.files.find((file) => file.path === filePath);
    if (entry === undefined) return yield* new ReviewFileError({ message: 'That path is not in this review.' });
    if (entry.status === 'untracked') {
      const absolute = path.join(review.root, entry.path);
      const stat = yield* Effect.tryPromise({
        try: () => fs.lstat(absolute),
        catch: (cause) => new Cause.UnknownError(cause),
      });
      if (stat.isSymbolicLink()) {
        const linkDiff = yield* gitCommand(
          review.root,
          ['diff', '--no-index', '--no-color', '--no-ext-diff', '--no-textconv', '--', '/dev/null', entry.path],
          { env, timeout: READ_TIMEOUT_MS, maxBuffer: MAX_FILE_BYTES, host: resolvedHost },
        );
        const parsedLink = parseUnifiedDiff(linkDiff.stdout);
        return {
          path: entry.path,
          hunks: parsedLink.hunks,
        };
      }
      if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return { path: entry.path, hunks: [], tooLarge: true as const };
      const content = yield* Effect.tryPromise({
        try: (signal) => fs.readBinaryFile(absolute, signal),
        catch: (cause) => new Cause.UnknownError(cause),
      });
      if (content.subarray(0, BINARY_PROBE_BYTES).includes(0))
        return { path: entry.path, hunks: [], binary: true as const };
      const lines = UTF8_DECODER.decode(content).split('\n');
      if (lines.at(-1) === '') lines.pop();
      if (lines.length > MAX_ROWS) return { path: entry.path, hunks: [], tooLarge: true as const };
      return {
        path: entry.path,
        hunks:
          lines.length === 0
            ? []
            : [{ start: 1, rows: lines.map((content, index) => ({ marker: '+' as const, line: index + 1, content })) }],
      };
    }
    const result = yield* gitCommand(
      review.root,
      [
        'diff',
        '-U3',
        '--no-color',
        '--no-ext-diff',
        '--no-textconv',
        '--no-renames',
        review.base.from,
        '--',
        `:(top,literal)${entry.path}`,
      ],
      { env, timeout: READ_TIMEOUT_MS, maxBuffer: MAX_FILE_BYTES, host: resolvedHost },
    );
    if (result.overflow) return { path: entry.path, hunks: [], tooLarge: true as const };
    if (result.code !== 0)
      return yield* new ReviewFileError({ message: `git diff failed (exit ${String(result.code)}).` });
    const parsed = parseUnifiedDiff(result.stdout);
    if (parsed.binary || entry.binary === true) return { path: entry.path, hunks: [], binary: true as const };
    if (parsed.rows > MAX_ROWS) return { path: entry.path, hunks: [], tooLarge: true as const };
    return { path: entry.path, hunks: parsed.hunks };
  });
  return {
    review: (cwd, options) => runGitProgram(review(cwd, options), invocation, options?.signal),
    fileDiff: (snapshot, file, signal): Promise<GitReviewFileDiff> =>
      runGitProgram(fileDiff(snapshot, file), invocation, signal),
  };
}
