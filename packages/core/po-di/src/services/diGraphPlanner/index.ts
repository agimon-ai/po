import { Effect, RcRef, type Duration, type Scope } from 'effect';
import * as Graph from 'effect/Graph';

import { DiNodeUnavailable } from '../../dataTypes/DiNodeUnavailable';
import type {
  DiCapabilityMode,
  DiDiscoveryPolicy,
  DiEdgeKind,
  DiNodeDeclaration,
  DiPlan,
  DiReadinessClosure,
} from '../../schemas/graph';
import { makeDiServiceBinding, type DiDataLoader, type DiServiceProxy } from '../diServiceProxy';
import { diNodeId, type DiTree } from '../diTree';

// A frame retains the next edge so a deep chain never consumes the JS stack.
function components(edges: number[][]) {
  const index = new Map<number, number>(),
    low: number[] = [],
    stack: number[] = [],
    active = new Set<number>(),
    groups: number[][] = [];
  const frames: { node: number; next: number }[] = [];
  function enter(node: number) {
    low[node] = index.size;
    index.set(node, index.size);
    stack.push(node);
    active.add(node);
    frames.push({ node, next: 0 });
  }
  for (const root of edges.keys()) {
    if (index.has(root)) continue;
    enter(root);
    while (frames.length) {
      const frame = frames[frames.length - 1],
        v = frame.node,
        w = edges[v][frame.next++];
      if (w !== undefined) {
        if (!index.has(w)) enter(w);
        else if (active.has(w)) low[v] = Math.min(low[v], index.get(w)!);
        continue;
      }
      frames.pop();
      const parent = frames.at(-1);
      if (parent) low[parent.node] = Math.min(low[parent.node], low[v]);
      if (low[v] === index.get(v)) {
        const group: number[] = [];
        do {
          const n = stack.pop()!;
          active.delete(n);
          group.push(n);
        } while (group.at(-1) !== v);
        groups.push(group);
      }
    }
  }
  return groups;
}
function witness(group: number[], edges: number[][]) {
  const members = new Set(group),
    seen = new Map<number, number>(),
    path: number[] = [];
  let v = group[0];
  while (!seen.has(v)) {
    seen.set(v, path.length);
    path.push(v);
    v = edges[v].find((n) => members.has(n))!;
  }
  return [...path.slice(seen.get(v)), v];
}
export interface DiGraphNode extends DiNodeDeclaration {
  readonly provides?: readonly string[];
  readonly dependencies: readonly { provider: string; kind: DiEdgeKind; ancestorOnly?: boolean }[];
}

export interface ResolvedReadinessPrerequisite {
  readonly provider: string;
  readonly targetId: string | undefined;
  readonly mode: DiCapabilityMode;
  readonly optional: boolean;
  readonly allowDegraded: boolean;
}

interface InternalReadinessEdge {
  readonly provider: string;
  readonly target: number | undefined;
  readonly mode: DiCapabilityMode;
  readonly optional: boolean;
  readonly allowDegraded: boolean;
  readonly fromStructural: boolean;
}

/** Dependencies name provided contracts or node keys. Results use scoped diNodeId keys. */
export function planDiGraph(
  tree: DiTree,
  nodes: readonly DiGraphNode[],
  generationServices: ReadonlySet<string> = new Set(),
) {
  const ids = nodes.map((n) => diNodeId(tree.treeId, n.scopeId, n.nodeKey));
  const indexById = new Map<string, number>(ids.map((id, i) => [id, i]));
  const providers = new Map<string, number>();
  nodes.forEach((n, i) => {
    for (const name of new Set([n.nodeKey, ...(n.provides ?? [])])) {
      const key = diNodeId(tree.treeId, n.scopeId, name);
      if (providers.has(key)) throw new Error('Duplicate provider: ' + key);
      providers.set(key, i);
    }
  });
  const resolveProvider = (levels: readonly string[], provider: string, ancestorOnly?: boolean) =>
    levels
      .slice(ancestorOnly ? 1 : 0)
      .map((s) => providers.get(diNodeId(tree.treeId, s, provider)))
      .find((x) => x !== undefined);
  const missing = new Set<number>(),
    followers = nodes.map(() => new Set<number>()),
    readinessEdges: InternalReadinessEdge[][] = nodes.map(() => []),
    discoveryPolicies = new Map<string, DiDiscoveryPolicy>(),
    allowDegraded = new Set<string>();
  const graph = Graph.directed<string, DiEdgeKind>((g) => {
    for (const id of ids) Graph.addNode(g, id);
    nodes.forEach((n, i) => {
      discoveryPolicies.set(ids[i], n.discoveryPolicy ?? 'none');
      if (n.allowDegraded) allowDegraded.add(ids[i]);
      const levels = tree.ancestry(n.scopeId);
      for (const dep of n.dependencies) {
        if (dep.kind === 'inject' && generationServices.has(dep.provider)) continue;
        const provider = resolveProvider(levels, dep.provider, dep.ancestorOnly);
        if (provider === undefined) {
          if (dep.kind !== 'follow') {
            missing.add(i);
            readinessEdges[i].push({
              provider: dep.provider,
              target: undefined,
              mode: 'execution',
              optional: false,
              allowDegraded: false,
              fromStructural: true,
            });
          }
        } else if (dep.kind === 'follow') {
          followers[provider].add(i);
        } else {
          Graph.addEdge(g, i, provider, dep.kind);
          readinessEdges[i].push({
            provider: dep.provider,
            target: provider,
            mode: 'execution',
            optional: false,
            allowDegraded: false,
            fromStructural: true,
          });
        }
      }
      for (const req of n.readiness ?? []) {
        const provider = resolveProvider(levels, req.provider, req.ancestorOnly);
        readinessEdges[i].push({
          provider: req.provider,
          target: provider,
          mode: req.mode ?? 'execution',
          optional: req.optional ?? false,
          allowDegraded: req.allowDegraded ?? false,
          fromStructural: false,
        });
      }
    });
  });
  const edges = ids.map((_, i) => Graph.neighbors(graph, i));
  const groups = components(edges),
    cyclic = groups.filter((g) => g.length > 1 || edges[g[0]].includes(g[0]));
  const key = (i: number) => ids[i];
  const cycles = cyclic.map((group) => ({
    path: witness(group, edges).map(key),
    members: group.map(key),
    kind: 'structural' as const,
  }));
  const readinessAdj = readinessEdges.map((list) => {
    const unique = new Set<number>();
    for (const edge of list) {
      if (!edge.optional && edge.target !== undefined) unique.add(edge.target);
    }
    return [...unique];
  });
  const readinessGroups = components(readinessAdj),
    readinessCyclic = readinessGroups.filter((g) => g.length > 1 || readinessAdj[g[0]].includes(g[0]));
  const readinessCycles = readinessCyclic.map((group) => ({
    path: witness(group, readinessAdj).map(key),
    members: group.map(key),
    kind: 'readiness' as const,
  }));
  const consumers = ids.map(() => [] as number[]);
  const degree = edges.map((deps, i) => {
    for (const dep of deps) consumers[dep].push(i);
    return deps.length;
  });
  const queue = degree.flatMap((count, i) => (count === 0 && !missing.has(i) ? [i] : []));
  for (const provider of queue)
    for (const consumer of consumers[provider])
      if (--degree[consumer] === 0 && !missing.has(consumer)) queue.push(consumer);
  const blocked = new Set(cyclic.flat());
  const pending = ids.filter((_, i) => !blocked.has(i) && (degree[i] > 0 || missing.has(i)));
  const order = queue.map(key);
  function affected(changes: Iterable<string>) {
    const changed = new Set(changes),
      notify = new Set<string>();
    const work = ids.flatMap((id, i) => (changed.has(id) ? [i] : []));
    for (const provider of work) {
      for (const consumer of consumers[provider])
        if (!changed.has(key(consumer))) {
          changed.add(key(consumer));
          work.push(consumer);
        }
      for (const follower of followers[provider]) notify.add(key(follower));
    }
    return { remount: order.filter((id) => changed.has(id)), notify: [...notify].filter((id) => !changed.has(id)) };
  }
  function invalidationOrder(changes: Iterable<string>) {
    return affected(changes).remount.reverse();
  }
  function readinessPrerequisites(id: string): readonly ResolvedReadinessPrerequisite[] {
    const idx = indexById.get(id);
    if (idx === undefined) return [];
    return readinessEdges[idx].map((edge) => ({
      provider: edge.provider,
      targetId: edge.target === undefined ? undefined : key(edge.target),
      mode: edge.mode,
      optional: edge.optional,
      allowDegraded: edge.allowDegraded,
    }));
  }
  const closureCache = new Map<string, DiReadinessClosure>();
  function readinessClosure(id: string, mode: DiCapabilityMode = 'execution'): DiReadinessClosure | undefined {
    const start = indexById.get(id);
    if (start === undefined) return undefined;
    const cacheKey = mode + '\0' + id;
    const cached = closureCache.get(cacheKey);
    if (cached) return cached;
    const edgeMode = (edge: InternalReadinessEdge, currentMode: DiCapabilityMode): DiCapabilityMode | undefined => {
      if (currentMode === 'loader') {
        if (edge.fromStructural) return 'loader';
        return edge.mode === 'loader' ? 'loader' : undefined;
      }
      return edge.mode;
    };
    const recordMode = (map: Map<number, DiCapabilityMode>, idx: number, next: DiCapabilityMode) => {
      const prev = map.get(idx);
      if (prev === 'execution') return;
      map.set(idx, next);
    };
    const mandatorySeen = new Set<number>();
    const mandatoryModes = new Map<number, DiCapabilityMode>();
    const mandatoryPost: number[] = [];
    const mandatoryDegradable = new Set<number>();
    const missingMandatory = new Set<string>();
    const optionalSeeds: { idx: number; mode: DiCapabilityMode; allowDegraded: boolean }[] = [];
    const missingOptional = new Set<string>();
    const visitedState = new Set<number>();
    const stack: { idx: number; mode: DiCapabilityMode; exit: boolean }[] = [{ idx: start, mode, exit: false }];
    while (stack.length) {
      const frame = stack.pop()!;
      const stateKey = frame.idx * 2 + (frame.mode === 'execution' ? 1 : 0);
      if (frame.exit) {
        if (!mandatorySeen.has(frame.idx)) {
          mandatorySeen.add(frame.idx);
          mandatoryPost.push(frame.idx);
        }
        continue;
      }
      if (visitedState.has(stateKey)) continue;
      visitedState.add(stateKey);
      recordMode(mandatoryModes, frame.idx, frame.mode);
      if (allowDegraded.has(key(frame.idx))) mandatoryDegradable.add(frame.idx);
      stack.push({ idx: frame.idx, mode: frame.mode, exit: true });
      const list = readinessEdges[frame.idx];
      for (let j = list.length - 1; j >= 0; j--) {
        const edge = list[j];
        const nextMode = edgeMode(edge, frame.mode);
        if (!nextMode) continue;
        if (edge.target === undefined) {
          (edge.optional ? missingOptional : missingMandatory).add(edge.provider);
          continue;
        }
        if (edge.optional) {
          optionalSeeds.push({ idx: edge.target, mode: nextMode, allowDegraded: edge.allowDegraded });
          continue;
        }
        if (edge.allowDegraded) mandatoryDegradable.add(edge.target);
        const nextState = edge.target * 2 + (nextMode === 'execution' ? 1 : 0);
        if (!visitedState.has(nextState)) {
          stack.push({ idx: edge.target, mode: nextMode, exit: false });
        }
      }
    }
    const optionalSeen = new Set<number>();
    const optionalModes = new Map<number, DiCapabilityMode>();
    const optionalDegradable = new Set<number>();
    const optionalPost: number[] = [];
    const optionalVisited = new Set<number>();
    const optStack: { idx: number; mode: DiCapabilityMode; exit: boolean }[] = [];
    for (const seed of optionalSeeds) {
      if (seed.allowDegraded) optionalDegradable.add(seed.idx);
      if (!mandatorySeen.has(seed.idx)) {
        optStack.push({ idx: seed.idx, mode: seed.mode, exit: false });
      }
    }
    while (optStack.length) {
      const frame = optStack.pop()!;
      const stateKey = frame.idx * 2 + (frame.mode === 'execution' ? 1 : 0);
      if (frame.exit) {
        if (!mandatorySeen.has(frame.idx) && !optionalSeen.has(frame.idx)) {
          optionalSeen.add(frame.idx);
          optionalPost.push(frame.idx);
        }
        continue;
      }
      if (optionalVisited.has(stateKey)) continue;
      optionalVisited.add(stateKey);
      recordMode(optionalModes, frame.idx, frame.mode);
      if (allowDegraded.has(key(frame.idx))) optionalDegradable.add(frame.idx);
      optStack.push({ idx: frame.idx, mode: frame.mode, exit: true });
      const list = readinessEdges[frame.idx];
      for (let j = list.length - 1; j >= 0; j--) {
        const edge = list[j];
        const nextMode = edgeMode(edge, frame.mode);
        if (!nextMode) continue;
        if (edge.target === undefined) {
          missingOptional.add(edge.provider);
          continue;
        }
        if (edge.allowDegraded) optionalDegradable.add(edge.target);
        if (mandatorySeen.has(edge.target)) continue;
        const nextState = edge.target * 2 + (nextMode === 'execution' ? 1 : 0);
        if (!optionalVisited.has(nextState)) {
          optStack.push({ idx: edge.target, mode: nextMode, exit: false });
        }
      }
    }
    const modes: Record<string, DiCapabilityMode> = {};
    for (const [idx, m] of optionalModes) {
      if (!mandatorySeen.has(idx)) modes[key(idx)] = m;
    }
    for (const [idx, m] of mandatoryModes) {
      modes[key(idx)] = m;
    }
    const degradableIds = new Set<string>();
    for (const idx of mandatoryDegradable) degradableIds.add(key(idx));
    for (const idx of optionalDegradable) degradableIds.add(key(idx));
    const closure: DiReadinessClosure = {
      id,
      mode,
      mandatory: mandatoryPost.map(key),
      optional: optionalPost.map(key),
      degradable: [...degradableIds],
      missingMandatory: [...missingMandatory],
      missingOptional: [...missingOptional],
      modes,
      requiresExecution: mode === 'execution' && mandatoryPost.some((idx) => mandatoryModes.get(idx) === 'execution'),
    };
    closureCache.set(cacheKey, closure);
    return closure;
  }
  /** Bind factories in an owner scope. Each use leases only its structural dependencies until its scope closes. */
  function bind<A, E, R>(
    acquire: (id: string, providers: ReadonlyMap<string, A>) => Effect.Effect<A, E, R | Scope.Scope>,
  ) {
    return Effect.gen(function* () {
      // One binding set per owner generation. Never share live instances through a reusable plan.
      const refs = new Map<string, RcRef.RcRef<A, E>>();
      for (const index of queue) {
        const id = key(index);
        const dependencies = new Set(edges[index].map(key));
        const load = Effect.gen(function* () {
          const providers = new Map<string, A>();
          for (const dep of dependencies) providers.set(dep, yield* RcRef.get(refs.get(dep)!));
          return yield* acquire(id, providers);
        });
        refs.set(id, yield* RcRef.make({ acquire: load }));
      }
      return (id: string): Effect.Effect<A, E | DiNodeUnavailable, Scope.Scope> => {
        const ref = refs.get(id);
        return ref ? RcRef.get(ref) : Effect.fail(new DiNodeUnavailable({ id }));
      };
    });
  }
  /** Inject capabilities, not instances. Each factory leases only the providers its operation needs. */
  function bindServices<L, A, LE = never, E = never, LR = never, R = never>(options: {
    readonly loader: (
      id: string,
      providers: ReadonlyMap<string, DiDataLoader<L, LE>>,
    ) => Effect.Effect<L, LE, LR | Scope.Scope>;
    readonly acquire: (
      id: string,
      data: DiDataLoader<L, LE>,
      providers: ReadonlyMap<string, DiServiceProxy<L, A, LE, E>>,
    ) => Effect.Effect<A, E, R | Scope.Scope>;
    readonly idleTimeToLive?: Duration.Input;
  }) {
    return Effect.gen(function* () {
      const proxies = new Map<string, DiServiceProxy<L, A, LE, E>>();
      const retirements = new Map<string, Effect.Effect<void>>();
      for (const index of queue) {
        const id = key(index);
        const providers = new Map<string, DiServiceProxy<L, A, LE, E>>();
        const loaders = new Map<string, DiDataLoader<L, LE>>();
        for (const dep of edges[index]) {
          const name = key(dep);
          const provider = proxies.get(name)!;
          providers.set(name, provider);
          loaders.set(name, { loader: provider.loader });
        }
        const binding = yield* makeDiServiceBinding({
          loader: Effect.suspend(() => options.loader(id, loaders)),
          acquire: (data) => options.acquire(id, data, providers),
          idleTimeToLive: options.idleTimeToLive,
        });
        proxies.set(id, binding.proxy);
        retirements.set(id, binding.invalidate);
      }
      return {
        resolve(id: string) {
          const proxy = proxies.get(id);
          return proxy ? Effect.succeed(proxy) : Effect.fail(new DiNodeUnavailable({ id }));
        },
        invalidate(id: string) {
          return retirements.get(id) ?? Effect.fail(new DiNodeUnavailable({ id }));
        },
      };
    });
  }
  return {
    order,
    cycles,
    readinessCycles,
    pending,
    retire: [...order].reverse(),
    affected,
    invalidationOrder,
    readinessClosure,
    readinessPrerequisites,
    discoveryPolicies,
    allowDegraded,
    bind,
    bindServices,
  } satisfies DiPlan & {
    readinessCycles: typeof readinessCycles;
    bindServices: typeof bindServices;
    bind: typeof bind;
    pending: string[];
    retire: string[];
    affected: typeof affected;
    invalidationOrder: typeof invalidationOrder;
    readinessClosure: typeof readinessClosure;
    readinessPrerequisites: typeof readinessPrerequisites;
    discoveryPolicies: typeof discoveryPolicies;
    allowDegraded: typeof allowDegraded;
  };
}
