import type { FileSystem } from '@agimon-ai/po-agent/env';
import type { Context } from '@agimon-ai/po-contract/context';

import { PO_PACKAGE_NAME } from '../poPackage';

type DirectoryPath = {
  readonly join: (...paths: ReadonlyArray<string>) => string;
  readonly resolve: (...paths: ReadonlyArray<string>) => string;
};

/**
 * Where Po keeps its home and Pi's agent directory, and the Pi settings entries Po owns.
 *
 * The settings writers live in `@agimon-ai/po-contract/piSettings`; this module only answers locations and names.
 */

const PI_CODING_AGENT_DIR_ENV = 'PI_CODING_AGENT_DIR';
/** Moves Po's whole home, agent directory included, away from `~/.po`. */
export const PO_HOME_ENV = 'PO_HOME';
/** The folder name of Po's home and of a repository's own configuration. */
export const PO_HOME_DIRECTORY = '.po';
/** The agent folder inside Po's home. */
export const AGENT_DIRECTORY = 'agent';
const RUNTIME_DIRECTORY = 'runtime';
/** Credentials file inside an agent directory. */
export const AUTH_FILE = 'auth.json';
/** Custom provider file inside an agent directory. */
export const MODELS_FILE = 'models.json';
const HOME_ALIAS = '~';
const HOME_ALIAS_PREFIX = '~/';
/** The stable package entry Pi loads for every synced repository. */
export const PO_EXTENSION = PO_PACKAGE_NAME;
/** Suppresses Pi's ambient extension-directory scan while leaving explicit sources intact. */
export const AMBIENT_EXTENSION_FILTER = '!extensions/**';
/**
 * Pi built-in extensions kept off under Po. po-mcp owns `/mcp` and MCP servers. Codemode and
 * tool search are opt-in in plain Pi, but Po activates every registered tool, so leaving them
 * loaded would declare both to the model in every session.
 */
export const DISABLED_PI_BUILTINS: readonly string[] = ['-builtin:mcp', '-builtin:codemode', '-builtin:tool-search'];

/**
 * Expands `~` and resolves a relative path against home, never the cwd, so every
 * Po process lands on the same directory wherever it was started.
 */
function resolveConfiguredDirectory(configured: string, homeDirectory: string, path: DirectoryPath): string {
  if (configured === HOME_ALIAS) return homeDirectory;
  if (configured.startsWith(HOME_ALIAS_PREFIX)) {
    return path.join(homeDirectory, configured.slice(HOME_ALIAS_PREFIX.length));
  }
  return path.resolve(homeDirectory, configured);
}

/**
 * Po's home: config, workspaces, runtime registry and its Pi agent directory.
 * Defaults to `~/.po`; `PO_HOME` moves all of it.
 */
export function poHomeDirectory(
  homeDirectory: string,
  environment: Readonly<Record<string, string | undefined>>,
  path: DirectoryPath,
): string {
  const configured = environment[PO_HOME_ENV]?.trim();
  return configured
    ? resolveConfiguredDirectory(configured, homeDirectory, path)
    : path.join(homeDirectory, PO_HOME_DIRECTORY);
}

/**
 * The single install root for runtime packages every Po root shares: its
 * `package.json` declares them and its `node_modules` holds them.
 */
export function poRuntimeDirectory(
  homeDirectory: string,
  environment: Readonly<Record<string, string | undefined>>,
  path: DirectoryPath,
): string {
  return path.join(poHomeDirectory(homeDirectory, environment, path), RUNTIME_DIRECTORY);
}

/** True when a `.po` folder at this path would be Po's own home rather than a repository marker. */
export function isPoHomeMarker(
  marker: string,
  homeDirectory: string,
  environment: Readonly<Record<string, string | undefined>>,
  path: DirectoryPath,
): boolean {
  return marker === path.resolve(poHomeDirectory(homeDirectory, environment, path));
}

/**
 * True when a directory's `.po` folder exists and is a repository's own configuration.
 *
 * Po's home is `~/.po`, so the home directory carries a `.po` folder too. That folder is
 * the global layer, not a repository marker: walking up from any path under home must not
 * stop at home and treat the global configuration as repository configuration.
 */
export async function hasRepositoryPoDirectoryAsync(
  fs: FileSystem,
  directory: string,
  context: Context,
  homeDirectory: string,
  environment: Readonly<Record<string, string | undefined>>,
  path: DirectoryPath,
): Promise<boolean> {
  const marker = path.resolve(directory, PO_HOME_DIRECTORY);
  if (isPoHomeMarker(marker, homeDirectory, environment, path)) return false;
  const resolved = await fs.canonicalPath(marker, context);
  if (!resolved.ok) return false;
  const info = await fs.fileInfo(resolved.value, context);
  // No readable `.po` folder here, so this directory is not marked as a repository.
  return info.ok && info.value.kind === 'directory';
}

/**
 * The Pi agent directory Po runs with. Honors Pi's documented override; every Po
 * entry point sets that override, so the default only applies to library callers.
 */
export function piAgentDirectory(
  environment: Readonly<Record<string, string | undefined>>,
  homeDirectory: string,
  path: DirectoryPath,
): string {
  const configured = environment[PI_CODING_AGENT_DIR_ENV]?.trim();
  if (!configured) return path.join(poHomeDirectory(homeDirectory, environment, path), AGENT_DIRECTORY);
  return resolveConfiguredDirectory(configured, homeDirectory, path);
}
