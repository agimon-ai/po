import { createSerialRunner, getOrThrow, writeFileAtomic, type FileSystem } from '@agimon-ai/po-core/platform';

import type { ConfigPath } from '../../types/configPath';
import { globalPoConfigDirectory } from '../config';
import {
  PO_CONFIG_TEMPLATES,
  PO_DIRECTORY,
  GLOBAL_PO_SEED_FILES,
  PRIVATE_DIRECTORY_MODE,
  PRIVATE_FILE_MODE,
  REPOSITORY_DIRECTORY_MODE,
  REPOSITORY_PO_CONFIG_TEMPLATES,
  REPOSITORY_FILE_MODE,
  type PoSeedFile,
  type GlobalPoInitOptions,
  type GlobalPoInitResult,
  type RepositoryPoInitOptions,
  type RepositoryPoInitResult,
} from './templates';

type IoContext = Parameters<FileSystem['readTextFile']>[1];

export {
  PO_CONFIG_TEMPLATES,
  GLOBAL_PO_SEED_FILES,
  REPOSITORY_PO_CONFIG_TEMPLATES,
  type GlobalPoInitOptions,
  type GlobalPoInitResult,
  type RepositoryPoInitOptions,
  type RepositoryPoInitResult,
} from './templates';

/** Seed writes in this process are queued per file, so a check and its write are not interleaved. */
const seedWrites = createSerialRunner();

async function ensureDirectory(fs: FileSystem, directory: string, mode: number, context: IoContext): Promise<void> {
  let info = await fs.fileInfo(directory, context);
  if (!info.ok && info.error.code === 'not_found') {
    const created = await fs.createDir(directory, { recursive: false }, context);
    if (created.ok && fs.setMode) getOrThrow(await fs.setMode(directory, mode, context));
    info = await fs.fileInfo(directory, context);
  }
  const kind = getOrThrow(info).kind;
  if (kind === 'symlink') throw new Error(`Refusing to initialize through symlinked directory: ${directory}`);
  if (kind !== 'directory') throw new Error(`Po config path is not a directory: ${directory}`);
}

async function classifyTarget(fs: FileSystem, targetPath: string, context: IoContext): Promise<'missing' | 'file'> {
  const info = await fs.fileInfo(targetPath, context);
  if (!info.ok && info.error.code === 'not_found') return 'missing';
  const kind = getOrThrow(info).kind;
  if (kind === 'file') return 'file';
  if (kind === 'symlink') {
    try {
      const target = getOrThrow(await fs.canonicalPath(targetPath, context));
      if (getOrThrow(await fs.fileInfo(target, context)).kind === 'file') return 'file';
    } catch (error) {
      throw new Error(`Po config seed symlink is not file-like: ${targetPath}`, { cause: error });
    }
  }
  throw new Error(`Po config seed path is not file-like: ${targetPath}`);
}

async function publish(
  path: ConfigPath,
  fs: FileSystem,
  targetPath: string,
  content: string,
  mode: number,
  context: IoContext,
) {
  await writeFileAtomic(fs, targetPath, content, context, path);
  if (fs.setMode) getOrThrow(await fs.setMode(targetPath, mode, context));
}

/**
 * Fills one seed directory over a FileSystem.
 *
 * Without `force`, a missing file is checked and written inside one queued step
 * per file. The FileSystem has no exclusive create, so a second process writing
 * the same new file at the same instant can be overwritten.
 */
async function initializePoConfig(
  path: ConfigPath,
  fs: FileSystem,
  directory: string,
  templates: Readonly<Record<PoSeedFile, string>>,
  options: GlobalPoInitOptions,
  directoryMode: number,
  fileMode: number,
  context: IoContext,
): Promise<GlobalPoInitResult> {
  await ensureDirectory(fs, path.dirname(directory), directoryMode, context);
  await ensureDirectory(fs, directory, directoryMode, context);

  const created: string[] = [];
  const preserved: string[] = [];
  const replaced: string[] = [];
  for (const fileName of GLOBAL_PO_SEED_FILES) {
    const targetPath = path.join(directory, fileName);
    await seedWrites.forKey(path.resolve(targetPath))(async () => {
      const existed = (await classifyTarget(fs, targetPath, context)) === 'file';
      if (existed && !options.force) {
        preserved.push(fileName);
        return;
      }
      await publish(path, fs, targetPath, templates[fileName], fileMode, context);
      (existed ? replaced : created).push(fileName);
    });
  }
  return { directory, created, preserved, replaced };
}

/**
 * Fills missing global seed files over a FileSystem.
 *
 * Existing files are left alone so that re-running init never discards
 * hand-edited config; pass `force` to overwrite them from the template.
 */
export function initializeGlobalPoConfigAsync(
  fs: FileSystem,
  context: IoContext,
  homeDirectory: string,
  options: GlobalPoInitOptions = {},
  path: ConfigPath,
): Promise<GlobalPoInitResult> {
  return initializePoConfig(
    path,
    fs,
    globalPoConfigDirectory(homeDirectory, options.environment, path),
    PO_CONFIG_TEMPLATES,
    options,
    PRIVATE_DIRECTORY_MODE,
    PRIVATE_FILE_MODE,
    context,
  );
}

/** Seeds repository-local configuration over a FileSystem without creating or changing Pi settings. */
export function initializeRepositoryPoConfigAsync(
  fs: FileSystem,
  repositoryRoot: string,
  context: IoContext,
  options: RepositoryPoInitOptions = {},
  path: ConfigPath,
): Promise<RepositoryPoInitResult> {
  return initializePoConfig(
    path,
    fs,
    path.join(path.resolve(repositoryRoot), PO_DIRECTORY),
    REPOSITORY_PO_CONFIG_TEMPLATES,
    options,
    REPOSITORY_DIRECTORY_MODE,
    REPOSITORY_FILE_MODE,
    context,
  );
}
