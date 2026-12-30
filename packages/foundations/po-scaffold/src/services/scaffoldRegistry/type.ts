import type { ScaffoldSetSource } from '../../types/scaffold';

export interface RegisteredScaffoldSet {
  readonly source: ScaffoldSetSource;
  /** The registering package, shown in Settings. */
  readonly owner: string;
}

/**
 * `po/scaffold`: template sets packages contribute for every session on this host.
 * Register from a host root with `scope.follow(SCAFFOLD_REGISTRY_CONTRACT, ...)` and
 * dispose the registration in the cleanup it returns.
 */
export interface PoScaffoldRegistry {
  /** Throws when another package already registered the id. */
  register(set: ScaffoldSetSource, owner: string): { dispose(): void };
  list(): readonly RegisteredScaffoldSet[];
  /** Incremented on every register and dispose so writers can detect registry churn. */
  generation(): number;
}
