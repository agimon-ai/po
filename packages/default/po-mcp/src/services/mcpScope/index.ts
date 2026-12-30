export interface McpScopeFileSystem {
  realpath(filePath: string): Promise<string>;
  lstat(filePath: string): Promise<{ isDirectory(): boolean; isSymbolicLink(): boolean }>;
  readFile(filePath: string, encoding: 'utf8'): Promise<string>;
}

import type { PoMcpProjectionSource } from '@agimon-ai/po-core/mcpProjection';
import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import type { Path } from 'effect';

/**
 * Which credential an MCP server name resolves to.
 *
 * One server name configured at user, repository and plugin level is three different servers to
 * the person, so each layer keys its own OAuth credential. The session and the settings hub both
 * derive scopes here, which keeps an authorization made in settings visible to the session.
 */
export const USER_MCP_SCOPE = 'user';

const GIT_DIRECTORY = '.git';
const GITDIR_PREFIX = 'gitdir:';
const COMMONDIR_FILE = 'commondir';

/** The first 32 hex characters of the value's sha256. */
export function scopeDigest(value: string): string {
  return sha256(value).slice(0, 32);
}

async function realpathOr(path: Path.Path, fs: McpScopeFileSystem, candidate: string): Promise<string> {
  try {
    return await fs.realpath(candidate);
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    return path.resolve(candidate);
  }
}

/**
 * The repository's git common directory, so every worktree of one clone shares it and separate
 * clones do not. A folder outside git falls back to its own real path.
 */
async function gitCommonDirectory(path: Path.Path, fs: McpScopeFileSystem, repoRoot: string): Promise<string> {
  const marker = path.join(repoRoot, GIT_DIRECTORY);
  let stat: Awaited<ReturnType<McpScopeFileSystem['lstat']>>;
  try {
    stat = await fs.lstat(marker);
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    return realpathOr(path, fs, repoRoot);
  }
  if (stat.isDirectory() || stat.isSymbolicLink()) return realpathOr(path, fs, marker);
  let gitDirectory: string;
  try {
    const line = (await fs.readFile(marker, 'utf8')).split(/\r?\n/u)[0]?.trim() ?? '';
    if (!line.startsWith(GITDIR_PREFIX)) return realpathOr(path, fs, repoRoot);
    gitDirectory = path.resolve(repoRoot, line.slice(GITDIR_PREFIX.length).trim());
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    return realpathOr(path, fs, repoRoot);
  }
  try {
    const common = (await fs.readFile(path.join(gitDirectory, COMMONDIR_FILE), 'utf8')).trim();
    if (common.length > 0) return realpathOr(path, fs, path.resolve(gitDirectory, common));
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    // A submodule's gitdir has no commondir: the gitdir is its own common directory.
  }
  return realpathOr(path, fs, gitDirectory);
}

/** `repository:` plus the digest of the real git common directory. */
export async function repositoryMcpScope(repoRoot: string, path: Path.Path, fs: McpScopeFileSystem): Promise<string> {
  return `repository:${scopeDigest(await gitCommonDirectory(path, fs, repoRoot))}`;
}

/** A legacy `pluginConfigPaths` entry, keyed by its resolved path. */
export function pluginPathMcpScope(resolvedPath: string): string {
  return `plugin:${scopeDigest(resolvedPath)}`;
}

/** The scope of one projected layer: its owner, or for a plugin its stable source id. */
export async function projectedSourceMcpScope(
  source: PoMcpProjectionSource,
  repoRoot: string,
  path: Path.Path,
  fs: McpScopeFileSystem,
): Promise<string> {
  if (source.owner === 'user') return USER_MCP_SCOPE;
  if (source.owner === 'repository') return repositoryMcpScope(repoRoot, path, fs);
  return source.sourceId;
}
