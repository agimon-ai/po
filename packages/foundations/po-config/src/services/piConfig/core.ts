import { piAgentDirectory } from '@agimon-ai/po-core/piSettings';

import type { ConfigPath } from '../../types/configPath';
import type { PiConfig, PiConfigLoadOptions, PiConfigPaths } from '../../types/piConfig';
const SETTINGS_FILE_NAME = 'settings.json';
const CONFIG_DIR_NAME = '.pi';
const LEGACY_CONFIG_DIR_NAME = 'pi';

function isObject(value: unknown): value is PiConfig {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function mergeConfig(base: PiConfig, override: PiConfig): PiConfig {
  const result: PiConfig = { ...base };
  for (const [key, value] of Object.entries(override)) {
    const current = result[key];
    result[key] = isObject(current) && isObject(value) ? mergeConfig(current, value) : value;
  }
  return result;
}

/** Parses one settings file; `undefined` text means the file is missing. */
export function configFromText(text: string | undefined, filePath: string): PiConfig {
  if (text === undefined) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`Could not parse Pi settings at ${filePath}`, { cause: error });
  }
  if (!isObject(parsed)) throw new Error(`Pi settings at ${filePath} must be a JSON object`);
  return parsed;
}

export function projectIsTrusted(value: PiConfigLoadOptions['isProjectTrusted']): boolean {
  return typeof value === 'function' ? value() : value;
}

export function piConfigPaths(
  repoRoot: string,
  homeDirectory: string,
  agentDirectory: string | undefined,
  path: ConfigPath,
): PiConfigPaths {
  return {
    canonicalUser: path.join(agentDirectory ?? piAgentDirectory({}, homeDirectory, path), SETTINGS_FILE_NAME),
    canonicalProject: path.join(repoRoot, CONFIG_DIR_NAME, SETTINGS_FILE_NAME),
    legacyUser: [path.join(homeDirectory, CONFIG_DIR_NAME, SETTINGS_FILE_NAME)],
    legacyProject: [path.join(repoRoot, LEGACY_CONFIG_DIR_NAME, SETTINGS_FILE_NAME)],
  };
}

/** The user and project files to read, lowest precedence first. */
export function layerPaths(path: ConfigPath, options: PiConfigLoadOptions): { user: string[]; project: string[] } {
  if (options.homeDirectory === undefined) {
    throw new Error('PiConfigLoadOptions.homeDirectory is required; inject HostRuntime.homeDirectory.');
  }
  const paths = piConfigPaths(options.repoRoot, options.homeDirectory, undefined, path);
  return {
    user: [...paths.legacyUser, ...(options.userConfigPaths ?? []), paths.canonicalUser],
    project: [...paths.legacyProject, ...(options.projectConfigPaths ?? []), paths.canonicalProject],
  };
}

export function composePiConfig(options: PiConfigLoadOptions, user: PiConfig, trustedProject: PiConfig): PiConfig {
  return [
    options.defaults ?? {},
    user,
    options.overlay ?? {},
    trustedProject,
    options.environment ?? {},
    options.cli ?? {},
    options.programmatic ?? {},
  ].reduce(mergeConfig, {});
}

/**
 * Where the image limits are read from and written to.
 *
 * The user layer only. Pi merges a trusted project settings.json over it, but
 * these limits describe one machine's tolerance for image payloads rather than
 * one repository's, and the cockpit page that writes them has no repository
 * scope to offer. The legacy user path is still read, because a machine that
 * has not been migrated still answers from it.
 */
export function userSettingsPaths(path: ConfigPath, homeDirectory: string): { legacy: string; canonical: string } {
  return {
    legacy: path.join(homeDirectory, CONFIG_DIR_NAME, SETTINGS_FILE_NAME),
    canonical: path.join(piAgentDirectory({}, homeDirectory, path), SETTINGS_FILE_NAME),
  };
}

/** The file a change lands in; Pi's own settings toggle writes the same one. */
export function piImageSettingsPath(homeDirectory: string, path: ConfigPath): string {
  return userSettingsPaths(path, homeDirectory).canonical;
}
