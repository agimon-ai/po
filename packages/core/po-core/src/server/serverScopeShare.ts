/**
 * What one plugin build shares across a server scope tree: keyed values, and the roots each level
 * running the build holds for the levels inside it.
 *
 * DESIGN PATTERNS:
 * - The outermost scope keeps one store per build, so every level of one hub sees the same values and
 *   no two hubs ever do. An idle store is dropped, so builds a reload replaced do not accumulate.
 */

import { DiSharedPool, type DiHeldKey, type DiResourceOptions } from '@agimon-ai/po-di/lifecycle';

import { ExclusiveRetirementIncompleteError } from '../dataTypes/serverScopeErrors';
import type { PoApiScope } from '../schemas/packageApi';
import {
  PO_SERVER_SCOPE_LEVELS,
  type PoServerPluginShare,
  type PoServerResourceKey,
  type PoServerResources,
} from '../schemas/serverScope';
import type { PoScopeRuntime, PoScopeKey } from './effectScopeRuntime';
import { LIVE_FACTORY_TIMEOUT_MS, withTimeout } from './liveImport';
import type { HeldLevel } from './pluginMount';

/** What a share reads from a scope in the tree. */
export interface ShareLevel {
  readonly level: PoApiScope;
  readonly label: string;
  readonly disposed: boolean;
}

export interface ShareMetadata {
  readonly generationId?: number;
  readonly packageName?: string;
  readonly effectiveBuildIdentity?: string | null;
  readonly injected?: ReadonlyMap<string, number>;
  readonly stopFirst?: boolean;
  readonly signal?: AbortSignal;
  readonly authorityKey?: string;
  /** Resolves dependency versions from staged candidate state when mounting inside a publication. */
  readonly dependencyResolver?: (contractId: string) => NonNullable<DiResourceOptions['dependsOn']>[number] | undefined;
}

interface Running {
  readonly roots: unknown;
  readonly key?: DiHeldKey;
  readonly build: string;
}

/** @internal Active module tokens are pinned only until the last generation and resource release. */
export class PluginShare {
  readonly token = Symbol();
  readonly releases = new Set<() => Promise<void>>();
  readonly running = new Map<ShareLevel, Running[]>();
  reservations = 0;
  constructor(readonly pool = new DiSharedPool()) {}
  get idle(): boolean {
    return !this.reservations && !this.releases.size && !this.running.size;
  }
}

/** @internal */
export interface PluginShareInput {
  readonly metadata?: ShareMetadata;
  readonly pool?: DiSharedPool;
  readonly generationId?: number;
  readonly held?: Set<DiHeldKey>;
  readonly dependencyFingerprint?: string;
  readonly dependency?: (id: string) => NonNullable<DiResourceOptions['dependsOn']>[number] | undefined;
  /** The plugin build whose share this is. */
  readonly owner: object;
  /** The scope that reads the share. */
  readonly scope: ShareLevel;
  /** That scope's ancestors, nearest first. */
  readonly outer: readonly ShareLevel[];
  /** The outermost scope's stores. */
  readonly stores: Map<object, PluginShare>;
  readonly notice?: (message: string) => void;
}

const depth = (level: PoApiScope): number => PO_SERVER_SCOPE_LEVELS.indexOf(level);

let buildsSeen = 0;
const builds = new Map<object, number>();
/** Recent build labels for diagnostics only. Eviction cannot change pool identity or admission. */
export function buildOf(owner: object): string {
  let build = builds.get(owner);
  if (build === undefined) build = ++buildsSeen;
  builds.delete(owner);
  builds.set(owner, build);
  if (builds.size > 256) builds.delete(builds.keys().next().value!);
  return `build#${build}`;
}
// One module can be admitted through multiple roots. Attribute the exact declaration, never the plugin name.
interface BuildSource {
  readonly rootFingerprint: string;
  readonly urlFingerprint: string;
  readonly watchGeneration: number;
  readonly snapshot?: string;
  readonly contentHash?: string;
}
const sources = new WeakMap<
  object,
  { source: BuildSource; record: (fields: Record<string, string | number>) => void }
>();
export function registerBuildSource(
  declaration: object,
  plugin: object,
  source: BuildSource,
  record: (fields: Record<string, string | number>) => void,
): string {
  sources.set(declaration, { source, record });
  return buildOf(plugin);
}
export const buildSource = (declaration?: object) => declaration && sources.get(declaration);

const nameOf = (owner: object): string | undefined => {
  const name = (owner as { name?: unknown }).name;
  return typeof name === 'string' ? name : undefined;
};

/** An ancestor scope currently running a build of the same package. */
export interface AncestorBuildOwner<TRoots = unknown> {
  readonly ancestor: ShareLevel;
  readonly owner: object;
  readonly build: string;
  readonly roots: TRoots;
}

/** Distinguishes a missing ancestor from one running the same or a different build of the package. */
export interface AncestorOwnership<TRoots = unknown> {
  readonly sameBuild: readonly AncestorBuildOwner<TRoots>[];
  readonly otherBuilds: readonly AncestorBuildOwner<TRoots>[];
}

export interface InspectAncestorOwnershipInput {
  readonly owner: object;
  readonly packageName?: string;
  readonly outer: readonly ShareLevel[];
  readonly stores: Map<object, PluginShare>;
}

/** Inspects which ancestors run `owner` vs another build of the same package, nearest ancestor first. */
export function inspectAncestorOwnership<TRoots>({
  owner,
  packageName,
  outer,
  stores,
}: InspectAncestorOwnershipInput): AncestorOwnership<TRoots> {
  const name = packageName ?? nameOf(owner);
  const sameBuild: AncestorBuildOwner<TRoots>[] = [];
  const otherBuilds: AncestorBuildOwner<TRoots>[] = [];
  const ownStore = stores.get(owner);
  const ownBuild = buildOf(owner);
  for (const ancestor of outer) {
    if (ownStore !== undefined && ownStore.running.has(ancestor)) {
      sameBuild.push({
        ancestor,
        owner,
        build: ownBuild,
        roots: ownStore.running.get(ancestor)!.at(-1)!.roots as TRoots,
      });
    }
    if (name === undefined) continue;
    for (const [other, store] of stores) {
      if (other !== owner && nameOf(other) === name && store.running.has(ancestor)) {
        otherBuilds.push({
          ancestor,
          owner: other,
          build: buildOf(other),
          roots: store.running.get(ancestor)!.at(-1)!.roots as TRoots,
        });
      }
    }
  }
  return { sameBuild, otherBuilds };
}

/** @internal One pool per hub, with a separate index of the generations physically held by each scope. */
export class ScopeShares {
  readonly stores: Map<object, PluginShare>;
  readonly pool: DiSharedPool;
  private readonly held = new Set<DiHeldKey>();
  // Direct callers without a mount id use a disjoint sequence.
  private nextGeneration = 0;

  constructor(parent?: ScopeShares) {
    this.stores = parent?.stores ?? new Map();
    this.pool = parent?.pool ?? new DiSharedPool();
  }

  open<T>(
    owner: object,
    scope: ShareLevel & { runtime: PoScopeRuntime; key: PoScopeKey },
    outer: readonly ShareLevel[],
    metadata: ShareMetadata,
  ): PoServerPluginShare<T> {
    const resolve = (contractId: string) => {
      const binding = scope.runtime.bindingVersion(scope.key, contractId);
      return (
        binding && {
          contractId,
          scopeId: binding.scopeId,
          generationId: binding.generationId,
          structuralVersion: binding.structuralVersion,
        }
      );
    };
    const resolveDependency = metadata.dependencyResolver ?? resolve;
    // Captured injections must not silently switch providers during a later acquire.
    const dependencies = new Map([...(metadata.injected?.keys() ?? [])].map((id) => [id, resolveDependency(id)]));
    return pluginShare<T>({
      owner,
      scope,
      outer,
      metadata,
      stores: this.stores,
      pool: this.pool,
      held: this.held,
      generationId: metadata.generationId ?? --this.nextGeneration,
      dependencyFingerprint: JSON.stringify([...dependencies].sort(([a], [b]) => a.localeCompare(b))),
      dependency: metadata.injected ? (id) => dependencies.get(id) : resolveDependency,
    });
  }

  structuralHolders(packageName: string): readonly string[] {
    const holders = new Set<string>();
    for (const key of this.held) {
      if (key.nodeKey !== packageName) continue;
      for (const label of this.pool.inspect(key)?.structuralLeaseHolders.values() ?? []) holders.add(label);
    }
    return [...holders];
  }

  assertRetired(packageName: string, except?: number): void {
    for (const key of this.held) {
      if (key.nodeKey === packageName && key.ownerGenerationId !== except)
        throw new ExclusiveRetirementIncompleteError({ packageName });
    }
  }
}

/** @internal What the plugin build `owner` shares in the tree, seen from `scope`. */
export function pluginShare<TRoots>(input: PluginShareInput): PoServerPluginShare<TRoots> {
  const { owner, scope, outer, stores, metadata = {} } = input;
  const packageName = metadata.packageName ?? nameOf(owner) ?? 'anonymous';
  const build = metadata.effectiveBuildIdentity ?? 'unmeasured';
  const key = { ownerScopeId: scope.label, nodeKey: packageName, ownerGenerationId: input.generationId ?? 0 };
  let reservation: ReturnType<DiSharedPool['reserve']> | undefined;
  const storeOf = () => {
    if (scope.disposed) throw new Error('The ' + scope.level + ' scope is disposed.');
    let store = stores.get(owner);
    if (!store) {
      store = new PluginShare(input.pool);
      stores.set(owner, store);
    }
    return store;
  };
  const settle = (store: PluginShare) => {
    if (store.idle && stores.get(owner) === store) stores.delete(owner);
  };
  return {
    async acquire<T>(
      resource: PoServerResourceKey,
      create: () => T | Promise<T>,
      dispose?: (value: T) => void | Promise<void>,
      options: Parameters<PoServerResources['acquire']>[3] = {},
    ) {
      const { dependsOn, ...partition } = options;
      const dependencies = dependsOn?.map(({ name }) => {
        const version = input.dependency?.(name);
        if (!version) throw new Error('Missing shared resource dependency: ' + name);
        return version;
      });
      const store = storeOf();
      const pending = store.pool.acquire(
        {
          pluginPackageName: packageName,
          effectiveBuildIdentity: build,
          moduleInstanceToken: store.token,
          scopeId: scope.label,
          ...(metadata.signal && { signal: metadata.signal }),
          ...(metadata.authorityKey && { authorityKey: metadata.authorityKey }),
        },
        typeof resource === 'string' ? [resource] : resource,
        create,
        dispose,
        { ...partition, ...(dependencies && { dependsOn: dependencies }) },
      );
      const release = async () => {
        if (!store.releases.delete(release)) return;
        try {
          await (await pending.catch(() => undefined))?.release();
        } finally {
          settle(store);
        }
      };
      store.releases.add(release);
      try {
        const { value } = await pending;
        if (scope.disposed) {
          await release();
          throw new Error('The ' + scope.level + ' scope is disposed.');
        }
        return { value, release };
      } catch (error) {
        store.releases.delete(release);
        settle(store);
        throw error instanceof Error ? error : new Error('Shared value failed', { cause: error });
      }
    },
    prepare(levels) {
      const store = storeOf();
      try {
        reservation = store.pool.reserve({
          ...key,
          effectiveBuildIdentity: build,
          moduleInstanceToken: store.token,
          coveredLevels: levels,
          authorityKey: metadata.authorityKey ?? scope.label,
          stopFirst: metadata.stopFirst ?? false,
          dependencyFingerprint: input.dependencyFingerprint ?? '[]',
        });
        store.reservations++;
        input.held?.add(key);
      } finally {
        settle(store);
      }
    },
    commit() {
      reservation?.commit();
    },
    disposed() {
      const current = reservation;
      if (!current) return;
      current.retire();
      reservation = undefined;
      try {
        current.finish();
      } finally {
        input.held?.delete(key);
        const store = stores.get(owner);
        if (store) {
          store.reservations--;
          settle(store);
        }
      }
    },
    run(roots) {
      const store = storeOf();
      reservation?.publish((roots as HeldLevel).context);
      const running = store.running.get(scope) ?? [];
      const entry = { roots, build, ...(reservation && { key }) };
      running.push(entry);
      store.running.set(scope, running);
      return () => {
        const index = running.indexOf(entry);
        if (index < 0) return;
        running.splice(index, 1);
        // Stop accepting stale descendant acquisitions even if existing leases defer physical close.
        if (reservation) {
          try {
            reservation.retire();
          } catch (error) {
            if (!store.pool.inspect(key)?.structuralLeaseHolders.size) throw error;
          }
        }
        if (!running.length) store.running.delete(scope);
        settle(store);
      };
    },
    outer(from) {
      const store = stores.get(owner);
      if (!store) return [];
      const held: TRoots[] = [];
      for (const ancestor of outer) {
        if (depth(ancestor.level) < depth(from)) continue;
        const entry = store.running.get(ancestor)?.findLast((item) => item.build === build);
        if (!entry) continue;
        if (!entry.key) held.push(entry.roots as TRoots);
        else held.push(leasedLevel(store.pool, entry.key, scope.label, entry.roots as HeldLevel) as TRoots);
      }
      return held;
    },
  };
}

function leasedLevel(pool: DiSharedPool, key: DiHeldKey, holder: string, level: HeldLevel): HeldLevel {
  return {
    levels: level.levels,
    context: pool.inspect(key)!.context,
    acquire() {
      const lease = pool.borrow(key, holder);
      try {
        const release = level.acquire();
        let released = false;
        return async () => {
          if (released) return;
          released = true;
          // The last level release can close the owner synchronously. Its pool reservation
          // must no longer count this child when the owner's finalizer runs.
          try {
            lease.release();
          } finally {
            await release();
          }
        };
      } catch (error) {
        lease.release();
        throw error;
      }
    },
  };
}

/** Abandoned leases, including unfinished factories, retain bounded cleanup waits. */
export async function disposeShares(
  stores: Map<object, PluginShare>,
  onError: (error: unknown) => void,
  timeoutMs = LIVE_FACTORY_TIMEOUT_MS,
): Promise<void> {
  const releases = [...stores.values()].flatMap((store) => [...store.releases]).reverse();
  for (const release of releases) {
    try {
      await withTimeout(release(), timeoutMs, 'a shared server value');
    } catch (error) {
      onError(error);
    }
  }
  stores.clear();
}
