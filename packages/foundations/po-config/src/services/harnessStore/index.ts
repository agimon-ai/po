import { createSerialRunner, readTextIfExists, removePath, type FileSystem } from '@agimon-ai/po-core/platform';

import type { LoadedHarnessState } from '../../models/harnessCache';
import type { HarnessState } from '../../types/config';
import type { ConfigPath } from '../../types/configPath';
import { writePrivateAtomicJsonAsync } from '../atomicJson';
import {
  HARNESS_STATE_KEYS,
  projectHarnessEnvironment,
  readHarnessState,
  type HarnessStateParseReporter,
} from '../harnessState';
import {
  HARNESS_STATE_POINTER,
  UNCLAIMED_OWNER,
  adoptedStateFilePath,
  ownsStateFile,
  parseStateFile,
  snapshotFrom,
  stateFileDocument,
  stateFilePath,
  type HarnessStateTransactionSnapshot,
} from './core';

/**
 * Who owns the harness state, and where it lives.
 *
 * The state used to be the environment: twenty variables that every reader
 * re-parsed and every writer mutated globally. The file is the authority now,
 * and the environment is a projection published for the readers that can only
 * see an environment, which are bash hooks, the shell launchers, packages that
 * do not depend on this one, and any process spawned by any of them.
 *
 * OWNERSHIP IS PER PROCESS, AND THAT IS THE WHOLE DESIGN:
 * Po Team subagents run detached, in their own process group, from an
 * environment snapshot taken at spawn. A child can outlive its parent. If it
 * shared the parent's file it would corrupt a session it does not own, and if
 * that file sat in the parent's run directory the parent's shutdown sweep would
 * delete it from under a live run. So every process writes a file it owns:
 * `owner.pid` records who, and a process that finds someone else's file copies
 * it before its first write.
 *
 * The async functions below read and write over an injected FileSystem and
 * never touch the in-process cache, so a session loads its snapshot once at
 * start and an isolate shared by several sessions cannot answer one from
 * another's memory.
 *
 * AVOID:
 * - Treating the file as shared mutable state between processes. Atomic writes
 *   prevent torn reads, not lost updates
 * - Reading the environment directly for anything this exposes
 */

type IoContext = Parameters<FileSystem['readTextFile']>[1];

export interface HarnessStoreHost {
  readonly pid?: number;
  readonly temporaryDirectory?: string;
}

function requirePid(name: string, host?: HarnessStoreHost): number {
  if (host?.pid === undefined) {
    throw new Error(`${name} requires host.pid; inject HostProcess.pid.`);
  }
  return host.pid;
}

function requireTemporaryDirectory(name: string, host?: HarnessStoreHost): string {
  if (host?.temporaryDirectory === undefined) {
    throw new Error(`${name} requires host.temporaryDirectory; inject HostRuntime.temporaryDirectory.`);
  }
  return host.temporaryDirectory;
}

/** Read-modify-write of one state file, queued per path within this process. */
const stateWrites = createSerialRunner();

/** Reads the state an environment points at, uncached. Without a host pid files are read-only. */
export async function loadHarnessStateAsync(
  fs: FileSystem,
  environment: Record<string, string | undefined>,
  context: IoContext,
  report: HarnessStateParseReporter | undefined,
  path: ConfigPath,
  host?: HarnessStoreHost,
): Promise<LoadedHarnessState> {
  const filePath = environment[HARNESS_STATE_POINTER];
  if (filePath) {
    try {
      const source = await readTextIfExists(fs, filePath, context);
      if (source !== undefined) {
        const file = parseStateFile(source, filePath);
        return { filePath, owned: host?.pid !== undefined && ownsStateFile(file, host.pid), state: file.state };
      }
    } catch (error) {
      report?.(HARNESS_STATE_POINTER, error);
    }
  }
  return { owned: false, state: readHarnessState(environment, report, path) };
}

/** Captures the state pointer, the state, and every projected harness variable. */
export async function snapshotHarnessStateAsync(
  fs: FileSystem,
  environment: Record<string, string | undefined>,
  context: IoContext,
  path: ConfigPath,
  host?: HarnessStoreHost,
): Promise<HarnessStateTransactionSnapshot> {
  return snapshotFrom(await loadHarnessStateAsync(fs, environment, context, undefined, path, host), environment);
}

async function persistAsync(
  path: ConfigPath,
  fs: FileSystem,
  filePath: string,
  state: HarnessState,
  ownerPid: number,
  context: IoContext,
): Promise<void> {
  await writePrivateAtomicJsonAsync(fs, filePath, stateFileDocument(state, ownerPid), context, path);
}

/** Starts a session over a FileSystem: writes the file and publishes the derived environment. */
export async function createHarnessSessionAsync(
  fs: FileSystem,
  state: HarnessState,
  options: { directory: string; environment: Record<string, string | undefined>; unclaimed?: boolean; pid?: number },
  context: IoContext,
  path: ConfigPath,
  host?: HarnessStoreHost,
): Promise<string> {
  const filePath = stateFilePath(path, options.directory);
  await stateWrites.forKey(path.resolve(filePath))(() =>
    persistAsync(
      path,
      fs,
      filePath,
      state,
      options.unclaimed ? UNCLAIMED_OWNER : requirePid('createHarnessSessionAsync', { pid: options.pid ?? host?.pid }),
      context,
    ),
  );
  options.environment[HARNESS_STATE_POINTER] = filePath;
  projectHarnessEnvironment(state, options.environment, path);
  return filePath;
}

const REPOINTED = Symbol('repointed');

/**
 * Applies a patch to the state an environment points at, copying on write.
 * Concurrent patches to one file are queued, so each
 * reads what the previous one wrote and none is lost.
 */
export async function updateHarnessStateAsync(
  fs: FileSystem,
  patch: Partial<HarnessState>,
  environment: Record<string, string | undefined>,
  context: IoContext,
  path: ConfigPath,
  host?: HarnessStoreHost,
): Promise<HarnessState> {
  const pid = requirePid('updateHarnessStateAsync', host);
  const adoptedPath = adoptedStateFilePath(path, requireTemporaryDirectory('updateHarnessStateAsync', host), pid);
  const key = environment[HARNESS_STATE_POINTER] ?? adoptedPath;
  const result = await stateWrites.forKey(path.resolve(key))(async () => {
    // An earlier patch in the queue adopted a copy and moved the pointer; queue behind that file instead.
    if ((environment[HARNESS_STATE_POINTER] ?? adoptedPath) !== key) return REPOINTED;
    const current = await loadHarnessStateAsync(fs, environment, context, undefined, path, { pid });
    const state = { ...current.state, ...patch };
    const filePath = current.owned && current.filePath ? current.filePath : adoptedPath;
    await persistAsync(path, fs, filePath, state, pid, context);
    environment[HARNESS_STATE_POINTER] = filePath;
    projectHarnessEnvironment(patch, environment, path);
    return state;
  });
  return result === REPOINTED ? updateHarnessStateAsync(fs, patch, environment, context, path, host) : result;
}

/** Removes the state file this process owns, if the environment points at one. Safe when there is none. */
export async function disposeHarnessStateAsync(
  fs: FileSystem,
  environment: Record<string, string | undefined>,
  context: IoContext,
  path: ConfigPath,
  host?: HarnessStoreHost,
): Promise<void> {
  const current = await loadHarnessStateAsync(fs, environment, context, undefined, path, host);
  if (!current.owned || !current.filePath) return;
  const filePath = current.filePath;
  await stateWrites.forKey(path.resolve(filePath))(() => removePath(fs, filePath, context));
  delete environment[HARNESS_STATE_POINTER];
}

/**
 * The repository root, or a hard error.
 *
 * Separate from `requireHarnessPaths` because most callers only need the root,
 * and separate from `harnessRoot` because falling back to `process.cwd()` would
 * quietly operate on whatever directory the session happens to sit in. A caller
 * that asks for the root wants the session's repository or nothing.
 */
export function requireHarnessRoot(state: Pick<HarnessState, 'root'>): string {
  if (!state.root) throw new Error(`${HARNESS_STATE_KEYS.root} is not set`);
  return state.root;
}

/** The root and the run's scratch directory, for callers that write to disk. */
export function requireHarnessPaths(state: Pick<HarnessState, 'root' | 'temporaryDirectory'>): {
  root: string;
  temporaryDirectory: string;
} {
  const root = requireHarnessRoot(state);
  if (!state.temporaryDirectory) throw new Error(`${HARNESS_STATE_KEYS.temporaryDirectory} is not set`);
  return { root, temporaryDirectory: state.temporaryDirectory };
}

export { HARNESS_STATE_POINTER, resetHarnessStore } from './core';
export type { HarnessStateFile, HarnessStateTransactionSnapshot } from './core';

export async function restoreHarnessStateSnapshotAsync(
  fs: FileSystem,
  snapshot: HarnessStateTransactionSnapshot,
  environment: Record<string, string | undefined>,
  context: IoContext,
  path: ConfigPath,
  host: HarnessStoreHost,
): Promise<void> {
  const pid = requirePid('restoreHarnessStateSnapshotAsync', host);
  const pointer = environment[HARNESS_STATE_POINTER];
  const key =
    pointer ?? adoptedStateFilePath(path, requireTemporaryDirectory('restoreHarnessStateSnapshotAsync', host), pid);
  await stateWrites.forKey(path.resolve(key))(async () => {
    if (pointer !== environment[HARNESS_STATE_POINTER])
      throw new Error('Harness state pointer changed; refusing to restore an older snapshot.');
    const current = await loadHarnessStateAsync(fs, environment, context, undefined, path, host);
    if (snapshot.filePath && snapshot.owned) {
      if (!current.owned || current.filePath !== snapshot.filePath) {
        throw new Error('Harness state ownership changed; refusing to restore an older snapshot.');
      }
      await persistAsync(path, fs, snapshot.filePath, snapshot.state, pid, context);
    } else if (!snapshot.filePath) {
      if (current.filePath && !current.owned) {
        throw new Error('Harness state is no longer owned by this process; refusing to restore an older snapshot.');
      }
      if (current.filePath && current.owned) await removePath(fs, current.filePath, context);
    } else if (current.filePath !== snapshot.filePath) {
      throw new Error('Harness state pointer changed; refusing to restore an older snapshot.');
    }
    for (const [key, value] of Object.entries(snapshot.environment)) {
      if (value === undefined) delete environment[key];
      else environment[key] = value;
    }
  });
}
export function harnessRoot(state: Pick<HarnessState, 'root'>, cwd: () => string): string {
  return state.root || cwd();
}
