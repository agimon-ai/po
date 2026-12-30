import { t, type OpenSettingsOptions } from '@agimon-ai/po-core/native';
import { EmptyState } from '@agimon-ai/po-native-components';
import {
  canonicalSettingsSection,
  settingsPanelSlot,
  subscribeWebPluginRegistry,
  sessionsStore,
  workspacesStore,
  liveSessionOptions,
  qualifyHostId,
  splitHostId,
  webPluginRegistryForHost,
  webPluginRegistryRevision,
  nativeTemplateCatalog,
  filterEntries,
  providerTarget,
  providerSetupReady,
} from '@agimon-ai/po-web-dashboard/core';
import type { SettingsRepository } from '@agimon-ai/po-web-dashboard/types';
import { useFocusEffect, useNavigation } from '@react-navigation/native';
import type { NativeStackNavigationProp, NativeStackScreenProps } from '@react-navigation/native-stack';
import { useStore } from '@tanstack/react-store';
import { Effect } from 'effect';
import { useCallback, useEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore } from 'react';
import { Alert } from 'react-native';

import {
  APPEARANCE_HOST_TARGET,
  AppearanceScreen,
  useAppearance,
  useAppearanceBackdrop,
} from '../../screens/AppearanceScreen';
import { ClientDevices } from '../../screens/ClientDevices';
import {
  ContributedSettingsScreen,
  useContributedSettings,
  useSettingsSections,
} from '../../screens/ContributedSettingsScreen';
import { GitRemoteScreen, useGitRemote } from '../../screens/GitRemoteScreen';
import { ImagesScreen, useImageSettings } from '../../screens/ImagesScreen';
import { LanguageScreen } from '../../screens/LanguageScreen';
import { nativeBuiltInSettings, pluginPageOf } from '../../screens/localPlugins';
import { McpServersScreen, useMcpServers } from '../../screens/McpServersScreen';
import { MetricsScreen, useMetrics } from '../../screens/MetricsScreen';
import { ALL_CATEGORIES, EXTERNAL_CATEGORY, PluginCatalogScreen } from '../../screens/PluginCatalogScreen';
import { PluginDetailScreen } from '../../screens/PluginDetailScreen';
import { PluginOnboardingScreen } from '../../screens/PluginOnboardingScreen';
import { PresetsScreen } from '../../screens/PresetsScreen';
import { ProvidersScreen, useProviders } from '../../screens/ProvidersScreen';
import { RemoteControlScreen, useRemoteControl } from '../../screens/RemoteControlScreen';
import { StateRow } from '../../screens/SettingsFields';
import {
  SettingsNotificationsScreen,
  type NativeNotificationPermissionState,
} from '../../screens/SettingsNotificationsScreen';
import { Group, NavRow, SectionPage, SettingsPanelPage, sentenceCase } from '../../screens/SettingsScreen';
import { UpdatesScreen } from '../../screens/UpdatesScreen';
import { useSettingsCatalog, usePluginMarketplace } from '../../screens/usePluginMarketplace';
import { WorkspaceProvidersSection } from '../../screens/WorkspaceProvidersSection';
import {
  McpCatalogScreen,
  useMcpCatalog,
  useWorkspaceDefaults,
  WorkspaceDefaultsScreen,
  WorkspaceSettingsScreen,
  WorkspaceCoordinationSettings,
} from '../../screens/WorkspaceSettingsScreen';
import { apiTransportForHost } from '../../services/apiTransport';
import { currentSession, hostDisplayName, loadHost } from '../../services/deviceTrust';
import { requestWithStepUp } from '../../services/hostActions';
import { recordNativeLog } from '../../services/logExport';
import {
  getNativePushPermissionStatus,
  readNativePreferInApp,
  requestNativePushPermission,
  writeNativePreferInApp,
} from '../../services/nativePush';
import { listProviders, listRepositories, readNativeTemplateChoice } from '../../services/settingsApi';
import { appearanceStore, setAppearance } from '../appearance';
import { autoUpdatesStore, setAutoUpdates } from '../appUpdates';
import type { HostRuntimeState } from '../hostRuntimes';
import { localeStore, nativeLocales, setLocalePick } from '../locale';
import { messageOf } from '../messageOf';
import { nativeTemplateHost, setNativeTemplateChoice } from '../nativeTemplate';
import { pickSettingsAvatar } from '../pickSettingsAvatar';
import { reviewSettingsSessions } from '../reviewSettingsSessions';
import {
  appLifecycle,
  openVaultPanel,
  providerSettingsParams,
  useLocalPluginSources,
  useSettingsPanels,
} from './shared';
import type { PluginSettingsWorkspace, Routes } from './types';

function marketplaceSettings(source: ReturnType<typeof useLocalPluginSources>, workspace?: PluginSettingsWorkspace) {
  return {
    panels:
      workspace === undefined
        ? [...source.hostPanels.filter((panel) => panel.menuGroup !== 'global'), ...source.hostSections]
        : source.workspaceSections,
    installed: source.installed,
  };
}

export function SettingsPanelRoute({ route }: NativeStackScreenProps<Routes, 'SettingsPanel'>) {
  const navigation = useNavigation<NativeStackNavigationProp<Routes>>();
  const { hostId, origin } = route.params;
  const authEpoch = useStore(sessionsStore, (state) => state.hostAuthOwnerEpochs?.[hostId ?? 'default'] ?? 0);
  useStore(sessionsStore, (state) => origin && state.byId[origin.sessionId]);
  useStore(workspacesStore, (state) => origin && state.byId[origin.workspaceId]);
  const panel = useSettingsPanels(hostId).find(
    (candidate) => candidate.id === canonicalSettingsSection(route.params.id),
  );
  const request = useMemo(() => (hostId === undefined ? requestWithStepUp : apiTransportForHost(hostId)), [hostId]);
  if (!panel)
    return (
      <EmptyState
        size="page"
        tone="error"
        title={t('native.app.pageMissing', 'This page is not installed')}
        description={t('native.app.pageMissing.hint', 'The plugin that adds it is off or not on this computer.')}
        action={{ label: t('native.common.goBack', 'Go back'), onAction: () => navigation.goBack() }}
      />
    );
  if (panel.id === 'reviews' && !hostId?.trim()) {
    return (
      <EmptyState
        size="page"
        tone="neutral"
        title={t('native.metrics.chooseComputer', 'Choose a computer')}
        description={t('native.reviews.chooseComputer.hint', 'Open Reviews from a specific computer in Settings.')}
        action={{ label: t('native.common.goBack', 'Go back'), onAction: () => navigation.goBack() }}
      />
    );
  }
  if (panel.id === 'metrics' && hostId === undefined) {
    return (
      <EmptyState
        size="page"
        tone="neutral"
        title={t('native.metrics.chooseComputer', 'Choose a computer')}
        description={t(
          'native.metrics.chooseComputer.hint',
          'Open Metrics from a specific computer in Settings so usage stays scoped to that host.',
        )}
        action={{ label: t('native.common.goBack', 'Go back'), onAction: () => navigation.goBack() }}
      />
    );
  }
  const Panel = panel.component;
  const environmentId = panel.id === 'vault' ? route.params.environmentId : undefined;
  return (
    <SettingsPanelPage {...(panel.detail ? { detail: panel.detail } : {})}>
      <Panel
        key={JSON.stringify([
          hostId,
          environmentId,
          panel.id === 'vault' || panel.id === 'reviews' ? authEpoch : undefined,
        ])}
        environmentId={environmentId}
        request={request}
        requestWithStepUp={request}
        renderSlot={settingsPanelSlot(
          panel,
          hostId,
          hostId && origin?.sessionId && origin.workspaceId
            ? { ...origin, request: apiTransportForHost(hostId, { pairedOnly: true }) }
            : undefined,
        )}
        pickAvatar={pickSettingsAvatar}
        listSessions={() =>
          panel.id === 'reviews' ? reviewSettingsSessions(hostId, settingsPanelSessions) : settingsPanelSessions(hostId)
        }
        // Only the sections this app has a screen for; others are ignored, as the panel contract allows.
        openSettings={(section: string, options?: OpenSettingsOptions) => {
          if (section === 'providers')
            navigation.navigate('SettingsProviders', providerSettingsParams(hostId, options));
          else if (panel.id !== 'vault' && canonicalSettingsSection(section) === 'vault')
            openVaultPanel(navigation, hostId, options?.environmentId);
        }}
      />
    </SettingsPanelPage>
  );
}

/**
 * The live sessions a settings panel may address: the named computer's, or with none named every
 * computer's, since the unnamed transport routes a qualified workspace path to its owner.
 */
function settingsPanelSessions(hostId: string | undefined) {
  const now = Date.now();
  const hosts =
    hostId === undefined ? [...new Set(sessionsStore.state.order.map((id) => splitHostId(id)?.hostId))] : [hostId];
  return hosts.flatMap((host) => liveSessionOptions(sessionsStore.state, workspacesStore.state.byId, null, host, now));
}

export function DevicesRoute({ route }: NativeStackScreenProps<Routes, 'SettingsDevices'>) {
  const hostId = route.params?.hostId;
  const [label, setLabel] = useState('this Po host');
  useEffect(() => {
    let current = true;
    void loadHost(hostId).then((host) => {
      if (current && host) setLabel(hostDisplayName(host));
    });
    return () => {
      current = false;
    };
  }, [hostId]);
  return <ClientDevices key={hostId ?? 'current'} hostId={hostId} hostLabel={label} />;
}

export function ProvidersRoute({ route }: NativeStackScreenProps<Routes, 'SettingsProviders'>) {
  const hostId = route.params?.hostId ?? currentSession()?.hostId;
  const { reload, ...model } = useProviders(hostId);
  return (
    <ProvidersScreen
      key={hostId}
      {...model}
      anchor={route.params?.anchor}
      providerId={route.params?.providerId}
      onRetry={() => void reload()}
    />
  );
}

export function McpServersRoute({ route }: NativeStackScreenProps<Routes, 'SettingsMcp'>) {
  const { reload, ...model } = useMcpServers(route.params?.hostId);
  return <McpServersScreen {...model} onRetry={() => void reload()} />;
}

const WORKSPACE_PAGES = {
  defaults: { route: 'SettingsWorkspaceDefaults', title: () => t('native.app.workspace.defaults', 'Defaults') },
  git: { route: 'SettingsWorkspaceGit', title: () => t('native.app.workspace.git', 'Git remote') },
  mcp: { route: 'SettingsWorkspaceMcp', title: () => t('native.settings.mcpServers', 'MCP servers') },
} as const;

export function WorkspaceSettingsRoute({
  route,
  hostStates,
}: NativeStackScreenProps<Routes, 'SettingsWorkspaces'> & { hostStates: readonly HostRuntimeState[] }) {
  const navigation = useNavigation<NativeStackNavigationProp<Routes>>();
  const hostId = route.params?.hostId;
  const host = hostId === undefined ? {} : { hostId };
  const catalog = useSettingsCatalog(hostId);
  const registry = webPluginRegistryForHost(hostId);
  const selectedHost = hostStates.find(({ host }) => host.id === (hostId ?? currentSession()?.hostId));
  const moved = (section: { pluginId: string; pluginPage?: string }, workspaceId: string) => {
    const owner = [
      ...registry.installedWebPlugins(
        'workspace',
        hostId === undefined ? workspaceId : qualifyHostId(hostId, workspaceId),
      ),
      ...registry.installedWebPlugins('host'),
    ];
    return pluginPageOf(section, owner, catalog?.layers, catalog?.packageTiers) !== undefined;
  };
  return (
    <WorkspaceSettingsScreen
      {...host}
      moved={moved}
      moveMcp={nativeBuiltInSettings(catalog?.packageTiers).some(({ id }) => id === 'SettingsMcp')}
      extra={(repositoryId) => (
        <>
          {selectedHost && (
            <WorkspaceCoordinationSettings
              key={`${selectedHost.host.id}:${repositoryId}`}
              host={selectedHost}
              workspaceId={splitHostId(repositoryId)?.localId ?? repositoryId}
              onReview={(workspace, review) =>
                navigation.push('OrgChart', { host: selectedHost.host.id, workspace, review })
              }
            />
          )}
          <WorkspaceProvidersSection
            key={repositoryId}
            workspaceId={hostId === undefined ? repositoryId : qualifyHostId(hostId, repositoryId)}
          />
        </>
      )}
      onOpen={(repository, page) => {
        if (page.page === 'plugins') {
          navigation.navigate('SettingsPlugins', {
            ...host,
            workspace: { workspaceId: repository.id, repoRoot: repository.path, name: repository.name },
          });
          return;
        }
        if (page.page === 'section') {
          navigation.navigate('SettingsSection', {
            id: page.section.id,
            title: sentenceCase(page.section.label),
            workspace: { workspaceId: repository.id, repoRoot: repository.path },
            ...host,
          });
          return;
        }
        const { route: name, title } = WORKSPACE_PAGES[page.page];
        navigation.navigate(name, { repositoryId: repository.id, repoRoot: repository.path, title: title(), ...host });
      }}
    />
  );
}

export function WorkspaceDefaultsRoute({ route }: NativeStackScreenProps<Routes, 'SettingsWorkspaceDefaults'>) {
  return <WorkspaceDefaultsScreen {...useWorkspaceDefaults(route.params.repositoryId, route.params.hostId)} />;
}

export function WorkspaceGitRoute({ route }: NativeStackScreenProps<Routes, 'SettingsWorkspaceGit'>) {
  return <GitRemoteScreen {...useGitRemote(route.params.repositoryId, route.params.hostId)} />;
}

export function WorkspaceMcpRoute({ route }: NativeStackScreenProps<Routes, 'SettingsWorkspaceMcp'>) {
  return <McpCatalogScreen {...useMcpCatalog(route.params.repositoryId, route.params.hostId)} />;
}

export function ImagesRoute({ route }: NativeStackScreenProps<Routes, 'SettingsImages'>) {
  return <ImagesScreen {...useImageSettings(route.params?.hostId)} />;
}

function LegacyMetricsInner({ hostId }: { hostId: string }) {
  return <MetricsScreen {...useMetrics(hostId)} />;
}

export function MetricsRoute({ navigation, route }: NativeStackScreenProps<Routes, 'SettingsMetrics'>) {
  const hostId = route.params?.hostId;
  if (hostId === undefined) {
    return (
      <EmptyState
        size="page"
        tone="neutral"
        title={t('native.metrics.chooseComputer', 'Choose a computer')}
        description={t(
          'native.metrics.chooseComputer.hint',
          'Open Metrics from a specific computer in Settings so usage stays scoped to that host.',
        )}
        action={{ label: t('native.common.goBack', 'Go back'), onAction: () => navigation.goBack() }}
      />
    );
  }
  return <LegacyMetricsInner key={hostId} hostId={hostId} />;
}

export function PluginsRoute({ navigation, route }: NativeStackScreenProps<Routes, 'SettingsPlugins'>) {
  const hostId = route.params?.hostId;
  const workspace = route.params?.workspace;
  const local = marketplaceSettings(useLocalPluginSources(hostId, workspace), workspace);
  const market = usePluginMarketplace(hostId, undefined, local, workspace !== undefined);
  const listed = [...market.entries, ...market.localEntries].filter(
    (entry) =>
      workspace === undefined ||
      market.local.panels.some(
        (panel) => pluginPageOf(panel, market.local.installed, market.layers, market.packageTiers) === entry.id,
      ),
  );
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState(ALL_CATEGORIES);
  const reload = market.reload;
  useFocusEffect(
    useCallback(() => {
      void reload();
    }, [reload]),
  );
  return (
    <PluginCatalogScreen
      workspaceName={workspace?.name}
      plugins={filterEntries(listed, query, category, ALL_CATEGORIES, EXTERNAL_CATEGORY)}
      categories={[...new Set(listed.filter((entry) => entry.source === 'po').map((entry) => entry.category))]}
      category={category}
      onCategoryChange={setCategory}
      query={query}
      onQueryChange={setQuery}
      scope={market.scope}
      scopes={[market.scope]}
      onScopeChange={() => undefined}
      destination={market.destination}
      status={market.status}
      offline={market.offline}
      {...(market.error === undefined ? {} : { error: market.error })}
      onRetry={() => void market.reload()}
      {...(market.justTurnedOn === undefined ? {} : { justTurnedOn: market.justTurnedOn })}
      onUndo={() => {
        if (market.justTurnedOn !== undefined && market.presets !== undefined)
          void market.leave(market.justTurnedOn.id, [market.presets.defaultPreset]);
        market.clearJustTurnedOn();
      }}
      onOpen={(plugin, tab) =>
        navigation.push('SettingsPlugin', { id: plugin.id, title: plugin.name, hostId, workspace, tab })
      }
      onInstall={(plugin) => void market.join(plugin, '')}
      onTurnOn={(plugin) => void market.join(plugin, '')}
      diagnostics={workspace === undefined ? webPluginRegistryForHost(hostId).webPluginDiagnostics() : undefined}
    />
  );
}

export function PluginRoute({ navigation, route }: NativeStackScreenProps<Routes, 'SettingsPlugin'>) {
  const { id, hostId, workspace, tab } = route.params;
  const sources = useLocalPluginSources(hostId, workspace);
  const market = usePluginMarketplace(
    hostId,
    undefined,
    marketplaceSettings(sources, workspace),
    workspace !== undefined,
  );
  const reload = market.reload;
  const recheckSetup = market.recheckSetup;
  const pendingSignInRef = useRef<{
    providerId: string;
    resolve: (outcome: 'signed-in' | 'cancelled' | 'failed') => void;
  } | null>(null);
  useEffect(
    () => () => {
      pendingSignInRef.current?.resolve('cancelled');
      pendingSignInRef.current = null;
    },
    [],
  );
  useFocusEffect(
    useCallback(() => {
      void reload();
      recheckSetup?.();
      const pending = pendingSignInRef.current;
      if (pending !== null) {
        pendingSignInRef.current = null;
        void listProviders(hostId).then((result) => {
          if (!('providers' in result)) {
            pending.resolve('failed');
            return;
          }
          const signedIn = result.providers.some(
            (provider) => provider.id === pending.providerId && providerSetupReady(provider),
          );
          pending.resolve(signedIn ? 'signed-in' : 'cancelled');
        });
      }
    }, [reload, recheckSetup, hostId]),
  );
  const [setupOpen, setSetupOpen] = useState(false);
  const plugin = [...market.entries, ...market.localEntries].find((entry) => entry.id === id);
  if (plugin === undefined) {
    return (
      <SectionPage>
        <Group label={t('native.app.plugin', 'Plugin')}>
          <StateRow
            title={
              market.status === 'loading'
                ? t('native.app.plugin.reading', 'Reading the catalog')
                : t('native.app.plugin.missing', "This plugin isn't here")
            }
            description={
              market.error ?? t('native.app.plugin.missing.hint', 'It is not in the catalog on this computer.')
            }
            onRetry={() => void market.reload()}
          />
        </Group>
      </SectionPage>
    );
  }
  const layer = market.layers.find((entry) => entry.id === id);
  const operation = market.installs[id];
  const installError = market.startErrors[id] ?? (operation?.state === 'failed' ? operation.error : undefined);
  const openPresets = () => navigation.navigate('SettingsPresets', { hostId });
  // Reuse the existing routes, including their save scope and host transport.
  const belongs = (item: { pluginId: string; pluginPage?: string }) =>
    pluginPageOf(item, market.local.installed, market.layers, market.packageTiers) === id;
  const panelPages = (workspace === undefined ? sources.hostPanels : [])
    .filter((panel) => panel.menuGroup !== 'global' && belongs(panel))
    .map((panel) => ({
      ...panel,
      open: () => navigation.navigate('SettingsPanel', { id: panel.id, title: sentenceCase(panel.label), hostId }),
    }));
  const sections = (workspace === undefined ? sources.hostSections : sources.workspaceSections).filter(belongs);
  const sectionPages = sections.map((section) => ({
    ...section,
    open: () =>
      navigation.navigate('SettingsSection', { id: section.id, title: sentenceCase(section.label), hostId, workspace }),
  }));
  const editorPages = market.builtIns.filter(belongs).flatMap((editor) => {
    if (!workspace) return [{ ...editor, open: () => navigation.navigate(editor.id, { hostId }) }];
    if (editor.id !== 'SettingsMcp') return [];
    return [
      {
        ...editor,
        open: () =>
          navigation.navigate('SettingsWorkspaceMcp', {
            repositoryId: workspace.workspaceId,
            repoRoot: workspace.repoRoot,
            hostId,
            title: editor.label,
          }),
      },
    ];
  });
  const pages = [...sectionPages, ...panelPages, ...editorPages];
  return (
    <>
      <PluginDetailScreen
        plugin={plugin}
        offline={market.offline}
        scope={market.scope}
        destination={market.destination}
        presets={market.summaries}
        {...(layer?.version === undefined ? {} : { version: layer.version })}
        adds={[]}
        settingsOnly={workspace !== undefined}
        initialTab={tab}
        settingsScope={workspace?.name ?? market.scope.label}
        {...(pages.length === 0
          ? {}
          : {
              settings: (
                <>
                  {pages.map((panel, index) => (
                    <NavRow
                      key={panel.id}
                      title={sentenceCase(panel.label)}
                      value={sentenceCase(panel.detail)}
                      last={index === pages.length - 1}
                      onPress={panel.open}
                    />
                  ))}
                </>
              ),
            })}
        {...(installError === undefined ? {} : { installError })}
        {...(operation?.clash === undefined ? {} : { clash: operation.clash })}
        onInstall={() => void market.join(plugin, '')}
        onTurnOn={() => void market.join(plugin, '')}
        onTurnOff={() => void market.leave(id, plugin.inPresets)}
        onChangeDestination={openPresets}
        onSetUp={() => setSetupOpen(true)}
        onRetrySetup={() => setSetupOpen(true)}
        onTogglePreset={(preset, on) => void (on ? market.join(plugin, preset) : market.leave(id, [preset]))}
        onOpenPreset={openPresets}
        onManageDomains={() =>
          navigation.navigate('SettingsPanel', {
            id: 'plugins',
            title: t('native.app.plugin.domains', 'Codex and Claude plugins'),
            hostId,
          })
        }
      />
      {(() => {
        const onboarding = market.onboardingFor?.(id);
        const Body = onboarding?.component;
        const sheetState =
          onboarding === undefined
            ? ('unavailable' as const)
            : plugin.setup === 'none'
              ? ('needs-setup' as const)
              : plugin.setup;
        const hostBoundOpenSettings = (section: string, options?: OpenSettingsOptions) => {
          setSetupOpen(false);
          if (section === 'providers')
            navigation.navigate('SettingsProviders', providerSettingsParams(hostId, options));
          else if (section === 'mcp') navigation.navigate('SettingsMcp', { hostId });
          else if (section === 'workspaces') navigation.navigate('SettingsWorkspaces', { hostId });
        };
        const hostBoundSignIn = (providerId: string): Promise<'signed-in' | 'cancelled' | 'failed'> => {
          pendingSignInRef.current?.resolve('cancelled');
          setSetupOpen(false);
          navigation.navigate(
            'SettingsProviders',
            providerSettingsParams(hostId, {
              anchor: providerTarget(providerId) === 'openai-codex' ? 'openai-codex' : 'chat-models',
              providerId,
            }),
          );
          return Effect.runPromise(
            Effect.callback<'signed-in' | 'cancelled' | 'failed'>((resume) => {
              const resolve = (result: 'signed-in' | 'cancelled' | 'failed') => resume(Effect.succeed(result));
              pendingSignInRef.current = { providerId: providerTarget(providerId), resolve };
            }),
          );
        };
        const detail = market.setupDetails?.[id];
        return (
          <PluginOnboardingScreen
            open={setupOpen}
            plugin={plugin}
            state={sheetState}
            activation={onboarding?.activation ?? 'before-setup'}
            destination={market.destination}
            {...(detail === undefined ? {} : { detail })}
            onChangeDestination={() => {
              setSetupOpen(false);
              openPresets();
            }}
            onRetry={() => market.recheckSetup?.()}
            onClose={() => setSetupOpen(false)}
          >
            {Body !== undefined && sheetState === 'needs-setup' ? (
              <Body
                pluginId={onboarding.pluginId}
                scope={{ scope: 'host' }}
                request={async () => new Response(null, { status: 501 })}
                requestWithStepUp={async () => new Response(null, { status: 501 })}
                isSignedIn={async (providerId: string) => {
                  const res = await listProviders(hostId);
                  if (!('providers' in res)) throw new Error(res.error);
                  return res.providers.some(
                    (provider) => provider.id === providerTarget(providerId) && providerSetupReady(provider),
                  );
                }}
                openSettings={hostBoundOpenSettings}
                signIn={hostBoundSignIn}
                onComplete={() => market.recheckSetup?.()}
                onCancel={() => setSetupOpen(false)}
              />
            ) : null}
          </PluginOnboardingScreen>
        );
      })()}
    </>
  );
}

export function PresetsRoute({ route }: NativeStackScreenProps<Routes, 'SettingsPresets'>) {
  const market = usePluginMarketplace(route.params?.hostId);
  const [draft, setDraft] = useState<{ name: string; error?: string }>();
  const [blocked, setBlocked] = useState<{ action: 'rename' | 'delete'; preset: string; references: string[] }>();
  return (
    <PresetsScreen
      scope={market.scope}
      scopes={[market.scope]}
      onScopeChange={() => undefined}
      presets={market.summaries}
      plugins={market.entries}
      status={market.presets === undefined ? market.status : 'ready'}
      {...(market.error === undefined ? {} : { error: market.error })}
      onRetry={() => void market.reload()}
      {...(draft === undefined ? {} : { draft })}
      onDraftChange={(name) => setDraft({ name })}
      onStartCreate={() => setDraft({ name: '' })}
      onCreate={() => {
        const name = draft?.name.trim() ?? '';
        if (name === '') return setDraft({ name: '', error: t('native.app.preset.nameRequired', 'Give it a name.') });
        void market.create(name).then((result) => setDraft(result.ok ? undefined : { name, error: result.error }));
      }}
      onCancelCreate={() => setDraft(undefined)}
      onOpenPreset={(preset) =>
        Alert.alert(preset.name, preset.description || undefined, [
          ...(preset.isDefault
            ? []
            : [
                {
                  text: t('native.app.preset.makeDefault', 'Make default'),
                  onPress: () => void market.makeDefault(preset.name),
                },
              ]),
          ...(preset.inherited
            ? []
            : [
                {
                  text: t('native.common.delete', 'Delete'),
                  style: 'destructive' as const,
                  onPress: () =>
                    void market.remove(preset.name).then((result) => {
                      if (!result.ok) setBlocked({ action: 'delete', preset: preset.name, references: [result.error] });
                    }),
                },
              ]),
          { text: t('native.common.cancel', 'Cancel'), style: 'cancel' as const },
        ])
      }
      {...(blocked === undefined ? {} : { blocked })}
      onDismissBlocked={() => setBlocked(undefined)}
      conflict={market.conflict}
    />
  );
}

export function ContributedSectionRoute({ route, navigation }: NativeStackScreenProps<Routes, 'SettingsSection'>) {
  const { id, hostId, workspace } = route.params;
  const section = useSettingsSections(workspace ? 'workspace' : 'host', hostId, workspace?.workspaceId).find(
    (candidate) => candidate.id === id,
  );
  if (!section)
    return (
      <EmptyState
        size="page"
        tone="error"
        title={t('native.app.pageMissing', 'This page is not installed')}
        description={t('native.app.pageMissing.hint', 'The plugin that adds it is off or not on this computer.')}
        action={{ label: t('native.common.goBack', 'Go back'), onAction: () => navigation.goBack() }}
      />
    );
  return <ContributedSection section={section} workspace={workspace} hostId={hostId} />;
}

function ContributedSection({
  section,
  workspace,
  hostId,
}: {
  section: React.ComponentProps<typeof ContributedSettingsScreen>['section'];
  workspace?: { workspaceId: string; repoRoot: string };
  hostId?: string;
}) {
  const navigation = useNavigation<NativeStackNavigationProp<Routes>>();
  const model = useContributedSettings(section, workspace, hostId);
  return (
    <ContributedSettingsScreen
      section={section}
      scope={workspace ? 'repository' : 'host'}
      repoRoot={workspace?.repoRoot ?? ''}
      onOpenProviders={() => navigation.navigate('SettingsProviders', { hostId })}
      onOpenHost={() =>
        navigation.push('SettingsSection', {
          id: section.id,
          title: section.label,
          ...(hostId === undefined ? {} : { hostId }),
        })
      }
      {...model}
    />
  );
}

/** The language Po uses on this phone. Packs arrive with computers, so the list follows the registry. */
export function LanguageRoute() {
  useSyncExternalStore(subscribeWebPluginRegistry, webPluginRegistryRevision);
  const locale = useStore(localeStore, (pick) => pick);
  return (
    <LanguageScreen {...(locale === undefined ? {} : { locale })} locales={nativeLocales()} onLocale={setLocalePick} />
  );
}

/** Device-local notification settings on this phone, plus links to each paired computer's host alert defaults. */
export function NotificationsRoute({ states }: { states: readonly HostRuntimeState[] }) {
  const navigation = useNavigation<NativeStackNavigationProp<Routes>>();
  const [permission, setPermission] = useState<NativeNotificationPermissionState>('requestable');
  const [preferInApp, setPreferInApp] = useState<boolean>(readNativePreferInApp);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let active = true;
    const refresh = () => {
      void getNativePushPermissionStatus()
        .then((result) => {
          if (active) setPermission(result.state);
        })
        .catch((error: unknown) => {
          recordNativeLog('warn', 'notifications.permission.refreshFailed', undefined, {
            error: messageOf(error, 'Permission check failed'),
          });
        });
    };
    refresh();
    const unsubscribe = appLifecycle.onChange((foreground) => {
      if (foreground) refresh();
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, []);

  const onRequestPermission = () => {
    if (busy) return;
    setBusy(true);
    void requestNativePushPermission()
      .then((result) => setPermission(result.state))
      .catch((error: unknown) => {
        Alert.alert(
          t('native.settings.notifications', 'Notifications'),
          messageOf(
            error,
            t('native.settings.notifications.requestFailed', 'Could not update notification permission.'),
          ),
        );
      })
      .finally(() => setBusy(false));
  };

  const onChangePreferInApp = (enabled: boolean) => {
    setPreferInApp(enabled);
    writeNativePreferInApp(enabled);
  };

  const hosts = states.map(({ host, status }) => ({
    id: host.id,
    label: hostDisplayName(host),
    online: status === 'connected',
    enrolled: permission === 'granted' && status === 'connected',
  }));

  return (
    <SettingsNotificationsScreen
      permission={permission}
      preferInApp={preferInApp}
      onChangePreferInApp={onChangePreferInApp}
      onRequestPermission={onRequestPermission}
      busy={busy}
      hosts={hosts}
      onOpenHostDefaults={(hostId) => {
        navigation.navigate('SettingsSection', {
          id: 'notifications',
          title: t('native.settings.notifications', 'Notifications'),
          hostId,
        });
      }}
    />
  );
}

/** The phone-wide install switch, and per connected computer its waiting update and kept version. */
export function UpdatesRoute({ states }: { states: readonly HostRuntimeState[] }) {
  const auto = useStore(autoUpdatesStore, (on) => on);
  const [busy, setBusy] = useState(false);
  const hosts = states.flatMap(({ host, status, runtime }) =>
    status === 'connected' && runtime?.bundle
      ? [{ id: host.id, label: hostDisplayName(host), bundle: runtime.bundle }]
      : [],
  );
  // Each computer has its own versions store; any of them changing redraws the list.
  const [, redraw] = useReducer((revision: number) => revision + 1, 0);
  useEffect(() => {
    const subscriptions = hosts.map(({ bundle }) => bundle.versions.subscribe(redraw));
    return () => {
      for (const subscription of subscriptions) subscription.unsubscribe();
    };
    // `hosts` is rebuilt from `states` every render.
  }, [states]);
  const run = (action: () => Promise<void>) => {
    setBusy(true);
    void action()
      .catch((error: unknown) =>
        Alert.alert(
          t('native.app.updateUnavailable', 'Update unavailable'),
          messageOf(error, t('native.app.updateUnavailable.message', 'Your current version is still installed.')),
        ),
      )
      .finally(() => setBusy(false));
  };
  return (
    <UpdatesScreen
      auto={auto}
      onAuto={setAutoUpdates}
      hosts={hosts.map(({ id, label, bundle }) => ({
        id,
        label,
        ...bundle.versions.state,
        busy,
        onInstall: () => run(() => bundle.installPending()),
        onSwap: () => run(() => bundle.swapPrevious()),
      }))}
    />
  );
}
/** Theme is this phone's; the layout is `native.template` on the computer whose template the app draws. */
export function AppearanceRoute() {
  const theme = useStore(appearanceStore, (state) => state);
  const hostId = nativeTemplateHost();
  const [repositories, setRepositories] = useState<readonly SettingsRepository[]>([]);
  useEffect(() => {
    let live = true;
    void listRepositories(hostId).then((listed) => {
      if (live && 'repositories' in listed) setRepositories(listed.repositories);
    });
    return () => {
      live = false;
    };
  }, [hostId]);
  const model = useAppearance(
    repositories,
    () => {
      // The host resolves which template wins; re-read its answer so the app switches without a restart.
      void readNativeTemplateChoice(hostId).then((read) => {
        if ('nativeTemplate' in read) setNativeTemplateChoice(read.nativeTemplate, hostId);
      });
    },
    hostId,
  );
  const backdrop = useAppearanceBackdrop(hostId);
  useSyncExternalStore(subscribeWebPluginRegistry, webPluginRegistryRevision);
  const mount =
    model.target === APPEARANCE_HOST_TARGET
      ? ({ scope: 'host' } as const)
      : ({
          scope: 'workspace',
          workspaceId: hostId === undefined ? model.target : qualifyHostId(hostId, model.target),
        } as const);
  const catalog =
    hostId === undefined ? nativeTemplateCatalog(mount) : webPluginRegistryForHost(hostId).nativeTemplateCatalog(mount);
  return (
    <AppearanceScreen
      theme={theme}
      onTheme={setAppearance}
      backdrop={backdrop}
      repositories={repositories}
      templates={catalog.templates.map(({ id, label, description, pluginId, translateCopy }) => ({
        translateCopy,
        id,
        label,
        description,
        pluginId,
      }))}
      {...model}
    />
  );
}

export function RemoteControlRoute({ route }: NativeStackScreenProps<Routes, 'SettingsRemote'>) {
  return <RemoteControlScreen {...useRemoteControl(route.params?.hostId)} />;
}
