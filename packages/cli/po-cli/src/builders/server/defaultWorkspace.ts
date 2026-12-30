import { globalPoConfigDirectory } from '@agimon-ai/po-config/config';
import { BACKGROUND_CONTEXT, getOrThrow } from '@agimon-ai/po-core/platform';

import { cliHost, path } from '../../bin/hostBootstrap';

/** Display name of the host workspace that holds sessions created without a workspace. */
export const DEFAULT_WORKSPACE_NAME = 'Default';

const WORKSPACES_FOLDER = 'workspace';
const DIRECTORY_MODE = 0o700;
const GIT_TIMEOUT_MS = 15_000;

/**
 * Creates `~/.po/workspace/<name>` for a workspace added by name alone.
 *
 * The folder is made a git repository because workspace admission resolves a
 * path to its nearest repository root; an empty folder would otherwise resolve
 * to an ancestor such as home, which a `.po` directory marks as a root.
 */
export async function createNamedWorkspaceFolder(name: string, homeDirectory: string): Promise<string> {
  if (name === '' || path.basename(name) !== name || name === '.' || name === '..')
    throw new Error(`"${name}" cannot be used as a workspace folder name.`);
  const folder = path.join(globalPoConfigDirectory(homeDirectory, undefined, path), WORKSPACES_FOLDER, name);
  const files = cliHost.files();
  getOrThrow(await files.createDir(folder, { recursive: true, mode: DIRECTORY_MODE }, BACKGROUND_CONTEXT));
  const gitMarker = await files.exists(path.join(folder, '.git'), BACKGROUND_CONTEXT);
  if (!gitMarker.ok) throw gitMarker.error;
  if (!gitMarker.value) {
    await cliHost.runExecutable('git', ['init', '--quiet'], {
      cwd: folder,
      timeout: GIT_TIMEOUT_MS,
      windowsHide: true,
    });
  }
  return folder;
}

async function createUniqueChildDirectory(
  files: ReturnType<typeof cliHost.files>,
  parent: string,
  prefix: string,
): Promise<string> {
  while (true) {
    const suffix = Array.from(cliHost.hostCrypto.randomBytes(6), (byte) => byte.toString(16).padStart(2, '0')).join('');
    const candidate = path.join(parent, `${prefix}${suffix}`);
    const created = await files.createDir(candidate, { recursive: false, mode: DIRECTORY_MODE }, BACKGROUND_CONTEXT);
    if (created.ok) return candidate;
    if (created.error.code !== 'already_exists') throw created.error;
  }
}

/** A neutral configuration boundary and a durable, distinct working directory for a new root session. */
export async function createSessionWorkspaceFolder(serverDirectory: string): Promise<{ root: string; cwd: string }> {
  const files = cliHost.files();
  const root = path.join(serverDirectory, 'session-workspace');
  // A Po boundary keeps repository resolution at this scope without creating a fake Git repository.
  getOrThrow(
    await files.createDir(path.join(root, '.po'), { recursive: true, mode: DIRECTORY_MODE }, BACKGROUND_CONTEXT),
  );
  const cwd = await createUniqueChildDirectory(files, root, 'session-');
  return {
    root: getOrThrow(await files.canonicalPath(root, BACKGROUND_CONTEXT)),
    cwd: getOrThrow(await files.canonicalPath(cwd, BACKGROUND_CONTEXT)),
  };
}

/** Only an empty failed allocation is disposable. Never recursively delete session work. */
export async function discardEmptySessionFolder(cwd: string): Promise<void> {
  try {
    await cliHost.hostControlFiles.rmdir(cwd);
  } catch (error) {
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes((error as { code?: string }).code ?? '')) throw error;
  }
}
