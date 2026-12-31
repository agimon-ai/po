import { FIXED_CORE_PACKAGES, t, type SettingsSectionContribution } from '@agimon-ai/po-core/web';

import { localPluginPageId } from './catalogEntries';
import { defaultHostId, isHostId, qualifyHostId, splitHostId } from './hostIdentity';
import { curatedLayerOf, packageTierOf, type ReviewedCatalog } from './pluginMarketplaceApi';
import {
  isDesktopClient,
  webPluginRegistryForHost,
  type InstalledRepositorySettingsPanel,
  type InstalledSettingsPanel,
} from './pluginRegistry';

/**
 * The settings menu, as data: the rail's gear and the settings page both
 * need to name a section, and neither feature may import the other.
 *
 * The host's own pages come first and keep fixed positions, because they
 * are about the cockpit itself rather than about a package. Contributed pages
 * sort after them, by their declared order and then their id, so the menu is
 * stable across syncs whatever order plugins install in.
 */
export type SettingsWorkspace = 'general' | 'repository';

export interface SettingsSection {
  id: string;
  label: string;
  detail: string;
  /** A contributed page's own menu mark; host pages take theirs from the menu. */
  icon?: SettingsSectionContribution['icon'];
  workspace: SettingsWorkspace;
  hostId?: string;
  readOnly?: boolean;
  /** The fields a contributed page renders; absent on the host's own pages. */
  contribution?: SettingsSectionContribution;
  /** Package panel hosted inside the repository workspace. */
  repositoryPanel?: InstalledRepositorySettingsPanel;
  /** A page the contributing package draws itself, rather than fields the host renders. */
  panel?: InstalledSettingsPanel;
  /** The installed plugin page that owns this panel instead of Settings. */
  movedTo?: string;
  /** Package panels drawn as sections of this host page, below its own content (Extensions). */
  panels?: readonly InstalledSettingsPanel[];
  /** Repository panels drawn as tabs of the workspace Extensions page. */
  repositoryPanels?: readonly InstalledRepositorySettingsPanel[];
}

/**
 * What sessions load: presets, and the package panels that ask to sit beside them
 * (`menuGroup: 'extensions'`), on one host page. Old `presets` links land here.
 */
export const EXTENSIONS_SETTINGS_SECTION = 'extensions';

// These built-in sections belong to each host, not to the browser origin. Built per call so the
// labels follow the current language.
function generalSettingsSections(): readonly SettingsSection[] {
  return [
    {
      id: 'providers',
      label: t('webDashboard.settings.section.providers.label', 'AI'),
      detail: t('webDashboard.settings.section.providers.detail', 'models, and the providers Po signs in to'),
      workspace: 'general',
    },
    {
      id: EXTENSIONS_SETTINGS_SECTION,
      label: t('webDashboard.settings.section.extensions.label', 'Plugins'),
      detail: t(
        'webDashboard.settings.section.extensions.detail',
        'presets, and the Codex and Claude plugins sessions can load',
      ),
      workspace: 'general',
    },
    {
      id: 'devices',
      label: t('webDashboard.settings.section.devices.label', 'connected devices'),
      detail: t('webDashboard.settings.section.devices.detail', 'name this device and recognise where voice is active'),
      workspace: 'general',
    },
    {
      id: 'images',
      label: t('webDashboard.settings.section.images.label', 'images'),
      detail: t('webDashboard.settings.section.images.detail', 'how large an image may be when it reaches a model'),
      workspace: 'general',
    },
    {
      id: 'appearance',
      label: t('webDashboard.settings.section.appearance.label', 'appearance'),
      detail: t('webDashboard.settings.section.appearance.detail', 'pick the theme the cockpit renders with'),
      workspace: 'general',
    },
    {
      id: 'notifications',
      label: t('webDashboard.settings.section.notifications.label', 'notifications'),
      detail: t(
        'webDashboard.settings.section.notifications.detail',
        'allow live session notifications in this browser',
      ),
      workspace: 'general',
    },
  ];
}

/** The host's account page: Sign in with Po where the host offers it, and account-wide preferences. */
export const ACCOUNT_SETTINGS_SECTION = 'account-preferences';

/** Account-wide preferences, separate from the supplying hosts' configuration. */
function accountSection(): SettingsSection {
  return {
    id: ACCOUNT_SETTINGS_SECTION,
    label: t('webDashboard.settings.section.accountPreferences.label', 'Account & preferences'),
    detail: t('webDashboard.settings.section.global.detail', 'account preferences shared across hosts'),
    workspace: 'general',
  };
}
/** Signing out of the signed-in shell: about the person's account, so it sits beside Global, not under a host. */
const SIGN_OUT_SECTION_ID = 'account';
function signOutSection(): SettingsSection {
  return {
    id: SIGN_OUT_SECTION_ID,
    label: t('webDashboard.settings.section.account.label', 'account'),
    detail: t('webDashboard.settings.section.account.detail', 'signing out of this browser'),
    workspace: 'general',
  };
}
/** Pages about the person rather than a host, grouped together after the hosts. */
const PERSON_SECTION_IDS: ReadonlySet<string> = new Set([SIGN_OUT_SECTION_ID, ACCOUNT_SETTINGS_SECTION]);
/** This host's person pages, including a package page that asks to sit under Global. */
const isPersonSection = (section: SettingsSection) =>
  PERSON_SECTION_IDS.has(section.id) || section.panel?.menuGroup === 'global';
const REPOSITORY_DEFAULTS_SECTION_ID = 'repositories';
function repositoryDefaultsSection(): SettingsSection {
  return {
    id: REPOSITORY_DEFAULTS_SECTION_ID,
    label: t('webDashboard.settings.section.repositories.menuLabel', 'Workspaces'),
    detail: t('webDashboard.settings.section.repositories.profileDetail', 'profile, and where sessions run'),
    workspace: 'repository',
  };
}

/**
 * The workspace's AI page: the Models tab of the host AI page, without its Providers tab. Model
 * settings are kept per host, so this page edits the same values and says so.
 */
export const WORKSPACE_AI_SETTINGS_SECTION = 'repository-ai';
function workspaceAiSection(): SettingsSection {
  return {
    id: WORKSPACE_AI_SETTINGS_SECTION,
    label: t('webDashboard.settings.section.workspaceAi.label', 'AI'),
    detail: t('webDashboard.settings.section.workspaceAi.detail', 'the models sessions use'),
    workspace: 'repository',
  };
}

/**
 * The workspace's Extensions page: its preset, and the repository panels that ask to sit beside it
 * (`menuGroup: 'extensions'`), on one page with tabs. Old `repository-<plugin>` links land here.
 */
export const WORKSPACE_EXTENSIONS_SETTINGS_SECTION = 'repository-extensions';
function workspaceExtensionsSection(repositoryPanels: readonly InstalledRepositorySettingsPanel[]): SettingsSection {
  return {
    id: WORKSPACE_EXTENSIONS_SETTINGS_SECTION,
    label: t('webDashboard.settings.section.extensions.label', 'Plugins'),
    detail: t(
      'webDashboard.settings.section.extensions.detail',
      'presets, and the Codex and Claude plugins sessions can load',
    ),
    workspace: 'repository',
    ...(repositoryPanels.length > 0 ? { repositoryPanels } : {}),
  };
}

/** The cockpit's process-local connection table, never a supplying host's configuration. */
function hostsSection(): SettingsSection {
  return {
    id: 'hosts',
    label: t('webDashboard.settings.section.hosts.label', 'hosts'),
    detail: t('webDashboard.settings.section.hosts.detail', 'connect this app to another host'),
    workspace: 'general',
  };
}
/** The language is remembered by this browser, so it belongs to This app rather than to a host. */
function languageSection(): SettingsSection {
  return {
    id: 'language',
    label: t('webDashboard.settings.section.language.label', 'language'),
    detail: t('webDashboard.settings.section.language.detail', 'the language Po uses in this browser'),
    workspace: 'general',
  };
}
/** This app's own pages: always the language, and the host table where this shell may manage hosts. */
const appSections = (canManageHosts: boolean | undefined) =>
  canManageHosts === true ? [languageSection(), hostsSection()] : [languageSection()];
const APP_SECTION_IDS: ReadonlySet<string> = new Set(['language', 'hosts']);
/** The page that adds and forgets hosts; opened from the top bar, not listed in the menu. */
export const HOSTS_SECTION_ID = 'hosts';
const DEFAULT_CONTRIBUTED_ORDER = 1000;

/** Repository-workspace copies need their own route id, since the id is the route param. */
export const REPOSITORY_SECTION_PREFIX = 'repository-';

export const DEFAULT_SETTINGS_SECTION = 'providers';
export const DEFAULT_REPOSITORY_SETTINGS_SECTION = REPOSITORY_DEFAULTS_SECTION_ID;

/** A language pack can rename a plugin's settings page; the plugin's own label is the English. */
export function settingsContributionCopy(
  contribution: {
    pluginId: string;
    id: string;
    label: string;
    detail: string;
    translateCopy?: SettingsSectionContribution['translateCopy'];
  },
  surface: 'settingsSections' | 'settingsPanels',
  translate = t,
): { label: string; detail: string } {
  if (contribution.translateCopy) return contribution.translateCopy(translate);
  const pluginId = splitHostId(contribution.pluginId)?.localId ?? contribution.pluginId;
  const prefix = `plugin.${pluginId}.${surface}.${contribution.id}`;
  return {
    label: translate(`${prefix}.label`, contribution.label),
    detail: translate(`${prefix}.detail`, contribution.detail),
  };
}

interface MenuOrdered {
  id: string;
  order?: number;
}

function byMenuOrder(left: MenuOrdered, right: MenuOrdered): number {
  return (
    (left.order ?? DEFAULT_CONTRIBUTED_ORDER) - (right.order ?? DEFAULT_CONTRIBUTED_ORDER) ||
    left.id.localeCompare(right.id)
  );
}

/** Resolve placement only for an installed owner from the host being edited. */
export function settingsPluginPageId(
  owner: { id: string; packageName?: string },
  pluginPage?: string,
  catalog?: ReviewedCatalog,
): string | undefined {
  const name = owner.packageName;
  // Before any catalog tier: a cached catalog from before a package became fixed still calls it a plugin.
  if (name !== undefined && (FIXED_CORE_PACKAGES as readonly string[]).includes(name)) return undefined;
  const layer = name === undefined ? undefined : catalog?.layers.find((item) => item.packages.includes(name));
  const tiers = catalog?.packageTiers;
  const tier =
    catalog === undefined
      ? packageTierOf(name)
      : name === undefined || tiers === undefined
        ? undefined
        : ((Object.hasOwn(tiers, name) ? tiers[name] : undefined) ?? layer?.tier ?? 'plugin');
  if (tier === 'core' || tier === 'foundation') return undefined;
  const curated = catalog === undefined ? curatedLayerOf(name, true) : layer?.installed ? layer.id : undefined;
  return curated ?? (tier !== undefined || pluginPage?.trim() ? localPluginPageId(owner.id) : undefined);
}

/**
 * The Settings page an old `/plugins/local:<owner>` link now means: the owner is a fixed package, so it has no
 * plugin page, and its own settings panel is where the link used to lead.
 */
export function fixedPackageSettingsSection(pluginPage: string, hostId?: string): string | undefined {
  const registry = webPluginRegistryForHost(hostId);
  const owner = registry.installedWebPlugins('host').find((entry) => localPluginPageId(entry.id) === pluginPage);
  if (!owner || settingsPluginPageId(owner) !== undefined) return undefined;
  return registry.pluginSettingsPanels().find((panel) => panel.pluginId === owner.id)?.id;
}

/**
 * Every page the menu offers. Read through a function rather than held in a
 * const: plugins install before the first render, but a module-level array
 * evaluated at import time would freeze the list before that happened.
 */
export function settingsSections(
  workspace?: SettingsWorkspace,
  options: { hostId?: string; isSignedInWorkerOrigin?: boolean; includeMoved?: boolean; canManageHosts?: boolean } = {},
): readonly SettingsSection[] {
  const registry = webPluginRegistryForHost(options.hostId);
  const contributions = [...registry.pluginSettingsSections()].sort(byMenuOrder);
  const hostOwners = registry.installedWebPlugins('host');
  const workspaceOwners = registry.installedWebPlugins('workspace');
  // The same page is offered in both workspaces. Scope comes from the workspace
  // the reader is in, so the general copy edits the host file and the
  // repository copy edits whichever repository the workspace picker holds.
  const moved = (pluginId: string, scope: 'host' | 'workspace', pluginPage?: string) => {
    // A paired computer's settings stay on that computer. Plugins reads only the shell's host.
    if (options.hostId !== undefined && options.hostId !== defaultHostId()) return {};
    const owner = (scope === 'host' ? hostOwners : workspaceOwners).find((entry) => entry.id === pluginId);
    const destination = owner && settingsPluginPageId(owner, pluginPage);
    return destination === undefined ? {} : { movedTo: destination };
  };
  const contributed = contributions.map((contribution) => ({
    id: contribution.id,
    ...settingsContributionCopy(contribution, 'settingsSections'),
    icon: contribution.icon,
    workspace: 'general' as const,
    contribution,
    ...moved(contribution.pluginId, 'host'),
  }));
  const contributedForRepository = [...registry.pluginSettingsSections('workspace')]
    .sort(byMenuOrder)
    .map((contribution) => ({
      id: `${REPOSITORY_SECTION_PREFIX}${contribution.id}`,
      ...settingsContributionCopy(contribution, 'settingsSections'),
      icon: contribution.icon,
      workspace: 'repository' as const,
      contribution,
      ...moved(contribution.pluginId, 'workspace'),
    }));
  // A self-drawn page has no scope to switch: it reports rather than writes,
  // so it appears once, in the general workspace, and not as a repository copy.
  const panels = [...registry.pluginSettingsPanels()]
    .filter((panel) => options.isSignedInWorkerOrigin !== true || panel.localOnly !== true)
    .sort(byMenuOrder)
    .map((panel) => ({
      id: panel.id,
      ...settingsContributionCopy(panel, 'settingsPanels'),
      icon: panel.icon,
      workspace: 'general' as const,
      panel,
      ...moved(panel.pluginId, 'host', panel.pluginPage),
    }));
  const repositoryPanels = registry.pluginRepositorySettingsPanels().map((repositoryPanel) => ({
    id: `${REPOSITORY_SECTION_PREFIX}${repositoryPanel.pluginId}`,
    label: t(
      `plugin.${splitHostId(repositoryPanel.pluginId)?.localId ?? repositoryPanel.pluginId}.repositorySettings.panel.label`,
      repositoryPanel.label,
    ),
    detail: t(
      `plugin.${splitHostId(repositoryPanel.pluginId)?.localId ?? repositoryPanel.pluginId}.repositorySettings.panel.detail`,
      repositoryPanel.detail,
    ),
    icon: repositoryPanel.icon,
    workspace: 'repository' as const,
    repositoryPanel,
    ...moved(repositoryPanel.pluginId, 'workspace', repositoryPanel.pluginPage),
  }));
  // The built-in pages read and write this shell's own host, and a workspace's repositories are
  // listed by this shell's host too, so a paired computer offers only its plugin pages.
  const remote = options.hostId !== undefined && options.hostId !== defaultHostId();
  // Browser permission and session notification behavior are one Settings destination.
  const notificationOwner = hostOwners.find((owner) => owner.packageName === '@agimon-ai/po-notification');
  const notification = remote
    ? undefined
    : contributed.find(
        ({ id, contribution }) => id === 'notifications' && contribution.pluginId === notificationOwner?.id,
      );
  // Panels about what sessions load are sections of the Extensions page. A moved panel lives on its
  // plugin page instead, and a paired computer has no Extensions page, so it lists them on their own.
  const folded = remote
    ? []
    : panels.filter((section) => section.panel.menuGroup === 'extensions' && !('movedTo' in section));
  const foldedRepository = remote
    ? []
    : repositoryPanels.filter(
        (section) => section.repositoryPanel.menuGroup === 'extensions' && !('movedTo' in section),
      );
  const all = remote
    ? [...contributed, ...panels]
    : [
        ...generalSettingsSections().map((section) =>
          notification && section.id === notification.id
            ? { ...section, contribution: notification.contribution }
            : section.id === EXTENSIONS_SETTINGS_SECTION && folded.length > 0
              ? { ...section, panels: folded.map(({ panel }) => panel) }
              : section,
        ),
        ...contributed.filter((section) => section !== notification),
        ...panels.filter((section) => !folded.includes(section)),
        repositoryDefaultsSection(),
        workspaceAiSection(),
        workspaceExtensionsSection(foldedRepository.map(({ repositoryPanel }) => repositoryPanel)),
        ...repositoryPanels.filter((section) => !foldedRepository.includes(section)),
        ...contributedForRepository,
      ];
  const hostSections = all.map((section) =>
    options.hostId === undefined
      ? section
      : {
          ...section,
          id: qualifyHostId(options.hostId, section.id),
          hostId: options.hostId,
        },
  );
  const account = { ...accountSection(), readOnly: options.isSignedInWorkerOrigin !== true };
  const signOutSections =
    options.hostId === undefined && options.isSignedInWorkerOrigin === true ? [signOutSection()] : [];
  const localSections = options.hostId === undefined ? appSections(options.canManageHosts) : [];
  if (options.hostId === undefined && !options.isSignedInWorkerOrigin && isDesktopClient()) {
    localSections.push({
      id: 'deployment',
      label: t('webDashboard.settings.section.deployment.label', 'Deployment'),
      detail: t('webDashboard.settings.section.deployment.detail', 'deploy a new Po host to Cloudflare Workers'),
      workspace: 'general',
    });
  }
  const sections = [...hostSections, ...localSections, ...signOutSections, account].filter(
    (section) => options.includeMoved === true || !('movedTo' in section),
  );
  return workspace === undefined ? sections : sections.filter((section) => section.workspace === workspace);
}

export interface SettingsSectionGroup {
  id: 'global' | 'host' | 'workspace' | 'browser';
  label: string;
  sections: readonly SettingsSection[];
  /** The host group's switcher: every host this shell can name, shown only when there are two or more. */
  hosts?: readonly { id: string; label: string }[];
  /** The host whose pages the host group lists. */
  hostId?: string;
}

/** Pages remembered by this browser rather than by a host. */
const BROWSER_SECTION_IDS: ReadonlySet<string> = new Set(['appearance', 'notifications']);
const BROWSER_SECTION_ORDER = ['appearance', 'language', 'notifications', 'hosts'];

/**
 * Which side of Settings the menu lists: one workspace, the selected host (the person's own space),
 * or Global, the cloud settings of the organization and its member, listed only once signed in.
 */
export type SettingsScope = 'workspace' | 'host' | 'global';

/** Cloud owns its general pages. A signed-in Desktop still owns its own host pages. */
export function settingsScopeOf(
  section: SettingsSection | undefined,
  signedIn = false,
  isSignedInWorkerOrigin = false,
): SettingsScope {
  if (section?.workspace === 'repository') return 'workspace';
  if (section?.hostId !== undefined && section.hostId !== defaultHostId()) return 'host';
  return isSignedInWorkerOrigin || (signedIn && section !== undefined && isPersonSection(section)) ? 'global' : 'host';
}

/** Cloud lists its own pages and browser preferences under Global, never as a Desktop host. */
export function settingsSectionGroups(
  hosts: readonly { id: string; name: string }[],
  isSignedInWorkerOrigin: boolean,
  _workspace: SettingsWorkspace = 'general',
  options: { canManageHosts?: boolean; hostId?: string; scope?: SettingsScope; signedIn?: boolean } = {},
): readonly SettingsSectionGroup[] {
  const availableHosts = isSignedInWorkerOrigin
    ? hosts.filter(({ id }) => isHostId(id) && id !== defaultHostId())
    : hosts;
  const hostLabel = (host: { id: string; name: string }) =>
    host.id === 'local' && host.name === 'This host' ? t('webDashboard.home.thisHost', 'This host') : host.name;
  const selected =
    availableHosts.find((host) => host.id === options.hostId) ??
    availableHosts.find((host) => host.id === 'local') ??
    availableHosts[0];
  const local = selected === undefined || selected.id === 'local';
  // A key that is not a canonical host id (an unpaired cockpit host) has no settings this shell can address.
  const localAll = settingsSections(undefined, { isSignedInWorkerOrigin });
  const hostAll = local
    ? isSignedInWorkerOrigin
      ? []
      : localAll
    : isHostId(selected.id)
      ? settingsSections(undefined, { hostId: selected.id })
      : [];
  const localGeneral = localAll.filter((section) => section.workspace === 'general');
  const localId = (section: SettingsSection) => splitHostId(section.id)?.localId ?? section.id;
  const hasRemoteControl = local && hostAll.some(({ panel }) => panel?.id === 'remote');
  const hostSections = hostAll.filter(
    (section) =>
      section.workspace === 'general' &&
      !(hasRemoteControl && section.id === 'devices') &&
      !APP_SECTION_IDS.has(section.id) &&
      !(local && BROWSER_SECTION_IDS.has(section.id)) &&
      // Another host's person page stays with that host: Global shows this host's.
      !(local ? isPersonSection(section) : PERSON_SECTION_IDS.has(localId(section))),
  );
  // A page offered in both scopes keeps one entry, under Host; its body switches scope.
  // Listed on its own, Workspace shows its copy too, so nothing on that side is missing.
  const workspaceSections =
    local || isSignedInWorkerOrigin
      ? localAll.filter(
          (section) =>
            section.workspace === 'repository' &&
            (options.scope === 'workspace' || !scopeTwinIn(section, hostSections)),
        )
      : [];
  const browserSections = [
    ...localGeneral.filter((section) => BROWSER_SECTION_IDS.has(section.id)),
    // Hosts is opened from the top bar's host list ("Manage hosts"), so the menu does not list it twice.
    ...appSections(options.canManageHosts).filter((section) => section.id !== HOSTS_SECTION_ID),
  ].sort((left, right) => BROWSER_SECTION_ORDER.indexOf(left.id) - BROWSER_SECTION_ORDER.indexOf(right.id));
  const groups: SettingsSectionGroup[] = [
    {
      id: 'global',
      label: t('webDashboard.settings.section.global.label', 'Global'),
      sections: isSignedInWorkerOrigin
        ? localGeneral.filter(({ id }) => !APP_SECTION_IDS.has(id) && !BROWSER_SECTION_IDS.has(id))
        : localGeneral.filter(isPersonSection),
    },
    {
      id: 'host',
      label: t('webDashboard.settings.menu.host', 'Host'),
      sections: hostSections,
      hosts: availableHosts.map((host) => ({ id: host.id, label: hostLabel(host) })),
      ...(selected === undefined ? {} : { hostId: selected.id }),
    },
    { id: 'workspace', label: t('webDashboard.settings.menu.workspace', 'Workspace'), sections: workspaceSections },
    { id: 'browser', label: t('webDashboard.settings.menu.thisBrowser', 'This browser'), sections: browserSections },
  ];
  const signedIn = isSignedInWorkerOrigin || options.signedIn === true;
  const shown = groups.filter((group) => {
    if (options.scope === undefined) return true;
    if (options.scope === 'workspace') return group.id === 'workspace';
    if (group.id === 'browser') return options.scope === (isSignedInWorkerOrigin ? 'global' : 'host');
    if (options.scope === 'global') return signedIn && group.id === 'global';
    return group.id === 'host' || (group.id === 'global' && !signedIn);
  });
  return shown.filter((group) => group.sections.length > 0 || (group.id === 'host' && availableHosts.length > 0));
}

/** What makes a host page and its workspace copy the same page; the shell's own host only. */
function scopeKeys(section: SettingsSection): readonly string[] {
  if (section.hostId !== undefined || 'movedTo' in section || section.contribution?.id === 'notifications') return [];
  // The route id already keeps a contributed page's id unique, so the id alone pairs the two copies.
  if (section.contribution) return [`section:${section.contribution.id}`];
  // The two Extensions pages are one page in two scopes, and pair with every panel drawn inside them.
  if (section.id === EXTENSIONS_SETTINGS_SECTION || section.id === WORKSPACE_EXTENSIONS_SETTINGS_SECTION) {
    const owners = [...(section.panels ?? []), ...(section.repositoryPanels ?? [])].map(
      (panel) => `panel:${panel.pluginId}`,
    );
    return [EXTENSIONS_SETTINGS_SECTION, ...owners];
  }
  if (section.panels) return section.panels.map((panel) => `panel:${panel.pluginId}`);
  const owner = section.panel?.pluginId ?? section.repositoryPanel?.pluginId;
  return owner === undefined ? [] : [`panel:${owner}`];
}

function scopeTwinIn(section: SettingsSection, sections: readonly SettingsSection[]): SettingsSection | undefined {
  const keys = scopeKeys(section);
  return keys.length === 0
    ? undefined
    : sections.find(
        (other) => other.workspace !== section.workspace && scopeKeys(other).some((key) => keys.includes(key)),
      );
}

/** The same page in the other scope: the host page for a workspace copy, and back. */
export function settingsScopeTwin(id: string | undefined, isSignedInWorkerOrigin = false): SettingsSection | undefined {
  const sections = settingsSections(undefined, { isSignedInWorkerOrigin });
  const section = sections.find((candidate) => candidate.id === id);
  return section && scopeTwinIn(section, sections);
}
export function settingsSection(
  id: string | undefined,
  isSignedInWorkerOrigin = false,
  options: { canManageHosts?: boolean } = {},
): SettingsSection | undefined {
  const host = id === undefined ? undefined : splitHostId(id);
  if (host !== undefined && host.hostId !== defaultHostId() && isHostId(host.hostId) && host.localId === 'providers') {
    const providers = generalSettingsSections().find((section) => section.id === 'providers');
    if (providers !== undefined)
      return { ...providers, id: qualifyHostId(host.hostId, 'providers'), hostId: host.hostId };
  }
  const sections = settingsSections(undefined, {
    ...(host === undefined ? {} : { hostId: host.hostId }),
    isSignedInWorkerOrigin,
    canManageHosts: options.canManageHosts,
  });
  // A panel drawn inside another page (Extensions) keeps its old id as a way to reach that page.
  return (
    sections.find((section) => section.id === id) ??
    sections.find((section) =>
      section.panels?.some(
        (panel) => panel.id === id || (section.hostId !== undefined && qualifyHostId(section.hostId, panel.id) === id),
      ),
    ) ??
    sections.find((section) =>
      section.repositoryPanels?.some((panel) => `${REPOSITORY_SECTION_PREFIX}${panel.pluginId}` === id),
    )
  );
}

/* The plugin detail route for an old Settings bookmark or openSettings call. */
export function movedSettingsLayer(id: string | undefined): string | undefined {
  if (id === undefined) return undefined;
  const host = splitHostId(id);
  if (host && host.hostId !== defaultHostId()) return undefined;
  return settingsSections(undefined, { includeMoved: true, hostId: host?.hostId }).find((section) => section.id === id)
    ?.movedTo;
}
