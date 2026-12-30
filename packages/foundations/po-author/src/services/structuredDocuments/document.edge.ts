import type { ArtifactWorkflowVisibility } from '@agimon-ai/po-artifact';
import { ArtifactAccessError, artifactRoot, validateArtifactRead } from '@agimon-ai/po-artifact/artifactFiles';
import {
  BACKGROUND_CONTEXT,
  FileTooLargeError,
  getOrThrow,
  readBoundedFile,
  type FileSystem,
  type PoSpaceService,
  type PoSpaceSessionTarget,
} from '@agimon-ai/po-core/platform';

import { AUTHOR_ARTIFACT_PREFIX, AUTHOR_SPACE_PREFIX } from '../../constants/author';
import { DocumentRequestError } from '../../dataTypes/DocumentRequestError';
import { type AuthorSourceSlice, digestOf, documentTooLarge, parseByteRange } from './common';
import type { AuthorDocumentSource, AuthorSpaceResolutionContext } from './document';

export type { AuthorDocumentSource, AuthorSourceSlice, AuthorSpaceResolutionContext } from './document';

// The host stores one file per bounded DO row; do not collect larger uploads before the store rejects them.
export const AUTHOR_DOCUMENT_MAX_BYTES = 1024 * 1024;
export const AUTHOR_VIDEO_MAX_BYTES = AUTHOR_DOCUMENT_MAX_BYTES;

const SPACE_ID_PATTERN = /^[a-z][a-z0-9-]{0,39}$/u;

const inside = (root: string, candidate: string): boolean =>
  candidate !== root && candidate.startsWith(`${root.replace(/\/$/u, '')}/`);

function requirePath(path: AuthorSpaceResolutionContext['path']) {
  if (!path) throw new Error('Author requires the host Path service.');
  return path;
}

function requireFileSystem(fileSystem?: FileSystem): FileSystem {
  if (fileSystem === undefined) throw new Error('Author requires the host filesystem.');
  return fileSystem;
}

/** Parse and validate `space:<spaceId>/<relativePath>`. Never falls back to workspace. */
export function parseAuthorSpacePath(requestedPath: string): { spaceId: string; relative: string } | undefined {
  if (!requestedPath.startsWith(AUTHOR_SPACE_PREFIX)) return undefined;
  const rest = requestedPath.slice(AUTHOR_SPACE_PREFIX.length);
  const slash = rest.indexOf('/');
  if (slash <= 0 || slash === rest.length - 1)
    throw new DocumentRequestError({ message: 'Space paths must use space:<id>/<path>.', status: 400 });
  const spaceId = rest.slice(0, slash);
  const relative = rest.slice(slash + 1);
  if (!SPACE_ID_PATTERN.test(spaceId)) throw new DocumentRequestError({ message: 'Invalid space id.', status: 400 });
  if (relative.startsWith('/') || relative.includes('\\') || relative.includes('\0'))
    throw new DocumentRequestError({ message: 'Invalid space file path.', status: 400 });
  const segments = relative.split('/');
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..')
      throw new DocumentRequestError({
        message: 'Space path must not contain empty or traversal segments.',
        status: 400,
      });
  }
  if (segments[0] === 'workflow')
    throw new DocumentRequestError({ message: 'Workflow records are private.', status: 403 });
  return { spaceId, relative: segments.join('/') };
}

export async function resolveDocument(
  cwd: string | undefined,
  requestedPath: unknown,
  sessionId?: string,
  environment?: Readonly<Record<string, string | undefined>>,
  fileSystem?: FileSystem,
  spaceContext?: AuthorSpaceResolutionContext,
): Promise<AuthorDocumentSource> {
  const fs = requireFileSystem(fileSystem);
  if (
    typeof requestedPath !== 'string' ||
    !requestedPath ||
    requestedPath.includes('\0') ||
    requestedPath.includes('\\')
  )
    throw new DocumentRequestError({ message: 'A relative document path is required.', status: 400 });

  const parsedSpace = parseAuthorSpacePath(requestedPath);
  if (parsedSpace) {
    if (!spaceContext?.space)
      throw new DocumentRequestError({ message: 'Spaces are unavailable in this session.', status: 404 });
    const requester = spaceContext.requester ?? {};
    const target: PoSpaceSessionTarget = spaceContext.sessionTarget ?? {
      sessionId: sessionId ?? '',
      starter: requester,
      audience: { visibility: 'private', sharedWithOthers: false },
    };
    const signal = spaceContext.signal ?? new AbortController().signal;
    let resolved: Awaited<ReturnType<PoSpaceService['resolveForSession']>>;
    try {
      resolved = await spaceContext.space.resolveForSession(
        requester,
        parsedSpace.spaceId,
        parsedSpace.relative,
        target,
        signal,
      );
    } catch (error) {
      if (error instanceof ArtifactAccessError)
        throw new DocumentRequestError({ message: error.message, status: error.status });
      throw error;
    }
    if (!resolved) throw new DocumentRequestError({ message: 'This space is unavailable.', status: 404 });
    const spaceRoot = getOrThrow(await fs.canonicalPath(resolved.location.root, BACKGROUND_CONTEXT));
    const candidate = getOrThrow(await fs.joinPath([spaceRoot, parsedSpace.relative], BACKGROUND_CONTEXT));
    if (!inside(spaceRoot, candidate))
      throw new DocumentRequestError({ message: 'The document is outside this space.', status: 403 });
    const canonical = await fs.canonicalPath(candidate, BACKGROUND_CONTEXT);
    if (!canonical.ok) throw new DocumentRequestError({ message: 'The document no longer exists.', status: 404 });
    if (canonical.value !== candidate)
      throw new DocumentRequestError({ message: 'Document symlinks cannot be read.', status: 403 });
    return {
      kind: 'space',
      spaceId: resolved.info.id,
      spaceLabel: resolved.info.label,
      root: spaceRoot,
      relative: parsedSpace.relative,
      path: `${AUTHOR_SPACE_PREFIX}${resolved.info.id}/${parsedSpace.relative}`,
      realPath: candidate,
      writable: resolved.info.capabilities.writeFiles,
    };
  }

  const artifacts =
    sessionId !== undefined && environment !== undefined
      ? artifactRoot(requirePath(spaceContext?.path), sessionId, environment)
      : undefined;
  const prefixed = requestedPath.startsWith(AUTHOR_ARTIFACT_PREFIX);
  if (prefixed && artifacts === undefined)
    throw new DocumentRequestError({ message: 'Artifacts need a session.', status: 400 });
  if (requestedPath.startsWith('/') && (artifacts === undefined || !inside(artifacts, requestedPath)))
    throw new DocumentRequestError({
      message: 'Only the session artifact folder may be opened outside the working directory.',
      status: 403,
    });
  const root = cwd !== undefined ? getOrThrow(await fs.canonicalPath(cwd, BACKGROUND_CONTEXT)) : undefined;
  if (!prefixed && !requestedPath.startsWith('/') && root === undefined)
    throw new DocumentRequestError({ message: 'Author requires the session working directory.', status: 403 });
  // Validate the original artifact spelling before the host normalizes traversal segments.
  if (prefixed) {
    try {
      validateArtifactRead(requestedPath.slice(AUTHOR_ARTIFACT_PREFIX.length), () => true);
    } catch (error) {
      if (error instanceof ArtifactAccessError)
        throw new DocumentRequestError({ message: error.message, status: error.status });
      throw error;
    }
  }
  const parts = prefixed
    ? [artifacts!, requestedPath.slice(AUTHOR_ARTIFACT_PREFIX.length)]
    : requestedPath.startsWith('/')
      ? [requestedPath]
      : [root!, requestedPath];
  const candidate = getOrThrow(await fs.joinPath(parts, BACKGROUND_CONTEXT));
  const isArtifact = artifacts !== undefined && inside(artifacts, candidate);
  if (
    artifacts !== undefined &&
    !isArtifact &&
    inside(getOrThrow(await fs.joinPath([artifacts, '..'], BACKGROUND_CONTEXT)), candidate)
  )
    throw new DocumentRequestError({ message: 'The artifact is outside this session folder.', status: 403 });
  if (!isArtifact && (root === undefined || !inside(root, candidate)))
    throw new DocumentRequestError({ message: 'Document path is outside the working directory.', status: 403 });
  const canonical = await fs.canonicalPath(candidate, BACKGROUND_CONTEXT);
  if (!canonical.ok) throw new DocumentRequestError({ message: 'The document no longer exists.', status: 404 });
  if (canonical.value !== candidate)
    throw new DocumentRequestError({ message: 'Document symlinks cannot be read.', status: 403 });
  if (isArtifact) {
    const relative = candidate.slice(artifacts.length + 1);
    return {
      kind: 'artifact',
      root: artifacts,
      relative,
      path: `${AUTHOR_ARTIFACT_PREFIX}${relative}`,
      realPath: candidate,
    };
  }
  return {
    kind: 'workspace',
    root: root!,
    path: candidate.slice(root!.replace(/\/$/u, '').length + 1),
    realPath: candidate,
  };
}

export async function readSource(
  source: AuthorDocumentSource,
  workflowVisible?: ArtifactWorkflowVisibility,
  fileSystem?: FileSystem,
): Promise<Uint8Array> {
  const fs = requireFileSystem(fileSystem);
  if (source.kind === 'artifact') {
    try {
      validateArtifactRead(source.relative, workflowVisible);
    } catch (error) {
      if (error instanceof ArtifactAccessError)
        throw new DocumentRequestError({ message: error.message, status: error.status });
      throw error;
    }
  }
  if (
    !inside(source.root, source.realPath) ||
    getOrThrow(await fs.canonicalPath(source.realPath, BACKGROUND_CONTEXT)) !== source.realPath
  )
    throw new DocumentRequestError({ message: 'The document changed or is outside its admitted root.', status: 403 });
  if (getOrThrow(await fs.fileInfo(source.realPath, BACKGROUND_CONTEXT)).kind !== 'file')
    throw new DocumentRequestError({ message: 'The document is not a regular file.', status: 404 });
  try {
    return await readBoundedFile(fs, source.realPath, AUTHOR_DOCUMENT_MAX_BYTES, BACKGROUND_CONTEXT);
  } catch (error) {
    if (error instanceof FileTooLargeError)
      throw documentTooLarge(`Document exceeds the ${AUTHOR_DOCUMENT_MAX_BYTES} byte preview limit.`);
    throw error;
  }
}

export async function inspectSource(
  source: AuthorDocumentSource,
  workflowVisible?: ArtifactWorkflowVisibility,
  fileSystem?: FileSystem,
): Promise<{ byteLength: number; sourceSha256?: string }> {
  const bytes = await readSource(source, workflowVisible, fileSystem);
  return { byteLength: bytes.byteLength, sourceSha256: await digestOf(bytes) };
}

export async function readSourceSlice(
  source: AuthorDocumentSource,
  options: { range?: string; ifMatch?: string } = {},
  workflowVisible?: ArtifactWorkflowVisibility,
  fileSystem?: FileSystem,
): Promise<AuthorSourceSlice> {
  const bytes = await readSource(source, workflowVisible, fileSystem);
  const sha256 = await digestOf(bytes);
  const version = `"${sha256}"`;
  if (options.ifMatch !== undefined && options.ifMatch !== version) return { status: 412, version, sha256 };
  if (options.range === undefined) {
    return {
      status: 200,
      bytes,
      totalBytes: bytes.byteLength,
      start: 0,
      end: bytes.byteLength - 1,
      version,
      sha256,
    };
  }
  const parsed = parseByteRange(options.range, bytes.byteLength);
  if (parsed === undefined) return { status: 416, totalBytes: bytes.byteLength, version, sha256 };
  return {
    status: 206,
    bytes: bytes.subarray(parsed.start, Math.max(parsed.start, parsed.end + 1)),
    totalBytes: bytes.byteLength,
    start: parsed.start,
    end: parsed.end,
    version,
    sha256,
  };
}

export async function readDocument(
  cwd: string | undefined,
  requestedPath: unknown,
  sessionId?: string,
  environment?: Readonly<Record<string, string | undefined>>,
  workflowVisible?: ArtifactWorkflowVisibility,
  fileSystem?: FileSystem,
  spaceContext?: AuthorSpaceResolutionContext,
): Promise<Uint8Array> {
  return await readSource(
    await resolveDocument(cwd, requestedPath, sessionId, environment, fileSystem, spaceContext),
    workflowVisible,
    fileSystem,
  );
}
