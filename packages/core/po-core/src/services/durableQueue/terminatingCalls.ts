/**
 * A Set of tool call ids whose every change is mirrored to a durable store, so a restart restores which
 * calls must terminate their round (plan P4: both terminatingCalls copies persisted, reconciled on restart).
 */
export type TerminatingCopy = 'runtime' | 'host';

export interface TerminatingCallsStore {
  load(copy: TerminatingCopy): Promise<readonly string[]>;
  save(copy: TerminatingCopy, ids: readonly string[]): Promise<void>;
}

/** Bounded: a session never needs more than this many pending terminating calls. */
const MAX_TERMINATING_CALLS = 256;

export class PersistedIdSet extends Set<string> {
  #save: ((ids: readonly string[]) => void) | undefined;

  /** Attach the durable writer and merge ids restored from the store. Later changes are written through. */
  bind(restored: readonly string[], save: (ids: readonly string[]) => void): void {
    for (const id of restored) super.add(id);
    this.#save = save;
    if (restored.length > 0) this.#flush();
  }

  override add(id: string): this {
    const had = this.has(id);
    super.add(id);
    while (this.size > MAX_TERMINATING_CALLS) super.delete(this.values().next().value as string);
    if (!had) this.#flush();
    return this;
  }

  override delete(id: string): boolean {
    const removed = super.delete(id);
    if (removed) this.#flush();
    return removed;
  }

  override clear(): void {
    const had = this.size > 0;
    super.clear();
    if (had) this.#flush();
  }

  #flush(): void {
    this.#save?.([...this]);
  }
}

/** Serialize durable writes so the last state always wins, and report failures without throwing. */
export function serializedWriter<T = readonly string[]>(
  write: (value: T) => Promise<void>,
  report: (error: unknown) => void,
): (value: T) => void {
  let chain: Promise<void> = Promise.resolve();
  let pending: { value: T } | undefined;
  return (value) => {
    pending = { value };
    chain = chain.then(async () => {
      const next = pending;
      if (next === undefined) return;
      pending = undefined;
      await write(next.value).catch(report);
    });
  };
}
