import type { DiScopeId, DiNodeKey } from '../../schemas/identity';
import type { AtomicSnapshotCell, DiCellFactory, PreparedCellSwap } from '../../schemas/transaction';

export interface DiTreeTransaction {
  observe(cell: AtomicSnapshotCell<unknown>): void;
  prepareCommit(swaps: readonly PreparedCellSwap[]): void;
  commit(): boolean;
}
export interface DiTreeCoordinator {
  readonly factory: DiCellFactory;
  begin(): DiTreeTransaction;
}
export function diNodeId(treeId: string, scopeId: DiScopeId, nodeKey: DiNodeKey) {
  return JSON.stringify([treeId, scopeId, nodeKey]);
}

export class DiTree {
  readonly #parents: AtomicSnapshotCell<Map<string, string | undefined>>;
  constructor(
    readonly treeId: string,
    readonly root: DiScopeId,
    readonly coordinator: DiTreeCoordinator,
  ) {
    this.#parents = coordinator.factory.createCell(new Map([[root, undefined]]));
  }
  #publish(next: Map<string, string | undefined>) {
    const tx = this.coordinator.begin();
    tx.prepareCommit([this.coordinator.factory.createSwap(this.#parents, this.#parents.read(), next)]);
    if (!tx.commit()) throw new Error('Stale ancestry');
  }
  add(scope: string, parent: string) {
    const next = new Map(this.#parents.read());
    if (next.has(scope) || !next.has(parent)) throw new Error('Invalid scope ancestry');
    next.set(scope, parent);
    this.#publish(next);
  }
  remove(scope: string) {
    const next = new Map(this.#parents.read());
    if (!next.has(scope) || [...next.values()].includes(scope))
      throw new Error('Cannot remove unknown or non-leaf scope');
    next.delete(scope);
    this.#publish(next);
  }
  ancestry(scope: string, tx?: DiTreeTransaction) {
    tx?.observe(this.#parents);
    const parents = this.#parents.read();
    if (!parents.has(scope)) throw new Error('Unknown scope: ' + scope);
    const result: string[] = [];
    for (let id: string | undefined = scope; id !== undefined; id = parents.get(id)) result.push(id);
    return result;
  }
}
