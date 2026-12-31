import { Effect, Schema } from 'effect';

import { LOCK_DIR_NAME, LOCK_RETRY_MS, LOCK_TIMEOUT_MS, SPARO_DIR_NAME, STATE_FILE_NAME } from '../constants/index.js';
import { SparoError } from '../dataTypes/sparoErrors.js';
import { WorktreeState } from '../schemas/index.js';
import type { WorktreeStateType } from '../schemas/index.js';
import { hasCode, type ScopedFileSystem } from './fileSystem.js';

const ALREADY_EXISTS = 'EEXIST';
const NOT_FOUND = 'ENOENT';

/**
 * State lives inside git's own directories so it follows the worktree and never shows up in `git status`:
 * per-checkout state in `<worktree git dir>/sparo/`, the cross-worktree lock in `<git common dir>/sparo/`.
 */
export class WorktreeStateStore {
  constructor(
    private readonly fs: ScopedFileSystem,
    private readonly signal: AbortSignal,
  ) {}
  statePath(gitDir: string): Promise<string> {
    return this.fs.join(gitDir, SPARO_DIR_NAME, STATE_FILE_NAME);
  }

  async read(gitDir: string): Promise<WorktreeStateType | undefined> {
    const file = await this.statePath(gitDir);
    let content: string;
    try {
      content = await this.fs.read(file);
    } catch (error) {
      if (hasCode(error, NOT_FOUND) || hasCode(error, 'not_found')) return undefined;
      throw new SparoError({ code: 'INVALID_STATE', message: `Cannot read ${file}`, cause: error });
    }
    let raw: unknown;
    try {
      raw = JSON.parse(content);
    } catch (error) {
      throw new SparoError({ code: 'INVALID_STATE', message: `${file} is not valid JSON`, cause: error });
    }
    const parsed = Schema.decodeUnknownResult(WorktreeState)(raw);
    if (parsed._tag === 'Failure')
      throw new SparoError({
        code: 'INVALID_STATE',
        message: `${file}: ${parsed.failure.message}`,
        cause: parsed.failure,
      });
    return parsed.success;
  }

  async write(gitDir: string, state: WorktreeStateType): Promise<void> {
    const file = await this.statePath(gitDir);
    await this.fs.createDir(await this.fs.join(gitDir, SPARO_DIR_NAME), true);
    await this.fs.write(file, `${JSON.stringify(state, null, 2)}\n`);
  }

  /** Serialises worktree creation and removal across processes with an atomic mkdir lock. */
  async withLock<T>(commonDir: string, action: () => Promise<T>, timeoutMs = LOCK_TIMEOUT_MS): Promise<T> {
    const lockDir = await this.fs.join(commonDir, SPARO_DIR_NAME, LOCK_DIR_NAME);
    await this.fs.createDir(await this.fs.join(commonDir, SPARO_DIR_NAME), true);
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      try {
        this.signal.throwIfAborted();
        await this.fs.createDir(lockDir, false);
        break;
      } catch (error) {
        if (!hasCode(error, ALREADY_EXISTS)) throw error;
        if (Date.now() >= deadline) {
          throw new SparoError({
            code: 'LOCK_TIMEOUT',
            message: `Another sparo process holds ${lockDir}. Remove it if no sparo command is running.`,
          });
        }
        await abortableDelay(LOCK_RETRY_MS, this.signal);
      }
    }
    try {
      this.signal.throwIfAborted();
      return await action();
    } finally {
      await this.fs.remove(lockDir);
    }
  }
}

async function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  try {
    await Effect.runPromise(Effect.sleep(ms), { signal });
  } catch (error) {
    if (signal.aborted) throw signal.reason;
    throw error;
  }
}
