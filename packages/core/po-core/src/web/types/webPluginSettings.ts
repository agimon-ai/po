import type { ComponentType, ReactNode } from 'react';

/** A live session as a picker offers it. */
export interface WebPluginSessionOption {
  /** The id a host server method takes for this session. */
  id: string;
  name: string;
  /** One line under the name, such as "sample-site · running". */
  detail: string;
  state: 'running' | 'waiting' | 'idle';
  /** The session's workspace, for workspace-scoped routes. Absent for a session recorded without one. */
  workspaceId?: string;
  /** Source-specific host-authorized Space eligibility, when populated by POST /picker-sessions. */
  eligible?: boolean;
  ineligibleReason?: string;
}
/**
 * One field on a settings page, declared as data.
 *
 * Settings are data rather than a component because the host owns what a
 * plugin cannot: which file an edit lands in. A page has one scope switch and
 * one repository, and every field on it reports where its value came from and
 * whether the selected scope may hold it. A plugin drawing its own form would
 * have to reproduce all of that, and each would get it slightly different.
 */
export interface SettingsFieldContribution {
  /** Presentation only: omitted from Worker shells, whose host has no local runtime. */
  localOnly?: boolean;
  /** Unique within the section; also the testid suffix. */
  id: string;
  label: string;
  /**
   * 'model' draws the shared Model choice control: Fast, Standard and Strong tiers
   * with their live models, then Custom with a model and thinking picker. It
   * writes a tier name, or a `provider/model-id` and the thinking key, in one save.
   */
  kind: 'text' | 'number' | 'select' | 'toggle' | 'info' | 'model';
  /** The config key this reads and writes, e.g. ['modes','planning','main','model']. */
  keyPath: readonly string[];
  /** One line of help under the field. */
  detail?: string;
  /** Shown while the field is unset, in place of a value. */
  placeholder?: string;
  /** The closed set a 'select' offers, when the plugin knows it. */
  options?: readonly SettingsFieldOption[];
  /**
   * An option set the host supplies instead. A model picker needs the machine's
   * authenticated models, which no plugin can enumerate from the browser; a
   * host that cannot answer leaves the field as free text.
   */
  optionsFrom?: 'models';
  /**
   * The id of a section `groups` entry this field belongs to. Distinct from the
   * option-level `group`, which is a heading inside a select. A host without
   * groups ignores it and draws fields in declared order.
   */
  group?: string;
  /** Draws a 'select' as radio cards, each option's `detail` as its second line. */
  presentation?: 'cards';
  /** Display only: the option shown checked while the key is unset. Never written. */
  defaultValue?: string;
  /**
   * For kind 'model': the thinking key saved beside the model key. A tier clears
   * it; Custom writes the chosen level or clears it for the model's default.
   * Omitted when the setting has no thinking, so Custom shows only the model.
   */
  thinkingKeyPath?: readonly string[];
  /** For kind 'model', display only: the tier marked Default and shown while unset. Never written. */
  defaultTier?: 'fast' | 'standard' | 'strong';
  /** For kind 'model' with no default tier: the trigger text while unset, such as "Session model". */
  inheritLabel?: string;
}
export interface SettingsFieldOption {
  value: string;
  label: string;
  /** Groups entries under a heading, as providers group their models. */
  group?: string;
  /** The second line of a card, when the field uses `presentation: 'cards'`. */
  detail?: string;
}
/** One repository the host has admitted into repository-scoped settings. */
export interface RepositorySettingsRepository {
  /** Opaque hub-issued identity. Package APIs resolve this through PoApiContext. */
  id: string;
  /** Last path segment, for compact pickers and headings. */
  name: string;
  /** Display-only absolute path. APIs must use id rather than trusting this value. */
  path: string;
  /** True while at least one session is open inside this repository. */
  active: boolean;
}

/** Props for a package panel placed inside the host's repository control plane. */
export interface RepositorySettingsPanelProps {
  repository: RepositorySettingsRepository | null;
  /** Same-origin request routed through the host's sealed transport when remote. */
  request: (input: string, init?: RequestInit) => Promise<Response>;
  /** The same transport, retrying once after the host's fresh passkey gesture. */
  requestWithStepUp: (input: string, init?: RequestInit) => Promise<Response>;
}

/** One package-owned panel below the host's repository selection controls. */
export interface RepositorySettingsPanelContribution {
  label: string;
  detail: string;
  /** Plugin display name. Show this workspace's panel on its installed plugin page. */
  pluginPage?: string;
  /** Sort position below the host controls; lower first, then plugin id. */
  order?: number;
  /** Mark beside the label in the settings menu; the host falls back to sliders. */
  icon?: ComponentType<{ className?: string }>;
  /** `'extensions'`: drawn as a tab of the workspace Extensions page, beside the host Extensions page's twin. */
  menuGroup?: 'extensions';
  component: ComponentType<RepositorySettingsPanelProps>;
}

/**
 * A page in cockpit settings, contributed by the package that owns the
 * settings on it. The id is the URL segment (/settings/:id), so it is unique
 * across plugins; a collision is an install diagnostic and the first wins.
 */
export interface SettingsSectionContribution {
  /** Presentation only. Native authority is enforced by the server. */
  desktopOnly?: boolean;
  id: string;
  label: string;
  detail: string;
  /** Resolve presentation copy when settings render, not when the plugin installs. */
  translateCopy?: (t: (key: string, fallback: string) => string) => { label: string; detail: string };
  /** Sort position in the settings menu; lower first, id breaks ties. */
  order?: number;
  /** Mark beside the label in the settings menu; the host falls back to sliders. */
  icon?: ComponentType<{ className?: string }>;
  fields: readonly SettingsFieldContribution[];
  /**
   * Titled groups drawn in declared order; fields name one by `group`. Without
   * groups the page is one flat card.
   */
  groups?: readonly SettingsSectionGroup[];
}

/** One titled group on a settings page. */
export interface SettingsSectionGroup {
  id: string;
  label: string;
  detail?: string;
  /** A provider id whose sign-in state the host shows as the group's first row. */
  signInProvider?: string;
}

/**
 * Props for a settings page a package draws itself. The transport is the
 * host's, because only the host knows whether the page is being read over a
 * tunnel and what to seal.
 */
/** Deep-link section anchor within Settings > Providers. */
export type ProviderSettingsAnchor = 'openai-codex' | 'po-features' | 'chat-models';

/** Optional target details when opening a settings page such as Providers. */
export interface OpenSettingsOptions {
  /** Initial Vault browsing target on this host. Omit for Default. */
  environmentId?: string;
  anchor?: ProviderSettingsAnchor;
  providerId?: string;
}

export interface SettingsPanelProps {
  /** Initial Vault browsing target on this host. Omit for Default. */
  environmentId?: string;
  /** A host may deny edits. Never grants authority in place of the Vault snapshot. */
  canManageVault?: boolean;
  /** A panel-owned slot, resolved only against the supplying host. */
  renderSlot?: (slot: string, props: object) => ReactNode;
  /** Whether settings are served by the signed-in Cloud worker. */
  isSignedInWorkerOrigin?: boolean;
  /** Optional host image picker. Returns a bounded PNG/JPEG/GIF/WebP data URL, or null on cancellation. Never uploads. */
  pickAvatar?: () => Promise<string | null>;
  /** Same-origin request routed through the host's sealed transport when remote. */
  request: (input: string, init?: RequestInit) => Promise<Response>;
  /** The same transport, retrying once after the host's fresh passkey gesture. */
  requestWithStepUp: (input: string, init?: RequestInit) => Promise<Response>;
  /**
   * Host navigation to another settings page, such as the sign-in a panel
   * needs. Matches the slot props' `openSettings`; absent where the host has none.
   */
  openSettings?: (section: string, options?: OpenSettingsOptions) => void;
  /** The live sessions on this computer, in rail order, read when called. Absent in hosts without a session list. */
  listSessions?: () => readonly WebPluginSessionOption[];
  /** The focused session, so a session picker can start on it. */
  activeSessionId?: string | null;
}

/**
 * A settings page a package draws itself.
 *
 * A contributed section is data because the host owns what a plugin cannot:
 * which file an edit lands in. That reasoning runs out when a page has
 * nothing to write, or when a host draws a page the section fields cannot
 * shape. A page whose content is a chart, a table, or a layout of its own
 * takes a component and the host's transport, exactly as a repository panel
 * does, and gives up the scope switch. A panel that writes owns its own
 * write plumbing: it saves global keys through `requestWithStepUp`, as the
 * native Voice page does. A package that needs both contributes both, and the
 * two appear in the menu as two pages.
 */
export interface SettingsPanelContribution {
  /** Hidden when Settings is served from the signed-in account site (Po Cloud), whose host cannot serve this panel. */
  localOnly?: boolean;
  /** The URL segment (/settings/:id) and testid suffix; unique across plugins. */
  id: string;
  label: string;
  detail: string;
  /** Plugin display name. Show this host panel on its installed plugin page. */
  pluginPage?: string;
  /** Square artwork for the plugin catalog, independent of the settings menu icon. */
  logo?: string;
  /** Sort position in the settings menu; lower first, id breaks ties. */
  order?: number;
  /** Mark beside the label in the settings menu; the host falls back to sliders. */
  icon?: ComponentType<{ className?: string }>;
  /**
   * `general` lists the page with the host's own pages instead of under "from plugins", for a
   * page that configures Po itself rather than the package that draws it. `global` lists this
   * host's page under Global, beside the account pages, for a page about the person.
   * `extensions` draws the panel as a section of the host's Extensions page, below its presets,
   * instead of as a menu entry of its own, for a page about what sessions load. A host without an
   * Extensions page lists it as its own page.
   */
  menuGroup?: 'general' | 'global' | 'extensions';
  component: ComponentType<SettingsPanelProps>;
  /**
   * A short state line the host shows beside the label in the settings list, such as "On · Studio".
   * Read through the host's transport when the list opens; undefined or a failure shows nothing.
   */
  summary?: (request: SettingsPanelProps['request']) => Promise<string | undefined>;
}
