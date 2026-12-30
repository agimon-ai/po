import type { Path } from 'effect';
import { minimatch } from 'minimatch';

import type { BoundaryConfig, BoundaryMatch, IBoundaryResolver } from '../../types/vibeLint';
import { createWorkspaceEngine } from '../workspaceEngine';

function relativeToRoot(path: Path.Path, filePath: string, root: string): string | undefined {
  const relative = path.relative(root, filePath);
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) return undefined;
  return relative.split(path.sep).join('/');
}

/**
 * Normalize a file path to be relative to configRoot for consistent glob matching.
 * If the filePath is absolute and starts with configRoot, strip the prefix.
 * Otherwise return as-is (already relative).
 *
 * When the file lies outside configRoot the absolute path is returned unchanged, which no
 * config-relative glob can match. Callers that use the result for rule resolution must first check
 * `isWithinConfigRoot`, because "no glob matched" and "the wrong root was supplied" are
 * indistinguishable here and the latter silently re-enables rules a project turned off.
 */
export function normalizePath(path: Path.Path, filePath: string, configRoot?: string): string {
  if (!configRoot || !path.isAbsolute(filePath)) return filePath;
  return relativeToRoot(path, filePath, configRoot) ?? filePath;
}

/**
 * Whether `normalizePath` can express this file relative to `configRoot`. Relative inputs are
 * assumed to already be root-relative, matching normalizePath's own contract.
 */
export function isWithinConfigRoot(path: Path.Path, filePath: string, configRoot?: string): boolean {
  if (!configRoot || !path.isAbsolute(filePath)) return true;
  return relativeToRoot(path, filePath, configRoot) !== undefined;
}

/**
 * Derive a stable boundary identity from config.
 * Uses explicit `id` if provided, otherwise `<name>` for static patterns
 * or `<name>:<extractedVariable>` for parameterized patterns.
 */
function deriveBoundaryId(boundary: BoundaryConfig, extractedName?: string): string {
  if (boundary.id) return boundary.id;
  if (extractedName) return `${boundary.name}:${extractedName}`;
  return boundary.name;
}

export class BoundaryResolver implements IBoundaryResolver {
  constructor(
    private readonly path: Path.Path,
    private readonly compiler = createWorkspaceEngine(),
  ) {}

  resolve(filePath: string, boundaries: BoundaryConfig[], configRoot?: string): BoundaryMatch | null {
    const normalizedPath = normalizePath(this.path, filePath, configRoot);
    for (const boundary of boundaries) {
      const match = this.matchBoundary(normalizedPath, boundary);
      if (match) return match;
    }
    return null;
  }

  private matchBoundary(filePath: string, boundary: BoundaryConfig): BoundaryMatch | null {
    const { glob, segment } = this.compiler.boundary(boundary.pattern);
    if (!minimatch(filePath, glob)) return null;
    if (segment === undefined) {
      return {
        boundaryId: deriveBoundaryId(boundary),
        boundary: boundary.name,
        name: boundary.name,
        pattern: boundary.pattern,
        ...(boundary.allowedImports ? { allowedImports: boundary.allowedImports } : {}),
      };
    }
    const extractedName = filePath.split('/').filter(Boolean)[segment];
    if (!extractedName) return null;

    const concretePattern = boundary.pattern.replace(/\{\w+\}/, extractedName);

    return {
      boundaryId: deriveBoundaryId(boundary, extractedName),
      boundary: boundary.name,
      name: extractedName,
      pattern: concretePattern,
      ...(boundary.allowedImports
        ? { allowedImports: boundary.allowedImports.map((pattern) => pattern.replace(/\{\w+\}/g, extractedName)) }
        : {}),
    };
  }
}
