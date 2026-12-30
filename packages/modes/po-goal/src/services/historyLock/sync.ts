import { BACKGROUND_CONTEXT, type FileSystem } from '@agimon-ai/po-core/platform';
import type { PoHostProcessService } from '@agimon-ai/po-core/sessionProtocol';
import { Effect, Path } from 'effect';

import { GoalHistoryError } from '../../dataTypes/goalErrors';
import { goalIo, runGoal } from '../goalEffects';

const PRIVATE_FILE_MODE = 0o600;
const PRIVATE_DIRECTORY_MODE = 0o700;
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_STALE_MS = 30_000;
const DEFAULT_RETRY_MS = 25;
const LOCK_OWNER_FILE = 'owner.json';
const RETIREMENT_MARKER = '.retiring';

function lockTimeout(path: Path.Path, lockPath: string, phase: 'acquiring' | 'releasing') {
  return new GoalHistoryError({
    message:
      'Timed out ' +
      phase +
      " Goal history lock '" +
      lockPath +
      "'. " +
      "If a crash stranded '" +
      path.join(lockPath, RETIREMENT_MARKER) +
      "', stop all writers sharing this history, verify the owner is gone, then remove only the empty marker directory and retry.",
  });
}

export interface HistoryLockOptions {
  timeoutMs?: number;
  staleMs?: number;
  retryMs?: number;
  now?: () => number;
  pidAlive?: (pid: number) => boolean;
  random?: () => number;
}

interface LockOwner {
  token: string;
  pid: number;
  createdAt: number;
}

export interface HistoryLock {
  path: string;
  token: string;
  release(): Promise<void>;
}

function isPidAlive(pid: number, hostProcess: PoHostProcessService): boolean {
  if (pid === hostProcess.pid) return true;
  if (hostProcess.isProcessAlive) return hostProcess.isProcessAlive(pid);
  if (hostProcess.kill) {
    try {
      hostProcess.kill(pid, 0);
      return true;
    } catch (error) {
      return (error as { code?: string }).code !== 'ESRCH';
    }
  }
  return false;
}

const readOwner = Effect.fnUntraced(function* (fileSystem: FileSystem, lockPath: string) {
  const path = yield* Path.Path;
  const raw = yield* goalIo(() => fileSystem.readTextFile(path.join(lockPath, LOCK_OWNER_FILE), BACKGROUND_CONTEXT));
  if (!raw.ok) {
    if (raw.error.code === 'not_found') return null;
    return yield* Effect.fail(raw.error);
  }
  const parsed: unknown = yield* Effect.orElseSucceed(
    Effect.try({
      try: () => JSON.parse(raw.value),
      catch: (cause) => new GoalHistoryError({ message: 'Invalid goal history lock owner.', cause }),
    }),
    () => null,
  );
  if (!parsed || typeof parsed !== 'object') return null;
  const { token, pid, createdAt } = parsed as Partial<LockOwner>;
  if (
    typeof token !== 'string' ||
    typeof pid !== 'number' ||
    !Number.isSafeInteger(pid) ||
    pid <= 0 ||
    typeof createdAt !== 'number' ||
    !Number.isFinite(createdAt)
  )
    return null;
  return { token, pid, createdAt };
});

// Every remover must win this directory's exclusive retirement marker, then read the
// owner again. Rename takes the marker with it. Never time out another remover's
// marker: a crash here requires offline recovery, not a second racy stale check.
const retire = Effect.fnUntraced(function* (fileSystem: FileSystem, lockPath: string, expected: LockOwner | null) {
  const path = yield* Path.Path;
  const marker = path.join(lockPath, RETIREMENT_MARKER);
  const claimed = yield* goalIo(() =>
    fileSystem.createDir(marker, { mode: PRIVATE_DIRECTORY_MODE, recursive: false }, BACKGROUND_CONTEXT),
  );
  if (!claimed.ok) {
    if (claimed.error.code === 'not_found') return true;
    if (claimed.error.code === 'already_exists') return false;
    return yield* Effect.fail(claimed.error);
  }
  const moved = lockPath + '.retired-' + crypto.randomUUID();
  let detached = false;
  yield* Effect.gen(function* () {
    const owner = yield* readOwner(fileSystem, lockPath);
    if (owner?.token !== expected?.token || owner?.pid !== expected?.pid || owner?.createdAt !== expected?.createdAt)
      return;
    const renamed = yield* goalIo(() => fileSystem.renameFile(lockPath, moved, BACKGROUND_CONTEXT));
    if (!renamed.ok) return yield* Effect.fail(renamed.error);
    detached = true;
  }).pipe(
    Effect.ensuring(
      Effect.promise(() =>
        (detached
          ? fileSystem.remove(moved, { recursive: true, force: true }, BACKGROUND_CONTEXT)
          : fileSystem.remove(marker, { recursive: true, force: true }, BACKGROUND_CONTEXT)
        ).then(
          () => undefined,
          () => undefined,
        ),
      ),
    ),
  );
  return true;
});

const release = Effect.fnUntraced(function* (fileSystem: FileSystem, lockPath: string, token: string) {
  const path = yield* Path.Path;
  const deadline = Date.now() + DEFAULT_TIMEOUT_MS;
  while (Date.now() <= deadline) {
    const owner = yield* readOwner(fileSystem, lockPath);
    if (owner?.token !== token || (yield* retire(fileSystem, lockPath, owner))) return;
    yield* Effect.sleep(DEFAULT_RETRY_MS);
  }
  return yield* Effect.fail(lockTimeout(path, lockPath, 'releasing'));
});

const removeStale = Effect.fnUntraced(function* (
  fileSystem: FileSystem,
  lockPath: string,
  staleMs: number,
  now: number,
  pidAlive: (pid: number) => boolean,
) {
  const owner = yield* readOwner(fileSystem, lockPath);
  if (owner) {
    if (pidAlive(owner.pid)) return;
  } else {
    const stat = yield* goalIo(() => fileSystem.fileInfo(lockPath, BACKGROUND_CONTEXT));
    if (!stat.ok) {
      if (stat.error.code === 'not_found') return;
      return yield* Effect.fail(stat.error);
    }
    if (stat.value.kind !== 'directory' || now - stat.value.mtimeMs < staleMs) return;
  }
  yield* retire(fileSystem, lockPath, owner);
});

// Publish a fully populated directory. A nonempty lock cannot be replaced by
// rename; failed writes and interrupted waits clean up only the private staging path.
const acquire = Effect.fnUntraced(function* (
  fileSystem: FileSystem,
  hostProcess: PoHostProcessService,
  lockPath: string,
  options: HistoryLockOptions = {},
) {
  const path = yield* Path.Path;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const staleMs = options.staleMs ?? DEFAULT_STALE_MS;
  const retryMs = options.retryMs ?? DEFAULT_RETRY_MS;
  const now = options.now ?? Date.now;
  const pidAlive = options.pidAlive ?? ((pid: number) => isPidAlive(pid, hostProcess));
  const random = options.random ?? Math.random;
  const startedAt = now();
  const token = crypto.randomUUID();
  const parent = yield* goalIo(() =>
    fileSystem.createDir(path.dirname(lockPath), { mode: PRIVATE_DIRECTORY_MODE, recursive: true }, BACKGROUND_CONTEXT),
  );
  if (!parent.ok) return yield* Effect.fail(parent.error);
  const staging = lockPath + '.pending-' + token;
  const staged = yield* goalIo(() =>
    fileSystem.createDir(staging, { mode: PRIVATE_DIRECTORY_MODE, recursive: false }, BACKGROUND_CONTEXT),
  );
  if (!staged.ok) return yield* Effect.fail(staged.error);
  return yield* Effect.gen(function* () {
    if (!fileSystem.writeFileWithOptions)
      return yield* Effect.fail(
        new GoalHistoryError({ message: 'Host filesystem does not support exclusive lock owner writes.' }),
      );
    const write = fileSystem.writeFileWithOptions.bind(fileSystem);
    const owner: LockOwner = { token, pid: hostProcess.pid, createdAt: now() };
    const written = yield* goalIo(() =>
      write(
        path.join(staging, LOCK_OWNER_FILE),
        JSON.stringify(owner) + '\n',
        {
          flag: 'wx',
          mode: PRIVATE_FILE_MODE,
        },
        BACKGROUND_CONTEXT,
      ),
    );
    if (!written.ok) return yield* Effect.fail(written.error);
    while (now() - startedAt <= timeoutMs) {
      const created = yield* goalIo(() => fileSystem.renameFile(staging, lockPath, BACKGROUND_CONTEXT));
      if (created.ok) return token;
      const code = created.error.code;
      const nativeCode = created.error.nativeCode;
      if (
        code !== 'already_exists' &&
        code !== 'not_empty' &&
        !(hostProcess.platform === 'win32' && nativeCode === 'EPERM')
      )
        return yield* Effect.fail(created.error);
      yield* removeStale(fileSystem, lockPath, staleMs, now(), pidAlive);
      const remaining = timeoutMs - (now() - startedAt);
      if (remaining <= 0) break;
      // Acquisition masks interruption while claiming directory ownership, never while waiting.
      yield* Effect.interruptible(
        Effect.sleep(Math.min(remaining, retryMs + Math.floor(random() * Math.max(1, retryMs)))),
      );
    }
    return yield* Effect.fail(lockTimeout(path, lockPath, 'acquiring'));
  }).pipe(
    Effect.onError(() =>
      Effect.promise(() =>
        fileSystem.remove(staging, { recursive: true, force: true }, BACKGROUND_CONTEXT).then(
          () => undefined,
          () => undefined,
        ),
      ),
    ),
  );
});

export function acquireHistoryLock(
  path: Path.Path,
  fileSystem: FileSystem,
  hostProcess: PoHostProcessService,
  lockPath: string,
  options: HistoryLockOptions = {},
): Promise<HistoryLock> {
  return runGoal(
    Effect.map(acquire(fileSystem, hostProcess, lockPath, options), (token) => ({
      path: lockPath,
      token,
      release: () => releaseHistoryLock(path, fileSystem, lockPath, token),
    })).pipe(Effect.provideService(Path.Path, path)),
  );
}

export function releaseHistoryLock(
  path: Path.Path,
  fileSystem: FileSystem,
  lockPath: string,
  token: string,
): Promise<void> {
  return runGoal(release(fileSystem, lockPath, token).pipe(Effect.provideService(Path.Path, path)));
}

// The lock directory, not an in-process semaphore, excludes other processes.
export function lockedHistory<A>(
  path: Path.Path,
  fileSystem: FileSystem,
  hostProcess: PoHostProcessService,
  lockPath: string,
  operation: Effect.Effect<A, Error>,
  options?: HistoryLockOptions,
) {
  return Effect.acquireUseRelease(
    acquire(fileSystem, hostProcess, lockPath, options).pipe(Effect.provideService(Path.Path, path)),
    () => Effect.uninterruptible(operation),
    (token) => Effect.orDie(release(fileSystem, lockPath, token).pipe(Effect.provideService(Path.Path, path))),
  );
}

export function withHistoryLock<T>(
  path: Path.Path,
  fileSystem: FileSystem,
  hostProcess: PoHostProcessService,
  lockPath: string,
  operation: () => T | Promise<T>,
  options?: HistoryLockOptions,
): Promise<T> {
  return runGoal(
    lockedHistory(
      path,
      fileSystem,
      hostProcess,
      lockPath,
      goalIo(async () => operation()),
      options,
    ),
  );
}
