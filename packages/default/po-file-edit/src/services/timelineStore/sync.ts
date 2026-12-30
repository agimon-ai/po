import { BACKGROUND_CONTEXT, fileMutationRunner, getOrThrow, type FileSystem } from '@agimon-ai/po-core/platform';
import { Effect } from 'effect';

import { FileEditFailure } from '../../dataTypes/fileEditErrors';
import type { FileEditEntry, FileEditVersion, TimelineEvent } from '../../types/domain';
import type { ITimelineStore } from '../../types/timelineStore';
import { type AnyTimelineEvent, confirmedChanges, foldEntries, foldVersions, parseTimeline } from '../fileChanges';
import { fileIo, runFileEdit } from '../fileEditIo';
import { followedFileInfo } from '../followedFileInfo';

const LOCK_RETRY_MS = 25;
const LOCK_RETRIES = 400;
/**
 * How long a lock file may sit untouched before a waiter treats it as abandoned.
 *
 * An append writes one line, so a holder that has been there for half a minute
 * is a process that died without unlinking. Without this, that one file would
 * block every later append to the same timeline permanently.
 */
const LOCK_STALE_MS = 30_000;

export class TimelineStore implements ITimelineStore {
  private filePath: string | undefined;

  private readonly warn: (message: string) => void;
  constructor(
    private readonly files: FileSystem,
    warn?: (message: string) => void,
  ) {
    this.warn = warn ?? (() => undefined);
  }

  initialize(filePath: string): void {
    this.filePath = filePath;
  }

  append(event: TimelineEvent): Promise<void> {
    return runFileEdit(undefined, this.appendEffect(event));
  }

  readonly appendEffect = Effect.fnUntraced({ self: this }, function* (event: TimelineEvent) {
    const target = this.requirePath();
    const lockPath = `${target}.lock`;
    yield* Effect.acquireUseRelease(
      this.#acquire(lockPath),
      (acquired) => {
        const write = async () => {
          getOrThrow(await this.files.appendFile(target, `${JSON.stringify(event)}\n`, BACKGROUND_CONTEXT));
        };
        return fileIo(() => (acquired ? write() : fileMutationRunner.forKey(target)(write)));
      },
      (acquired) => (acquired ? Effect.promise(() => this.#release(lockPath)) : Effect.void),
    );
  });

  async list(): Promise<FileEditEntry[]> {
    // Listing shows what was edited, so a path a command only touched is left out.
    return foldEntries(confirmedChanges(await this.events()));
  }

  async versions(filePath: string): Promise<FileEditVersion[]> {
    // Same bar as the listing above: a file's history must not reintroduce the
    // touches the list already left out.
    return foldVersions(confirmedChanges(await this.events()), filePath);
  }

  async clear(): Promise<void> {
    getOrThrow(await this.files.remove(this.requirePath(), { force: true }, BACKGROUND_CONTEXT));
  }

  /** Every recorded change, or none at all when the session has not written yet. */
  private async events(): Promise<AnyTimelineEvent[]> {
    const result = await this.files.readTextFile(this.requirePath(), BACKGROUND_CONTEXT);
    if (!result.ok) {
      if (result.error.code === 'not_found') return [];
      throw result.error;
    }
    return parseTimeline(result.value, (line) =>
      this.warn(`Ignoring malformed file edit timeline line: ${line.slice(0, 200)}`),
    );
  }

  private requirePath(): string {
    if (!this.filePath) throw new Error('Timeline store is not initialized');
    return this.filePath;
  }

  /** Retry only lock contention, never the append itself. */
  readonly #acquire = Effect.fnUntraced({ self: this }, function* (lockPath: string) {
    const writeExclusive = this.files.writeFileWithOptions?.bind(this.files);
    if (writeExclusive === undefined) return false;
    for (let attempt = 0; attempt < LOCK_RETRIES; attempt += 1) {
      const result = yield* fileIo(() => writeExclusive(lockPath, '', { flag: 'wx' }, BACKGROUND_CONTEXT));
      if (result.ok) return true;
      if (result.error.code === 'not_supported') return false;
      if (result.error.code !== 'already_exists') return yield* new FileEditFailure({ cause: result.error });
      if (yield* fileIo(() => this.#breakStale(lockPath))) continue;
      yield* Effect.sleep(LOCK_RETRY_MS);
    }
    return yield* new FileEditFailure({
      cause: new Error(`Timed out acquiring timeline lock ${lockPath}`),
    });
  });

  /** Whether the lock is now free to take, having removed it when its holder is gone. */
  async #breakStale(lockPath: string): Promise<boolean> {
    const stats = await followedFileInfo(this.files, lockPath);
    if (!stats.ok) {
      // Already gone, or another waiter broke it first: either way, try again.
      if (stats.error.code === 'not_found') return true;
      throw stats.error;
    }
    if (Date.now() - stats.value.mtimeMs < LOCK_STALE_MS) return false;
    const removed = await this.files.remove(lockPath, { force: false }, BACKGROUND_CONTEXT);
    if (!removed.ok && removed.error.code !== 'not_found') throw removed.error;
    return true;
  }

  async #release(lockPath: string): Promise<void> {
    const removed = await this.files.remove(lockPath, { force: false }, BACKGROUND_CONTEXT);
    if (!removed.ok && removed.error.code !== 'not_found') {
      this.warn(`Could not remove timeline lock: ${String(removed.error)}`);
    }
  }
}
