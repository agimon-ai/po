import { useT } from '@agimon-ai/po-core/web';
import { LoadingState } from '@agimon-ai/po-web-components';
import { lazy, Suspense } from 'react';

import { useChartSelection, useOpenOrgAction } from '../../stores/orgAction';

const EmbeddedChart = lazy(async () => ({ default: (await import('./OrgChartView')).OrgChartView }));

/** One computer's chart for a Home tile. Selection stays here, so choosing someone never leaves Home. */
export function HomeOrganizationChart({
  host,
  sessionIds,
  onSetUp,
}: {
  host: { id: string; name: string };
  sessionIds: readonly string[];
  /** Starts a chat where the person can ask for positions. */
  onSetUp: () => void;
}) {
  const t = useT();
  const [search, setSearch] = useChartSelection(host.id);
  const openActionTarget = useOpenOrgAction(host.id);
  return (
    <Suspense fallback={<LoadingState label={t('webDashboard.orgChart.loading', 'Loading organization chart')} />}>
      <EmbeddedChart
        openActionTarget={openActionTarget}
        hosts={[host]}
        hostId={host.id}
        sessionIds={sessionIds}
        search={search}
        onSearchChange={setSearch}
        onSetUp={onSetUp}
      />
    </Suspense>
  );
}
