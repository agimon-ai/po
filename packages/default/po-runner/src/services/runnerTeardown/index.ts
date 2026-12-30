import { BACKGROUND_CONTEXT, getOrThrow, type FileSystem } from '@agimon-ai/po-core/platform';

import { STATE_DIR_NAME, STORE_DIR_NAME } from '../../constants/runnerPaths';
import { PO_SESSION_TEMP_DIR_ENV } from '../../constants/session';
import type { IProcessControl } from '../../types/processControl';
import type { ProcessSignal } from '../../types/spawner';
import { NodeProcessControl } from '../processControl';
import type { RunnerHostPlatform } from '../runnerPlatform';

const VALID_ID_PATTERN = /^[a-zA-Z0-9_-]+$/u;
const IGNORED_EMPTY_DIR_REMOVE_CODES = new Set(['ENOENT', 'not_found', 'ENOTEMPTY', 'EEXIST', 'EBUSY']);

async function removeEmptyStoreDirectoryIfSupported(
  storeDirectory: string,
  hostPlatform: Omit<RunnerHostPlatform, 'fs'>,
  fs: FileSystem,
): Promise<void> {
  const artifactFiles = hostPlatform.hostRuntime.artifactFiles ?? fs.artifactFiles;
  if (!artifactFiles?.rmdir) return;
  try {
    await artifactFiles.rmdir(storeDirectory);
  } catch (error) {
    const code = (error as { code?: string } | undefined)?.code;
    if (code !== undefined && IGNORED_EMPTY_DIR_REMOVE_CODES.has(code)) return;
    throw error;
  }
}

/**
 * Private, least-authority host-owned cleanup bound to a single session's teardown.
 *
 * Session operations stay on the revocable session platform. After the session
 * grant expires during scope disposal, teardown may use this object only to:
 *   1. probe/signal explicitly owned PIDs of this session, and
 *   2. detach and remove only this session's owned generation directory.
 */
export interface RunnerHostTeardown {
  readonly ownerPid: number;
  createOwnedProcessControl(ownedPids: ReadonlySet<number>): IProcessControl;
  removeOwnedGenerationDirectory(sessionId: string, generation: string): Promise<void>;
  emitWarning(message: string): void;
}

export interface CreateRunnerHostTeardownInput {
  readonly hostPlatform: Omit<RunnerHostPlatform, 'fs'>;
  readonly fs: FileSystem;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly expectedSessionId?: string;
}

export function createRunnerHostTeardown(input: CreateRunnerHostTeardownInput): RunnerHostTeardown {
  const { hostPlatform, fs, environment, expectedSessionId } = input;
  const temporaryDirectory = environment[PO_SESSION_TEMP_DIR_ENV];
  if (!temporaryDirectory || !hostPlatform.path.isAbsolute(temporaryDirectory)) {
    throw new Error('A host-admitted PO_SESSION_TEMP_DIR is required for po-runner teardown');
  }
  const storeDirectory = hostPlatform.path.join(temporaryDirectory, STORE_DIR_NAME);
  const ownerPid = hostPlatform.hostProcess.pid;
  const hostProcessControl = new NodeProcessControl(hostPlatform);

  return {
    ownerPid,
    createOwnedProcessControl(ownedPids: ReadonlySet<number>): IProcessControl {
      const allowed = new Set(ownedPids);
      return {
        isAlive(pid: number): boolean {
          if (!allowed.has(pid)) {
            throw new Error(`Runner host teardown cannot probe unowned pid ${String(pid)}.`);
          }
          return hostProcessControl.isAlive(pid);
        },
        signalGroup(pid: number, signal: ProcessSignal): boolean {
          if (!allowed.has(pid)) {
            throw new Error(`Runner host teardown cannot signal unowned pid ${String(pid)}.`);
          }
          return hostProcessControl.signalGroup(pid, signal);
        },
      };
    },
    async removeOwnedGenerationDirectory(sessionId: string, generation: string): Promise<void> {
      const trimmedSessionId = sessionId.trim();
      if (!trimmedSessionId || !VALID_ID_PATTERN.test(trimmedSessionId)) {
        throw new Error('Invalid runner session identity');
      }
      if (expectedSessionId !== undefined && trimmedSessionId !== expectedSessionId) {
        throw new Error(`Runner host teardown cannot remove unowned session ${trimmedSessionId}.`);
      }
      if (!generation || !VALID_ID_PATTERN.test(generation)) {
        throw new Error('Invalid runner cleanup generation');
      }
      const localFiles = hostPlatform.hostRuntime.localFiles;
      if (!localFiles?.detachOwnedDirectorySync) {
        throw new Error(
          'RunnerHostTeardown.removeOwnedGenerationDirectory requires hostRuntime.localFiles.detachOwnedDirectorySync.',
        );
      }
      const directory = hostPlatform.path.join(storeDirectory, trimmedSessionId);
      const ownerFile = hostPlatform.path.join(directory, STATE_DIR_NAME, '.owner');
      const detached = localFiles.detachOwnedDirectorySync(storeDirectory, directory, ownerFile, generation);
      if (detached === undefined) return;
      getOrThrow(await fs.remove(detached, { recursive: true, force: true }, BACKGROUND_CONTEXT));
      await removeEmptyStoreDirectoryIfSupported(storeDirectory, hostPlatform, fs);
    },
    emitWarning(message: string): void {
      hostPlatform.hostTerminal?.emitWarning?.(message);
    },
  };
}
