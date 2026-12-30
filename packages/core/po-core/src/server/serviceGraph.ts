/** Adapt one live scope level to the portable provider-first planner. */
import { DiTree, diNodeId, planDiGraph, type DiGraphNode } from '@agimon-ai/po-di/graph';
import { DiTransactionCoordinator } from '@agimon-ai/po-di/transaction';

import { PluginCycleError } from '../dataTypes/effectErrors';
import type { BrainServicesSnapshot } from '../schemas/brain';
import { GENERATION_SERVICES } from './serverScopeSupport';

export type PoServiceEdgeKind = 'inject' | 'follow';

export interface PoServiceGraphNode {
  readonly name: string;
  /** Contract ids this package provides at the level. */
  readonly provides: readonly string[];
  /** Contract ids it injects (remount on change). */
  readonly injects: readonly string[];
  /** Contract ids it follows (notified in place). */
  readonly follows?: readonly string[];
}

// This projection never changes ancestry or admits transaction participants.
const tree = new DiTree('services', 'level', new DiTransactionCoordinator(() => false));
const packageKey = (name: string) => 'package:' + name;
const contractKey = (id: string) => 'contract:' + id;
const changedKey = 'changed';
const scoped = (key: string) => diNodeId(tree.treeId, tree.root, key);

function livePlan(nodes: readonly PoServiceGraphNode[], changed?: ReadonlySet<string>) {
  const local = new Set(nodes.flatMap((node) => node.provides));
  const names = new Map<string, string>();
  const declarations: DiGraphNode[] = nodes.map((node) => {
    const nodeKey = packageKey(node.name);
    names.set(scoped(nodeKey), node.name);
    const own = new Set(node.provides);
    const dependencies: { provider: string; kind: PoServiceEdgeKind }[] = [];
    function read(id: string, kind: PoServiceEdgeKind) {
      if (own.has(id) || (kind === 'inject' && GENERATION_SERVICES.has(id))) return;
      // Non-local bindings may be inherited. A change still reaches readers even after withdrawal.
      if (changed?.has(id)) dependencies.push({ provider: changedKey, kind });
      if (local.has(id)) dependencies.push({ provider: contractKey(id), kind });
    }
    for (const id of node.injects) read(id, 'inject');
    for (const id of node.follows ?? []) read(id, 'follow');
    return { scopeId: tree.root, nodeKey, provides: node.provides.map(contractKey), dependencies };
  });
  if (changed) declarations.push({ scopeId: tree.root, nodeKey: changedKey, dependencies: [] });
  return { plan: planDiGraph(tree, declarations), name: (id: string) => names.get(id)! };
}

/** Healthy branches remain runnable; report one closed-loop witness per cyclic component, naming each package once. */
export function planServiceGraph(nodes: readonly PoServiceGraphNode[]) {
  const { plan, name } = livePlan(nodes);
  return { order: plan.order.map(name), cycles: plan.cycles.map(({ path }) => [...new Set(path.map(name))]) };
}

export function findServiceCycle(nodes: readonly PoServiceGraphNode[]): readonly string[] | undefined {
  return planServiceGraph(nodes).cycles[0];
}

/** Strict callers require a complete order or a typed cycle diagnostic. */
export function reconcileOrder(nodes: readonly PoServiceGraphNode[]): readonly string[] {
  const { order, cycles } = planServiceGraph(nodes);
  if (cycles.length) throw new PluginCycleError({ path: cycles[0] });
  return order;
}

function reachable(nodes: readonly PoServiceGraphNode[], changed: ReadonlySet<string>, includeFollowers: boolean) {
  const { plan, name } = livePlan(nodes, changed);
  const source = scoped(changedKey);
  const { remount, notify } = plan.affected([source]);
  const result = new Set(remount.filter((id) => id !== source).map(name));
  if (includeFollowers) for (const id of notify) result.add(name(id));
  return result;
}

/** Structural consumers only, for tool-boundary holds. */
export function remountedBy(nodes: readonly PoServiceGraphNode[], changed: ReadonlySet<string>): Set<string> {
  return reachable(nodes, changed, false);
}

/** Approval evidence also includes in-place notifications, which never propagate as remounts. */
export function affectedBy(nodes: readonly PoServiceGraphNode[], changed: ReadonlySet<string>): Set<string> {
  return reachable(nodes, changed, true);
}

/** Resolve shadowing and dependency edges on the detached, nearest-scope-first projection. */
export function resolveBrainEdges(result: BrainServicesSnapshot): BrainServicesSnapshot {
  const scopes = result.scopes;
  for (const service of result.services) {
    const ownerIndex = scopes.findIndex((scope) => scope.id === service.scope.id);
    const shadowIndex = scopes.findLastIndex(
      (scope, index) =>
        index < ownerIndex &&
        result.services.some((other) => other.scope.id === scope.id && other.name === service.name),
    );
    service.visibleFrom = scopes[shadowIndex + 1]!;
  }
  for (const edge of result.edges) {
    const consumer = result.consumers.find((candidate) => candidate.id === edge.consumer)!;
    const start = scopes.findIndex((scope) => scope.id === consumer.scope.id);
    const service = scopes
      .slice(start)
      .flatMap((scope) =>
        result.services.filter((candidate) => candidate.scope.id === scope.id && candidate.name === edge.name),
      )[0];
    if (service) {
      edge.service = service.id;
      edge.status = 'resolved';
    }
  }
  return structuredClone(result);
}
