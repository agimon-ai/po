import type { ProfileSettings } from '@agimon-ai/po-config/profiles';
import { operationalProjection, type IntelligenceAuthorityContext } from '@agimon-ai/po-core/intelligence';
import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';

import type { ProfileRuntimeSnapshot } from '../profileRuntime/type';

function definitions(routines: ProfileSettings['routines']) {
  const result = new Map<string, { ownerId: string; id: string; definition: string }>();
  for (const routine of routines ?? []) {
    const ownerId = sha256(routine.id);
    for (const kpi of routine.kpis ?? []) {
      const id = sha256(kpi.id);
      const { objectiveRef: o, metricRef: m } = kpi;
      // Compare executable inputs and links without changing the planner's progress key.
      const definition = JSON.stringify([
        routine.objective,
        routine.checks,
        kpi.action,
        kpi.target,
        kpi.window,
        kpi.timezone,
        o?.ownerType,
        o?.ownerId,
        o?.objectiveId,
        m?.sourceId,
        m?.metricId,
      ]);
      result.set(ownerId + id, { ownerId, id, definition });
    }
  }
  return result;
}

export function profileSource(options: {
  authority: () => IntelligenceAuthorityContext | undefined;
  read: () => ProfileRuntimeSnapshot | undefined;
  configured: (
    snapshot: ProfileRuntimeSnapshot,
    authority: IntelligenceAuthorityContext,
  ) => Promise<ProfileSettings['routines'] | undefined>;
}) {
  return operationalProjection('po-profile', async (out) => {
    const unavailable = () => {
      out.partial();
      out.edge(out.session, out.session, 'profileUnavailable');
    };
    try {
      const authority = options.authority();
      if (
        !authority?.trustedAssistant ||
        out.authorityPartition !== JSON.stringify([authority.workspaceId, authority.sessionId])
      )
        return unavailable();
      const applied = options.read();
      if (!applied || applied.signal.aborted) return unavailable();
      if (!applied.profileName) return out.edge(out.session, out.session, 'profileNotApplicable');
      const configured = await options.configured(applied, authority);
      const current = options.authority();
      if (
        !configured ||
        applied.signal.aborted ||
        options.read()?.generation !== applied.generation ||
        !current?.trustedAssistant ||
        current.workspaceId !== authority.workspaceId ||
        current.sessionId !== authority.sessionId ||
        current.partitionKey !== authority.partitionKey ||
        current.sessionGeneration !== authority.sessionGeneration ||
        current.authorityFingerprint !== authority.authorityFingerprint
      )
        return unavailable();
      const profile = {
        authorityPartition: out.authorityPartition,
        kind: 'profile' as const,
        ownerType: 'session',
        ownerId: out.sessionId,
        id: sha256(JSON.stringify([applied.profileName, applied.generation])),
      };
      const expected = definitions(configured);
      const actual = definitions(applied.settings?.routines);
      out.node(profile);
      out.edge(out.session, profile, 'applied');
      if (!expected.size && !actual.size) out.edge(out.session, profile, 'profileNotApplicable');
      for (const key of new Set([...expected.keys(), ...actual.keys()])) {
        const want = expected.get(key);
        const have = actual.get(key);
        const { ownerId, id } = want ?? have!;
        const kpi = {
          authorityPartition: out.authorityPartition,
          kind: 'kpi' as const,
          ownerType: 'routine',
          ownerId,
          id,
        };
        out.node(kpi);
        if (want) out.edge(profile, kpi, 'configuredKpi');
        if (have) out.edge(profile, kpi, 'appliedKpi');
        if (!have) out.edge(profile, kpi, 'missingAppliedKpi');
        else if (!want) out.edge(profile, kpi, 'removedConfiguredKpi');
        else if (want.definition !== have.definition) out.edge(profile, kpi, 'staleAppliedKpi');
      }
    } catch {
      unavailable();
    }
  });
}
