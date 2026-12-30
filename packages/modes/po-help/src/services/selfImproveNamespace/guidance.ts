import type { PoSelfImproveDrift } from '@agimon-ai/po-core/help';

import type { SelfImproveNamespaceOptions, SelfImproveScope } from './type';

/** Join only physical bindings in this scope. Names alone cannot distinguish a shadow or an inherited implementation. */
export function scopedStatus(
  scope: SelfImproveScope,
  drift: PoSelfImproveDrift,
  services: SelfImproveNamespaceOptions['services'],
) {
  if (scope === 'host' || drift.scope !== scope || !drift.packages.length) return drift;
  const advisory =
    scope === 'workspace'
      ? 'For changed workspace implementations, explicitly reload workspace first. This affects sibling sessions. Re-plan before any session reload.'
      : 'Reload session for changed session adapters or session-local fallbacks. If a workspace implementation changed, inspect workspace status and explicitly reload workspace first; siblings are affected.';
  const snapshot = services?.();
  const at = snapshot?.scopes.filter((s) => s.level === scope);
  if (!snapshot || at?.length !== 1) return { ...drift, advisory };
  const consumers = new Map(snapshot.consumers.map((c) => [c.id, c]));
  const bindings = snapshot.services.filter(
    (s) => s.scope.level === scope && s.scope.id === at[0]?.id && s.owner.kind === 'package',
  );
  const packages = drift.packages.map((pkg) => {
    if (pkg.loaded === null) return pkg;
    const liveServices = bindings
      .filter((s) => s.owner.packageName === pkg.packageName)
      .map((s) => ({
        name: s.name,
        ownerScope:
          scope === 'session' && 'provenance' in s && s.provenance === 'session-local-fallback'
            ? 'session-local-fallback'
            : scope,
        dependents: snapshot.edges.flatMap((edge) => {
          if (edge.status !== 'resolved' || edge.service !== s.id) return [];
          const consumer = consumers.get(edge.consumer);
          if (consumer?.owner.kind !== 'package' || !consumer.owner.packageName) return [];
          return [{ packageName: consumer.owner.packageName, scope: consumer.scope.level, kind: edge.kind }];
        }),
      }));
    return liveServices.length ? { ...pkg, liveServices } : pkg;
  });
  return { ...drift, packages, advisory };
}
