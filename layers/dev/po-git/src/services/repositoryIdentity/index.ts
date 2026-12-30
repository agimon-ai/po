import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';

import { createGitFs, requireGitHost, type GitHostCapabilities, type GitHostPath } from '../gitHostCapabilities';

const ID_LENGTH = 12;
const MAX_LABEL_LENGTH = 32;

/**
 * The git directory shared by a repository and all of its worktrees.
 *
 * A normal checkout has a `.git` directory. A linked worktree has a `.git`
 * FILE pointing at `<common>/worktrees/<name>`, whose `commondir` points back
 * at the shared directory. Following that chain is what makes every worktree of
 * one repository agree on the repository's identity, which matters here because
 * the registry is per repository and must be found from inside a worktree too.
 * A session may run in a subdirectory, so the nearest enclosing checkout is used.
 */
export async function gitCommonDirectory(
  directory: string,
  host?: Pick<GitHostCapabilities, 'fs' | 'path'>,
): Promise<string | undefined> {
  const { fs: rawFs, path } = requireGitHost(host as GitHostCapabilities | undefined);
  const fs = createGitFs(rawFs);
  let root = path.resolve(directory);
  let marker = path.join(root, '.git');
  let stat: { isDirectory(): boolean } | undefined;
  for (;;) {
    try {
      stat = await fs.stat(marker);
      break;
    } catch {
      const parent = path.dirname(root);
      if (parent === root) return undefined;
      root = parent;
      marker = path.join(root, '.git');
    }
  }
  if (stat.isDirectory()) return marker;
  let pointer: string;
  try {
    pointer = (await fs.readTextFile(marker)).trim();
  } catch {
    return undefined;
  }
  if (!pointer.startsWith('gitdir:')) return undefined;
  const gitDir = path.resolve(root, pointer.slice('gitdir:'.length).trim());
  try {
    const common = (await fs.readTextFile(path.join(gitDir, 'commondir'))).trim();
    return path.resolve(gitDir, common);
  } catch {
    // A submodule's .git file has no commondir; its gitdir is already common.
    return gitDir;
  }
}

/** A directory name that is recognisable to a person and safe on a filesystem. */
export function repositoryLabel(root: string, path?: Pick<GitHostPath, 'basename'>): string {
  const base = path
    ? path.basename(root)
    : (root
        .replace(/[\\/]+$/u, '')
        .split(/[\\/]/u)
        .at(-1) ?? '');
  const label = base
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, MAX_LABEL_LENGTH);
  return label === '' ? 'repository' : label;
}

/**
 * A stable id for the repository a directory belongs to.
 *
 * Keyed on the common git directory rather than the given path, so the main
 * checkout and every worktree of it resolve to one id and therefore to one
 * registry. Falling back to the path keeps a non-repository directory usable
 * instead of failing, though nothing here should reach that case.
 */
export async function repositoryId(root: string, host?: Pick<GitHostCapabilities, 'fs' | 'path'>): Promise<string> {
  const resolvedHost = requireGitHost(host as GitHostCapabilities | undefined);
  const common = await gitCommonDirectory(root, resolvedHost);
  const token = common === undefined ? `root:${resolvedHost.path.resolve(root)}` : `git:${common}`;
  return sha256(token).slice(0, ID_LENGTH);
}

/** A short, collision-resistant suffix for one worktree directory. */
export function shortId(seed: string): string {
  return sha256(seed).slice(0, 8);
}
