import type { SelfImproveNamespaceOptions, SelfImproveScope } from './type';

const order: SelfImproveScope[] = ['host', 'workspace', 'session'];

/** Only reject proven conflicts. A different workspace copy must not cause an unnecessary host reload. */
export async function checkSessionSelection(options: SelfImproveNamespaceOptions, names?: readonly string[]) {
  const status = options.service.status?.bind(options.service);
  if (!status) return;
  const [local, parent] = await Promise.all(
    (['session', 'workspace'] as const).map((scope) => status({ scope, sessionId: options.sessionId })),
  );
  if (!local || !parent || parent.scope !== 'workspace') return;
  const pending = new Map(parent.packages.filter((p) => p.changed && p.built).map((p) => [p.packageName, p.built]));
  const conflict = local.packages.find(
    (p) => p.changed && p.built && (!names || names.includes(p.packageName)) && pending.get(p.packageName) === p.built,
  );
  if (conflict)
    throw new Error(
      conflict.packageName +
        ' has a matching pending workspace build. Run selfImprove.plan() and activate the parent first. Nothing was queued.',
    );
}

/** Read each inventory once. Host built values are approval digests, not comparable to lower-scope identities. */
export async function planReload(options: SelfImproveNamespaceOptions, input: unknown) {
  if (
    input !== undefined &&
    (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some((k) => k !== 'packages'))
  )
    throw new Error('Use selfImprove.plan({ packages: [name] }) or selfImprove.plan() for all changes.');
  const packages = (input as { packages?: unknown } | undefined)?.packages;
  if (
    packages !== undefined &&
    (!Array.isArray(packages) || !packages.length || !packages.every((name) => typeof name === 'string' && name.trim()))
  )
    throw new Error('packages must be a nonempty list of package names.');
  const requested = packages ? new Set<string>(packages) : undefined;
  const status = options.service.status?.bind(options.service);
  if (!status) throw new Error('This host does not report package status.');
  const inventories = await Promise.all(order.map((scope) => status({ scope, sessionId: options.sessionId })));
  const known = new Set(inventories.flatMap((s) => s.packages.map((p) => p.packageName)));
  const missing = [...(requested ?? [])].filter((name) => !known.has(name));
  const steps = inventories.flatMap(({ scope, packages, syncNeeded, syncDriftReason }) => {
    const relevant = packages.filter((p) => !requested || requested.has(p.packageName));
    const changed = relevant.filter((p) => p.changed);
    if (!changed.length && (!syncNeeded || !relevant.length)) return [];
    // Host approval covers the complete change set, including removals. Never implicitly expand a caller's selection.
    const affected = scope === 'host' ? packages.filter((p) => p.changed) : changed;
    const unmeasured = affected
      .filter((p) => !p.built && !p.removalRevision && scope === 'host')
      .map((p) => p.packageName);
    return [
      {
        scope,
        action: unmeasured.length ? 'blocked' : syncNeeded ? 'sync' : 'reload',
        ...(syncDriftReason ? { reason: syncDriftReason } : {}),
        ownerApproval: scope === 'host',
        packages: changed.map((p) => p.packageName),
        additionalPackages: affected
          .filter((p) => requested && !requested.has(p.packageName))
          .map((p) => p.packageName),
        unmeasured,
        impact:
          scope === 'host'
            ? 'Every session on this host'
            : scope === 'workspace'
              ? 'All sessions in this workspace'
              : 'Current session only',
      },
    ];
  });
  return {
    steps,
    missing,
    advice:
      'Inspect the first applicable step and re-plan after each change. Matching parent builds can cover lower scopes. Host changes require fresh status and owner approval. Check plugins() and operation(id) after partial activation; do not replay uncertain effects.',
  };
}
