import { globalPoConfigDirectory } from '@agimon-ai/po-config/config';
import { hasRepositoryPoDirectoryAsync } from '@agimon-ai/po-core/piSettings';
import { BACKGROUND_CONTEXT, getOrThrow } from '@agimon-ai/po-core/platform';

import { cliHost } from '../../bin/hostBootstrap';

async function targetKind(target: string) {
  const fs = cliHost.files();
  const info = fs.statInfo
    ? await fs.statInfo(target, BACKGROUND_CONTEXT)
    : await fs.fileInfo(target, BACKGROUND_CONTEXT);
  return getOrThrow(info).kind;
}
/** Git's root marker, which may be a directory or a worktree pointer file. */
const GIT_DIRECTORY = '.git';
/** A Pi project that has been configured, rather than any stray `.pi` folder. */
const PI_SETTINGS = cliHost.path.join('.pi', 'settings.json');

async function isDirectory(target: string): Promise<boolean> {
  try {
    return (await targetKind(target)) === 'directory';
  } catch {
    return false;
  }
}

async function isFile(target: string): Promise<boolean> {
  try {
    return (await targetKind(target)) === 'file';
  } catch {
    return false;
  }
}

/**
 * True when a directory carries a marker Po Pi is willing to treat as a root.
 *
 * Po and Pi markers identify configured projects. A Git marker also counts so
 * personal configuration can be synchronized into a new checkout before it has
 * repository-local configuration. Build-tooling markers remain deliberately
 * excluded because they do not establish a repository boundary.
 */
export async function isRepositoryRoot(directory: string): Promise<boolean> {
  const gitMarker = cliHost.path.join(directory, GIT_DIRECTORY);
  return (
    // CLI composition root: the process environment is the admitted one here.
    (await hasRepositoryPoDirectoryAsync(
      cliHost.files(directory),
      directory,
      BACKGROUND_CONTEXT,
      cliHost.homeDirectory,
      cliHost.runtime.environment ?? {},
      cliHost.path,
    )) ||
    (await isFile(cliHost.path.join(directory, PI_SETTINGS))) ||
    (await isDirectory(gitMarker)) ||
    (await isFile(gitMarker))
  );
}

/**
 * Walks up from `start` looking for the repository root.
 *
 * The nearest marked ancestor wins, so a session started in a subdirectory
 * resolves to the repository that configured Po rather than to a parent
 * checkout that happens to sit above it.
 */
export async function findRepositoryRoot(start: string): Promise<string> {
  let directory = cliHost.path.resolve(start);
  while (true) {
    if (await isRepositoryRoot(directory)) return directory;
    const parent = cliHost.path.dirname(directory);
    if (parent === directory) throw new Error(`Could not find repository root from ${start}`);
    directory = parent;
  }
}

/**
 * The workspace root for a directory: its repository root, or the directory itself when no
 * repository marks it, so any folder can be a workspace. Canonical (symlinks resolved), the
 * form the server compares workspace roots and saved session checkouts in. A missing
 * directory outside any repository resolves to its absolute path.
 */
export async function resolveWorkspaceRoot(start: string): Promise<string> {
  try {
    return getOrThrow(await cliHost.files().canonicalPath(await findRepositoryRoot(start), BACKGROUND_CONTEXT));
  } catch {
    // No repository above it: the directory is its own root.
    const directory = cliHost.path.resolve(start);
    return (await isDirectory(directory))
      ? getOrThrow(await cliHost.files().canonicalPath(directory, BACKGROUND_CONTEXT))
      : directory;
  }
}
/** Uses the nearest repository when one exists, otherwise the user's global Po composition. */
export async function resolvePoConfigurationRoot(start: string, homeDirectory: string): Promise<string> {
  try {
    return await findRepositoryRoot(start);
  } catch {
    return globalPoConfigDirectory(homeDirectory, undefined, cliHost.path);
  }
}
