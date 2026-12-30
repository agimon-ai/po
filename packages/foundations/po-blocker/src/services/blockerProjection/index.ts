import { operationalProjection, type OperationalRead } from '@agimon-ai/po-core/intelligence';

import type { ProjectionAccess } from './type';

/** Only bounded, session-owned references. Text and attempt evidence stay in the blocker store. */
export function blockerProjection(access: ProjectionAccess) {
  const read = operationalProjection('po-blocker', async (output) => {
    const service = access.service();
    if (!service) throw new Error('Blocker store unavailable');
    const { authorityPartition } = output;
    const page = await service.list({ authorityPartition, limit: 200 });
    if (
      service !== access.service() ||
      page.coverage.state === 'unavailable' ||
      page.coverage.state === 'missingSource'
    )
      throw new Error('Blocker source unavailable');
    if (page.nextCursor || page.coverage.state === 'partial') output.partial();
    for (const blocker of page.records) {
      if (
        blocker.origin.authorityPartition !== authorityPartition ||
        blocker.origin.sessionId !== output.sessionId ||
        blocker.origin.workspaceId !== output.workspaceId
      ) {
        output.partial();
        continue;
      }
      const node = {
        kind: 'blocker',
        authorityPartition,
        ownerType: 'session',
        ownerId: output.sessionId,
        id: blocker.id,
      } as const;
      output.node(node);
      output.edge(node, output.session, 'origin');
      if (blocker.state === 'resolved' || blocker.state === 'cancelled') continue;
      output.edge(node, output.session, 'active');
      for (const link of blocker.links) {
        if (link.entity.authorityPartition !== authorityPartition) {
          output.partial();
          continue;
        }
        output.edge(node, link.entity, link.relation);
      }
      for (const [kind, time] of [
        ['retry', blocker.nextRetryAt],
        ['escalation', blocker.nextEscalationAt],
      ] as const) {
        if (time !== undefined)
          output.edge(
            node,
            { kind: 'wake', authorityPartition, ownerType: 'blocker', ownerId: blocker.id, id: kind + ':' + time },
            'due',
          );
      }
    }
  });
  return async (request: OperationalRead) => {
    const origin = access.origin();
    if (origin.authorityPartition !== request.authorityPartition) throw new Error('Blocker partition denied');
    const page = await read(request);
    const current = access.origin();
    if (
      current.authorityPartition !== request.authorityPartition ||
      origin.seat?.positionId !== current.seat?.positionId ||
      origin.seat?.tenureId !== current.seat?.tenureId
    )
      throw new Error('Blocker access changed');
    return page;
  };
}
