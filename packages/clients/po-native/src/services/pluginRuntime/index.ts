import { diffPluginFingerprints } from '@agimon-ai/po-contract/webCompositions';
import {
  type LocaleCatalog,
  type WebPluginDefinition,
  type WebPluginMount,
  type WebPluginRuntime,
} from '@agimon-ai/po-core/web';
import componentsVi from '@agimon-ai/po-native-components/locales/vi.json';
import componentsZh from '@agimon-ai/po-native-components/locales/zh-CN.json';
import dashboardVi from '@agimon-ai/po-native-dashboard/locales/vi.json';
import dashboardZh from '@agimon-ai/po-native-dashboard/locales/zh-CN.json';
import {
  bindSessionWebWorkspace,
  dispatchChannelFrame,
  installHostWebPlugins,
  installSessionWebPlugins,
  installWorkspaceWebPlugins,
  pluginsAtScope,
  removeSessionWebPlugins,
  removeWorkspaceWebPlugins,
  startPluginDefinitions,
  webPluginRegistryForHost,
} from '@agimon-ai/po-web-dashboard/core';
import { Clock, Console, Deferred, Effect, Exit, type Fiber, Record as EffectRecord, Result, Schema } from 'effect';

import nativeVi from '../../../locales/vi.json';
import nativeZh from '../../../locales/zh-CN.json';
import type { BundleCache, LoadedBundle, RemoteComposition } from '../bundleCache';
import { evaluateComposition, type HostModules } from '../compositionLoader';
import { recordNativeLog } from '../logExport';
import { clearCached } from '../requestCache';

const nativeCatalogs: Readonly<Record<string, LocaleCatalog>> = {
  vi: { ...nativeVi, ...componentsVi, ...dashboardVi },
  'zh-CN': { ...nativeZh, ...componentsZh, ...dashboardZh },
};
/** What the host says a mount should run. */
export interface NativeCompositionDescriptor {
  /** Local mount policy, never supplied by a remote manifest. */
  sidebarOnly?: boolean;
  id: string;
  revision: number;
  /** `[pluginId, modulePath]` for each plugin module of the mount, in build order. */
  pluginEntries: readonly (readonly [string, string])[];
  /** Plugin ids the mount admits, in build order. Undefined admits every exported plugin. */
  plugins?: readonly string[];
  /** Host-owned UI exports, signed in the same manifest as the plugins. */
  uiEntry?: string;
  localeCatalogs?: Readonly<Record<string, LocaleCatalog>>;
  /** Per-plugin module fingerprints keyed by pluginId; absent on legacy hosts. */
  pluginFingerprints?: Readonly<Record<string, string>>;
}

export type PluginCompatibilityReason = 'app-too-old' | 'plugin-too-old' | 'missing-capability';

export interface PluginCompatibility {
  hostId?: string;
  pluginId: string;
  module: string;
  export: string | null;
  reason?: PluginCompatibilityReason;
  requiredRange?: string;
  hostVersion?: string;
}

export interface PluginRuntimeOptions {
  hostId?: string;
  cache: BundleCache;
  hostModules: HostModules;
  runtime: WebPluginRuntime;
  /** Downloads one plugin module and the signed manifest over the sealed channel. */
  fetchComposition(
    descriptor: NativeCompositionDescriptor,
    entryPath: string,
    mount?: WebPluginMount,
  ): Promise<RemoteComposition>;
  onCompatibility?: (issues: readonly PluginCompatibility[]) => void;
  /** Plugin ids the app ships itself. A host's copy is never downloaded or run. */
  bundled?: ReadonlySet<string>;
}

interface LoadedMount {
  mount: WebPluginMount;
  key: string;
  stop: () => void;
  started: Map<string, { definition: WebPluginDefinition; stop: () => void }>;
  descriptor: NativeCompositionDescriptor;
  modules: PluginModule[];
  complete: boolean;
  definitions: readonly WebPluginDefinition[];
}

interface PluginModule {
  pluginId: string;
  id: string;
  revision: number;
  path: string;
  bundle: LoadedBundle;
}

interface UiGeneration {
  key: string;
  revision: number;
  modules: HostModules;
  complete: boolean;
  issue?: PluginCompatibility;
}

function compatibilityReason(value: unknown): PluginCompatibilityReason | undefined {
  if (value === 'app-too-old' || value === 'plugin-too-old' || value === 'missing-capability') return value;
  return undefined;
}

function compatibilityOf(error: unknown, pluginId: string, hostId?: string): PluginCompatibility | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const value = error as Record<string, unknown>;
  if (
    value.code !== 'PO_INCOMPATIBLE' ||
    typeof value.module !== 'string' ||
    (value.export !== null && typeof value.export !== 'string')
  )
    return undefined;
  const reason = compatibilityReason(value.reason);
  const requiredRange = typeof value.requiredRange === 'string' ? value.requiredRange : undefined;
  const hostVersion = typeof value.hostVersion === 'string' ? value.hostVersion : undefined;
  return {
    hostId,
    pluginId,
    module: value.module,
    export: value.export,
    ...(reason === undefined ? {} : { reason }),
    ...(requiredRange === undefined ? {} : { requiredRange }),
    ...(hostVersion === undefined ? {} : { hostVersion }),
  };
}

const MOUNT_TRACE_WINDOW_MS = 10_000;

/**
 * Mount and reuse counts for the exported native log: one `plugin.mounts` record per window that had
 * activity. Counts only, so no workspace, session or plugin id leaves the phone.
 */
function createMountTrace(hostId: string | undefined) {
  const empty = () => ({
    /** Mounts installed with a new set of definitions. */
    mounts: 0,
    /** Mounts whose definitions were all unchanged, so only their descriptor moved. */
    in_place_mounts: 0,
    /** Mount requests for a descriptor that already runs. */
    noop_mounts: 0,
    modules_loaded: 0,
    modules_reused: 0,
    plugins_started: 0,
    plugins_retained: 0,
  });
  let counts = empty();
  let windowStart = 0;
  let timer: Fiber.Fiber<void> | undefined;
  const flush = () => {
    if (timer === undefined) return;
    timer.interruptUnsafe();
    timer = undefined;
    const window = { ...counts, window_ms: Clock.Clock.defaultValue().currentTimeMillisUnsafe() - windowStart };
    counts = empty();
    recordNativeLog('info', 'plugin.mounts', undefined, window, hostId);
  };
  return {
    count(name: keyof typeof counts, by = 1): void {
      if (by === 0) return;
      counts[name] += by;
      if (timer !== undefined) return;
      windowStart = Clock.Clock.defaultValue().currentTimeMillisUnsafe();
      timer = Effect.sleep(MOUNT_TRACE_WINDOW_MS).pipe(Effect.map(flush), Effect.runFork);
    },
    flush,
  };
}

function mountKey(mount: WebPluginMount): string {
  if (mount.scope === 'host') return 'host';
  if (mount.scope === 'workspace') return `workspace:${mount.workspaceId}`;
  return `session:${mount.sessionId}`;
}

const encodeJson = Schema.encodeResult(Schema.fromJsonString(Schema.Unknown));
const descriptorJson = (value: unknown): string => Result.getOrThrow(encodeJson(value));
function descriptorKey(descriptor: NativeCompositionDescriptor, mount: WebPluginMount): string {
  return descriptorJson([
    mount.scope === 'session' ? mount.workspaceId : null,
    descriptor.id,
    descriptor.sidebarOnly === true,
    descriptor.revision,
    descriptor.uiEntry,
    descriptor.pluginEntries,
    descriptor.plugins,
    descriptor.localeCatalogs,
  ]);
}

/**
 * Each plugin module of a descriptor, verified through the cache. A module that cannot be fetched or
 * verified is named in a warning and left out, so one bad plugin never blocks the others. When every
 * module fails the first error is thrown, so the mount is retried like any failed load.
 */
async function loadPluginModules(
  options: PluginRuntimeOptions,
  descriptor: NativeCompositionDescriptor,
  mount: WebPluginMount,
  trace: ReturnType<typeof createMountTrace>,
  existingModules?: readonly PluginModule[],
  /** Plugins whose slot fingerprint did not change: their loaded module carries over to the new revision. */
  unchanged?: ReadonlySet<string>,
): Promise<{ modules: PluginModule[]; complete: boolean; errors: readonly unknown[] }> {
  const errors: unknown[] = [];
  const admitted = descriptor.plugins === undefined ? undefined : new Set(descriptor.plugins);
  const loaded = await Promise.all(
    descriptor.pluginEntries
      .filter(([pluginId]) => !options.bundled?.has(pluginId) && (admitted === undefined || admitted.has(pluginId)))
      .map(async ([pluginId, entryPath]) => {
        const reused = existingModules?.find(
          (m) =>
            m.pluginId === pluginId &&
            m.id === descriptor.id &&
            (m.revision === descriptor.revision || unchanged?.has(pluginId) === true) &&
            m.path === entryPath,
        );
        // A slot whose fingerprint is unchanged keeps its verified module under the new revision, so it is not
        // refetched or re-evaluated and its sibling slots' refresh never remounts it from scratch.
        if (reused) {
          trace.count('modules_reused');
          return [reused.revision === descriptor.revision ? reused : { ...reused, revision: descriptor.revision }];
        }
        try {
          const bundle = await options.cache.load(descriptor.id, descriptor.revision, entryPath, () =>
            options.fetchComposition(descriptor, entryPath, mount),
          );
          trace.count('modules_loaded');
          return [{ pluginId, id: descriptor.id, revision: descriptor.revision, path: entryPath, bundle }];
        } catch (error) {
          Console.Console.defaultValue().warn(`native plugin '${pluginId}' could not be loaded`, error);
          errors.push(error);
          return [];
        }
      }),
  );
  const modules = loaded.flat();
  if (modules.length === 0 && errors.length > 0)
    throw errors[0] instanceof Error ? errors[0] : new Error(String(errors[0]), { cause: errors[0] });
  return { modules, complete: errors.length === 0, errors };
}

/** Evaluates each verified module for its `nativePlugin`; one that throws or exports none is left out. */
function exportedPlugins(
  modules: readonly PluginModule[],
  hostModules: HostModules,
  onFailure: (pluginId: string, error: unknown, evaluated: boolean) => void,
  evaluate: typeof evaluateComposition,
): WebPluginDefinition[] {
  return modules.flatMap(({ pluginId, bundle }) => {
    let evaluated = false;
    try {
      const exports = evaluate(bundle.source, hostModules) as { nativePlugin?: unknown } | null;
      evaluated = true;
      const plugin = typeof exports === 'object' && exports !== null ? exports.nativePlugin : undefined;
      if (typeof plugin !== 'object' || plugin === null) throw new Error('The module exported no nativePlugin.');
      if ('global' in plugin) throw new Error("The 'global' scope was renamed to 'host'. Update this client.");
      const exportedId = (plugin as { id?: unknown }).id;
      if (typeof exportedId !== 'string' || exportedId !== pluginId)
        throw new Error(`Native plugin module for '${pluginId}' exported mismatched id '${String(exportedId)}'.`);
      return [plugin as WebPluginDefinition];
    } catch (error) {
      Console.Console.defaultValue().warn(`native plugin '${pluginId}' failed to load`, error);
      onFailure(pluginId, error, evaluated);
      return [];
    }
  });
}

/** Filters exported definitions to the ids the mount descriptor admits, keeping build order. */
export function admittedPlugins(
  definitions: readonly WebPluginDefinition[],
  pluginIds: readonly string[] | undefined,
): readonly WebPluginDefinition[] {
  if (pluginIds === undefined) return definitions;
  const admitted = new Set(pluginIds);
  return definitions.filter((definition) => admitted.has(definition.id));
}

// Stable host capabilities retain module identity when only the network runtime is replaced.
const evaluations = new WeakMap<HostModules, Map<string | undefined, Map<string, unknown>>>();
const uiModules = new WeakMap<object, HostModules>();

/** Per-mount verified load, install and start. A newer load for a mount makes older ones stale. */
export function createPluginRuntime(options: PluginRuntimeOptions) {
  const registry =
    options.hostId === undefined
      ? {
          bindSessionWebWorkspace,
          dispatchChannelFrame,
          installHostWebPlugins,
          installSessionWebPlugins,
          installWorkspaceWebPlugins,
          removeSessionWebPlugins,
          removeWorkspaceWebPlugins,
          startPluginDefinitions,
        }
      : webPluginRegistryForHost(options.hostId);
  const trace = createMountTrace(options.hostId);
  const loaded = new Map<string, LoadedMount>();
  const inheritedSessions = new Set<string>();
  const epochs = new Map<string, number>();
  const pending = new Map<string, { key: string; bundle: ReturnType<typeof loadPluginModules> }>();
  let pendingUiLoad:
    | { key: string; uiEpoch: number; runtimeEpoch: number; promise: Promise<UiGeneration | undefined> }
    | undefined;
  let pendingHostUiAdoption: { promise: Promise<void>; release: () => void } | undefined;
  const issuesByMount = new Map<string, PluginCompatibility[]>();
  let activeUi: UiGeneration | undefined;
  let runtimeEpoch = 0;
  let uiEpoch = 0;
  const uiKey = (descriptor: NativeCompositionDescriptor) =>
    `${descriptor.id}:${String(descriptor.revision)}:${descriptor.uiEntry ?? ''}`;
  const releaseHostUiBarrier = () => {
    const barrier = pendingHostUiAdoption;
    pendingHostUiAdoption = undefined;
    barrier?.release();
  };
  const armHostUiBarrier = () => {
    releaseHostUiBarrier();
    const deferred = Deferred.makeUnsafe<void>();
    const barrier = {
      promise: deferred.pipe(Deferred.await, Effect.runPromise),
      release: () => {
        Deferred.doneUnsafe(deferred, Exit.void);
      },
    };
    pendingHostUiAdoption = barrier;
    return barrier;
  };
  // A plugin owns one context/store instance across its host, workspace and session mounts.
  const evaluate: typeof evaluateComposition = (source, modules) => {
    let hosts = evaluations.get(modules);
    if (!hosts) evaluations.set(modules, (hosts = new Map()));
    let cached = hosts.get(options.hostId);
    if (!cached) hosts.set(options.hostId, (cached = new Map()));
    if (cached.has(source)) return cached.get(source);
    const exports = evaluateComposition(source, modules);
    cached.set(source, exports);
    return exports;
  };
  const reportCompatibility = () =>
    options.onCompatibility?.([...(activeUi?.issue ? [activeUi.issue] : []), ...[...issuesByMount.values()].flat()]);

  const uiFor = (descriptor: NativeCompositionDescriptor): Promise<UiGeneration | undefined> | undefined => {
    if (descriptor.uiEntry === undefined) return undefined;
    const key = uiKey(descriptor);
    if (
      pendingUiLoad &&
      pendingUiLoad.key === key &&
      pendingUiLoad.runtimeEpoch === runtimeEpoch &&
      pendingUiLoad.uiEpoch === uiEpoch
    ) {
      return pendingUiLoad.promise;
    }
    if (pendingUiLoad && pendingUiLoad.key !== key) {
      uiEpoch += 1;
      pendingUiLoad = undefined;
    }
    if (activeUi && descriptor.revision < activeUi.revision) return Promise.resolve(activeUi);
    const myUiEpoch = uiEpoch;
    const myRuntimeEpoch = runtimeEpoch;
    const entry: NonNullable<typeof pendingUiLoad> = {
      key,
      uiEpoch: myUiEpoch,
      runtimeEpoch: myRuntimeEpoch,
      promise: Promise.resolve(undefined),
    };
    entry.promise = (async () => {
      try {
        const bundle = await options.cache.load(descriptor.id, descriptor.revision, descriptor.uiEntry!, () =>
          options.fetchComposition(descriptor, descriptor.uiEntry!),
        );
        if (myRuntimeEpoch !== runtimeEpoch || myUiEpoch !== uiEpoch) return undefined;
        const exports = evaluate(bundle.source, options.hostModules);
        if (typeof exports !== 'object' || exports === null)
          throw new Error('The native UI module exported no object.');
        let modules = uiModules.get(exports);
        if (!modules) {
          modules = Object.freeze(
            Object.assign(Object.create(null) as Record<string, unknown>, options.hostModules, {
              '@agimon-ai/po-native-components': exports,
            }),
          );
          uiModules.set(exports, modules);
        }
        return { key, revision: descriptor.revision, modules, complete: true };
      } catch (error) {
        if (myRuntimeEpoch !== runtimeEpoch || myUiEpoch !== uiEpoch) return undefined;
        Console.Console.defaultValue().warn('Native UI module unavailable; using embedded UI:', error);
        const issue = compatibilityOf(error, 'native-ui', options.hostId);
        // An incompatible native API cannot recover until an update; network errors may retry.
        if (!issue && pendingUiLoad === entry) pendingUiLoad = undefined;
        return {
          key: `${key}:embedded`,
          revision: descriptor.revision,
          modules: options.hostModules,
          complete: issue !== undefined,
          issue,
        };
      }
    })();
    pendingUiLoad = entry;
    return entry.promise;
  };

  const disposeStarted = (started: Map<string, { definition: WebPluginDefinition; stop: () => void }>) => {
    const errors: unknown[] = [];
    for (const item of [...started.values()].reverse()) {
      try {
        item.stop();
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length === 1) throw errors[0] instanceof Error ? errors[0] : new Error(String(errors[0]));
    if (errors.length > 1) throw new AggregateError(errors, 'Native plugin disposers failed.');
  };

  const invalidate = (lostHost = false) => {
    const id = options.hostId ?? '';
    clearCached(lostHost ? `settings:${id}:` : `settings:${id}:catalog`);
    if (lostHost) clearCached(`appearance:${id}:`);
  };

  const stopMount = (owner: string, preserveHost = false) => {
    const entry = loaded.get(owner);
    if (entry === undefined) return;
    loaded.delete(owner);
    try {
      entry.stop();
    } finally {
      if (entry.mount.scope === 'host') {
        if (!preserveHost) registry.installHostWebPlugins([]);
      } else if (entry.mount.scope === 'workspace') registry.removeWorkspaceWebPlugins(entry.mount.workspaceId);
      else registry.removeSessionWebPlugins(entry.mount.sessionId);
    }
  };

  // A UI context change stages every affected mount before any can publish.
  const stageMount = (
    mount: WebPluginMount,
    descriptor: NativeCompositionDescriptor,
    modules: PluginModule[],
    complete: boolean,
    ui: UiGeneration | undefined,
    generation: {
      subscribe: Array<() => void>;
      publish: Array<() => void>;
      rollback: Array<() => void>;
      commit: Array<() => void>;
      stale: Array<() => boolean>;
    },
    evaluationErrors: unknown[] = [],
  ) => {
    const owner = mountKey(mount);
    const ownerEpoch = epochs.get(owner);
    generation.stale.push(() => ownerEpoch !== epochs.get(owner));
    const issues: PluginCompatibility[] = [];
    // Admission before evaluation: filter modules against descriptor.plugins BEFORE evaluate().
    const admittedSet = descriptor.plugins === undefined ? undefined : new Set(descriptor.plugins);
    const filteredModules = admittedSet === undefined ? modules : modules.filter((m) => admittedSet.has(m.pluginId));
    const admitted = admittedPlugins(
      exportedPlugins(
        filteredModules,
        ui?.modules ?? options.hostModules,
        (pluginId, error, evaluated) => {
          const issue = compatibilityOf(error, pluginId, options.hostId);
          if (issue) issues.push(issue);
          // Unlike invalid exports, failed evaluations are not cached and can recover on retry.
          else if (!evaluated) evaluationErrors.push(error);
        },
        evaluate,
      ),
      descriptor.plugins,
    );
    generation.commit.push(() => issuesByMount.set(owner, issues));
    // Match web sidebarContributions: a saved session has no live plugin lifecycle.
    const definitions = descriptor.sidebarOnly
      ? admitted.map(
          ({ id, packageName, activityGroups, activitySections, contextSections, dockFaces, slots, fills }) => ({
            id,
            packageName,
            activityGroups,
            activitySections,
            contextSections,
            dockFaces,
            slots,
            fills,
          }),
        )
      : admitted;
    const plugins = pluginsAtScope(definitions, mount.scope);
    const key = descriptorKey(descriptor, mount);
    const uiReady =
      mount.scope !== 'host' ||
      descriptor.uiEntry === undefined ||
      (ui?.complete === true && ui.key === uiKey(descriptor));
    const loadedKey = complete && uiReady && evaluationErrors.length === 0 ? key : `${key}:partial`;
    const installHostLocales = () => {
      const catalogs = descriptor.localeCatalogs;
      if (catalogs === undefined) registry.installHostWebPlugins(definitions);
      else
        registry.installHostWebPlugins(
          definitions,
          EffectRecord.map(catalogs, (messages, tag) => ({ ...messages, ...nativeCatalogs[tag] })),
        );
    };
    const previous = loaded.get(owner);
    const sameMount =
      previous !== undefined &&
      (mount.scope !== 'session' ||
        (previous.mount.scope === 'session' && previous.mount.workspaceId === mount.workspaceId));

    if (
      sameMount &&
      previous.definitions.length === definitions.length &&
      previous.definitions.every((definition, index) => definition === definitions[index])
    ) {
      generation.commit.push(() => {
        if (
          mount.scope === 'host' &&
          descriptorJson([previous.descriptor.localeCatalogs]) !== descriptorJson([descriptor.localeCatalogs])
        ) {
          installHostLocales();
        }
        if (previous.key !== loadedKey) invalidate();
        Object.assign(previous, { descriptor, modules: filteredModules, complete, key: loadedKey });
        trace.count('in_place_mounts');
        trace.count('plugins_retained', previous.started.size);
      });
      return;
    }

    const defById = new Map(definitions.map((d) => [d.id, d]));

    const started: LoadedMount['started'] = new Map();
    const staged: LoadedMount['started'] = new Map();
    generation.rollback.push(() => disposeStarted(staged));
    for (const plugin of descriptor.sidebarOnly ? [] : plugins) {
      const definition = defById.get(plugin.id) ?? plugin;
      const retained = sameMount ? previous.started.get(plugin.id) : undefined;
      if (retained && retained.definition === definition) {
        started.set(plugin.id, retained);
        continue;
      }
      // Only session lifecycles share the app-owned media capabilities with slots.
      const runtime = { ...options.runtime, mount };
      if (mount.scope !== 'session') {
        delete runtime.nativeAudio;
        delete runtime.nativeRealtime;
        delete runtime.runNativeVoice;
      }
      const stop = registry.startPluginDefinitions([plugin], runtime, undefined, generation);
      const item = { definition, stop };
      staged.set(plugin.id, item);
      started.set(plugin.id, item);
    }
    generation.commit.push(() => {
      loaded.set(owner, {
        mount,
        descriptor,
        modules: filteredModules,
        complete,
        definitions,
        key: loadedKey,
        started,
        stop: () => disposeStarted(started),
      });
      trace.count('mounts');
      trace.count('plugins_started', staged.size);
      trace.count('plugins_retained', started.size - staged.size);
      if (mount.scope === 'host') installHostLocales();
      else if (mount.scope === 'workspace') registry.installWorkspaceWebPlugins(mount.workspaceId, definitions);
      else {
        inheritedSessions.delete(mount.sessionId);
        registry.bindSessionWebWorkspace(mount.sessionId, mount.workspaceId);
        registry.installSessionWebPlugins(mount.sessionId, plugins);
      }
      if (previous) {
        invalidate();
        const retired = new Map([...previous.started].filter(([id, item]) => started.get(id) !== item));
        try {
          disposeStarted(retired);
        } catch (error) {
          Console.Console.defaultValue().warn('Native plugin teardown failed:', error);
        }
      }
    });
  };

  const installMount = (
    mount: WebPluginMount,
    descriptor: NativeCompositionDescriptor,
    modules: PluginModule[],
    complete: boolean,
    ui = activeUi,
    remounting = isRemounting,
  ) => {
    const generation: Parameters<typeof stageMount>[5] = {
      subscribe: [],
      publish: [],
      rollback: [],
      commit: [],
      stale: [],
    };
    const evaluationErrors: unknown[] = [];
    const epoch = runtimeEpoch;
    const rollback = () => {
      for (const dispose of generation.rollback.reverse()) {
        try {
          dispose();
        } catch (error) {
          Console.Console.defaultValue().warn('Native plugin rollback failed:', error);
        }
      }
    };
    try {
      stageMount(mount, descriptor, modules, complete, ui, generation, evaluationErrors);
      if (ui?.modules !== activeUi?.modules && !remounting) {
        for (const [owner, entry] of loaded) {
          if (owner !== mountKey(mount))
            stageMount(entry.mount, entry.descriptor, entry.modules, entry.complete, ui, generation);
        }
      }
      for (const subscribe of generation.subscribe) subscribe();
    } catch (error) {
      rollback();
      throw error;
    }
    if (epoch !== runtimeEpoch || generation.stale.some((stale) => stale())) {
      rollback();
      return [];
    }
    if (ui?.modules !== activeUi?.modules && remounting) {
      for (const owner of Array.from(loaded.keys())) if (owner !== mountKey(mount)) stopMount(owner);
    }
    activeUi = ui;
    for (const publish of generation.publish) publish();
    generation.subscribe.length = generation.publish.length = 0;
    for (const commit of generation.commit) commit();
    reportCompatibility();
    return evaluationErrors;
  };

  const narrowLoadedInPlace = (
    mount: WebPluginMount,
    pluginEntries: readonly (readonly [string, string])[],
    admittedIds?: readonly string[],
  ) => {
    const owner = mountKey(mount);
    const previous = loaded.get(owner);
    if (!previous) return;
    const admittedSet = admittedIds === undefined ? undefined : new Set(admittedIds);
    const allowedPairs = new Set(
      pluginEntries
        .filter(([pluginId]) => admittedSet === undefined || admittedSet.has(pluginId))
        .map(([pluginId, path]) => `${pluginId}\0${path}`),
    );
    const remaining = previous.modules.filter((m) => allowedPairs.has(`${m.pluginId}\0${m.path}`));
    if (remaining.length === previous.modules.length) return;
    if (mount.scope === 'host') invalidate(true);
    const nextDescriptor: NativeCompositionDescriptor = {
      ...previous.descriptor,
      pluginEntries: remaining.map((m) => [m.pluginId, m.path] as [string, string]),
      plugins: remaining.map((m) => m.pluginId),
    };
    installMount(mount, nextDescriptor, remaining, false);
  };

  const fenceMount = (mount: WebPluginMount) => {
    const owner = mountKey(mount);
    epochs.set(owner, (epochs.get(owner) ?? 0) + 1);
    pending.delete(owner);
    if (mount.scope === 'host') {
      uiEpoch += 1;
      pendingUiLoad = undefined;
      releaseHostUiBarrier();
    }
  };

  let isRemounting = false;
  const fenceAll = (remounting = false) => {
    isRemounting = remounting;
    runtimeEpoch += 1;
    uiEpoch += 1;
    pending.clear();
    pendingUiLoad = undefined;
    releaseHostUiBarrier();
  };

  const unmountMount = (mount: WebPluginMount, unmountOptions?: { preserveInherited?: boolean }): void => {
    fenceMount(mount);
    if (mount.scope === 'host') activeUi = undefined;
    invalidate(mount.scope === 'host');
    const owner = mountKey(mount);
    if (unmountOptions?.preserveInherited && mount.scope === 'session') {
      const entry = loaded.get(owner);
      loaded.delete(owner);
      if (entry) {
        try {
          entry.stop();
        } catch (error) {
          Console.Console.defaultValue().warn('Native plugin teardown failed:', error);
        }
      }
      issuesByMount.delete(owner);
      registry.bindSessionWebWorkspace(mount.sessionId, mount.workspaceId);
      registry.installSessionWebPlugins(mount.sessionId, []);
      inheritedSessions.add(mount.sessionId);
      reportCompatibility();
      return;
    }
    const hadLoaded = loaded.has(owner);
    stopMount(owner);
    if (mount.scope === 'session' && inheritedSessions.delete(mount.sessionId) && !hadLoaded)
      registry.removeSessionWebPlugins(mount.sessionId);
    issuesByMount.delete(owner);
    reportCompatibility();
  };

  return {
    /** True when this mount already runs exactly this descriptor, so a repeat mount is a no-op. */
    mounted(mount: WebPluginMount, descriptor: NativeCompositionDescriptor): boolean {
      return loaded.get(mountKey(mount))?.key === descriptorKey(descriptor, mount);
    },
    activeUiRevision(): number | undefined {
      return activeUi?.revision;
    },
    fence: fenceMount,
    fenceAll,
    narrow(
      mount: WebPluginMount,
      pluginEntries: readonly (readonly [string, string])[],
      admittedIds?: readonly string[],
    ): void {
      fenceMount(mount);
      narrowLoadedInPlace(mount, pluginEntries, admittedIds);
    },
    async mount(
      mount: WebPluginMount,
      descriptor: NativeCompositionDescriptor,
      mountOptions?: { remounting?: boolean },
    ): Promise<{ complete: boolean; errors: readonly unknown[] }> {
      const owner = mountKey(mount);
      const key = descriptorKey(descriptor, mount);
      const alreadyMounted = loaded.get(owner)?.key === key;
      // A rollback or a host without a UI entry bypasses uiFor, but still supersedes its import.
      if (mount.scope === 'host' && pendingHostUiAdoption && (alreadyMounted || descriptor.uiEntry === undefined))
        fenceMount(mount);
      const ownerEpoch = (epochs.get(owner) ?? 0) + 1;
      epochs.set(owner, ownerEpoch);
      const epoch = runtimeEpoch;
      const stale = () => epoch !== runtimeEpoch || ownerEpoch !== epochs.get(owner);
      if (alreadyMounted) {
        trace.count('noop_mounts');
        return { complete: true, errors: [] };
      }
      narrowLoadedInPlace(mount, descriptor.pluginEntries, descriptor.plugins);
      let load = pending.get(owner);
      if (load?.key !== key) {
        const previous = loaded.get(owner);
        // Per-slot refresh: with fingerprints on both sides, only changed, added or removed plugins load anew.
        const diff =
          previous === undefined || previous.descriptor.uiEntry !== descriptor.uiEntry
            ? undefined
            : diffPluginFingerprints(
                previous.descriptor.pluginFingerprints,
                previous.descriptor.pluginEntries.map(([pluginId]) => pluginId),
                descriptor.pluginFingerprints,
                descriptor.pluginEntries.map(([pluginId]) => pluginId),
              );
        load = {
          key,
          bundle: loadPluginModules(
            options,
            descriptor,
            mount,
            trace,
            previous?.modules,
            diff === undefined ? undefined : new Set(diff.unchanged),
          ),
        };
        pending.set(owner, load);
      }

      const bundlePromise = load.bundle.finally(() => {
        if (pending.get(owner) === load) pending.delete(owner);
      });

      if (mount.scope === 'host' && descriptor.uiEntry !== undefined) {
        const barrier = armHostUiBarrier();
        try {
          const [{ modules, complete, errors }, ui] = await Promise.all([bundlePromise, uiFor(descriptor)]);
          if (stale()) return { complete: true, errors: [] };
          const failures = installMount(mount, descriptor, modules, complete, ui, mountOptions?.remounting);
          return { complete: complete && failures.length === 0, errors: [...errors, ...failures] };
        } catch (error) {
          // Promise.all may reject while the UI download is still outstanding.
          if (!stale()) fenceMount(mount);
          throw error;
        } finally {
          if (pendingHostUiAdoption === barrier) releaseHostUiBarrier();
        }
      }

      const { modules, complete, errors } = await bundlePromise;
      while (pendingHostUiAdoption) {
        const barrier = pendingHostUiAdoption;
        await barrier.promise;
        if (stale()) return { complete: true, errors: [] };
      }
      if (stale()) return { complete: true, errors: [] };
      const failures = installMount(mount, descriptor, modules, complete);
      return { complete: complete && failures.length === 0, errors: [...errors, ...failures] };
    },
    unmount: unmountMount,
    /** Routes a hub frame to plugin channels. Returns true when a channel consumed it. */
    dispatch(frame: Record<string, unknown>): boolean {
      return registry.dispatchChannelFrame(frame);
    },
    stop(preserveHost = false): void {
      trace.flush();
      fenceAll();
      invalidate(!preserveHost);
      activeUi = undefined;
      issuesByMount.clear();
      reportCompatibility();
      const errors: unknown[] = [];
      for (const owner of Array.from(loaded.keys())) {
        try {
          stopMount(owner, preserveHost);
        } catch (error) {
          errors.push(error);
        }
      }
      for (const sessionId of Array.from(inheritedSessions)) {
        inheritedSessions.delete(sessionId);
        try {
          registry.removeSessionWebPlugins(sessionId);
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length > 0) throw new AggregateError(errors, 'Native plugin mounts failed to stop.');
    },
  };
}

export type PluginRuntime = ReturnType<typeof createPluginRuntime>;
