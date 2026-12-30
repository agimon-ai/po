import { readPresetsConfig, withSettingsWrite } from '@agimon-ai/po-config/presets';
import { BACKGROUND_CONTEXT, getOrThrow, readTextIfExists, writeFileAtomic } from '@agimon-ai/po-core/platform';

import type { ImprovementSnapshot } from '../improvementStore/type';
import type { ImprovementLocation } from '../improvementValidator/type';
import type { ImprovementFiles } from './type';

const io = BACKGROUND_CONTEXT;

const trimRoot = (root: string) => root.replace(/\/+$/u, '') || '/';
const dirname = (file: string) => file.slice(0, Math.max(1, file.lastIndexOf('/')));

/** The absolute path of a confined location. */
export function improvementFile(files: ImprovementFiles, location: ImprovementLocation): string {
  return `${trimRoot(files.configRoot)}/${location.path}`;
}

/** Throws unless the file, after following symbolic links, stays beneath the config root. */
export async function assertConfined(files: ImprovementFiles, file: string): Promise<void> {
  const root = getOrThrow(await files.fs.canonicalPath(trimRoot(files.configRoot), io));
  let probe = file;
  for (;;) {
    const canonical = await files.fs.canonicalPath(probe, io);
    if (canonical.ok) {
      if (canonical.value !== root && !canonical.value.startsWith(`${root}/`))
        throw new Error(`${file} resolves outside the config root.`);
      return;
    }
    if (canonical.error.code !== 'not_found') throw canonical.error;
    const parent = dirname(probe);
    if (parent === probe) throw new Error(`${file} has no existing parent beneath the config root.`);
    probe = parent;
  }
}

/** The file's text, or undefined when it does not exist. */
export function readImprovementFile(files: ImprovementFiles, file: string): Promise<string | undefined> {
  return readTextIfExists(files.fs, file, io);
}

/** Puts back exactly the snapshot's bytes, removing a file that did not exist. */
export async function restoreImprovementFile(
  files: ImprovementFiles,
  file: string,
  snapshot: ImprovementSnapshot,
): Promise<void> {
  if (snapshot.exists) await writeFileAtomic(files.fs, file, snapshot.content ?? '', io, files.path);
  else getOrThrow(await files.fs.remove(file, { force: true }, io));
}

/**
 * Writes approved bytes. config, domains and presets go through po-config's settings write queue and are re-read
 * through po-config's own loaders, restoring the prior bytes when the merged result no longer loads.
 */
export async function writeImprovementFile(
  files: ImprovementFiles,
  location: ImprovementLocation,
  file: string,
  content: string,
  before: ImprovementSnapshot,
): Promise<void> {
  if (location.writer === 'fs') {
    await writeFileAtomic(files.fs, file, content, io, files.path);
    return;
  }
  await withSettingsWrite(async () => {
    await writeFileAtomic(files.fs, file, content, io, files.path);
    try {
      const environment = { ...files.environment } as Record<string, string | undefined>;
      // Domains were YAML-checked before the card; the session refresh reports a manifest it cannot apply.
      if (location.target === 'presets')
        await readPresetsConfig(files.fs, files.configRoot, io, {
          ...(files.homeDirectory === undefined ? {} : { homeDirectory: files.homeDirectory }),
          environment,
          path: files.path,
        });
    } catch (error) {
      await restoreImprovementFile(files, file, before);
      throw new Error(`Po left ${location.path} as it was: ${error instanceof Error ? error.message : String(error)}`, {
        cause: error,
      });
    }
  });
}
