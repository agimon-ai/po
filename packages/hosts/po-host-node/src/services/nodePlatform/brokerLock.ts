import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { BrokerLockLostError } from '../../dataTypes/BrokerLockLostError';

export const BROKER_LOCK_FILE = 'broker.lock';
export const BROKER_LOCK_MUTEX_FILE = 'broker.lock.mutate';

const DEFAULT_MUTEX_TIMEOUT_MS = 10_000;
const DEFAULT_MUTEX_STALE_MS = 30_000;
const MUTEX_RETRY_DELAY_MS = 15;

export interface BrokerLockRecord {
  readonly version: 1;
  readonly ownerId: string;
  readonly generation: number;
  readonly parentPid: number;
  readonly released: boolean;
  readonly startedAt: number;
}

export interface BrokerLockOwnership {
  readonly ownerId: string;
  readonly generation: number;
}

export interface BrokerLockOptions {
  readonly ownerId?: string;
  readonly parentPid?: number;
  readonly isProcessAlive?: (pid: number) => boolean;
  readonly mutexTimeoutMs?: number;
  readonly mutexStaleMs?: number;
}

export function isBrokerProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'EPERM';
  }
}

function parseBrokerLockRecord(text: string): BrokerLockRecord | undefined {
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    if (
      parsed.version !== 1 ||
      typeof parsed.ownerId !== 'string' ||
      parsed.ownerId.length === 0 ||
      typeof parsed.generation !== 'number' ||
      !Number.isInteger(parsed.generation) ||
      parsed.generation < 1 ||
      typeof parsed.parentPid !== 'number' ||
      !Number.isInteger(parsed.parentPid) ||
      typeof parsed.released !== 'boolean' ||
      typeof parsed.startedAt !== 'number'
    ) {
      return undefined;
    }
    return {
      version: 1,
      ownerId: parsed.ownerId,
      generation: parsed.generation,
      parentPid: parsed.parentPid,
      released: parsed.released,
      startedAt: parsed.startedAt,
    };
  } catch {
    return undefined;
  }
}

async function writeAtomicJson(filePath: string, value: unknown): Promise<void> {
  const tempPath = `${filePath}.${crypto.randomUUID()}.tmp`;
  await fs.writeFile(tempPath, `${JSON.stringify(value)}\n`, { mode: 0o600 });
  try {
    await fs.rename(tempPath, filePath);
  } catch (error) {
    try {
      await fs.rm(tempPath, { force: true });
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'Failed to replace broker.lock and remove temporary file.');
    }
    throw error instanceof Error ? error : new Error(String(error), { cause: error });
  }
}

export async function readBrokerLock(directory: string): Promise<BrokerLockRecord | undefined> {
  try {
    const text = await fs.readFile(path.join(directory, BROKER_LOCK_FILE), 'utf8');
    return parseBrokerLockRecord(text);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error instanceof Error ? error : new Error(String(error), { cause: error });
  }
}

export async function withBrokerLockMutex<T>(
  directory: string,
  action: () => Promise<T>,
  options?: Pick<BrokerLockOptions, 'isProcessAlive' | 'mutexTimeoutMs' | 'mutexStaleMs'>,
): Promise<T> {
  const isAlive = options?.isProcessAlive ?? isBrokerProcessAlive;
  const timeoutMs = options?.mutexTimeoutMs ?? DEFAULT_MUTEX_TIMEOUT_MS;
  const staleMs = options?.mutexStaleMs ?? DEFAULT_MUTEX_STALE_MS;
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const mutexPath = path.join(directory, BROKER_LOCK_MUTEX_FILE);
  const deadline = Date.now() + timeoutMs;

  let handle: fs.FileHandle | undefined;
  while (!handle) {
    try {
      handle = await fs.open(mutexPath, 'wx', 0o600);
      await handle.writeFile(JSON.stringify({ pid: process.pid, startedAt: Date.now() }), 'utf8');
      await handle.close();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw error instanceof Error ? error : new Error(String(error), { cause: error });
      }
      try {
        const raw = await fs.readFile(mutexPath, 'utf8');
        const holder = JSON.parse(raw) as { pid?: unknown; startedAt?: unknown };
        const holderPid = typeof holder.pid === 'number' ? holder.pid : -1;
        const holderStartedAt = typeof holder.startedAt === 'number' ? holder.startedAt : 0;
        if (!isAlive(holderPid) || Date.now() - holderStartedAt > staleMs) {
          await fs.rm(mutexPath, { force: true });
          continue;
        }
      } catch {
        // Concurrent unlink or partial write; check staleness by mtime if still present.
        const stat = await fs.stat(mutexPath).catch(() => undefined);
        if (stat && Date.now() - stat.mtimeMs > staleMs) {
          await fs.rm(mutexPath, { force: true });
          continue;
        }
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for ${BROKER_LOCK_MUTEX_FILE} in ${directory}.`);
      }
      await delay(MUTEX_RETRY_DELAY_MS);
    }
  }

  try {
    return await action();
  } finally {
    await fs.rm(mutexPath, { force: true });
  }
}

export async function acquireBrokerLock(
  directory: string,
  options?: BrokerLockOptions,
): Promise<BrokerLockOwnership | undefined> {
  const isAlive = options?.isProcessAlive ?? isBrokerProcessAlive;
  const parentPid = options?.parentPid ?? process.pid;
  return withBrokerLockMutex(
    directory,
    async () => {
      const existing = await readBrokerLock(directory);
      if (existing && !existing.released && isAlive(existing.parentPid)) {
        return undefined;
      }
      const next: BrokerLockRecord = {
        version: 1,
        ownerId: options?.ownerId ?? crypto.randomUUID(),
        generation: (existing?.generation ?? 0) + 1,
        parentPid,
        released: false,
        startedAt: Date.now(),
      };
      await writeAtomicJson(path.join(directory, BROKER_LOCK_FILE), next);
      return { ownerId: next.ownerId, generation: next.generation };
    },
    options,
  );
}

export async function releaseBrokerLock(
  directory: string,
  ownership: BrokerLockOwnership,
  options?: Pick<BrokerLockOptions, 'isProcessAlive' | 'mutexTimeoutMs' | 'mutexStaleMs'>,
): Promise<boolean> {
  return withBrokerLockMutex(
    directory,
    async () => {
      const existing = await readBrokerLock(directory);
      if (
        !existing ||
        existing.released ||
        existing.ownerId !== ownership.ownerId ||
        existing.generation !== ownership.generation
      ) {
        return false;
      }
      await writeAtomicJson(path.join(directory, BROKER_LOCK_FILE), { ...existing, released: true });
      return true;
    },
    options,
  );
}

export async function withBrokerLockGuard<T>(
  directory: string,
  ownership: BrokerLockOwnership,
  action: () => Promise<T>,
  options?: Pick<BrokerLockOptions, 'isProcessAlive' | 'mutexTimeoutMs' | 'mutexStaleMs'>,
): Promise<T> {
  return withBrokerLockMutex(
    directory,
    async () => {
      const existing = await readBrokerLock(directory);
      if (
        !existing ||
        existing.released ||
        existing.ownerId !== ownership.ownerId ||
        existing.generation !== ownership.generation
      ) {
        throw new BrokerLockLostError({ message: 'Broker lock ownership was lost or superseded.' });
      }
      return action();
    },
    options,
  );
}
