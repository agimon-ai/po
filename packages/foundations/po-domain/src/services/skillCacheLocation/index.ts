import { poHomeDirectory } from '@agimon-ai/po-core/piSettings';
import { BACKGROUND_CONTEXT as io, type FileSystem } from '@agimon-ai/po-core/platform';
import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import type { Path } from 'effect';

import { sanitizeSyncLabel } from './syncLabel';

export { sanitizeSyncLabel } from './syncLabel';

const SYNC_DIRECTORY = 'sync';
const WORKTREES_DIRECTORY = 'worktrees';
const SKILL_CACHE_SEGMENTS = ['cache', 'skills'];
const GIT_DIRECTORY = '.git';
const COMMON_DIRECTORY_FILE = 'commondir';
const IDENTITY_HEX_LENGTH = 32;
const DEFAULT_REPOSITORY_LABEL = 'repo';
const DEFAULT_WORKTREE_LABEL = 'worktree';

/**
 * The home-scoped skill manifest cache for one worktree.
 *
 * This mirrors the namespace the Po launcher publishes into, so a session
 * that stages resources through the launcher and one that stages them through a
 * `/domains` switch hit the same manifests instead of rescanning every tree.
 * Two worktrees of one repository stay separate, and a checkout reached through
 * a symlink resolves to the same identity as the real path.
 */
export async function resolveSkillCacheDirectory(
  repositoryRoot: string,
  homeDirectory: string | undefined,
  environment: Readonly<Record<string, string | undefined>> = {},
  path: Path.Path,
  fileSystem: FileSystem,
): Promise<string> {
  if (!homeDirectory) throw new Error('resolveSkillCacheDirectory requires a homeDirectory.');
  const root = await canonicalPath(fileSystem, path, repositoryRoot);
  const commonDirectory = await gitCommonDirectory(fileSystem, path, root);
  const repositoryToken = commonDirectory ? `git:${commonDirectory}` : `root:${root}`;
  const repositoryId = identityHash(repositoryToken);
  const worktreeId = identityHash(`${repositoryToken}\0worktree:${root}`);
  const repoLabel = repositoryLabel(path, commonDirectory, root);
  const worktreeLabel = sanitizeSyncLabel(path.basename(root), DEFAULT_WORKTREE_LABEL);
  return path.join(
    poHomeDirectory(path.resolve(homeDirectory), environment, path),
    SYNC_DIRECTORY,
    `${repoLabel}--${repositoryId}`,
    WORKTREES_DIRECTORY,
    `${worktreeLabel}--${worktreeId}`,
    ...SKILL_CACHE_SEGMENTS,
  );
}

async function canonicalPath(fileSystem: FileSystem, path: Path.Path, target: string): Promise<string> {
  const absolute = path.resolve(target);
  const result = await fileSystem.canonicalPath(absolute, io);
  return result.ok ? result.value : absolute;
}

async function readGitDirectory(
  fileSystem: FileSystem,
  path: Path.Path,
  repositoryRoot: string,
): Promise<string | undefined> {
  const gitPath = path.join(repositoryRoot, GIT_DIRECTORY);
  const stat = await (fileSystem.statInfo ? fileSystem.statInfo(gitPath, io) : fileSystem.fileInfo(gitPath, io));
  if (!stat.ok) return undefined;
  if (stat.value.kind === 'directory') return canonicalPath(fileSystem, path, gitPath);
  if (stat.value.kind !== 'file') return undefined;
  const content = await fileSystem.readTextFile(gitPath, io);
  if (!content.ok) return undefined;
  const match = /^gitdir:\s*(.+)$/imu.exec(content.value.trim());
  return match?.[1] ? canonicalPath(fileSystem, path, path.resolve(repositoryRoot, match[1].trim())) : undefined;
}

async function gitCommonDirectory(
  fileSystem: FileSystem,
  path: Path.Path,
  repositoryRoot: string,
): Promise<string | undefined> {
  const gitDirectory = await readGitDirectory(fileSystem, path, repositoryRoot);
  if (!gitDirectory) return undefined;
  const content = await fileSystem.readTextFile(path.join(gitDirectory, COMMON_DIRECTORY_FILE), io);
  if (!content.ok) return gitDirectory;
  const relative = content.value.trim();
  return relative ? canonicalPath(fileSystem, path, path.resolve(gitDirectory, relative)) : gitDirectory;
}

function identityHash(value: string): string {
  return sha256(value).slice(0, IDENTITY_HEX_LENGTH);
}

function repositoryLabel(path: Path.Path, commonDirectory: string | undefined, repositoryRoot: string): string {
  if (!commonDirectory) return sanitizeSyncLabel(path.basename(repositoryRoot), DEFAULT_REPOSITORY_LABEL);
  const base = path.basename(commonDirectory);
  const source = base === GIT_DIRECTORY ? path.basename(path.dirname(commonDirectory)) : base;
  return sanitizeSyncLabel(source, DEFAULT_REPOSITORY_LABEL);
}
