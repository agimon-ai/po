import type { FileSystem } from '@agimon-ai/po-agent/env';
import type { PoHostProcessService } from '@agimon-ai/po-contract';
import type { Context } from '@agimon-ai/po-contract/context';
import { createSerialRunner, getOrThrow } from '@agimon-ai/po-core/platform';

import type { DevProxyTarget } from '../../types/remoteContract';
import {
  DIRECTORY_MODE,
  FILE_MODE,
  isLooseMode,
  parseDevProxyTargets,
  serializeDevProxyTargets,
  TARGETS_FILE,
  type DevProxyStoreOptions,
} from './devProxyRecords';

export type { DevProxyStoreOptions } from './devProxyRecords';

/** One queue per targets file, so concurrent writes in this process never interleave. */
const targetWrites = createSerialRunner();

/** The async twin of `DevProxyStore`: reads stay in memory, every write resolves once it is on disk. */
export interface DevProxyStoreAsync {
  targets(): readonly DevProxyTarget[];
  find(name: string): DevProxyTarget | undefined;
  /** Replaces any target already holding this name, so re-registering a moved port is one call. */
  save(target: DevProxyTarget): Promise<void>;
  remove(name: string): Promise<boolean>;
}

/** Registered proxy targets on disk; a failed write is reported and never thrown, as in the sync store. */
export async function createDevProxyStoreAsync(
  fs: FileSystem,
  options: DevProxyStoreOptions,
  context: Context,
): Promise<DevProxyStoreAsync> {
  const notice = options.onNotice ?? ((): void => {});
  const { path } = options;
  const targetsPath = path.join(options.stateDir, TARGETS_FILE);
  const serial = targetWrites.forKey(targetsPath);

  const readOptionalFileMode = async (
    filePath: string,
    hostProcess?: Pick<PoHostProcessService, 'fileMode'>,
  ): Promise<number | undefined> => {
    if (!hostProcess?.fileMode) return undefined;
    try {
      return await hostProcess.fileMode(filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  };

  const load = async (): Promise<DevProxyTarget[]> => {
    const raw = await fs.readTextFile(targetsPath, context);
    // No file is the normal first run, so this is not worth a notice.
    if (!raw.ok) return [];
    // Repairs a state file another account can read.
    try {
      const mode = await readOptionalFileMode(targetsPath, options.hostProcess);
      if (mode !== undefined && isLooseMode(mode)) {
        if (options.hostProcess?.setFileMode) {
          await options.hostProcess.setFileMode(targetsPath, FILE_MODE);
        } else if (fs.setMode !== undefined) {
          getOrThrow(await fs.setMode(targetsPath, FILE_MODE, context));
        }
        notice(`tightened permissions on ${targetsPath}`);
      }
    } catch (error) {
      // The file vanished or is unreadable between the read and the check; the read above already won.
      notice(
        `could not check permissions on ${targetsPath}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return parseDevProxyTargets(raw.value, targetsPath, notice);
  };

  let held = await load();

  const write = async (next: DevProxyTarget[]): Promise<boolean> => {
    const temporary = targetsPath + '.' + crypto.randomUUID() + '.tmp';
    try {
      if (!getOrThrow(await fs.exists(options.stateDir, context))) {
        getOrThrow(await fs.createDir(options.stateDir, { recursive: true }, context));
        if (fs.setMode !== undefined) getOrThrow(await fs.setMode(options.stateDir, DIRECTORY_MODE, context));
      }
      getOrThrow(await fs.writeFile(temporary, serializeDevProxyTargets(next), context));
      if (fs.setMode !== undefined) getOrThrow(await fs.setMode(temporary, FILE_MODE, context));
      getOrThrow(await fs.renameFile(temporary, targetsPath, context));
      held = next;
      return true;
    } catch (error) {
      notice(`${targetsPath} could not be saved: ${error instanceof Error ? error.message : String(error)}`);
      await fs.remove(temporary, { force: true }, context);
      return false;
    }
  };

  return {
    targets: () => held,
    find: (name) => held.find((target) => target.name === name),
    save: (target) =>
      serial(async () => {
        await write([...held.filter((existing) => existing.name !== target.name), { ...target }]);
      }),
    remove: (name) =>
      serial(async () => {
        const next = held.filter((existing) => existing.name !== name);
        if (next.length === held.length) return false;
        return write(next);
      }),
  };
}
