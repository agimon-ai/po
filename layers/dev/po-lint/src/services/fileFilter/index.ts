import type { Path } from 'effect';
import { minimatch } from 'minimatch';

import type { ResolvedConfig } from '../../types/vibeLint';
import { normalizePath } from '../boundaryResolver';

/** Explicit workspace containment, without invoking Git or reading ambient cwd. */
export function filterTrackableFiles(path: Path.Path, files: string[], workspaceRoot: string): string[] {
  const root = path.resolve(workspaceRoot);
  return [...new Set(files.map((file) => path.resolve(root, file)))].filter(
    (file) => file === root || file.startsWith(root + path.sep),
  );
}

/**
 * Stage B filter: config-level ignore globs matched relative to configRoot.
 * Patterns are evaluated in order; a "!" prefix re-includes (last match wins,
 * gitignore semantics).
 */
export function isIgnoredByConfig(path: Path.Path, filePath: string, config: ResolvedConfig): boolean {
  // Guard against configs constructed outside ConfigMerger (mocks, older callers)
  const patterns = config.ignore ?? [];
  if (patterns.length === 0) return false;
  const normalized = normalizePath(path, filePath, config.configRoot);
  let ignored = false;
  for (const pattern of patterns) {
    if (pattern.startsWith('!')) {
      if (minimatch(normalized, pattern.slice(1), { dot: true })) ignored = false;
    } else if (minimatch(normalized, pattern, { dot: true })) {
      ignored = true;
    }
  }
  return ignored;
}

export function filterByConfigIgnore(path: Path.Path, files: string[], config: ResolvedConfig): string[] {
  return files.filter((file) => !isIgnoredByConfig(path, file, config));
}
