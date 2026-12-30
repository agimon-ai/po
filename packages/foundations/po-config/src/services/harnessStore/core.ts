import { harnessCache, type LoadedHarnessState } from '../../models/harnessCache';
import type { HarnessState } from '../../types/config';
import type { ConfigPath } from '../../types/configPath';
import { HARNESS_STATE_KEYS } from '../harnessState';

/** Points at the state file. The one variable that is not derived. */
export const HARNESS_STATE_POINTER = 'PO_STATE';

const STATE_FILE_VERSION = 1;
const STATE_FILE_NAME = 'harness-state.json';
const ADOPTED_DIRECTORY = 'po-harness';
/**
 * Written for a process that does not exist yet, so the first one to read it
 * owns it. A spawner cannot know its child's pid, and a child that inherited
 * its parent's file would lose it the moment the parent cleaned up.
 */
export const UNCLAIMED_OWNER = 0;

export interface HarnessStateFile {
  version: number;
  owner: { pid: number; startedAt: string };
  state: HarnessState;
}

export interface HarnessStateTransactionSnapshot {
  readonly filePath?: string;
  readonly owned: boolean;
  readonly state: HarnessState;
  readonly environment: Readonly<Record<string, string | undefined>>;
}

/** Drops the cached state. For tests, and for a process changing identity. */
export function resetHarnessStore(): void {
  harnessCache.loaded = undefined;
}

export function parseStateFile(source: string, filePath: string): HarnessStateFile {
  const parsed = JSON.parse(source) as Partial<HarnessStateFile>;
  if (parsed.version !== STATE_FILE_VERSION) {
    throw new Error(
      `Harness state at ${filePath} has version ${String(parsed.version)}, expected ${STATE_FILE_VERSION}`,
    );
  }
  if (typeof parsed.state !== 'object' || parsed.state === null) {
    throw new Error(`Harness state at ${filePath} has no state object`);
  }
  return {
    version: STATE_FILE_VERSION,
    owner: { pid: parsed.owner?.pid ?? -1, startedAt: parsed.owner?.startedAt ?? '' },
    state: parsed.state as HarnessState,
  };
}

/** Whether a process may write the file in place rather than copying it first. */
export function ownsStateFile(file: HarnessStateFile, processId: number): boolean {
  return file.owner.pid === processId || file.owner.pid === UNCLAIMED_OWNER;
}

export function stateFileDocument(state: HarnessState, ownerPid: number): HarnessStateFile {
  return { version: STATE_FILE_VERSION, owner: { pid: ownerPid, startedAt: new Date().toISOString() }, state };
}

export function stateFilePath(path: ConfigPath, directory: string): string {
  return path.join(directory, STATE_FILE_NAME);
}

/** Where a process writes state when it was not given a file of its own. */
export function adoptedStateFilePath(path: ConfigPath, temporaryDirectory: string, processId: number): string {
  return path.join(temporaryDirectory, ADOPTED_DIRECTORY, `${String(processId)}.json`);
}

/** Captures a loaded state together with the pointer and every projected harness variable. */
export function snapshotFrom(
  loaded: LoadedHarnessState,
  environment: Record<string, string | undefined>,
): HarnessStateTransactionSnapshot {
  const environmentSnapshot: Record<string, string | undefined> = {
    [HARNESS_STATE_POINTER]: environment[HARNESS_STATE_POINTER],
  };
  for (const key of Object.values(HARNESS_STATE_KEYS)) environmentSnapshot[key] = environment[key];
  return {
    filePath: loaded.filePath,
    owned: loaded.owned,
    state: structuredClone(loaded.state),
    environment: environmentSnapshot,
  };
}
