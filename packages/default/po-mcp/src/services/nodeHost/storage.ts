import type { PoGuardedFiles } from '@agimon-ai/po-contract';
import type { Path } from 'effect';

/** Existing parents only, pinned by identity before and after exclusive creation via host guarded files. */
export async function writeCwdFile(
  path: Path.Path,
  cwd: string,
  relative: string,
  bytes: Uint8Array,
  guardedFiles: PoGuardedFiles | undefined,
): Promise<string> {
  if (
    !relative ||
    path.isAbsolute(relative) ||
    relative.includes('\\') ||
    relative.includes('\0') ||
    relative.split('/').some((part) => !part || part === '.' || part === '..')
  )
    throw new Error('Path must be relative without traversal.');
  if (!guardedFiles?.createPrivateFileUnderExistingParent) {
    throw new Error('Session file storage is unavailable.');
  }
  return guardedFiles.createPrivateFileUnderExistingParent(cwd, relative, bytes);
}
