import { t } from '@agimon-ai/po-core/native';
import type { IconProps } from '@agimon-ai/po-native-components';
import { nativeSlotProps } from '@agimon-ai/po-native-dashboard';
import { webPluginRegistryForHost, HOST_SLOTS, renderRegion, settingsKeyOf } from '@agimon-ai/po-web-dashboard/core';
import { useFocusEffect, useNavigation } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { useStore } from '@tanstack/react-store';
import { type ComponentType, useCallback, useState } from 'react';
import { Alert } from 'react-native';

import { appearanceLabel } from '../../screens/AppearanceScreen';
import { sectionSummary } from '../../screens/ContributedSettingsScreen';
import { GlobalSettings } from '../../screens/GlobalSettings';
import { imagesSummary } from '../../screens/ImagesScreen';
import { languageLabel } from '../../screens/LanguageScreen';
import { movedBuiltInSettings, pluginPageOf, withoutLocalOnly } from '../../screens/localPlugins';
import { mcpServersSummary } from '../../screens/McpServersScreen';
import { providersSummary } from '../../screens/ProvidersScreen';
import { NavRow, type SettingsSection, SettingsScreen, sentenceCase } from '../../screens/SettingsScreen';
import { useSettingsCatalog } from '../../screens/usePluginMarketplace';
import { hostedTeam } from '../../services/accountClient';
import { useCachedRequest } from '../../services/requestCache';
import {
  listMcpServers,
  listProviders,
  NO_REMOTE_ACCESS,
  readImageSettings,
  readRemote,
  readSettingsConfig,
} from '../../services/settingsApi';
import { appearanceStore } from '../appearance';
import { autoUpdatesStore } from '../appUpdates';
import { localeStore, nativeLocales } from '../locale';
import { HOSTED_TEAM_KEY, hostOwnershipPending, useLocalPluginSources } from './shared';
import type { Routes } from './types';

/** The root list's quiet values are re-read each time the tab is shown, so a change made on the computer shows. */
export function SettingsRoute(
  props: Omit<
    React.ComponentProps<typeof SettingsScreen>,
    | 'onOpen'
    | 'onOpenPanel'
    | 'panels'
    | 'providers'
    | 'mcpServers'
    | 'remote'
    | 'images'
    | 'plugins'
    | 'sections'
    | 'onOpenSection'
    | 'movedBuiltIns'
  > & { allowGlobalActions: boolean; settingsHost?: string; cloud?: boolean },
) {
  const navigation = useNavigation<NativeStackNavigationProp<Routes>>();
  const { settingsHost } = props;
  const [hostSearch, setHostSearch] = useState('');
  const chosen = props.computers?.find(({ id }) => id === settingsHost);
  // A named computer replaces the implicit current session; a computer offline answers nothing.
  const allowed = settingsHost !== undefined ? chosen?.online !== false : props.allowGlobalActions;
  const refused =
    chosen && !chosen.online
      ? t('native.app.computerOffline', '{name} is offline.', { name: chosen.label })
      : hostOwnershipPending();
  const catalog = useSettingsCatalog(settingsHost, allowed && !props.phoneOnly);
  const builtIns = movedBuiltInSettings(catalog?.packageTiers, settingsHost);
  const local = useLocalPluginSources(settingsHost);
  const here = (item: { pluginId: string; pluginPage?: string }) =>
    pluginPageOf(item, local.installed, catalog?.layers, catalog?.packageTiers) === undefined;
  const hosted = withoutLocalOnly(local.hostPanels, local.hostSections, props.cloud === true);
  const panels = hosted.panels.filter((panel) => panel.menuGroup === 'global' || here(panel));
  // A page about the person sits in the Global card, not among the computer's features.
  const globalPanels = props.phoneOnly ? [] : panels.filter((panel) => panel.menuGroup === 'global');
  const sections = hosted.sections.filter(here);
  const sectionKeys = sections.flatMap((section) => section.fields.map(settingsKeyOf)).join('\n');
  const plugins = local.installed.length;
  // Each computer keeps its own last answer, shown at once and refreshed on focus, never blanked.
  const scopeKey = allowed ? `settings:${settingsHost ?? ''}` : undefined;
  const summary = useCachedRequest(scopeKey && `${scopeKey}:summary`, async () => {
    const [listed, read, mcp] = await Promise.all([
      listProviders(settingsHost),
      readRemote(settingsHost),
      listMcpServers(settingsHost),
    ]);
    return {
      ...('providers' in listed ? { providers: providersSummary(listed.providers) } : {}),
      // An older computer has no MCP settings route; the row then simply shows no count.
      ...('servers' in mcp ? { mcpServers: mcpServersSummary(mcp.servers) } : {}),
      ...('state' in read ? { remote: read.state } : {}),
      ...('error' in listed
        ? { error: listed.error }
        : 'error' in read && read.error !== NO_REMOTE_ACCESS
          ? { error: read.error }
          : {}),
    };
  });
  // A package this computer does not run leaves its row without a value.
  const imageSettings = useCachedRequest(scopeKey && `${scopeKey}:images`, async () => {
    const read = await readImageSettings(settingsHost);
    return 'images' in read ? imagesSummary(read.images) : undefined;
  });
  const sectionRead = useCachedRequest(
    scopeKey && sectionKeys !== '' ? `${scopeKey}:sections:${sectionKeys}` : undefined,
    async () => {
      const read = await readSettingsConfig(sectionKeys.split('\n'), undefined, settingsHost);
      return 'config' in read ? read.config.values : undefined;
    },
  );
  const { providers, mcpServers, remote, error: loadError } = summary.data ?? {};
  const images = imageSettings.data;
  const sectionValues = sectionRead.data;
  const reloadSummary = summary.reload;
  const reloadImages = imageSettings.reload;
  const reloadSections = sectionRead.reload;
  const hostedTeamName = useCachedRequest(HOSTED_TEAM_KEY, async () => (await hostedTeam())?.name);
  const reloadTeam = hostedTeamName.reload;
  useFocusEffect(
    useCallback(() => {
      void reloadSummary();
      void reloadImages();
      void reloadSections();
      void reloadTeam();
    }, [reloadSummary, reloadImages, reloadSections, reloadTeam]),
  );
  const appearance = useStore(appearanceStore, (state) => state);
  const locale = useStore(localeStore, (pick) => pick);
  const autoUpdates = useStore(autoUpdatesStore, (on) => on);
  const teamName = hostedTeamName.data;
  const openPanel = (id: string) => {
    const computer = props.computers?.find((candidate) => candidate.id === settingsHost);
    if (settingsHost === undefined ? !allowed : computer?.online === false) {
      Alert.alert(
        t('native.app.tab.settings', 'Settings'),
        computer ? t('native.app.computerOffline', '{name} is offline.', { name: computer.label }) : refused,
      );
      return;
    }
    const panel = panels.find((candidate) => candidate.id === id);
    if (panel)
      navigation.navigate('SettingsPanel', {
        id,
        title: panel.label,
        ...(settingsHost === undefined ? {} : { hostId: settingsHost }),
      });
  };
  return (
    <SettingsScreen
      onMetrics={(hostId) => {
        const panel = webPluginRegistryForHost(hostId)
          .pluginSettingsPanels()
          .find((item) => item.id === 'metrics');
        if (panel) navigation.navigate('SettingsPanel', { hostId, id: panel.id, title: panel.label });
        else navigation.navigate('SettingsMetrics', { hostId });
      }}
      globalSection={(account) => (
        <GlobalSettings>
          {account}
          {globalPanels.map((panel) => (
            <NavRow
              key={panel.id}
              Icon={panel.icon as ComponentType<IconProps> | undefined}
              title={panel.label}
              value={sentenceCase(panel.detail)}
              onPress={() => openPanel(panel.id)}
            />
          ))}
        </GlobalSettings>
      )}
      accountRegion={(entry) =>
        renderRegion(
          HOST_SLOTS.accountRegion,
          entry,
          nativeSlotProps(null, {}, () => undefined),
          null,
        )
      }
      {...props}
      {...(providers ? { providers } : {})}
      {...(mcpServers ? { mcpServers } : {})}
      {...(remote ? { remote } : {})}
      appearance={appearanceLabel(appearance)}
      updates={
        autoUpdates ? t('native.settings.updates.auto', 'Automatic') : t('native.settings.updates.manual', 'Manual')
      }
      language={languageLabel(locale, nativeLocales())}
      {...(teamName ? { team: teamName } : {})}
      {...(images ? { images } : {})}
      movedBuiltIns={builtIns.map(({ id }) => id)}
      plugins={t('native.app.pluginsInstalled', '{count} installed', { count: plugins })}
      sections={sections.map((section) => {
        const summary = sectionSummary(section, sectionValues);
        return { id: section.id, label: section.label, ...(summary === undefined ? {} : { summary }) };
      })}
      onOpenSection={(id) => {
        const section = sections.find((candidate) => candidate.id === id);
        if (section === undefined) return;
        if (!allowed) {
          Alert.alert(t('native.app.tab.settings', 'Settings'), refused);
          return;
        }
        navigation.navigate('SettingsSection', {
          id,
          title: sentenceCase(section.label),
          ...(settingsHost === undefined ? {} : { hostId: settingsHost }),
        });
      }}
      {...((props.error ?? loadError) ? { error: props.error ?? loadError } : {})}
      onOpen={(section: SettingsSection) => {
        if (
          section === 'SettingsNotifications' ||
          section === 'SettingsUpdates' ||
          section === 'SettingsAppearance' ||
          section === 'SettingsLanguage' ||
          section === 'SettingsAccount' ||
          section === 'SettingsTeam' ||
          section === 'Hosts'
        ) {
          navigation.navigate(section);
          return;
        }
        if (!allowed) {
          Alert.alert(t('native.app.tab.settings', 'Settings'), refused);
          return;
        }
        navigation.navigate(section, settingsHost === undefined ? undefined : { hostId: settingsHost });
      }}
      panels={panels.filter((panel) => panel.menuGroup !== 'global')}
      hostSearch={hostSearch}
      onHostSearch={setHostSearch}
      onOpenPanel={openPanel}
    />
  );
}
