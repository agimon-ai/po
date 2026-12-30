import { BACKGROUND_CONTEXT, type FileSystem } from '@agimon-ai/po-core/platform';
import type { Path } from 'effect';

import { ArtifactAccessError } from '../../dataTypes/artifactAccessErrors';
import { validateArtifactParent } from './artifactPaths';
import type { ManagedArtifactAdmission } from './managedRoot';

type ArtifactFilesDriver = NonNullable<FileSystem['artifactFiles']>;
export type CustomRootFileSystem = FileSystem | ArtifactFilesDriver;

function isArtifactFilesDriver(value: CustomRootFileSystem | undefined): value is ArtifactFilesDriver {
  return typeof value === 'object' && value !== null && 'openContainedRead' in value && 'openExclusiveWrite' in value;
}

function inside(path: Path.Path, root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/**
 * The folder a NEW session uses under its workspace. Every existing component must be a real directory
 * inside the workspace; a symlink anywhere on the way is refused before the path is used or created.
 */
export async function resolveWorkspaceArtifactRoot(
  path: Path.Path,
  workspaceRoot: string,
  parent: unknown,
  sessionId: string,
  _admission?: ManagedArtifactAdmission | 'preview',
  fs?: CustomRootFileSystem,
): Promise<string> {
  if (!/^[a-zA-Z0-9_-]+$/u.test(sessionId))
    throw new ArtifactAccessError({ message: 'Invalid artifact session identity.', status: 400 });
  if (!path.isAbsolute(workspaceRoot))
    throw new ArtifactAccessError({ message: 'The workspace root must be absolute.', status: 400 });
  const segments = [...validateArtifactParent(parent).split('/'), sessionId];
  const driver = isArtifactFilesDriver(fs) ? fs : fs?.artifactFiles;
  if (driver) {
    const realWorkspace = await driver.realpath(workspaceRoot);
    let current = realWorkspace;
    for (const segment of segments) {
      current = path.join(current, segment);
      try {
        const stat = await driver.lstat(current);
        if (stat.isSymbolicLink() || !stat.isDirectory())
          throw new ArtifactAccessError({
            message: 'The artifact folder must not pass through a symlink or file.',
            status: 403,
          });
        if (!inside(path, realWorkspace, await driver.realpath(current)))
          throw new ArtifactAccessError({ message: 'The artifact folder is outside the workspace.', status: 403 });
      } catch (error) {
        if (error instanceof ArtifactAccessError) throw error;
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT') break;
        throw error;
      }
    }
    return path.join(realWorkspace, ...segments);
  }
  if (!fs || isArtifactFilesDriver(fs)) {
    throw new ArtifactAccessError({ message: 'Artifacts are unavailable on this host.', status: 503 });
  }
  const realWorkspaceResult = await fs.canonicalPath(workspaceRoot, BACKGROUND_CONTEXT);
  if (!realWorkspaceResult.ok) throw realWorkspaceResult.error;
  const realWorkspace = realWorkspaceResult.value;
  let current = realWorkspace;
  for (const segment of segments) {
    current = path.join(current, segment);
    const info = await fs.fileInfo(current, BACKGROUND_CONTEXT);
    if (!info.ok) {
      if (info.error.code === 'not_found') break;
      throw info.error;
    }
    if (info.value.kind === 'symlink' || info.value.kind !== 'directory')
      throw new ArtifactAccessError({
        message: 'The artifact folder must not pass through a symlink or file.',
        status: 403,
      });
    const realCurrent = await fs.canonicalPath(current, BACKGROUND_CONTEXT);
    if (!realCurrent.ok) throw realCurrent.error;
    if (!inside(path, realWorkspace, realCurrent.value))
      throw new ArtifactAccessError({ message: 'The artifact folder is outside the workspace.', status: 403 });
  }
  return path.join(realWorkspace, ...segments);
}
