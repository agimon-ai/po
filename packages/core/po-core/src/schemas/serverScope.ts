import { defineServiceContract, type PoApiScope, type PoServiceContract } from '@agimon-ai/po-contract/serverContract';

import type { BrainOwner, BrainServicesSnapshot } from './brain';

export { defineServiceContract };
export type { PoServiceContract, PoServiceContractTag } from '@agimon-ai/po-contract/serverContract';

/**
 * The server inversion-of-control tree: host, then one scope per workspace, then one per session.
 *
 * A contract names an abstract service and the one level whose plugin binds the concrete value; every
 * descendant level sees that value through its Effect `Context`. A level never sees a contract bound
 * below it.
 */
export const PO_SERVER_SCOPE_SERVICE = 'po/server-scope';

/** Outermost first, so a lower index is an ancestor level. */
export const PO_SERVER_SCOPE_LEVELS: readonly PoApiScope[] = ['host', 'workspace', 'session'];

/** Names one shared value. Array parts stay distinct, so `['a', 1]` and `'a,1'` are different keys. */
export type PoServerResourceKey = string | readonly (string | number | boolean | null)[];

/**
 * Values one plugin build shares across every level it runs at in one hub.
 *
 * The first level to acquire a key creates its value; each acquiring level releases it when that
 * level unwinds, and the last release disposes it with the `dispose` the creating call passed. The
 * store belongs to the hub, never to a module, so two hubs in one process share nothing. A new build of
 * the plugin has its own store, so a session running the old build keeps what it acquired until it
 * closes.
 */
export interface PoServerResources {
  acquire<T>(
    key: PoServerResourceKey,
    create: () => T | Promise<T>,
    dispose?: (value: T) => void | Promise<void>,
    options?: {
      readonly scope?: 'hub' | 'level' | 'authority';
      readonly dependsOn?: readonly PoServiceContract<unknown>[];
      readonly authorityKey?: string;
    },
  ): Promise<T>;
}

/** One held share of a value; releasing it twice is a no-op. */
export interface PoServerResourceLease<T> {
  readonly value: T;
  release(): Promise<void>;
}

/** What one plugin build shares in this hub, seen from one scope. The native mount is its caller. */
export interface PoServerPluginShare<TRoots> {
  acquire<T>(
    key: PoServerResourceKey,
    create: () => T | Promise<T>,
    dispose?: (value: T) => void | Promise<void>,
    options?: Parameters<PoServerResources['acquire']>[3],
  ): Promise<PoServerResourceLease<T>>;
  /** Reserve before building, promote at commit, finish after physical disposal. */
  prepare?(levels: readonly PoApiScope[]): void;
  commit?(): void;
  disposed?(): void;
  /** Marks this scope as running the plugin and holding `roots` for the scopes inside it, until withdrawn. */
  run(roots: TRoots): () => void;
  /** What every scope running the plugin, from the `from` level out to this scope's parent, holds; innermost first. */
  outer(from: PoApiScope): readonly TRoots[];
}

/** Detached registration provenance carried through global election and binding mirrors. */
export interface PoServiceBindingMetadata {
  readonly owner: BrainOwner;
  readonly contracts: readonly PoServiceContract<unknown>[];
}

/** Retain only detached public provenance, never structural contract extras or type carriers. */
export function projectServiceBindingMetadata(metadata: PoServiceBindingMetadata): PoServiceBindingMetadata {
  return {
    owner: {
      kind: metadata.owner.kind,
      packageName: metadata.owner.packageName,
      origin: metadata.owner.origin,
    },
    contracts: metadata.contracts.map(({ name, scope, description, projectionOf }) => ({
      ...(typeof projectionOf === 'string' ? { projectionOf } : {}),
      name,
      scope,
      ...(description === undefined ? {} : { description }),
    })),
  };
}

/** A typed server event: listeners hear its payload in the scopes it travels through. */
export interface PoServerEvent<TPayload> {
  readonly name: string;
  /** Type carrier only; never set at runtime. */
  readonly _payload?: TPayload;
}

export function defineServerEvent<TPayload>(name: string): PoServerEvent<TPayload> {
  return { name };
}

/** A synchronous question the nearest answering scope settles; it replaces an event with a return value. */
export interface PoServerQuery<TInput, TAnswer> {
  readonly name: string;
  /** Type carriers only; never set at runtime. */
  readonly _input?: TInput;
  readonly _answer?: TAnswer;
}

export function defineServerQuery<TInput, TAnswer>(name: string): PoServerQuery<TInput, TAnswer> {
  return { name };
}

/** What a plugin sees of the scope it is mounted in. Registrations end with the plugin's generation. */
export interface PoServerScopeService {
  /** Stable for this scope's lifetime. Matches snapshot().scope.id without collecting a snapshot. */
  readonly id: string;
  readonly level: PoApiScope;
  /** The package this plugin generation belongs to, as the host recorded it. Providers attribute calls by it. */
  readonly owner: BrainOwner;
  /** Detached current scope and ancestry only, without reading service values. */
  snapshot(): BrainServicesSnapshot;
  /** Successfully installed implementations at this level. Missing revisions cannot establish compatibility. */
  loadedPackages?(): readonly { packageName: string; contentRevision: string | null }[];
  /**
   * Bind the concrete value of a contract owned by this level, visible here and in every descendant.
   * The binding ends with the calling plugin's generation; the resolved disposer withdraws it earlier.
   */
  provide<T>(contract: PoServiceContract<T>, value: T): Promise<() => Promise<void>>;
  /** The value visible for the contract on this scope's ancestor path, if any. */
  resolve<T>(contract: PoServiceContract<T>): T | undefined;
  /** Deliver an event to listeners in this scope, then in each enclosing scope. */
  emit<T>(event: PoServerEvent<T>, payload: T): void;
  /** Deliver an event to listeners in this scope and every scope beneath it; siblings never hear it. */
  broadcast<T>(event: PoServerEvent<T>, payload: T): void;
  /** Listen in this scope, where `emit` from here or below and `broadcast` from here or above arrive. */
  on<T>(event: PoServerEvent<T>, listener: (payload: T) => void): () => void;
  /** Answer a query asked in this scope or beneath it; `undefined` passes it to the next answerer. */
  answer<I, A>(query: PoServerQuery<I, A>, answerer: (input: I) => A | undefined): () => void;
  /** The first answer from this scope outward, or `undefined` when no answerer settles it. */
  ask<I, A>(query: PoServerQuery<I, A>, input: I): A | undefined;
  /**
   * Runs `attach` with the value visible for `contract` now and whenever it changes; the previous
   * attachment's cleanup runs first. Stops with this plugin generation, or earlier through the returned stop.
   */
  follow<T>(contract: PoServiceContract<T>, attach: (value: T) => (() => void) | void): () => void;
  /** Detach synchronously, retaining borrowed resources until outstanding requests drain. */
  followLeased?<T>(contract: PoServiceContract<T>, attach: (value: T) => (() => void) | void): () => void;
  /** Wait for outstanding borrows before destructive cleanup and attachment to the latest provider. */
  followDeferredDestructive?<T>(contract: PoServiceContract<T>, attach: (value: T) => (() => void) | void): () => void;
  /** Runs `cleanup` when this plugin generation closes. */
  own(cleanup: () => void | Promise<void>): void;
}

/**
 * Each level's own scope service, as the key an Effect plugin injects it by. Every level binds it, so
 * a plugin reads the scope it mounted at: `resolve` for a dependency it can run without, `on` for events.
 */
export const PO_SERVER_SCOPE_CONTRACT = defineServiceContract<PoServerScopeService>()(PO_SERVER_SCOPE_SERVICE, {
  scope: 'host',
  description: 'Resolve optional contracts, emit and listen to events in the scope this plugin mounted at.',
});

/** Only the generation identity and borrow admission cross a provider binding. */
export interface PoProviderGate {
  readonly generationId: number;
  readonly open: boolean;
  admitBorrow(): boolean;
  drainBorrows?(ms: number, signal?: AbortSignal): Promise<void>;
}

/** The host passes this capability from its scope to its registry. Swap receipts stay opaque. */
export interface PoHostCellFactory {
  createCell<S>(initial: S): { read(): S };
  replace<S>(cell: { read(): S }, expected: S, next: S): boolean;
  /** @internal Host implementations retain the coordinator's branded swap type. */
  createSwap<S>(cell: { read(): S }, expected: S, next: S): import('@agimon-ai/po-di/transaction').PreparedCellSwap;
  createSwap<S>(cell: { read(): S }, expected: S, next: S): object;
}
