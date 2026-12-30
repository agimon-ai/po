import type { ArtifactWorkflowVisibility } from '@agimon-ai/po-artifact';
import { ArtifactAccessError, artifactRoot, openArtifact } from '@agimon-ai/po-artifact/artifactFiles';
import type {
  FileSystem,
  PoGuardedFiles,
  PoSpaceCaller,
  PoSpaceService,
  PoSpaceSessionTarget,
} from '@agimon-ai/po-core/platform';

import { AUTHOR_ARTIFACT_PREFIX, AUTHOR_SPACE_PREFIX } from '../../constants/author';
import { DocumentRequestError } from '../../dataTypes/DocumentRequestError';
import { authorKindForPath } from '../../types/authorKind';
import { type AuthorSourceSlice, digestOf, documentTooLarge, parseByteRange } from './common';

export type { AuthorSourceSlice };

export const AUTHOR_DOCUMENT_MAX_BYTES = 25 * 1024 * 1024;
/** Videos up to this size open and stream through bounded byte ranges of at most AUTHOR_DOCUMENT_MAX_BYTES. */
export const AUTHOR_VIDEO_MAX_BYTES = 128 * 1024 * 1024;

const SPACE_ID_PATTERN = /^[a-z][a-z0-9-]{0,39}$/u;

type DocumentPath = Parameters<typeof artifactRoot>[0];
type DocumentStat = {
  isFile(): boolean;
  readonly dev: number;
  readonly ino: number;
  readonly size: number;
  readonly mtimeMs: number;
  readonly ctimeMs: number;
};
type DocumentHandle = {
  stat(): Promise<DocumentStat>;
  read(buffer: Uint8Array, offset: number, length: number, position: number): Promise<{ readonly bytesRead: number }>;
  close(): Promise<void>;
};
// Keep the resolving host path and guarded-file services for descriptor checks without serializing them.
const sourcePath = Symbol('AuthorDocumentPath');
const sourceGuardedFiles = Symbol('AuthorDocumentGuardedFiles');
const sourceFileSystem = Symbol('AuthorDocumentFileSystem');

export interface AuthorSpaceResolutionContext {
  readonly path?: DocumentPath;
  readonly guardedFiles?: PoGuardedFiles;
  readonly space?: PoSpaceService;
  readonly requester?: PoSpaceCaller;
  readonly sessionTarget?: PoSpaceSessionTarget;
  readonly signal?: AbortSignal;
}

/**
 * Where a requested document lives. `path` is the canonical form clients use;
 * `realPath` identifies the file so two spellings share one canvas.
 */
export type AuthorDocumentSource = {
  readonly [sourcePath]?: DocumentPath;
  readonly [sourceGuardedFiles]?: PoGuardedFiles;
  readonly [sourceFileSystem]?: FileSystem;
} & (
  | { kind: 'workspace'; path: string; realPath: string; root: string }
  | { kind: 'artifact'; path: string; realPath: string; root: string; relative: string }
  | {
      kind: 'space';
      spaceId: string;
      spaceLabel: string;
      path: string;
      realPath: string;
      root: string;
      relative: string;
      writable: boolean;
    }
);

function requirePath(path: DocumentPath | undefined) {
  if (!path) throw new Error('Author requires the host Path service.');
  return path;
}

function requireGuardedFiles(guardedFiles: PoGuardedFiles | undefined): PoGuardedFiles {
  if (!guardedFiles) throw new Error('Author requires the host guarded files service.');
  return guardedFiles;
}

async function readHandleBytes(handle: DocumentHandle, size: number, offset = 0): Promise<Uint8Array> {
  const bytes = new Uint8Array(size);
  let read = 0;
  while (read < size) {
    const result = await handle.read(bytes, read, size - read, offset + read);
    if (result.bytesRead === 0) break;
    read += result.bytesRead;
  }
  return bytes.subarray(0, read);
}

function inside(path: DocumentPath, root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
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

async function resolveSpace(
  path: DocumentPath,
  requestedPath: string,
  spaceContext: AuthorSpaceResolutionContext | undefined,
): Promise<Extract<AuthorDocumentSource, { kind: 'space' }> | undefined> {
  const parsed = parseAuthorSpacePath(requestedPath);
  if (!parsed) return undefined;
  if (!spaceContext?.space)
    throw new DocumentRequestError({ message: 'Spaces are unavailable in this session.', status: 404 });
  const requester = spaceContext.requester ?? {};
  const target: PoSpaceSessionTarget = spaceContext.sessionTarget ?? {
    sessionId: '',
    starter: requester,
    audience: { visibility: 'private', sharedWithOthers: false },
  };
  const signal = spaceContext.signal ?? new AbortController().signal;
  let resolved: Awaited<ReturnType<PoSpaceService['resolveForSession']>>;
  try {
    resolved = await spaceContext.space.resolveForSession(requester, parsed.spaceId, parsed.relative, target, signal);
  } catch (error) {
    if (error instanceof ArtifactAccessError)
      throw new DocumentRequestError({ message: error.message, status: error.status });
    throw error;
  }
  if (!resolved) throw new DocumentRequestError({ message: 'This space is unavailable.', status: 404 });
  const realRoot = spaceContext.guardedFiles
    ? await spaceContext.guardedFiles.realpath(resolved.location.root).catch(() => resolved.location.root)
    : resolved.location.root;
  return {
    [sourcePath]: path,
    ...(spaceContext.guardedFiles === undefined ? {} : { [sourceGuardedFiles]: spaceContext.guardedFiles }),
    kind: 'space',
    spaceId: resolved.info.id,
    spaceLabel: resolved.info.label,
    path: `${AUTHOR_SPACE_PREFIX}${resolved.info.id}/${parsed.relative}`,
    realPath: path.join(realRoot, parsed.relative),
    root: resolved.location.root,
    relative: parsed.relative,
    writable: resolved.info.capabilities.writeFiles,
  };
}

/**
 * Author admits a path outside the workspace through the session's artifact folder or an authorized Space.
 * Use `artifact:<relative>`, `space:<id>/<relative>`, or the absolute path inside the artifact folder.
 */
async function resolveArtifact(
  path: DocumentPath,
  guardedFiles: PoGuardedFiles | undefined,
  requestedPath: string,
  sessionId: string | undefined,
  environment: Readonly<Record<string, string | undefined>> | undefined,
) {
  const prefixed = requestedPath.startsWith(AUTHOR_ARTIFACT_PREFIX);
  if (sessionId === undefined || environment === undefined) {
    if (prefixed) throw new DocumentRequestError({ message: 'Artifacts need a session.', status: 400 });
    return undefined;
  }
  const root = artifactRoot(path, sessionId, environment);
  if (prefixed) return { root, relative: requestedPath.slice(AUTHOR_ARTIFACT_PREFIX.length) };
  if (!path.isAbsolute(requestedPath)) return undefined;
  const realRoot = guardedFiles ? await guardedFiles.realpath(root).catch(() => root) : root;
  const base = [root, realRoot].find((candidate) => inside(path, candidate, requestedPath));
  if (base === undefined) return undefined;
  return { root, relative: path.relative(base, requestedPath).split(path.sep).join('/') };
}

export async function resolveDocument(
  cwd: string | undefined,
  requestedPath: unknown,
  sessionId?: string,
  environment?: Readonly<Record<string, string | undefined>>,
  fileSystem?: FileSystem,
  spaceContext?: AuthorSpaceResolutionContext,
): Promise<AuthorDocumentSource> {
  if (typeof requestedPath !== 'string' || requestedPath.length === 0 || requestedPath.includes('\0'))
    throw new Error('A relative document path is required.');
  const path = requirePath(spaceContext?.path);
  const guardedFiles = spaceContext?.guardedFiles;
  const spaceSource = await resolveSpace(path, requestedPath, spaceContext);
  if (spaceSource !== undefined)
    return fileSystem === undefined ? spaceSource : { ...spaceSource, [sourceFileSystem]: fileSystem };
  const artifact = await resolveArtifact(path, guardedFiles, requestedPath, sessionId, environment);
  if (artifact !== undefined) {
    const realRoot = guardedFiles
      ? await guardedFiles.realpath(artifact.root).catch(() => artifact.root)
      : artifact.root;
    return {
      [sourcePath]: path,
      ...(guardedFiles === undefined ? {} : { [sourceGuardedFiles]: guardedFiles }),
      ...(fileSystem === undefined ? {} : { [sourceFileSystem]: fileSystem }),
      kind: 'artifact',
      path: `${AUTHOR_ARTIFACT_PREFIX}${artifact.relative}`,
      realPath: path.join(realRoot, artifact.relative),
      ...artifact,
    };
  }
  if (path.isAbsolute(requestedPath))
    throw new Error('A relative document path, or a file in the session artifact folder, is required.');
  if (cwd === undefined)
    throw new DocumentRequestError({ message: 'Author requires the session working directory.', status: 403 });
  const workspaceFiles = requireGuardedFiles(guardedFiles);
  const root = await workspaceFiles.realpath(cwd);
  const candidate = path.resolve(root, requestedPath);
  if (candidate !== root && !candidate.startsWith(`${root}${path.sep}`))
    throw new DocumentRequestError({ message: 'Document path is outside the working directory.', status: 403 });
  const realCandidate = await workspaceFiles.realpath(candidate);
  if (realCandidate !== root && !realCandidate.startsWith(`${root}${path.sep}`)) {
    throw new DocumentRequestError({ message: 'Document path is outside the working directory.', status: 403 });
  }
  // A session may store artifacts inside its cwd. Relative spellings must not turn them into writable workspace files.
  const containedArtifact = await resolveArtifact(path, workspaceFiles, realCandidate, sessionId, environment);
  if (containedArtifact !== undefined) {
    return {
      [sourcePath]: path,
      [sourceGuardedFiles]: workspaceFiles,
      ...(fileSystem === undefined ? {} : { [sourceFileSystem]: fileSystem }),
      kind: 'artifact',
      path: `${AUTHOR_ARTIFACT_PREFIX}${containedArtifact.relative}`,
      realPath: realCandidate,
      ...containedArtifact,
    };
  }
  return {
    [sourcePath]: path,
    [sourceGuardedFiles]: workspaceFiles,
    kind: 'workspace',
    root,
    path: path.relative(root, realCandidate).split(path.sep).join('/'),
    realPath: realCandidate,
  };
}

async function openSourceHandle(
  source: AuthorDocumentSource,
  workflowVisible?: ArtifactWorkflowVisibility,
  fileSystem?: FileSystem,
): Promise<{ handle: DocumentHandle; stat: DocumentStat }> {
  const path = requirePath(source[sourcePath]);
  if (source.kind === 'artifact' || source.kind === 'space') {
    try {
      const file = await openArtifact(
        path,
        source.root,
        source.relative,
        source.kind === 'artifact' ? workflowVisible : undefined,
        fileSystem ?? source[sourceFileSystem],
        { followFileSymlinks: true },
      );
      return { handle: file.handle, stat: file.stat };
    } catch (error) {
      if (error instanceof ArtifactAccessError)
        throw new DocumentRequestError({ message: error.message, status: error.status });
      throw error;
    }
  }
  const guardedFiles = requireGuardedFiles(source[sourceGuardedFiles]);
  let handle: DocumentHandle;
  try {
    handle = await guardedFiles.open(source.realPath, { root: source.root });
  } catch (error) {
    if (error instanceof Error) {
      if (error.message === 'Guarded file access is not supported on this host.') {
        throw new DocumentRequestError({ message: 'Secure document reads require macOS or Linux.', status: 403 });
      }
      if (
        error.message === 'The file leaves its allowed directory.' ||
        error.message === 'The file changed or cannot be safely accessed.'
      ) {
        throw new DocumentRequestError({
          message: 'The document changed or is outside the working directory.',
          status: 403,
        });
      }
    }
    throw error;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw new DocumentRequestError({
        message: 'The document changed or is outside the working directory.',
        status: 403,
      });
    }
    return { handle, stat };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

export async function readSource(
  source: AuthorDocumentSource,
  workflowVisible?: ArtifactWorkflowVisibility,
  fileSystem?: FileSystem,
): Promise<Uint8Array> {
  const { handle, stat } = await openSourceHandle(source, workflowVisible, fileSystem);
  try {
    if (stat.size > AUTHOR_DOCUMENT_MAX_BYTES)
      throw documentTooLarge(`Document exceeds the ${AUTHOR_DOCUMENT_MAX_BYTES} byte preview limit.`);
    return await readHandleBytes(handle, stat.size);
  } finally {
    await handle.close();
  }
}

/** Validates and measures a source for opening; large videos stay within AUTHOR_VIDEO_MAX_BYTES without buffering. */
export async function inspectSource(
  source: AuthorDocumentSource,
  workflowVisible?: ArtifactWorkflowVisibility,
  fileSystem?: FileSystem,
): Promise<{ byteLength: number; sourceSha256?: string }> {
  const { handle, stat } = await openSourceHandle(source, workflowVisible, fileSystem);
  try {
    if (stat.size <= AUTHOR_DOCUMENT_MAX_BYTES) {
      const bytes = await readHandleBytes(handle, stat.size);
      return { byteLength: bytes.byteLength, sourceSha256: await digestOf(bytes) };
    }
    const isVideo = authorKindForPath(source.path) === 'video';
    if (isVideo && stat.size <= AUTHOR_VIDEO_MAX_BYTES) return { byteLength: stat.size };
    const limit = isVideo ? AUTHOR_VIDEO_MAX_BYTES : AUTHOR_DOCUMENT_MAX_BYTES;
    throw documentTooLarge(`Document exceeds the ${limit} byte preview limit.`);
  } finally {
    await handle.close();
  }
}

/** Reads a full document or a bounded byte range, allowing videos up to AUTHOR_VIDEO_MAX_BYTES via Range requests. */
export async function readSourceSlice(
  source: AuthorDocumentSource,
  options: { range?: string; ifMatch?: string } = {},
  workflowVisible?: ArtifactWorkflowVisibility,
  fileSystem?: FileSystem,
): Promise<AuthorSourceSlice> {
  const { handle, stat } = await openSourceHandle(source, workflowVisible, fileSystem);
  try {
    const isVideo = authorKindForPath(source.path) === 'video';
    const rangedVideo =
      stat.size > AUTHOR_DOCUMENT_MAX_BYTES &&
      isVideo &&
      stat.size <= AUTHOR_VIDEO_MAX_BYTES &&
      options.range !== undefined;
    if (stat.size > AUTHOR_DOCUMENT_MAX_BYTES && !rangedVideo) {
      const limit = isVideo && options.range !== undefined ? AUTHOR_VIDEO_MAX_BYTES : AUTHOR_DOCUMENT_MAX_BYTES;
      throw documentTooLarge(`Document exceeds the ${limit} byte preview limit.`);
    }
    if (!rangedVideo) {
      const bytes = await readHandleBytes(handle, stat.size);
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
    const version = `"${stat.dev}-${stat.ino}-${stat.size}-${stat.mtimeMs}-${stat.ctimeMs}"`;
    if (options.ifMatch !== undefined && options.ifMatch !== version) return { status: 412, version };
    const parsed = parseByteRange(options.range!, stat.size);
    if (parsed === undefined) return { status: 416, totalBytes: stat.size, version };
    const end = Math.min(parsed.end, parsed.start + AUTHOR_DOCUMENT_MAX_BYTES - 1);
    const bytes = await readHandleBytes(handle, Math.max(0, end - parsed.start + 1), parsed.start);
    const after = await handle.stat();
    if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs)
      return { status: 412, version };
    return { status: 206, bytes, totalBytes: stat.size, start: parsed.start, end, version };
  } finally {
    await handle.close();
  }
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
