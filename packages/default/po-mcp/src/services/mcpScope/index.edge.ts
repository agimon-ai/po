import type { PoMcpProjectionSource } from '@agimon-ai/po-core/mcpProjection';
import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import type { Path } from 'effect';

/** Edge build of `mcpScope`: same names, no filesystem, so a repository is keyed by its path as given. */
export const USER_MCP_SCOPE = 'user';

export function scopeDigest(value: string): string {
  return sha256(value).slice(0, 32);
}
export interface McpScopeFileSystem {
  realpath(filePath: string): Promise<string>;
  lstat(filePath: string): Promise<{ isDirectory(): boolean; isSymbolicLink(): boolean }>;
  readFile(filePath: string, encoding: 'utf8'): Promise<string>;
}

export async function repositoryMcpScope(repoRoot: string, path: Path.Path, _fs?: McpScopeFileSystem): Promise<string> {
  return `repository:${scopeDigest(path.resolve(repoRoot))}`;
}

export function pluginPathMcpScope(resolvedPath: string): string {
  return `plugin:${scopeDigest(resolvedPath)}`;
}

export async function projectedSourceMcpScope(
  source: PoMcpProjectionSource,
  repoRoot: string,
  path: Path.Path,
  fs?: McpScopeFileSystem,
): Promise<string> {
  if (source.owner === 'user') return USER_MCP_SCOPE;
  if (source.owner === 'repository') return repositoryMcpScope(repoRoot, path, fs);
  return source.sourceId;
}
