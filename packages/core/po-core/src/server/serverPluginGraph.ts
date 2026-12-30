import { DiTree, diNodeId, planDiGraph, type DiGraphNode } from '@agimon-ai/po-di/graph';
import { DiTransactionCoordinator } from '@agimon-ai/po-di/transaction';
import { Effect, Scope } from 'effect';

import type { PoBoundaryFailure } from '../dataTypes/effectBoundaryErrors';
import { poBoundaryFailure, runPoBoundaryPromise } from '../schemas/effectBoundary';
import type { PoServerBundleEntry } from '../schemas/serverBundle';
import type { PluginInstallCandidate, PluginInstallOrderResult } from '../services/pluginInstallOrder/type';
import type { LiveServerPackageEntry } from './serverPackages';

// Only declarations admitted through this startup snapshot can use its ordering. This is
// not a grant: the live loader still checks owners, URL, sidecar and source for every scope.
const startup = new WeakMap<PoServerBundleEntry, ReadonlyMap<string, number>>();

/** Project an already bound graph onto a scope. A legacy plugin, changed live provider,
 * duplicate or cycle needs the install planner's full diagnostics instead. */
export function startupInstallOrder(
  declarations: readonly (PoServerBundleEntry | undefined)[],
  candidates: readonly PluginInstallCandidate[],
): PluginInstallOrderResult | undefined {
  const rank = declarations[0] && startup.get(declarations[0]);
  if (!rank || declarations.some((item) => !item?.serverGraph || startup.get(item) !== rank)) return undefined;
  const providers = new Map<string, string>();
  for (const { name, provides } of candidates) {
    if (!rank.has(name)) return undefined;
    for (const contract of provides) {
      if (providers.has(contract)) return undefined;
      providers.set(contract, name);
    }
  }
  for (const { name, injects } of candidates)
    for (const contract of injects) {
      const provider = providers.get(contract);
      if (provider && provider !== name && rank.get(provider)! >= rank.get(name)!) return undefined;
    }
  const order = candidates.map(({ name }) => name).sort((a, b) => rank.get(a)! - rank.get(b)!);
  return { order, duplicates: [], cycles: [], refused: new Map() };
}

/** One proxy per selected package. The loader exposes only the pinned declaration;
 * acquiring a module does not mount any layer or read any plugin data. */
export function bindServerPluginGraph(
  entries: readonly LiveServerPackageEntry[],
  importer: (url: string) => Promise<unknown>,
) {
  return Effect.gen(function* () {
    const scope = yield* Scope.Scope;
    const tree = new DiTree('packages', 'startup', new DiTransactionCoordinator(() => false));
    const id = (name: string) => diNodeId(tree.treeId, tree.root, name);
    const packages = new Map(entries.map((item) => [id(item.packageName), item]));
    const providers = new Map<string, string | null>();
    const levels = ['host', 'workspace'] as const;
    for (const entry of entries)
      for (const level of levels) {
        for (const contract of entry.serverGraph?.scopes[level]?.provides ?? []) {
          const key = level + ':' + contract;
          providers.set(key, providers.has(key) ? null : entry.packageName);
        }
      }
    const nodes: DiGraphNode[] = entries.map(({ packageName, serverGraph }) => {
      const dependencies = new Set<string>();
      for (const level of levels)
        for (const contract of serverGraph?.scopes[level]?.injects ?? []) {
          const local = providers.get(level + ':' + contract);
          const provider = local === undefined ? providers.get('host:' + contract) : local;
          if (provider && provider !== packageName) dependencies.add(provider);
        }
      return {
        scopeId: tree.root,
        nodeKey: packageName,
        dependencies: Array.from(dependencies, (provider) => ({ provider, kind: 'inject' as const })),
      };
    });
    const plan = planDiGraph(tree, nodes);
    const rank = new Map(plan.order.map((key, index) => [packages.get(key)!.packageName, index]));
    const services = yield* plan.bindServices<LiveServerPackageEntry, unknown, never, PoBoundaryFailure>({
      loader: (key) => Effect.succeed(packages.get(key)!),
      acquire: (_, data) =>
        Effect.flatMap(data.loader, (entry) =>
          Effect.tryPromise({ try: () => importer(entry.url), catch: poBoundaryFailure }),
        ),
    });
    const byUrl = new Map(entries.map((entry) => [entry.url, entry]));
    return {
      importer(url: string) {
        const entry = byUrl.get(url);
        // Retain scope-local diagnostics for a cycle or an entry outside this snapshot.
        if (!entry || !rank.has(entry.packageName)) return importer(url);
        return runPoBoundaryPromise(
          Effect.gen(function* () {
            const proxy = yield* services.resolve(id(entry.packageName));
            return yield* proxy.resource;
          }).pipe(Scope.provide(scope)),
        );
      },
      admitted(declaration: PoServerBundleEntry) {
        const entry = packages.get(id(declaration.packageName));
        if (entry && entry.url === (declaration as LiveServerPackageEntry).url) startup.set(declaration, rank);
      },
    };
  });
}
