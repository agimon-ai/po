import { t, useT } from '@agimon-ai/po-core/web';
import {
  Button,
  EmptyState,
  LoadingState,
  PuzzleIcon,
  SettingsDescription,
  SettingsHeader,
  SettingsPage,
  SettingsTitle,
} from '@agimon-ai/po-web-components';
import { fetchWithStepUp } from '@agimon-ai/po-web-security/browser';
import { useNavigate, useRouterState, useSearch } from '@tanstack/react-router';
import { useStore } from '@tanstack/react-store';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type {
  CatalogLayer,
  ExternalPluginsView,
  InstallOperation,
  PluginEntry,
  PluginScope,
  PluginSetup,
} from '../../../types/plugins';
import type { PresetReference, PresetScope, SettingsPresetsView, SettingsRepository } from '../../../types/settings';
import { ContributedSettings } from '../../components/ContributedSettings';
import { SettingsPanelHost } from '../../components/SettingsPanelHost';
import { listProviders } from '../../lib/authApi';
import {
  catalogEntries,
  categoriesFor,
  destinationOf,
  filterEntries,
  installReadLost,
  isInstalledTabEntry,
  localPluginEntries,
  localPluginPageId,
  presetSummaries,
} from '../../lib/catalogEntries';
import { PLUGINS_ROUTE } from '../../lib/dashboardRoute';
import { defaultHostId, splitHostId } from '../../lib/hostIdentity';
import { readOrgLibrary } from '../../lib/orgLibraryApi';
import { matchPluginDiagnostics, summarizePluginCapabilities } from '../../lib/pluginCapabilities';
import { refreshWebPluginCompositions } from '../../lib/pluginCompositions';
import {
  installSandboxPreset,
  readCatalog,
  readExternalPlugins,
  readInstall,
  reviewedRuntimePointer,
  startInstall,
  type ReviewedCatalog,
} from '../../lib/pluginMarketplaceApi';
import { webPluginRegistryForHost } from '../../lib/pluginRegistry';
import { providerSetupReady, providerTarget } from '../../lib/providerRequests';
import { sealedHttpSession } from '../../lib/sealedSession';
import { isSelfHostShell } from '../../lib/selfHostShell';
import {
  createPreset,
  deletePreset,
  listSettingsRepositories,
  readPresetSettings,
  removePresetLayer,
  renamePreset,
  writePresetSettings,
  type PresetSettingsResult,
} from '../../lib/settingsApi';
import {
  fixedPackageSettingsSection,
  settingsContributionCopy,
  settingsPluginPageId,
} from '../../lib/settingsSections';
import { useWebPluginRegistry } from '../../stores/useWebPluginRegistry';
import { workspaceHostLabelsStore, workspacesStore } from '../../stores/workspacesStore';
import { ExternalPluginPage } from './ExternalPluginPage';
import { InheritedHostSettings, WorkspaceOnlyHeading } from './InheritedHostSettings';
import { checkOnboarding, onboardingContext, type OnboardingCheck } from './onboardingStatus';
import { OrgLibrary } from './OrgLibrary';
import {
  ALL_CATEGORIES,
  BUILTIN_CATEGORY,
  MADE_BY_PO_CATEGORY,
  EXTERNAL_CATEGORY,
  CatalogSearch,
  PluginCatalogView,
} from './PluginCatalogView';
import { PluginDetailView, type PluginDetailTab } from './PluginDetailView';
import { PluginOnboarding } from './PluginOnboarding';
import { PluginContextState } from './PluginShell';
import { PluginsPageView, type PluginsTab } from './PluginsPageView';
import { PresetEditorView, type BlockedPresetChange } from './PresetEditorView';
import { ReviewedRuntimeInstall } from './ReviewedRuntimeInstall';
import { SpaceChooser } from './SpaceChooser';
import { destinationLink, detailLocation, presetTarget } from './storefront';

const INSTALL_POLL_MS = 1500;
const SETTLED: ReadonlySet<InstallOperation['state']> = new Set(['succeeded', 'failed', 'cancelled']);

type Status = 'loading' | 'ready' | 'error';

/** The web plugin ids a curated layer's packages contribute, so its own pages and setup can be found. */
function pluginIdsOf(
  layer: CatalogLayer | undefined,
  installed: readonly { id: string; packageName?: string }[],
): ReadonlySet<string> {
  if (layer === undefined) return new Set();
  return new Set(
    installed
      .filter((plugin) => plugin.packageName !== undefined && layer.packages.includes(plugin.packageName))
      .map((plugin) => plugin.id),
  );
}

function referenceLine(reference: PresetReference): string {
  return reference.key === 'defaultPreset'
    ? t('webDashboard.presets.reference.default', 'The default preset in {file}', { file: reference.file })
    : t('webDashboard.presets.reference.chosen', "The workspace's chosen preset in {file}", { file: reference.file });
}

type PluginsSearch = {
  workspace?: string;
  tab?: PluginsTab;
  q?: string;
  category?: string;
  preset?: string;
  scope?: PluginScope['kind'];
};

const VALID_TABS: ReadonlySet<string> = new Set(['installed', 'discover', 'presets', 'library']);

function parseTab(value: unknown, fallback: PluginsTab = 'installed'): PluginsTab {
  return typeof value === 'string' && VALID_TABS.has(value) ? (value as PluginsTab) : fallback;
}

type PluginsPageProps = {
  workspaceId?: string;
  pluginId?: string;
  renderPageHeader?: import('@agimon-ai/po-core/web').WebPluginSlotProps['renderPageHeader'];
};
/**
 * The host-owned Plugins page: the installed and discover catalogs, presets editor, org library,
 * and single-plugin detail view. Every change goes through the host's own routes; installs and
 * "Turn on" both run the curated install, so the page never sends a package name or layer definition.
 */
export function PluginsPage(props: PluginsPageProps) {
  const search = (useSearch({ strict: false }) ?? {}) as PluginsSearch;
  // Scope changes discard pending replies and drafts. A tab change keeps both.
  return <ScopedPlugins key={JSON.stringify([props.workspaceId, search.scope])} {...props} />;
}
function ScopedPlugins({ workspaceId, pluginId, renderPageHeader }: PluginsPageProps) {
  const t = useT();
  const registryRevision = useWebPluginRegistry();
  const navigate = useNavigate();
  const hash = useRouterState({ select: ({ location }) => location.hash });
  const rawSearch = (useSearch({ strict: false }) ?? {}) as PluginsSearch;
  const detail = detailLocation(pluginId ?? '', hash);
  const detailTab: PluginDetailTab = detail.tab;
  const workspace = useStore(workspacesStore, (state) =>
    workspaceId === undefined ? undefined : state.byId[workspaceId],
  );
  // Every workspace on this computer, listed by name in the space chooser like the Settings top bar.
  const workspaceOrder = useStore(workspacesStore, (state) => state.order);
  const workspaceById = useStore(workspacesStore, (state) => state.byId);
  const hostLabels = useStore(workspaceHostLabelsStore);
  const hostName = hostLabels[defaultHostId() ?? ''] ?? t('webDashboard.plugins.thisComputer', 'this computer');
  const [catalog, setCatalog] = useState<ReviewedCatalog & { status: Status; error?: string }>({
    status: 'loading',
    layers: [],
  });
  const workspaceSupported = catalog.status === 'ready' && (catalog.supportedScopes?.includes('workspace') ?? true);
  const scopes = useMemo<PluginScope[]>(
    () => [
      { kind: 'host', label: hostName, host: hostName },
      ...(!workspaceSupported || workspace === undefined || workspace.available === false
        ? []
        : [
            {
              kind: 'workspace' as const,
              label: workspace.name ?? workspace.root.split('/').pop() ?? workspace.id,
              host: hostName,
            },
          ]),
    ],
    [hostName, workspace, workspaceSupported],
  );
  const workspaceHost = workspaceId && splitHostId(workspaceId)?.hostId;
  const localWorkspace =
    workspace !== undefined && workspace.available !== false && (!workspaceHost || workspaceHost === defaultHostId());
  // A workspace in a navigation link is context, not an explicit request to edit workspace settings,
  // so the page opens on this computer until someone picks a workspace (`scope=workspace`).
  const defaultScopeKind: PluginScope['kind'] = 'host';
  const [offline, setOffline] = useState(false);
  const [organization, setOrganization] = useState<{ org: string; orgName: string } | null>();
  // Desktop opens on this computer. Po Cloud opens on Global, its organization library, unless the
  // person belongs to no organization, where it falls back to the host's installed plugins.
  const defaultTab: PluginsTab = isSelfHostShell() && organization !== null ? 'library' : 'installed';
  const [tab, setTab] = useState<PluginsTab>(() => parseTab(rawSearch.tab, defaultTab));
  const [query, setQuery] = useState(() => rawSearch.q ?? '');
  const [category, setCategory] = useState(() => rawSearch.category ?? ALL_CATEGORIES);
  const [highlightedPreset, setHighlightedPreset] = useState<string | undefined>(() => rawSearch.preset);
  const scopeKind = rawSearch.scope === 'host' || rawSearch.scope === 'workspace' ? rawSearch.scope : defaultScopeKind;
  const searchSignature = `${rawSearch.tab ?? ''}|${rawSearch.q ?? ''}|${rawSearch.category ?? ''}|${rawSearch.preset ?? ''}|${rawSearch.scope ?? ''}`;
  const lastSearchSignature = useRef(searchSignature);
  useEffect(() => {
    if (lastSearchSignature.current === searchSignature) return;
    lastSearchSignature.current = searchSignature;
    // eslint-disable-next-line react/set-state-in-effect -- syncs local controls when browser history changes URL search params.
    setTab(parseTab(rawSearch.tab, defaultTab));
    setQuery(rawSearch.q ?? '');
    setCategory(rawSearch.category ?? ALL_CATEGORIES);
    setHighlightedPreset(rawSearch.preset);
  }, [searchSignature, rawSearch.tab, rawSearch.q, rawSearch.category, rawSearch.preset, rawSearch.scope, defaultTab]);
  useEffect(() => {
    // eslint-disable-next-line react/set-state-in-effect -- leaves Global once membership answers with no organization.
    if (rawSearch.tab === undefined) setTab(defaultTab);
  }, [defaultTab, rawSearch.tab]);
  const scope = scopes.find((entry) => entry.kind === scopeKind) ?? scopes[0]!;
  const unavailable = scopeKind === 'workspace' && scope.kind !== 'workspace';
  const panelWorkspace = scopeKind === 'workspace' && localWorkspace ? workspaceId : undefined;
  const registry = webPluginRegistryForHost();
  const presetScope: PresetScope =
    scope.kind === 'workspace' && workspace !== undefined ? `workspace:${workspace.id}` : 'host';

  const inLibrary = tab === 'library' && pluginId === undefined;
  useEffect(() => {
    let generation = 0;
    const refresh = () => {
      const token = ++generation;
      void readOrgLibrary(isSelfHostShell() ? 'cloud' : 'desktop').then(
        (snapshot) => {
          if (token === generation)
            setOrganization(
              snapshot?.org && snapshot.orgName && !snapshot.offline
                ? { org: snapshot.org, orgName: snapshot.orgName }
                : null,
            );
        },
        () => {
          if (token === generation) setOrganization(null);
        },
      );
    };
    refresh();
    globalThis.addEventListener?.('focus', refresh);
    return () => {
      generation++;
      globalThis.removeEventListener?.('focus', refresh);
    };
  }, [inLibrary, offline, registryRevision]);
  const [pending, setPending] = useState(false);
  const locked = useRef(false);
  const [sandboxFeedback, setSandboxFeedback] = useState<{ name: string; ok: boolean; message: string }>();
  const [writeError, setWriteError] = useState<string>();
  const presetRead = useRef(0);
  const [presets, setPresets] = useState<SettingsPresetsView>();
  // The preset Installed reads On and Off against, and where its Turn on adds; unset means the default.
  const [installedPreset, setInstalledPreset] = useState<string>();
  // Undo takes a just-turned-on plugin back out of the preset it joined.
  const lastJoinedPreset = useRef<string | undefined>(undefined);
  const [presetsStatus, setPresetsStatus] = useState<{ status: Status; error?: string }>({ status: 'loading' });
  const [externalResult, setExternalResult] = useState<{
    scope: string | undefined;
    value?: ExternalPluginsView;
    error?: string;
  }>();
  const [installs, setInstalls] = useState<Record<string, InstallOperation>>({});
  const [startErrors, setStartErrors] = useState<Record<string, string>>({});
  const [runtimeReview, setRuntimeReview] = useState<{ entry: string; release: string; organization: string }>();
  const [runtimeError, setRuntimeError] = useState<string>();
  const [setups, setSetups] = useState<Record<string, { state: PluginSetup; detail?: string }>>({});
  const [justTurnedOn, setJustTurnedOn] = useState<string>();
  const [settingUp, setSettingUp] = useState<string>();
  const [conflict, setConflict] = useState(false);
  const [blocked, setBlocked] = useState<BlockedPresetChange>();
  const [draft, setDraft] = useState<{ name: string; error?: string; renaming?: string }>();
  const [deleting, setDeleting] = useState<string>();
  const latest = useRef(0);
  // Undefined until the repository list answers, so a panel never reads that as no repository picked.
  const [repositoryResult, setRepositoryResult] = useState<{ workspace: string; value: SettingsRepository | null }>();
  const repository = repositoryResult?.workspace === panelWorkspace ? repositoryResult?.value : undefined;
  const loaded = useRef(false);

  const loadPresets = useCallback(async () => {
    if (catalog.status !== 'ready' || unavailable) return;
    const id = ++presetRead.current;
    const result = await readPresetSettings(presetScope);
    if (id !== presetRead.current) return;
    if (result.ok) {
      setPresets(result.presets);
      setPresetsStatus({ status: 'ready' });
    } else setPresetsStatus({ status: 'error', error: result.error });
  }, [presetScope, catalog.status, unavailable]);

  // Codex and Claude Code plugins follow the same scope: a workspace reads its own domains file.
  const externalScope = scope.kind === 'workspace' ? workspace?.id : undefined;
  const currentExternal = externalResult?.scope === externalScope ? externalResult : undefined;
  const external = currentExternal?.value;
  const reload = useCallback(async () => {
    const token = ++latest.current;
    const nextCatalog = await readCatalog();
    if (token !== latest.current) return;
    if (nextCatalog.ok) {
      loaded.current = true;
      setCatalog({ ...nextCatalog.value, status: 'ready' });
      setOffline(false);
    } else if (loaded.current) {
      // What was already loaded stays browsable; changes wait for the host to answer again.
      setOffline(true);
    } else setCatalog({ status: 'error', layers: [], error: nextCatalog.error });
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react/set-state-in-effect -- reads the host's catalog and presets over HTTP; the state is the response.
    void reload();
  }, [reload]);

  useEffect(() => {
    if (catalog.status !== 'ready' || unavailable || offline) return undefined;
    let current = true;
    // eslint-disable-next-line react/set-state-in-effect -- reads only scopes the host's catalog admitted.
    void loadPresets();
    void readExternalPlugins(externalScope).then((result) => {
      if (current)
        setExternalResult(
          result.ok ? { scope: externalScope, value: result.value } : { scope: externalScope, error: result.error },
        );
    });
    return () => {
      current = false;
    };
  }, [catalog, loadPresets, externalScope, unavailable, offline]);

  // A workspace panel (such as the Git remote) is handed the repository the Settings workspace page hands it.
  useEffect(() => {
    if (panelWorkspace === undefined) return;
    let current = true;
    void listSettingsRepositories().then((result) => {
      const found = result.ok ? result.repositories : [];
      const id = splitHostId(panelWorkspace)?.localId ?? panelWorkspace;
      if (current)
        setRepositoryResult({
          workspace: panelWorkspace,
          value: found.find((candidate) => candidate.id === id) ?? null,
        });
    });
    return () => {
      current = false;
    };
  }, [panelWorkspace]);

  useEffect(() => {
    const reconnect = () => void reload();
    window.addEventListener('online', reconnect);
    const retry = offline ? window.setInterval(reconnect, 15000) : undefined;
    return () => {
      window.removeEventListener('online', reconnect);
      if (retry !== undefined) window.clearInterval(retry);
    };
  }, [offline, reload]);
  const receiveInstall = useCallback(
    (operation: InstallOperation) => {
      setInstalls((current) => ({ ...current, [operation.layer]: operation }));
      if (!SETTLED.has(operation.state)) return;
      setPresetsStatus({ status: 'loading' });
      if (operation.conflict) setConflict(true);
      if (operation.state === 'succeeded') {
        setJustTurnedOn(operation.layer);
        setSettingUp(operation.layer);
      }
      void reload();
    },
    [reload],
  );

  // A running install is read until it settles; success reloads what it changed.
  const running = Object.values(installs).filter((operation) => !SETTLED.has(operation.state));
  const runningKey = running.map((operation) => operation.id).join(',');
  const missedReads = useRef(new Map<string, number>());
  useEffect(() => {
    if (runningKey === '') return undefined;
    let current = true;
    const inFlight = new Set<string>();
    const timer = setInterval(() => {
      for (const id of runningKey.split(',')) {
        if (inFlight.has(id)) continue;
        inFlight.add(id);
        void readInstall(id).then((result) => {
          inFlight.delete(id);
          if (!current) return;
          if (!result.ok) {
            // A host that restarted has forgotten the install. Stop waiting and show what it reports now.
            if (!installReadLost(missedReads.current, id)) return;
            setInstalls((current) =>
              Object.fromEntries(Object.entries(current).filter(([, operation]) => operation.id !== id)),
            );
            void reload();
            return;
          }
          missedReads.current.delete(id);
          receiveInstall(result.value);
        });
      }
    }, INSTALL_POLL_MS);
    return () => {
      current = false;
      clearInterval(timer);
    };
  }, [runningKey, reload, receiveInstall]);

  const layerById = useMemo(() => new Map(catalog.layers.map((layer) => [layer.id, layer])), [catalog.layers]);
  const onboardingOf = useCallback(
    (id: string) => {
      const packages = layerById.get(id)?.packages ?? [];
      return registry
        .pluginOnboarding()
        .find((entry) => entry.packageName !== undefined && packages.includes(entry.packageName));
    },
    // The registry revision changes when plugins install, which changes what pluginOnboarding() returns.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- registryRevision stands for the registry read inside.
    [layerById, registry, registryRevision],
  );

  // Each installed plugin with its own setup is asked how it stands; nothing is stored.
  const checkSetup = useCallback(
    (id: string) => {
      const onboarding = onboardingOf(id);
      if (onboarding === undefined) return;
      setSetups((current) => ({ ...current, [id]: { state: 'checking' } }));
      void checkOnboarding(onboarding, onboardingContext(onboarding.pluginId)).then((check) =>
        setSetups((current) => ({ ...current, [id]: check })),
      );
    },
    [onboardingOf],
  );
  useEffect(() => {
    // eslint-disable-next-line react/set-state-in-effect -- runs each plugin's status check; the state is its answer.
    for (const layer of catalog.layers) if (layer.installed) checkSetup(layer.id);
  }, [catalog.layers, checkSetup]);
  // The open setup dialog's own answers land on its card at once, not when the dialog closes.
  const reportSetup = useCallback(
    (check: OnboardingCheck) =>
      setSetups((current) => (settingUp === undefined ? current : { ...current, [settingUp]: check })),
    [settingUp],
  );

  const catalogPlugins = useMemo(
    () =>
      catalogEntries({
        catalog: catalog.layers,
        presets,
        external,
        setups: Object.fromEntries(Object.entries(setups).map(([id, setup]) => [id, setup.state])),
        installs,
      }),
    [catalog.layers, presets, external, setups, installs],
  );
  // Read the mounts that own these controls, not the last focused session or workspace.
  const hostPanels = registry.pluginSettingsPanels();
  const workspacePanels = panelWorkspace === undefined ? [] : registry.pluginRepositorySettingsPanels(panelWorkspace);
  const hostSections = registry.pluginSettingsSections('host');
  const workspaceSections =
    panelWorkspace === undefined ? [] : registry.pluginSettingsSections('workspace', panelWorkspace);
  const hostOwners = registry.installedWebPlugins('host');
  const workspaceOwners = panelWorkspace === undefined ? [] : registry.installedWebPlugins('workspace', panelWorkspace);
  const owners = [...hostOwners, ...workspaceOwners];
  const pageOf = (item: { pluginId: string; pluginPage?: string }, installed: typeof hostOwners) => {
    const owner = installed.find(({ id }) => id === item.pluginId);
    return owner && settingsPluginPageId(owner, item.pluginPage, catalog);
  };
  const localSources = [
    ...hostPanels.filter((panel) => pageOf(panel, hostOwners)?.startsWith('local:')),
    ...workspacePanels.filter((panel) => pageOf(panel, workspaceOwners)?.startsWith('local:')),
    ...hostSections.filter((section) => pageOf(section, hostOwners)?.startsWith('local:')),
    ...workspaceSections.filter((section) => pageOf(section, workspaceOwners)?.startsWith('local:')),
  ].map((item) => ({
    ...item,
    pluginPage: ('pluginPage' in item ? item.pluginPage?.trim() : undefined) || item.label,
  }));
  const localEntries = localPluginEntries(localSources, owners, catalog.layers).map((entry) => {
    const name = owners.find(({ id }) => id === entry.localPluginId)?.packageName;
    const tier = name === undefined ? undefined : catalog.packageTiers?.[name];
    return tier === 'mode' || tier === 'default'
      ? { ...entry, category: t('webDashboard.plugins.category.builtIn', 'Built in') }
      : entry;
  });
  const settingsSections = [...(scope.kind === 'host' ? hostSections : workspaceSections)];
  const hasSignInSettings = settingsSections.some((section) => section.groups?.some((group) => group.signInProvider));
  const [signedInProviders, setSignedInProviders] = useState<ReadonlySet<string>>();
  useEffect(() => {
    if (!hasSignInSettings || offline) return;
    let current = true;
    void listProviders().then((result) => {
      if (current)
        setSignedInProviders(
          'providers' in result
            ? new Set(result.providers.filter(providerSetupReady).map((provider) => provider.id))
            : undefined,
        );
    });
    return () => {
      current = false;
    };
  }, [hasSignInSettings, offline, registryRevision, pluginId]);

  const entries = [...catalogPlugins, ...localEntries].map((entry) => {
    if (offline || entry.install !== 'installed' || (entry.localPluginId === undefined && entry.inPresets.length === 0))
      return entry;
    const providers = new Set<string>();
    for (const section of settingsSections) {
      const scopedOwners = scope.kind === 'host' ? hostOwners : workspaceOwners;
      if (pageOf(section, scopedOwners) !== entry.id) continue;
      for (const group of section.groups ?? [])
        if (group.signInProvider) providers.add(providerTarget(group.signInProvider));
    }
    // ponytail: a setup check counts as one action. Split it only when a plugin reports separate setup actions.
    const attention =
      Number(entry.setup === 'needs-setup' || entry.setup === 'failed') +
      (signedInProviders === undefined
        ? 0
        : [...providers].filter((provider) => !signedInProviders.has(provider)).length);
    return attention === 0 ? entry : { ...entry, attention };
  });
  const destination = destinationOf(presets, scope, 'named');
  const shownPreset =
    presets !== undefined && presets.presets.some((item) => item.name === installedPreset)
      ? installedPreset
      : presets?.defaultPreset;
  const presetOptions = (presets?.presets ?? []).map((item) => ({
    name: item.name,
    isDefault: item.name === presets?.defaultPreset,
  }));
  const installedDestination = destinationOf(presets, scope, 'named', shownPreset);

  /** Applies a preset write's answer: the new view, a reload on conflict, or the references that block it. */
  const settle = (result: PresetSettingsResult, action?: BlockedPresetChange['action'], preset?: string): boolean => {
    if (result.ok) {
      setPresets(result.presets);
      setConflict(false);
      return true;
    }
    if (result.conflict) {
      setConflict(true);
      void loadPresets();
    } else if (result.references !== undefined && action !== undefined && preset !== undefined)
      setBlocked({ action, preset, references: result.references.map(referenceLine) });
    else setPresetsStatus({ status: 'error', error: result.error });
    return false;
  };

  /** Serialize membership edits against the reviewed preset snapshot. */
  const withLock = async (action: () => Promise<void>) => {
    if (locked.current || offline || unavailable || running.length || !presets || presetsStatus.status !== 'ready')
      return;
    locked.current = true;
    setPending(true);
    setWriteError(undefined);
    ++presetRead.current;
    try {
      await action();
    } finally {
      locked.current = false;
      setPending(false);
    }
  };
  const join = (entry: PluginEntry, preset: string) =>
    withLock(async () => {
      if (entry.localPluginId !== undefined) return;
      const layer = catalog.layers.find((candidate) => candidate.id === entry.id);
      // A marked cloud release must never fall through to legacy preset activation, even if malformed.
      if (layer && Object.hasOwn(layer, 'reviewedRuntime')) {
        const pointer = reviewedRuntimePointer(layer.reviewedRuntime);
        setRuntimeError(undefined);
        if (!pointer || scope.kind !== 'host' || offline) {
          setRuntimeReview(undefined);
          setRuntimeError(
            t(
              'webDashboard.plugins.runtimeUnavailable',
              'This cloud release is unavailable in this scope. Reload Plugins before reviewing it.',
            ),
          );
          return;
        }
        setRuntimeReview({ entry: entry.id, release: pointer.release, organization: pointer.organization });
        return;
      }
      if (presets === undefined) return;
      setStartErrors(({ [entry.id]: _cleared, ...rest }) => rest);
      const target = presetTarget(presetScope, presets, preset);
      if (target.ok) lastJoinedPreset.current = target.value.name;
      const started = target.ok ? await startInstall({ layer: entry.id, ...target.value }) : target;
      if (started.ok) receiveInstall(started.value);
      else {
        setStartErrors((current) => ({ ...current, [entry.id]: started.error }));
        setWriteError(started.error);
        await loadPresets();
      }
    });
  // Keep the reviewed host revision fixed even when a local write returns a newer host view.
  const leave = (layer: string, names: readonly string[]) =>
    withLock(async () => {
      if (!presets || !layerById.has(layer)) return;
      let localHash = presets.hash;
      let completed = 0;
      try {
        for (const name of names) {
          const target = presetTarget(presetScope, presets, name, localHash);
          const result: PresetSettingsResult = target.ok ? await removePresetLayer({ layer, ...target.value }) : target;
          if (!result.ok) {
            setWriteError(
              completed === 0
                ? result.error
                : t('webDashboard.plugins.partialRemoval', 'Removed from {completed} of {total} presets. {error}', {
                    completed,
                    total: names.length,
                    error: result.error,
                  }),
            );
            if (result.conflict) setConflict(true);
            break;
          }
          completed++;
          localHash = result.presets.hash;
        }
      } finally {
        await loadPresets();
      }
    });
  const buildSearch = (overrides: Partial<PluginsSearch> = {}): PluginsSearch => {
    const nextTab = 'tab' in overrides ? (overrides.tab ?? defaultTab) : tab;
    const nextQuery = 'q' in overrides ? (overrides.q ?? '') : query;
    const nextCategory = 'category' in overrides ? (overrides.category ?? ALL_CATEGORIES) : category;
    const nextPreset = 'preset' in overrides ? overrides.preset : highlightedPreset;
    const nextScope = 'scope' in overrides ? (overrides.scope ?? defaultScopeKind) : scopeKind;
    return {
      ...(workspaceId === undefined ? {} : { workspace: workspaceId }),
      ...(nextTab === defaultTab ? {} : { tab: nextTab }),
      ...(nextQuery === '' ? {} : { q: nextQuery }),
      ...(nextCategory === ALL_CATEGORIES ? {} : { category: nextCategory }),
      ...(nextPreset ? { preset: nextPreset } : {}),
      ...(nextScope === defaultScopeKind ? {} : { scope: nextScope }),
    };
  };
  const syncListSearch = (overrides: Partial<PluginsSearch>) =>
    void navigate({ to: PLUGINS_ROUTE, search: buildSearch(overrides), replace: true });
  const changeTab = (next: PluginsTab) => {
    setTab(next);
    if (next !== 'presets') setHighlightedPreset(undefined);
    syncListSearch({ tab: next, preset: next === 'presets' ? highlightedPreset : undefined });
  };
  const changeQuery = (next: string) => {
    setQuery(next);
    syncListSearch({ q: next });
  };
  const changeCategory = (next: string) => {
    setCategory(next);
    syncListSearch({ category: next });
  };
  const openPlugin = (entry: PluginEntry, targetTab?: 'settings') =>
    void navigate({
      to: '/plugins/$pluginId',
      params: { pluginId: entry.id },
      search: buildSearch(),
      ...(targetTab === undefined ? {} : { hash: targetTab }),
    });
  const backToCatalog = () => void navigate({ to: PLUGINS_ROUTE, search: buildSearch({ preset: undefined }) });
  const openPresets = (presetName?: string) => {
    setTab('presets');
    setHighlightedPreset(presetName);
    void navigate({ to: PLUGINS_ROUTE, search: buildSearch({ tab: 'presets', preset: presetName }) });
  };
  const changeScope = (next: PluginScope) => {
    if (locked.current || running.length) return;
    setRuntimeReview(undefined);
    setRuntimeError(undefined);
    if (!inLibrary && next.kind === scopeKind) return;
    if (next.kind !== scopeKind) setPresetsStatus({ status: 'loading' });
    const nextSearch = buildSearch({ scope: next.kind, tab: inLibrary ? 'installed' : tab });
    if (pluginId !== undefined) {
      void navigate({
        to: '/plugins/$pluginId',
        params: { pluginId },
        search: nextSearch,
        ...(hash ? { hash } : {}),
        replace: true,
        resetScroll: false,
        hashScrollIntoView: false,
      });
    } else {
      void navigate({ to: PLUGINS_ROUTE, search: nextSearch, replace: true });
    }
  };

  const settingUpEntry = settingUp === undefined ? undefined : entries.find((entry) => entry.id === settingUp);
  const settingUpOnboarding = settingUp === undefined ? undefined : onboardingOf(settingUp);
  const onboarding =
    settingUpEntry !== undefined && settingUpOnboarding !== undefined ? (
      <PluginOnboarding
        key={settingUpEntry.id}
        pluginId={settingUpOnboarding.pluginId}
        plugin={settingUpEntry}
        destination={destination}
        onChangeDestination={openPresets}
        onCheck={reportSetup}
        onClose={() => {
          setSettingUp(undefined);
          checkSetup(settingUpEntry.id);
        }}
      />
    ) : null;

  const reviewedLayer =
    runtimeReview === undefined ? undefined : catalog.layers.find((entry) => entry.id === runtimeReview.entry);
  const reviewedPointer = reviewedRuntimePointer(reviewedLayer?.reviewedRuntime);
  const runtimeDialog =
    runtimeReview !== undefined &&
    reviewedPointer?.release === runtimeReview.release &&
    reviewedPointer.organization === runtimeReview.organization &&
    scope.kind === 'host' &&
    !offline ? (
      <ReviewedRuntimeInstall
        key={`${runtimeReview.organization}:${runtimeReview.release}`}
        release={runtimeReview.release}
        organization={runtimeReview.organization}
        onClose={() => setRuntimeReview(undefined)}
        onInstalled={() => {
          setRuntimeReview(undefined);
          void reload();
          void refreshWebPluginCompositions().catch(() =>
            setRuntimeError(
              t(
                'webDashboard.plugins.runtimeScreenFailed',
                'The plugin was installed, but its screen could not be loaded. Reload Po to retry.',
              ),
            ),
          );
        }}
      />
    ) : null;
  const runtimeFailure = runtimeError ? (
    <p role="alert" className="mb-4 text-base text-po-red">
      {runtimeError}
    </p>
  ) : null;

  let entry = pluginId === undefined ? undefined : entries.find((candidate) => candidate.id === pluginId);
  // An old Settings link can resolve before the catalog reports an installed layer for the same owner.
  if (!entry && pluginId?.startsWith('local:')) {
    const owner = owners.find((item) => localPluginPageId(item.id) === pluginId);
    const layer = catalog.layers.find((item) => item.installed && item.packages.includes(owner?.packageName ?? ''));
    entry = catalogPlugins.find((item) => item.id === layer?.id);
  }
  // A package that became fixed has no plugin page: its old link opens the Settings page it always led to.
  const fixedSection =
    pluginId !== undefined && entry === undefined ? fixedPackageSettingsSection(pluginId) : undefined;
  // An effect keyed on the section, not <Navigate>: that navigates again on every render, and this page
  // re-renders while the router loads, so the redirect would never finish.
  useEffect(() => {
    if (fixedSection !== undefined)
      void navigate({ to: '/settings/$section', params: { section: fixedSection }, replace: true });
  }, [fixedSection, navigate]);

  const presetFeedback = (
    <>
      {writeError && <p role="alert">{writeError}</p>}
      {presetsStatus.status === 'error' && (
        <div role="alert">
          {presetsStatus.error}
          <Button onClick={() => void loadPresets()}>{t('webDashboard.plugins.detail.tryAgain', 'Retry')}</Button>
        </div>
      )}
    </>
  );
  const activeOrg = offline ? undefined : organization;
  const chooserWorkspaces =
    (catalog.supportedScopes?.includes('workspace') ?? true)
      ? workspaceOrder.flatMap((id) => {
          const candidate = workspaceById[id];
          const candidateHost = splitHostId(id)?.hostId;
          if (!candidate || candidate.available === false || (candidateHost && candidateHost !== defaultHostId()))
            return [];
          return [{ id, label: candidate.name ?? candidate.root.split('/').pop() ?? id, detail: candidate.root }];
        })
      : [];
  const changeWorkspace = (nextWorkspaceId: string) => {
    if (locked.current || running.length) return;
    setRuntimeReview(undefined);
    setRuntimeError(undefined);
    setPresetsStatus({ status: 'loading' });
    const nextSearch = {
      ...buildSearch({ scope: 'workspace', tab: inLibrary ? 'installed' : tab }),
      workspace: nextWorkspaceId,
    };
    if (pluginId !== undefined) {
      void navigate({
        to: '/plugins/$pluginId',
        params: { pluginId },
        search: nextSearch,
        ...(hash ? { hash } : {}),
        replace: true,
        resetScroll: false,
        hashScrollIntoView: false,
      });
    } else {
      void navigate({ to: PLUGINS_ROUTE, search: nextSearch, replace: true });
    }
  };
  const chooser = (
    <SpaceChooser
      scope={scope}
      scopes={scopes}
      onScopeChange={changeScope}
      workspaces={chooserWorkspaces}
      workspaceId={workspaceId}
      onWorkspaceChange={changeWorkspace}
      library={inLibrary && !!activeOrg}
      {...(activeOrg
        ? {
            organizationName: activeOrg.orgName,
            onLibrary: () => {
              if (locked.current || running.length || inLibrary) return;
              const link = destinationLink(
                { kind: 'library', organizationId: activeOrg.org },
                buildSearch(),
                activeOrg.org,
              );
              if (link) void navigate(link);
            },
          }
        : {})}
    />
  );
  const contextState = (
    <PluginContextState
      loading={!unavailable || catalog.status === 'loading'}
      scopeSwitch={chooser}
      scope={
        unavailable
          ? (workspace?.name ?? workspaceId ?? t('webDashboard.plugins.detail.workspace', 'Workspace'))
          : scope.label
      }
      host={hostName}
      onBack={backToCatalog}
      onRetry={() => void reload()}
      onViewHost={() => changeScope(scopes[0]!)}
    />
  );
  if (unavailable && catalog.status === 'ready')
    return <div className="min-h-0 flex-1 overflow-y-auto p-6">{contextState}</div>;
  if (pluginId !== undefined) {
    if (fixedSection !== undefined) return null;
    if (entry === undefined) {
      return (
        <div className="min-h-0 flex-1 overflow-y-auto">
          {catalog.status === 'error' || (pluginId.startsWith('ext:') && currentExternal?.error) ? (
            <div role="alert">
              {catalog.error ?? currentExternal?.error}
              <Button onClick={() => void reload()}>{t('webDashboard.plugins.detail.tryAgain', 'Retry')}</Button>
            </div>
          ) : catalog.status === 'loading' || (pluginId.startsWith('ext:') && !currentExternal) ? (
            contextState
          ) : (
            <EmptyState
              icon={<PuzzleIcon />}
              title={t('webDashboard.plugins.missingTitle', "This plugin isn't here")}
              description={t(
                'webDashboard.plugins.missingDescription',
                "It isn't in the catalog on this computer. Plugins lists what is.",
              )}
              action={{ label: t('webDashboard.pluginPage.goToPlugins', 'Go to Plugins'), onAction: backToCatalog }}
            />
          )}
        </div>
      );
    }
    if (entry.source !== 'po' && external !== undefined) {
      const workspaceScope = scopes.find((option) => option.kind === 'workspace');
      return (
        <div className="min-h-0 flex-1 overflow-y-auto">
          <ExternalPluginPage
            key={JSON.stringify([pluginId, externalScope])}
            tab={detailTab}
            focusDomains={detail.focus === 'domains'}
            onTabChange={(next) =>
              void navigate({
                to: '/plugins/$pluginId',
                params: { pluginId },
                search: buildSearch(),
                hash: next,
                resetScroll: false,
                hashScrollIntoView: false,
              })
            }
            entry={entry}
            view={external}
            scope={scope}
            scopeSwitch={chooser}
            {...(workspace === undefined || workspaceScope === undefined
              ? {}
              : { workspace: { id: workspace.id, name: workspaceScope.label } })}
            offline={offline}
            onBack={backToCatalog}
            onView={(value) => setExternalResult({ scope: externalScope, value })}
          />
        </div>
      );
    }
    const layer = layerById.get(entry.id);
    const localOwner = entry.localPluginId;
    const sessionOwners = registry.installedWebPlugins();
    const allDefinitions = new Map<string, (typeof hostOwners)[number]>();
    for (const def of [...hostOwners, ...workspaceOwners, ...sessionOwners]) {
      if (!allDefinitions.has(def.id)) allDefinitions.set(def.id, def);
    }
    const mergedOwners = [...allDefinitions.values()];
    const ids = localOwner === undefined ? pluginIdsOf(layer, mergedOwners) : new Set([localOwner]);
    const matchedDefinitions = mergedOwners.filter((def) => ids.has(def.id));
    const adds = entry.install === 'installed' ? summarizePluginCapabilities(matchedDefinitions) : [];
    const diagnosticIds = new Set<string>([...ids, entry.id, ...(layer?.packages ?? [])]);
    const diagnostics = matchPluginDiagnostics(registry.webPluginDiagnostics?.() ?? [], diagnosticIds);
    const sections = (scope.kind === 'host' ? hostSections : workspaceSections).filter((section) =>
      localOwner === undefined
        ? ids.has(section.pluginId)
        : pageOf(section, scope.kind === 'host' ? hostOwners : workspaceOwners) === entry.id,
    );
    const repositoryPanels =
      scope.kind === 'workspace'
        ? workspacePanels.filter((panel) =>
            localOwner === undefined ? ids.has(panel.pluginId) : pageOf(panel, workspaceOwners) === entry.id,
          )
        : [];
    // Host panels still apply inside a workspace: editable on the host page, named read-only here.
    const panels = hostPanels.filter((panel) =>
      localOwner === undefined ? ids.has(panel.pluginId) : pageOf(panel, hostOwners) === entry.id,
    );
    const hostScope = scopes.find((option) => option.kind === 'host');
    const operation = installs[entry.id];
    const contributed = sections.map((section) => (
      <ContributedSettings
        key={section.id}
        section={section}
        scope={scope.kind === 'host' ? 'host' : 'repository'}
        repoRoot={scope.kind === 'host' ? '' : (workspace?.root ?? '')}
        workspaceId={scope.kind === 'host' ? undefined : workspace?.id}
      />
    ));
    const settings =
      sections.length + panels.length + repositoryPanels.length === 0 ? undefined : (
        <div className="flex flex-col gap-6">
          {scope.kind === 'host' ? (
            <>
              {contributed}
              {panels.map((panel) => (
                <SettingsPanelHost key={panel.id} panel={panel} />
              ))}
            </>
          ) : (
            // Inherited first, then what only the workspace holds, as in the approved target.
            <>
              <InheritedHostSettings
                panels={panels.map((panel) => ({
                  id: panel.id,
                  label: settingsContributionCopy(panel, 'settingsPanels', t).label,
                }))}
                computer={scope.host}
                onEdit={() => {
                  if (hostScope !== undefined) changeScope(hostScope);
                }}
              />
              {sections.length + repositoryPanels.length > 0 ? <WorkspaceOnlyHeading workspace={scope.label} /> : null}
              {contributed}
            </>
          )}
          {repositoryPanels.map(({ pluginId: owner, label, detail, component: Panel }) => (
            <SettingsPage key={owner}>
              <SettingsHeader>
                <SettingsTitle>
                  {t(`plugin.${splitHostId(owner)?.localId ?? owner}.repositorySettings.panel.label`, label)}
                </SettingsTitle>
                {detail ? (
                  <SettingsDescription>
                    {t(`plugin.${splitHostId(owner)?.localId ?? owner}.repositorySettings.panel.detail`, detail)}
                  </SettingsDescription>
                ) : null}
              </SettingsHeader>
              {repository === undefined ? (
                <LoadingState
                  size="compact"
                  label={t('webDashboard.plugins.loadingRepository', 'Loading repository')}
                />
              ) : (
                <Panel
                  repository={repository}
                  request={(input: string, init?: RequestInit) => sealedHttpSession.fetch(input, init)}
                  requestWithStepUp={fetchWithStepUp}
                />
              )}
            </SettingsPage>
          ))}
        </div>
      );
    return (
      <div className="min-h-0 flex-1 overflow-y-auto">
        {runtimeFailure}
        {presetFeedback}
        <PluginDetailView
          pending={pending || running.length > 0}
          sectionCount={sections.length + panels.length + repositoryPanels.length}
          key={JSON.stringify([pluginId, scope.kind, workspaceId])}
          plugin={entry}
          backLabel={
            tab === 'discover'
              ? t('webDashboard.plugins.discover', 'Discover')
              : t('webDashboard.plugins.installed', 'Installed')
          }
          focusPresets={detail.focus === 'presets'}
          tab={detailTab}
          onTabChange={(nextTab) =>
            void navigate({
              to: '/plugins/$pluginId',
              params: { pluginId },
              search: buildSearch(),
              hash: nextTab,
              resetScroll: false,
              hashScrollIntoView: false,
            })
          }
          scope={scope}
          scopeSwitch={chooser}
          destination={destination}
          presets={presetSummaries(presets)}
          {...(layer?.version === undefined ? {} : { version: layer.version })}
          adds={adds}
          diagnostics={diagnostics}
          packages={layer?.packages ?? []}
          {...(operation?.state === 'failed' || startErrors[entry.id] !== undefined
            ? { installError: startErrors[entry.id] ?? operation?.error }
            : {})}
          {...(operation?.clash === undefined ? {} : { clash: operation.clash })}
          {...(setups[entry.id]?.detail === undefined ? {} : { setupDetail: setups[entry.id]!.detail })}
          settings={settings}
          offline={offline || presetsStatus.status !== 'ready'}
          onBack={backToCatalog}
          onInstall={() => void join(entry, '')}
          onTurnOn={() => void join(entry, '')}
          onTurnOff={() => void leave(entry.id, entry.inPresets)}
          onChangeDestination={() => openPresets()}
          onSetUp={() => setSettingUp(entry.id)}
          onRetrySetup={() => checkSetup(entry.id)}
          onTogglePreset={(preset, on) => void (on ? join(entry, preset) : leave(entry.id, [preset]))}
          onOpenPreset={(preset) => openPresets(preset)}
        />
        {onboarding}
        {runtimeDialog}
      </div>
    );
  }

  const installedEntries = entries.filter(isInstalledTabEntry);
  const installedCategories = categoriesFor(installedEntries);
  const installedHasExternal = installedEntries.some((entry) => entry.source !== 'po');
  const discoverEntries = entries.filter((entry) => entry.source === 'po' && entry.localPluginId === undefined);
  const discoverCategories = categoriesFor(discoverEntries);
  const discoverHasExternal = discoverEntries.some((entry) => entry.source !== 'po');
  const clampCategory = (cats: readonly string[], hasExternal: boolean) =>
    category === ALL_CATEGORIES || (category === EXTERNAL_CATEGORY && hasExternal) || cats.includes(category)
      ? category
      : ALL_CATEGORIES;
  const installedEffectiveCategory =
    category === BUILTIN_CATEGORY || category === EXTERNAL_CATEGORY
      ? category
      : clampCategory(installedCategories, installedHasExternal);
  const discoverEffectiveCategory = [MADE_BY_PO_CATEGORY, 'creative', 'productivity', 'development', 'other'].includes(
    category,
  )
    ? category
    : clampCategory(discoverCategories, discoverHasExternal);
  const shownInstalled = filterEntries(
    installedEffectiveCategory === BUILTIN_CATEGORY
      ? installedEntries.filter((entry) => entry.localPluginId !== undefined)
      : installedEntries,
    query,
    installedEffectiveCategory === BUILTIN_CATEGORY ? ALL_CATEGORIES : installedEffectiveCategory,
    ALL_CATEGORIES,
    EXTERNAL_CATEGORY,
  );
  const shownDiscover = filterEntries(discoverEntries, query, ALL_CATEGORIES, ALL_CATEGORIES, EXTERNAL_CATEGORY).filter(
    (entry) => {
      if (discoverEffectiveCategory === MADE_BY_PO_CATEGORY || discoverEffectiveCategory === ALL_CATEGORIES)
        return true;
      const raw = entry.category.toLowerCase();
      return discoverEffectiveCategory === 'other'
        ? !['creative', 'development', 'productivity'].includes(raw)
        : raw === discoverEffectiveCategory.toLowerCase();
    },
  );
  const installedAttention = installedEntries.reduce((sum, entry) => sum + (entry.attention ?? 0), 0);
  const undoEntry = justTurnedOn === undefined ? undefined : entries.find((entry) => entry.id === justTurnedOn);
  const sharedCatalogProps = {
    query,
    onQueryChange: changeQuery,
    scope,
    scopes,
    onScopeChange: changeScope,
    destination,
    status: catalog.status,
    ...(catalog.error === undefined ? {} : { error: catalog.error }),
    onRetry: () => void reload(),
    offline,
    pending: pending || running.length > 0 || presetsStatus.status !== 'ready',
    ...(undoEntry === undefined ? {} : { justTurnedOn: undoEntry }),
    onUndo: () => {
      if (presets !== undefined && justTurnedOn !== undefined)
        void leave(justTurnedOn, [lastJoinedPreset.current ?? presets.defaultPreset]);
      setJustTurnedOn(undefined);
    },
    onOpen: openPlugin,
    onInstall: (entry: PluginEntry) => void join(entry, ''),
    onTurnOn: (entry: PluginEntry) => void join(entry, ''),
    hideScopeSwitch: true,
    searchInHeader: true,
  };
  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <PluginsPageView
        renderPageHeader={renderPageHeader}
        notices={
          <>
            {runtimeFailure}
            {!inLibrary && tab !== 'presets' && presetFeedback}
            {tab === 'installed' && currentExternal?.error && <p role="alert">{currentExternal.error}</p>}
            {pending && <p role="status">{t('webDashboard.plugins.detail.saving', 'Saving changes…')}</p>}
          </>
        }
        tab={tab}
        onTabChange={changeTab}
        search={
          tab === 'discover' || tab === 'installed' ? <CatalogSearch query={query} onQueryChange={changeQuery} /> : null
        }
        {...(catalog.status === 'ready' ? { installedCount: installedEntries.length } : {})}
        installedAttention={installedAttention}
        scopeSwitch={chooser}
        installed={
          <PluginCatalogView
            {...sharedCatalogProps}
            mode="installed"
            onPresets={() => openPresets()}
            presetOptions={presetOptions}
            {...(shownPreset === undefined ? {} : { preset: shownPreset })}
            onPresetChange={setInstalledPreset}
            destination={installedDestination}
            onTurnOn={(entry: PluginEntry) => void join(entry, shownPreset ?? '')}
            plugins={shownInstalled}
            categories={installedCategories}
            category={installedEffectiveCategory}
            onCategoryChange={changeCategory}
            showExternalCategory={installedHasExternal}
            onBrowseDiscover={() => changeTab('discover')}
          />
        }
        discover={
          <PluginCatalogView
            {...sharedCatalogProps}
            mode="discover"
            plugins={shownDiscover}
            categories={discoverCategories}
            category={discoverEffectiveCategory}
            onCategoryChange={changeCategory}
            showExternalCategory={discoverHasExternal}
            {...(installedEntries.length === 0 ? {} : { onBrowseInstalled: () => changeTab('installed') })}
          />
        }
        presets={
          <PresetEditorView
            scope={scope}
            scopes={scopes}
            onScopeChange={changeScope}
            presets={presetSummaries(presets)}
            {...(catalog.sandboxPresetInstall === true && scope.kind === 'host' && presets
              ? {
                  sandboxFeedback,
                  onInstallSandbox: (name: string, plugin: string, version: string) =>
                    withLock(async () => {
                      setSandboxFeedback(undefined);
                      const target = presetTarget('host', presets, name);
                      if (!target.ok) return setSandboxFeedback({ name, ok: false, message: target.error });
                      const result = await installSandboxPreset(
                        target.value.name,
                        target.value.expectedHash,
                        plugin,
                        version,
                      );
                      setSandboxFeedback({
                        name,
                        ok: result.ok,
                        message: result.ok
                          ? t('webDashboard.presets.sandboxAdded', 'Added {plugin} {version} to {name}.', {
                              plugin,
                              version,
                              name,
                            })
                          : result.error,
                      });
                      await loadPresets();
                    }),
                }
              : {})}
            plugins={catalogPlugins}
            status={presetsStatus.status}
            {...(presetsStatus.error === undefined ? {} : { error: presetsStatus.error })}
            onRetry={() => void loadPresets()}
            {...(draft === undefined ? {} : { draft })}
            onDraftChange={(name) => setDraft((current) => ({ ...current, name, error: undefined }))}
            onStartCreate={() => setDraft({ name: '' })}
            onCreate={() => {
              const name = draft?.name.trim() ?? '';
              if (name === '' || presets === undefined) {
                setDraft((current) => ({
                  name: current?.name ?? '',
                  ...current,
                  error: t('webDashboard.presets.nameRequired', 'Give it a name.'),
                }));
                return;
              }
              const request = { scope: presetScope, expectedHash: presets.hash };
              void withLock(async () => {
                const result = await (draft?.renaming === undefined
                  ? createPreset({ ...request, name, description: '', layers: [] })
                  : renamePreset({ ...request, name: draft.renaming, newName: name }));
                if (result.ok) {
                  setDraft(undefined);
                  settle(result);
                } else if (result.conflict || result.references !== undefined)
                  settle(result, 'rename', draft?.renaming);
                else setDraft((current) => (current ? { ...current, error: result.error } : current));
              });
            }}
            onCancelCreate={() => setDraft(undefined)}
            onRename={(preset) => setDraft({ name: preset, renaming: preset })}
            onDelete={setDeleting}
            onConfirmDelete={() => {
              if (deleting === undefined || presets === undefined) return;
              const name = deleting;
              setDeleting(undefined);
              void withLock(async () => {
                settle(await deletePreset({ scope: presetScope, expectedHash: presets.hash, name }), 'delete', name);
              });
            }}
            onCancelDelete={() => setDeleting(undefined)}
            onMakeDefault={(preset) => {
              if (presets === undefined) return;
              void withLock(async () => {
                settle(
                  await writePresetSettings({ scope: presetScope, defaultPreset: preset, expectedHash: presets.hash }),
                );
              });
            }}
            onOpenPlugin={openPlugin}
            {...(blocked === undefined ? {} : { blocked })}
            onDismissBlocked={() => setBlocked(undefined)}
            {...(deleting === undefined ? {} : { deleting })}
            conflict={conflict}
            offline={offline || pending || running.length > 0}
            hideScopeSwitch
            {...(highlightedPreset === undefined ? {} : { highlightedPreset })}
          />
        }
        library={
          activeOrg ? (
            <OrgLibrary embedded scopeSwitch={chooser} key={activeOrg.org} organizationId={activeOrg.org} />
          ) : (
            <div className="space-y-4 p-4">
              {chooser}
              <p role="status">
                {organization === undefined && !offline
                  ? t('webDashboard.plugins.libraryLoading', 'Checking organization membership…')
                  : t(
                      'webDashboard.plugins.libraryUnavailable',
                      'Organization library unavailable. Choose a local space to continue.',
                    )}
              </p>
            </div>
          )
        }
      />
      {onboarding}
      {runtimeDialog}
    </div>
  );
}
