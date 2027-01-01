import {
  defineIntelligenceContributor,
  PO_INTELLIGENCE_SCHEMA_VERSION,
  type IntelligenceDeltaBatch,
} from '@agimon-ai/po-core/intelligence';
import type { WakeProvider } from '@agimon-ai/po-wake';

import type { ProjectionAccess } from '../blockerProjection/type';

async function active(access: ProjectionAccess) {
  const service = access.service();
  const origin = access.origin();
  if (!service) throw new Error('Blocker store unavailable');
  const page = await service.list({ authorityPartition: origin.authorityPartition, limit: 200 });
  if (
    service !== access.service() ||
    JSON.stringify(origin) !== JSON.stringify(access.origin()) ||
    page.nextCursor ||
    page.coverage.state !== 'ready'
  )
    throw new Error('Incomplete blocker snapshot');
  return page.records.filter(
    (b) =>
      b.state !== 'resolved' &&
      b.state !== 'cancelled' &&
      b.origin.sessionId === origin.sessionId &&
      b.origin.workspaceId === origin.workspaceId &&
      b.origin.authorityPartition === origin.authorityPartition &&
      b.origin.seat?.tenureId === origin.seat?.tenureId &&
      b.origin.seat?.positionId === origin.seat?.positionId,
  );
}

export async function escalatedBlockers(access: ProjectionAccess) {
  if (!access.service()) return [];
  return (await active(access))
    .filter((b) => b.state === 'escalated')
    .map((b) => ({
      kind: 'escalated' as const,
      entityId: b.id,
      revision: String(b.revision),
    }));
}

/** Read-only mirror. Only the recovery slot claims, admits and acknowledges an assessment. */
export function blockerRecords(access: ProjectionAccess, recoveryAvailable = false): WakeProvider {
  const source = '@agimon-ai/po-blocker';
  return {
    source,
    async records() {
      return (await active(access)).map((b) => {
        const times = [b.nextRetryAt, b.nextEscalationAt].filter((t): t is number => t !== undefined);
        const dueAt = times.length ? Math.min(...times) : undefined;
        const links = b.links.filter(
          (l) => l.relation === 'blocks' && l.entity.authorityPartition === b.origin.authorityPartition,
        );
        return {
          source,
          title: 'Blocked work',
          covers: false,
          due: false,
          dueSince: b.createdAt,
          dueAt,
          deliveryKey: JSON.stringify([b.id, b.revision]),
          progress: String(b.revision),
          obstacle:
            b.category === 'decision'
              ? ('approval' as const)
              : dueAt === undefined && b.state === 'open'
                ? ('untracked' as const)
                : ('waiting' as const),
          blocksTasks: links.flatMap(({ entity: e }) =>
            e.kind === 'task' && e.sessionId === b.origin.sessionId && e.workspaceId === b.origin.workspaceId
              ? [e.taskId]
              : [],
          ),
          blocksObjectives: links.flatMap(({ entity: e }) => (e.kind === 'objective' ? [e.objectiveId] : [])),
          line:
            recoveryAvailable && b.state === 'open' && b.category !== 'decision' && dueAt !== undefined
              ? '- Blocked work: recovery is scheduled. Do not retry here. Continue unrelated work.'
              : '- Blocked work: automatic recovery is unavailable. Inspect blockers.list() for the ' +
                (b.category === 'decision'
                  ? 'decision and request it through the owning approval or feedback flow.'
                  : 'required manual action and verify resolution before calling blockers.resolve.') +
                ' Do not retry here. Continue unrelated work.',
          isCurrent: async () => (await active(access)).some((x) => x.id === b.id && x.revision === b.revision),
          async delivered() {
            // This summary is never due. Acknowledging it cannot complete the recovery slot.
          },
        };
      });
    },
  };
}

export function blockerSignals(access: ProjectionAccess) {
  return defineIntelligenceContributor({
    id: 'po-blocker',
    label: 'Blockers',
    description: 'Active session obstacles. Automatic recovery requires an approved pilot.',
    version: '1.0.0',
    families: ['signal'],
    supportsDelta: false,
    maxSignalCount: 8,
    async collect({ authority: a, now, signal }): Promise<IntelligenceDeltaBatch> {
      const origin = access.origin();
      if (
        !a.trustedAssistant ||
        a.sessionId !== origin.sessionId ||
        a.workspaceId !== origin.workspaceId ||
        signal.aborted
      )
        return { items: [], isDelta: false };
      const rows = await active(access);
      signal.throwIfAborted();
      return {
        isDelta: false,
        items: rows.slice(0, 8).map((b) => ({
          version: PO_INTELLIGENCE_SCHEMA_VERSION,
          id: 'po-blocker:' + b.id,
          revision: String(b.revision),
          observedAt: now,
          expiresAt: new Date(Date.parse(now) + 300000).toISOString(),
          audience: {
            scope:
              a.lane === 'private'
                ? a.parentSpaceId
                  ? 'personal-in-space'
                  : 'personal'
                : a.constituency === 'org-seat'
                  ? 'org-seat'
                  : 'workspace',
            workspaceId: a.workspaceId,
            partitionKey: a.partitionKey,
          },
          references: [
            { namespace: 'po-blocker', resourceType: 'blocker', resourceId: b.id, revision: String(b.revision) },
          ],
          correlationKeys: [],
          kind: 'signal',
          signalType: 'blocker-state',
          state: b.state,
          summary: 'Blocked work. Do not duplicate recovery or infer approval.',
        })),
      };
    },
  });
}
