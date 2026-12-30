import { piAgentDirectory } from '@agimon-ai/po-core/piSettings';
import type { Path } from 'effect';

import {
  ARTIFACT_CONTENT_TYPES,
  ARTIFACT_DIRECTORY,
  HOST_ARTIFACT_DIRECTORY,
  HOST_ARTIFACTS_ENV,
  SESSION_ARTIFACT_DIR_ENV,
  WORKFLOW_ARTIFACT_DIRECTORIES,
} from '../../constants/artifacts';
import { ArtifactAccessError } from '../../dataTypes/artifactAccessErrors';
import type { ArtifactWorkflowVisibility } from '../../types/artifacts';

export type ArtifactPath = Pick<
  Path.Path,
  'join' | 'resolve' | 'basename' | 'dirname' | 'isAbsolute' | 'parse' | 'relative' | 'sep' | 'extname'
>;

/** By name, not instanceof: po-space throws from its own import of this module, a different copy after a reload. */
export function isArtifactAccessError(error: unknown): error is ArtifactAccessError {
  return (
    error instanceof Error &&
    error.name === 'ArtifactAccessError' &&
    typeof (error as ArtifactAccessError).status === 'number'
  );
}

export function artifactRoot(
  path: ArtifactPath,
  sessionId: string,
  environment: Readonly<Record<string, string | undefined>>,
  homeDirectory?: string,
): string {
  if (!/^[a-zA-Z0-9_-]+$/u.test(sessionId))
    throw new ArtifactAccessError({ message: 'Invalid artifact session identity.', status: 400 });
  const pinned = environment[SESSION_ARTIFACT_DIR_ENV];
  if (pinned !== undefined) {
    // Only the host's admission sets this, after containment was checked; still refuse a malformed value.
    if (
      pinned.includes('\0') ||
      !path.isAbsolute(pinned) ||
      path.resolve(pinned) !== pinned ||
      path.basename(pinned) !== sessionId
    )
      throw new ArtifactAccessError({ message: 'Invalid pinned artifact folder.', status: 400 });
    return pinned;
  }
  const home = environment.HOME ?? homeDirectory;
  if (!home) throw new ArtifactAccessError({ message: 'Home directory is required to locate artifacts.', status: 503 });
  return path.join(piAgentDirectory(environment, home, path), ARTIFACT_DIRECTORY, sessionId);
}

/** The host-wide shelf. A sandbox admits its mounted shelf through HOST_ARTIFACTS_ENV; nothing else chooses it. */
export function hostArtifactRoot(
  path: ArtifactPath,
  environment: Readonly<Record<string, string | undefined>>,
  homeDirectory?: string,
): string {
  const admitted = environment[HOST_ARTIFACTS_ENV];
  if (admitted && path.isAbsolute(admitted)) return path.resolve(admitted);
  const home = environment.HOME ?? homeDirectory;
  if (!home)
    throw new ArtifactAccessError({ message: 'Home directory is required to locate host artifacts.', status: 503 });
  return path.join(piAgentDirectory(environment, home, path), HOST_ARTIFACT_DIRECTORY);
}

export function artifactSegments(requested: string | undefined): string[] {
  if (
    !requested ||
    requested.includes('\0') ||
    requested.includes('\\') ||
    /^[a-z]:\//iu.test(requested) ||
    requested.split('/').some((part) => part === '..' || part === '.' || part === '')
  )
    throw new ArtifactAccessError({ message: 'Invalid artifact path.', status: 400 });
  return requested.split('/');
}

export function validateArtifactParent(parent: unknown): string {
  if (typeof parent !== 'string' || parent.length > 200)
    throw new ArtifactAccessError({ message: 'The artifact parent must be a relative workspace folder.', status: 400 });
  artifactSegments(parent);
  return parent;
}

/** The same relative-path and workflow privacy policy for local and virtual reads. */
export function validateArtifactRead(
  requested: string | undefined,
  workflowVisible?: ArtifactWorkflowVisibility,
): string[] {
  const segments = artifactSegments(requested);
  if (workflowHidden(segments, 'file', workflowVisible))
    throw new ArtifactAccessError({ message: 'This workflow file is private.', status: 403 });
  return segments;
}

/** A path in a reserved workflow folder that the workflow policy does not show; with no policy, all of it is hidden. */
export function workflowHidden(
  segments: readonly string[],
  kind: 'file' | 'directory',
  workflowVisible?: ArtifactWorkflowVisibility,
): boolean {
  return WORKFLOW_ARTIFACT_DIRECTORIES.includes(segments[0] ?? '') && !workflowVisible?.(segments.join('/'), kind);
}

export function artifactMimeType(path: ArtifactPath, relativePath: string): string {
  return ARTIFACT_CONTENT_TYPES[path.extname(relativePath).toLowerCase()] ?? 'application/octet-stream';
}
