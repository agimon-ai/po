import {
  BACKGROUND_CONTEXT,
  fileMutationRunner,
  getOrThrow,
  openGuardedFile,
  type FileSystem,
  type PoGuardedFileHandle,
  type PoGuardedFiles,
} from '@agimon-ai/po-core/platform';
import type { Path } from 'effect';

import type { FileEditsWorkingView } from '../../types/fileEditsApi';
import type { RemoveOutcome, SaveOutcome, SaveRequest, WorkingFilesPort } from '../../types/workingFiles';
import { hashOf, isInside, MAX_WORKING_BYTES, unavailable, workingViewOf } from '../fileEditsViews';

/**
 * The routes' file operations over local guarded files.
 *
 * A link or a rename can swap what a path names between two checks, so every
 * read and write pins the file it checked by its open descriptor instead of by
 * its name.
 */

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The same containment check after symlinks are followed. A path that does not
 * exist yet resolves to nothing, and there is nothing to hand out, so it
 * passes and the read below reports it missing.
 */
async function isRealPathInside(path: Path.Path, files: FileSystem, root: string, candidate: string): Promise<boolean> {
  const realRoot = await files.canonicalPath(root, BACKGROUND_CONTEXT);
  if (!realRoot.ok) return realRoot.error.code === 'not_found';
  const real = await files.canonicalPath(candidate, BACKGROUND_CONTEXT);
  if (!real.ok) return real.error.code === 'not_found';
  return isInside(path, realRoot.value, real.value);
}

/**
 * Re-opens `filePath` through the guarded driver to verify that the pathname
 * still names the same regular inode as `opened` without following a symlink.
 */
async function matchesOpenedInode(
  guardedFiles: PoGuardedFiles | undefined,
  opened: Awaited<ReturnType<PoGuardedFileHandle['stat']>>,
  filePath: string,
  allowedRoot: string | undefined,
  requireSingleLink = false,
): Promise<boolean> {
  let probe: PoGuardedFileHandle | undefined;
  try {
    probe = await openGuardedFile(guardedFiles, filePath, { root: allowedRoot });
    const named = await probe.stat();
    if (!named.isFile() || opened.dev !== named.dev || opened.ino !== named.ino) return false;
    if (requireSingleLink && named.nlink !== 1) return false;
    return true;
  } catch {
    return false;
  } finally {
    await probe?.close();
  }
}

/** Reads the file as the source view will show it, or says why it cannot. */
async function readWorking(
  path: Path.Path,
  files: FileSystem,
  guardedFiles: PoGuardedFiles | undefined,
  filePath: string,
  opened?: PoGuardedFileHandle,
  allowedRoot?: string,
): Promise<FileEditsWorkingView> {
  let handle = opened;
  let raw: Uint8Array;
  try {
    handle ??= await openGuardedFile(guardedFiles, filePath, { root: allowedRoot });
    const stats = await handle.stat();
    if (!stats.isFile()) return unavailable('the file is not a regular file');
    if (
      !(await matchesOpenedInode(guardedFiles, stats, filePath, allowedRoot)) ||
      (allowedRoot !== undefined && !(await isRealPathInside(path, files, allowedRoot, filePath)))
    ) {
      return unavailable('the file path changed or leaves its readable directory');
    }
    // The extra byte detects growth after stat without an unbounded readFile allocation.
    raw = new Uint8Array(MAX_WORKING_BYTES + 1);
    if (stats.size <= MAX_WORKING_BYTES) {
      let offset = 0;
      while (offset < raw.length) {
        const { bytesRead } = await handle.read(raw, offset, raw.length - offset, offset);
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
      raw = raw.subarray(0, offset);
    }
  } catch {
    return unavailable('the file no longer exists or cannot be safely read');
  } finally {
    if (opened === undefined) await handle?.close();
  }
  return workingViewOf(raw);
}

async function isInsideRoot(path: Path.Path, files: FileSystem, root: string, filePath: string): Promise<boolean> {
  return isInside(path, root, filePath) && (await isRealPathInside(path, files, root, filePath));
}

export class NodeWorkingFiles implements WorkingFilesPort {
  constructor(
    private readonly path: Path.Path,
    private readonly files: FileSystem,
    private readonly guardedFiles: PoGuardedFiles | undefined,
  ) {}

  readWorking(filePath: string, allowedRoot?: string): Promise<FileEditsWorkingView> {
    return readWorking(this.path, this.files, this.guardedFiles, filePath, undefined, allowedRoot);
  }

  isRealPathInside(root: string, candidate: string): Promise<boolean> {
    return isRealPathInside(this.path, this.files, root, candidate);
  }

  async save({ filePath, root, content, expectedHash }: SaveRequest): Promise<SaveOutcome> {
    const canonical = getOrThrow(await this.files.canonicalPath(filePath, BACKGROUND_CONTEXT));
    return fileMutationRunner.forKey(canonical)(async (): Promise<SaveOutcome> => {
      const handle = await openGuardedFile(this.guardedFiles, filePath, { write: true, root });
      try {
        const currentCanonical = await this.files.canonicalPath(filePath, BACKGROUND_CONTEXT);
        if (!currentCanonical.ok || currentCanonical.value !== canonical) return { status: 'moved' };
        const current = await readWorking(this.path, this.files, this.guardedFiles, filePath, handle, root);
        if (current.unavailable) return { status: 'unreadable', reason: current.reason ?? 'The file cannot be read.' };
        if (current.hash !== expectedHash) return { status: 'stale', hash: current.hash };
        const opened = await handle.stat();
        const afterCanonical = await this.files.canonicalPath(filePath, BACKGROUND_CONTEXT);
        if (
          !opened.isFile() ||
          opened.nlink !== 1 ||
          !(await matchesOpenedInode(this.guardedFiles, opened, filePath, root, true)) ||
          !afterCanonical.ok ||
          afterCanonical.value !== canonical ||
          !(await isInsideRoot(this.path, this.files, root, filePath))
        ) {
          return { status: 'moved' };
        }
        // Keep the descriptor used for the comparison. Never reopen the checked path for writing.
        await handle.writeFile(content, 'utf8');
        await handle.truncate(new TextEncoder().encode(content).byteLength);
        return { status: 'saved', hash: hashOf(content) };
      } finally {
        await handle.close();
      }
    });
  }

  async remove(filePath: string, root: string): Promise<RemoveOutcome> {
    try {
      const resolved = await this.files.canonicalPath(filePath, BACKGROUND_CONTEXT);
      let canonical: string;
      if (resolved.ok) {
        canonical = resolved.value;
      } else if (resolved.error.code === 'not_found') {
        // A dangling link still needs unlinking. There is no target save to coordinate with.
        canonical = filePath;
      } else {
        throw new Error('The file path cannot be resolved.', { cause: resolved.error });
      }
      return await fileMutationRunner.forKey(canonical)(async (): Promise<RemoveOutcome> => {
        if (!(await isInsideRoot(this.path, this.files, root, filePath))) return { status: 'outside' };
        const removed = await this.files.remove(filePath, { force: false }, BACKGROUND_CONTEXT);
        if (!removed.ok && removed.error.code !== 'not_found') {
          return { status: 'failed', reason: describe(removed.error) };
        }
        return { status: 'removed' };
      });
    } catch (error) {
      return { status: 'failed', reason: describe(error) };
    }
  }
}
