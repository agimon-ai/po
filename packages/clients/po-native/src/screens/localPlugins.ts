import { t } from '@agimon-ai/po-core/native';
import { localPluginEntries, localPluginPageId } from '@agimon-ai/po-web-dashboard/core';
import type { CatalogLayer, PluginEntry } from '@agimon-ai/po-web-dashboard/types';

import type { NativeCatalog } from '../services/settingsApi';

/*
 * A setting moves only when the selected computer can name its plugin destination:
 * its installed curated layer's screen, or else a local plugin's own. One computer's registry feeds all of
 * it, so a page is only ever opened on the computer that owns it.
 */

interface LocalPanel {
  id: string;
  label: string;
  pluginId: string;
  pluginPage?: string;
  detail: string;
  groups?: readonly { signInProvider?: string }[];
}

/** What one computer's registry reports: its settings pages and the plugins installed there. */
export interface LocalPluginSources {
  panels: readonly LocalPanel[];
  installed: readonly { id: string; packageName?: string }[];
}

export const NO_LOCAL_PLUGINS: LocalPluginSources = { panels: [], installed: [] };

/** Waits for the catalog: only it tells a local plugin from a curated one. */
export function localEntries(
  sources: LocalPluginSources,
  layers: readonly CatalogLayer[] | undefined,
  tiers?: NativeCatalog['packageTiers'],
): PluginEntry[] {
  if (layers === undefined) return [];
  const pages = sources.panels
    .filter((panel) => pluginPageOf(panel, sources.installed, layers, tiers)?.startsWith('local:'))
    .map((panel) => ({ ...panel, pluginPage: panel.pluginPage?.trim() || panel.label }));
  return localPluginEntries(pages, sources.installed, layers).map((entry) => {
    const pkg = sources.installed.find((owner) => owner.id === entry.localPluginId)?.packageName;
    const tier = pkg && tierOf(tiers, pkg);
    return tier === 'default' || tier === 'mode'
      ? { ...entry, category: t('native.pluginCatalog.builtIn', 'Built in') }
      : entry;
  });
}

function tierOf(tiers: NativeCatalog['packageTiers'], name: string) {
  return tiers && Object.hasOwn(tiers, name) ? tiers[name] : undefined;
}

/** These two editors are built into the app rather than contributed as native panels. */
export function nativeBuiltInSettings(tiers: NativeCatalog['packageTiers']) {
  return [
    {
      id: 'SettingsMcp' as const,
      pluginId: 'mcp',
      packageName: '@agimon-ai/po-mcp',
      label: t('native.settings.mcpServers', 'MCP servers'),
      detail: t('native.settings.mcpServers.pluginDetail', 'Manage the servers Po can use.'),
    },
    {
      id: 'SettingsMetrics' as const,
      pluginId: 'log',
      packageName: '@agimon-ai/po-log',
      label: t('native.settings.metrics', 'Metrics'),
      detail: t('native.settings.metrics.value', 'Tokens and recurring failures'),
    },
  ].filter(({ packageName }) => tierOf(tiers, packageName) === 'default');
}

/**
 * The installed curated layer or local plugin that owns an editor. With no tier data, preserve explicit opt-ins.
 */
export function pluginPageOf(
  panel: Pick<LocalPanel, 'pluginId' | 'pluginPage'>,
  installed: LocalPluginSources['installed'],
  layers: readonly CatalogLayer[] | undefined,
  tiers?: NativeCatalog['packageTiers'],
): string | undefined {
  const plugin = installed.find(({ id }) => id === panel.pluginId);
  if (layers === undefined || plugin === undefined) return undefined;
  const name = plugin.packageName;
  const layer =
    name === undefined
      ? undefined
      : layers.find((candidate) => candidate.installed && candidate.packages.includes(name));
  const tier = name === undefined || tiers === undefined ? undefined : (tierOf(tiers, name) ?? layer?.tier ?? 'plugin');
  if (tier === 'core' || tier === 'foundation' || (tier === undefined && !panel.pluginPage?.trim())) return undefined;
  return layer?.id ?? localPluginPageId(panel.pluginId);
}

export type HostMetricsDestination =
  | { readonly kind: 'panel'; readonly panelId: string; readonly label: string }
  | { readonly kind: 'legacy' }
  | { readonly kind: 'none' };

/**
 * Single host-local availability resolver for Metrics across Settings, Plugin Detail,
 * and tool-card navigation: contributed `po-log` panel when advertised, legacy fallback
 * only for a confirmed older host with `@agimon-ai/po-log`, neither otherwise.
 */
export function resolveHostMetricsDestination(input: {
  hostPanels: readonly Pick<LocalPanel, 'id' | 'pluginId' | 'label'>[];
  installed: LocalPluginSources['installed'];
  tiers?: NativeCatalog['packageTiers'];
}): HostMetricsDestination {
  const contributed = input.hostPanels.find(
    (panel) => panel.id === 'metrics' || (panel.pluginId === 'log' && panel.id.includes('metrics')),
  );
  if (contributed !== undefined) {
    return { kind: 'panel', panelId: contributed.id, label: contributed.label };
  }
  const hasLogInstalled =
    input.installed.some((item) => item.packageName === '@agimon-ai/po-log' || item.id === 'log') ||
    tierOf(input.tiers, '@agimon-ai/po-log') === 'default';
  return hasLogInstalled ? { kind: 'legacy' } : { kind: 'none' };
}

/** Built-ins a plugin page has taken over, counted only against the catalog of the computer Settings names.
 * With no named computer the catalog is the implicit session's, so no row is hidden on its word.
 */
export function movedBuiltInSettings(tiers: NativeCatalog['packageTiers'], settingsHost: string | undefined) {
  return settingsHost === undefined ? [] : nativeBuiltInSettings(tiers);
}

/**
 * On a Po Cloud computer, which has no local runtime, local-only panels and fields are left out, and a
 * section left with no fields goes too, as the web's Worker shell does.
 */
export function withoutLocalOnly<
  P extends { localOnly?: boolean },
  S extends { fields: readonly { localOnly?: boolean }[] },
>(panels: readonly P[], sections: readonly S[], cloud: boolean): { panels: P[]; sections: S[] } {
  if (!cloud) return { panels: [...panels], sections: [...sections] };
  return {
    panels: panels.filter((panel) => panel.localOnly !== true),
    sections: sections
      .map((section) => ({ ...section, fields: section.fields.filter((field) => field.localOnly !== true) }))
      .filter((section) => section.fields.length > 0),
  };
}
