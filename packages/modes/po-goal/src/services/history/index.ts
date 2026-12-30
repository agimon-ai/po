import { Effect } from 'effect';

import type { GoalHistoryEntry, GoalHistoryPort, HistoryRestart } from '../../types/history';
import { runGoal, goalIo, goalError, type GoalInvocation } from '../goalEffects';
import type { HistoryTransactions } from '../historyStore/transactions';

export class GoalHistoryService implements GoalHistoryPort {
  constructor(
    private readonly store: Pick<GoalHistoryPort, 'list' | 'archive' | 'remove'> &
      Partial<Pick<HistoryTransactions, 'archiveIfCurrent'>>,
    private readonly invocation?: GoalInvocation,
  ) {}

  list(): Promise<GoalHistoryEntry[]> {
    return this.store.list();
  }

  archive(entry: GoalHistoryEntry): Promise<GoalHistoryEntry> {
    return this.store.archive(entry);
  }

  archiveIfCurrent(
    entry: GoalHistoryEntry,
    current: () => boolean,
    verify: Effect.Effect<boolean>,
    commit: () => void,
  ) {
    const accept = (signal?: AbortSignal) =>
      Effect.map(verify, (eligible) => {
        if (!eligible || signal?.aborted || !current()) return false;
        commit();
        return true;
      });
    const store = this.store;
    if (store.archiveIfCurrent)
      return Effect.tryPromise({
        try: (signal) => store.archiveIfCurrent!(entry, () => !signal.aborted && current(), accept(signal)),
        catch: goalError,
      });
    // Legacy injected ports lack transactional rollback. Never accept a stale
    // decision or tombstone an entry that might predate this operation.
    return Effect.gen(function* () {
      if (!current()) return undefined;
      const saved = yield* goalIo(() => store.archive(entry));
      return (yield* accept()) ? saved : undefined;
    });
  }

  remove(id: string): Promise<void> {
    return this.store.remove(id);
  }

  restart(id: string): Promise<HistoryRestart> {
    return runGoal(
      Effect.map(
        goalIo(() => this.store.list()),
        (entries) => {
          const entry = entries.find((candidate) => candidate.id === id);
          if (!entry) throw new Error(`Goal history entry '${id}' was not found.`);
          return {
            historyId: entry.id,
            goalId: globalThis.crypto.randomUUID(),
            objective: entry.objective,
            ...(entry.budget === undefined ? {} : { budget: entry.budget }),
          };
        },
      ),
      this.invocation,
    );
  }
}
