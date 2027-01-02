import { useT } from '@agimon-ai/po-core/web';
import { LoadingState } from '@agimon-ai/po-web-components';
import { lazy, Suspense } from 'react';

import { OrganizationRedirect } from '../../components/OrganizationRedirect';
import { useChartSelection, useOpenOrgAction } from '../../stores/orgAction';

const EmbeddedChart = lazy(async () => ({ default: (await import('./OrgChartView')).OrgChartView }));

/** One host's whole chart. Selection stays here, so choosing someone never leaves the page. */
function HostChart({ hostId }: { hostId: string }) {
  const [search, setSearch] = useChartSelection(hostId);
  const openActionTarget = useOpenOrgAction(hostId);
  return (
    <EmbeddedChart
      openActionTarget={openActionTarget}
      hostId={hostId}
      sessionIds={[]}
      search={search}
      onSearchChange={setSearch}
    />
  );
}

/** The /org-chart page: a link to one assistant opens its profile, a plain link opens the chart itself. */
export function OrganizationChartPage() {
  const t = useT();
  return (
    <OrganizationRedirect
      renderChart={(hostId) => (
        <Suspense fallback={<LoadingState label={t('webDashboard.orgChart.loading', 'Loading organization chart')} />}>
          <HostChart hostId={hostId} />
        </Suspense>
      )}
    />
  );
}
