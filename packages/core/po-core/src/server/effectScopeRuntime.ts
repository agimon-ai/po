/**
 * The host -> workspace -> session service tree on Effect.
 *
 * DESIGN PATTERNS:
 * - Lookup walks at most three levels (session, its workspace, the host); no fiber mirrors a parent.
 * - A binding lives as long as the `Scope` that made it. Closing a plugin generation's scope removes its
 *   bindings and restores whatever it shadowed, so rollback needs no bookkeeping of its own.
 * - DiScopeBindings tracks the nearest winner by token. Shadowed ancestors cannot invalidate readers.
 * - A change is committed and every notice computed before any listener runs, so a throwing or
 *   reentrant listener never skips a sibling or sees a half-applied change. Each registration gets its
 *   own token, and empty index buckets are pruned on release.
 *
 * AVOID:
 * - Binding a service above the level its tag allows: a session service bound at the host would leak
 *   into every session.
 * - Holding a binding without a scope; nothing would ever release it.
 */

import {
  DiScopeBindings,
  DiTree,
  type DiBinding,
  type DiTreeCoordinator,
  type DiTreeTransaction,
} from '@agimon-ai/po-di/graph';
import { DiTransactionCoordinator, type AtomicSnapshotCell } from '@agimon-ai/po-di/transaction';
import { Context, Effect, Option, Scope } from 'effect';

import { ScopeViolationError } from '../dataTypes/effectErrors';
import type { PoApiScope } from '../schemas/packageApi';
import { PO_SERVER_SCOPE_LEVELS } from '../schemas/serverScope';
import type { AnyPoServiceTag } from '../schemas/serviceTag';
import type { PoDependencyKind, PoScopeBinding, PoScopeChange, PoScopeKey, PoScopeRuntime } from './effectScopeTypes';
import { generationContext } from './generationGate';

export type {
  PoDependencyKind,
  PoScopeBinding,
  PoScopeChange,
  PoScopeKey,
  PoScopeRuntime,
  PoScopeSnapshot,
} from './effectScopeTypes';

interface ScopeNode {
  readonly key: PoScopeKey;
  readonly level: PoApiScope;
  readonly parent: ScopeNode | undefined;
  /** Per tag id, the bindings in arrival order; the last one is active. */
  readonly bindings: AtomicSnapshotCell<Map<string, DiBinding[]>>;
  /** Contract -> dependent -> live lease counts, local to this exact node. */
  readonly dependents: Map<string, Map<string, { inject: number; follow: number }>>;
}

const rank = (level: PoApiScope): number => PO_SERVER_SCOPE_LEVELS.indexOf(level);

/** @internal */
export function makeScopeRuntime(
  coordinator: DiTreeCoordinator = new DiTransactionCoordinator(() => false),
  telemetry: () => Context.Context<never> = Context.empty,
): PoScopeRuntime {
  const host: ScopeNode = {
    key: 'host',
    level: 'host',
    parent: undefined,
    bindings: coordinator.factory.createCell(new Map<string, DiBinding[]>()),
    dependents: new Map(),
  };
  const nodes = new Map<PoScopeKey, ScopeNode>([['host', host]]);
  const tree = new DiTree('server', 'host', coordinator);
  const bindings = new DiScopeBindings(tree);
  const metadata = new WeakMap<DiBinding, PoScopeBinding>();
  const generations = new WeakMap<Scope.Scope, Map<string, number>>();
  let sequence = 0;
  const generation = (lifetime: Scope.Scope, owner: string): number => {
    const owners = generations.get(lifetime) ?? new Map<string, number>();
    generations.set(lifetime, owners);
    const id = owners.get(owner) ?? ++sequence;
    owners.set(owner, id);
    return id;
  };
  // One release per generation, not an Effect scope and finalizer for every edge.
  const retainEdges = (dependent: string, scope: PoScopeKey, ids: readonly string[], kind: PoDependencyKind) => {
    const { dependents } = node(scope);
    for (const id of ids) {
      let names = dependents.get(id);
      if (!names) dependents.set(id, (names = new Map()));
      let slot = names.get(dependent);
      if (!slot) names.set(dependent, (slot = { inject: 0, follow: 0 }));
      slot[kind]++;
    }
    let live = true;
    return () => {
      if (!live) return;
      live = false;
      for (const id of ids) {
        const names = dependents.get(id);
        if (!names) continue; // A closed node has already dropped all of its edges.
        const slot = names.get(dependent)!;
        slot[kind]--;
        if (!slot.inject && !slot.follow) names.delete(dependent);
        if (!names.size) dependents.delete(id);
      }
    };
  };
  type Subscription = { listener: (change: PoScopeChange) => void; order: number };
  const listeners = new Map<string | undefined, Set<Subscription>>();
  let order = 0;

  const node = (key: PoScopeKey): ScopeNode => {
    const found = nodes.get(key);
    if (found === undefined) throw new Error(`Po scope ${key} is not open.`);
    return found;
  };

  const open = (key: PoScopeKey, level: PoApiScope, parent: ScopeNode): PoScopeKey => {
    if (rank(level) <= rank(parent.level)) throw new Error(`A ${level} scope cannot open below ${parent.key}.`);
    const existing = nodes.get(key);
    if (existing !== undefined) {
      if (existing.parent !== parent) throw new Error(`Po scope ${key} is already open under ${existing.parent?.key}.`);
      return key;
    }
    tree.add(key, parent.key);
    nodes.set(key, {
      key,
      level,
      parent,
      bindings: coordinator.factory.createCell(new Map<string, DiBinding[]>()),
      dependents: new Map(),
    });
    return key;
  };

  const active = (scope: ScopeNode, tagId: string): PoScopeBinding | undefined => {
    const winner = bindings.resolve(scope.key, tagId);
    return winner && metadata.get(winner);
  };

  /** The scope and every open scope below it, the ones whose view a change at `scope` can alter. */
  const below = (scope: ScopeNode): ScopeNode[] => {
    // Session bindings are leaves. Publishing one never changes a sibling's view.
    if (scope.level === 'session') return [scope];
    return [...nodes.values()].filter((candidate) => {
      for (let at: ScopeNode | undefined = candidate; at !== undefined; at = at.parent) if (at === scope) return true;
      return false;
    });
  };

  /** Delivers committed notices; a throwing listener never stops its siblings and is logged afterwards. */
  const deliver = (notices: readonly PoScopeChange[]): Effect.Effect<void> => {
    if (!notices.length || !listeners.size) return Effect.void;
    const audience = new Map<string, Subscription[]>();
    for (const { tagId } of notices) {
      if (audience.has(tagId)) continue;
      const entries = [...(listeners.get(undefined) ?? []), ...(listeners.get(tagId) ?? [])];
      audience.set(
        tagId,
        entries.sort((a, b) => a.order - b.order),
      );
    }
    const failures: { readonly tagId: string; readonly error: unknown }[] = [];
    // All notices in this committed batch run outside the publishing request.
    generationContext.run(undefined, () => {
      for (const notice of notices)
        for (const { listener } of audience.get(notice.tagId)!) {
          try {
            listener(notice);
          } catch (error) {
            failures.push({ tagId: notice.tagId, error });
          }
        }
    });
    if (!failures.length) return Effect.void;
    return Effect.forEach(
      failures,
      ({ tagId, error }) => Effect.logWarning(`Po scope listener for ${tagId} failed`, error),
      { discard: true },
    );
  };

  /** The notices for scopes whose effective binding of `tagId` now differs from `before`. */
  const noticesFor = (
    tagId: string,
    entries: readonly { readonly at: ScopeNode; readonly before: PoScopeBinding | undefined }[],
  ): PoScopeChange[] =>
    entries.flatMap(({ at, before }) => {
      // A scope closed during the batch has nobody left to tell.
      if (nodes.get(at.key) !== at) return [];
      const now = active(at, tagId);
      if (now?.bindingToken === before?.bindingToken) return [];
      return [
        {
          scope: at.key,
          tagId,
          version: bindings.version(at.key, tagId),
          owner: now?.owner,
          dependents: [...(at.dependents.get(tagId)?.keys() ?? [])],
        },
      ];
    });

  /** While a batch runs: per tag id, per scope key, the binding visible before the batch first touched it. */
  type Changes = Map<string, Map<PoScopeKey, { readonly at: ScopeNode; readonly before: PoScopeBinding | undefined }>>;
  let batched: Changes | undefined;
  let batchDepth = 0;

  const remember = (changes: Changes, scope: ScopeNode, id: string) => {
    const byScope = changes.get(id) ?? new Map();
    changes.set(id, byScope);
    for (const at of below(scope)) {
      if (byScope.get(at.key)?.at === at) continue;
      bindings.version(at.key, id);
      byScope.set(at.key, { at, before: active(at, id) });
    }
  };

  const announce = (changes: Changes) => {
    if (!batched) {
      const notices = [...changes].flatMap(([id, entries]) => noticesFor(id, [...entries.values()]));
      return deliver(notices.sort((a, b) => rank(node(a.scope).level) - rank(node(b.scope).level)));
    }
    for (const [id, entries] of changes) {
      const pending = batched.get(id) ?? new Map();
      batched.set(id, pending);
      for (const [key, entry] of entries) if (pending.get(key)?.at !== entry.at) pending.set(key, entry);
    }
    return Effect.void;
  };

  // A lifetime can close before publication. In that case invalidate the entire prepared wave.
  const finalizer = (at: ScopeNode, id: string, binding: DiBinding, pending: { cancel?: () => void }) =>
    Effect.suspend(() => {
      if (nodes.get(at.key) !== at) return Effect.void;
      const stack = at.bindings.read().get(id);
      if (!stack?.includes(binding)) {
        pending.cancel?.();
        return Effect.void;
      }
      const rest = stack.filter((entry) => entry !== binding);
      const next = new Map(at.bindings.read());
      if (rest.length) next.set(id, rest);
      else next.delete(id);
      const swap = coordinator.factory.createSwap(at.bindings, at.bindings.read(), next);
      const tx = coordinator.begin();
      if (stack.at(-1) !== binding) {
        tx.prepareCommit([swap]);
        if (!tx.commit()) throw new Error('Stale binding stack');
        return Effect.void;
      }
      const changes: Changes = new Map();
      remember(changes, at, id);
      const stage = bindings.begin(tx);
      try {
        const previous = rest.at(-1);
        if (previous) stage.restore(at.key, id, previous);
        else stage.withdraw(at.key, id);
        const batch = stage.prepareCommit();
        tx.prepareCommit([...batch.swaps, swap]);
        if (!tx.commit()) throw new Error('Stale binding withdrawal');
        batch.notify();
      } catch (error) {
        stage.abort();
        throw error;
      }
      return announce(changes);
    });

  const prepareBindings = (tx: DiTreeTransaction) => {
    const stage = bindings.begin(tx);
    const changes: Changes = new Map();
    const stacks = new Map<ScopeNode, Map<string, DiBinding[]>>();
    const pending: { cancel?: () => void } = {};
    const abort = () => {
      delete pending.cancel;
      stage.abort();
    };
    pending.cancel = abort;
    return {
      abort,
      // Unshadow in the same tree CAS as the ancestor publication. Old leases still own their lifetimes.
      inherit(scope: PoScopeKey, id: string) {
        const at = node(scope);
        let next = stacks.get(at);
        if (!next) {
          tx.observe(at.bindings);
          next = new Map(at.bindings.read());
          stacks.set(at, next);
        }
        if (!next.delete(id)) throw new Error('Missing local binding: ' + id);
        remember(changes, at, id);
        stage.withdraw(scope, id);
      },
      bind(scope: PoScopeKey, tag: AnyPoServiceTag, value: unknown, owner: string, lifetime: Scope.Scope) {
        const at = node(scope);
        const id = tag.po.id;
        if (rank(at.level) < rank(tag.po.scope))
          throw new ScopeViolationError({ serviceId: id, allowed: tag.po.scope, actual: at.level });
        if (lifetime.state._tag === 'Closed') throw new Error('Cannot bind to a closed scope');
        const identity = stage.bind(scope, id, generation(lifetime, owner), value);
        const binding = stage.local(scope, id)!;
        metadata.set(binding, Object.freeze({ tag, value, owner, scope, bindingToken: identity.bindingToken }));
        let next = stacks.get(at);
        if (!next) {
          tx.observe(at.bindings);
          next = new Map(at.bindings.read());
          stacks.set(at, next);
        }
        next.set(id, [...(next.get(id) ?? []), binding]);
        remember(changes, at, id);
        Effect.runSyncWith(telemetry())(Scope.addFinalizer(lifetime, finalizer(at, id, binding, pending)));
      },
      prepareCommit() {
        const batch = stage.prepareCommit();
        const swaps = [...batch.swaps];
        for (const [at, next] of stacks)
          swaps.push(coordinator.factory.createSwap(at.bindings, at.bindings.read(), next));
        return {
          swaps,
          notify() {
            delete pending.cancel;
            batch.notify();
            Effect.runSyncWith(telemetry())(announce(changes));
          },
        };
      },
    };
  };

  const batch = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.suspend(() => {
      batchDepth += 1;
      batched ??= new Map();
      return effect.pipe(
        Effect.ensuring(
          Effect.suspend(() => {
            batchDepth -= 1;
            if (batchDepth > 0 || batched === undefined) return Effect.void;
            const pending = batched;
            batched = undefined;
            return announce(pending);
          }),
        ),
      );
    });

  return {
    openWorkspace: (workspaceId) => open(`workspace:${workspaceId}`, 'workspace', host),
    openSession: (sessionId, workspaceId) => open(`session:${sessionId}`, 'session', node(`workspace:${workspaceId}`)),
    open: (key, level, parent) => open(key, level, node(parent)),
    closeScope(key) {
      if (key === 'host') throw new Error('The host scope closes with the server.');
      for (const candidate of nodes.values()) if (candidate.parent?.key === key) this.closeScope(candidate.key);
      const closing = nodes.get(key);
      if (!closing) return;
      bindings.closeScope(key);
      closing.bindings.read().clear();
      closing.dependents.clear();
      nodes.delete(key);
    },
    parent: (key) => node(key).parent?.key,
    prepareBindings,
    bind: (scope, tag, value, owner) =>
      Effect.flatMap(Scope.Scope, (lifetime) => {
        const tx = coordinator.begin();
        const stage = prepareBindings(tx);
        try {
          stage.bind(scope, tag, value, owner, lifetime);
          const batch = stage.prepareCommit();
          tx.prepareCommit(batch.swaps);
          if (!tx.commit()) throw new Error('Stale scope binding');
          batch.notify();
          return Effect.void;
        } catch (error) {
          stage.abort();
          if (error instanceof ScopeViolationError) return Effect.fail(error);
          throw error;
        }
      }),
    lookup: (scope, tagId) => Option.fromNullishOr(active(node(scope), tagId)),
    services(scope) {
      const chain: ScopeNode[] = [];
      for (let at: ScopeNode | undefined = node(scope); at !== undefined; at = at.parent) chain.unshift(at);
      let context = Context.empty() as Context.Context<unknown>;
      for (const at of chain) {
        for (const stack of at.bindings.read().values()) {
          const binding = metadata.get(stack[stack.length - 1]!);
          if (binding !== undefined) context = Context.add(context, binding.tag, binding.value);
        }
      }
      return context as Context.Context<never>;
    },
    bindingVersion: (scope, tagId) => bindings.resolve(node(scope).key, tagId)?.bindingIdentity,
    version: (scope, tagId) => bindings.version(node(scope).key, tagId),
    retainEdges,
    dependOn: (dependent, scope, tagId, kind = 'inject') =>
      Effect.acquireRelease(
        Effect.sync(() => retainEdges(dependent, scope, [tagId], kind)),
        (release) => Effect.sync(release),
      ).pipe(Effect.asVoid),
    batch,
    subscribe(listener, tagId) {
      const entry = { listener, order: order++ };
      const bucket = listeners.get(tagId) ?? new Set<Subscription>();
      listeners.set(tagId, bucket);
      bucket.add(entry);
      return () => {
        if (bucket.delete(entry) && !bucket.size) listeners.delete(tagId);
      };
    },
    snapshot: () => ({
      scopes: [...nodes.values()].map((at) => ({
        key: at.key,
        level: at.level,
        parent: at.parent?.key,
        bindings: [...at.bindings.read()].flatMap(([tagId, stack]) => {
          const binding = metadata.get(stack[stack.length - 1]!);
          return binding === undefined
            ? []
            : [
                {
                  tagId,
                  description: binding.tag.po.description,
                  owner: binding.owner,
                  version: bindings.version(at.key, tagId),
                  queued: stack.length - 1,
                },
              ];
        }),
      })),
      dependents: [...nodes.values()].flatMap(({ key: scope, dependents }) =>
        [...dependents].flatMap(([tagId, names]) =>
          [...names].map(([dependent, slot]) => ({
            scope,
            tagId,
            dependent,
            kind: slot.inject > 0 ? ('inject' as const) : ('follow' as const),
          })),
        ),
      ),
    }),
  };
}
