import { t } from '@agimon-ai/po-core/web';

import type {
  CatalogLayer,
  ExternalPluginsView,
  ExternalServerRow,
  ExternalServerStatus,
  InstallOperation,
  McpCatalogWire,
  PluginEntry,
  PluginIconKey,
  PluginScope,
  PluginSetup,
  PresetSummary,
} from '../../types/plugins';
import type { SettingsPresetsView } from '../../types/settings';
import { splitHostId } from './hostIdentity';

const ICONS: ReadonlySet<string> = new Set<PluginIconKey>([
  'image',
  'calendar',
  'users',
  'globe',
  'search',
  'branch',
  'palette',
  'task',
  'message',
  'puzzle',
  'smartphone',
]);
const SETTLED: ReadonlySet<InstallOperation['state']> = new Set(['succeeded', 'failed', 'cancelled']);
/** The download is done; what remains is joining the preset and loading the plugin. */
const FINISHING: ReadonlySet<InstallOperation['state']> = new Set(['committing', 'reconciling']);

/** The id a Codex or Claude Code plugin takes on the Plugins page, apart from curated layer ids. */
export const externalId = (name: string): string => `ext:${name}`;

export const localPluginPageId = (owner: string): string => `local:${splitHostId(owner)?.localId ?? owner}`;

/** Installed panels can have a detail page without becoming marketplace layers. */
export function localPluginEntries(
  panels: readonly {
    pluginId: string;
    pluginPage?: string;
    detail: string;
    icon?: PluginEntry['mark'];
    logo?: string;
  }[],
  installed: readonly { id: string; packageName?: string }[],
  catalog: readonly CatalogLayer[],
): PluginEntry[] {
  const entries = new Map<string, PluginEntry>();
  for (const panel of panels) {
    if (!panel.pluginPage?.trim() || entries.has(panel.pluginId)) continue;
    const plugin = installed.find(({ id }) => id === panel.pluginId);
    if (!plugin || catalog.some((layer) => layer.installed && layer.packages.includes(plugin.packageName ?? '')))
      continue;
    entries.set(panel.pluginId, {
      id: localPluginPageId(panel.pluginId),
      localPluginId: panel.pluginId,
      name: panel.pluginPage,
      description: panel.detail,
      category: t('webDashboard.plugins.category.local', 'Local plugins'),
      icon: 'puzzle',
      ...(panel.logo ? { logo: panel.logo } : {}),
      ...(panel.icon === undefined ? {} : { mark: panel.icon }),
      publisher: '',
      source: 'po',
      install: 'installed',
      setup: 'none',
      inPresets: [],
    });
  }
  return [...entries.values()];
}
function installOf(layer: CatalogLayer, operation: InstallOperation | undefined): PluginEntry['install'] {
  if (operation !== undefined && !SETTLED.has(operation.state)) return 'installing';
  if (operation?.state === 'failed') return 'failed';
  return layer.installed ? 'installed' : 'available';
}

/**
 * Everything the catalog draws, from what the host reported. A curated layer that can be neither
 * installed nor used is left out rather than offered with a button that cannot work.
 */
export function catalogEntries(input: {
  catalog: readonly CatalogLayer[];
  presets: SettingsPresetsView | undefined;
  external: ExternalPluginsView | undefined;
  setups: Readonly<Record<string, PluginSetup>>;
  installs: Readonly<Record<string, InstallOperation>>;
}): PluginEntry[] {
  const po = input.catalog
    .filter((layer) => layer.installed || layer.installable || input.installs[layer.id] !== undefined)
    .map((layer): PluginEntry => {
      const inPresets = (input.presets?.presets ?? [])
        .filter((preset) => preset.layers.some((entry) => entry.name === layer.id))
        .map((preset) => preset.name);
      return {
        id: layer.id,
        ...(layer.baseCatalog === true && !Object.hasOwn(layer, 'reviewedRuntime')
          ? { baseCatalogPackages: layer.packages }
          : {}),
        name: layer.name,
        description: layer.description,
        category: layer.category,
        icon: ICONS.has(layer.icon) ? (layer.icon as PluginIconKey) : 'puzzle',
        // Only an embedded image is drawn; anything else (a remote URL, say) is ignored.
        ...(layer.logo?.startsWith('data:image/') ? { logo: layer.logo } : {}),
        publisher: layer.publisher,
        ...(layer.version === undefined ? {} : { offeredVersion: layer.version }),
        ...(layer.developer === undefined ? {} : { developer: layer.developer }),
        ...(layer.requirements === undefined ? {} : { requirements: layer.requirements }),
        ...(layer.tools === undefined ? {} : { tools: layer.tools }),
        ...(layer.skills === undefined ? {} : { skills: layer.skills }),
        source: 'po',
        install: installOf(layer, input.installs[layer.id]),
        ...(FINISHING.has(input.installs[layer.id]?.state ?? 'queued') ? { finishing: true } : {}),
        setup: input.setups[layer.id] ?? 'none',
        inPresets,
        ...(inPresets.length > 0 && !inPresets.includes(input.presets?.defaultPreset ?? '')
          ? { outsideDefault: true }
          : {}),
      };
    });
  const external = (input.external?.plugins ?? []).map((plugin): PluginEntry => ({
    id: externalId(plugin.name),
    name: plugin.name,
    description: plugin.description ?? '',
    category: t('webDashboard.plugins.external.category', 'Codex and Claude'),
    icon: 'puzzle',
    publisher:
      plugin.origin.marketplace ??
      plugin.origin.source ??
      t('webDashboard.plugins.external.addedByYou', 'Added by you'),
    source: 'external',
    install: 'installed',
    setup: 'none',
    inPresets: [],
    // po-domain's `enabled` is the on/off switch: on inside its domains, or everywhere when it has none.
    domains: !plugin.enabled ? [] : plugin.domains.length > 0 ? plugin.domains : 'everywhere',
  }));
  return [...po, ...external];
}

/** Require both the card identity and a complete, duplicate-free package set, regardless of order. */
export function matchesShowcase(entry: PluginEntry, sample: { id: string; packages: readonly string[] }): boolean {
  const members = entry.baseCatalogPackages;
  if (
    entry.source !== 'po' ||
    entry.localPluginId !== undefined ||
    entry.id !== sample.id ||
    !Array.isArray(members) ||
    !members.length ||
    members.length !== sample.packages.length
  )
    return false;
  const expected = new Set(sample.packages);
  return expected.size === members.length && members.every((name) => expected.delete(name));
}

export function presetSummaries(view: SettingsPresetsView | undefined): PresetSummary[] {
  return (view?.presets ?? []).map((preset) => ({
    name: preset.name,
    description: preset.description,
    pluginIds: preset.layers.map((layer) => layer.name),
    isDefault: preset.name === view?.defaultPreset,
    ...(preset.overridesHost === true ? { overridesHost: true } : {}),
    ...(preset.inherited === true ? { inherited: true } : {}),
  }));
}

const SERVER_STATUS: Readonly<Record<string, ExternalServerStatus>> = {
  connected: 'connected',
  degraded: 'connected',
  'needs-auth': 'needs-sign-in',
  failed: 'failed',
};

/**
 * A plugin's MCP servers as one workspace's catalog sees them; it lists every domain's plugin servers,
 * loaded there or not. A missing key comes first: signing in cannot help a server whose config still
 * has a hole in it.
 *
 * When presenting a specific plugin, never borrow a same-named server's status, target or prompts.
 */
export function externalServerRows(
  names: readonly string[],
  catalog: McpCatalogWire | undefined,
  pluginName?: string,
): ExternalServerRow[] {
  return names.map((name) => {
    const matches = catalog?.servers.filter((candidate) => candidate.name === name);
    const server = matches?.length === 1 ? matches[0] : undefined;
    const owner = server?.pluginOwner;
    if (
      !server ||
      (pluginName !== undefined &&
        (owner?.pluginName !== pluginName ||
          typeof owner.pluginId !== 'string' ||
          !/^[a-f0-9]{64}$/u.test(owner.pluginId)))
    )
      return { name, status: 'not-checked', missingKeys: [] };
    const missingKeys = server.missingSecrets ?? [];
    const status = missingKeys.length > 0 ? 'needs-key' : (SERVER_STATUS[server.state] ?? 'not-checked');
    return {
      name,
      ...(pluginName !== undefined && owner ? { pluginOwner: { pluginName, pluginId: owner.pluginId } } : {}),
      ...(server.oauthEligible === true && !missingKeys.length && server.management?.kind !== 'local'
        ? { oauthEligible: true }
        : {}),
      ...(server.management?.kind === undefined ? {} : { kind: server.management.kind }),
      ...(server.management?.target === undefined ? {} : { target: server.management.target }),
      status,
      missingKeys,
      // A server missing its key fails to start; the missing key is the reason worth showing.
      ...(server.error === undefined || status !== 'failed' ? {} : { error: server.error }),
    };
  });
}

/** "Joins Everyday (host default)", "Joins Writing (this workspace)", or "Joins Review" for a chosen non-default preset. */
export function destinationOf(
  view: SettingsPresetsView | undefined,
  scope: PluginScope,
  target: 'legacy' | 'named' = 'legacy',
  chosen?: string,
): string {
  if (chosen !== undefined && view !== undefined && chosen !== view.defaultPreset)
    return t('webDashboard.plugins.destination.preset', 'Joins {preset}', { preset: chosen });
  const preset = view?.defaultPreset ?? t('webDashboard.plugins.destination.defaultPreset', 'your default preset');
  // Legacy unnamed adds (including native) still follow an inherited default to the host.
  const onHost =
    scope.kind === 'host' || (target === 'legacy' && view?.defaultHash !== undefined && view.defaultHash !== view.hash);
  return onHost
    ? t('webDashboard.plugins.destination.host', 'Joins {preset} (host default)', { preset })
    : t('webDashboard.plugins.destination.workspace', 'Joins {preset} (this workspace)', { preset });
}

/** Status reads in a row that may fail before a client stops waiting on an install: the host restarted or is gone. */
export const INSTALL_LOST_AFTER = 8;

/** Counts one failed status read of install `id`. True once the install is lost; its count then starts over. */
export function installReadLost(missed: Map<string, number>, id: string): boolean {
  const count = (missed.get(id) ?? 0) + 1;
  if (count < INSTALL_LOST_AFTER) {
    missed.set(id, count);
    return false;
  }
  missed.delete(id);
  return true;
}

export type InstalledPluginGroupKey = 'attention' | 'installing' | 'on' | 'off' | 'builtin';

export interface InstalledPluginGroup {
  key: InstalledPluginGroupKey;
  entries: PluginEntry[];
}

/** Sentence-case raw catalog categories ("creative" -> "Creative") while preserving localized labels. */
export function formatCategoryLabel(category: string): string {
  const trimmed = category.trim();
  if (trimmed === '') return category;
  return /^\p{Ll}/u.test(trimmed) ? trimmed.charAt(0).toUpperCase() + trimmed.slice(1) : trimmed;
}

/** Every entry that belongs on the Installed tab: installed, installing, failed, built-in, or external. */
export const isInstalledTabEntry = (entry: PluginEntry): boolean => entry.install !== 'available';

function isEntryOnInScope(entry: PluginEntry, preset?: string): boolean {
  if (entry.source === 'po')
    return preset === undefined ? entry.inPresets.length > 0 : entry.inPresets.includes(preset);
  return entry.domains === 'everywhere' || (Array.isArray(entry.domains) && entry.domains.length > 0);
}

/**
 * Partition installed-tab entries in priority order:
 * attention -> installing -> on in scope -> off in scope -> built in (shown as Default).
 * With `preset`, on and off are read against that one preset instead of any preset.
 * Empty buckets are omitted.
 */
export function groupInstalledEntries(
  entries: readonly PluginEntry[],
  options: { preset?: string } = {},
): InstalledPluginGroup[] {
  const buckets: Record<InstalledPluginGroupKey, PluginEntry[]> = {
    attention: [],
    installing: [],
    on: [],
    off: [],
    builtin: [],
  };
  for (const entry of entries) {
    if (!isInstalledTabEntry(entry)) continue;
    if ((entry.attention ?? 0) > 0 || entry.install === 'failed') {
      buckets.attention.push(entry);
    } else if (entry.install === 'installing') {
      buckets.installing.push(entry);
    } else if (entry.localPluginId !== undefined) {
      buckets.builtin.push(entry);
    } else if (isEntryOnInScope(entry, options.preset)) {
      buckets.on.push(entry);
    } else {
      buckets.off.push(entry);
    }
  }
  const order: readonly InstalledPluginGroupKey[] = ['attention', 'installing', 'on', 'off', 'builtin'];
  return order.flatMap((key) => (buckets[key].length > 0 ? [{ key, entries: buckets[key] }] : []));
}

/** Unique Po-plugin categories present in the given pool, preserving catalog order. */
export function categoriesFor(entries: readonly PluginEntry[]): string[] {
  return [...new Set(entries.filter((entry) => entry.source === 'po').map((entry) => entry.category))];
}

/** The free text search and category chips, applied the same way the stories do. */
export function filterEntries(
  entries: readonly PluginEntry[],
  query: string,
  category: string,
  all: string,
  external: string,
): PluginEntry[] {
  const needle = query.trim().toLowerCase();
  return entries.filter(
    (entry) =>
      (category === all || (category === external ? entry.source !== 'po' : entry.category === category)) &&
      (needle === '' ||
        `${entry.name} ${entry.description} ${entry.publisher} ${formatCategoryLabel(entry.category)} ${entry.category}`
          .toLowerCase()
          .includes(needle)),
  );
}

/** Settings-only and externally activated plugins have separate entry points, not preset switches. */
export function installedStorefront(entries: readonly PluginEntry[]) {
  const installed = entries.filter(isInstalledTabEntry);
  return {
    groups: groupInstalledEntries(
      installed.filter((entry) => entry.source === 'po' && entry.localPluginId === undefined),
    ),
    builtIn: installed.filter((entry) => entry.localPluginId !== undefined),
    external: installed.filter((entry) => entry.source !== 'po'),
  };
}
