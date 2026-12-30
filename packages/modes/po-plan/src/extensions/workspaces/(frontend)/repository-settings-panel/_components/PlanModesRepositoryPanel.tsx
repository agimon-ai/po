import type { RepositorySettingsPanelProps } from '@agimon-ai/po-core/web';
import { useMemo } from 'react';

import type { PlanModesPlace } from '../../../../(frontend)/_lib/planModesApi';
import { PlanModesPage } from '../../../../(frontend)/setting/_components/PlanModesSettingsPanel';

/** Plan modes in the picked repository's `.po/config.yaml`, addressed by its hub id. */
export function PlanModesRepositoryPanel({ repository, request, requestWithStepUp }: RepositorySettingsPanelProps) {
  const id = repository?.id;
  const place = useMemo<PlanModesPlace | undefined>(
    () => (id === undefined ? undefined : { scope: 'workspace', workspaceId: id }),
    [id],
  );
  if (place === undefined) return null;
  return <PlanModesPage key={id} request={request} requestWithStepUp={requestWithStepUp} place={place} />;
}
