import { piAgentDirectory } from '@agimon-ai/po-core/piSettings';
import { BACKGROUND_CONTEXT, type FileSystem } from '@agimon-ai/po-core/platform';
import { SUBAGENT_CHILD_ENV, SUBAGENT_PARENT_SESSION_ENV } from '@agimon-ai/po-session/childProcess';
import type { Path } from 'effect';

import { STORE_SCHEMA_VERSION, type TaskDocument } from '../../models/task';
import { RETENTION_MS } from '../taskStore/completions';

export const STORE_PATH_ENV = 'PO_TASK_STORE';

const STORE_DIR_NAME = 'po-task';
const STORE_FILE_NAME = 'tasks.json';

/** Resolve the tree root without relying on extension startup order. */
export function resolveSessionKey(
  rootSessionId: string,
  env: Readonly<Record<string, string | undefined>> = {},
): string {
  if (!env[SUBAGENT_CHILD_ENV]) return rootSessionId;
  const parentSessionId = env[SUBAGENT_PARENT_SESSION_ENV]?.trim();
  if (!parentSessionId) throw new Error(`${SUBAGENT_PARENT_SESSION_ENV} is required in a subagent child`);
  return parentSessionId;
}

/** Resolve one root session tree to a task document under the Pi agent directory. */
export function resolveStorePath(
  path: Path.Path,
  cwd: string = '/',
  env: Readonly<Record<string, string | undefined>> = {},
  sessionKey: string = 'standalone',
): string {
  const override = env[STORE_PATH_ENV]?.trim();
  if (override) return path.resolve(cwd, override);

  const trimmedSessionKey = sessionKey.trim();
  if (!trimmedSessionKey) throw new Error('po-task session id cannot be blank');
  const configured = env.PI_CODING_AGENT_DIR?.trim();
  const home = env.HOME ?? (configured && path.isAbsolute(configured) ? configured : undefined);
  if (!home) throw new Error('Task store requires an admitted home directory');
  return path.join(piAgentDirectory(env, home, path), STORE_DIR_NAME, trimmedSessionKey, STORE_FILE_NAME);
}

/** Whether a deliberate unscoped task-store override is active. */
export function hasStorePathOverride(env: Readonly<Record<string, string | undefined>> = {}): boolean {
  return Boolean(env[STORE_PATH_ENV]?.trim());
}

export interface StoreSweepResult {
  removed: string[];
  errors: string[];
}

/** Unknown formats and unfinished work must survive inactivity, including failed work. */
function isArchivedDocument(parsed: unknown, now: number): boolean {
  if (!parsed || typeof parsed !== 'object') return false;
  // The last successful cleanup removes the marker. Unknown or interrupted queues must survive.
  if ('transcriptQueue' in parsed) return false;
  const document = parsed as Partial<TaskDocument>;
  if (document.version !== STORE_SCHEMA_VERSION || !Array.isArray(document.tasks)) return false;
  if (
    document.completionEvents !== undefined &&
    (!Array.isArray(document.completionEvents) ||
      document.completionEvents.some((event) => !(Date.parse(event?.occurredAt) < now - RETENTION_MS)))
  )
    return false;
  return document.tasks.every(
    (task) =>
      task &&
      Number.isSafeInteger(task.id) &&
      task.id > 0 &&
      typeof task.subject === 'string' &&
      (task.status === 'completed' || task.status === 'deleted') &&
      task.delegation?.delivery !== 'pending' &&
      (task.delegation === undefined ||
        task.delegation?.state === 'completed' ||
        task.delegation?.state === 'failed' ||
        task.delegation?.state === 'cancelled'),
  );
}

/** Delete expired archived sibling stores, preserving unfinished, active or unknown stores. */
export async function sweepStoreFiles(
  path: Path.Path,
  currentStorePath: string,
  ttlMs: number,
  now: number = Date.now(),
  fileSystem?: FileSystem,
  hostProcess?: { readonly pid: number },
): Promise<StoreSweepResult> {
  const result: StoreSweepResult = { removed: [], errors: [] };
  if (!fileSystem) return result;
  const currentSessionDirectory = path.dirname(currentStorePath);
  const storeDirectory = path.dirname(currentSessionDirectory);
  const entriesResult = await fileSystem.listDir(storeDirectory, BACKGROUND_CONTEXT);
  if (!entriesResult.ok) {
    if (entriesResult.error.code === 'not_found') return result;
    result.errors.push(`Could not read task store directory ${storeDirectory}: ${entriesResult.error.message}`);
    return result;
  }

  if (!fileSystem.writeFileWithOptions) return result;

  for (const entry of entriesResult.value) {
    const sessionDirectory = path.join(storeDirectory, entry.name);
    const candidate = path.join(sessionDirectory, STORE_FILE_NAME);
    if (sessionDirectory === currentSessionDirectory) continue;
    let locked = false;
    let removed = false;
    try {
      // Claim the same lock as writers before reading. An access-only check
      // could delete unfinished work committed between the read and removal.
      const lockResult = await fileSystem.writeFileWithOptions(
        lockPathFor(candidate),
        JSON.stringify({
          ...(hostProcess && Number.isSafeInteger(hostProcess.pid) && hostProcess.pid > 0
            ? { pid: hostProcess.pid }
            : {}),
          time: Date.now(),
        }),
        { flag: 'wx' },
        BACKGROUND_CONTEXT,
      );
      if (!lockResult.ok) {
        if (lockResult.error.code === 'already_exists' || lockResult.error.code === 'not_found') continue;
        result.errors.push(`Could not sweep task store ${candidate}: ${lockResult.error.message}`);
        continue;
      }
      locked = true;
      const readResult = await fileSystem.readTextFile(candidate, BACKGROUND_CONTEXT);
      if (!readResult.ok) {
        if (readResult.error.code === 'not_found') continue;
        result.errors.push(`Could not sweep task store ${candidate}: ${readResult.error.message}`);
        continue;
      }
      const parsed: unknown = JSON.parse(readResult.value);
      if (!isArchivedDocument(parsed, now)) continue;
      const statResult = fileSystem.statInfo
        ? await fileSystem.statInfo(candidate, BACKGROUND_CONTEXT)
        : await fileSystem.fileInfo(candidate, BACKGROUND_CONTEXT);
      if (!statResult.ok) {
        if (statResult.error.code === 'not_found') continue;
        result.errors.push(`Could not sweep task store ${candidate}: ${statResult.error.message}`);
        continue;
      }
      if (now - statResult.value.mtimeMs <= ttlMs) continue;
      const rmResult = await fileSystem.remove(sessionDirectory, { recursive: true, force: true }, BACKGROUND_CONTEXT);
      if (!rmResult.ok) {
        if (rmResult.error.code === 'not_found') continue;
        result.errors.push(`Could not sweep task store ${candidate}: ${rmResult.error.message}`);
        continue;
      }
      removed = true;
      result.removed.push(sessionDirectory);
    } catch (error) {
      if ((error as { code?: string }).code === 'ENOENT') continue;
      result.errors.push(`Could not sweep task store ${candidate}: ${String(error)}`);
    } finally {
      if (locked && !removed) {
        try {
          const unlockResult = await fileSystem.remove(lockPathFor(candidate), { force: true }, BACKGROUND_CONTEXT);
          if (!unlockResult.ok && unlockResult.error.code !== 'not_found') {
            result.errors.push(`Could not release task store sweep lock ${candidate}: ${unlockResult.error.message}`);
          }
        } catch (error) {
          result.errors.push(`Could not release task store sweep lock ${candidate}: ${String(error)}`);
        }
      }
    }
  }
  return result;
}

const SWEEP_INTERVAL_MS = 60 * 60 * 1000;

/** Limit sibling scans to once per directory per root lifetime and hour. */
export function createStoreSweeper(path: Path.Path, fileSystem?: FileSystem, hostProcess?: { readonly pid: number }) {
  const lastSweeps = new Map<string, number>();
  return (currentStorePath: string, ttlMs: number, now = Date.now()): Promise<StoreSweepResult> | undefined => {
    const storeDirectory = path.dirname(path.dirname(currentStorePath));
    const last = lastSweeps.get(storeDirectory);
    if (last !== undefined && now - last < SWEEP_INTERVAL_MS) return undefined;
    lastSweeps.set(storeDirectory, now);
    return sweepStoreFiles(path, currentStorePath, ttlMs, now, fileSystem, hostProcess);
  };
}

export function lockPathFor(storePath: string): string {
  return `${storePath}.lock`;
}

/** A unique suffix keeps two writers in one process from sharing a temp file. */
export function tempPathFor(storePath: string, pid?: number, suffix?: string): string {
  const pidPart = typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 0 ? `.${pid}` : '';
  return `${storePath}.tmp${pidPart}${suffix ? `.${suffix}` : ''}`;
}
