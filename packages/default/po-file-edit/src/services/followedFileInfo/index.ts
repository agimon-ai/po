import { BACKGROUND_CONTEXT, type FileError, type FileSystem, type Result } from '@agimon-ai/po-core/platform';

/** What the host's file system reports about one path. */
export type FollowedFileInfo = Extract<Awaited<ReturnType<FileSystem['fileInfo']>>, { ok: true }>['value'];

/**
 * File metadata that follows symbolic links, as a stat call does.
 *
 * `FileSystem.fileInfo` describes a link as a link. The Node adapters this
 * package grew from all used `stat`, so a link to a file counted as that file
 * and a link to a directory as a directory. Asking through here keeps every
 * host answering the same, and the failure stays a real one: a dangling link
 * is not found, a path through a file is not a directory.
 */
export async function followedFileInfo(
  files: FileSystem,
  filePath: string,
): Promise<Result<FollowedFileInfo, FileError>> {
  const named = await files.fileInfo(filePath, BACKGROUND_CONTEXT);
  if (!named.ok || named.value.kind !== 'symlink') return named;
  const target = await files.canonicalPath(filePath, BACKGROUND_CONTEXT);
  return target.ok ? files.fileInfo(target.value, BACKGROUND_CONTEXT) : target;
}
