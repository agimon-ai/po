import { useT } from '@agimon-ai/po-core/web';
import {
  SettingsDescription,
  SettingsHeader,
  SettingsPage,
  SettingsTitle,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from '@agimon-ai/po-web-components';
import { useEffect } from 'react';

import { SettingsPanelHost } from '../../components/SettingsPanelHost';
import { useDashboardRoute } from '../../lib/dashboardRoute';
import { splitHostId } from '../../lib/hostIdentity';
import type { SettingsSection } from '../../lib/settingsSections';
import { useDashboardState } from '../../stores/dashboardStateStore';
import { PresetSettings } from './PresetSettings';

type ExtensionsTab = 'po' | 'agents';

/**
 * Settings > Extensions: what a session loads, on one page with two tabs. Po plugins holds the presets;
 * Codex & Claude Code plugins holds every package panel that asked to sit beside them
 * (`menuGroup: 'extensions'`). Without such a panel the presets show alone. A link to a folded panel's
 * old page id opens its tab, scrolled to that panel's section.
 */
export function ExtensionsSettings({
  current,
  isSignedInWorkerOrigin = false,
}: {
  current: SettingsSection;
  isSignedInWorkerOrigin?: boolean;
}) {
  const t = useT();
  const { section } = useDashboardRoute();
  const panels = current.panels ?? [];
  const target = section === undefined ? undefined : (splitHostId(section)?.localId ?? section);
  const targetPanel = panels.find((panel) => panel.id === target)?.id;
  const [tab, setTab] = useDashboardState<ExtensionsTab>('extensions/tab', 'po');
  const shown: ExtensionsTab = targetPanel !== undefined ? 'agents' : tab;

  useEffect(() => {
    if (targetPanel === undefined) return;
    if (tab !== 'agents') setTab('agents');
    document.getElementById(targetPanel)?.scrollIntoView({ block: 'start' });
  }, [targetPanel, tab, setTab]);

  const presets = <PresetSettings embedded isSignedInWorkerOrigin={isSignedInWorkerOrigin} />;
  return (
    <SettingsPage data-testid="extensions-settings">
      <SettingsHeader>
        <SettingsTitle>{t('webDashboard.settings.extensions.title', 'Plugins')}</SettingsTitle>
        <SettingsDescription>
          {t(
            'webDashboard.settings.extensions.description',
            'What a session can load: the presets it starts with, and the Codex and Claude plugins that add skills and MCP servers.',
          )}
        </SettingsDescription>
      </SettingsHeader>
      {panels.length === 0 ? (
        presets
      ) : (
        <Tabs
          value={shown}
          onValueChange={(value) => setTab(value === 'agents' ? 'agents' : 'po')}
          className="flex min-w-0 flex-col gap-6"
        >
          <TabsList
            aria-label={t('webDashboard.settings.extensions.tabs', 'Extension sections')}
            className="gap-2 self-start"
            data-testid="extensions-tabs"
          >
            <TabsTrigger
              value="po"
              data-testid="extensions-tab-po"
              className="h-8 rounded-md px-3 text-po-hi data-[state=active]:font-medium"
            >
              {t('webDashboard.settings.extensions.tabPo', 'Po plugins')}
            </TabsTrigger>
            <TabsTrigger
              value="agents"
              data-testid="extensions-tab-agents"
              className="h-8 rounded-md px-3 text-po-hi data-[state=active]:font-medium"
            >
              {t('webDashboard.settings.extensions.tabAgents', 'Codex & Claude Code plugins')}
            </TabsTrigger>
          </TabsList>
          <TabsContent value="po" className="flex flex-col gap-8" data-testid="extensions-po-tab">
            {presets}
          </TabsContent>
          <TabsContent value="agents" className="flex flex-col gap-8" data-testid="extensions-agents-tab">
            {panels.map((panel) => (
              <SettingsPanelHost
                key={panel.id}
                panel={panel}
                isSignedInWorkerOrigin={isSignedInWorkerOrigin}
                embedded
              />
            ))}
          </TabsContent>
        </Tabs>
      )}
    </SettingsPage>
  );
}
