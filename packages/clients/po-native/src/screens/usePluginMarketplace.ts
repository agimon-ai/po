import { t, type OnboardingContext } from '@agimon-ai/po-core/native';
import { useSurfaceActivity } from '@agimon-ai/po-native-components/surfaceActivity';
import {
  catalogEntries,
  destinationOf,
  installReadLost,
  presetSummaries,
  providerSetupReady,
  providerTarget,
  subscribeWebPluginRegistry,
  webPluginRegistryForHost,
  type InstalledOnboarding,
} from '@agimon-ai/po-web-dashboard/core';
import type {
  ExternalPluginsView,
  InstallOperation,
  PluginEntry,
  PluginScope,
  PluginSetup,
  SettingsPresetsView,
} from '@agimon-ai/po-web-dashboard/types';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { cachedData, useCachedRequest } from '../services/requestCache';
import {
  editPreset,
  type NativeCatalog,
  listProviders,
  readCatalog,
  readExternalPlugins,
  readInstall,
  readPresets,
  startInstall,
} from '../services/settingsApi';
import { localEntries, nativeBuiltInSettings, pluginPageOf, type LocalPluginSources } from './localPlugins';

/*
 * The phone's Plugins screens, on the computer Settings chose: its curated catalog, its presets and
 * the installs running there. Every change runs on the computer; the phone sends a curated layer id
 * and the token of the presets it read, as the web Plugins page does.
 */

const INSTALL_POLL_MS = 1500;
const SETTLED: ReadonlySet<InstallOperation['state']> = new Set(['succeeded', 'failed', 'cancelled']);

type Edit = { ok: true } | { ok: false; error: string };

export function usePluginMarketplace(
  hostId?: string,
  hostLabel = 'your computer',
  sources?: LocalPluginSources,
  workspace = false,
) {
  const { data: catalog, error: catalogError, reload: reloadCatalog } = useCatalogRequest(hostId);
  const layers = catalog?.layers;
  const hasContributedMetrics =
    sources?.panels.some(
      (panel) => panel.id === 'metrics' || (panel.pluginId === 'log' && panel.id.includes('metrics')),
    ) ?? false;
  const builtIns =
    sources === undefined
      ? []
      : nativeBuiltInSettings(catalog?.packageTiers)
          .filter(
            ({ id }) => (!workspace || id === 'SettingsMcp') && !(hasContributedMetrics && id === 'SettingsMetrics'),
          )
          .map((editor) => ({
            ...editor,
            pluginId:
              sources.installed.find(({ packageName }) => packageName === editor.packageName)?.id ?? editor.pluginId,
          }));
  const local = {
    panels: [...(sources?.panels ?? []), ...builtIns],
    installed: [
      ...(sources?.installed ?? []),
      ...builtIns
        .filter(({ pluginId }) => !sources?.installed.some(({ id }) => id === pluginId))
        .map(({ pluginId, packageName }) => ({ id: pluginId, packageName })),
    ],
  };
  const [authenticated, setAuthenticated] = useState<ReadonlySet<string>>();
  const [setups, setSetups] = useState<Record<string, PluginSetup>>({});
  const [setupDetails, setSetupDetails] = useState<Record<string, string | undefined>>({});
  const [registryVersion, setRegistryVersion] = useState(0);
  const [setupAttempt, setSetupAttempt] = useState(0);
  const [presets, setPresets] = useState<SettingsPresetsView>();
  const [external, setExternal] = useState<ExternalPluginsView>();
  const [installs, setInstalls] = useState<Record<string, InstallOperation>>({});
  const [startErrors, setStartErrors] = useState<Record<string, string>>({});
  const [error, setError] = useState<string>();
  const [conflict, setConflict] = useState(false);
  const [justTurnedOn, setJustTurnedOn] = useState<string>();
  // ponytail: the phone edits the computer's own presets; workspace presets stay on the web page for now.
  const scope = useMemo<PluginScope>(() => ({ kind: 'host', label: hostLabel, host: hostLabel }), [hostLabel]);

  useEffect(() => subscribeWebPluginRegistry(() => setRegistryVersion((value) => value + 1)), []);

  const onboardingByLayer = useMemo(() => {
    const contributed = webPluginRegistryForHost(hostId).pluginOnboarding();
    const map: Record<string, InstalledOnboarding> = {};
    for (const item of contributed) {
      const layerId = pluginPageOf({ pluginId: item.pluginId }, local.installed, layers, catalog?.packageTiers);
      if (layerId !== undefined && map[layerId] === undefined) map[layerId] = item;
    }
    return map;
  }, [hostId, registryVersion, local.installed, layers, catalog?.packageTiers]);

  const onboardingKey = Object.entries(onboardingByLayer)
    .map(([layerId, item]) => `${layerId}:${item.pluginId}`)
    .sort()
    .join('\n');
  const onboardingByLayerRef = useRef(onboardingByLayer);
  onboardingByLayerRef.current = onboardingByLayer;

  const recheckSetup = useCallback(() => {
    setSetupAttempt((value) => value + 1);
  }, []);

  useEffect(() => {
    const entriesToCheck = Object.entries(onboardingByLayerRef.current);
    if (entriesToCheck.length === 0) {
      setSetups((prev) => (Object.keys(prev).length === 0 ? prev : {}));
      setSetupDetails((prev) => (Object.keys(prev).length === 0 ? prev : {}));
      return;
    }
    let stopped = false;
    setSetups(Object.fromEntries(entriesToCheck.map(([layerId]) => [layerId, 'checking' as const])));
    void (async () => {
      const providersResult = await listProviders(hostId);
      if (stopped) return;
      const nextSetups: Record<string, PluginSetup> = {};
      const nextDetails: Record<string, string | undefined> = {};
      await Promise.all(
        entriesToCheck.map(async ([layerId, item]) => {
          const ctx: OnboardingContext = {
            pluginId: item.pluginId,
            scope: { scope: 'host' },
            request: async () => new Response(null, { status: 501 }),
            requestWithStepUp: async () => new Response(null, { status: 501 }),
            isSignedIn: async (providerId: string) => {
              if (!('providers' in providersResult)) throw new Error(providersResult.error);
              return providersResult.providers.some(
                (provider) => provider.id === providerTarget(providerId) && providerSetupReady(provider),
              );
            },
          };
          try {
            const result = await item.status(ctx);
            nextSetups[layerId] = result.state;
            nextDetails[layerId] = result.detail;
          } catch (err: unknown) {
            nextSetups[layerId] = 'failed';
            nextDetails[layerId] = err instanceof Error ? err.message : String(err);
          }
        }),
      );
      if (stopped) return;
      setSetups(nextSetups);
      setSetupDetails(nextDetails);
    })();
    return () => {
      stopped = true;
    };
  }, [hostId, onboardingKey, setupAttempt]);

  const readAttention =
    sources?.panels.some((panel) => panel.groups?.some(({ signInProvider }) => signInProvider)) ?? false;
  const load = useCallback(async () => {
    const [, read, plugins, providers] = await Promise.all([
      reloadCatalog(),
      readPresets('host', hostId),
      readExternalPlugins(hostId),
      readAttention ? listProviders(hostId) : undefined,
    ]);
    setAuthenticated(
      providers !== undefined && 'providers' in providers
        ? new Set(providers.providers.filter(providerSetupReady).map((provider) => provider.id))
        : undefined,
    );
    if ('presets' in read) setPresets(read.presets);
    if ('external' in plugins) setExternal(plugins.external);
    setError('error' in read ? read.error : undefined);
  }, [hostId, readAttention, reloadCatalog]);
  useEffect(() => {
    void load();
  }, [load]);

  const receiveInstall = useCallback(
    (operation: InstallOperation) => {
      setInstalls((current) => ({ ...current, [operation.layer]: operation }));
      if (!SETTLED.has(operation.state)) return;
      if (operation.conflict) setConflict(true);
      if (operation.state === 'succeeded') setJustTurnedOn(operation.layer);
      void load();
    },
    [load],
  );

  // A running install is read until it settles; then the catalog and presets are read again.
  const runningKey = Object.values(installs)
    .filter((operation) => !SETTLED.has(operation.state))
    .map((operation) => operation.id)
    .join(',');
  const active = useSurfaceActivity();
  const missedReads = useRef(new Map<string, number>());
  const reading = useRef(new Set<string>());
  useEffect(() => {
    if (!active || runningKey === '') return undefined;
    let stopped = false;
    const ids = runningKey.split(',');
    const poll = async (id: string) => {
      const key = JSON.stringify([hostId, id]);
      if (reading.current.has(key)) return;
      reading.current.add(key);
      try {
        const read = await readInstall(id, hostId);
        if (stopped) return;
        if (!('operation' in read)) {
          if (!installReadLost(missedReads.current, key)) return;
          setInstalls((current) =>
            Object.fromEntries(Object.entries(current).filter(([, operation]) => operation.id !== id)),
          );
          void load();
          return;
        }
        missedReads.current.delete(key);
        receiveInstall(read.operation);
      } finally {
        reading.current.delete(key);
      }
    };
    const timer = setInterval(() => {
      for (const id of ids) void poll(id);
    }, INSTALL_POLL_MS);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [active, runningKey, hostId, load, receiveInstall]);

  const entries = useMemo(
    () => catalogEntries({ catalog: layers ?? [], presets, external, setups, installs }),
    [layers, presets, external, setups, installs],
  );

  // Private plugins stay out of `entries`: presets and installs only ever see the curated catalog.
  const withAttention = (entry: PluginEntry): PluginEntry => {
    if (
      catalogError !== undefined ||
      authenticated === undefined ||
      entry.install !== 'installed' ||
      (entry.localPluginId === undefined && entry.inPresets.length === 0)
    )
      return entry;
    const attention = new Set(
      (sources?.panels ?? []).flatMap((panel) => {
        if (pluginPageOf(panel, local.installed, layers, catalog?.packageTiers) !== entry.id) return [];
        return (panel.groups ?? []).flatMap(({ signInProvider }) =>
          signInProvider && !authenticated.has(providerTarget(signInProvider)) ? [signInProvider] : [],
        );
      }),
    ).size;
    return attention === 0 ? entry : { ...entry, attention };
  };
  const privateEntries = localEntries(local, layers, catalog?.packageTiers).map(withAttention);

  /** Installs when needed and joins `preset` ('' is the default), all on the computer. */
  const join = async (entry: PluginEntry, preset: string) => {
    if (workspace || catalogError || presets === undefined || entry.localPluginId !== undefined) return;
    setStartErrors(({ [entry.id]: _cleared, ...rest }) => rest);
    const started = await startInstall(
      {
        layer: entry.id,
        scope: 'host',
        name: preset,
        expectedHash: preset === '' ? (presets.defaultHash ?? presets.hash) : presets.hash,
      },
      hostId,
    );
    if ('operation' in started) receiveInstall(started.operation);
    else setStartErrors((current) => ({ ...current, [entry.id]: started.error }));
  };

  /** One preset write; a stale token reloads the presets and says so. */
  const edit = async (
    operation: Parameters<typeof editPreset>[0],
    request: { name: string; description?: string; layers?: string[] },
  ): Promise<Edit> => {
    if (workspace)
      return { ok: false, error: t('native.marketplace.workspacePresets', 'Edit workspace presets on the web.') };
    if (presets === undefined)
      return { ok: false, error: t('native.marketplace.presetsLoading', 'Presets are still loading.') };
    const written = await editPreset(
      operation,
      { description: '', ...request, scope: 'host', expectedHash: presets.hash },
      hostId,
    );
    if ('presets' in written) {
      setPresets(written.presets);
      setConflict(false);
      return { ok: true };
    }
    if (written.error.includes('changed since')) {
      setConflict(true);
      void load();
    }
    return { ok: false, error: written.error };
  };

  /** Removes the plugin from presets one at a time, each write carrying the token the last returned. */
  const leave = async (layer: string, names: readonly string[]) => {
    if (workspace || catalogError || layer.startsWith('local:')) return;
    let view = presets;
    for (const name of names) {
      if (view === undefined) return;
      const written = await editPreset('remove-layer', { scope: 'host', name, layer, expectedHash: view.hash }, hostId);
      if (!('presets' in written)) {
        setError(written.error);
        void load();
        return;
      }
      view = written.presets;
      setPresets(view);
    }
  };

  return {
    scope,
    status:
      layers === undefined
        ? catalogError === undefined
          ? ('loading' as const)
          : ('error' as const)
        : ('ready' as const),
    error: catalogError ?? error,
    offline: catalogError !== undefined,
    builtIns,
    local,
    entries: entries.map(withAttention),
    packageTiers: catalog?.packageTiers,
    /** Plugins this computer's registry lists for the phone; they have no install or preset actions. */
    localEntries: privateEntries,
    layers: layers ?? [],
    presets,
    summaries: presetSummaries(presets),
    destination: destinationOf(presets, scope),
    installs,
    startErrors,
    setupDetails,
    onboardingFor: (layerId: string) => onboardingByLayer[layerId],
    recheckSetup,
    conflict,
    justTurnedOn: justTurnedOn === undefined ? undefined : entries.find((entry) => entry.id === justTurnedOn),
    clearJustTurnedOn: () => setJustTurnedOn(undefined),
    reload: load,
    join,
    leave,
    create: (name: string) => edit('create', { name, description: '', layers: [] }),
    remove: (name: string) => edit('delete', { name }),
    makeDefault: (name: string) => edit('default', { name }),
  };
}

export type PluginMarketplace = ReturnType<typeof usePluginMarketplace>;

const catalogKey = (hostId?: string) => `settings:${hostId ?? ''}:catalog`;

function useCatalogRequest(hostId?: string, enabled = true) {
  return useCachedRequest(enabled ? catalogKey(hostId) : undefined, async () => {
    const answer = await readCatalog(hostId);
    if ('error' in answer) throw new Error(answer.error);
    return answer;
  });
}

/** A successful catalog is shared by Settings, Plugins and Presets on the same computer. */
export function useSettingsCatalog(hostId?: string, enabled = true): NativeCatalog | undefined {
  const { data, reload } = useCatalogRequest(hostId, enabled);
  useEffect(() => {
    if (enabled && cachedData(catalogKey(hostId)) === undefined) void reload();
  }, [hostId, enabled, reload]);
  return data;
}
