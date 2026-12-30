import { Cause, Effect, Exit } from 'effect';

import { type DiBoundaryFailure, DiRefusal } from '../../dataTypes/boundaryFailureErrors';
import { DiRealmMismatchError } from '../../dataTypes/DiRealmMismatchError';
import { diBoundaryCause, diBoundaryFailure, runDiPromise } from '../../schemas/boundaryFailure';
import {
  DI_RUNTIME_INSTANCE_ID,
  DI_TX_PARTICIPANT_SYMBOL,
  type DiTransactionParticipant,
  type DiTransactionStage,
  type AtomicSnapshotCell,
  type DiCellFactory,
  type CellSwapDescriptor,
  type PreparedCellSwap,
} from '../../schemas/transaction';
import { DiPublicationOwner } from '../diPublicationOwner';
import type { PublicationSlot as Slot } from '../diPublicationOwner/type';
interface ReadFence {
  slot: Slot;
  revision: number;
  expected: unknown;
}
interface Write extends ReadFence {
  next: unknown;
}
type Swap = PreparedCellSwap | CellSwapDescriptor;
type TxState = 'open' | 'prepared' | 'committed' | 'failed' | 'aborted';
function ownData(input: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(input, key);
  if (!descriptor || !Object.hasOwn(descriptor, 'value')) throw new TypeError('Expected own data property: ' + key);
  return descriptor.value;
}
function runBoundaryEffect<T>(fn: () => T | Promise<T>): Effect.Effect<T, DiBoundaryFailure> {
  return Effect.suspend(() => {
    try {
      const value = fn();
      if (value !== null && typeof value === 'object' && 'then' in value && typeof value.then === 'function') {
        return Effect.tryPromise({ try: () => value as Promise<T>, catch: diBoundaryFailure });
      }
      return Effect.succeed(value as T);
    } catch (error) {
      return Effect.fail(diBoundaryFailure(error));
    }
  });
}

/** The host keeps the coordinator private and grants only factory to admitted registries. */
export class DiTransactionCoordinator<M> {
  readonly #slots = new WeakMap<object, Slot>();
  readonly #swaps = new WeakMap<object, Write>();
  #busy = false;
  constructor(
    private readonly isTrustedParticipant: (participant: DiTransactionParticipant, metadata: M) => boolean,
    readonly publication = new DiPublicationOwner(),
  ) {}
  #slot(cell: unknown, owner: string): Slot {
    const slot = typeof cell === 'object' && cell !== null ? this.#slots.get(cell) : undefined;
    if (!slot) throw new DiRealmMismatchError({ packageName: owner });
    return slot;
  }
  readonly factory: DiCellFactory = Object.freeze({
    createCell: <S>(initial: S): AtomicSnapshotCell<S> => {
      const slot = this.publication.createSlot(initial);
      const cell = Object.freeze({ read: () => this.publication.snapshot(slot).value as S });
      this.#slots.set(cell, slot);
      return cell;
    },
    replace: <S>(cell: AtomicSnapshotCell<S>, expected: S, next: S): boolean =>
      this.#guard(() => {
        const slot = this.#slot(cell, 'replace');
        const write = { slot, revision: this.publication.snapshot(slot).revision, expected, next };
        return this.publication.commit([write], [write]);
      }),
    createSwap: <S>(cell: AtomicSnapshotCell<S>, expected: S, next: S): PreparedCellSwap => {
      const slot = this.#slot(cell, 'cell');
      const handle = Object.freeze({}) as PreparedCellSwap;
      this.#swaps.set(handle, { slot, revision: this.publication.snapshot(slot).revision, expected, next });
      return handle;
    },
  });
  #extract(input: Swap): Write {
    const minted = this.#swaps.get(input);
    if (minted) return minted;
    const proto = Object.getPrototypeOf(input);
    if (proto !== Object.prototype && proto !== null) throw new TypeError('Expected plain swap');
    const slot = this.#slot(ownData(input, 'cell'), 'descriptor');
    return {
      slot,
      revision: this.publication.snapshot(slot).revision,
      expected: ownData(input, 'expected'),
      next: ownData(input, 'next'),
    };
  }
  #guard<T>(fn: () => T): T {
    // Synchronous reentrancy guard only. Shared publication remains in STM.
    if (this.#busy) throw new DiRefusal({ message: 'Reentrant DI transaction' });
    this.#busy = true;
    try {
      return fn();
    } catch (error) {
      throw diBoundaryCause(error);
    } finally {
      this.#busy = false;
    }
  }
  begin() {
    const id = Symbol('transaction');
    const stages: DiTransactionStage<unknown>[] = [];
    const fences: ReadFence[] = [];
    const writes: Write[] = [];
    // Registration followers can outlive publication. Do not pin prior binding maps through their transaction.
    const releaseSnapshots = () => {
      fences.length = 0;
      writes.length = 0;
    };
    let state: TxState = 'open';
    const check = (required: TxState) => {
      const current = state;
      if (current !== required) throw new Error('Transaction is ' + current);
    };
    const observe = (slot: Slot) => {
      const { revision, value } = this.publication.snapshot(slot);
      fences.push({ slot, revision, expected: value });
    };
    const guard = <T>(fn: () => T): T => this.#guard(fn);

    const abortEffect = (): Effect.Effect<unknown[], DiBoundaryFailure> =>
      Effect.gen(function* () {
        const pending = yield* Effect.try({
          try: () =>
            guard(() => {
              const current = state;
              if (current === 'committed' || current === 'aborted') throw new Error('Transaction is ' + current);
              state = 'aborted';
              releaseSnapshots();
              return stages.splice(0).reverse();
            }),
          catch: diBoundaryFailure,
        });
        const failures: unknown[] = [];
        for (const stage of pending) {
          const exit = yield* Effect.exit(runBoundaryEffect(() => stage.abort()));
          if (Exit.isFailure(exit)) {
            failures.push(diBoundaryCause(Cause.squash(exit.cause)));
          }
        }
        return failures;
      });

    const postCommitEffect = (): Effect.Effect<PromiseSettledResult<void>[], DiBoundaryFailure> =>
      Effect.gen(function* () {
        const pending = yield* Effect.try({
          try: () =>
            guard(() => {
              check('committed');
              return stages.splice(0);
            }),
          catch: diBoundaryFailure,
        });
        const exits = yield* Effect.forEach(
          pending,
          (stage) => Effect.exit(runBoundaryEffect(() => stage.afterCommit?.())),
          { concurrency: 'unbounded' },
        );
        return exits.map((exit): PromiseSettledResult<void> =>
          Exit.isSuccess(exit)
            ? { status: 'fulfilled', value: exit.value }
            : { status: 'rejected', reason: diBoundaryCause(Cause.squash(exit.cause)) },
        );
      });

    return {
      id,
      observe: (cell: AtomicSnapshotCell<unknown>) =>
        guard(() => {
          check('open');
          observe(this.#slot(cell, 'read'));
        }),
      stage: <T>(packageName: string, participant: DiTransactionParticipant<T>, metadata: M) =>
        guard(() => {
          check('open');
          state = 'failed';
          if (!this.isTrustedParticipant(participant, metadata))
            throw new Error('Untrusted participant: ' + packageName);
          if (participant.diRuntimeInstanceId !== DI_RUNTIME_INSTANCE_ID)
            throw new DiRealmMismatchError({ packageName });
          for (const cell of participant.cells) observe(this.#slot(cell, packageName));
          const stage = participant[DI_TX_PARTICIPANT_SYMBOL](id);
          stages.push(stage);
          const view = stage.view;
          state = 'open';
          return view;
        }),
      prepareCommit: (extra: readonly Swap[] = []) =>
        guard(() => {
          check('open');
          state = 'failed';
          let seen: Set<Slot> | undefined;
          const add = (input: Swap) => {
            const write = this.#extract(input);
            seen ??= new Set<Slot>();
            if (seen.has(write.slot)) throw new Error('Duplicate cell target');
            seen.add(write.slot);
            writes.push(write);
            fences.push(write);
          };
          for (const stage of stages) for (const swap of stage.prepareCommit()) add(swap);
          for (const swap of extra) add(swap);
          state = 'prepared';
        }),
      commit: (publish?: Effect.Effect<void>) =>
        guard(() => {
          check('prepared');
          state = 'failed';
          if (!this.publication.commit(fences, writes, publish)) return false;
          state = 'committed';
          releaseSnapshots();
          return true;
        }),
      abort: () => runDiPromise(abortEffect()),
      postCommit: () => runDiPromise(postCommitEffect()),
    };
  }
}
