import {
  DI_RUNTIME_INSTANCE_ID,
  DI_TX_PARTICIPANT_SYMBOL,
  type DiCellFactory,
  type DiTransactionParticipant,
} from '../../schemas/serverTransaction';

export interface TransactionRegistryState<S> {
  readonly staged: boolean;
  readonly aborted: boolean;
  read(): S;
  update(change: (current: S) => S): void;
}

// Only a verified generation receives this grant. Build the participant in the host module,
// even when the service builder was loaded through a different package entry point.
interface RegistryGrant extends DiCellFactory {
  createHostRegistry<S, T extends object>(
    initial: S,
    build: (state: TransactionRegistryState<S>) => T,
    afterCommit?: (current: S, previous: S) => void | Promise<void>,
  ): T & DiTransactionParticipant<T>;
}

export function registryGrant(factory: DiCellFactory): DiCellFactory {
  const grant: RegistryGrant = {
    createCell: (initial) => factory.createCell(initial),
    replace: (cell, expected, next) => factory.replace(cell, expected, next),
    createSwap: (cell, expected, next) => factory.createSwap(cell, expected, next),
    createHostRegistry: (initial, build, afterCommit) =>
      createTransactionRegistry(factory, initial, build, afterCommit),
  };
  return Object.freeze(grant);
}

/** Changes must return new snapshots. Live notifications remain the responsibility of the service. */
export function createTransactionRegistry<S, T extends object>(
  factory: DiCellFactory,
  initial: S,
  build: (state: TransactionRegistryState<S>) => T,
  afterCommit?: (current: S, previous: S) => void | Promise<void>,
): T & DiTransactionParticipant<T>;
export function createTransactionRegistry<S, T extends object>(
  factory: DiCellFactory | undefined,
  initial: S,
  build: (state: TransactionRegistryState<S>) => T,
  afterCommit?: (current: S, previous: S) => void | Promise<void>,
): T & Partial<DiTransactionParticipant<T>>;
export function createTransactionRegistry<S, T extends object>(
  factory: DiCellFactory | undefined,
  initial: S,
  build: (state: TransactionRegistryState<S>) => T,
  afterCommit?: (current: S, previous: S) => void | Promise<void>,
): T & Partial<DiTransactionParticipant<T>> {
  if (!factory) {
    let current = initial;
    return build({
      staged: false,
      aborted: false,
      read: () => current,
      update: (change) => {
        current = change(current);
      },
    });
  }
  const grant = factory as Partial<RegistryGrant>;
  if (grant.createHostRegistry) return grant.createHostRegistry(initial, build, afterCommit);
  const cell = factory.createCell(initial);
  const live: TransactionRegistryState<S> = {
    staged: false,
    aborted: false,
    read: () => cell.read(),
    update(change) {
      const previous = cell.read();
      const next = change(previous);
      if (next !== previous && !factory.replace(cell, previous, next)) throw new Error('Registry write conflict');
    },
  };
  const participant: DiTransactionParticipant<T> = {
    diRuntimeInstanceId: DI_RUNTIME_INSTANCE_ID,
    cells: Object.freeze([cell]),
    [DI_TX_PARTICIPANT_SYMBOL]() {
      // Promote retained views and disposal handles in the same turn as the data, before follower rebinding.
      const committed = factory.createCell(false);
      // Retained views must not pin old snapshots or their generation-owned callbacks.
      let snapshots: { previous: S; draft: S } | undefined = { previous: cell.read(), draft: cell.read() };
      let prepared = false;
      let aborted = false;
      const view = build({
        get aborted() {
          return aborted;
        },
        get staged() {
          return !committed.read();
        },
        read() {
          if (committed.read()) return live.read();
          if (!snapshots) throw new Error('Registry transaction aborted');
          return snapshots.draft;
        },
        update(change) {
          if (committed.read()) return live.update(change);
          if (!snapshots || prepared) throw new Error('Registry transaction closed');
          snapshots.draft = change(snapshots.draft);
        },
      });
      return {
        view,
        prepareCommit() {
          if (!snapshots || prepared) throw new Error('Registry transaction closed');
          prepared = true;
          const { previous, draft } = snapshots;
          const swaps = [factory.createSwap(committed, false, true)];
          if (draft !== previous) swaps.push(factory.createSwap(cell, previous, draft));
          return swaps;
        },
        abort() {
          aborted = true;
          snapshots = undefined;
        },
        afterCommit() {
          if (!snapshots) return;
          const { previous, draft } = snapshots;
          snapshots = undefined;
          if (draft !== previous) return afterCommit?.(draft, previous);
        },
      };
    },
  };
  const service = build(live);
  const result: T = Object.create(Object.getPrototypeOf(service), Object.getOwnPropertyDescriptors(service));
  return Object.freeze(Object.defineProperties(result, Object.getOwnPropertyDescriptors(participant)));
}
