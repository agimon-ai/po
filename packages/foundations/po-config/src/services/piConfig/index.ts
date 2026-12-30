import { createSerialRunner, readTextIfExists, type FileSystem } from '@agimon-ai/po-core/platform';

import type { ConfigPath } from '../../types/configPath';
import type { PiConfig, PiConfigLoadOptions } from '../../types/piConfig';
import { writePrivateAtomicJsonAsync } from '../atomicJson';
import {
  applyPiImageSettings,
  parsePiImageSettings,
  type PiImageSettings,
  type PiImageSettingsUpdate,
} from '../imageSettings';
import { composePiConfig, configFromText, layerPaths, mergeConfig, projectIsTrusted, userSettingsPaths } from './core';

type IoContext = Parameters<FileSystem['readTextFile']>[1];

/** Image settings saves in this process are queued per file, so none reads a stale document. */
const imageSettingsWrites = createSerialRunner();

export { piConfigPaths, piImageSettingsPath } from './core';

async function readConfig(fs: FileSystem, filePath: string, context: IoContext): Promise<PiConfig> {
  return configFromText(await readTextIfExists(fs, filePath, context), filePath);
}

async function readConfigPaths(fs: FileSystem, paths: readonly string[], context: IoContext): Promise<PiConfig> {
  const layers = await Promise.all(paths.map((filePath) => readConfig(fs, filePath, context)));
  return layers.reduce<PiConfig>(mergeConfig, {});
}

/** Loads the layered Pi settings over a FileSystem. A missing file contributes nothing. */
export async function readPiConfig(
  fs: FileSystem,
  options: PiConfigLoadOptions,
  context: IoContext,
  path: ConfigPath,
): Promise<PiConfig> {
  const paths = layerPaths(path, options);
  const [user, trustedProject] = await Promise.all([
    readConfigPaths(fs, paths.user, context),
    projectIsTrusted(options.isProjectTrusted) ? readConfigPaths(fs, paths.project, context) : Promise.resolve({}),
  ]);
  return composePiConfig(options, user, trustedProject);
}

export async function readPiImageSettings(
  fs: FileSystem,
  context: IoContext,
  homeDirectory: string,
  path: ConfigPath,
): Promise<PiImageSettings> {
  const paths = userSettingsPaths(path, homeDirectory);
  return parsePiImageSettings(await readConfigPaths(fs, [paths.legacy, paths.canonical], context));
}

/**
 * Writes the changed keys back and reports the limits that now apply.
 *
 * Read-modify-write on Pi's own file, so a save races a concurrent Pi settings
 * save rather than merging with it. Pi writes only the fields its UI touched,
 * as this does, which keeps the window to the one setting being changed on
 * both sides at once. Saves from this process are queued.
 */
export async function savePiImageSettingsAsync(
  fs: FileSystem,
  update: PiImageSettingsUpdate,
  context: IoContext,
  homeDirectory: string,
  path: ConfigPath,
): Promise<PiImageSettings> {
  const paths = userSettingsPaths(path, homeDirectory);
  await imageSettingsWrites.forKey(path.resolve(paths.canonical))(async () => {
    const current = await readConfig(fs, paths.canonical, context);
    await writePrivateAtomicJsonAsync(fs, paths.canonical, applyPiImageSettings(current, update), context, path);
  });
  return readPiImageSettings(fs, context, homeDirectory, path);
}
