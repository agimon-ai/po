import type { PoOpenedRegisteredFile } from '@agimon-ai/po-core/packageApi';
import { BACKGROUND_CONTEXT, type FileSystem } from '@agimon-ai/po-core/platform';

import { ArtifactAccessError } from '../../dataTypes/artifactAccessErrors';
import type {
  ArtifactItem,
  ArtifactReadOptions,
  ArtifactSnapshot,
  ArtifactWorkflowVisibility,
} from '../../types/artifacts';
import type { ArtifactPath } from './artifactPaths';
import {
  artifactMimeType,
  artifactRoot,
  artifactSegments,
  validateArtifactRead,
  workflowHidden,
} from './artifactPaths';

export { artifactMimeType, artifactRoot, hostArtifactRoot, isArtifactAccessError } from './artifactPaths';
export { resolveWorkspaceArtifactRoot } from './customRoot';
export { validateArtifactParent } from './artifactPaths';

export type ArtifactFilesCapability = FileSystem | NonNullable<FileSystem['artifactFiles']>;
export interface ArtifactFileStat {
  isDirectory(): boolean;
  isFile(): boolean;
  isSymbolicLink(): boolean;
  readonly dev: number;
  readonly ino: number;
  readonly size: number;
  readonly mtimeMs: number;
  readonly ctimeMs: number;
}
export interface ArtifactFileHandle {
  stat(): Promise<ArtifactFileStat>;
  read(buffer: Uint8Array, offset: number, length: number, position: number): Promise<{ readonly bytesRead: number }>;
  toWebStream?(start: number, end: number): ReadableStream<Uint8Array>;
  close(): Promise<void>;
}
/** The edge build does not maintain a local filesystem list cache. */
export function invalidateArtifactListCache(_path: ArtifactPath, _root?: string): void {}

/** The edge build has no session temp folder to bound. */
export async function trimTemporaryFiles(
  _path: ArtifactPath,
  _root: string,
  _sessionId: string,
  _options: {
    now?: number;
    maxAgeMs?: number;
    keep?: number;
    max?: number;
    signal?: AbortSignal;
    fs?: ArtifactFilesCapability;
  } = {},
): Promise<number> {
  return 0;
}

const UNAVAILABLE = 'Artifacts are unavailable on this host.';
/** A copy still being written: promoters write `.<name>.tmp` and rename it into place. */
const IN_FLIGHT_COPY = /^\..+\.tmp$/u;
const DOWNLOAD_CHUNK_BYTES = 1024 * 1024;

interface FileFailure {
  readonly nativeCode?: string;
  readonly code: string;
  readonly message: string;
}

/** What `openArtifact` hands back in place of Node's file handle: reads, the opened metadata, and a close. */
interface ArtifactHandle {
  read(offset: number, length: number): Promise<Uint8Array>;
  stat(): Promise<ArtifactStat>;
  close(): Promise<void>;
}

/** The members of Node's `Stats` the artifact readers use. A virtual file has no device or inode. */
interface ArtifactStat {
  readonly versionToken?: string;
  readonly size: number;
  readonly mtimeMs: number;
  readonly ctimeMs: number;
  readonly dev: number;
  readonly ino: number;
}

/**
 * This host has no local disk: artifact folders live in the session's `po/fs`, which the caller passes in. Without one
 * every call answers 404, which callers that create the folder read as "no artifacts here".
 */
function isFileSystem(value: ArtifactFilesCapability | undefined): value is FileSystem {
  return (
    typeof value === 'object' &&
    value !== null &&
    'openBinaryReader' in value &&
    'listDir' in value &&
    'createDir' in value
  );
}

function optionalFileSystem(fs: ArtifactFilesCapability | undefined): FileSystem | undefined {
  return isFileSystem(fs) ? fs : undefined;
}

function required(fs: ArtifactFilesCapability | undefined): FileSystem {
  const files = optionalFileSystem(fs);
  if (!files) throw new ArtifactAccessError({ message: UNAVAILABLE, status: 404 });
  return files;
}

function accessError(error: FileFailure, action: string): ArtifactAccessError {
  if (error.nativeCode === 'ESTALE')
    return new ArtifactAccessError({ message: 'The artifact changed during download.', status: 412 });
  if (error.code === 'not_found' || error.code === 'not_directory')
    return new ArtifactAccessError({ message: 'The artifact no longer exists.', status: 404 });
  return new ArtifactAccessError({ message: `The artifact cannot be ${action}: ${error.message}`, status: 403 });
}

/**
 * Only the session's own tools and API write to its file system, and each already republishes the list. A timer here
 * would keep the host's session object awake and pay for a bucket listing every tick.
 */
export const ARTIFACTS_CHANGE_OUTSIDE_SESSION = false;

export function artifactFileSystemAvailable(fs?: ArtifactFilesCapability): boolean {
  return optionalFileSystem(fs) !== undefined;
}

export async function ensureArtifactRoot(
  _path: ArtifactPath,
  root: string,
  fs?: ArtifactFilesCapability,
): Promise<void> {
  const made = await required(fs).createDir(root, { recursive: true }, BACKGROUND_CONTEXT);
  if (!made.ok) throw accessError(made.error, 'created');
}

/** One guarded open shared by metadata, text and byte reads. The caller closes the handle. */
export async function openArtifact(
  path: ArtifactPath,
  root: string,
  requested: string | undefined,
  workflowVisible?: ArtifactWorkflowVisibility,
  fs?: ArtifactFilesCapability,
  _options?: ArtifactReadOptions,
) {
  validateArtifactRead(requested, workflowVisible);
  const opened = await required(fs).openBinaryReader(path.join(root, requested!), undefined, BACKGROUND_CONTEXT);
  if (!opened.ok)
    throw opened.error.code === 'is_directory'
      ? new ArtifactAccessError({ message: 'The artifact is not a regular file.', status: 404 })
      : accessError(opened.error, 'read');
  const reader = opened.value;
  const info = await reader.info(BACKGROUND_CONTEXT);
  if (!info.ok) {
    await reader.close(BACKGROUND_CONTEXT);
    throw accessError(info.error, 'read');
  }
  const stat: ArtifactStat = {
    ...('versionToken' in info.value &&
      typeof info.value.versionToken === 'string' && { versionToken: info.value.versionToken }),
    size: info.value.size,
    mtimeMs: info.value.mtimeMs,
    ctimeMs: info.value.mtimeMs,
    dev: 0,
    ino: 0,
  };
  const handle: ArtifactHandle = {
    async read(offset, length) {
      const bytes = await reader.read(offset, length, BACKGROUND_CONTEXT);
      if (!bytes.ok) throw accessError(bytes.error, 'read');
      return bytes.value;
    },
    stat: async () => stat,
    close: () => reader.close(BACKGROUND_CONTEXT),
  };
  return { handle, stat, path: requested!, mimeType: artifactMimeType(path, requested!) };
}

export async function readArtifactBytes(
  handle: ArtifactHandle | undefined,
  size: number,
  offset = 0,
): Promise<Uint8Array> {
  if (!handle) throw new ArtifactAccessError({ message: UNAVAILABLE, status: 404 });
  return handle.read(offset, size);
}

/** Writes text or bytes, skipping identical text so modification times stay stable. */
export async function writeArtifactText(
  path: ArtifactPath,
  root: string,
  requested: string,
  text: string | Uint8Array,
  fs?: ArtifactFilesCapability,
): Promise<void> {
  artifactSegments(requested);
  const files = required(fs);
  const location = path.join(root, requested);
  const made = await files.createDir(path.dirname(location), { recursive: true }, BACKGROUND_CONTEXT);
  if (!made.ok) throw accessError(made.error, 'written');
  if (typeof text === 'string') {
    const current = await files.readTextFile(location, BACKGROUND_CONTEXT);
    if (current.ok && current.value === text) return;
  }
  const written = await files.writeFile(location, text, BACKGROUND_CONTEXT);
  if (!written.ok) throw accessError(written.error, 'written');
}

export interface CreateArtifactTextOptions {
  readonly mode?: number;
  readonly dirMode?: number;
  readonly createRoot?: boolean;
}

/**
 * Create a new artifact without replacing an existing destination: writes a unique
 * temporary file and publishes through the provider's atomic no-replace rename, or
 * uses single-transaction `createFileExclusiveUnderRoot` when `createRoot: false`.
 */
export async function createArtifactText(
  path: ArtifactPath,
  root: string,
  requested: string,
  text: string | Uint8Array,
  fs?: ArtifactFilesCapability,
  options?: CreateArtifactTextOptions,
): Promise<void> {
  const segments = artifactSegments(requested);
  const createRoot = options?.createRoot ?? true;
  if (!createRoot) {
    const files = optionalFileSystem(fs);
    if (
      !files ||
      !('createFileExclusiveUnderRoot' in files) ||
      typeof files.createFileExclusiveUnderRoot !== 'function'
    ) {
      throw new ArtifactAccessError({
        message: 'Exclusive confined creation is unavailable on this host.',
        status: 503,
      });
    }
    const createFileExclusiveUnderRoot = files.createFileExclusiveUnderRoot as (
      rootPath: string,
      relativePath: string,
      content: string | Uint8Array,
      context: typeof BACKGROUND_CONTEXT,
    ) => Promise<{ ok: true; value: boolean } | { ok: false; error: FileFailure }>;
    const created = await createFileExclusiveUnderRoot.call(files, root, requested, text, BACKGROUND_CONTEXT);
    if (!created.ok) {
      if (created.error.code === 'not_directory') {
        throw new ArtifactAccessError({ message: 'The root or an ancestor path is not a directory.', status: 403 });
      }
      throw accessError(created.error, 'created');
    }
    if (!created.value) {
      throw new ArtifactAccessError({
        message: 'Artifacts already has a file with this name. Rename one first.',
        status: 409,
      });
    }
    return;
  }
  const files = required(fs);
  const location = path.join(root, requested);
  if (!('renameFileExclusive' in files) || typeof files.renameFileExclusive !== 'function') {
    throw new ArtifactAccessError({ message: 'Exclusive artifact creation is unavailable on this host.', status: 503 });
  }
  const renameFileExclusive = files.renameFileExclusive as (
    ...args: Parameters<FileSystem['renameFile']>
  ) => Promise<{ ok: true; value: boolean } | { ok: false; error: FileFailure }>;
  const parent = path.dirname(location);
  const made = await files.createDir(parent, { recursive: true }, BACKGROUND_CONTEXT);
  if (!made.ok) throw accessError(made.error, 'created');
  const temp = path.join(parent, `.${segments.at(-1)!}.${crypto.randomUUID()}.tmp`);
  let committed = false;
  try {
    const written = await files.writeFile(temp, text, BACKGROUND_CONTEXT);
    if (!written.ok) throw accessError(written.error, 'created');
    const published = await renameFileExclusive.call(files, temp, location, BACKGROUND_CONTEXT);
    if (!published.ok) throw accessError(published.error, 'created');
    if (!published.value)
      throw new ArtifactAccessError({
        message: 'Artifacts already has a file with this name. Rename one first.',
        status: 409,
      });
    committed = true;
  } finally {
    if (!committed) await files.remove(temp, { force: true }, BACKGROUND_CONTEXT);
  }
}

/** True if removed or already absent; false if a non-empty folder was kept. */
export async function removeArtifact(
  path: ArtifactPath,
  root: string,
  requested: string,
  fs?: ArtifactFilesCapability,
): Promise<boolean> {
  artifactSegments(requested);
  const files = required(fs);
  const location = path.join(root, requested);
  const info = await files.fileInfo(location, BACKGROUND_CONTEXT);
  if (!info.ok) {
    if (info.error.code === 'not_found' || info.error.code === 'not_directory') return true;
    throw accessError(info.error, 'removed');
  }
  if (info.value.kind === 'directory') {
    const children = await files.listDir(location, BACKGROUND_CONTEXT);
    if (!children.ok) throw accessError(children.error, 'removed');
    if (children.value.length > 0) return false;
  }
  const removed = await files.remove(location, { recursive: true, force: true }, BACKGROUND_CONTEXT);
  if (!removed.ok) throw accessError(removed.error, 'removed');
  return true;
}

/**
 * Move one file between artifact roots, keeping its relative path. It never overwrites: a file system whose stores are
 * shared (the edge bucket) writes a name that was absent only while it still is, so of two moves to one name at the
 * same instant one fails, and a destination that now exists turns that failure into the same clash.
 */
export async function moveArtifact(
  path: ArtifactPath,
  sourceRoot: string,
  targetRoot: string,
  requested: string,
  workflowVisible?: ArtifactWorkflowVisibility,
  fs?: ArtifactFilesCapability,
): Promise<{ partial?: string }> {
  validateArtifactRead(requested, workflowVisible);
  const files = required(fs);
  const source = path.join(sourceRoot, requested);
  const destination = path.join(targetRoot, requested);
  const info = await files.fileInfo(source, BACKGROUND_CONTEXT);
  if (!info.ok) throw accessError(info.error, 'moved');
  if (info.value.kind !== 'file')
    throw new ArtifactAccessError({ message: 'The artifact is not a regular file.', status: 404 });
  const taken = await files.exists(destination, BACKGROUND_CONTEXT);
  if (!taken.ok) throw accessError(taken.error, 'moved');
  if (taken.value)
    throw new ArtifactAccessError({
      message: 'Artifacts already has a file with this name. Rename one first.',
      status: 409,
    });
  const made = await files.createDir(path.dirname(destination), { recursive: true }, BACKGROUND_CONTEXT);
  if (!made.ok) throw accessError(made.error, 'moved');
  const moved = await files.renameFile(source, destination, BACKGROUND_CONTEXT);
  if (!moved.ok) {
    const lost = await files.exists(destination, BACKGROUND_CONTEXT);
    if (lost.ok && lost.value)
      throw new ArtifactAccessError({
        message: 'Artifacts already has a file with this name. Rename one first.',
        status: 409,
      });
    throw accessError(moved.error, 'moved');
  }
  return {};
}

/** The session folders beside this host's artifact folder. */
export async function listArtifactSessions(
  path: ArtifactPath,
  environment: Readonly<Record<string, string | undefined>>,
  fs?: ArtifactFilesCapability,
  homeDirectory?: string,
): Promise<readonly string[]> {
  const files = optionalFileSystem(fs);
  if (!files) return [];
  const entries = await files.listDir(
    path.dirname(artifactRoot(path, 'discovery', environment, homeDirectory)),
    BACKGROUND_CONTEXT,
  );
  if (!entries.ok) return [];
  return entries.value
    .filter((entry) => entry.kind === 'directory' && /^[a-zA-Z0-9_-]+$/u.test(entry.name))
    .map((entry) => entry.name);
}

export async function listArtifacts(
  path: ArtifactPath,
  root: string,
  workflowVisible?: ArtifactWorkflowVisibility,
  signal?: AbortSignal,
  fs?: ArtifactFilesCapability,
  _options?: ArtifactReadOptions,
): Promise<ArtifactSnapshot> {
  signal?.throwIfAborted();
  const files = optionalFileSystem(fs);
  if (!files) return { items: [], error: UNAVAILABLE };
  const items: ArtifactItem[] = [];
  const visit = async (directory: string): Promise<FileFailure | undefined> => {
    const entries = await files.listDir(directory, BACKGROUND_CONTEXT);
    if (!entries.ok) return entries.error;
    for (const entry of entries.value) {
      signal?.throwIfAborted();
      const relativePath = path.relative(root, entry.path);
      const segments = relativePath.split('/');
      if (workflowHidden(segments, entry.kind === 'directory' ? 'directory' : 'file', workflowVisible)) continue;
      if (entry.kind === 'directory') {
        const failed = await visit(entry.path);
        // A folder removed while it was listed has nothing left to show.
        if (failed && failed.code !== 'not_found') return failed;
      } else if (!IN_FLIGHT_COPY.test(entry.name))
        items.push({ path: relativePath, name: entry.name, size: entry.size, modifiedAt: entry.mtimeMs });
    }
    return undefined;
  };
  const failed = await visit(root);
  signal?.throwIfAborted();
  if (failed) return failed.code === 'not_found' ? { items: [] } : { items: [], error: failed.message };
  items.sort(
    (left, right) =>
      right.modifiedAt - left.modifiedAt || (left.path < right.path ? -1 : left.path > right.path ? 1 : 0),
  );
  return { items };
}

/** Edge hosts have no local desktop file browser. */
export async function resolveArtifactRevealPath(
  _path: ArtifactPath,
  _root: string,
  _requested: string | undefined,
  _fs?: ArtifactFilesCapability,
): Promise<string> {
  throw new ArtifactAccessError({ message: 'Artifacts cannot be revealed on this host.', status: 404 });
}

/** Bounded download opener for trusted server-side registered artifacts. */
export async function openArtifactDownload(
  path: ArtifactPath,
  root: string,
  requested: string,
  fs?: ArtifactFilesCapability,
  workflowVisible?: ArtifactWorkflowVisibility,
  maxBytes?: number,
): Promise<PoOpenedRegisteredFile> {
  const { handle, stat } = await openArtifact(path, root, requested, workflowVisible, fs);
  if (maxBytes !== undefined && stat.size > maxBytes) {
    await handle.close();
    throw new ArtifactAccessError({ message: 'This artifact is too large to share.', status: 413 });
  }
  let offset = 0;
  return {
    identity: stat.versionToken ?? [stat.size, stat.mtimeMs].join(':'),
    size: stat.size,
    close: () => handle.close(),
    stream: () =>
      new ReadableStream<Uint8Array>({
        async pull(controller) {
          const bytes =
            offset < stat.size
              ? await handle.read(offset, Math.min(DOWNLOAD_CHUNK_BYTES, stat.size - offset))
              : undefined;
          if (!bytes || bytes.byteLength === 0) {
            await handle.close();
            controller.close();
            return;
          }
          offset += bytes.byteLength;
          controller.enqueue(bytes);
        },
        cancel: () => handle.close(),
      }),
  };
}
