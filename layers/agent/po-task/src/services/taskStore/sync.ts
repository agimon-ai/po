import { BACKGROUND_CONTEXT, type FileSystem } from '@agimon-ai/po-core/platform';
import { Cause, Duration, Effect, Exit, Scope, Semaphore } from 'effect';

import type { TaskStoreOptions } from '.';
import { TASK_EVENT, type TaskFailureReporter } from '../../types/telemetry';
import { lockPathFor, tempPathFor } from '../paths';
import { isProcessAlive } from '../processLiveness';

const LOCK_STALE_MS = 10_000;
const LOCK_RETRY_BASE_MS = 10;
const LOCK_RETRY_MAX_MS = 60;
const MISSING_FILE_CODE = 'ENOENT';
const STORE_PATH_ATTRIBUTE = 'store.path';

function codedError(message: string, code?: string): Error {
  const error = new Error(message);
  if (code) Object.assign(error, { code });
  return error;
}
/** Task persistence backed by the injected host filesystem with cross-process advisory locking. */
export class TaskPersistence {
  // Queue peers across store instances before competing for the cross-process lock.
  private static readonly inProcessLocks = new Map<string, { lock: Semaphore.Semaphore; users: number }>();

  private readonly fs: FileSystem;
  constructor(
    private readonly options: TaskStoreOptions,
    private readonly path: () => string,
  ) {
    if (!options.fileSystem) throw new Error('Task persistence requires the session filesystem.');
    this.fs = options.fileSystem;
  }

  private get storePath(): string {
    return this.path();
  }

  private get pid(): number | undefined {
    const pid = this.options.hostProcess?.pid;
    return typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
  }

  private get lockTimeoutMs(): number {
    return this.options.lockTimeoutMs ?? 2000;
  }

  private get report(): TaskFailureReporter | undefined {
    return this.options.report;
  }

  async read(storePath: string): Promise<string> {
    const result = await this.fs.readTextFile(storePath, BACKGROUND_CONTEXT);
    if (result.ok) return result.value;
    throw codedError(result.error.message, result.error.code === 'not_found' ? MISSING_FILE_CODE : result.error.code);
  }

  async write(storePath: string, content: string): Promise<void> {
    const dir = await this.fs.createDir(this.options.path.dirname(storePath), { recursive: true }, BACKGROUND_CONTEXT);
    if (!dir.ok) throw codedError(dir.error.message, dir.error.code);
    const temp = tempPathFor(storePath, this.pid, crypto.randomUUID());
    try {
      const written = await this.fs.writeFile(temp, content, BACKGROUND_CONTEXT);
      if (!written.ok) throw codedError(written.error.message, written.error.code);
      const renamed = await this.fs.renameFile(temp, storePath, BACKGROUND_CONTEXT);
      if (!renamed.ok) throw codedError(renamed.error.message, renamed.error.code);
    } catch (error) {
      await this.remove(temp);
      throw error;
    }
  }

  async remove(recordPath: string): Promise<void> {
    const result = await this.fs.remove(recordPath, { force: true }, BACKGROUND_CONTEXT);
    if (!result.ok && result.error.code !== 'not_found') {
      throw codedError(result.error.message, result.error.code);
    }
  }

  /** Move a corrupt store aside so a fresh write cannot destroy it. */
  async quarantine(storePath: string): Promise<string> {
    const backup = `${storePath}.corrupt.${Date.now()}`;
    const result = await this.fs.renameFile(storePath, backup, BACKGROUND_CONTEXT);
    if (!result.ok) throw codedError(result.error.message, result.error.code);
    return backup;
  }

  async acquireLock(signal?: AbortSignal): Promise<() => Promise<void>> {
    signal?.throwIfAborted();
    const lockPath = lockPathFor(this.storePath);
    const key = this.fs.id + ':' + lockPath;
    const entry = TaskPersistence.inProcessLocks.get(key) ?? { lock: Semaphore.makeUnsafe(1), users: 0 };
    entry.users++;
    TaskPersistence.inProcessLocks.set(key, entry);
    const scope = Scope.makeUnsafe();
    let inProcessReleased = false;
    const releaseInProcess = () => {
      if (inProcessReleased) return;
      inProcessReleased = true;
      Effect.runSync(Scope.close(scope, Exit.void));
      if (--entry.users === 0) TaskPersistence.inProcessLocks.delete(key);
    };
    try {
      await Effect.runPromise(Scope.provide(entry.lock.takeScoped(1), scope), { signal });
      const dir = await this.fs.createDir(
        this.options.path.dirname(this.storePath),
        { recursive: true },
        BACKGROUND_CONTEXT,
      );
      if (!dir.ok) throw codedError(dir.error.message, dir.error.code);
      const deadline = Date.now() + this.lockTimeoutMs;
      const token = crypto.randomUUID();

      for (;;) {
        signal?.throwIfAborted();
        if (!this.fs.writeFileWithOptions) {
          throw codedError('FileSystem does not support exclusive lock creation (wx)', 'not_supported');
        }
        const payload = JSON.stringify({
          ...(this.pid !== undefined ? { pid: this.pid } : {}),
          time: Date.now(),
          token,
        });
        const written = await this.fs.writeFileWithOptions(lockPath, payload, { flag: 'wx' }, BACKGROUND_CONTEXT);
        if (written.ok) {
          let released = false;
          return async () => {
            if (released) return;
            released = true;
            try {
              await this.releaseLock(lockPath, token);
            } finally {
              releaseInProcess();
            }
          };
        }
        if (written.error.code !== 'already_exists') {
          throw codedError(written.error.message, written.error.code);
        }
        // The deadline is checked before breaking a stale lock so a peer that
        // keeps recreating one cannot spin this loop without bound.
        if (Date.now() >= deadline) {
          // Writing lock-free could lose a concurrent update and strand a
          // delegation, so the caller gets an error it can retry instead.
          const timeout = new Error(`Task store lock still held after ${this.lockTimeoutMs}ms; retry the change`);
          this.report?.warn(TASK_EVENT.storeLockTimeout, timeout, { [STORE_PATH_ATTRIBUTE]: this.storePath });
          throw timeout;
        }
        // Clearing a dead holder's lock still goes through the backoff. Yielding
        // on every iteration is what stops a peer that keeps recreating the
        // lock from turning this into a spin.
        await this.breakStaleLock(lockPath);
        const delayMs = LOCK_RETRY_BASE_MS + Math.random() * LOCK_RETRY_MAX_MS;
        const invocation = this.options.invocation;
        const runExit = invocation ? invocation.runExit.bind(invocation) : Effect.runPromiseExit;
        const exit = await runExit(Effect.sleep(Duration.millis(delayMs)), signal ? { signal } : undefined);
        if (Exit.isFailure(exit)) {
          if (signal?.aborted) throw signal.reason;
          if (Cause.hasInterruptsOnly(exit.cause)) throw new Error('Task store lock sleep interrupted.');
          throw Cause.squash(exit.cause);
        }
      }
    } catch (error) {
      releaseInProcess();
      signal?.throwIfAborted();
      throw error;
    }
  }

  /** Remove the lock only while it is still ours, so a broken-and-retaken lock is never released by its old holder. */
  private async releaseLock(lockPath: string, token: string): Promise<void> {
    // Recheck ownership before retrying a transient release failure.
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const holder = JSON.parse(await this.read(lockPath)) as { token?: string };
        if (holder.token === token) await this.remove(lockPath);
        return;
      } catch (error) {
        if ((error as { code?: string })?.code === MISSING_FILE_CODE) return;
        if (attempt === 1)
          this.report?.warn(TASK_EVENT.storeLockBreakFailed, error, { [STORE_PATH_ATTRIBUTE]: lockPath });
      }
    }
  }

  /** Age alone cannot establish that a running writer has stopped committing. */
  private async breakStaleLock(lockPath: string): Promise<boolean> {
    try {
      const read = await this.fs.readTextFile(lockPath, BACKGROUND_CONTEXT);
      if (!read.ok) {
        if (read.error.code !== 'not_found') {
          this.report?.warn(TASK_EVENT.storeLockBreakFailed, new Error(read.error.message), {
            [STORE_PATH_ATTRIBUTE]: lockPath,
          });
        }
        return false;
      }
      let holder: { pid?: number; time?: number } | undefined;
      try {
        holder = JSON.parse(read.value) as { pid?: number; time?: number };
      } catch {
        // A holder may still be writing its record, so only an old unreadable lock is stale.
        holder = undefined;
      }
      let time: number | undefined = holder?.time;
      if (typeof time !== 'number') {
        const stat = this.fs.statInfo
          ? await this.fs.statInfo(lockPath, BACKGROUND_CONTEXT)
          : await this.fs.fileInfo(lockPath, BACKGROUND_CONTEXT);
        if (!stat.ok) {
          if (stat.error.code !== 'not_found') {
            this.report?.warn(TASK_EVENT.storeLockBreakFailed, new Error(stat.error.message), {
              [STORE_PATH_ATTRIBUTE]: lockPath,
            });
          }
          return false;
        }
        time = stat.value.mtimeMs;
      }
      const expired = typeof time === 'number' && Date.now() - time > LOCK_STALE_MS;
      const pid = holder?.pid;
      if (typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 0) {
        if (isProcessAlive(pid, this.options.hostProcess)) return false;
      } else if (!expired) return false;
      // A peer may have replaced the stale record during the stat or liveness probe.
      if ((await this.read(lockPath)) !== read.value) return false;
      const removed = await this.fs.remove(lockPath, { force: true }, BACKGROUND_CONTEXT);
      if (!removed.ok) {
        if (removed.error.code !== 'not_found') {
          this.report?.warn(TASK_EVENT.storeLockBreakFailed, new Error(removed.error.message), {
            [STORE_PATH_ATTRIBUTE]: lockPath,
          });
        }
        return false;
      }
      return true;
    } catch (error) {
      // Losing the race to another breaker is normal; a persistent failure here
      // shows up as the lock timeout above, so this stays a warning.
      if ((error as { code?: string }).code !== MISSING_FILE_CODE) {
        this.report?.warn(TASK_EVENT.storeLockBreakFailed, error, { [STORE_PATH_ATTRIBUTE]: lockPath });
      }
      return false;
    }
  }
}
