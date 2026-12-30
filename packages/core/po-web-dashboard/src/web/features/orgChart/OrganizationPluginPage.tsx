import { useNavigate, useSearch } from '@tanstack/react-router';
import { useStore } from '@tanstack/react-store';
import { type ComponentProps, lazy, Suspense } from 'react';

import { PluginPage } from '../../components/PluginPage';
import { defaultHostId, splitHostId } from '../../lib/hostIdentity';
import type { OrganizationChartSearch } from '../../lib/orgChartDestination';
import { sessionsStore } from '../../stores/sessionsStore';
import { useSessionAvatars } from '../../stores/useSessionAvatars';

const EmbeddedChart = lazy(async () => ({ default: (await import('./OrgChartView')).OrgChartView }));

/** Bind the profile page to its own host, not the session selected behind it. */
function useOrganizationPageProps(pageId: string, workspaceId?: string) {
  const navigate = useNavigate();
  const owner = splitHostId(pageId);
  const hostId = owner?.hostId ?? splitHostId(workspaceId ?? '')?.hostId ?? defaultHostId();
  const chart: OrganizationChartSearch | undefined = useSearch({ strict: false, select: (search) => search.chart });
  const byId = useStore(sessionsStore, (state) => state.byId);
  const ids = Object.keys(byId).filter(
    (id) =>
      splitHostId(id)?.hostId === hostId &&
      (workspaceId === undefined || byId[id]?.summary.workspaceId === workspaceId),
  );
  const urls = useSessionAvatars(ids, byId);
  const organizationAvatarUrls = Object.fromEntries(
    Object.entries(urls).map(([id, url]) => [splitHostId(id)?.localId ?? id, url]),
  );
  const onSearchChange = (next: OrganizationChartSearch, profileItem?: string) => {
    void navigate({
      to: '/page/$pageId',
      params: { pageId },
      search: (previous: { item?: string; workspace?: string }) => ({
        ...previous,
        item: profileItem ?? previous.item,
        tab: 'organization',
        chart: { ...next, host: hostId ?? 'local' },
      }),
      resetScroll: false,
    });
  };
  return {
    organizationAvatarUrls,
    openOrgChart: ({ profileItem, ...selection }: OrganizationChartSearch & { profileItem?: string } = {}) =>
      onSearchChange({ ...selection, view: 'canvas' }, profileItem),
    renderOrganizationChart: ({ sessionIds, profileItem }: { profileItem?: string; sessionIds: readonly string[] }) => (
      <Suspense fallback={null}>
        <EmbeddedChart
          hostId={hostId}
          sessionIds={sessionIds}
          search={chart?.host && chart.host !== (hostId ?? 'local') ? {} : (chart ?? {})}
          onSearchChange={(next: OrganizationChartSearch) => onSearchChange(next, profileItem)}
        />
      </Suspense>
    ),
  };
}

type PageProps = Omit<ComponentProps<typeof PluginPage>, 'pageCapabilities'>;

function ProfilePage(props: PageProps) {
  const capabilities = useOrganizationPageProps(props.pageId, props.workspaceId);
  return <PluginPage {...props} pageCapabilities={capabilities} />;
}

export function OrganizationPluginPage(props: PageProps) {
  const localId = splitHostId(props.pageId)?.localId ?? props.pageId;
  return localId === 'profiles' ? <ProfilePage {...props} /> : <PluginPage {...props} />;
}
