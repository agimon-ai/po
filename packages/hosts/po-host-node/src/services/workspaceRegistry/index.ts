// Node workspace registry API: async file operations plus advisory lockfile helpers.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delayMs } from 'node:timers/promises';

import {
  assertWorkspaceRecord,
  COMMON_DIRECTORY_FILE,
  DIRECTORY_MODE,
  FILE_MODE,
  GIT_DIRECTORY,
  gitFileTarget,
  matchWorkspace,
  parseWorkspaceMarker,
  parseWorkspaceRecords,
  REGISTRY_FILE,
  REGISTRY_LOCK_FILE,
  resolveWorkspaceIdentity,
  serializeWorkspaceRecords,
  withWorkspaceCoordination,
  withWorkspaceDecisionBoundary,
  withWorkspaceDelegationAuthority,
  withWorkspaceInstructions,
  withWorkspaceRecord,
  withWorkspaceSandbox,
  WORKSPACE_MARKER_FILE,
  type SetDecisionBoundaryResult,
  type SetDelegationAuthorityResult,
  type WorkspaceIdentity,
  type WorkspaceIdentityInput,
  type WorkspaceRecord,
  type WorkspaceRegistry,
  type WorkspaceRegistryOptions,
} from '@agimon-ai/po-persist/workspaceRecords';

const DEFAULT_LOCK_TIMEOUT_MS = 5_000;
const DEFAULT_STALE_LOCK_MS = 30_000;
const LOCK_RETRY_MIN_MS = 5;
const LOCK_RETRY_MAX_MS = 40;
const SYNC_SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

export interface WorkspaceRegistryLockOptions {
  readonly timeoutMs?: number;
  readonly staleMs?: number;
}

interface LockPayload {
  readonly pid: number;
  readonly token: string;
  readonly acquiredAt: number;
}

function parseLockPayload(raw: string): LockPayload | undefined {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (
      typeof parsed.pid === 'number' &&
      Number.isInteger(parsed.pid) &&
      parsed.pid > 0 &&
      typeof parsed.token === 'string' &&
      parsed.token !== '' &&
      typeof parsed.acquiredAt === 'number' &&
      Number.isFinite(parsed.acquiredAt)
    ) {
      return { pid: parsed.pid, token: parsed.token, acquiredAt: parsed.acquiredAt };
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function readLockPayloadSync(lockPath: string): LockPayload | undefined {
  try {
    return parseLockPayload(fs.readFileSync(lockPath, 'utf8'));
  } catch {
    return undefined;
  }
}

function tryRecoverStaleLockSync(lockPath: string, staleMs: number): boolean {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(lockPath);
  } catch {
    return false;
  }
  const payload = readLockPayloadSync(lockPath);
  const ageMs = Date.now() - (payload?.acquiredAt ?? stat.mtimeMs);
  const deadOwner = payload !== undefined && !isProcessAlive(payload.pid);
  const expired = ageMs > staleMs;
  if (!deadOwner && !expired) return false;
  // Re-verify before unlinking so we never unlink a freshly replaced lock.
  try {
    const after = fs.lstatSync(lockPath);
    if (after.ino !== stat.ino || after.dev !== stat.dev) return false;
    if (payload !== undefined && readLockPayloadSync(lockPath)?.token !== payload.token) return false;
    fs.unlinkSync(lockPath);
    return true;
  } catch {
    return false;
  }
}

function isErrnoCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && (error as NodeJS.ErrnoException).code === code;
}

function toError(error: unknown, fallbackMessage: string): Error {
  return error instanceof Error ? error : new Error(`${fallbackMessage}: ${String(error)}`, { cause: error });
}

function releaseLockSync(lockPath: string, token: string): void {
  try {
    if (readLockPayloadSync(lockPath)?.token === token) fs.unlinkSync(lockPath);
  } catch (error) {
    // An already-absent lock file counts as a successful release.
    if (isErrnoCode(error, 'ENOENT')) return;
    throw new Error(`Workspace registry lock ${lockPath} could not be released`, { cause: error });
  }
}

/** Acquires the exclusive advisory lockfile beside `workspaces.json` for synchronous callers. */
export function withWorkspaceRegistryLockSync<T>(
  directory: string,
  fn: () => T,
  options: WorkspaceRegistryLockOptions = {},
): T {
  const timeoutMs = options.timeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
  const staleMs = options.staleMs ?? DEFAULT_STALE_LOCK_MS;
  const lockPath = path.join(directory, REGISTRY_LOCK_FILE);
  const registryPath = path.join(directory, REGISTRY_FILE);
  const token = crypto.randomUUID();
  const deadline = Date.now() + timeoutMs;
  try {
    fs.mkdirSync(directory, { recursive: true, mode: DIRECTORY_MODE });
  } catch (error) {
    throw new Error(`${registryPath} could not be saved`, { cause: error });
  }

  let acquired = false;
  let delay = LOCK_RETRY_MIN_MS;
  while (!acquired) {
    try {
      const fd = fs.openSync(lockPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, FILE_MODE);
      try {
        const payload: LockPayload = { pid: process.pid, token, acquiredAt: Date.now() };
        fs.writeFileSync(fd, JSON.stringify(payload));
      } finally {
        fs.closeSync(fd);
      }
      acquired = true;
    } catch (error) {
      if (!isErrnoCode(error, 'EEXIST')) throw toError(error, `${registryPath} could not be saved`);
      if (tryRecoverStaleLockSync(lockPath, staleMs)) continue;
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(`Workspace registry lock timed out after ${timeoutMs}ms: ${lockPath}`);
      }
      Atomics.wait(SYNC_SLEEP_BUFFER, 0, 0, Math.min(delay, remaining));
      delay = Math.min(delay * 2, LOCK_RETRY_MAX_MS);
    }
  }
  try {
    return fn();
  } finally {
    releaseLockSync(lockPath, token);
  }
}

async function readLockPayload(lockPath: string): Promise<LockPayload | undefined> {
  try {
    return parseLockPayload(await fs.promises.readFile(lockPath, 'utf8'));
  } catch {
    return undefined;
  }
}

async function tryRecoverStaleLock(lockPath: string, staleMs: number): Promise<boolean> {
  let stat: fs.Stats;
  try {
    stat = await fs.promises.lstat(lockPath);
  } catch {
    return false;
  }
  const payload = await readLockPayload(lockPath);
  const ageMs = Date.now() - (payload?.acquiredAt ?? stat.mtimeMs);
  const deadOwner = payload !== undefined && !isProcessAlive(payload.pid);
  const expired = ageMs > staleMs;
  if (!deadOwner && !expired) return false;
  // Re-verify before unlinking so we never unlink a freshly replaced lock.
  try {
    const after = await fs.promises.lstat(lockPath);
    if (after.ino !== stat.ino || after.dev !== stat.dev) return false;
    if (payload !== undefined && (await readLockPayload(lockPath))?.token !== payload.token) return false;
    await fs.promises.unlink(lockPath);
    return true;
  } catch {
    return false;
  }
}

async function releaseLock(lockPath: string, token: string): Promise<void> {
  try {
    if ((await readLockPayload(lockPath))?.token === token) await fs.promises.unlink(lockPath);
  } catch (error) {
    // An already-absent lock file counts as a successful release.
    if (isErrnoCode(error, 'ENOENT')) return;
    throw new Error(`Workspace registry lock ${lockPath} could not be released`, { cause: error });
  }
}

/** Acquires the exclusive advisory lockfile beside `workspaces.json` for async callers. */
export async function withWorkspaceRegistryLock<T>(
  directory: string,
  fn: () => Promise<T>,
  options: WorkspaceRegistryLockOptions = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
  const staleMs = options.staleMs ?? DEFAULT_STALE_LOCK_MS;
  const lockPath = path.join(directory, REGISTRY_LOCK_FILE);
  const registryPath = path.join(directory, REGISTRY_FILE);
  const token = crypto.randomUUID();
  const deadline = Date.now() + timeoutMs;
  try {
    await fs.promises.mkdir(directory, { recursive: true, mode: DIRECTORY_MODE });
  } catch (error) {
    throw new Error(`${registryPath} could not be saved`, { cause: error });
  }

  let acquired = false;
  let delay = LOCK_RETRY_MIN_MS;
  while (!acquired) {
    try {
      const handle = await fs.promises.open(
        lockPath,
        fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY,
        FILE_MODE,
      );
      try {
        const payload: LockPayload = { pid: process.pid, token, acquiredAt: Date.now() };
        await handle.writeFile(JSON.stringify(payload), 'utf8');
      } finally {
        await handle.close();
      }
      acquired = true;
    } catch (error) {
      if (!isErrnoCode(error, 'EEXIST')) throw toError(error, `${registryPath} could not be saved`);
      if (await tryRecoverStaleLock(lockPath, staleMs)) continue;
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(`Workspace registry lock timed out after ${timeoutMs}ms: ${lockPath}`);
      }
      await delayMs(Math.min(delay, remaining));
      delay = Math.min(delay * 2, LOCK_RETRY_MAX_MS);
    }
  }
  try {
    return await fn();
  } finally {
    await releaseLock(lockPath, token);
  }
}

async function canonicalPathAsync(target: string): Promise<string> {
  const absolute = path.resolve(target);
  try {
    return await fs.promises.realpath(absolute);
  } catch {
    const parent = path.dirname(absolute);
    if (parent === absolute) return absolute;
    return path.join(await canonicalPathAsync(parent), path.basename(absolute));
  }
}

async function readGitDirectoryAsync(repositoryRoot: string): Promise<string | undefined> {
  const gitPath = path.join(repositoryRoot, GIT_DIRECTORY);
  try {
    const stat = await fs.promises.stat(gitPath);
    if (stat.isDirectory()) return await canonicalPathAsync(gitPath);
    if (!stat.isFile()) return undefined;
    const target = gitFileTarget(repositoryRoot, await fs.promises.readFile(gitPath, 'utf8'), path);
    return target === undefined ? undefined : await canonicalPathAsync(target);
  } catch {
    // Not a git checkout, or one this process cannot read: it has no git data to share.
    return undefined;
  }
}

/** The git data directory shared by every worktree of a repository, if the root is a git checkout. */
export async function gitCommonDirectoryAsync(repositoryRoot: string): Promise<string | undefined> {
  const gitDirectory = await readGitDirectoryAsync(repositoryRoot);
  if (!gitDirectory) return undefined;
  try {
    const relative = (await fs.promises.readFile(path.join(gitDirectory, COMMON_DIRECTORY_FILE), 'utf8')).trim();
    return relative ? await canonicalPathAsync(path.resolve(gitDirectory, relative)) : gitDirectory;
  } catch {
    // A plain checkout has no commondir file; its own git directory is the common one.
    return gitDirectory;
  }
}

/** Durable workspace membership, independent of whether a workspace can currently mount. */
export async function createWorkspaceRegistryAsync(options: WorkspaceRegistryOptions): Promise<WorkspaceRegistry> {
  const notice = options.onNotice ?? ((): void => {});
  const filePath = path.join(options.directory, REGISTRY_FILE);

  const load = async (): Promise<WorkspaceRecord[]> => {
    let raw: string;
    try {
      raw = await fs.promises.readFile(filePath, 'utf8');
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return [];
      notice(`${filePath} could not be read: ${error instanceof Error ? error.message : String(error)}`);
      return [];
    }
    return parseWorkspaceRecords(raw, filePath, notice, path);
  };

  let current = await load();

  const persist = async (next: readonly WorkspaceRecord[]): Promise<void> => {
    const temporary = `${filePath}.${String(process.pid)}.tmp`;
    try {
      await fs.promises.mkdir(options.directory, { recursive: true, mode: DIRECTORY_MODE });
      await fs.promises.writeFile(temporary, serializeWorkspaceRecords(next), { mode: FILE_MODE });
      await fs.promises.rename(temporary, filePath);
    } catch (error) {
      let cleanupFailure: { error: unknown; message: string } | undefined;
      try {
        await fs.promises.rm(temporary, { force: true });
      } catch (cleanupError) {
        const message = `${temporary} could not be removed: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`;
        cleanupFailure = { error: cleanupError, message };
        notice(message);
      }
      throw new Error(
        cleanupFailure
          ? `${filePath} could not be saved (${cleanupFailure.message})`
          : `${filePath} could not be saved`,
        {
          cause: cleanupFailure ? new AggregateError([error, cleanupFailure.error], cleanupFailure.message) : error,
        },
      );
    }
  };

  return {
    list: () => current,
    // Each write starts from the locked file, not from memory: another process or async writer
    // may have changed it since this one last read, and its entries and tombstones must survive.
    async add(record) {
      assertWorkspaceRecord(record, path);
      await withWorkspaceRegistryLock(options.directory, async () => {
        const next = withWorkspaceRecord(await load(), record);
        await persist(next);
        current = next;
      });
    },
    async remove(id) {
      await withWorkspaceRegistryLock(options.directory, async () => {
        const latest = await load();
        const next = latest.filter((held) => held.id !== id);
        if (next.length !== latest.length) await persist(next);
        current = next;
      });
    },
    async setInstructions(id, instructions) {
      await withWorkspaceRegistryLock(options.directory, async () => {
        const next = withWorkspaceInstructions(await load(), id, instructions);
        if (next === undefined) return;
        await persist(next);
        current = next;
      });
    },
    async setSandbox(id, sandbox) {
      await withWorkspaceRegistryLock(options.directory, async () => {
        const next = withWorkspaceSandbox(await load(), id, sandbox);
        if (next === undefined) return;
        await persist(next);
        current = next;
      });
    },
    async setCoordination(id, coordination) {
      await withWorkspaceRegistryLock(options.directory, async () => {
        const next = withWorkspaceCoordination(await load(), id, coordination);
        if (next === undefined) return;
        await persist(next);
        current = next;
      });
    },
    async setDecisionBoundary(id, decisionBoundary, author, expectedRevision): Promise<SetDecisionBoundaryResult> {
      return await withWorkspaceRegistryLock(options.directory, async () => {
        const latest = await load();
        const result = withWorkspaceDecisionBoundary(latest, id, decisionBoundary, author, expectedRevision);
        if (!result.ok) {
          current = latest;
          return result;
        }
        await persist(result.records);
        current = result.records;
        return { ok: true, record: result.record };
      });
    },
    async setDelegationAuthority(
      id,
      nomineeWorkspaceId,
      expectedCoordinationRevision,
    ): Promise<SetDelegationAuthorityResult> {
      return await withWorkspaceRegistryLock(options.directory, async () => {
        const latest = await load();
        const result = withWorkspaceDelegationAuthority(latest, id, nomineeWorkspaceId, expectedCoordinationRevision);
        if (!result.ok) {
          current = latest;
          return result;
        }
        await persist(result.records);
        current = result.records;
        return { ok: true, record: result.record };
      });
    },
    withLock(fn) {
      return withWorkspaceRegistryLock(options.directory, async () => {
        let latest = await load();
        current = latest;
        return await fn({
          get latest() {
            return latest;
          },
          async setCoordination(id, coordination) {
            const next = withWorkspaceCoordination(latest, id, coordination);
            if (next === undefined) return undefined;
            await persist(next);
            latest = next;
            current = next;
            return next.find((record) => record.id === id);
          },
          async setDecisionBoundary(id, decisionBoundary, author, expectedRevision) {
            const result = withWorkspaceDecisionBoundary(latest, id, decisionBoundary, author, expectedRevision);
            if (!result.ok) return result;
            await persist(result.records);
            latest = result.records;
            current = result.records;
            return { ok: true, record: result.record };
          },
          async setDelegationAuthority(id, nomineeWorkspaceId, expectedCoordinationRevision) {
            const result = withWorkspaceDelegationAuthority(
              latest,
              id,
              nomineeWorkspaceId,
              expectedCoordinationRevision,
            );
            if (!result.ok) return result;
            await persist(result.records);
            latest = result.records;
            current = result.records;
            return { ok: true, record: result.record };
          },
        });
      });
    },
  };
}

/** The workspace id recorded in a checkout's git data, if any. */
export async function readWorkspaceMarkerAsync(checkoutRoot: string): Promise<string | undefined> {
  const commonDirectory = await gitCommonDirectoryAsync(checkoutRoot);
  if (commonDirectory === undefined) return undefined;
  try {
    return parseWorkspaceMarker(await fs.promises.readFile(path.join(commonDirectory, WORKSPACE_MARKER_FILE), 'utf8'));
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
    throw error instanceof Error ? error : new Error(String(error), { cause: error });
  }
}

/**
 * Records a workspace id in a checkout's git data so the workspace keeps its id when the
 * repository moves. A checkout without git data has nowhere to keep it; returns false.
 */
export async function writeWorkspaceMarkerAsync(checkoutRoot: string, id: string): Promise<boolean> {
  const commonDirectory = await gitCommonDirectoryAsync(checkoutRoot);
  if (commonDirectory === undefined) return false;
  await fs.promises.writeFile(path.join(commonDirectory, WORKSPACE_MARKER_FILE), `${id}\n`, { mode: FILE_MODE });
  return true;
}

async function pathExistsAsync(target: string): Promise<boolean> {
  try {
    await fs.promises.access(target);
    return true;
  } catch {
    return false;
  }
}

/**
 * Decides which workspace a checkout belongs to, respecting an optional declaration.
 * An exact root match wins, then shared marker membership. A checkout joins a matched
 * workspace whose root still exists, or replaces its missing root after a move.
 * Unmatched declarations get fresh ids rather than reusing another sibling's marker.
 */
export async function identifyWorkspaceAsync(
  input: WorkspaceIdentityInput & { readonly exists?: (root: string) => boolean | Promise<boolean> },
): Promise<WorkspaceIdentity> {
  const match = matchWorkspace(input);
  const exists = input.exists ?? pathExistsAsync;
  const ownerExists = match?.kind === 'owner' ? await exists(match.record.root) : false;
  return resolveWorkspaceIdentity(input, match, ownerExists, crypto.randomUUID);
}
