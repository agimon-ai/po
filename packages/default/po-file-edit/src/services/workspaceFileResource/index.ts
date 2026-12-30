import type { AuditResourceInput, AuditResourceProvider, AuditResourceRef } from '@agimon-ai/po-core/serverPlugin';
import type { Path } from 'effect';

import type { PresenceFiles } from '../../types/presenceFiles';
import { isInside } from '../fileEditsViews';

export interface WorkspaceFileResourceOptions {
  readonly path: Path.Path;
  readonly workspaceId: string;
  readonly rootPath: string;
  readonly files: Pick<PresenceFiles, 'realpath'>;
}

function toPosixRelative(path: Path.Path, relative: string): string {
  return relative.split(path.sep).join('/').replaceAll('\\', '/');
}

function isSafeRelativeId(path: Path.Path, id: string): boolean {
  if (id.length === 0 || id.includes('\0')) return false;
  if (path.isAbsolute(id) || id.startsWith('/')) return false;
  const segments = id.split('/');
  return segments.every((segment) => segment.length > 0 && segment !== '.' && segment !== '..');
}

async function resolveContainmentRoot(
  path: Path.Path,
  rootPath: string,
  files: Pick<PresenceFiles, 'realpath'>,
): Promise<string> {
  const resolved = path.resolve(rootPath);
  const real = await files.realpath(resolved);
  return real === undefined ? resolved : path.resolve(real);
}

/**
 * Verifies realpath containment for an existing file or, for a missing file
 * (such as a deletion or new destination), the deepest existing ancestor.
 */
async function isRealPathWithinRoot(
  path: Path.Path,
  resolvedRoot: string,
  realRoot: string,
  candidatePath: string,
  files: Pick<PresenceFiles, 'realpath'>,
): Promise<boolean> {
  if (!isInside(path, resolvedRoot, candidatePath)) return false;
  let current = candidatePath;
  while (true) {
    const real = await files.realpath(current);
    if (real !== undefined) {
      return isInside(path, realRoot, path.resolve(real));
    }
    const parent = path.dirname(current);
    if (parent === current) return false;
    if (!isInside(path, resolvedRoot, parent)) return false;
    current = parent;
  }
}

/**
 * Audit resource provider for admitted workspace files.
 *
 * Canonicalizes `{ kind: 'file', path }` and `{ kind: 'workspace.file', scope, id }`
 * into `{ kind: 'workspace.file', scope: workspaceId, id: posixRelativePath }`.
 * Rejects path traversal, symlink escapes, unadmitted roots, and NUL bytes.
 */
export function createWorkspaceFileProvider(
  options: WorkspaceFileResourceOptions,
): AuditResourceProvider & { canonicalizationChecksRead: true } {
  const { workspaceId, files, path } = options;
  const resolvedRoot = path.resolve(options.rootPath);

  const canonicalizePath = async (rawPath: string): Promise<AuditResourceRef | undefined> => {
    if (rawPath.length === 0 || rawPath.includes('\0')) return undefined;
    const candidate = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(resolvedRoot, rawPath);
    if (!isInside(path, resolvedRoot, candidate)) return undefined;
    const relative = path.relative(resolvedRoot, candidate);
    if (relative.length === 0) return undefined;
    const normalizedId = toPosixRelative(path, relative);
    if (!isSafeRelativeId(path, normalizedId) || path.resolve(resolvedRoot, normalizedId) !== candidate)
      return undefined;
    const realRoot = await resolveContainmentRoot(path, resolvedRoot, files);
    if (!(await isRealPathWithinRoot(path, resolvedRoot, realRoot, candidate, files))) return undefined;
    return {
      kind: 'workspace.file',
      scope: workspaceId,
      id: normalizedId,
    };
  };

  return {
    kind: 'workspace.file',
    // The canonical id resolves to the same candidate checked by canRead.
    canonicalizationChecksRead: true,
    async canonicalize(input: AuditResourceInput): Promise<AuditResourceRef | undefined> {
      if (workspaceId.length === 0) return undefined;
      if (input.kind === 'workspace.file') {
        if (input.scope !== undefined && input.scope !== workspaceId) return undefined;
        const target = input.id ?? input.path;
        if (target === undefined) return undefined;
        return canonicalizePath(target);
      }
      if (input.kind === 'file') {
        if (input.path === undefined) return undefined;
        return canonicalizePath(input.path);
      }
      return undefined;
    },
    async canRead(ref: AuditResourceRef): Promise<boolean> {
      if (ref.kind !== 'workspace.file' || ref.scope !== workspaceId) return false;
      if (!isSafeRelativeId(path, ref.id)) return false;
      const candidate = path.resolve(resolvedRoot, ref.id);
      if (!isInside(path, resolvedRoot, candidate)) return false;
      const realRoot = await resolveContainmentRoot(path, resolvedRoot, files);
      return isRealPathWithinRoot(path, resolvedRoot, realRoot, candidate, files);
    },
  };
}
