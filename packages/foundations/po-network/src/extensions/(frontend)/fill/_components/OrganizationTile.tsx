import { useT, type WebPluginSlotProps } from '@agimon-ai/po-core/web';
import { EmptyState } from '@agimon-ai/po-web-components';

const WHOLE_COMPUTER: readonly string[] = [];

/** One computer's reporting lines, drawn by the host: a plugin cannot import the dashboard's chart. */
export function OrganizationTile({ renderOrganizationChart }: WebPluginSlotProps) {
  const t = useT();
  return (
    renderOrganizationChart?.({ sessionIds: WHOLE_COMPUTER }) ?? (
      <EmptyState title={t('session.home.organizationUnavailable', 'The organization chart is not available here')} />
    )
  );
}
