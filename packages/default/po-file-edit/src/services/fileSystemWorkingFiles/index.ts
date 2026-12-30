import {
  BACKGROUND_CONTEXT,
  fileMutationRunner,
  getOrThrow,
  type FileError,
  type FileSystem,
} from '@agimon-ai/po-core/platform';
import type { Path } from 'effect';

import type { FileEditsWorkingView } from '../../types/fileEditsApi';
import type { RemoveOutcome, SaveOutcome, SaveRequest, WorkingFilesPort } from '../../types/workingFiles';
import { hashOf, isInside, MAX_WORKING_BYTES, unavailable, workingViewOf } from '../fileEditsViews';

/**
 * The routes' file operations over the file system the host gave the session.
 *
 * What a request may do is decided by the routes and is the same everywhere.
 * This is only how a file is read and changed safely: a read pins the file it
 * checked by the handle it opened, and a write or delete is serialised per
 * target and checks again, against the link-resolved path, right before it acts.
 *
 * A `FileSystem` has no writable handle, so a save cannot pin the descriptor the
 * way Node does. It narrows the window instead, by writing to the resolved
 * target only after the same file, the same path and the same root were
 * confirmed under the per-target queue every cooperating writer shares.
 */

const CANNOT_READ = 'the file no longer exists or cannot be safely read';
const PATH_CHANGED = 'the file path changed or leaves its readable directory';
const NOT_REGULAR = 'the file is not a regular file';

/** Opening these means the path names something other than a regular file. */
const NOT_A_FILE: ReadonlySet<FileError['code']> = new Set(['is_directory', 'invalid']);

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The same containment check after links are followed. A path that does not
 * exist yet resolves to nothing, and there is nothing to hand out, so it
 * passes and the read reports it missing.
 */
async function isRealPathInside(path: Path.Path, files: FileSystem, root: string, candidate: string): Promise<boolean> {
  const realRoot = await files.canonicalPath(root, BACKGROUND_CONTEXT);
  if (!realRoot.ok) return realRoot.error.code === 'not_found';
  const real = await files.canonicalPath(candidate, BACKGROUND_CONTEXT);
  if (!real.ok) return real.error.code === 'not_found';
  return isInside(path, realRoot.value, real.value);
}

async function isInsideRoot(path: Path.Path, files: FileSystem, root: string, filePath: string): Promise<boolean> {
  return isInside(path, root, filePath) && (await isRealPathInside(path, files, root, filePath));
}

/** Reads the file as the source view will show it, or says why it cannot. */
async function readWorking(
  path: Path.Path,
  files: FileSystem,
  filePath: string,
  allowedRoot?: string,
): Promise<FileEditsWorkingView> {
  // Stands in for the guard Node's open applies: a link out of the root is refused before anything is opened.
  if (allowedRoot !== undefined && !(await isRealPathInside(path, files, allowedRoot, filePath))) {
    return unavailable(CANNOT_READ);
  }
  const opened = await files.openBinaryReader(filePath, {}, BACKGROUND_CONTEXT);
  if (!opened.ok) return unavailable(NOT_A_FILE.has(opened.error.code) ? NOT_REGULAR : CANNOT_READ);
  const reader = opened.value;
  try {
    // The opened file's own metadata, against what the path names now: a swap between the two shows as a mismatch.
    const pinned = await reader.info(BACKGROUND_CONTEXT);
    const named = await files.fileInfo(filePath, BACKGROUND_CONTEXT);
    if (!pinned.ok || !named.ok) return unavailable(CANNOT_READ);
    if (
      named.value.kind !== 'file' ||
      named.value.size !== pinned.value.size ||
      named.value.mtimeMs !== pinned.value.mtimeMs ||
      (allowedRoot !== undefined && !(await isRealPathInside(path, files, allowedRoot, filePath)))
    ) {
      return unavailable(PATH_CHANGED);
    }
    // One byte past the cap detects a file that is too large, or that grew after it was measured.
    const raw = await reader.read(0, MAX_WORKING_BYTES + 1, BACKGROUND_CONTEXT);
    return raw.ok ? workingViewOf(raw.value) : unavailable(CANNOT_READ);
  } finally {
    await reader.close(BACKGROUND_CONTEXT);
  }
}

export class FileSystemWorkingFiles implements WorkingFilesPort {
  constructor(
    private readonly path: Path.Path,
    private readonly files: FileSystem,
  ) {}

  readWorking(filePath: string, allowedRoot?: string): Promise<FileEditsWorkingView> {
    return readWorking(this.path, this.files, filePath, allowedRoot);
  }

  isRealPathInside(root: string, candidate: string): Promise<boolean> {
    return isRealPathInside(this.path, this.files, root, candidate);
  }

  async save({ filePath, root, content, expectedHash }: SaveRequest): Promise<SaveOutcome> {
    const canonical = getOrThrow(await this.files.canonicalPath(filePath, BACKGROUND_CONTEXT));
    return fileMutationRunner.forKey(canonical)(async (): Promise<SaveOutcome> => {
      const current = await readWorking(this.path, this.files, filePath, root);
      if (current.unavailable) return { status: 'unreadable', reason: current.reason ?? 'The file cannot be read.' };
      if (current.hash !== expectedHash) return { status: 'stale', hash: current.hash };
      const named = await this.files.fileInfo(filePath, BACKGROUND_CONTEXT);
      const resolved = await this.files.canonicalPath(filePath, BACKGROUND_CONTEXT);
      if (
        !named.ok ||
        named.value.kind !== 'file' ||
        !resolved.ok ||
        resolved.value !== canonical ||
        !(await isInsideRoot(this.path, this.files, root, filePath))
      ) {
        return { status: 'moved' };
      }
      // The resolved target, never the requested name: a link swapped in now cannot redirect the write.
      getOrThrow(await this.files.writeFile(canonical, content, BACKGROUND_CONTEXT));
      return { status: 'saved', hash: hashOf(content) };
    });
  }

  async remove(filePath: string, root: string): Promise<RemoveOutcome> {
    // A dangling link still needs unlinking. There is no target save to coordinate with.
    const resolved = await this.files.canonicalPath(filePath, BACKGROUND_CONTEXT);
    if (!resolved.ok && resolved.error.code !== 'not_found')
      return { status: 'failed', reason: describe(resolved.error) };
    return fileMutationRunner.forKey(resolved.ok ? resolved.value : filePath)(async (): Promise<RemoveOutcome> => {
      if (!(await isInsideRoot(this.path, this.files, root, filePath))) return { status: 'outside' };
      // Already gone is the outcome the caller wanted, so `force` makes it a success, not a failure.
      const removed = await this.files.remove(filePath, { force: true }, BACKGROUND_CONTEXT);
      return removed.ok ? { status: 'removed' } : { status: 'failed', reason: describe(removed.error) };
    });
  }
}
