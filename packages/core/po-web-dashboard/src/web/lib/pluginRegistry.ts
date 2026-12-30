import type {
  ActivityGroupContribution,
  ContextActionContribution,
  DashboardTileData,
  DockFaceContribution,
  FileLinkSource,
  LeaderBindingContribution,
  ModeContribution,
  OnboardingContribution,
  PaletteCommandContribution,
  RepositorySettingsPanelContribution,
  SettingsPanelContribution,
  SettingsSectionContribution,
  SelectionAxisContribution,
  SessionChannelContribution,
  SlotDeclaration,
  SlotFillContribution,
  SurfaceContribution,
  TabContribution,
  ToolRendererContribution,
  UserMessageActionContribution,
  WebPluginDefinition,
  WebPluginMount,
  WebPluginRuntime,
  WebPluginSlotProps,
} from '@agimon-ai/po-core/web';
import {
  activityGroupSlot,
  HOST_SLOTS,
  parseHomeContribution,
  parseOnboarding,
  registerLocaleCatalog,
  type LocaleCatalog,
  t,
  type HomeContribution,
} from '@agimon-ai/po-core/web';

import { dashboardLogger } from './dashboardLogger';
export { activityGroupSlot, HOST_SLOTS } from '@agimon-ai/po-core/web';
import type { ComponentType, ReactNode } from 'react';

import { homeAppEntries } from './homeApps';
import { defaultHostId, qualifyHostId, splitHostId } from './hostIdentity';
import { leaderConflicts } from './leaderTree';
import { collectPluginLocales, type InstalledPluginLocale } from './pluginLocales';
import { mergeScopedPlugins, pluginsAtScope } from './pluginScopes';
import { collectPluginThemes, type InstalledPluginTheme } from './pluginThemes';
import { isSelfHostShell } from './selfHostShell';
import {
  collectNativeTemplates,
  collectWebTemplates,
  type NativeTemplateCatalog,
  type WebTemplateCatalog,
} from './templateCatalog';
import { noteStoreUpdate } from './uiTrace';

/**
 * The installed plugin set.
 *
 * Plain module state rather than a reactive store: the generated plugin list
 * is installed once at startup, before the first render, so every read during
 * render is stable. Install runs in two phases. The first collects every
 * plugin's contributions in the generated order, which is (registrationOrder,
 * pluginId); the second resolves every relation between plugins by name, so
 * a plugin may fill a slot whichever of the two installs first.
 *
 * Plugins are independent and a user may install any of them, so a collision
 * between two plugins never fails the install: a shared name goes to the
 * first plugin (a Leader Space leaf to the later one, as the TUI documents)
 * and the loser is recorded as a diagnostic. Only a malformed contribution
 * inside one plugin throws, because that is a developer error its own tests
 * catch. resetWebPlugins exists for unit tests only.
 */

export type InstallDiagnosticKind =
  | 'duplicate-plugin'
  | 'duplicate-tab'
  | 'duplicate-dock-face'
  | 'duplicate-channel'
  | 'duplicate-tool'
  | 'duplicate-activity-group'
  | 'duplicate-mode'
  | 'duplicate-selection-axis'
  | 'duplicate-palette-command'
  | 'duplicate-settings-section'
  | 'leader-leaf-override'
  | 'leader-group-label'
  | 'orphan-fill'
  | 'rejected-fill'
  | 'rejected-theme'
  | 'duplicate-theme'
  | 'rejected-locale'
  | 'invalid-onboarding'
  | 'invalid-template'
  | 'duplicate-template'
  | 'slot-load-failed'
  | 'render-failed'
  | 'start-failed'
  | 'invalid-plugin';

export interface InstallDiagnostic {
  /** The plugin that lost or misfiled the contribution. */
  pluginId: string;
  kind: InstallDiagnosticKind;
  message: string;
}

/** One placed fill, as the owner's renderSlot and slotData read it. */
export interface ResolvedFill {
  slot: string;
  pluginId: string;
  id: string;
  order: number;
  data?: unknown;
  component?: ComponentType<WebPluginSlotProps>;
}

export interface InstalledDashboardTile extends ResolvedFill {
  data: DashboardTileData;
}

/** Reject malformed tile presentation without executing its body. */
export function parseDashboardTileData(input: unknown): DashboardTileData | null {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return null;
  const data = input as Record<string, unknown>;
  if (data.version !== 1 || typeof data.title !== 'string' || data.title.trim() === '') return null;
  if (data.size !== undefined && !['small', 'wide', 'tall', 'large'].includes(data.size as string)) return null;
  if (data.column !== undefined && data.column !== 'main' && data.column !== 'side') return null;
  if (
    data.icon !== undefined &&
    typeof data.icon !== 'function' &&
    (typeof data.icon !== 'object' || data.icon === null)
  )
    return null;
  if (data.combinesComputers !== undefined && typeof data.combinesComputers !== 'boolean') return null;
  if (data.dataScope !== undefined && data.dataScope !== 'host' && data.dataScope !== 'global') return null;
  if (
    data.surfaces !== undefined &&
    (!Array.isArray(data.surfaces) || data.surfaces.some((surface) => surface !== 'home' && surface !== 'workspace'))
  )
    return null;
  if (data.open !== undefined) {
    if (typeof data.open !== 'object' || data.open === null || Array.isArray(data.open)) return null;
    const open = data.open as Record<string, unknown>;
    if ((open.kind !== 'page' && open.kind !== 'settings') || typeof open.id !== 'string' || open.id.trim() === '')
      return null;
  }
  return input as DashboardTileData;
}

export interface InstalledContextAction extends ContextActionContribution {
  pluginId: string;
}

export interface InstalledUserMessageAction extends UserMessageActionContribution {
  pluginId: string;
}

const SLOT_SEPARATOR = '.';
const DEFAULT_FILL_ORDER = 1000;
const RESERVED_PLUGIN_IDS: ReadonlySet<string> = new Set(Object.values(HOST_SLOTS));

interface RegistryState {
  plugins: WebPluginDefinition[];
  tabs: TabContribution[];
  dockFaces: DockFaceContribution[];
  channels: Map<string, SessionChannelContribution>;
  commands: PaletteCommandContribution[];
  contextActions: InstalledContextAction[];
  userMessageActions: InstalledUserMessageAction[];
  leaderBindings: LeaderBindingContribution[];
  selectionAxes: SelectionAxisContribution[];
  modes: ModeContribution[];
  activityGroups: ActivityGroupContribution[];
  settingsSections: InstalledSettingsSection[];
  onboarding: InstalledOnboarding[];
  settingsPanels: InstalledSettingsPanel[];
  toolRenderers: Map<string, ToolRendererContribution>;
  toolMatchers: ToolRendererContribution[];
  slots: Map<string, SlotDeclaration>;
  fills: Map<string, ResolvedFill[]>;
  fileLinks: FileLinkSource[];
  diagnostics: InstallDiagnostic[];
}

function emptyState(): RegistryState {
  return {
    plugins: [],
    tabs: [],
    dockFaces: [],
    channels: new Map(),
    commands: [],
    contextActions: [],
    userMessageActions: [],
    leaderBindings: [],
    selectionAxes: [],
    modes: [],
    activityGroups: [],
    settingsSections: [],
    onboarding: [],
    settingsPanels: [],
    toolRenderers: new Map(),
    toolMatchers: [],
    slots: new Map(),
    fills: new Map(),
    fileLinks: [],
    diagnostics: [],
  };
}

export interface InstalledRepositorySettingsPanel extends RepositorySettingsPanelContribution {
  pluginId: string;
}
export interface InstalledSettingsSection extends SettingsSectionContribution {
  pluginId: string;
}
export interface InstalledOnboarding extends OnboardingContribution {
  pluginId: string;
  /** The package that ships it, which is how a curated plugin finds its own setup. */
  packageName?: string;
}
export interface InstalledSettingsPanel extends SettingsPanelContribution {
  pluginId: string;
}
export interface InstalledHostPluginProvider {
  pluginId: string;
  provider: ComponentType<{ children?: ReactNode }>;
}

export interface InstalledHomeContribution {
  pluginId: string;
  id: string;
  order: number;
  data: HomeContribution;
  mount: Exclude<WebPluginMount, { scope: 'session' }>;
  /** A web fill may name its icon beside the wire fields; the phone draws none. */
  icon?: DashboardTileData['icon'];
}

/** An independently owned host plugin registry. */
export function createWebPluginRegistry(hostId?: string) {
  let defaultState = emptyState();
  let installingState = defaultState;
  let defaultInstalled = false;
  let providers: readonly InstalledHostPluginProvider[] = [];
  let themes: readonly InstalledPluginTheme[] = [];
  let locales: readonly InstalledPluginLocale[] = [];
  let removeLocales: (() => void)[] = [];
  const sessionStates = new Map<string, RegistryState>();
  const workspaceStates = new Map<string, RegistryState>();
  const sessionPlugins = new Map<string, readonly WebPluginDefinition[]>();
  const sessionWorkspaces = new Map<string, string>();
  let activeWorkspaceId: string | null = null;
  const pendingSessionFrames = new Map<string, Map<string, Record<string, unknown>>>();
  const MAX_PENDING_CHANNEL_TYPES = 64;
  let activeSessionId: string | null = null;
  /** Slots each mount could not load, keyed `host`, `workspace:<id>` or `session:<id>`. */
  const loadDiagnostics = new Map<string, readonly InstallDiagnostic[]>();
  let registryRevision = 0;
  const registryListeners = new Set<() => void>();
  const renderDiagnostics = new Map<string, InstallDiagnostic>();
  /** The definitions each mount last installed, keyed like `loadDiagnostics`, so one slot can be replaced. */
  const mountDefinitions = new Map<string, readonly WebPluginDefinition[]>();
  let hostCatalogs: Readonly<Record<string, LocaleCatalog>> | undefined;

  function activeState(sessionId?: string | null): RegistryState {
    if (sessionId !== undefined && sessionId !== null) {
      const workspaceId = sessionWorkspaces.get(sessionId);
      return (
        sessionStates.get(sessionId) ??
        (workspaceId === undefined ? undefined : workspaceStates.get(workspaceId)) ??
        defaultState
      );
    }
    return (
      (activeSessionId === null ? undefined : sessionStates.get(activeSessionId)) ?? workspaceState() ?? defaultState
    );
  }

  function workspaceState(workspaceId = activeWorkspaceId): RegistryState | undefined {
    return workspaceId === null ? undefined : workspaceStates.get(workspaceId);
  }

  /** Settings requests an explicit scope; the cockpit reads its active session composition. */
  function webTemplateCatalog(mount?: WebPluginMount): WebTemplateCatalog {
    if (mount === undefined) {
      const scope = activeSessionId === null ? (activeWorkspaceId === null ? 'host' : 'workspace') : 'session';
      return collectWebTemplates(activeState().plugins, scope);
    }
    if (mount.scope === 'host') return collectWebTemplates(defaultState.plugins, 'host');
    const workspace = workspaceStates.get(mount.workspaceId);
    const plugins = mount.scope === 'session' ? sessionStates.get(mount.sessionId)?.plugins : undefined;
    return collectWebTemplates(
      plugins ?? mergeScopedPlugins(defaultState.plugins, workspace?.plugins ?? []),
      mount.scope,
    );
  }

  /**
   * The host's template list. Only the host chooses a template, but any workspace on this host may declare one,
   * so the list is the host catalog (or the launch workspace's, when given) plus every other workspace's templates.
   */
  function hostWebTemplateCatalog(launchWorkspaceId?: string): WebTemplateCatalog {
    const base =
      launchWorkspaceId === undefined
        ? webTemplateCatalog({ scope: 'host' })
        : webTemplateCatalog({ scope: 'workspace', workspaceId: launchWorkspaceId });
    const templates = [...base.templates];
    const seen = new Set(templates.map((template) => template.id));
    const others = [...workspaceStates.keys()].filter((id) => id !== launchWorkspaceId).sort();
    for (const workspaceId of others)
      for (const template of collectWebTemplates(workspaceStates.get(workspaceId)?.plugins ?? []).templates) {
        if (seen.has(template.id)) continue;
        seen.add(template.id);
        templates.push(template);
      }
    return { templates, diagnostics: base.diagnostics };
  }

  /** The phone app's layouts at the server-resolved `native.template` mount. */
  function nativeTemplateCatalog(mount: WebPluginMount): NativeTemplateCatalog {
    if (mount.scope === 'host') return collectNativeTemplates(defaultState.plugins, 'host');
    const workspace = workspaceStates.get(mount.workspaceId);
    const plugins = mount.scope === 'session' ? sessionStates.get(mount.sessionId)?.plugins : undefined;
    return collectNativeTemplates(
      plugins ?? mergeScopedPlugins(defaultState.plugins, workspace?.plugins ?? []),
      mount.scope,
    );
  }
  function rebuildSession(sessionId: string): RegistryState {
    const previous = sessionStates.get(sessionId);
    const workspaceId = sessionWorkspaces.get(sessionId);
    const workspace = workspaceId === undefined ? undefined : workspaceStates.get(workspaceId);
    const state = buildLiveState(
      mergeScopedPlugins(defaultState.plugins, workspace?.plugins ?? [], sessionPlugins.get(sessionId) ?? []),
    );
    sessionStates.set(sessionId, state);
    // Drop stale stores before replay, since replacement channels may share a store.
    for (const [type, channel] of previous?.channels.entries() ?? [])
      if (state.channels.get(type) !== channel) channel.drop(sessionId);
    const pending = pendingSessionFrames.get(sessionId);
    if (pending !== undefined) {
      for (const [type, frame] of pending)
        if (state.channels.get(type)?.ephemeral || dispatchFrameToState(state, frame)) pending.delete(type);
      if (pending.size === 0) pendingSessionFrames.delete(sessionId);
    }
    return state;
  }

  /** Themes are the person's, so only the host plugins contribute them. */
  function installThemes(plugins: readonly WebPluginDefinition[]): void {
    const collected = collectPluginThemes(plugins);
    themes = collected.themes;
    defaultState.diagnostics.push(...collected.diagnostics);
  }

  /** Language packs follow themes: host plugins only, published into the shared translation store. */
  function installLocales(
    plugins: readonly WebPluginDefinition[],
    catalogs?: Readonly<Record<string, LocaleCatalog>>,
  ): void {
    const collected = collectPluginLocales(plugins);
    for (const remove of removeLocales) remove();
    locales = collected.locales.map((entry) => {
      const { locale } = entry;
      return catalogs === undefined
        ? entry
        : {
            ...entry,
            locale: { ...locale, messages: Object.hasOwn(catalogs, locale.name) ? catalogs[locale.name] : {} },
          };
    });
    removeLocales = locales.map(({ locale }) => registerLocaleCatalog(locale.name, locale.messages));
    defaultState.diagnostics.push(...collected.diagnostics);
  }

  function installHostWebPlugins(
    plugins: readonly WebPluginDefinition[],
    catalogs?: Readonly<Record<string, LocaleCatalog>>,
  ): void {
    mountDefinitions.set('host', plugins);
    hostCatalogs = catalogs;
    defaultState = buildLiveState(pluginsAtScope(plugins, 'host'), plugins);
    providers = defaultState.plugins.flatMap((plugin) => {
      const provider = plugins.find((definition) => definition.id === plugin.id)?.host?.provider;
      return provider === undefined
        ? []
        : [{ pluginId: hostId === undefined ? plugin.id : qualifyHostId(hostId, plugin.id), provider }];
    });
    installThemes(plugins);
    installLocales(plugins, catalogs);
    for (const id of sessionStates.keys()) rebuildSession(id);
    emitRegistryChange();
  }

  function installWorkspaceWebPlugins(workspaceId: string, plugins: readonly WebPluginDefinition[]): void {
    mountDefinitions.set(`workspace:${workspaceId}`, plugins);
    const state = buildLiveState(pluginsAtScope(plugins, 'workspace'), plugins);
    workspaceStates.set(workspaceId, state);
    for (const [id, owner] of sessionWorkspaces) if (owner === workspaceId) rebuildSession(id);
    emitRegistryChange();
  }

  function removeWorkspaceWebPlugins(workspaceId: string): void {
    workspaceStates.delete(workspaceId);
    mountDefinitions.delete(`workspace:${workspaceId}`);
    loadDiagnostics.delete(`workspace:${workspaceId}`);
    for (const [id, owner] of sessionWorkspaces) if (owner === workspaceId) rebuildSession(id);
    if (activeWorkspaceId === workspaceId) activeWorkspaceId = null;
    emitRegistryChange();
  }

  function activateWebPluginWorkspace(workspaceId: string | null): void {
    if (activeWorkspaceId === workspaceId) return;
    activeWorkspaceId = workspaceId;
    emitRegistryChange();
  }

  function bindSessionWebWorkspace(sessionId: string, workspaceId: string): void {
    const changed = sessionWorkspaces.get(sessionId) !== workspaceId;
    sessionWorkspaces.set(sessionId, workspaceId);
    rebuildSession(sessionId);
    if (changed) emitRegistryChange();
  }

  function emitRegistryChange(): void {
    renderDiagnostics.clear();
    registryRevision += 1;
    for (const listener of registryListeners) listener();
  }

  /** The TUI's leader alphabet: one lowercase letter or digit per segment. */
  const LEADER_KEY = /^[a-z0-9]$/;
  const MAX_LEADER_PATH = 4;

  /**
   * A malformed binding fails the install rather than the keypress: the plugin
   * set is generated at build time, so this is a developer error, and the TUI's
   * registry refuses the same shapes.
   */
  function checkLeaderBinding(pluginId: string, binding: LeaderBindingContribution): void {
    if (binding.path.length === 0 || binding.path.length > MAX_LEADER_PATH) {
      throw new Error(
        `Web plugin '${pluginId}' leader binding '${binding.id}' needs 1 to ${MAX_LEADER_PATH} path segments.`,
      );
    }
    for (const segment of binding.path) {
      if (!LEADER_KEY.test(segment.key)) {
        throw new Error(
          `Web plugin '${pluginId}' leader binding '${binding.id}' key '${segment.key}' must be one lowercase letter or digit.`,
        );
      }
      if (segment.label.trim() === '') {
        throw new Error(`Web plugin '${pluginId}' leader binding '${binding.id}' has an unlabeled segment.`);
      }
    }
  }

  interface PendingFill {
    pluginId: string;
    fill: SlotFillContribution;
  }

  interface PendingSection {
    pluginId: string;
    section: SurfaceContribution;
  }

  interface PendingBinding {
    pluginId: string;
    binding: LeaderBindingContribution;
  }

  type SharedNamespace =
    | 'plugin'
    | 'tab'
    | 'dock-face'
    | 'channel'
    | 'tool'
    | 'activity-group'
    | 'mode'
    | 'selection-axis'
    | 'palette-command'
    | 'settings-section';

  /**
   * Claims `id` in one shared namespace: false, with a diagnostic, when another
   * plugin already holds it; a throw when this plugin declared it twice, which
   * is a developer error rather than a composition.
   */
  function claim(owners: Map<string, string>, thing: SharedNamespace, id: string, pluginId: string): boolean {
    const holder = owners.get(id);
    if (holder === pluginId) {
      throw new Error(`Web plugin '${pluginId}' declares ${thing.replace('-', ' ')} '${id}' twice.`);
    }
    if (holder !== undefined) {
      installingState.diagnostics.push({
        pluginId,
        kind: `duplicate-${thing}`,
        get message() {
          return t(
            'webDashboard.diagnostic.duplicateContribution',
            "Web plugin '{pluginId}' {thing} '{id}' is already provided by '{holder}'; keeping the first.",
            { pluginId, thing: thing.replace('-', ' '), id, holder },
          );
        },
      });
      return false;
    }
    owners.set(id, pluginId);
    return true;
  }

  function surfaceFill(slot: string, surface: SurfaceContribution): SlotFillContribution {
    return { slot, id: surface.id, component: surface.component };
  }

  function checkSlotDeclaration(pluginId: string, declared: Set<string>, declaration: SlotDeclaration): void {
    const prefix = `${pluginId}${SLOT_SEPARATOR}`;
    if (!declaration.slot.startsWith(prefix) || declaration.slot.length === prefix.length) {
      throw new Error(
        `Web plugin '${pluginId}' declares slot '${declaration.slot}', which must be named '${prefix}<name>'.`,
      );
    }
    if (declared.has(declaration.slot)) {
      throw new Error(`Web plugin '${pluginId}' declares slot '${declaration.slot}' twice.`);
    }
    declared.add(declaration.slot);
  }

  function checkFill(pluginId: string, seen: Set<string>, fill: SlotFillContribution): void {
    if (fill.id === '') throw new Error(`Web plugin '${pluginId}' has a fill into '${fill.slot}' with an empty id.`);
    if (fill.component === undefined && fill.data === undefined) {
      throw new Error(
        `Web plugin '${pluginId}' fill '${fill.id}' into '${fill.slot}' has neither a component nor data.`,
      );
    }
    const key = `${fill.slot} ${fill.id}`;
    if (seen.has(key)) throw new Error(`Web plugin '${pluginId}' fills '${fill.slot}' with id '${fill.id}' twice.`);
    seen.add(key);
  }

  function checkContextAction(pluginId: string, seen: Set<string>, action: ContextActionContribution): void {
    if (action.id.trim() === '') throw new Error(`Web plugin '${pluginId}' has a context action with an empty id.`);
    if (seen.has(action.id)) throw new Error(`Web plugin '${pluginId}' declares context action '${action.id}' twice.`);
    if (action.label.trim() === '')
      throw new Error(`Web plugin '${pluginId}' context action '${action.id}' has an empty label.`);
    if (action.kinds.length === 0 || action.kinds.some((kind) => kind.trim() === '')) {
      throw new Error(`Web plugin '${pluginId}' context action '${action.id}' needs non-empty kinds.`);
    }
    seen.add(action.id);
  }

  function checkUserMessageAction(pluginId: string, seen: Set<string>, action: UserMessageActionContribution): void {
    if (action.id.trim() === '')
      throw new Error(`Web plugin '${pluginId}' has a user message action with an empty id.`);
    if (seen.has(action.id))
      throw new Error(`Web plugin '${pluginId}' declares user message action '${action.id}' twice.`);
    if (action.label.trim() === '')
      throw new Error(`Web plugin '${pluginId}' user message action '${action.id}' has an empty label.`);
    seen.add(action.id);
  }

  const byFillOrder = (left: ResolvedFill, right: ResolvedFill): number =>
    left.order - right.order || left.pluginId.localeCompare(right.pluginId) || left.id.localeCompare(right.id);

  const byDisplayOrder = (left: { order?: number; name: string }, right: { order?: number; name: string }): number =>
    (left.order ?? DEFAULT_FILL_ORDER) - (right.order ?? DEFAULT_FILL_ORDER) || left.name.localeCompare(right.name);

  function placeFill(pluginId: string, fill: SlotFillContribution): void {
    const declaration = installingState.slots.get(fill.slot);
    if (declaration === undefined) {
      installingState.diagnostics.push({
        pluginId,
        kind: 'orphan-fill',
        get message() {
          return t(
            'webDashboard.diagnostic.orphanFill',
            "Web plugin '{pluginId}' fills slot '{slot}', which no installed plugin declares; nothing is placed.",
            { pluginId, slot: fill.slot },
          );
        },
      });
      return;
    }
    let data = fill.data;
    if (data !== undefined && declaration.parse !== undefined) {
      const parsed = declaration.parse(data);
      if (parsed === null) {
        installingState.diagnostics.push({
          pluginId,
          kind: 'rejected-fill',
          get message() {
            return t(
              'webDashboard.diagnostic.rejectedFill',
              "Web plugin '{pluginId}' fill '{id}' into '{slot}' was rejected by the slot's parse gate.",
              { pluginId, id: fill.id, slot: fill.slot },
            );
          },
        });
        return;
      }
      data = parsed;
    }
    const placed: ResolvedFill = {
      slot: fill.slot,
      pluginId,
      id: fill.id,
      order: fill.order ?? DEFAULT_FILL_ORDER,
      ...(data === undefined ? {} : { data }),
      ...(fill.component === undefined ? {} : { component: fill.component }),
    };
    const list = installingState.fills.get(fill.slot);
    if (list === undefined) installingState.fills.set(fill.slot, [placed]);
    else list.push(placed);
  }

  function resolveLeaderConflicts(bindings: readonly PendingBinding[]): void {
    const owner = new Map<LeaderBindingContribution, string>(bindings.map((entry) => [entry.binding, entry.pluginId]));
    for (const conflict of leaderConflicts(bindings.map((entry) => entry.binding))) {
      const winner = owner.get(conflict.winner) ?? '';
      const loser = owner.get(conflict.loser) ?? '';
      if (winner === loser) {
        throw new Error(
          `Web plugin '${winner}' binds Leader Space '${conflict.path}' twice ('${conflict.loser.id}' and '${conflict.winner.id}').`,
        );
      }
      if (conflict.kind === 'leaf-override') {
        installingState.diagnostics.push({
          pluginId: loser,
          kind: 'leader-leaf-override',
          get message() {
            return t(
              'webDashboard.diagnostic.leaderOverride',
              "Web plugin '{loser}' Leader Space leaf '{path}' ('{loserId}') is taken over by '{winner}' ('{winnerId}').",
              { loser, path: conflict.path, loserId: conflict.loser.id, winner, winnerId: conflict.winner.id },
            );
          },
        });
      } else {
        installingState.diagnostics.push({
          pluginId: loser,
          kind: 'leader-group-label',
          get message() {
            return t(
              'webDashboard.diagnostic.leaderGroup',
              "Web plugin '{loser}' words Leader Space group '{path}' differently from '{winner}', which named it first; keeping the first label.",
              { loser, path: conflict.path, winner },
            );
          },
        });
      }
    }
  }

  function buildWebPluginState(
    plugins: readonly WebPluginDefinition[],
    definitions: readonly WebPluginDefinition[] = plugins,
  ): RegistryState {
    const previous = installingState;
    installingState = emptyState();
    try {
      const owners: Record<SharedNamespace, Map<string, string>> = {
        plugin: new Map(),
        tab: new Map(),
        'dock-face': new Map(),
        channel: new Map(),
        tool: new Map(),
        'activity-group': new Map(),
        mode: new Map(),
        'selection-axis': new Map(),
        'palette-command': new Map(),
        'settings-section': new Map(),
      };
      const pendingFills: PendingFill[] = [];
      const pendingSections: PendingSection[] = [];
      const pendingBindings: PendingBinding[] = [];
      const pendingSlots: SlotDeclaration[] = [];

      // Phase 1: collect, in the generated (registrationOrder, pluginId) order.
      for (const plugin of plugins) {
        if (RESERVED_PLUGIN_IDS.has(plugin.id)) {
          throw new Error(`Web plugin id '${plugin.id}' is reserved for a host slot.`);
        }
        if (owners.plugin.has(plugin.id)) {
          installingState.diagnostics.push({
            pluginId: plugin.id,
            kind: 'duplicate-plugin',
            get message() {
              return t(
                'webDashboard.diagnostic.duplicatePlugin',
                "Web plugin id '{pluginId}' is declared twice; keeping the first definition.",
                { pluginId: plugin.id },
              );
            },
          });
          continue;
        }
        owners.plugin.set(plugin.id, plugin.id);
        const onboarding: OnboardingContribution[] = [];
        const candidates: unknown[] = Array.isArray(plugin.onboarding)
          ? plugin.onboarding
          : plugin.onboarding === undefined
            ? []
            : [plugin.onboarding];
        for (const candidate of candidates) {
          const parsed = parseOnboarding(candidate);
          if (parsed === undefined) {
            installingState.diagnostics.push({
              pluginId: plugin.id,
              kind: 'invalid-onboarding',
              get message() {
                return t(
                  'webDashboard.diagnostic.onboarding',
                  "Web plugin '{pluginId}' has malformed onboarding; ignoring it.",
                  { pluginId: plugin.id },
                );
              },
            });
            continue;
          }
          onboarding.push(parsed);
          installingState.onboarding.push({
            ...parsed,
            pluginId: plugin.id,
            ...(plugin.packageName === undefined ? {} : { packageName: plugin.packageName }),
          });
        }
        installingState.plugins.push(plugin.onboarding === undefined ? plugin : { ...plugin, onboarding });
        for (const tab of plugin.tabs ?? []) {
          if (claim(owners.tab, 'tab', tab.id, plugin.id)) installingState.tabs.push(tab);
        }
        for (const face of plugin.dockFaces ?? []) {
          if (face.id === 'activity' || face.id === 'context') {
            throw new Error(`Web plugin '${plugin.id}' dock face '${face.id}' is reserved by the host.`);
          }
          if (face.id.trim() === '' || face.label.trim() === '') {
            throw new Error(`Web plugin '${plugin.id}' has an unlabeled dock face.`);
          }
          if (claim(owners['dock-face'], 'dock-face', face.id, plugin.id)) installingState.dockFaces.push(face);
        }
        // A panel and a section both become a /settings/:id route, so the two
        // share one id namespace rather than racing to own the same URL.
        for (const section of plugin.settingsSections ?? []) {
          if (claim(owners['settings-section'], 'settings-section', section.id, plugin.id)) {
            // Keep lazy copy getters live when the selected language changes.
            installingState.settingsSections.push(
              Object.defineProperties({ ...section, pluginId: plugin.id }, Object.getOwnPropertyDescriptors(section)),
            );
          }
        }
        for (const panel of plugin.settingsPanels ?? []) {
          if (claim(owners['settings-section'], 'settings-section', panel.id, plugin.id)) {
            installingState.settingsPanels.push(
              Object.defineProperties({ ...panel, pluginId: plugin.id }, Object.getOwnPropertyDescriptors(panel)),
            );
          }
        }
        for (const channel of plugin.channels ?? []) {
          if (claim(owners.channel, 'channel', channel.channel, plugin.id))
            installingState.channels.set(channel.channel, channel);
        }
        for (const command of plugin.paletteCommands ?? []) {
          if (claim(owners['palette-command'], 'palette-command', command.id, plugin.id))
            installingState.commands.push(command);
        }
        const contextActions = new Set<string>();
        for (const action of plugin.contextActions ?? []) {
          checkContextAction(plugin.id, contextActions, action);
          installingState.contextActions.push({ pluginId: plugin.id, ...action });
        }
        const userMessageActions = new Set<string>();
        for (const action of plugin.userMessageActions ?? []) {
          checkUserMessageAction(plugin.id, userMessageActions, action);
          installingState.userMessageActions.push({ pluginId: plugin.id, ...action });
        }
        for (const binding of plugin.leaderBindings ?? []) {
          checkLeaderBinding(plugin.id, binding);
          pendingBindings.push({ pluginId: plugin.id, binding });
        }
        for (const axis of plugin.selectionAxes ?? []) {
          if (claim(owners['selection-axis'], 'selection-axis', axis.name, plugin.id))
            installingState.selectionAxes.push(axis);
        }
        for (const mode of plugin.modes ?? []) {
          if (claim(owners['mode'], 'mode', mode.name, plugin.id)) installingState.modes.push(mode);
        }
        for (const group of plugin.activityGroups ?? []) {
          if (claim(owners['activity-group'], 'activity-group', group.name, plugin.id))
            installingState.activityGroups.push(group);
        }
        for (const renderer of plugin.toolRenderers ?? []) {
          for (const tool of renderer.tools) {
            if (claim(owners.tool, 'tool', tool, plugin.id)) installingState.toolRenderers.set(tool, renderer);
          }
          if (renderer.matches !== undefined) installingState.toolMatchers.push(renderer);
        }
        const declared = new Set<string>();
        for (const declaration of plugin.slots ?? []) {
          checkSlotDeclaration(plugin.id, declared, declaration);
          pendingSlots.push(declaration);
        }
        const filled = new Set<string>();
        for (const fill of plugin.fills ?? []) {
          checkFill(plugin.id, filled, fill);
          pendingFills.push({ pluginId: plugin.id, fill });
        }
        for (const surface of plugin.overlays ?? []) {
          pendingFills.push({ pluginId: plugin.id, fill: surfaceFill(HOST_SLOTS.overlay, surface) });
        }
        for (const surface of plugin.railSections ?? []) {
          pendingFills.push({ pluginId: plugin.id, fill: surfaceFill(HOST_SLOTS.rail, surface) });
        }
        for (const surface of plugin.contextSections ?? []) {
          pendingFills.push({ pluginId: plugin.id, fill: surfaceFill(HOST_SLOTS.context, surface) });
        }
        for (const surface of plugin.selectionBarItems ?? []) {
          pendingFills.push({ pluginId: plugin.id, fill: surfaceFill(HOST_SLOTS.selectionBar, surface) });
        }
        for (const surface of plugin.composerActions ?? []) {
          pendingFills.push({ pluginId: plugin.id, fill: surfaceFill(HOST_SLOTS.composerActions, surface) });
        }
        for (const surface of plugin.composerMenuItems ?? []) {
          pendingFills.push({ pluginId: plugin.id, fill: surfaceFill(HOST_SLOTS.composerMenu, surface) });
        }
        for (const section of plugin.activitySections ?? []) pendingSections.push({ pluginId: plugin.id, section });
        if (plugin.fileLinks !== undefined) installingState.fileLinks.push(plugin.fileLinks);
      }

      installingState.diagnostics.push(...collectWebTemplates(installingState.plugins).diagnostics);

      // Phase 2: resolve by name, now that every declaration is known.
      for (const slot of Object.values(HOST_SLOTS)) installingState.slots.set(slot, { slot });
      installingState.slots.set(HOST_SLOTS.home, { slot: HOST_SLOTS.home, parse: parseHomeContribution });
      for (const group of installingState.activityGroups) {
        installingState.slots.set(activityGroupSlot(group.name), { slot: activityGroupSlot(group.name) });
      }
      for (const declaration of pendingSlots) installingState.slots.set(declaration.slot, declaration);
      for (const { pluginId, section } of pendingSections) {
        const keyed = activityGroupSlot(section.id);
        pendingFills.push({
          pluginId,
          fill: surfaceFill(installingState.slots.has(keyed) ? keyed : HOST_SLOTS.activity, section),
        });
      }
      for (const { pluginId, fill } of pendingFills) {
        if (
          fill.slot === HOST_SLOTS.dashboardTiles &&
          (parseDashboardTileData(fill.data) === null || fill.component === undefined)
        ) {
          installingState.diagnostics.push({
            pluginId,
            kind: 'rejected-fill',
            get message() {
              return t(
                'webDashboard.diagnostic.dashboardTile',
                "Web plugin '{pluginId}' dashboard tile '{id}' needs valid presentation data and a body component.",
                { pluginId, id: fill.id },
              );
            },
          });
          continue;
        }
        if (fill.slot === HOST_SLOTS.home) {
          const data = parseHomeContribution(fill.data);
          const definition = definitions.find((plugin) => plugin.id === pluginId);
          const sources = [definition, definition?.host, definition?.workspace, definition?.session].flatMap(
            (contribution) => contribution?.channels ?? [],
          );
          if (data === null || !sources.some((channel) => channel.channel === data.source)) {
            installingState.diagnostics.push({
              pluginId,
              kind: 'rejected-fill',
              get message() {
                return t(
                  'webDashboard.diagnostic.homeFill',
                  "Web plugin '{pluginId}' Home fill '{id}' needs valid data and an owned source channel.",
                  { pluginId, id: fill.id },
                );
              },
            });
            continue;
          }
        }
        placeFill(pluginId, fill);
      }
      for (const list of installingState.fills.values()) list.sort(byFillOrder);

      resolveLeaderConflicts(pendingBindings);
      installingState.leaderBindings.push(...pendingBindings.map((entry) => entry.binding));
      installingState.contextActions.sort(
        (left, right) =>
          (left.order ?? DEFAULT_FILL_ORDER) - (right.order ?? DEFAULT_FILL_ORDER) ||
          left.pluginId.localeCompare(right.pluginId) ||
          left.id.localeCompare(right.id),
      );
      installingState.userMessageActions.sort(
        (left, right) =>
          (left.order ?? DEFAULT_FILL_ORDER) - (right.order ?? DEFAULT_FILL_ORDER) ||
          left.pluginId.localeCompare(right.pluginId) ||
          left.id.localeCompare(right.id),
      );
      installingState.selectionAxes.sort(byDisplayOrder);
      installingState.modes.sort(byDisplayOrder);
      installingState.activityGroups.sort(byDisplayOrder);
      installingState.dockFaces.sort(
        (left, right) =>
          (left.order ?? DEFAULT_FILL_ORDER) - (right.order ?? DEFAULT_FILL_ORDER) || left.id.localeCompare(right.id),
      );
      return installingState;
    } finally {
      installingState = previous;
    }
  }

  /**
   * Live mounts load developer plugins at runtime, so a plugin whose own build
   * throws is skipped with a diagnostic instead of blanking every other plugin.
   */
  function buildLiveState(
    plugins: readonly WebPluginDefinition[],
    definitions: readonly WebPluginDefinition[] = plugins,
  ): RegistryState {
    const rejected: InstallDiagnostic[] = [];
    const admitted = plugins.filter((plugin) => {
      try {
        buildWebPluginState([plugin], definitions);
        return true;
      } catch (error) {
        rejected.push({
          pluginId: plugin.id,
          kind: 'invalid-plugin',
          get message() {
            return t('webDashboard.diagnostic.invalidPlugin', "Web plugin '{pluginId}' was skipped: {error}", {
              pluginId: plugin.id,
              error: error instanceof Error ? error.message : String(error),
            });
          },
        });
        return false;
      }
    });
    const state = buildWebPluginState(admitted, definitions);
    state.diagnostics.unshift(...rejected);
    return state;
  }

  function installWebPlugins(plugins: readonly WebPluginDefinition[]): void {
    if (defaultInstalled) throw new Error('Web plugins are already installed.');
    defaultState = buildWebPluginState(plugins);
    providers = defaultState.plugins.flatMap((plugin) => {
      const provider = plugin.host?.provider;
      return provider === undefined
        ? []
        : [{ pluginId: hostId === undefined ? plugin.id : qualifyHostId(hostId, plugin.id), provider }];
    });
    installThemes(plugins);
    installLocales(plugins);
    installingState = defaultState;
    defaultInstalled = true;
  }

  function webPluginsInstalled(): boolean {
    return defaultInstalled;
  }

  /** Unit-test escape hatch; production installs exactly once. */
  function resetWebPlugins(): void {
    defaultState = emptyState();
    installingState = defaultState;
    defaultInstalled = false;
    providers = [];
    themes = [];
    for (const remove of removeLocales) remove();
    removeLocales = [];
    locales = [];
    sessionStates.clear();
    mcpAppRenderers.clear();
    workspaceStates.clear();
    sessionPlugins.clear();
    sessionWorkspaces.clear();
    activeWorkspaceId = null;
    pendingSessionFrames.clear();
    loadDiagnostics.clear();
    mountDefinitions.clear();
    hostCatalogs = undefined;
    activeSessionId = null;
    emitRegistryChange();
  }

  /**
   * Installs or atomically replaces one session's independently synchronized plugin definitions. A `workspaceId`
   * binds the session to that workspace in the same rebuild.
   */
  function installSessionWebPlugins(
    sessionId: string,
    plugins: readonly WebPluginDefinition[],
    workspaceId?: string,
  ): void {
    if (workspaceId !== undefined) sessionWorkspaces.set(sessionId, workspaceId);
    mountDefinitions.set(`session:${sessionId}`, plugins);
    sessionPlugins.set(
      sessionId,
      plugins.flatMap((plugin) => (plugin.session === undefined ? [plugin] : pluginsAtScope([plugin], 'session'))),
    );
    rebuildSession(sessionId);
    // Background-session consumers also wait for their verified composition to arrive.
    emitRegistryChange();
  }

  /** Selects which session composition the no-argument contribution readers expose. */
  function activateWebPluginSession(sessionId: string | null): void {
    if (activeSessionId === sessionId) return;
    activeSessionId = sessionId;
    emitRegistryChange();
  }

  /** Removes one session registry after its plugin-owned stores have been dropped. */
  function removeSessionWebPlugins(sessionId: string): void {
    const sessionState = sessionStates.get(sessionId);
    pendingSessionFrames.delete(sessionId);
    loadDiagnostics.delete(`session:${sessionId}`);
    mountDefinitions.delete(`session:${sessionId}`);
    if (sessionState === undefined) return;
    for (const channel of sessionState.channels.values()) channel.drop(sessionId);
    sessionStates.delete(sessionId);
    sessionPlugins.delete(sessionId);
    sessionWorkspaces.delete(sessionId);
    if (sessionId === activeSessionId) emitRegistryChange();
  }

  /**
   * Replaces one plugin's registration in a mount, keeping every sibling definition (and so its
   * contributions) as installed. `next` undefined removes the plugin; a plugin the mount did not
   * have is appended. Returns the mount's definitions after the replacement.
   */
  function replaceWebPluginSlot(
    mount: WebPluginMount,
    pluginId: string,
    next: WebPluginDefinition | undefined,
  ): readonly WebPluginDefinition[] {
    const key =
      mount.scope === 'host'
        ? 'host'
        : mount.scope === 'workspace'
          ? `workspace:${mount.workspaceId}`
          : `session:${mount.sessionId}`;
    const current = mountDefinitions.get(key) ?? [];
    const index = current.findIndex((definition) => definition.id === pluginId);
    const plugins =
      index < 0
        ? next === undefined
          ? current
          : [...current, next]
        : next === undefined
          ? current.filter((_, position) => position !== index)
          : current.map((definition, position) => (position === index ? next : definition));
    if (mount.scope === 'host') installHostWebPlugins(plugins, hostCatalogs);
    else if (mount.scope === 'workspace') installWorkspaceWebPlugins(mount.workspaceId, plugins);
    else installSessionWebPlugins(mount.sessionId, plugins);
    return plugins;
  }

  function subscribeWebPluginRegistry(listener: () => void): () => void {
    registryListeners.add(listener);
    return () => registryListeners.delete(listener);
  }

  function webPluginRegistryRevision(): number {
    return registryRevision;
  }

  /**
   * Records the slots one mount could not load, replacing its previous record. The mount still
   * installs the slots that loaded, so one broken plugin never hides the others.
   */
  function setWebPluginLoadDiagnostics(mount: WebPluginMount, diagnostics: readonly InstallDiagnostic[]): void {
    const key =
      mount.scope === 'host'
        ? 'host'
        : mount.scope === 'workspace'
          ? `workspace:${mount.workspaceId}`
          : `session:${mount.sessionId}`;
    if (diagnostics.length === 0 && !loadDiagnostics.has(key)) return;
    if (diagnostics.length === 0) loadDiagnostics.delete(key);
    else loadDiagnostics.set(key, [...diagnostics]);
    emitRegistryChange();
  }

  function recordWebPluginRenderFailure(pluginId: string, fillId: string, slot: string): void {
    const key = `${pluginId}:${fillId}`;
    if (renderDiagnostics.has(key)) return;
    renderDiagnostics.set(key, {
      pluginId,
      kind: 'render-failed',
      get message() {
        return t('webDashboard.diagnostic.renderFailed', "Slot '{slot}' fill '{fillId}' threw while rendering.", {
          slot,
          fillId,
        });
      },
    });
  }

  /**
   * What the install had to resolve between plugins, plus the slots the visible mounts could not
   * load; empty for a composition whose plugins all load and never collide.
   */
  function webPluginDiagnostics(): readonly InstallDiagnostic[] {
    const workspaceId =
      (activeSessionId === null ? undefined : sessionWorkspaces.get(activeSessionId)) ?? activeWorkspaceId;
    const failed = [
      'host',
      ...(workspaceId === null ? [] : [`workspace:${workspaceId}`]),
      ...(activeSessionId === null ? [] : [`session:${activeSessionId}`]),
    ].flatMap((key) => loadDiagnostics.get(key) ?? []);
    const installed = activeState().diagnostics;
    const rendered = [...renderDiagnostics.values()];
    if (failed.length === 0 && rendered.length === 0) return installed;
    return [...installed, ...failed, ...rendered];
  }

  /** Without a settings scope, return the focused session composition as before. */
  function installedWebPlugins(scope?: 'host' | 'workspace', workspaceId?: string): readonly WebPluginDefinition[] {
    if (scope === 'host') return defaultState.plugins;
    if (scope === 'workspace') return workspaceState(workspaceId)?.plugins ?? [];
    return activeState().plugins;
  }

  /** Package panels placed under the host's repository controls, in stable display order. */
  function pluginRepositorySettingsPanels(workspaceId?: string): readonly InstalledRepositorySettingsPanel[] {
    return (workspaceState(workspaceId)?.plugins ?? [])
      .flatMap((plugin) =>
        plugin.repositorySettingsPanel === undefined
          ? []
          : [{ ...plugin.repositorySettingsPanel, pluginId: plugin.id }],
      )
      .sort(
        (left, right) =>
          (left.order ?? DEFAULT_FILL_ORDER) - (right.order ?? DEFAULT_FILL_ORDER) ||
          left.pluginId.localeCompare(right.pluginId),
      );
  }

  function webTabs(sessionId?: string | null): readonly TabContribution[] {
    return activeState(sessionId).tabs;
  }

  /** Optional right-dock faces from the active session composition, in display order. */
  function pluginDockFaces(sessionId?: string | null): readonly DockFaceContribution[] {
    return activeState(sessionId).dockFaces;
  }

  /** UI discovery only. Requests still require a proof injected by Electron's main process. */
  function isDesktopClient(): boolean {
    return hostPlatform === 'desktop';
  }
  /**
   * The settings pages plugins contribute, in menu order. Sorted here rather than
   * at the reader so the menu and the page agree without either sorting twice.
   */
  function pluginSettingsSections(
    scope: 'host' | 'workspace' = 'host',
    workspaceId?: string,
  ): readonly InstalledSettingsSection[] {
    const sections = (scope === 'host' ? defaultState : workspaceState(workspaceId))?.settingsSections ?? [];
    const visible = isDesktopClient() ? sections : sections.filter((section) => !section.desktopOnly);
    if (!isSelfHostShell()) return visible;
    return visible.flatMap((section) => {
      const fields = section.fields.filter((field) => !field.localOnly);
      // A page whose every field needs a local runtime has nothing to show on a Worker.
      if (fields.length === 0 && section.fields.length > 0) return [];
      return [
        {
          ...section,
          fields,
          ...(section.groups === undefined
            ? {}
            : { groups: section.groups.filter((group) => fields.some((field) => field.group === group.id)) }),
        },
      ];
    });
  }

  /** Validated setup contributions. Setup is the host's and runs there, whichever workspace is open. */
  function pluginOnboarding(): readonly InstalledOnboarding[] {
    return defaultState.onboarding;
  }

  /** The settings pages plugins draw themselves, in install order; the reader sorts them with the sections. */
  function pluginSettingsPanels(): readonly InstalledSettingsPanel[] {
    return defaultState.settingsPanels;
  }

  /** The fills placed into one slot, in slot order; empty for a slot nobody declared. */
  function slotFills(slot: string, sessionId?: string | null): readonly ResolvedFill[] {
    return activeState(sessionId).fills.get(slot) ?? [];
  }

  /** One workspace's own fills for a slot, whichever session or workspace is focused. */
  function workspaceSlotFills(workspaceId: string, slot: string): readonly ResolvedFill[] {
    return workspaceStates.get(workspaceId)?.fills.get(slot) ?? [];
  }

  /** The host plugins' fills for a slot, whichever session or workspace is focused. */
  function hostSlotFills(slot: string): readonly ResolvedFill[] {
    return defaultState.fills.get(slot) ?? [];
  }

  /** Dashboard reads never inherit the currently focused session. */
  function dashboardTileFills(mount: Exclude<WebPluginMount, { scope: 'session' }>): readonly InstalledDashboardTile[] {
    const surface = mount.scope === 'workspace' ? 'workspace' : 'home';
    const host = (defaultState.fills.get(HOST_SLOTS.dashboardTiles) ?? []).filter((fill) =>
      ((fill.data as DashboardTileData).surfaces ?? ['home']).includes(surface),
    );
    const workspace =
      mount.scope === 'workspace'
        ? (workspaceStates.get(mount.workspaceId)?.fills.get(HOST_SLOTS.dashboardTiles) ?? [])
        : [];
    const merged = new Map<string, ResolvedFill>();
    for (const fill of [...host, ...workspace]) merged.set(JSON.stringify([fill.pluginId, fill.id]), fill);
    return [...merged.values()].sort(byFillOrder) as InstalledDashboardTile[];
  }

  /** A dual-publishing plugin uses its new Home tiles, never both card versions. */
  function legacyHomeAppFills(): readonly ResolvedFill[] {
    const tiled = new Set(dashboardTileFills({ scope: 'host' }).map((fill) => fill.pluginId));
    return hostSlotFills(HOST_SLOTS.homeApps).filter((fill) => !tiled.has(fill.pluginId));
  }

  /** Home reads an explicit host mount, never the focused session or workspace. */
  function pluginHomeContributions(
    mount: Exclude<WebPluginMount, { scope: 'session' }>,
  ): readonly InstalledHomeContribution[] {
    const host = defaultState.fills.get(HOST_SLOTS.home) ?? [];
    const workspace =
      mount.scope === 'workspace' ? (workspaceStates.get(mount.workspaceId)?.fills.get(HOST_SLOTS.home) ?? []) : [];
    const seen = new Set<string>();
    const contributions: InstalledHomeContribution[] = [];
    for (const fill of [...host, ...workspace]) {
      const data = parseHomeContribution(fill.data);
      if (data === null) continue;
      const key = `${fill.pluginId}\0${data.source}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const icon = (fill.data as { icon?: unknown }).icon;
      contributions.push({
        pluginId: fill.pluginId,
        id: fill.id,
        order: fill.order,
        data,
        mount: host.includes(fill) ? { scope: 'host' } : mount,
        ...(typeof icon === 'function' || (typeof icon === 'object' && icon !== null)
          ? { icon: icon as NonNullable<DashboardTileData['icon']> }
          : {}),
      });
    }
    return contributions.sort(
      (left, right) =>
        left.order - right.order || left.pluginId.localeCompare(right.pluginId) || left.id.localeCompare(right.id),
    );
  }

  function paletteCommands(): readonly PaletteCommandContribution[] {
    return activeState().commands;
  }

  /** Context actions from every installed plugin, in stable display order. */
  function pluginContextActions(sessionId?: string | null): readonly InstalledContextAction[] {
    return activeState(sessionId).contextActions;
  }

  /** User-message actions from every installed plugin, in stable display order. */
  function pluginUserMessageActions(): readonly InstalledUserMessageAction[] {
    return activeState().userMessageActions;
  }

  /** Leader Space bindings from every installed plugin, in install order: a later binding on a bound leaf wins. */
  function pluginLeaderBindings(): readonly LeaderBindingContribution[] {
    return activeState().leaderBindings;
  }

  /** Selection-axis declarations from every installed plugin, in display order. */
  function pluginSelectionAxes(): readonly SelectionAxisContribution[] {
    return activeState().selectionAxes;
  }

  /** Mode declarations from every installed plugin, in display order. */
  function pluginModes(): readonly ModeContribution[] {
    return activeState().modes;
  }

  /** Activity-dock group declarations from every installed plugin, in display order. */
  function pluginActivityGroups(sessionId?: string | null): readonly ActivityGroupContribution[] {
    const groups = activeState(sessionId).activityGroups;
    return isDesktopClient() ? groups : groups.filter((group) => !group.desktopOnly);
  }

  /**
   * The file-link sources installed plugins contribute, in install order.
   *
   * More than one is allowed and the first to claim a path wins, the same way a
   * runtime tool matcher does: the host has no way to choose between two
   * packages that both recognise a path, and the alternative is two tabs for one
   * file.
   */
  function pluginFileLinks(sessionId?: string | null): readonly FileLinkSource[] {
    return activeState(sessionId).fileLinks;
  }

  /**
   * The renderer a plugin registered for one tool: the exact name claim first,
   * then the first runtime matcher that accepts it, in install order (the one
   * place besides `start` where that order is observable); undefined leaves
   * the host's default card.
   */
  function pluginToolRenderer(
    toolName: string,
    statuses: Readonly<Record<string, string>> = {},
    details?: unknown,
  ): ToolRendererContribution | undefined {
    return resolveToolRenderer(activeState(), toolName, statuses, details);
  }

  const reportedMatcherFailures = new WeakSet<ToolRendererContribution>();

  function resolveToolRenderer(
    state: RegistryState,
    toolName: string,
    statuses: Readonly<Record<string, string>>,
    details: unknown,
  ): ToolRendererContribution | undefined {
    return (
      state.toolRenderers.get(toolName) ??
      state.toolMatchers.find((renderer) => {
        try {
          return renderer.matches?.(toolName, statuses, details);
        } catch (error) {
          // A failing predicate can run on every render. Report once without logging tool inputs.
          if (!reportedMatcherFailures.has(renderer)) {
            reportedMatcherFailures.add(renderer);
            dashboardLogger.warn('Plugin tool matcher failed; continuing renderer lookup.', { error });
          }
          return false;
        }
      })
    );
  }

  /**
   * A session-scoped renderer, resolved the way pluginToolRenderer resolves the
   * active one, or undefined until that session's verified composition is installed.
   */
  function sessionToolRenderer(
    sessionId: string,
    toolName: string,
    statuses: Readonly<Record<string, string>> = {},
    details?: unknown,
  ): ToolRendererContribution | undefined {
    const state = sessionStates.get(sessionId);
    return state === undefined ? undefined : resolveToolRenderer(state, toolName, statuses, details);
  }

  function sessionWebPluginsInstalled(sessionId: string): boolean {
    return sessionPlugins.has(sessionId);
  }

  /**
   * Routes one wire frame to the channel owning its type. Returns false when no
   * channel claims it, so the demux can fall through silently the way unknown
   * frames always have.
   */
  function dispatchFrameToState(state: RegistryState, frame: Record<string, unknown>): boolean {
    if (typeof frame.type !== 'string' || typeof frame.sessionId !== 'string') return false;
    const channel = state.channels.get(frame.type);
    if (channel === undefined) return false;
    if (Object.hasOwn(frame, 'payload') && frame.payload === undefined) {
      channel.drop(frame.sessionId);
      return true;
    }
    const payload = channel.parse(frame.payload);
    if (payload !== null) channel.apply(frame.sessionId, payload);
    return true;
  }

  function isEphemeralChannel(sessionId: string, type: string): boolean {
    return (sessionStates.get(sessionId)?.channels.get(type) ?? defaultState.channels.get(type))?.ephemeral === true;
  }

  function dispatchChannelFrame(frame: Record<string, unknown>): boolean {
    if (typeof frame.type !== 'string' || typeof frame.sessionId !== 'string') return false;
    const state = sessionStates.get(frame.sessionId);
    if (state !== undefined) {
      if (dispatchFrameToState(state, frame)) return true;
    } else if (activeSessionId === null) return dispatchFrameToState(defaultState, frame);
    // Channel envelopes carry payload; protocol events do not and must not accumulate.
    if (!Object.hasOwn(frame, 'payload')) return false;
    if (frame.payload === undefined || isEphemeralChannel(frame.sessionId, frame.type)) {
      pendingSessionFrames.get(frame.sessionId)?.delete(frame.type);
      return false;
    }
    const pending = pendingSessionFrames.get(frame.sessionId) ?? new Map<string, Record<string, unknown>>();
    if (!pending.has(frame.type) && pending.size >= MAX_PENDING_CHANNEL_TYPES) {
      const oldest = pending.keys().next().value as string | undefined;
      if (oldest !== undefined) pending.delete(oldest);
    }
    pending.set(frame.type, frame);
    pendingSessionFrames.set(frame.sessionId, pending);
    return false;
  }

  /** Session teardown: every channel forgets the session's data. */
  function dropPluginSessionData(sessionId: string): void {
    pendingSessionFrames.delete(sessionId);
    const state = sessionStates.get(sessionId) ?? (activeSessionId === null ? defaultState : undefined);
    for (const channel of state?.channels.values() ?? []) channel.drop(sessionId);
  }

  const mcpAppRenderers = new Map<string, { render: NonNullable<WebPluginSlotProps['renderMcpApp']> }>();

  function pluginMcpAppRenderer(sessionId: string | null) {
    return sessionId === null ? undefined : mcpAppRenderers.get(sessionId)?.render;
  }

  /**
   * Starts every plugin runtime in install order; the disposer runs in reverse, once. With `onFailure`
   * a plugin whose start throws is reported and skipped, so the others still start. A disposer that
   * throws does not stop the rest; the failures are rethrown together. Runtime owners pass a shared
   * generation to require every slot to start before acquiring subscriptions and publishing renderers.
   */
  function startPluginDefinitions(
    plugins: readonly WebPluginDefinition[],
    runtime: WebPluginRuntime,
    onFailure?: (pluginId: string, error: unknown) => void,
    sharedGeneration?: { subscribe: Array<() => void>; publish: Array<() => void> },
  ): () => void {
    // Shell rollback restores per-slot publication, not the old access or import policy.
    const flags = globalThis as typeof globalThis & { __PO_DISABLE_STAGED_PLUGINS__?: boolean };
    const generation = flags.__PO_DISABLE_STAGED_PLUGINS__ === true ? undefined : sharedGeneration;
    const disposers: Array<() => void> = [];
    const { subscribe, publish } = generation ?? { subscribe: [], publish: [] };
    let closed = false;
    const disposeStarted = (): void => {
      const failures: unknown[] = [];
      closed = true;
      for (const dispose of disposers.splice(0).reverse()) {
        try {
          dispose();
        } catch (error) {
          failures.push(error);
        }
      }
      if (failures.length > 0) throw new AggregateError(failures, 'Web plugin teardown failed');
    };
    for (const plugin of plugins) {
      const checkpoint = disposers.length;
      let active = false;
      let cancelled = false;
      const stage = (queue: Array<() => void>, acquire: () => () => void) => {
        let release: (() => void) | undefined;
        let removed = false;
        const unregister = () => {
          removed = true;
          const stop = release;
          release = undefined;
          stop?.();
        };
        if (closed || cancelled) return unregister;
        disposers.push(unregister);
        const install = () => {
          if (!removed && !closed && !cancelled) release = acquire();
        };
        if (active) install();
        else queue.push(install);
        return unregister;
      };
      try {
        const sessionId = runtime.mount?.scope === 'session' ? runtime.mount.sessionId : undefined;
        const dispose = plugin.start?.({
          ...runtime,
          onHubConnected: (listener) => stage(subscribe, () => runtime.onHubConnected(listener)),
          ...(sessionId === undefined
            ? {}
            : {
                registerMcpAppRenderer(render) {
                  return stage(publish, () => {
                    const registration = { render };
                    mcpAppRenderers.set(sessionId, registration);
                    return () => {
                      if (mcpAppRenderers.get(sessionId) === registration) mcpAppRenderers.delete(sessionId);
                    };
                  });
                },
              }),
        });
        if (typeof dispose === 'function') disposers.push(dispose);
        publish.push(() => {
          active = true;
        });
      } catch (error) {
        cancelled = true;
        for (const release of disposers.splice(checkpoint).reverse()) release();
        if (onFailure && !generation) {
          onFailure(plugin.id, error);
          continue;
        }
        try {
          disposeStarted();
        } catch (cleanup) {
          throw new AggregateError([error, cleanup], 'Web plugin start failed and its rollback failed', {
            cause: error,
          });
        }
        throw error instanceof Error ? error : new Error(`Web plugin '${plugin.id}' failed to start`, { cause: error });
      }
    }
    if (!generation) {
      try {
        for (const commit of subscribe) commit();
        for (const commit of publish) commit();
        subscribe.length = publish.length = 0;
      } catch (error) {
        disposeStarted();
        throw error;
      }
    }
    return disposeStarted;
  }

  function startWebPlugins(runtime: WebPluginRuntime): () => void {
    return startPluginDefinitions(activeState().plugins, runtime);
  }

  const owner = <T extends { pluginId: string }>(entry: T): T =>
    hostId === undefined ? entry : { ...entry, pluginId: qualifyHostId(hostId, entry.pluginId) };
  return {
    hostPluginProviders: (): readonly InstalledHostPluginProvider[] => providers,
    pluginThemes: (): readonly InstalledPluginTheme[] => themes,
    pluginLocales: (): readonly InstalledPluginLocale[] => locales,
    webTemplateCatalog,
    hostWebTemplateCatalog,
    nativeTemplateCatalog,
    pluginOnboarding,
    installHostWebPlugins,
    installWorkspaceWebPlugins,
    removeWorkspaceWebPlugins,
    activateWebPluginWorkspace,
    bindSessionWebWorkspace,
    installWebPlugins,
    webPluginsInstalled,
    resetWebPlugins,
    installSessionWebPlugins,
    replaceWebPluginSlot,
    activateWebPluginSession,
    removeSessionWebPlugins,
    subscribeWebPluginRegistry,
    webPluginRegistryRevision,
    setWebPluginLoadDiagnostics,
    recordWebPluginRenderFailure,
    webPluginDiagnostics: (...args: Parameters<typeof webPluginDiagnostics>) =>
      webPluginDiagnostics(...args).map(owner),
    installedWebPlugins: (...args: Parameters<typeof installedWebPlugins>) =>
      installedWebPlugins(...args).map((plugin) =>
        hostId === undefined ? plugin : { ...plugin, id: qualifyHostId(hostId, plugin.id) },
      ),
    pluginRepositorySettingsPanels: (...args: Parameters<typeof pluginRepositorySettingsPanels>) =>
      pluginRepositorySettingsPanels(...args).map(owner),
    webTabs,
    pluginDockFaces,
    isDesktopClient,
    pluginSettingsSections,
    pluginSettingsPanels: (...args: Parameters<typeof pluginSettingsPanels>) =>
      pluginSettingsPanels(...args).map(owner),
    slotFills: (...args: Parameters<typeof slotFills>) => slotFills(...args).map(owner),
    workspaceSlotFills: (...args: Parameters<typeof workspaceSlotFills>) => workspaceSlotFills(...args).map(owner),
    hostSlotFills: (...args: Parameters<typeof hostSlotFills>) => hostSlotFills(...args).map(owner),
    dashboardTileFills: (...args: Parameters<typeof dashboardTileFills>) => dashboardTileFills(...args).map(owner),
    legacyHomeAppFills: () => legacyHomeAppFills().map(owner),
    pluginHomeContributions: (...args: Parameters<typeof pluginHomeContributions>) =>
      pluginHomeContributions(...args).map(owner),
    paletteCommands,
    pluginContextActions: (...args: Parameters<typeof pluginContextActions>) =>
      pluginContextActions(...args).map(owner),
    pluginUserMessageActions: (...args: Parameters<typeof pluginUserMessageActions>) =>
      pluginUserMessageActions(...args).map(owner),
    pluginLeaderBindings,
    pluginSelectionAxes,
    pluginModes,
    pluginActivityGroups,
    pluginFileLinks,
    pluginToolRenderer,
    pluginMcpAppRenderer,
    sessionToolRenderer,
    sessionWebPluginsInstalled,
    dispatchChannelFrame,
    isEphemeralChannel,
    dropPluginSessionData,
    startPluginDefinitions,
    startWebPlugins,
  };
}

export type WebPluginRegistry = ReturnType<typeof createWebPluginRegistry>;
const defaultRegistry = createWebPluginRegistry();
const hostRegistries = new Map<string, WebPluginRegistry>();
let activeHostId: string | undefined;

/** Hosts whose plugin definitions are available to this dashboard. */
export function registeredWebPluginHostIds(): readonly string[] {
  return [...hostRegistries.keys()];
}
export function webPluginRegistryForHost(hostId?: string): WebPluginRegistry {
  // The catalog belongs to this shell's host, regardless of which session has focus.
  if (hostId === undefined || hostId === defaultHostId()) return observeRegistry(defaultRegistry);
  let registry = hostRegistries.get(hostId);
  if (!registry) {
    registry = observeRegistry(createWebPluginRegistry(hostId));
    hostRegistries.set(hostId, registry);
  }
  return registry;
}
export function removeHostWebPlugins(hostId: string): void {
  hostRegistries.get(hostId)?.resetWebPlugins();
  hostRegistries.delete(hostId);
  if (activeHostId === hostId) activeHostId = undefined;
}

const registrySubscribers = new Set<() => void>();
function notifyRegistrySubscribers(): void {
  noteStoreUpdate('pluginRegistry', combinedRevision, combinedRevision + 1);
  for (const listener of registrySubscribers) listener();
}
let combinedRevision = 0;
const observedRegistries = new WeakSet<WebPluginRegistry>();
function observeRegistry(registry: WebPluginRegistry): WebPluginRegistry {
  if (!observedRegistries.has(registry)) {
    observedRegistries.add(registry);
    registry.subscribeWebPluginRegistry(() => {
      combinedRevision += 1;
      notifyRegistrySubscribers();
    });
  }
  return registry;
}
/** Selects host-owned host surfaces when no session or workspace is focused. */
export function activateWebPluginHost(hostId: string | undefined): void {
  if (activeHostId === hostId) return;
  activeHostId = hostId;
  combinedRevision += 1;
  notifyRegistrySubscribers();
}

function selectedRegistry(): WebPluginRegistry {
  return activeHostId === undefined ? defaultRegistry : webPluginRegistryForHost(activeHostId);
}
function registryForKey(key: string): WebPluginRegistry {
  const qualified = splitHostId(key);
  return observeRegistry(qualified === undefined ? defaultRegistry : webPluginRegistryForHost(qualified.hostId));
}
function registryForMount(mount?: WebPluginMount): WebPluginRegistry {
  return mount === undefined || mount.scope === 'host'
    ? selectedRegistry()
    : registryForKey(mount.scope === 'session' ? mount.sessionId : mount.workspaceId);
}

export const webTemplateCatalog: WebPluginRegistry['webTemplateCatalog'] = (...args) =>
  registryForMount(args[0]).webTemplateCatalog(...args);

/** Host templates plus every workspace-declared template, from the registry that owns the launch workspace. */
export const hostWebTemplateCatalog: WebPluginRegistry['hostWebTemplateCatalog'] = (launchWorkspaceId) =>
  (launchWorkspaceId === undefined ? selectedRegistry() : registryForKey(launchWorkspaceId)).hostWebTemplateCatalog(
    launchWorkspaceId,
  );

export const nativeTemplateCatalog: WebPluginRegistry['nativeTemplateCatalog'] = (...args) =>
  registryForMount(args[0]).nativeTemplateCatalog(...args);

/** Installs the shell's own host composition, regardless of which session is focused. */
export const installHostWebPlugins: WebPluginRegistry['installHostWebPlugins'] = (...args) =>
  observeRegistry(defaultRegistry).installHostWebPlugins(...args);

export const installWorkspaceWebPlugins: WebPluginRegistry['installWorkspaceWebPlugins'] = (...args) =>
  registryForKey(args[0]).installWorkspaceWebPlugins(...args);

export const removeWorkspaceWebPlugins: WebPluginRegistry['removeWorkspaceWebPlugins'] = (...args) =>
  registryForKey(args[0]).removeWorkspaceWebPlugins(...args);

export const bindSessionWebWorkspace: WebPluginRegistry['bindSessionWebWorkspace'] = (...args) =>
  registryForKey(args[0]).bindSessionWebWorkspace(...args);

export const installWebPlugins: WebPluginRegistry['installWebPlugins'] = (...args) =>
  selectedRegistry().installWebPlugins(...args);

export const webPluginsInstalled: WebPluginRegistry['webPluginsInstalled'] = (...args) =>
  selectedRegistry().webPluginsInstalled(...args);

export const installSessionWebPlugins: WebPluginRegistry['installSessionWebPlugins'] = (...args) =>
  registryForKey(args[0]).installSessionWebPlugins(...args);

/** Replaces one plugin in one mount; the host mount is always the shell's own registry, like installHostWebPlugins. */
export const replaceWebPluginSlot: WebPluginRegistry['replaceWebPluginSlot'] = (...args) =>
  args[0].scope === 'host'
    ? observeRegistry(defaultRegistry).replaceWebPluginSlot(...args)
    : registryForKey(args[0].scope === 'session' ? args[0].sessionId : args[0].workspaceId).replaceWebPluginSlot(
        ...args,
      );

export const removeSessionWebPlugins: WebPluginRegistry['removeSessionWebPlugins'] = (...args) =>
  registryForKey(args[0]).removeSessionWebPlugins(...args);

export const setWebPluginLoadDiagnostics: WebPluginRegistry['setWebPluginLoadDiagnostics'] = (...args) =>
  registryForMount(args[0]).setWebPluginLoadDiagnostics(...args);

export const recordWebPluginRenderFailure: WebPluginRegistry['recordWebPluginRenderFailure'] = (...args) =>
  selectedRegistry().recordWebPluginRenderFailure(...args);

export const webPluginDiagnostics: WebPluginRegistry['webPluginDiagnostics'] = (...args) =>
  selectedRegistry().webPluginDiagnostics(...args);

export const installedWebPlugins: WebPluginRegistry['installedWebPlugins'] = (...args) =>
  selectedRegistry().installedWebPlugins(...args);

export const pluginRepositorySettingsPanels: WebPluginRegistry['pluginRepositorySettingsPanels'] = (...args) =>
  selectedRegistry().pluginRepositorySettingsPanels(...args);

export const webTabs: WebPluginRegistry['webTabs'] = (...args) =>
  (typeof args[0] === 'string' ? registryForKey(args[0]) : selectedRegistry()).webTabs(...args);

export const pluginDockFaces: WebPluginRegistry['pluginDockFaces'] = (...args) =>
  selectedRegistry().pluginDockFaces(...args);

export const isDesktopClient: WebPluginRegistry['isDesktopClient'] = (...args) =>
  selectedRegistry().isDesktopClient(...args);

export const pluginSettingsSections: WebPluginRegistry['pluginSettingsSections'] = (...args) =>
  selectedRegistry().pluginSettingsSections(...args);

export const pluginSettingsPanels: WebPluginRegistry['pluginSettingsPanels'] = (...args) =>
  selectedRegistry().pluginSettingsPanels(...args);

export const slotFills: WebPluginRegistry['slotFills'] = (...args) =>
  (typeof args[1] === 'string' ? registryForKey(args[1]) : selectedRegistry()).slotFills(...args);

export const workspaceSlotFills: WebPluginRegistry['workspaceSlotFills'] = (...args) =>
  registryForKey(args[0]).workspaceSlotFills(...args);

/** The themes this browser's own host plugins contribute; a remote host's themes are not the person's. */
export function pluginThemes(): readonly InstalledPluginTheme[] {
  return defaultRegistry.pluginThemes();
}

/** The languages every paired host's plugins contribute, one per tag, for the language picker. */
export function allPluginLocales(): readonly InstalledPluginLocale[] {
  const seen = new Set<string>();
  return [defaultRegistry, ...hostRegistries.values()]
    .flatMap((registry) => registry.pluginLocales())
    .filter(({ locale }) => {
      if (seen.has(locale.name)) return false;
      seen.add(locale.name);
      return true;
    });
}

/**
 * The themes the person's paired computers contribute, for the phone, which pairs only with their
 * own computers. One plugin on two computers is offered once, under its first computer's colours.
 */
export function allPluginThemes(): readonly InstalledPluginTheme[] {
  const seen = new Set<string>();
  return [defaultRegistry, ...hostRegistries.values()]
    .flatMap((registry) => registry.pluginThemes())
    .filter(({ theme }) => {
      if (seen.has(theme.name)) return false;
      seen.add(theme.name);
      return true;
    });
}

/** All host-host providers, default first then host registry creation order, independent of focus. */
export function hostPluginProviders(): readonly InstalledHostPluginProvider[] {
  return [defaultRegistry, ...hostRegistries.values()].flatMap((registry) => registry.hostPluginProviders());
}

/**
 * Plugins the client app ships itself (the phone's account plugin). Their host fills join every
 * host-scope read before any host is paired and survive host selection, replacement and removal.
 */
const bundledRegistry = observeRegistry(createWebPluginRegistry());

export function installBundledWebPlugins(plugins: readonly WebPluginDefinition[]): void {
  bundledRegistry.installHostWebPlugins(plugins);
}

/** Bundled-aware host slot fills for a specific host (`undefined` = local/default registry, never `'local'`). */
export function hostSlotFillsForHost(slot: string, hostId?: string): ResolvedFill[] {
  const registry = hostId === undefined ? defaultRegistry : webPluginRegistryForHost(hostId);
  const host = registry.hostSlotFills(slot);
  const own = new Set(bundledRegistry.installedWebPlugins().map((plugin) => plugin.id));
  if (own.size === 0) return host;
  const bundled = bundledRegistry.hostSlotFills(slot);
  return [...host.filter((fill) => !own.has(splitHostId(fill.pluginId)?.localId ?? fill.pluginId)), ...bundled].sort(
    (left, right) =>
      left.order - right.order || left.pluginId.localeCompare(right.pluginId) || left.id.localeCompare(right.id),
  );
}

/** A host's copy of a bundled plugin never renders: the app's own copy wins, whichever host is selected. */
export const hostSlotFills: WebPluginRegistry['hostSlotFills'] = (slot) => hostSlotFillsForHost(slot, activeHostId);

export const dashboardTileFills: WebPluginRegistry['dashboardTileFills'] = (...args) =>
  registryForMount(args[0]).dashboardTileFills(...args);

/** Home contributions keep their supplying host, deduplicating only explicitly shared data. */
export function dashboardTileFillsAcrossHosts(
  hosts: Parameters<typeof homeAppEntries>[0],
  admit: (hostId: string, pluginId: string) => boolean = () => true,
) {
  return homeAppEntries(hosts, (hostId) =>
    webPluginRegistryForHost(hostId)
      .dashboardTileFills({ scope: 'host' })
      .filter((fill) => admit(hostId, fill.pluginId)),
  );
}

/** Host-host slots are joined independently of the focused session or workspace. */
export function hostSlotFillsAcrossHosts(
  hosts: Parameters<typeof homeAppEntries>[0],
  slot: string,
  admit: (hostId: string, pluginId: string) => boolean = () => true,
) {
  return homeAppEntries(hosts, (hostId) =>
    webPluginRegistryForHost(hostId)
      .hostSlotFills(slot)
      .filter((fill) => admit(hostId, fill.pluginId)),
  );
}

export const legacyHomeAppFills: WebPluginRegistry['legacyHomeAppFills'] = () =>
  selectedRegistry().legacyHomeAppFills();

export const pluginHomeContributions: WebPluginRegistry['pluginHomeContributions'] = (...args) =>
  registryForMount(args[0]).pluginHomeContributions(...args);

export const paletteCommands: WebPluginRegistry['paletteCommands'] = (...args) =>
  selectedRegistry().paletteCommands(...args);

export const pluginContextActions: WebPluginRegistry['pluginContextActions'] = (...args) =>
  (typeof args[0] === 'string' ? registryForKey(args[0]) : selectedRegistry()).pluginContextActions(...args);

export const pluginUserMessageActions: WebPluginRegistry['pluginUserMessageActions'] = (...args) =>
  selectedRegistry().pluginUserMessageActions(...args);

export const pluginLeaderBindings: WebPluginRegistry['pluginLeaderBindings'] = (...args) =>
  selectedRegistry().pluginLeaderBindings(...args);

export const pluginSelectionAxes: WebPluginRegistry['pluginSelectionAxes'] = (...args) =>
  selectedRegistry().pluginSelectionAxes(...args);

export const pluginModes: WebPluginRegistry['pluginModes'] = (...args) => selectedRegistry().pluginModes(...args);

export const pluginActivityGroups: WebPluginRegistry['pluginActivityGroups'] = (...args) =>
  (typeof args[0] === 'string' ? registryForKey(args[0]) : selectedRegistry()).pluginActivityGroups(...args);

export const pluginFileLinks: WebPluginRegistry['pluginFileLinks'] = (...args) =>
  (typeof args[0] === 'string' ? registryForKey(args[0]) : selectedRegistry()).pluginFileLinks(...args);

export const pluginToolRenderer: WebPluginRegistry['pluginToolRenderer'] = (...args) =>
  selectedRegistry().pluginToolRenderer(...args);

export const sessionToolRenderer: WebPluginRegistry['sessionToolRenderer'] = (...args) =>
  registryForKey(args[0]).sessionToolRenderer(...args);

export const sessionWebPluginsInstalled: WebPluginRegistry['sessionWebPluginsInstalled'] = (...args) =>
  registryForKey(args[0]).sessionWebPluginsInstalled(...args);

export const dispatchChannelFrame: WebPluginRegistry['dispatchChannelFrame'] = (...args) =>
  (typeof args[0].sessionId === 'string' ? registryForKey(args[0].sessionId) : selectedRegistry()).dispatchChannelFrame(
    ...args,
  );

export const dropPluginSessionData: WebPluginRegistry['dropPluginSessionData'] = (...args) =>
  registryForKey(args[0]).dropPluginSessionData(...args);

export const startPluginDefinitions: WebPluginRegistry['startPluginDefinitions'] = (...args) =>
  selectedRegistry().startPluginDefinitions(...args);

export const startWebPlugins: WebPluginRegistry['startWebPlugins'] = (...args) =>
  selectedRegistry().startWebPlugins(...args);

export function subscribeWebPluginRegistry(listener: () => void): () => void {
  observeRegistry(defaultRegistry);
  registrySubscribers.add(listener);
  return () => registrySubscribers.delete(listener);
}
export function webPluginRegistryRevision(): number {
  return combinedRevision;
}
export function activateWebPluginSession(sessionId: string | null): void {
  const nextHost = sessionId === null ? activeHostId : splitHostId(sessionId)?.hostId;
  const changed = activeHostId !== nextHost;
  activeHostId = nextHost;
  observeRegistry(selectedRegistry()).activateWebPluginSession(sessionId);
  if (changed) {
    combinedRevision += 1;
    notifyRegistrySubscribers();
  }
}
export function activateWebPluginWorkspace(workspaceId: string | null): void {
  const nextHost = workspaceId === null ? activeHostId : splitHostId(workspaceId)?.hostId;
  const changed = activeHostId !== nextHost;
  activeHostId = nextHost;
  observeRegistry(selectedRegistry()).activateWebPluginWorkspace(workspaceId);
  if (changed) {
    combinedRevision += 1;
    notifyRegistrySubscribers();
  }
}
let hostPlatform: string | undefined;

/** Sets the shell platform identity from the web shell entrypoint instead of sniffing `window.poDesktop`. */
export function setWebPluginHostPlatform(platform: string | undefined): void {
  hostPlatform = platform;
}

export function resetWebPlugins(): void {
  hostPlatform = undefined;
  for (const registry of hostRegistries.values()) registry.resetWebPlugins();
  hostRegistries.clear();
  activeHostId = undefined;
  observeRegistry(defaultRegistry).resetWebPlugins();
}

export const pluginMcpAppRenderer: WebPluginRegistry['pluginMcpAppRenderer'] = (...args) =>
  (typeof args[0] === 'string' ? registryForKey(args[0]) : selectedRegistry()).pluginMcpAppRenderer(...args);

export const pluginOnboarding: WebPluginRegistry['pluginOnboarding'] = (...args) =>
  selectedRegistry().pluginOnboarding(...args);
