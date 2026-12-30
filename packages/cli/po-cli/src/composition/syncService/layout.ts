import { BACKGROUND_CONTEXT, type FileSystem, pathExists } from '@agimon-ai/po-core/platform';

import { path } from '../../bin/hostBootstrap';

/** Where sync keeps what it builds, below a Po home. Kept apart from the sync service so bare `po` can look without loading it. */
export const BUILD_DIRECTORY = 'build';
export const WEB_LABEL = 'web';
/** The last successful sync. */
export const POINTER_FILE = 'current.json';
/** The record every keyed global build writes last, so a key directory holding it is complete. */
export const BUILD_RECORD = 'build.json';

/** Whether an earlier sync left a complete web build in this home. */
export async function hasSyncedWebBuild(globalRoot: string, files: FileSystem): Promise<boolean> {
  const build = path.join(globalRoot, BUILD_DIRECTORY);
  const pointer = await files.readTextFile(path.join(build, POINTER_FILE), BACKGROUND_CONTEXT);
  if (!pointer.ok) return false;
  let webKey: unknown;
  try {
    webKey = (JSON.parse(pointer.value) as { webKey?: unknown } | null)?.webKey;
  } catch {
    // An unreadable pointer names no build; the next sync writes a new one.
    return false;
  }
  if (typeof webKey !== 'string' || webKey === '') return false;
  return pathExists(files, path.join(build, WEB_LABEL, webKey, BUILD_RECORD), BACKGROUND_CONTEXT);
}
