import { useT } from '@agimon-ai/po-core/web';
import {
  Button,
  EmptyState,
  LoadingState,
  MonitorIcon,
  RefreshIcon,
  SettingsDescription,
  SettingsHeader,
  SettingsNote,
  SettingsPage,
  SettingsTitle,
} from '@agimon-ai/po-web-components';
import { fetchWithStepUp } from '@agimon-ai/po-web-security/browser';
import { useStore } from '@tanstack/react-store';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type { RepositorySelectionChanges, SettingsRepository } from '../../../types/settings';
import { ContributedSettings } from '../../components/ContributedSettings';
import { WorkspaceCoordinationSummary } from '../../components/WorkspaceCoordinationSummary';
import { dashboardLogger } from '../../lib/dashboardLogger';
import { focusWorkspaceWebPlugins } from '../../lib/pluginCompositions';
import { sealedHttpSession } from '../../lib/sealedSession';
import { listSettingsRepositories, type ListSettingsRepositoriesResult } from '../../lib/settingsApi';
import {
  movedSettingsLayer,
  WORKSPACE_AI_SETTINGS_SECTION,
  WORKSPACE_EXTENSIONS_SETTINGS_SECTION,
  type SettingsSection,
} from '../../lib/settingsSections';
import { dashboardStateFor } from '../../stores/dashboardStateStore';
import { settingsDraftStore, type SettingsDraftState } from '../../stores/settingsDraftStore';
import { workspacesStore } from '../../stores/workspacesStore';
import { rememberedRepository, rememberRepository } from './rememberedRepository';
import { RepositorySettings } from './RepositorySettings';
import { SettingsMenu } from './SettingsMenu';
import { WorkspaceAiSettings } from './WorkspaceAiSettings';
import { WorkspaceExtensionsSettings } from './WorkspaceExtensionsSettings';

const requestThroughSealedSession = (input: string, init?: RequestInit): Promise<Response> =>
  sealedHttpSession.fetch(input, init);

/** Why the list is not showing repositories: still reading, the computer is offline, or the read failed. */
type ListStatus = { kind: 'loading' } | { kind: 'ready' } | { kind: 'offline' } | { kind: 'failed'; error: string };

function listStatusOf(result: ListSettingsRepositoriesResult): ListStatus {
  if (result.ok) return { kind: 'ready' };
  return result.offline ? { kind: 'offline' } : { kind: 'failed', error: result.error };
}

const TEMPLATE_WORKSPACE_TARGET = 'workspace:';

/**
 * Unsaved edits for one repository across both draft stores: contributed
 * config pages keep theirs in settingsDraftStore, while Defaults and Layout
 * keep theirs in dashboardStateStore. Counted here so a workspace switch
 * never hides them.
 */
export function workspaceUnsavedCount(input: {
  repositoryId: string;
  contributed: Readonly<Record<string, SettingsDraftState>>;
  repositoryDrafts: RepositorySelectionChanges;
  templateDraft: { target: string; id: string } | null;
}): number {
  const { repositoryId, contributed, repositoryDrafts, templateDraft } = input;
  if (repositoryId === '') return 0;
  let count = Object.keys(repositoryDrafts).length;
  for (const [key, state] of Object.entries(contributed)) {
    const [scope, , workspaceId] = JSON.parse(key) as [string, string, string];
    if (scope === 'repository' && workspaceId === repositoryId) count += Object.keys(state.drafts).length;
  }
  if (templateDraft?.target === `${TEMPLATE_WORKSPACE_TARGET}${repositoryId}`) count += 1;
  return count;
}

const repositoryDraftsStore = (repositoryId: string) =>
  dashboardStateFor<RepositorySelectionChanges>(`${JSON.stringify(['repository', repositoryId])}/drafts`, {});
const templateDraftStore = () => dashboardStateFor<{ target: string; id: string } | null>('template/draft', null);

function useWorkspaceUnsaved(repositoryId: string): number {
  const contributed = useStore(settingsDraftStore);
  const repositoryDrafts = useStore(repositoryDraftsStore(repositoryId));
  const templateDraft = useStore(templateDraftStore());
  return workspaceUnsavedCount({ repositoryId, contributed, repositoryDrafts, templateDraft });
}

export function RepositoryWorkspace({
  current,
  initialRepositoryId,
  onRepositoryChange,
  onReady,
  isSignedInWorkerOrigin = false,
}: {
  current: SettingsSection;
  isSignedInWorkerOrigin?: boolean;
  initialRepositoryId?: string;
  onRepositoryChange?: (repositoryId: string) => void;
  onReady?: (ready: boolean) => void;
}) {
  const t = useT();
  const workspaceFingerprint = useStore(workspacesStore, (state) => state.order.join('\n'));
  const [repositories, setRepositories] = useState<readonly SettingsRepository[]>([]);
  const [repositoryId, setRepositoryId] = useState(() => initialRepositoryId ?? rememberedRepository());
  const [status, setStatus] = useState<ListStatus>({ kind: 'loading' });
  const loading = status.kind === 'loading';
  const unavailable = status.kind === 'offline' || status.kind === 'failed';
  const unsaved = useWorkspaceUnsaved(repositoryId);
  // Templates pass an inline callback; reading it through a ref keeps each render from re-running focus and navigating again.
  const repositoryChange = useRef(onRepositoryChange);
  useEffect(() => {
    repositoryChange.current = onRepositoryChange;
  }, [onRepositoryChange]);
  const repository = useMemo(
    () => repositories.find((candidate) => candidate.id === repositoryId) ?? null,
    [repositories, repositoryId],
  );

  useEffect(() => {
    let currentRequest = true;
    // eslint-disable-next-line react/set-state-in-effect -- marks the in-flight request that lists the hub's repositories over HTTP.
    setStatus({ kind: 'loading' });
    void listSettingsRepositories().then((result) => {
      if (!currentRequest) return;
      setStatus(listStatusOf(result));
      if (!result.ok) return;
      const found = result.repositories;
      setRepositories(found);
      setRepositoryId((selected) => {
        const next = found.some((candidate) => candidate.id === selected)
          ? selected
          : (found.find((candidate) => candidate.active)?.id ?? found[0]?.id ?? '');
        if (next) rememberRepository(next);
        return next;
      });
    });
    return () => {
      currentRequest = false;
    };
  }, [workspaceFingerprint]);

  useEffect(() => {
    if (loading) return;
    let cancelled = false;
    void focusWorkspaceWebPlugins(repositoryId || null)
      .then(() => {
        if (cancelled) return;
        // Carry the pick into a legacy bookmark before Settings redirects it to Plugins.
        if (repositoryId && !initialRepositoryId && repositoryChange.current && movedSettingsLayer(current.id)) {
          repositoryChange.current(repositoryId);
        } else onReady?.(true);
      })
      .catch((error: unknown) => dashboardLogger.error('Repository workspace load failed.', { error }));
    return () => {
      cancelled = true;
    };
  }, [repositoryId, loading, onReady, initialRepositoryId, current.id]);

  const refresh = useCallback((): void => {
    setStatus({ kind: 'loading' });
    void listSettingsRepositories().then((result) => {
      setStatus(listStatusOf(result));
      if (result.ok) setRepositories(result.repositories);
    });
  }, []);

  const panel = current.repositoryPanel;
  const Panel = panel?.component;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex min-w-0 shrink-0 items-center gap-3 border-b border-po-border-soft px-3 py-2.5 sm:px-5 lg:px-6">
        <span title={repository?.path} className="min-w-0 flex-1 truncate font-mono text-sm text-po-dim">
          {repository?.path}
        </span>
        {unsaved === 0 ? null : (
          <SettingsNote data-testid="repository-workspace-unsaved" className="shrink-0">
            {unsaved === 1
              ? t('webDashboard.settings.workspace.unsavedOne', '1 unsaved change')
              : t('webDashboard.settings.workspace.unsavedMany', '{count} unsaved changes', { count: unsaved })}
          </SettingsNote>
        )}
        <Button
          variant="ghost"
          size="icon-md"
          aria-label={t('webDashboard.settings.workspace.refresh', 'Refresh repositories')}
          title={t('webDashboard.settings.workspace.refresh', 'Refresh repositories')}
          loading={loading}
          disabled={loading}
          onClick={refresh}
          className="shrink-0 text-po-dim"
        >
          <RefreshIcon aria-hidden className="size-4" />
        </Button>
      </div>
      <div className="flex min-h-0 flex-1 flex-col lg:flex-row">
        <SettingsMenu active={current.id} workspace="repository" repositoryId={repositoryId} />
        <section
          data-testid="settings-content"
          className="min-w-0 flex-1 overflow-y-auto px-3 py-3 sm:px-5 sm:py-5 lg:px-8"
        >
          {/* Same column width the general workspace uses. */}
          <div className="mx-auto flex w-full max-w-5xl flex-col gap-8">
            {status.kind === 'offline' ? (
              <EmptyState
                data-testid="repository-workspace-offline"
                icon={<MonitorIcon aria-hidden className="size-5" />}
                title={t('webDashboard.settings.workspace.offlineTitle', 'This computer is offline')}
                description={t(
                  'webDashboard.settings.workspace.offlineDetail',
                  'Its workspaces show here again once it reconnects.',
                )}
                action={{
                  label: t('webDashboard.settings.workspace.retry', 'Try again'),
                  onAction: refresh,
                  testId: 'repository-workspace-retry',
                }}
              />
            ) : null}
            {status.kind === 'failed' ? (
              <EmptyState
                data-testid="repository-workspace-failed"
                tone="error"
                title={t('webDashboard.settings.workspace.failedTitle', "Couldn't load workspaces")}
                description={status.error}
                action={{
                  label: t('webDashboard.settings.workspace.retry', 'Try again'),
                  onAction: refresh,
                  testId: 'repository-workspace-retry',
                }}
              />
            ) : null}
            {loading && repository === null && panel === undefined ? (
              <LoadingState
                data-testid="repository-workspace-loading"
                size="compact"
                label={t('webDashboard.settings.workspace.loading', 'Loading repositories')}
              />
            ) : null}
            {unavailable || (loading && repository === null) ? null : current.id === 'repositories' ? (
              <>
                {repository ? <WorkspaceCoordinationSummary workspaceId={repository.id} settings /> : null}
                <RepositorySettings
                  repository={repository}
                  isSignedInWorkerOrigin={isSignedInWorkerOrigin}
                  axes={['profile']}
                />
              </>
            ) : null}
            {unavailable || (loading && repository === null) || current.id !== WORKSPACE_AI_SETTINGS_SECTION ? null : (
              <WorkspaceAiSettings repository={repository} isSignedInWorkerOrigin={isSignedInWorkerOrigin} />
            )}
            {unavailable || current.id !== WORKSPACE_EXTENSIONS_SETTINGS_SECTION ? null : (
              <WorkspaceExtensionsSettings
                current={current}
                repository={repository}
                loading={loading}
                request={requestThroughSealedSession}
                requestWithStepUp={fetchWithStepUp}
                isSignedInWorkerOrigin={isSignedInWorkerOrigin}
              />
            )}
            {unavailable || current.contribution === undefined ? null : (
              <ContributedSettings
                section={current.contribution}
                scope="repository"
                repoRoot={repository?.path ?? ''}
                workspaceId={repository?.id}
              />
            )}
            {unavailable || panel === undefined || Panel === undefined ? null : (
              <SettingsPage data-testid={`repository-settings-panel-${panel.pluginId}`}>
                <SettingsHeader>
                  <SettingsTitle>{panel.label}</SettingsTitle>
                  {panel.detail ? <SettingsDescription>{panel.detail}</SettingsDescription> : null}
                </SettingsHeader>
                {/* Until the list answers, null would read as no repository picked. */}
                {loading && repository === null ? (
                  <LoadingState
                    size="compact"
                    label={t('webDashboard.settings.workspace.loading', 'Loading repositories')}
                  />
                ) : (
                  <Panel
                    repository={repository}
                    request={requestThroughSealedSession}
                    requestWithStepUp={fetchWithStepUp}
                  />
                )}
              </SettingsPage>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
