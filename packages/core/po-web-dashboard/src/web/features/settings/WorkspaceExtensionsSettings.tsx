import { useT, type RepositorySettingsPanelProps } from '@agimon-ai/po-core/web';
import {
  LoadingState,
  SettingsDescription,
  SettingsHeader,
  SettingsPage,
  SettingsSection,
  SettingsSectionDescription,
  SettingsSectionHeader,
  SettingsSectionTitle,
  SettingsTitle,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from '@agimon-ai/po-web-components';
import { useEffect } from 'react';

import type { SettingsRepository } from '../../../types/settings';
import { useDashboardRoute } from '../../lib/dashboardRoute';
import { REPOSITORY_SECTION_PREFIX, type SettingsSection as SettingsMenuSection } from '../../lib/settingsSections';
import { useDashboardState } from '../../stores/dashboardStateStore';
import { RepositorySettings } from './RepositorySettings';

type ExtensionsTab = 'po' | 'agents';

const TAB_CLASS = 'h-8 rounded-md px-3 text-po-hi data-[state=active]:font-medium';

/**
 * Workspace > Extensions: what a session in this workspace loads, in the same two tabs as the host
 * Extensions page. Po plugins holds the workspace's preset; Codex & Claude Code plugins holds its
 * domains and every repository panel that asked to sit beside them (`menuGroup: 'extensions'`).
 * A link to a folded panel's old `repository-<plugin>` page opens its tab, scrolled to that panel.
 */
export function WorkspaceExtensionsSettings({
  current,
  repository,
  loading,
  request,
  requestWithStepUp,
  isSignedInWorkerOrigin = false,
}: {
  current: SettingsMenuSection;
  repository: SettingsRepository | null;
  /** The repository list is still answering, so null does not yet mean none picked. */
  loading: boolean;
  request: RepositorySettingsPanelProps['request'];
  requestWithStepUp: RepositorySettingsPanelProps['requestWithStepUp'];
  isSignedInWorkerOrigin?: boolean;
}) {
  const t = useT();
  const { section } = useDashboardRoute();
  const panels = current.repositoryPanels ?? [];
  const targetPanel = panels.find((panel) => `${REPOSITORY_SECTION_PREFIX}${panel.pluginId}` === section)?.pluginId;
  const [tab, setTab] = useDashboardState<ExtensionsTab>('workspace-extensions/tab', 'po');
  const shown: ExtensionsTab = targetPanel !== undefined ? 'agents' : tab;

  useEffect(() => {
    if (targetPanel === undefined) return;
    if (tab !== 'agents') setTab('agents');
    document.getElementById(`repository-panel-${targetPanel}`)?.scrollIntoView({ block: 'start' });
  }, [targetPanel, tab, setTab]);

  return (
    <SettingsPage data-testid="workspace-extensions-settings">
      <SettingsHeader>
        <SettingsTitle>{t('webDashboard.settings.extensions.title', 'Plugins')}</SettingsTitle>
        <SettingsDescription>
          {t(
            'webDashboard.settings.extensions.workspaceDescription',
            'What a new session in this workspace can load: the preset it starts with, and the Codex and Claude plugins that add skills and MCP servers.',
          )}
        </SettingsDescription>
      </SettingsHeader>
      <Tabs
        value={shown}
        onValueChange={(value) => setTab(value === 'agents' ? 'agents' : 'po')}
        className="flex min-w-0 flex-col gap-6"
      >
        <TabsList
          aria-label={t('webDashboard.settings.extensions.tabs', 'Extension sections')}
          className="gap-2 self-start"
          data-testid="workspace-extensions-tabs"
        >
          <TabsTrigger value="po" data-testid="workspace-extensions-tab-po" className={TAB_CLASS}>
            {t('webDashboard.settings.extensions.tabPo', 'Po plugins')}
          </TabsTrigger>
          <TabsTrigger value="agents" data-testid="workspace-extensions-tab-agents" className={TAB_CLASS}>
            {t('webDashboard.settings.extensions.tabAgents', 'Codex & Claude Code plugins')}
          </TabsTrigger>
        </TabsList>
        <TabsContent value="po" className="flex flex-col gap-8" data-testid="workspace-extensions-po-tab">
          <RepositorySettings
            repository={repository}
            isSignedInWorkerOrigin={isSignedInWorkerOrigin}
            axes={['preset']}
            embedded
          />
        </TabsContent>
        <TabsContent value="agents" className="flex flex-col gap-8" data-testid="workspace-extensions-agents-tab">
          <RepositorySettings
            repository={repository}
            isSignedInWorkerOrigin={isSignedInWorkerOrigin}
            axes={['domains']}
            embedded
          />
          {panels.map(({ pluginId, label, detail, component: Panel }) => (
            <SettingsSection
              key={pluginId}
              id={`repository-panel-${pluginId}`}
              data-testid={`repository-settings-panel-${pluginId}`}
              className="scroll-mt-6"
            >
              <SettingsSectionHeader>
                <SettingsSectionTitle>{label}</SettingsSectionTitle>
                {detail ? <SettingsSectionDescription>{detail}</SettingsSectionDescription> : null}
              </SettingsSectionHeader>
              {loading && repository === null ? (
                <LoadingState
                  size="compact"
                  label={t('webDashboard.settings.workspace.loading', 'Loading repositories')}
                />
              ) : (
                <Panel repository={repository} request={request} requestWithStepUp={requestWithStepUp} />
              )}
            </SettingsSection>
          ))}
        </TabsContent>
      </Tabs>
    </SettingsPage>
  );
}
