import { getOrThrow, readTextIfExists, writeFileAtomic } from '@agimon-ai/po-core/platform';
import { Effect, Schedule, type Path } from 'effect';

import { SandboxError } from '../../dataTypes/sandboxErrors';
import { descendants, findSandboxProcesses, inspectProcess, verifyPortOwner } from '../processIdentity';
import { hostCall } from '../sandboxLifecycle';
import { clearStaleLocks, PRIVATE_DIRECTORY, PRIVATE_FILE } from '../sandboxStorage';
import type { WorkspaceKey } from '../workspacePlan';
import type { SandboxExpectation, SandboxProcessRecord, SandboxProcessStateDeps } from './type';

export const STATE_DIRECTORY = 'sandbox-state';
const STOP_WAIT_MS = 10_000;
const POLL_MS = 200;
const HTTP_OK = 200;
const HEALTH_PATH = '/api/health';
/** An authenticated read: it answers only the token the sandbox was started with. */
const AUTHENTICATED_PATH = '/api/workspaces';

/** `<poHome>/sandbox-state/<provider>/<key>.json`. */
export function statePath(path: Path.Path, poHome: string, provider: string, key: WorkspaceKey): string {
  return path.join(poHome, STATE_DIRECTORY, provider, `${key}.json`);
}

function isRecord(value: unknown): value is SandboxProcessRecord {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  const text = (key: string) => typeof record[key] === 'string' && record[key] !== '';
  const integer = (key: string) => Number.isInteger(record[key]) && (record[key] as number) > 0;
  return (
    record.version === 1 &&
    [
      'provider',
      'workspaceId',
      'hubId',
      'instanceMarker',
      'startTime',
      'commandSha256',
      'profileSha256',
      'runtimeVersion',
    ].every(text) &&
    integer('pid') &&
    integer('port') &&
    (record.socketDir === undefined || text('socketDir'))
  );
}

/** Writes the record owner-only, atomically. */
export async function writeProcessRecord(
  deps: SandboxProcessStateDeps,
  file: string,
  record: SandboxProcessRecord,
): Promise<void> {
  const { fs, context, path } = deps.storage;
  getOrThrow(await fs.createDir(path.dirname(file), { recursive: true }, context));
  await deps.storage.setMode(path.dirname(file), PRIVATE_DIRECTORY);
  await writeFileAtomic(fs, file, JSON.stringify(record), context, path);
  await deps.storage.setMode(file, PRIVATE_FILE);
}

/** The stored record, or undefined. A corrupt file is deleted and its pid is never signalled. */
export async function readProcessRecord(
  deps: SandboxProcessStateDeps,
  file: string,
): Promise<SandboxProcessRecord | undefined> {
  const { fs, context } = deps.storage;
  const raw = await readTextIfExists(fs, file, context);
  if (raw === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = undefined;
  }
  if (isRecord(parsed)) return parsed;
  await deleteProcessRecord(deps, file);
  return undefined;
}

export async function deleteProcessRecord(deps: SandboxProcessStateDeps, file: string): Promise<void> {
  getOrThrow(await deps.storage.fs.remove(file, { force: true }, deps.storage.context));
}

/** Whether the process the record names is still that same process, not a reused pid. */
export async function isSameProcess(deps: SandboxProcessStateDeps, record: SandboxProcessRecord): Promise<boolean> {
  if (!deps.signalPid(record.pid, 0)) return false;
  const info = await inspectProcess(deps.identity, record.pid);
  return (
    info !== undefined &&
    info.startTime === record.startTime &&
    (await deps.sha256(info.command)) === record.commandSha256
  );
}

/** The sandbox's own processes: the leader and its descendants. */
export function ownedProcesses(deps: SandboxProcessStateDeps, record: SandboxProcessRecord): Promise<number[]> {
  return descendants(deps.identity, record.pid);
}

/**
 * Whether a running sandbox may be adopted: the same process, started from the same profile and runtime, with an
 * owned socket directory, listening itself on its port, healthy, and answering the workspace token. The token is
 * sent only after the port is proven ours.
 */
export const canAdopt = Effect.fnUntraced(function* (
  deps: SandboxProcessStateDeps,
  record: SandboxProcessRecord,
  expected: SandboxExpectation,
) {
  if (record.profileSha256 !== expected.profileSha256 || record.runtimeVersion !== expected.runtimeVersion)
    return false;
  if (!(yield* hostCall(() => isSameProcess(deps, record)))) return false;
  const { socketDir, port } = record;
  if (socketDir !== undefined && !(yield* hostCall(() => deps.verifyOwnedSocketDir(socketDir)))) return false;
  const owned = yield* hostCall(() => ownedProcesses(deps, record));
  if (!(yield* hostCall(() => verifyPortOwner(deps.identity, port, owned)))) return false;
  if ((yield* hostCall(() => deps.probe(port, HEALTH_PATH))) !== HTTP_OK) return false;
  return (yield* hostCall(() => deps.probe(port, AUTHENTICATED_PATH, expected.token))) === HTTP_OK;
});

async function remaining(
  deps: SandboxProcessStateDeps,
  record: SandboxProcessRecord,
  sandboxDir: string,
): Promise<number[]> {
  if (deps.identity.platform === 'linux') return deps.signalPid(record.pid, 0) ? [record.pid] : [];
  return findSandboxProcesses(deps.identity, record.pid, record.instanceMarker, sandboxDir, record.socketDir);
}

/**
 * Stops a verified sandbox completely before anything under `P` is touched. On Linux, bwrap's PID namespace dies
 * with its leader. On macOS there is no namespace, so every process carrying the instance marker or holding a file
 * under `P` is swept, escalated to SIGKILL after a grace period, and counted again. Only when none remain are locks
 * cleared, the socket directory removed and the record deleted. Anything left alive rejects.
 */
export function teardown(
  deps: SandboxProcessStateDeps,
  file: string,
  record: SandboxProcessRecord,
  sandboxDir: string,
) {
  return Effect.gen(function* () {
    if (yield* hostCall(() => isSameProcess(deps, record))) {
      deps.signalProcessGroup(record.pid, 'SIGTERM');
      for (const pid of yield* hostCall(() => remaining(deps, record, sandboxDir))) deps.signalPid(pid, 'SIGTERM');
      const deadline = Date.now() + STOP_WAIT_MS;
      const scan = hostCall(() => remaining(deps, record, sandboxDir));
      let left = yield* scan.pipe(
        Effect.repeat({
          schedule: Schedule.spaced(POLL_MS),
          while: (pids) => pids.length > 0 && Date.now() < deadline,
        }),
      );
      if (left.length > 0) {
        deps.signalProcessGroup(record.pid, 'SIGKILL');
        for (const pid of left) deps.signalPid(pid, 'SIGKILL');
        yield* Effect.sleep(POLL_MS);
        left = yield* scan;
      }
      if (left.length > 0)
        return yield* Effect.fail(
          new SandboxError({
            message: `The ${record.provider} sandbox for ${record.workspaceId} left processes running (${left.join(', ')}); its files were not touched.`,
          }),
        );
    } else if (deps.identity.platform === 'darwin') {
      // The leader is gone, but detached children may still hold P.
      const left = yield* hostCall(() =>
        findSandboxProcesses(deps.identity, undefined, record.instanceMarker, sandboxDir, record.socketDir),
      );
      if (left.length > 0)
        return yield* Effect.fail(
          new SandboxError({
            message: `Processes of an earlier ${record.provider} sandbox for ${record.workspaceId} still run (${left.join(', ')}).`,
          }),
        );
    }
    yield* hostCall(() => clearStaleLocks(deps.storage, sandboxDir));
    const { socketDir } = record;
    if (socketDir !== undefined && (yield* hostCall(() => deps.verifyOwnedSocketDir(socketDir))))
      yield* hostCall(() => deps.removeShortSocketDir(socketDir));
    yield* hostCall(() => deleteProcessRecord(deps, file));
  });
}
