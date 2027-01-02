import { Layer } from 'effect';

import type { PoBoundaryFailure } from '../dataTypes/effectBoundaryErrors';
import type { PoEffectServerLevel, PoEffectServerPlugin } from '../extensions/effectServerPlugin';
import type { PoApiScope } from '../schemas/packageApi';
import { PO_SERVER_SCOPE_LEVELS } from '../schemas/serverScope';
import { canonical } from './serverScopeAccess';
import { requiredInjections } from './serverScopeDependency';
import { GENERATION_SERVICES, mountInjections } from './serverScopeSupport';

type AnyLayer = Layer.Layer<never, PoBoundaryFailure>;

/** Compile only immutable declarations. Neither a layer's built value nor its grants belong here. */
export function compileMount(plugin: PoEffectServerPlugin, level: PoApiScope) {
  const enclosing = PO_SERVER_SCOPE_LEVELS.slice(0, PO_SERVER_SCOPE_LEVELS.indexOf(level) + 1);
  const levels = enclosing.map((at) => {
    const definition: PoEffectServerLevel | undefined = plugin[at];
    const roots = definition?.roots ?? [];
    const layers = roots.map((root) =>
      root.services.length === 0
        ? (root.layer as AnyLayer)
        : Layer.provideMerge(
            Layer.mergeAll(...(root.services as readonly AnyLayer[] as [AnyLayer, ...AnyLayer[]])),
            root.layer as AnyLayer,
          ),
    );
    const fields = Object.entries(definition?.contributions ?? {}).filter(([, members]) => members.length > 0);
    const readiness = enclosing
      .slice(0, PO_SERVER_SCOPE_LEVELS.indexOf(at) + 1)
      .flatMap((scope) => plugin[scope]?.roots.flatMap((root) => root.readiness ?? []) ?? []);
    return { at, layers, fields, readiness, activities: roots.filter((root) => root.activities.length > 0) };
  });
  return { enclosing, levels, nearestFirst: levels.toReversed() };
}

// Keep the static adjacency list separate from live versions, gates and per-session grants.
function compileEdges(plugin: PoEffectServerPlugin) {
  const declared = mountInjections(plugin, 'session')
    .map(canonical)
    .filter((tag) => !GENERATION_SERVICES.has(tag.name));
  const required = requiredInjections(plugin, 'session', declared);
  const workspace = (plugin.provides?.workspace ?? []).map(canonical);
  return { declared, required, workspace };
}

/** One session mount service per workspace. A reloaded build has a new object identity. */
export class SessionMounts {
  private readonly plans = new WeakMap<PoEffectServerPlugin, ReturnType<typeof compileMount>>();

  private readonly edges = new WeakMap<PoEffectServerPlugin, ReturnType<typeof compileEdges>>();
  private rebuilds = 0;

  // Contract declarations are immutable for a build. Rebinding never changes an edge.
  dependencies(plugin: PoEffectServerPlugin) {
    let edges = this.edges.get(plugin);
    if (!edges) {
      edges = compileEdges(plugin);
      this.edges.set(plugin, edges);
      this.rebuilds++;
    }
    return edges;
  }

  /** Serialized edge payload of the specified live build set, not a retained heap estimate. */
  stats(live: Iterable<PoEffectServerPlugin>) {
    let bytes = 0;
    let entries = 0;
    for (const plugin of new Set(live)) {
      const edges = this.edges.get(plugin);
      if (!edges) continue;
      entries++;
      bytes += new TextEncoder().encode(
        JSON.stringify([plugin.name, ...edges.declared.map((t) => t.name), ...edges.workspace.map((t) => t.name)]),
      ).byteLength;
    }
    return { entries, bytes, rebuilds: this.rebuilds };
  }

  plan(plugin: PoEffectServerPlugin) {
    let plan = this.plans.get(plugin);
    if (!plan) {
      plan = compileMount(plugin, 'session');
      this.plans.set(plugin, plan);
    }
    return plan;
  }
}
