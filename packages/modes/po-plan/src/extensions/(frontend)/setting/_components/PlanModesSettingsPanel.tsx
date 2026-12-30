import { type SettingsPanelProps, useT } from '@agimon-ai/po-core/web';

import type { PlanModesPlace, PlanModesRequest } from '../../_lib/planModesApi';
import * as planModesApi from '../../_lib/planModesApi';
import { PlanModeEditor, RemovePlanModeDialog } from './PlanModeEditor';
import { PlanModesView } from './PlanModesView';
import { usePlanModes } from './usePlanModes';

const HOST: PlanModesPlace = { scope: 'host' };

/** Settings > Plan modes: modes in this computer's `config.yaml`. */
export function PlanModesSettingsPanel({ request, requestWithStepUp }: SettingsPanelProps) {
  return <PlanModesPage request={request} requestWithStepUp={requestWithStepUp} place={HOST} />;
}

/** The approved list, editor and removal dialog over one file. Shared with the repository panel. */
export function PlanModesPage({
  request,
  requestWithStepUp,
  place,
}: {
  request: PlanModesRequest;
  requestWithStepUp: PlanModesRequest;
  place: PlanModesPlace;
}) {
  const t = useT();
  const state = usePlanModes(planModesApi, { request, requestWithStepUp }, place, t);
  const { dialog } = state;
  return (
    <>
      <PlanModesView
        scope={place.scope}
        modes={state.modes}
        hidden={state.hidden}
        loadFailed={state.loadFailed}
        stale={state.stale}
        onAdd={state.add}
        onEdit={state.edit}
        onRemove={state.remove}
        onRetry={state.retry}
      />
      <PlanModeEditor
        open={dialog !== undefined && dialog.kind !== 'remove'}
        scope={place.scope}
        existing={dialog?.kind === 'edit'}
        draft={state.draft}
        errors={state.errors}
        conflict={state.conflict}
        saveFailed={state.failed}
        saving={state.busy}
        onOpenChange={(open) => (open ? undefined : state.close())}
        onDraftChange={state.changeDraft}
        onSubmit={state.submit}
        onReload={state.reloadAfterConflict}
      />
      {dialog?.kind === 'remove' ? (
        <RemovePlanModeDialog
          open
          mode={dialog.mode}
          removing={state.busy}
          failed={state.failed}
          onOpenChange={(open) => (open ? undefined : state.close())}
          onConfirm={state.submit}
        />
      ) : null}
    </>
  );
}
