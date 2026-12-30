import type { PoPositionsService } from '@agimon-ai/po-core/hubChannel';
import { operationalProjection } from '@agimon-ai/po-core/intelligence';
export function networkSource(resolve: () => PoPositionsService | undefined, sessionId: string) {
  return operationalProjection('po-network', async (out) => {
    const chart = resolve();
    const check = chart?.verifyCaller({ sessionId, main: true });
    if (!chart || !check?.ok || check.position.workspaceId !== out.workspaceId || out.sessionId !== sessionId) {
      out.partial();
      return;
    }
    const { position } = check;
    const seat = {
      authorityPartition: out.authorityPartition,
      kind: 'position' as const,
      ownerType: 'workspace',
      ownerId: out.workspaceId,
      id: position.id,
    };
    out.node(seat);
    out.node(out.session);
    out.edge(out.session, seat, 'holds');
    const tenure = {
      ...seat,
      kind: 'handoff' as const,
      ownerType: 'position',
      ownerId: position.id,
      id: String(position.tenure),
    };
    out.node(tenure);
    out.edge(tenure, out.session, 'assigned');
    out.edge(seat, tenure, 'currentTenure');
    let prior = seat;
    const route = chart.route(position.id);
    for (const step of route.steps) {
      if (!step.positionId || step.workspaceId !== out.workspaceId) break;
      const supervisor = { ...seat, id: step.positionId };
      out.node(supervisor);
      out.edge(prior, supervisor, 'reportsTo');
      prior = supervisor;
    }
  });
}
