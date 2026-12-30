import { PO_PACKAGE_HEALTH_CONTRACT, type PoPackageFailureRecord } from '@agimon-ai/po-core/help';
import type { PoServerScope } from '@agimon-ai/po-core/serverPlugin';

export async function bindPackageHealth(
  host: PoServerScope,
  options: {
    failures(): readonly PoPackageFailureRecord[];
    busy(): boolean;
    scopes(): readonly PoServerScope[];
    retained(): number;
    persistenceDegraded(): boolean;
    ready?(): boolean;
  },
): Promise<void> {
  await host.bind(PO_PACKAGE_HEALTH_CONTRACT, {
    failures: () => options.failures(),
    diagnostics() {
      let probation = 0;
      let quarantine = 0;
      let unresolvedRetirements = 0;
      let pending = options.ready?.() === false;
      for (const scope of new Set([host, ...options.scopes()])) {
        const counts = scope.lifecycleCounts();
        probation += counts.probation;
        quarantine += counts.quarantine;
        unresolvedRetirements += counts.unresolvedRetirements;
        pending ||= scope
          .outcomes(scope.packageNames())
          .some(({ status }) => status === 'pending_initial' || status === 'active_with_pending_replacement');
      }
      const failures = options.failures();
      const failed = failures.some(({ previous }) => previous === 'lost');
      const persistenceDegraded = options.persistenceDegraded();
      const degraded = failures.length || persistenceDegraded || unresolvedRetirements || quarantine;
      return {
        busy_host_restart_deferred: options.busy(),
        healthState: failed ? 'failed' : degraded ? 'degraded' : 'healthy',
        readiness: failed ? 'failed' : pending ? 'pending' : 'ready',
        retainedGenerations: options.retained(),
        unresolvedRetirements,
        probation,
        quarantine,
        persistenceDegraded,
      };
    },
  });
}
