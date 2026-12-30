import { Effect, Exit } from 'effect';

import { GoalHistoryError } from '../../dataTypes/goalErrors';
import type { GoalHistoryDocument, GoalHistoryEntry } from '../../types/history';
import {
  GOAL_HISTORY_MAX_BYTES,
  goalHistorySerializedSize,
  isGoalHistoryEntry,
  pruneGoalHistoryDocument,
  sortGoalHistoryNewestFirst,
} from '../history/historyPolicy';

/** Both hosts run the same read-modify-publish program under their own writer exclusion. */
export abstract class HistoryTransactions {
  protected constructor(private readonly now: () => Date) {}
  protected abstract transaction<A>(program: Effect.Effect<A, Error>): Promise<A>;
  protected abstract read(): Effect.Effect<GoalHistoryDocument, Error>;
  protected abstract write(content: string): Effect.Effect<void, Error>;
  private publish(document: GoalHistoryDocument) {
    if (goalHistorySerializedSize(document) > GOAL_HISTORY_MAX_BYTES)
      throw new GoalHistoryError({ message: 'Goal history exceeds the 1 MiB storage limit.' });
    return this.write(JSON.stringify(document, null, 2) + '\n');
  }
  readDocument(): Promise<GoalHistoryDocument> {
    return this.transaction(this.read());
  }
  list(): Promise<GoalHistoryEntry[]> {
    return this.transaction(Effect.map(this.read(), (doc) => sortGoalHistoryNewestFirst(doc.entries)));
  }
  archive(entry: GoalHistoryEntry): Promise<GoalHistoryEntry> {
    return this.transaction(Effect.map(this.insert(entry), (saved) => saved!));
  }

  /** Conditional publication runs under the same writer exclusion as ordinary
   * archives. Restore the whole preimage (including any pruned entries) on
   * invalidation, never remove by ID or create a tombstone. */
  archiveIfCurrent(
    entry: GoalHistoryEntry,
    current: () => boolean,
    accept: Effect.Effect<boolean>,
  ): Promise<GoalHistoryEntry | undefined> {
    return this.transaction(this.insert(entry, { current, accept }));
  }

  private insert(
    entry: GoalHistoryEntry,
    guard?: { current(): boolean; accept: Effect.Effect<boolean> },
  ): Effect.Effect<GoalHistoryEntry | undefined, Error> {
    if (!isGoalHistoryEntry(entry))
      return Effect.fail(new GoalHistoryError({ message: 'Goal history entries are malformed.' }));
    return Effect.flatMap(this.read(), (document) => {
      if (guard && !guard.current()) return Effect.undefined;
      if (document.tombstones.some((tombstone) => tombstone.id === entry.id))
        throw new GoalHistoryError({ message: `Goal history entry '${entry.id}' was explicitly removed.` });
      const existing = document.entries.find((candidate) => candidate.id === entry.id);
      if (existing) {
        if (guard && (existing.objective !== entry.objective || existing.status !== entry.status))
          return Effect.fail(new GoalHistoryError({ message: 'Goal history already contains a conflicting outcome.' }));
        return guard ? Effect.map(guard.accept, (ok) => (ok ? existing : undefined)) : Effect.succeed(existing);
      }
      const next = {
        ...document,
        entries: [...document.entries, { ...entry }],
        tombstones: [...document.tombstones],
        revision: document.revision + 1,
      };
      pruneGoalHistoryDocument(next, entry.id);
      const publish = this.publish(next);
      if (!guard) return Effect.as(publish, entry);
      const restore = Effect.suspend(() => this.publish(document));
      const readBack = this.read();
      return Effect.gen(function* () {
        const written = yield* Effect.exit(publish);
        if (Exit.isFailure(written)) {
          // Parent-directory fsync may fail *after* rename. Keep the old
          // outcome authoritative even in this ambiguous publication window.
          const visible = yield* readBack;
          if (visible.revision === next.revision && visible.entries.some((value) => value.id === entry.id))
            yield* restore;
          return yield* Effect.failCause(written.cause);
        }
        const accepted = yield* Effect.exit(guard.accept);
        if (Exit.isSuccess(accepted) && accepted.value) return entry;
        yield* restore;
        if (Exit.isFailure(accepted)) return yield* Effect.failCause(accepted.cause);
        return undefined;
      });
    });
  }

  remove(id: string): Promise<void> {
    if (!id) return Promise.reject(new GoalHistoryError({ message: 'Goal history removal requires an id.' }));
    return this.transaction(
      Effect.flatMap(this.read(), (document) => {
        document.entries = document.entries.filter((entry) => entry.id !== id);
        if (!document.tombstones.some((tombstone) => tombstone.id === id))
          document.tombstones.push({ id, removedAt: this.now().toISOString() });
        document.revision += 1;
        pruneGoalHistoryDocument(document);
        return this.publish(document);
      }),
    );
  }
}
