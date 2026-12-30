import { piAgentDirectory } from '@agimon-ai/po-core/piSettings';
import { BACKGROUND_CONTEXT, type FileSystem } from '@agimon-ai/po-core/platform';
/**
 * Locating the coding agent's config directory.
 *
 * The directory is normally `.pi`, but a rebranded build of the coding agent
 * can rename it. The real name is a fact about the installation, which
 * `codingAgentHost` discovers per host; this module only joins paths.
 *
 * AVOID:
 * - Hardcoding `.pi` at a call site
 * - Defaulting an environment or home directory to the host's own
 */
import type { Path } from 'effect';

import { discoverConfigDirName } from '../codingAgentHost';

type FileContext = Parameters<FileSystem['readTextFile']>[1];

/** Overrides the upward package walk when the installation root is known. */
export const PI_CODING_AGENT_PACKAGE_ROOT_ENV = 'PI_SUBAGENTS_PI_CODING_AGENT_PACKAGE_ROOT';

/** The config directory name for this installation, resolved once per package root. */
export async function getConfigDirName(
  path: Path.Path,
  environment: Readonly<Record<string, string | undefined>> = {},
  fs?: FileSystem,
  context: FileContext = BACKGROUND_CONTEXT,
  entryPoint?: string,
): Promise<string> {
  return discoverConfigDirName(
    path,
    environment[PI_CODING_AGENT_PACKAGE_ROOT_ENV] || undefined,
    environment,
    fs,
    context,
    entryPoint,
  );
}

/** The project-local config directory, for example `<projectRoot>/.pi`. */
export async function getProjectConfigDir(
  path: Path.Path,
  projectRoot: string,
  environment: Readonly<Record<string, string | undefined>> = {},
  fs?: FileSystem,
  context: FileContext = BACKGROUND_CONTEXT,
  entryPoint?: string,
): Promise<string> {
  return path.join(projectRoot, await getConfigDirName(path, environment, fs, context, entryPoint));
}

/** The user-level agent directory Po runs with, from Po's own resolver. */
export function getAgentDir(
  path: Path.Path,
  environment: Readonly<Record<string, string | undefined>>,
  homeDirectory: string,
): string {
  return piAgentDirectory(environment, homeDirectory, path);
}

/** Resolve a child's working directory, which may be relative to the parent's. */
export function resolveChildCwd(path: Path.Path, baseCwd: string, childCwd: string | undefined): string {
  if (!childCwd) return baseCwd;
  return path.isAbsolute(childCwd) ? childCwd : path.resolve(baseCwd, childCwd);
}
