import { isHostId, qualifyHostId } from './hostIdentity';
import {
  resolveOrgChartDestination,
  type OrganizationBinding,
  type OrganizationChartSearch,
} from './orgChartDestination';
import { projectOrgChart, type OrgChartHost } from './orgChartModel';

export function organizationBindings(
  hosts: readonly OrgChartHost[],
  sessions: Readonly<Record<string, { summary: { workspaceId?: string; profile?: { name: string } } }>>,
): OrganizationBinding[] {
  const bindings: OrganizationBinding[] = [];
  for (const host of projectOrgChart(hosts).hosts) {
    if (host.coverage !== 'live' && host.coverage !== 'unsupported') continue;
    if (host.id !== 'local' && !isHostId(host.id)) continue;
    const key = (id: string) => (host.id === 'local' ? id : qualifyHostId(host.id, id));
    for (const workspace of host.workspaces) {
      if (workspace.available === false) continue;
      const review = host.reviews.some((row) => row.coordinatorWorkspaceId === workspace.id);
      for (const session of workspace.sessions) {
        const summary = sessions[key(session.id)]?.summary;
        if (!summary?.profile?.name || summary.workspaceId !== key(workspace.id)) continue;
        bindings.push({
          host: host.id,
          workspace: workspace.id,
          session: session.id,
          ...(review && workspace.seat && 'sessionId' in workspace.seat && workspace.seat.sessionId === session.id
            ? { review: workspace.id }
            : {}),
          profile: { pageId: key('profiles'), item: summary.profile.name, workspace: summary.workspaceId },
        });
      }
    }
  }
  return bindings;
}

export function organizationNavigation(chart: OrganizationChartSearch, bindings: readonly OrganizationBinding[]) {
  const destination = resolveOrgChartDestination(chart, bindings);
  return destination.kind === 'resolved'
    ? { to: '/page/$pageId' as const, params: { pageId: destination.pageId }, search: destination.search }
    : { to: '/org-chart' as const, search: chart };
}
