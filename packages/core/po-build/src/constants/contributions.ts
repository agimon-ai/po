/**
 * Which contribution field each surface produces, per host and side.
 *
 * The surface names the concept; the host decides which array carries it.
 * A surface missing from a host's table is legitimately absent there, such
 * as api/ on MCP, and is skipped without complaint.
 */

/** A surface that produces nothing registrable, but is still published. */
export const NOT_A_CONTRIBUTION = '';

/** Data-only server declarations, never mounted as runtime contributions. */
export const MODEL_SURFACE = 'model';

export const SERVER_FIELDS: Readonly<Record<string, string>> = {
  tool: 'tools',
  'tool-restriction': 'toolRestrictions',
  command: 'commands',
  hook: 'hooks',
  api: 'api',
  channel: 'channels',
  method: 'methods',
  resource: 'resources',
};

export const MCP_FIELDS: Readonly<Record<string, string>> = {
  tool: 'tools',
  skill: 'skills',
  resource: 'uiResources',
};

export const WEB_FIELDS: Readonly<Record<string, string>> = {
  tool: 'toolRenderers',
  command: 'paletteCommands',
  mode: 'modes',
  channel: 'channels',
  tab: 'tabs',
  template: 'templates',
  onboarding: 'onboarding',
  dock: 'dockFaces',
  setting: 'settingsSections',
  slot: 'slots',
  // Every fill is a slot fill. The cockpit declares its own regions as slots
  // (overlay, rail, context, activity and so on), so the build tooling needs
  // to know none of their names.
  fill: 'fills',
  action: 'contextActions',
  'activity-group': 'activityGroups',
  leader: 'leaderBindings',
  'selection-axis': 'selectionAxes',
  lifecycle: 'start',
  'file-links': 'fileLinks',
  provider: 'provider',
  theme: 'themes',
  locale: 'locales',
  'repository-settings-panel': 'repositorySettingsPanel',
  api: NOT_A_CONTRIBUTION,
  method: NOT_A_CONTRIBUTION,
  store: NOT_A_CONTRIBUTION,
};

/**
 * The subset of the cockpit's fields the native app installs.
 *
 * The values match WEB_FIELDS because the native app reuses the cockpit's
 * plugin registry: a native plugin is a web plugin definition built from
 * `.native` files.
 */
export const NATIVE_FIELDS: Readonly<Record<string, string>> = {
  tool: 'toolRenderers',
  dock: 'dockFaces',
  tab: 'tabs',
  slot: 'slots',
  fill: 'fills',
  channel: 'channels',
  'activity-group': 'activityGroups',
  // Paths in message text and tool cards open the plugin's file view on the phone, as in the cockpit.
  'file-links': 'fileLinks',
  provider: 'provider',
  // The same named theme feeds the phone's Appearance screen when its colours are hex.
  theme: 'themes',
  locale: 'locales',
  'selection-axis': 'selectionAxes',
  setting: 'settingsSections',
  // Only the message shape: see NATIVE_ACTION_FIELDS.
  action: 'userMessageActions',
  lifecycle: 'start',
  // Its own field: a phone layout has a different contract from a cockpit template.
  template: 'nativeTemplates',
  onboarding: 'onboarding',
  store: NOT_A_CONTRIBUTION,
};

/** Disambiguates the two shapes a `setting/` file can take. */
export const SETTING_FIELDS: Readonly<Record<string, string>> = {
  section: 'settingsSections',
  panel: 'settingsPanels',
};

/** Disambiguates the two shapes an `action/` file can take. */
export const ACTION_FIELDS: Readonly<Record<string, string>> = {
  context: 'contextActions',
  message: 'userMessageActions',
};

/**
 * The `action/` shapes the native app installs. A phone has no context items,
 * so a context action, named or defaulted, stays unsupported there.
 */
export const NATIVE_ACTION_FIELDS: Readonly<Record<string, string>> = {
  message: 'userMessageActions',
};
