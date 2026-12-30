import type { SessionDeadline } from './sessionDeadlines';

export type DeadlineName =
  | SessionDeadline
  | 'calendar'
  | 'calendar-worker'
  | 'recovery'
  | 'outbox'
  | 'audit-retention'
  | 'retention'
  | 'ledger-flush'
  | 'ledger-reconcile'
  | 'blob-gc'
  | 'workspace-sync'
  | 'transfer-recovery'
  | 'purge'
  | 'socket-expiry'
  | 'billing-reconcile';

type Slot = { at: number; gen: number };
type State = { generation: number; slots: Partial<Record<DeadlineName, Slot>> };
const KEY = 'po-do-deadlines-v1';

export function setSlot(state: State, name: DeadlineName, at: number): number {
  if (!Number.isSafeInteger(at) || at < 0) throw new RangeError('Invalid deadline');
  const gen = ++state.generation;
  if (!Number.isSafeInteger(gen)) throw new RangeError('Deadline generation exhausted');
  state.slots[name] = { at, gen };
  return gen;
}

/** One alarm owner per object. Commit the slot map and physical alarm together. */
export class DoDeadlines {
  constructor(private readonly storage: Pick<DurableObjectStorage, 'transaction'>) {}

  get(name: DeadlineName): Promise<Slot | undefined> {
    return this.update(({ slots }) => slots[name], true);
  }

  update<T>(change: (state: State, tx: DurableObjectTransaction) => T | Promise<T>, readOnly = false): Promise<T> {
    return this.storage.transaction(async (tx) => {
      const state: State = (await tx.get<State>(KEY)) ?? { generation: 0, slots: {} };
      const result = await change(state, tx);
      if (readOnly) return result;
      await tx.put(KEY, state);
      const earliest = Math.min(...Object.values(state.slots).map(({ at }) => at));
      // A zero deadline is immediately due, but workerd requires a positive alarm timestamp.
      if (Number.isFinite(earliest)) await tx.setAlarm(Math.max(1, earliest));
      else await tx.deleteAlarm();
      return result;
    });
  }

  /** Replace only lanes owned by a serialized scheduler, preserving all other owners. */
  async reconcile(snapshot: Partial<Record<DeadlineName, number | null>>): Promise<void> {
    await this.update((state) => {
      for (const name of Object.keys(snapshot) as DeadlineName[]) {
        const at = snapshot[name];
        if (at === null) delete state.slots[name];
        else if (at !== undefined) setSlot(state, name, at);
        else throw new RangeError('Invalid deadline');
      }
    });
  }

  async set(name: DeadlineName, at: number): Promise<number> {
    return this.update((state) => setSlot(state, name, at));
  }

  cancelAll(): Promise<void> {
    return this.update((state) => {
      state.slots = {};
    });
  }

  clearIfGen(name: DeadlineName, capturedGen: number): Promise<boolean> {
    return this.update(({ slots }) => {
      if (slots[name]?.gen !== capturedGen) return false;
      delete slots[name];
      return true;
    });
  }

  /** Rearm even on an early wake. Unacknowledged work remains durable. */
  due(now: number): Promise<Array<[DeadlineName, Slot]>> {
    return this.update(({ slots }) =>
      (Object.entries(slots) as Array<[DeadlineName, Slot]>)
        .filter(([, slot]) => slot.at <= now)
        .sort(([, a], [, b]) => a.at - b.at),
    );
  }
}
