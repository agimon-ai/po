import type { PoHeadlessSelection } from '@agimon-ai/po-core/headless';
import { PO_LATENT_CATALOG_CONTRACT, type PoLatentOffer } from '@agimon-ai/po-core/latentCatalog';
import type { PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';

import type { DomainSummary } from '../../types/webDomainSettings';
import { PLUGIN_NAMESPACE_SOURCE, searchPlugins, type PluginSearchResult } from '../pluginNamespace';
import { readPluginSettings, type PluginSettingsHost } from '../pluginSettings';

const MAX_DOMAINS = 50;
const DOMAIN_REASON = 'Only the person can switch domains. Ask them to select it with /domains.';

/** Catalog plugins and domains as latent offers: names, counts, and state only. */
export function domainLatentOffers(
  plugins: readonly PluginSearchResult[],
  domains: readonly DomainSummary[],
  selection: PoHeadlessSelection,
): readonly PoLatentOffer[] {
  return [
    ...plugins.map((plugin): PoLatentOffer => ({
      id: `catalog-plugin:${plugin.name}`,
      kind: 'catalog-plugin',
      label: plugin.name,
      description: plugin.description ?? `${plugin.skills.length} skills, ${plugin.mcpServers.length} MCP servers`,
      source: PLUGIN_NAMESPACE_SOURCE,
      active: plugin.active,
      approvable: plugin.approvable,
      ...(plugin.unavailableReason ? { unavailableReason: plugin.unavailableReason } : {}),
      ...(plugin.approvable
        ? { requestVia: 'plugins.enable', activationHint: `plugins.enable({ name: '${plugin.name}' })` }
        : {}),
    })),
    ...domains.slice(0, MAX_DOMAINS).map((domain): PoLatentOffer => ({
      id: `domain:${domain.name}`,
      kind: 'domain',
      label: domain.name,
      description: domain.description ?? `${domain.plugins.length} plugins`,
      source: PLUGIN_NAMESPACE_SOURCE,
      active: selection.domains.includes(domain.name),
      approvable: false,
      unavailableReason: DOMAIN_REASON,
      activationHint: '/domains',
    })),
  ];
}

/** Softly follows the session latent catalog; does nothing when no catalog is provided. */
export function publishDomainLatentOffers(
  scope: Pick<PoServerScopeService, 'follow'>,
  host: PluginSettingsHost,
  selection: () => PoHeadlessSelection,
): () => void {
  return scope.follow(PO_LATENT_CATALOG_CONTRACT, (catalog) =>
    catalog.register(PLUGIN_NAMESPACE_SOURCE, async () => {
      const current = selection();
      const [plugins, settings] = await Promise.all([searchPlugins(host, current), readPluginSettings(host)]);
      return domainLatentOffers(plugins, settings.domains, current);
    }),
  );
}
