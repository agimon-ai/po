import { t as translate, useT } from '@agimon-ai/po-core/web';
import {
  Button,
  SettingsActions,
  SettingsCard,
  SettingsNote,
  SettingsSection,
  SettingsSectionDescription,
  SettingsSectionHeader,
  SettingsSectionTitle,
  Textarea,
} from '@agimon-ai/po-web-components';
import { useEffect, useState } from 'react';

import { getWorkspace, setWorkspaceInstructions } from '../../lib/hubApi';
import { useDashboardState } from '../../stores/dashboardStateStore';
import { applyWorkspaceUpsert } from '../../stores/workspacesStore';

interface RepositoryInstructionsViewProps {
  value: string;
  saving?: boolean;
  loading?: boolean;
  error?: string;
  onChange: (value: string) => void;
  onSave: () => void;
  onRetry?: () => void;
}

/** Approved presentation shared by settings and its deterministic stories. */
export function RepositoryInstructionsView({
  value,
  saving = false,
  loading = false,
  error = '',
  onChange,
  onSave,
  onRetry,
}: RepositoryInstructionsViewProps) {
  const t = useT();
  return (
    <SettingsSection>
      <SettingsSectionHeader>
        <SettingsSectionTitle>{t('webDashboard.settings.instructions.title', 'Instructions')}</SettingsSectionTitle>
        <SettingsSectionDescription>
          {t('webDashboard.settings.instructions.description', 'How you want Po to work in this workspace.')}
        </SettingsSectionDescription>
      </SettingsSectionHeader>
      <SettingsCard>
        <div className="flex min-w-0 flex-col gap-3 px-5 py-4">
          <label htmlFor="workspace-instructions" className="text-base font-medium text-po-hi">
            {t('webDashboard.settings.instructions.label', 'Workspace instructions')}
          </label>
          <Textarea
            id="workspace-instructions"
            value={value}
            onChange={(event) => onChange(event.target.value)}
            rows={6}
            className="w-full resize-y"
            placeholder={t(
              'webDashboard.settings.instructions.placeholder',
              'For example, ask before pushing changes.',
            )}
            disabled={saving || loading}
            aria-describedby={error ? 'instructions-help instructions-error' : 'instructions-help'}
          />
          <SettingsNote id="instructions-help">
            {t('webDashboard.settings.instructions.help', 'Applies to new and reopened sessions.')}
          </SettingsNote>
          {error ? (
            <p id="instructions-error" role="alert" className="text-sm leading-relaxed text-po-red">
              {error}
            </p>
          ) : null}
        </div>
      </SettingsCard>
      {loading ? (
        <SettingsNote>{t('webDashboard.settings.instructions.reading', 'Reading instructions…')}</SettingsNote>
      ) : null}
      <SettingsActions>
        {loading && error ? (
          <Button variant="outline" size="sm" onClick={onRetry}>
            {t('webDashboard.settings.instructions.retry', 'Try again')}
          </Button>
        ) : null}
        <Button
          variant="primary"
          size="sm"
          loading={saving}
          loadingLabel={t('webDashboard.settings.instructions.savingLabel', 'Saving instructions')}
          disabled={saving || loading}
          onClick={onSave}
        >
          {saving
            ? t('webDashboard.settings.instructions.saving', 'Saving instructions…')
            : t('webDashboard.settings.instructions.save', 'Save instructions')}
        </Button>
      </SettingsActions>
    </SettingsSection>
  );
}

interface InstructionsState {
  value: string;
  loaded: boolean;
  saving: boolean;
  error: string;
}

/** Registry metadata only. Repository config and the hub presence feed do not own this draft. */
export function RepositoryInstructions({ workspaceId }: { workspaceId: string }) {
  const t = useT();
  const [attempt, setAttempt] = useState(0);
  const [state, setState, store] = useDashboardState<InstructionsState>(
    JSON.stringify(['workspace-instructions', workspaceId]),
    { value: '', loaded: false, saving: false, error: '' },
  );

  useEffect(() => {
    if (store.state.loaded) return;
    let current = true;
    void getWorkspace(workspaceId).then((result) => {
      if (!current) return;
      setState((previous) =>
        'error' in result
          ? {
              ...previous,
              error: translate(
                'webDashboard.settings.instructions.loadError',
                'Instructions could not be loaded. {error}',
                { error: result.error },
              ),
            }
          : { ...previous, value: result.workspace.instructions ?? '', loaded: true, error: '' },
      );
    });
    return () => {
      current = false;
    };
  }, [workspaceId, setState, store, attempt]);

  const save = async (): Promise<void> => {
    if (store.state.saving || !store.state.loaded) return;
    const value = store.state.value;
    setState((previous) => ({ ...previous, saving: true, error: '' }));
    const result = await setWorkspaceInstructions(workspaceId, value);
    if ('error' in result) {
      setState((previous) => ({
        ...previous,
        saving: false,
        error: t(
          'webDashboard.settings.instructions.saveError',
          'Instructions could not be saved. Your changes are still here. Try saving again.',
        ),
      }));
      return;
    }
    applyWorkspaceUpsert({ workspace: result.workspace });
    // The setter belongs to the initiating workspace, even after the picker changes.
    setState((previous) => ({ ...previous, saving: false, error: '' }));
  };

  return (
    <RepositoryInstructionsView
      value={state.value}
      saving={state.saving}
      loading={!state.loaded}
      error={state.error}
      onRetry={() => setAttempt((previous) => previous + 1)}
      onChange={(value) => setState((previous) => ({ ...previous, value }))}
      onSave={() => void save()}
    />
  );
}
