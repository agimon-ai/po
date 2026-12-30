import type { PoGuardedFileHandle, PoGuardedFiles } from '@agimon-ai/po-contract';

/**
 * Opens a regular inode through the host's guarded files without following a final symlink. Hosts without a
 * local disk publish no guarded files and refuse. The caller must close the handle.
 */
export async function openGuardedFile(
  files: PoGuardedFiles | undefined,
  filePath: string,
  options: { write?: boolean; root?: string } = {},
): Promise<PoGuardedFileHandle> {
  if (files === undefined) throw new Error('Guarded file access is not supported on this host.');
  return await files.open(filePath, options);
}
