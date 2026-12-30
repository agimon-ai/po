import { Layer } from 'effect';

import type { PoBoundaryFailure } from '../dataTypes/effectBoundaryErrors';
import type { PoEffectServerLevel, PoEffectServerPlugin } from '../extensions/effectServerPlugin';
import type { PoApiScope } from '../schemas/packageApi';
import { PO_SERVER_SCOPE_LEVELS } from '../schemas/serverScope';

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

/** One session mount service per workspace. A reloaded build has a new object identity. */
export class SessionMounts {
  private readonly plans = new WeakMap<PoEffectServerPlugin, ReturnType<typeof compileMount>>();

  plan(plugin: PoEffectServerPlugin) {
    let plan = this.plans.get(plugin);
    if (!plan) {
      plan = compileMount(plugin, 'session');
      this.plans.set(plugin, plan);
    }
    return plan;
  }
}
