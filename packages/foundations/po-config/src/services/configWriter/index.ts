import { getOrThrow, readTextIfExists, writeFileAtomic, type FileSystem } from '@agimon-ai/po-core/platform';

import { PoConfigConflictError } from '../../dataTypes/configErrors';
import { createDirectoryWithMode } from '../atomicJson';
import { layerFromText } from '../config/core';
import { applyPoConfigEdits, configWrites, modesForScope, type PoConfigEdit, type WritePoConfigOptions } from './core';

type IoContext = Parameters<FileSystem['readTextFile']>[1];

/**
 * Applies every edit as one document mutation over a FileSystem, before any sidecar callback. Concurrent calls for one file in this process are
 * queued, so each reads what the previous one wrote.
 */
export async function writePoConfigValuesAsync(
  fs: FileSystem,
  filePath: string,
  edits: readonly PoConfigEdit[],
  context: IoContext,
  options: WritePoConfigOptions,
  afterWrite?: (output: string) => Promise<void>,
): Promise<void> {
  const path = options.path;
  if (edits.length === 0) return;
  await configWrites.forKey(path.resolve(filePath))(async () => {
    const text = await readTextIfExists(fs, filePath, context);
    if (options.expectedHash !== undefined) {
      const hash = layerFromText(filePath, text).hash;
      if (hash !== options.expectedHash) throw new PoConfigConflictError({ filePath, hash });
    }
    const output = applyPoConfigEdits(text ?? '', filePath, edits, options);
    const modes = modesForScope(options.scope ?? 'host');
    await createDirectoryWithMode(path, fs, path.dirname(filePath), modes.directory, context);
    await writeFileAtomic(fs, filePath, output, context, path);
    if (fs.setMode) getOrThrow(await fs.setMode(filePath, modes.file, context));
    // Publish dependent sidecars under the same per-file queue, bound to these exact bytes.
    await afterWrite?.(output);
  });
}

export async function setPoConfigValueAsync(
  fs: FileSystem,
  filePath: string,
  keyPath: readonly string[],
  value: string,
  context: IoContext,
  options: WritePoConfigOptions,
): Promise<void> {
  await writePoConfigValuesAsync(fs, filePath, [{ keyPath, value }], context, options);
}

export async function unsetPoConfigValueAsync(
  fs: FileSystem,
  filePath: string,
  keyPath: readonly string[],
  context: IoContext,
  options: WritePoConfigOptions,
): Promise<void> {
  await writePoConfigValuesAsync(fs, filePath, [{ keyPath }], context, options);
}

export type { PoConfigEdit, PoConfigScope, WritePoConfigOptions } from './core';
