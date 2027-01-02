import type { DiBindingVersion, DiTreeTransaction } from '@agimon-ai/po-di/graph';
import type { PreparedCellSwap } from '@agimon-ai/po-di/transaction';
import type { Context, Effect, Option, Scope } from 'effect';

import type { ScopeViolationError } from '../dataTypes/effectErrors';
import type { PoApiScope } from '../schemas/packageApi';
import type { AnyPoServiceTag } from '../schemas/serviceTag';

/** `host`, `workspace:<id>` or `session:<id>`. */
export type PoScopeKey = 'host' | `workspace:${string}` | `session:${string}`;

export interface PoScopeBinding {
  readonly bindingToken: symbol;
  readonly tag: AnyPoServiceTag;
  readonly value: unknown;
  readonly owner: string;
  readonly scope: PoScopeKey;
}

/** The effective binding a dependent sees changed; `owner` is undefined once nothing provides it. */
export interface PoScopeChange {
  readonly scope: PoScopeKey;
  readonly tagId: string;
  readonly version: number;
  readonly owner: string | undefined;
  readonly dependents: readonly string[];
}

export interface PoScopeSnapshot {
  readonly scopes: readonly {
    readonly key: PoScopeKey;
    readonly level: PoApiScope;
    readonly parent: PoScopeKey | undefined;
    readonly bindings: readonly {
      readonly tagId: string;
      readonly description: string;
      readonly owner: string;
      readonly version: number;
      /** Earlier bindings of the same tag at this scope, waiting for the active one to end. */
      readonly queued: number;
    }[];
  }[];
  readonly dependents: readonly {
    readonly scope: PoScopeKey;
    readonly tagId: string;
    readonly dependent: string;
    /** `inject` dependents remount on a change; `follow` dependents are notified in place. */
    readonly kind: PoDependencyKind;
  }[];
}

export type PoDependencyKind = 'inject' | 'follow';

export interface PoScopeRuntime {
  openWorkspace(workspaceId: string): PoScopeKey;
  openSession(sessionId: string, workspaceId: string): PoScopeKey;
  /** Opens `key` below `parent`, which must be an outer level: a session may sit directly under the host. */
  open(key: PoScopeKey, level: PoApiScope, parent: PoScopeKey): PoScopeKey;
  /** Forgets a workspace or session; its bindings end with their own scopes. */
  closeScope(key: PoScopeKey): void;
  /** The enclosing scope of an open scope; undefined for the host. */
  parent(key: PoScopeKey): PoScopeKey | undefined;
  /** Binds `value` at `scope` until the calling `Scope` closes. */
  bind<TShape>(
    scope: PoScopeKey,
    tag: AnyPoServiceTag & Context.Key<unknown, TShape>,
    value: TShape,
    owner: string,
  ): Effect.Effect<void, ScopeViolationError, Scope.Scope>;
  /** @internal Prepare all stack and winner changes for the caller's transaction. Notify only after commit. */
  prepareBindings(tx: DiTreeTransaction): {
    inherit(scope: PoScopeKey, id: string): void;
    bind(scope: PoScopeKey, tag: AnyPoServiceTag, value: unknown, owner: string, lifetime: Scope.Closeable): void;
    prepareCommit(): { swaps: readonly PreparedCellSwap[]; notify(): void };
    abort(): void;
  };
  lookup(scope: PoScopeKey, tagId: string): Option.Option<PoScopeBinding>;
  /** Every service visible from `scope`, nearer bindings shadowing outer ones. */
  services(scope: PoScopeKey): Context.Context<never>;
  /** @internal */
  bindingVersion(scope: PoScopeKey, tagId: string): DiBindingVersion | undefined;
  version(scope: PoScopeKey, tagId: string): number;
  /**
   * Records that `dependent` reads `tagId` from `scope` until the calling `Scope` closes: an `inject` edge (the
   * default, remount on change) or a `follow` edge (notified in place).
   */
  dependOn(
    dependent: string,
    scope: PoScopeKey,
    tagId: string,
    kind?: PoDependencyKind,
  ): Effect.Effect<void, never, Scope.Scope>;
  retainEdges(dependent: string, scope: PoScopeKey, ids: readonly string[], kind: PoDependencyKind): () => void;
  subscribe(listener: (change: PoScopeChange) => void, tagId?: string): () => void;
  /**
   * Runs `effect` with change notices held back, then emits one notice per affected `(scope, tagId)` whose
   * effective binding differs from before the batch. A generation that commits several contracts at once is
   * seen as one change and never as an intermediate state. Batches nest; only the outermost one flushes.
   */
  batch<A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R>;
  snapshot(): PoScopeSnapshot;
}
