import type { FileSystem } from '@agimon-ai/po-core/platform';
import type { Path } from 'effect';

import { ArtifactAccessError } from '../../dataTypes/artifactAccessErrors';
import { artifactRoot, validateArtifactParent } from './artifactPaths';
import type { ManagedArtifactAdmission } from './managedRoot';

export type CustomRootFileSystem = FileSystem | NonNullable<FileSystem['artifactFiles']>;

/** The workspace path is metadata only. Never redirect artifact I/O into the shared checkout. */
export async function resolveWorkspaceArtifactRoot(
  path: Path.Path,
  workspaceRoot: string,
  parent: unknown,
  sessionId: string,
  admission?: ManagedArtifactAdmission | 'preview',
  _fs?: CustomRootFileSystem,
): Promise<string> {
  if (
    (workspaceRoot !== '/workspace' && !workspaceRoot.startsWith('/workspace/')) ||
    workspaceRoot.includes('\\') ||
    workspaceRoot.includes('\0') ||
    path.resolve(workspaceRoot) !== workspaceRoot
  )
    throw new ArtifactAccessError({ message: 'Invalid virtual workspace root.', status: 400 });
  const folder = validateArtifactParent(parent);
  // Edge virtual home layout; no ambient nodeHost lookup.
  const root = artifactRoot(path, sessionId, {}, '/home/po');
  const virtualRoot = path.join(workspaceRoot, folder, sessionId);
  if (!virtualRoot.startsWith(workspaceRoot + '/'))
    throw new ArtifactAccessError({ message: 'The artifact folder is outside the workspace.', status: 403 });
  if (admission === 'preview') return root;
  if (!admission) throw new ArtifactAccessError({ message: 'Managed artifact admission unavailable.', status: 503 });
  if (!(await admission.publishExclusive({ sessionId, virtualRoot, root })))
    throw new ArtifactAccessError({ message: 'The session artifact folder is already pinned.', status: 409 });
  return root;
}
