import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import files, { type FileHandle } from 'node:fs/promises';
import path from 'node:path';

import type { HistoryOwnership, HistoryOwnershipLease } from '@agimon-ai/po-persist';

// Fixed on-disk lock identity shared with sandbox handoff; renaming it breaks dead-owner recovery.
const LOCK_SUFFIX = '.po-v4.lock';
const LOCK_VERSION = 1;
const LOCK_FORMAT = 'po-v4-history-ownership';

interface HistoryLockRecord {
  version: 1;
  format: 'po-v4-history-ownership';
  pid: number;
  sourcePath: string;
  token: string;
}

interface HeldHistoryLock {
  lockPath: string;
  token: string;
  handle: FileHandle;
}

export interface HistoryOwnershipOptions {
  /** Checks managed writers before each write is admitted. */
  assertQuiescent?: (sourcePath: string) => void | Promise<void>;
}

// sync: historyOwnershipLockPath is a published synchronous path API; runtime acquisition uses the async resolver below.
function canonicalSourcePath(sourcePath: string): string {
  const absolute = path.resolve(sourcePath);
  if (fs.existsSync(absolute)) return fs.realpathSync(absolute);
  const segments = [path.basename(absolute)];
  let parent = path.dirname(absolute);
  while (!fs.existsSync(parent)) {
    segments.unshift(path.basename(parent));
    parent = path.dirname(parent);
  }
  return path.join(fs.realpathSync(parent), ...segments);
}

async function canonicalSourcePathAsync(sourcePath: string): Promise<string> {
  const absolute = path.resolve(sourcePath);
  try {
    return await files.realpath(absolute);
  } catch (error) {
    if (!isFileSystemError(error) || error.code !== 'ENOENT') throw error;
    const parent = path.dirname(absolute);
    if (parent === absolute) throw error;
    return path.join(await canonicalSourcePathAsync(parent), path.basename(absolute));
  }
}

/** Resolve aliases so every writer contends for the same lock. */
export function historyOwnershipLockPath(sourcePath: string): string {
  return `${canonicalSourcePath(sourcePath)}${LOCK_SUFFIX}`;
}

function isHistoryObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function assertIndependentRegularFile(sourcePath: string, label: string): Promise<boolean> {
  let stat;
  try {
    stat = await files.stat(sourcePath);
  } catch (error) {
    if (isFileSystemError(error) && error.code === 'ENOENT') return false;
    throw error;
  }
  if (!stat.isFile() || stat.nlink !== 1) throw new Error(`${label} must be an independent regular file`);
  return true;
}

async function assertSqliteSource(sourcePath: string): Promise<void> {
  if (!(await assertIndependentRegularFile(sourcePath, 'SQLite history'))) return;
  const descriptor = await files.open(sourcePath, 'r');
  try {
    const header = Buffer.alloc(16);
    if (
      (await descriptor.read(header, 0, header.length, 0)).bytesRead !== header.length ||
      header.toString('utf8') !== 'SQLite format 3\u0000'
    )
      throw new Error(`History ownership source is not SQLite: ${sourcePath}`);
  } finally {
    await descriptor.close();
  }
}

function isFileSystemError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && typeof (error as NodeJS.ErrnoException).code === 'string';
}

function readTokenSync(lockPath: string): string | undefined {
  try {
    // sync: write fence, ownership check and write admission must not yield to dispose/release.
    const value = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as Partial<HistoryLockRecord>;
    return typeof value.token === 'string' ? value.token : undefined;
  } catch {
    return undefined;
  }
}

async function readToken(lockPath: string): Promise<string | undefined> {
  try {
    const value = JSON.parse(await files.readFile(lockPath, 'utf8')) as Partial<HistoryLockRecord>;
    return typeof value.token === 'string' ? value.token : undefined;
  } catch {
    return undefined;
  }
}

/** A dead owner is recoverable only when the entire lock record is recognizable. */
async function readRecoverableLock(lockPath: string, sourcePath: string): Promise<HistoryLockRecord | undefined> {
  try {
    const stat = await files.lstat(lockPath);
    if (!stat.isFile() || stat.nlink !== 1) return undefined;
    const value: unknown = JSON.parse(await files.readFile(lockPath, 'utf8'));
    if (
      !isHistoryObject(value) ||
      value.version !== LOCK_VERSION ||
      value.format !== LOCK_FORMAT ||
      value.sourcePath !== sourcePath ||
      !Number.isSafeInteger(value.pid) ||
      (value.pid as number) <= 0 ||
      typeof value.token !== 'string' ||
      !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/iu.test(value.token)
    )
      return undefined;
    return value as unknown as HistoryLockRecord;
  } catch {
    return undefined;
  }
}

function ownerMayBeAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !(isFileSystemError(error) && error.code === 'ESRCH');
  }
}
/** A guard left by a dead acquirer can be retired without touching its source lock. */
async function retireDeadGuard(guard: string): Promise<boolean> {
  try {
    const stat = await files.lstat(guard);
    if (!stat.isDirectory()) return false;
    const entries = await files.readdir(guard);
    // An empty guard might still belong to a process killed between mkdir and
    // publishing its marker. Fail closed rather than race a new acquirer.
    if (entries.length !== 1 || !/^owner-[\da-f-]{36}\.json$/iu.test(entries[0]!)) return false;
    const marker = path.join(guard, entries[0]!);
    const markerStat = await files.lstat(marker);
    if (!markerStat.isFile() || markerStat.nlink !== 1) return false;
    const owner: unknown = JSON.parse(await files.readFile(marker, 'utf8'));
    if (!isHistoryObject(owner) || !Number.isSafeInteger(owner.pid) || (owner.pid as number) <= 0) return false;
    if (ownerMayBeAlive(owner.pid as number)) return false;
    // Only the process that unlinks this unique marker may retire the directory.
    // Other cleaners see a newly empty guard and refuse to remove it.
    await files.unlink(marker);
    await files.rmdir(guard);
    return true;
  } catch {
    return false;
  }
}

/** All new acquirers hold this guard until their ownership record is durable. */
async function withAcquisitionGuard<T>(lockPath: string, acquire: () => Promise<T>): Promise<T> {
  const guard = `${lockPath}.recovery`;
  try {
    await files.mkdir(guard, { mode: 0o700 });
  } catch (error) {
    if (!isFileSystemError(error) || error.code !== 'EEXIST' || !(await retireDeadGuard(guard))) throw error;
    await files.mkdir(guard, { mode: 0o700 });
  }
  const marker = path.join(guard, `owner-${randomUUID()}.json`);
  try {
    await files.writeFile(marker, JSON.stringify({ pid: process.pid }), { flag: 'wx', mode: 0o600 });
    return await acquire();
  } finally {
    await files.rm(marker, { force: true });
    await files.rmdir(guard);
  }
}

/** Called only under the acquisition guard, before publishing a new owner. */
async function recoverDeadOwner(lockPath: string, sourcePath: string): Promise<boolean> {
  try {
    const record = await readRecoverableLock(lockPath, sourcePath);
    if (!record || ownerMayBeAlive(record.pid)) return false;
    const before = await files.lstat(lockPath);
    if ((await readRecoverableLock(lockPath, sourcePath))?.token !== record.token || ownerMayBeAlive(record.pid))
      return false;
    const current = await files.lstat(lockPath);
    if (before.dev !== current.dev || before.ino !== current.ino) return false;
    // The owner is gone, and other recoverers cannot remove this lock while
    // the guard is held. Other acquirers still contend on the exclusive wx open.
    await files.unlink(lockPath);
    return true;
  } catch (error) {
    if (isFileSystemError(error) && error.code === 'ENOENT') return false;
    throw error;
  }
}

async function releaseLock(lockPath: string, token: string, handle: FileHandle): Promise<void> {
  await handle.close();
  // Recovery only retires a lock after its recorded owner has exited, so that
  // owner cannot be here releasing it concurrently. A replaced lock is ambiguous.
  if ((await readToken(lockPath)) === token) await files.rm(lockPath, { force: true });
}

function createLease(
  lock: HeldHistoryLock,
  sourcePath: string,
  assertQuiescent: (sourcePath: string) => void | Promise<void>,
): HistoryOwnershipLease {
  let released = false;
  let releasePromise: Promise<void> | undefined;
  return {
    assertQuiescent: () => {
      if (released) throw new Error('History ownership lease has been released');
      // sync: write fence, ownership check and write admission must not yield to dispose/release.
      const held = fs.fstatSync(lock.handle.fd);
      // sync: write fence, ownership check and write admission must not yield to dispose/release.
      const current = fs.statSync(lock.lockPath);
      if (held.dev !== current.dev || held.ino !== current.ino || readTokenSync(lock.lockPath) !== lock.token) {
        throw new Error('History ownership lock was replaced');
      }
      return assertQuiescent(sourcePath);
    },
    release: () => {
      if (releasePromise) return releasePromise;
      released = true;
      releasePromise = releaseLock(lock.lockPath, lock.token, lock.handle);
      return releasePromise;
    },
  };
}

/**
 * Creates the history owner used by runtime writers for a SQLite session file.
 * Complete locks left by a dead process are recovered under an exclusive guard.
 * A live owner or an ambiguous sidecar still blocks acquisition.
 */
export function createHistoryOwnership(options: HistoryOwnershipOptions = {}): HistoryOwnership {
  const assertQuiescent = options.assertQuiescent ?? (() => undefined);
  return {
    async acquire(sourcePath: string): Promise<HistoryOwnershipLease> {
      const absoluteSourcePath = await canonicalSourcePathAsync(sourcePath);
      const lockPath = `${absoluteSourcePath}${LOCK_SUFFIX}`;
      const token = randomUUID();
      const record: HistoryLockRecord = {
        version: LOCK_VERSION,
        format: LOCK_FORMAT,
        pid: process.pid,
        sourcePath: absoluteSourcePath,
        token,
      };
      let lock: HeldHistoryLock | undefined;
      try {
        await files.mkdir(path.dirname(lockPath), { recursive: true, mode: 0o700 });
        const held = await withAcquisitionGuard(lockPath, async () => {
          let handle: FileHandle;
          try {
            handle = await files.open(lockPath, 'wx', 0o600);
          } catch (error) {
            if (
              !isFileSystemError(error) ||
              error.code !== 'EEXIST' ||
              !(await recoverDeadOwner(lockPath, absoluteSourcePath))
            )
              throw error;
            handle = await files.open(lockPath, 'wx', 0o600);
          }
          const opened = { lockPath, token, handle };
          lock = opened;
          await handle.writeFile(`${JSON.stringify(record)}\n`, 'utf8');
          await handle.sync();
          return opened;
        });
        await assertSqliteSource(absoluteSourcePath);
        return createLease(held, absoluteSourcePath, assertQuiescent);
      } catch (error) {
        if (lock) {
          try {
            await releaseLock(lock.lockPath, lock.token, lock.handle);
          } catch {
            // Preserve the acquisition failure and never remove a replaced lock.
          }
        }
        if (isFileSystemError(error) && error.code === 'EEXIST') {
          throw new Error(`History ownership lock already exists or is ambiguous: ${lockPath}`, {
            cause: error,
          });
        }
        throw error;
      }
    },
  };
}
