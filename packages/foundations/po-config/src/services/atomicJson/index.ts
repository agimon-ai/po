import { createSerialRunner, getOrThrow, writeFileAtomic, type FileSystem } from '@agimon-ai/po-core/platform';

import type { ConfigPath } from '../../types/configPath';
import { PRIVATE_DIRECTORY_MODE, PRIVATE_FILE_MODE, serializePrivateJson } from './format';

/**
 * Private atomic JSON writes.
 *
 * Write to a uniquely named temporary file in the destination directory, then
 * rename onto the target. Rename is atomic within a filesystem, so a reader
 * sees either the previous file or the complete new one and never a partial
 * write. The temporary name carries a random UUID, so two writers of the same
 * target cannot collide on it.
 *
 * This prevents torn reads. It does NOT prevent lost updates across processes:
 * two writers doing read-modify-write still clobber each other, because the
 * rename only publishes what the caller already computed. Writes from one
 * process to one path are queued in call order.
 *
 * AVOID:
 * - Treating this as a lock
 * - Leaving the temporary file behind when the write fails
 */

type IoContext = Parameters<FileSystem['readTextFile']>[1];

const writes = createSerialRunner();

async function setMode(fs: FileSystem, filePath: string, mode: number, context: IoContext): Promise<void> {
  if (fs.setMode) getOrThrow(await fs.setMode(filePath, mode, context));
}

/**
 * Creates a directory and any missing ancestors, giving each directory it
 * creates `mode`, as `mkdir -p -m` does. Existing directories keep their mode.
 */
export async function createDirectoryWithMode(
  path: ConfigPath,
  fs: FileSystem,
  directory: string,
  mode: number,
  context: IoContext,
): Promise<void> {
  const missing: string[] = [];
  let current = path.resolve(directory);
  while (!getOrThrow(await fs.exists(current, context))) {
    missing.push(current);
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  if (missing.length === 0) return;
  getOrThrow(await fs.createDir(directory, { recursive: true }, context));
  for (const created of missing.reverse()) await setMode(fs, created, mode, context);
}

/** Writes JSON readable by its owner only, replacing the target atomically. */
export async function writePrivateAtomicJsonAsync(
  fs: FileSystem,
  filePath: string,
  value: unknown,
  context: IoContext,
  path: ConfigPath,
): Promise<void> {
  const content = serializePrivateJson(value);
  await writes.forKey(path.resolve(filePath))(async () => {
    await createDirectoryWithMode(path, fs, path.dirname(filePath), PRIVATE_DIRECTORY_MODE, context);
    await writeFileAtomic(fs, filePath, content, context, path);
    await setMode(fs, filePath, PRIVATE_FILE_MODE, context);
  });
}
