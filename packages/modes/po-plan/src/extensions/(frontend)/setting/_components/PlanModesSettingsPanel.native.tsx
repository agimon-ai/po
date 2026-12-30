import { type SettingsPanelProps, useT } from '@agimon-ai/po-core/native';

import type { PlanModesPlace } from '../../_lib/planModesApi';
import * as planModesApi from '../../_lib/planModesApi.native';
import { PlanModesNativeView } from './PlanModesView.native';
import { usePlanModes } from './usePlanModes';

const HOST: PlanModesPlace = { scope: 'host' };

/** Settings > Plan modes on the phone: host modes only. */
export function PlanModesSettingsPanel({ request, requestWithStepUp }: SettingsPanelProps) {
  const state = usePlanModes(planModesApi, { request, requestWithStepUp }, HOST, useT());
  return (
    <PlanModesNativeView
      modes={state.modes}
      hidden={state.hidden}
      loadFailed={state.loadFailed}
      stale={state.stale}
      dialog={state.dialog}
      draft={state.draft}
      errors={state.errors}
      conflict={state.conflict}
      failed={state.failed}
      busy={state.busy}
      onAdd={state.add}
      onEdit={state.edit}
      onRemove={state.remove}
      onDraftChange={state.changeDraft}
      onSubmit={state.submit}
      onCancel={state.close}
      onReload={state.reloadAfterConflict}
      onRetry={state.retry}
    />
  );
}
