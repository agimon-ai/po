import { getOrThrow, type FileSystem } from '@agimon-ai/po-agent/env';
import { BACKGROUND_CONTEXT, type Context } from '@agimon-ai/po-contract/context';
import type { Path } from 'effect';

import { FileTooLargeError } from '../../dataTypes/platformFileErrors';

export {
  memoryDiagnosticAttributes,
  recordBoundedRead,
  recordRipgrepOutput,
  recordTranscriptProjection,
} from './diagnostics';

/** Bounds allocation even when a file grows between stat and read. */
export async function readBoundedFile(
  fs: FileSystem,
  filePath: string,
  maxBytes: number,
  context: Context,
): Promise<Uint8Array> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new RangeError('Invalid read limit.');
  const reader = getOrThrow(await fs.openBinaryReader(filePath, {}, context));
  try {
    const info = getOrThrow(await reader.info(context));
    if (info.size > maxBytes) throw new FileTooLargeError({ filePath, maxBytes });
    const data = getOrThrow(await reader.read(0, info.size, context));
    const after = getOrThrow(await reader.info(context));
    if (after.size > maxBytes) throw new FileTooLargeError({ filePath, maxBytes });
    if (data.length !== info.size || after.size !== info.size || after.mtimeMs !== info.mtimeMs)
      throw new Error(`File changed during access: ${filePath}`);
    return data;
  } finally {
    await reader.close(BACKGROUND_CONTEXT);
  }
}

/** File text, or undefined when the file does not exist. Every other failure throws. */
export async function readTextIfExists(
  fs: FileSystem,
  filePath: string,
  context: Context,
): Promise<string | undefined> {
  const result = await fs.readTextFile(filePath, context);
  if (!result.ok && result.error.code === 'not_found') return undefined;
  return getOrThrow(result);
}

export async function pathExists(fs: FileSystem, filePath: string, context: Context): Promise<boolean> {
  return getOrThrow(await fs.exists(filePath, context));
}

/** Removes a file or directory tree; a missing path is not an error. */
export async function removePath(fs: FileSystem, filePath: string, context: Context): Promise<void> {
  getOrThrow(await fs.remove(filePath, { recursive: true, force: true }, context));
}

/**
 * Writes through a uniquely named temporary file beside the target, then renames it into
 * place, so a reader never sees a torn file. A failed write removes its temporary file.
 * Callers that read-modify-write the same target serialise through `serialRunner.forKey`.
 */
export async function writeFileAtomic(
  fs: FileSystem,
  filePath: string,
  content: string | Uint8Array,
  context: Context,
  path: Pick<Path.Path, 'dirname'>,
): Promise<void> {
  getOrThrow(await fs.createDir(path.dirname(filePath), { recursive: true }, context));
  const temporaryPath = `${filePath}.${crypto.randomUUID()}.tmp`;
  const written = await fs.writeFile(temporaryPath, content, context);
  const renamed = written.ok ? await fs.renameFile(temporaryPath, filePath, context) : written;
  if (!renamed.ok) {
    await fs.remove(temporaryPath, { force: true }, context);
    getOrThrow(renamed);
  }
}

/** Only inspect siblings after a confirmed miss. Never read alternative contents or follow links. */
export async function suggestLookupPaths(
  fs: FileSystem,
  target: string,
  kind: 'file' | 'directory' | 'either',
  context: Context,
  path: Pick<Path.Path, 'dirname' | 'join' | 'basename'>,
): Promise<string> {
  const parent = path.dirname(target);
  const requested = path.basename(target).toLowerCase();
  const suggestions: string[] = [];
  try {
    const entries = await fs.listDir(parent, context);
    if (!entries.ok) return '';
    let probes = 0;
    for (const entry of entries.value) {
      if (entry.name === '.' || entry.name === '..' || entry.name.includes('/') || entry.name.includes('\\')) continue;
      if (entry.kind === 'symlink' || (kind !== 'either' && kind !== entry.kind)) continue;
      if (entry.name.startsWith('.') && !requested.startsWith('.')) continue;
      const name = entry.name.toLowerCase();
      if (!name.startsWith(requested.slice(0, 3)) && !name.endsWith(requested.slice(-5))) continue;
      if (++probes > 12) break;
      const candidate = path.join(parent, entry.name);
      if (candidate === target || path.basename(candidate) !== entry.name) continue;
      if (entry.kind === 'directory') {
        if (!(await fs.listDir(candidate, context)).ok) continue;
      } else {
        const opened = await fs.openBinaryReader(candidate, { noFollow: true }, context);
        if (!opened.ok) continue;
        await opened.value.close(BACKGROUND_CONTEXT);
      }
      suggestions.push(JSON.stringify(candidate));
      if (suggestions.length === 3) break;
    }
  } catch {
    // Optional diagnostics must not replace the original error.
    return '';
  }
  return suggestions.length ? ' Did you mean: ' + suggestions.join(', ') + '?' : '';
}
