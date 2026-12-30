import type { SqliteDatabase, SqliteExecutor } from '@agimon-ai/po-contract/sqlite';
import { Cause, Effect, Exit } from 'effect';

import { MeshDecodeError, MeshInvariantError, MeshStorageError } from '../dataTypes/meshErrors.js';
import {
  admitMutation,
  type ElectionState,
  type VoterChange,
  type Eviction,
  type Addition,
  type ChangeCertificate,
  type ElectionStorage,
  type Lease,
  type Timing,
  type Transition,
  type Vote,
} from './election.js';

/** Persist the pre-addition shape so existing eviction rows need no migration.
 * Only this storage boundary uses the historical `eviction` key.
 */
type StoredVoterChange = Omit<VoterChange, 'change'> & { eviction: Eviction | Addition };
type StoredCertificate = StoredVoterChange & {
  votes: (StoredVoterChange & { voter: string; signature: string })[];
};
type StoredElectionState = Omit<ElectionState, 'pendingChange' | 'committedChanges'> & {
  pendingChange: StoredVoterChange | null;
  committedChanges: StoredCertificate[];
};

function storeChange<T extends VoterChange>(value: T): Omit<T, 'change'> & StoredVoterChange {
  const { change, ...rest } = value;
  const { kind: _kind, ...authorization } = change;
  return { ...rest, eviction: authorization };
}

function loadChange<T extends StoredVoterChange>(value: T): Omit<T, 'eviction'> & VoterChange {
  const { eviction, ...rest } = value;
  return {
    ...rest,
    change: eviction.added !== undefined ? { ...eviction, kind: 'add' } : { ...eviction, kind: 'evict' },
  };
}

export function serializeElectionState(state: ElectionState): string {
  const stored: StoredElectionState = {
    ...state,
    pendingChange: state.pendingChange && storeChange(state.pendingChange),
    committedChanges: state.committedChanges.map((certificate) => ({
      ...storeChange(certificate),
      votes: certificate.votes.map(storeChange),
    })),
  };
  return JSON.stringify(stored);
}

/** Trusted local storage only. Wire input still needs independent validation. */
export function deserializeElectionState(serialized: string): ElectionState {
  const stored = JSON.parse(serialized) as StoredElectionState;
  return {
    ...stored,
    pendingChange: stored.pendingChange && loadChange(stored.pendingChange),
    committedChanges: stored.committedChanges.map((certificate): ChangeCertificate => ({
      ...loadChange(certificate),
      votes: certificate.votes.map(loadChange),
    })),
  };
}

export type NetworkDatabase = SqliteDatabase;
export type NetworkTransaction = SqliteExecutor;

/** Open the database through the injected po/sqlite service at the composition root.
 * Full state includes terms, votes, grants, promises, accepted changes and fences.
 * All writers must use this transaction boundary, never re-enter the database.
 */
export const openSqliteElectionStorage = Effect.fnUntraced(function* (
  database: NetworkDatabase,
  seed: (network: string) => ElectionState,
) {
  yield* Effect.tryPromise({
    try: () =>
      database.exec('CREATE TABLE IF NOT EXISTS po_network_voter (network TEXT PRIMARY KEY, state_json TEXT NOT NULL)'),
    catch: (cause) => new MeshStorageError({ cause }),
  }).pipe(Effect.uninterruptible);
  function transact<T>(
    network: string,
    update: (state: ElectionState) => Transition<T>,
    effect?: (transaction: NetworkTransaction, result: T) => Promise<void>,
  ) {
    return Effect.tryPromise({
      try: () =>
        database.transaction(async (transaction) => {
          const row = await transaction.get<{ state_json: string }>(
            'SELECT state_json FROM po_network_voter WHERE network = ?',
            network,
          );
          let state: ElectionState;
          if (row) {
            try {
              state = deserializeElectionState(row.state_json);
            } catch (cause) {
              throw new MeshDecodeError({ cause });
            }
          } else state = seed(network);
          if (state.roster.network !== network)
            throw new MeshInvariantError({ cause: new Error('Election network mismatch') });
          const next = update(structuredClone(state));
          await transaction.run(
            'INSERT OR REPLACE INTO po_network_voter VALUES (?, ?)',
            network,
            serializeElectionState(next.state),
          );
          await effect?.(transaction, next.result);
          return next.result;
        }),
      catch: (cause) =>
        cause instanceof MeshDecodeError || cause instanceof MeshInvariantError
          ? cause
          : new MeshStorageError({ cause }),
    }).pipe(Effect.uninterruptible);
  }
  return {
    transact,
    mutate(
      network: string,
      lease: Lease,
      now: number,
      timing: Timing,
      verifyVote: (vote: Vote) => boolean,
      effect: (transaction: NetworkTransaction) => Promise<void>,
    ) {
      return transact(
        network,
        (state) => admitMutation(state, lease, now, timing, verifyVote),
        async (transaction, admitted) => {
          if (admitted) await effect(transaction);
        },
      );
    },
  };
});

export async function createSqliteElectionStorage(
  database: NetworkDatabase,
  seed: (network: string) => ElectionState,
): Promise<
  ElectionStorage & {
    mutate(
      network: string,
      lease: Lease,
      now: number,
      timing: Timing,
      verifyVote: (vote: Vote) => boolean,
      effect: (transaction: NetworkTransaction) => Promise<void>,
    ): Promise<boolean>;
  }
> {
  const storage = await runStorage(openSqliteElectionStorage(database, seed));
  return {
    transact: (network, update) => runStorage(storage.transact(network, update)),
    mutate: (...params) => runStorage(storage.mutate(...params)),
  };
}

export const runStorage = async <A>(
  operation: Effect.Effect<A, MeshStorageError | MeshDecodeError | MeshInvariantError>,
) => {
  const exit = await Effect.runPromiseExit(operation);
  if (Exit.isSuccess(exit)) return exit.value;
  const failure = Cause.squash(exit.cause);
  throw failure instanceof MeshStorageError ||
    failure instanceof MeshDecodeError ||
    failure instanceof MeshInvariantError
    ? failure.cause
    : failure;
};
