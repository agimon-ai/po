import {
  ArtifactAccessError,
  artifactRoot,
  createArtifactText,
  validateArtifactRead,
  writeArtifactText,
} from '@agimon-ai/po-artifact/artifactFiles';
import { readSource, resolveDocument } from '@agimon-ai/po-author';
import {
  BACKGROUND_CONTEXT,
  fileMutationRunner,
  type FileSystem,
  FileTooLargeError,
  PO_SESSION_TEMP_DIR,
  type PoGuardedFiles,
  readBoundedFile,
  replaceRootBoundFile,
  RootBoundReplaceError,
  withAbortSignal,
} from '@agimon-ai/po-core/platform';
import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import type { Path } from 'effect';

import { CANVAS_ARTIFACT_PREFIX, CANVAS_FILE_SUFFIX, CANVAS_TEMPORARY_PREFIX } from '../../constants/infiniteCanvas';
import { CanvasDocumentError } from '../../dataTypes/CanvasDocumentError';
import { CanvasFileError } from '../../dataTypes/CanvasFileError';
import { CANVAS_MAX_BYTES, parseCanvasText, serializeCanvasDocument } from '../../schemas/canvasDocument';
import type { CanvasFileContext, CanvasFileStatus, CanvasLocation, CanvasReadResult, CanvasWriteResult } from './type';

/** The host half of a workspace create: write `bytes` at `root/relative` only if nothing is there yet. */
export type CreateWorkspaceFile = (options: {
  path: Path.Path;
  root: string;
  relative: string;
  bytes: Uint8Array;
  fileSystem: FileSystem;
  guardedFiles?: PoGuardedFiles;
  signal?: AbortSignal;
}) => Promise<void>;

const FILE_ERROR_STATUS: Readonly<Record<string, CanvasFileStatus>> = {
  not_found: 404,
  not_directory: 404,
  is_directory: 404,
  permission_denied: 403,
  invalid: 403,
  ENOENT: 404,
  ENOTDIR: 404,
  EISDIR: 404,
  ELOOP: 403,
  EACCES: 403,
  EPERM: 403,
  EEXIST: 409,
  ENOTSUP: 403,
};

/** Normalise every refusal from the layers below into one error with a status; anything else passes through. */
export function toCanvasFileError(error: unknown): Error {
  if (error instanceof CanvasFileError) return error;
  if (error instanceof FileTooLargeError) return new CanvasFileError({ message: error.message, status: 413 });
  if (error instanceof CanvasDocumentError || error instanceof RootBoundReplaceError)
    return new CanvasFileError({ message: error.message, status: error.status });
  if (error instanceof ArtifactAccessError)
    return new CanvasFileError({ message: error.message, status: error.status === 503 ? 403 : error.status });
  // Author's DocumentRequestError is not exported; it carries the same status field.
  if (error instanceof Error && error.name === 'DocumentRequestError' && 'status' in error) {
    const status = Number(error.status);
    return new CanvasFileError({
      message: error.message,
      status: ([400, 403, 404, 409, 413] as const).find((s) => s === status) ?? 403,
    });
  }
  const code = error instanceof Error && 'code' in error ? String(error.code) : undefined;
  const status = code === undefined ? undefined : FILE_ERROR_STATUS[code];
  if (status === undefined)
    return error instanceof Error ? error : new Error('Canvas file operation failed.', { cause: error });
  const message =
    status === 404
      ? 'The canvas file does not exist.'
      : status === 409
        ? 'A canvas file already exists at this path.'
        : 'The canvas file cannot be accessed safely.';
  return new CanvasFileError({ message: message, status: status });
}

export const sha256Hex = sha256;

const contextOf = (signal?: AbortSignal) => (signal ? withAbortSignal(signal, BACKGROUND_CONTEXT) : BACKGROUND_CONTEXT);

function checkRelative(relative: string): void {
  if (!relative || relative.includes('\0') || relative.includes('\\'))
    throw new CanvasFileError({ message: 'A relative canvas path is required.', status: 400 });
  const segments = relative.split('/');
  if (relative.startsWith('/') || segments.includes('..'))
    throw new CanvasFileError({ message: 'The canvas path leaves its folder.', status: 403 });
  // `@space:` and `@artifact:` are chat mentions, not folders: never create `@space:x/` in the workspace.
  if (/^@[^/]*:/u.test(relative))
    throw new CanvasFileError({
      message: 'Mentions are not canvas paths: use artifact:<path>, temporary:<path>, or a workspace-relative path.',
      status: 400,
    });
  if (segments.some((segment) => segment === '' || segment === '.') || /^[A-Za-z][A-Za-z0-9+.-]*:/u.test(relative))
    throw new CanvasFileError({ message: 'A relative canvas path is required.', status: 400 });
}

async function canonical(fileSystem: FileSystem, location: string, signal?: AbortSignal): Promise<string | undefined> {
  const resolved = await fileSystem.canonicalPath(location, contextOf(signal));
  // A cancelled lookup is not a missing file: surface the abort instead of a 404.
  signal?.throwIfAborted();
  return resolved.ok ? resolved.value : undefined;
}

function inside(path: Path.Path, root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

/**
 * Admit a canvas path: `artifact:<rel>` in the session artifact folder, `temporary:<rel>` in the session temporary
 * folder, or a path relative to the session working directory. Absolute paths, traversal, backslashes, NUL, URLs, and
 * names without `suffix` are refused.
 */
export async function resolveCanvasLocation(
  context: CanvasFileContext,
  requested: unknown,
  suffix: string = CANVAS_FILE_SUFFIX,
): Promise<CanvasLocation> {
  if (typeof requested !== 'string' || !requested)
    throw new CanvasFileError({ message: 'A canvas path is required.', status: 400 });
  const artifactPrefixed = requested.startsWith(CANVAS_ARTIFACT_PREFIX);
  const temporaryPrefixed = !artifactPrefixed && requested.startsWith(CANVAS_TEMPORARY_PREFIX);
  const relative = artifactPrefixed
    ? requested.slice(CANVAS_ARTIFACT_PREFIX.length)
    : temporaryPrefixed
      ? requested.slice(CANVAS_TEMPORARY_PREFIX.length)
      : requested;
  checkRelative(relative);
  const name = context.path.basename(relative);
  if (!name.endsWith(suffix) || name.length === suffix.length)
    throw new CanvasFileError({
      message: `${suffix === CANVAS_FILE_SUFFIX ? 'Canvas files' : 'This file'} must end with ${suffix}.`,
      status: 400,
    });
  const { fileSystem, sessionId, environment, signal } = context;
  const temporary = environment?.[PO_SESSION_TEMP_DIR];
  if (temporaryPrefixed) {
    if (typeof temporary !== 'string' || !context.path.isAbsolute(temporary))
      throw new CanvasFileError({ message: 'Temporary files need a session temporary folder.', status: 400 });
    const tempRoot = await canonical(fileSystem, temporary, signal);
    if (tempRoot === undefined)
      throw new CanvasFileError({ message: 'The session temporary folder is unavailable.', status: 404 });
    const info = await fileSystem.fileInfo(tempRoot, contextOf(signal));
    signal?.throwIfAborted();
    if (!info.ok || info.value.kind !== 'directory')
      throw new CanvasFileError({ message: 'The session temporary folder is not a directory.', status: 403 });
    return { kind: 'temporary', root: tempRoot, relative, path: `${CANVAS_TEMPORARY_PREFIX}${relative}` };
  }
  const artifacts =
    sessionId !== undefined && environment !== undefined
      ? artifactRoot(context.path, sessionId, environment)
      : undefined;
  // A folder that does not exist yet has no other spelling; the write paths re-check it once it does.
  const artifactsRoot =
    artifacts === undefined ? undefined : ((await canonical(fileSystem, artifacts, signal)) ?? artifacts);
  if (artifactPrefixed) {
    if (artifactsRoot === undefined) throw new CanvasFileError({ message: 'Artifacts need a session.', status: 400 });
    // The same workflow privacy predicate Author's readSource applies, so a hidden workflow file is never created or
    // replaced through a canvas either.
    validateArtifactRead(relative, context.workflowVisible);
    return { kind: 'artifact', root: artifactsRoot, relative, path: `${CANVAS_ARTIFACT_PREFIX}${relative}` };
  }
  const root = await canonical(fileSystem, context.cwd, signal);
  if (root === undefined) throw new CanvasFileError({ message: 'The working directory is unavailable.', status: 404 });
  const target = context.path.join(root, relative);
  // Relative spellings must not turn artifact or temporary files into workspace files.
  if (artifactsRoot !== undefined && inside(context.path, artifactsRoot, target))
    throw new CanvasFileError({
      message: 'Use artifact:<path> for files in the session artifact folder.',
      status: 403,
    });
  if (typeof temporary === 'string' && context.path.isAbsolute(temporary)) {
    const tempRoot = await canonical(fileSystem, temporary, signal);
    if (tempRoot !== undefined && inside(context.path, tempRoot, target))
      throw new CanvasFileError({
        message: 'Use temporary:<path> for files in the session temporary folder.',
        status: 403,
      });
  }
  return { kind: 'workspace', root, relative, path: relative };
}

/**
 * Read and validate a board. Workspace and artifact boards go through Author's document admission; temporary boards
 * are read directly from the session temporary folder with the same canonical no-symlink check and size bound.
 */
export async function readCanvasFile(context: CanvasFileContext, requested: unknown): Promise<CanvasReadResult> {
  try {
    const location = await resolveCanvasLocation(context, requested);
    const target = context.path.join(location.root, location.relative);
    const { fileSystem, sessionId, environment, signal, workflowVisible } = context;
    // ponytail: this canonical pre-check leaves a TOCTOU window on Node artifact/temporary reads, because Author's
    // readSource opens artifacts with followFileSymlinks and po/fs reads by path. Switch to a no-follow open once it exists.
    const resolved = await canonical(fileSystem, target, signal);
    if (resolved === undefined) throw new CanvasFileError({ message: 'The canvas file does not exist.', status: 404 });
    if (resolved !== target) throw new CanvasFileError({ message: 'Canvas symlinks cannot be read.', status: 403 });
    let bytes: Uint8Array;
    if (location.kind === 'temporary') {
      const info = await fileSystem.fileInfo(target, contextOf(signal));
      signal?.throwIfAborted();
      if (!info.ok) throw info.error;
      if (info.value.kind !== 'file')
        throw new CanvasFileError({ message: 'The canvas file is not a regular file.', status: 404 });
      bytes = await readBoundedFile(fileSystem, target, CANVAS_MAX_BYTES, contextOf(signal));
    } else {
      const source = await resolveDocument(context.cwd, location.path, sessionId, environment, fileSystem, {
        path: context.path,
        guardedFiles: context.guardedFiles,
      });
      if (source.kind !== location.kind || source.realPath !== target)
        throw new CanvasFileError({ message: 'The canvas file changed or contains a symlink.', status: 403 });
      signal?.throwIfAborted();
      bytes = await readSource(source, workflowVisible, fileSystem);
    }
    if (bytes.byteLength > CANVAS_MAX_BYTES)
      throw new CanvasFileError({ message: `Canvas exceeds the ${CANVAS_MAX_BYTES} byte limit.`, status: 413 });
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      throw new CanvasFileError({ message: 'Canvas file is not UTF-8 text.', status: 400 });
    }
    return {
      path: location.path,
      kind: location.kind,
      document: parseCanvasText(text),
      sha256: sha256Hex(bytes),
      writable: true,
    };
  } catch (error) {
    throw toCanvasFileError(error);
  }
}

/**
 * Return a metadata revision hint for a board after applying the same path, workflow-visibility, and symlink
 * checks as `readCanvasFile`. Returns `undefined` when the filesystem does not report usable revision metadata so
 * callers fall back to a full read. Throws `CanvasFileError` with 403/404 when access is revoked or the file is gone.
 */
export async function readCanvasRevision(context: CanvasFileContext, requested: unknown): Promise<string | undefined> {
  try {
    const location = await resolveCanvasLocation(context, requested);
    const target = context.path.join(location.root, location.relative);
    const { fileSystem, signal } = context;
    const resolved = await canonical(fileSystem, target, signal);
    if (resolved === undefined) throw new CanvasFileError({ message: 'The canvas file does not exist.', status: 404 });
    if (resolved !== target) throw new CanvasFileError({ message: 'Canvas symlinks cannot be read.', status: 403 });
    if (location.kind !== 'temporary') {
      const source = await resolveDocument(
        context.cwd,
        location.path,
        context.sessionId,
        context.environment,
        fileSystem,
        { path: context.path, guardedFiles: context.guardedFiles },
      );
      if (source.kind !== location.kind || source.realPath !== target)
        throw new CanvasFileError({ message: 'The canvas file changed or contains a symlink.', status: 403 });
      signal?.throwIfAborted();
    }
    const info = await fileSystem.fileInfo(target, contextOf(signal));
    signal?.throwIfAborted();
    if (!info.ok) throw info.error;
    if (info.value.kind !== 'file')
      throw new CanvasFileError({ message: 'The canvas file is not a regular file.', status: 404 });
    const { size, mtimeMs } = info.value;
    if (!Number.isFinite(size) || size < 0 || !Number.isFinite(mtimeMs) || mtimeMs <= 0) return undefined;
    return `stat:${size}:${mtimeMs}`;
  } catch (error) {
    throw toCanvasFileError(error);
  }
}

/** Replace an existing board only while it still has `expectedSha256`; a board changed elsewhere answers 409. */
export async function writeCanvasFile(
  context: CanvasFileContext,
  requested: unknown,
  document: unknown,
  expectedSha256: string,
): Promise<CanvasWriteResult> {
  try {
    const location = await resolveCanvasLocation(context, requested);
    const bytes = new TextEncoder().encode(serializeCanvasDocument(document));
    const sha256 = await replaceRootBoundFile({
      path: context.path,
      root: location.root,
      relativePath: location.relative,
      bytes,
      expectedSha256,
      maxBytes: CANVAS_MAX_BYTES,
      signal: context.signal,
      guardedFiles: context.guardedFiles,
      fileSystem: context.fileSystem,
    });
    return { path: location.path, sha256 };
  } catch (error) {
    throw toCanvasFileError(error);
  }
}

async function createArtifactCanvas(context: CanvasFileContext, location: CanvasLocation, text: string): Promise<void> {
  context.signal?.throwIfAborted();
  // createArtifactText publishes without replacing across writers (linkNoClobber on Node, no-clobber renameFile on Edge).
  await createArtifactText(context.path, location.root, location.relative, text, context.fileSystem);
}

/**
 * Save an exported image at `artifact:<rel>.png` or `temporary:<rel>.png`; an existing file answers 409 unless `overwrite`.
 * ponytail: artifact and temporary folders only. Workspace saves need a no-follow replace like createWorkspaceFile; add one when asked.
 */
export async function saveArtifactPng(
  context: CanvasFileContext,
  requested: unknown,
  bytes: Uint8Array,
  overwrite: boolean,
): Promise<{ path: string; action?: 'create' | 'update' }> {
  try {
    const location = await resolveCanvasLocation(context, requested, '.png');
    if (location.kind !== 'artifact' && location.kind !== 'temporary')
      throw new CanvasFileError({
        message: 'Save exports at artifact:<path>.png or temporary:<path>.png.',
        status: 400,
      });
    const target = context.path.join(location.root, location.relative);
    return await fileMutationRunner.forKey(target)(async () => {
      const present = await context.fileSystem.exists(target, contextOf(context.signal));
      if (!present.ok) throw present.error;
      if (present.value && !overwrite)
        throw new CanvasFileError({
          message: 'A file already exists at this path; pass overwrite: true to replace it.',
          status: 409,
        });
      if (
        present.value &&
        location.kind === 'artifact' &&
        (await canonical(context.fileSystem, target, context.signal)) === target
      ) {
        const info = await context.fileSystem.fileInfo(target, contextOf(context.signal));
        if (!info.ok) throw info.error;
        if (info.value.kind === 'file' && info.value.size === bytes.length) {
          const previous = await readBoundedFile(context.fileSystem, target, bytes.length, contextOf(context.signal));
          if (previous.length === bytes.length && previous.every((byte, index) => byte === bytes[index]))
            return { path: location.path };
        }
      }
      context.signal?.throwIfAborted();
      await writeArtifactText(context.path, location.root, location.relative, bytes, context.fileSystem);
      return { path: location.path, action: present.value ? ('update' as const) : ('create' as const) };
    });
  } catch (error) {
    throw toCanvasFileError(error);
  }
}

/** Create a new board; an existing file at the path answers 409 and is never replaced. */
export async function createCanvasFileWith(
  createWorkspaceFile: CreateWorkspaceFile,
  context: CanvasFileContext,
  requested: unknown,
  document: unknown,
): Promise<CanvasWriteResult> {
  try {
    const location = await resolveCanvasLocation(context, requested);
    const text = serializeCanvasDocument(document);
    const bytes = new TextEncoder().encode(text);
    const target = context.path.join(location.root, location.relative);
    // Cooperating writers in this process queue on the same key as replaceRootBoundFile.
    await fileMutationRunner.forKey(target)(async () => {
      context.signal?.throwIfAborted();
      if (location.kind === 'artifact') await createArtifactCanvas(context, location, text);
      else
        await createWorkspaceFile({
          path: context.path,
          root: location.root,
          relative: location.relative,
          bytes,
          fileSystem: context.fileSystem,
          ...(context.guardedFiles === undefined ? {} : { guardedFiles: context.guardedFiles }),
          signal: context.signal,
        });
    });
    return { path: location.path, sha256: sha256Hex(bytes) };
  } catch (error) {
    throw toCanvasFileError(error);
  }
}
