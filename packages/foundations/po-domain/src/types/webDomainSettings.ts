import type { MarketplacePluginPin } from '@agimon-ai/po-config/domains';

/** Where a plugin in the settings list came from. */
export type DomainPluginOrigin =
  | { kind: 'uploaded' }
  | { kind: 'marketplace'; marketplace: string }
  | { kind: 'folder'; path: string }
  | { kind: 'remote'; source: string };

/**
 * A Codex or Claude Code plugin as the Plugins settings page shows it: what it brings
 * (skills and MCP servers, the parts Po loads), which domains admit it, and whether it is on.
 */
export interface DomainPluginSummary {
  name: string;
  version?: string;
  /** Exact host-approved release. Catalog refresh never changes this receipt. */
  installed?: MarketplacePluginPin;
  /** Candidate for a separate explicit update confirmation, not a toggle effect. */
  update?: MarketplacePluginPin;
  description?: string;
  origin: DomainPluginOrigin;
  skills: readonly string[];
  mcpServers: readonly string[];
  /** Hooks the plugin declares. Po does not run them; the page says so rather than hiding them. */
  hooks: number;
  /** Domains in `~/.po/domains.yaml` whose `plugins` list names this plugin. Empty means standalone. */
  domains: readonly string[];
  /**
   * Whether it loads. A plugin in a domain is on unless `plugins.disabled` names it; a standalone
   * one is on only while `plugins.standalone` names it, and then loads in every session.
   */
  enabled: boolean;
  /** Only a plugin uploaded here can be deleted; any other is turned off instead. */
  deletable: boolean;
  /** A remote plugin Po has not downloaded yet, so its skills and servers are unknown. */
  missing?: boolean;
}

/** One domain from `~/.po/domains.yaml`, with the plugin names it admits. */
export interface DomainSummary {
  name: string;
  description?: string;
  plugins: readonly string[];
  /** On a workspace's page: defined by the computer's personal file, not the workspace's own. */
  inherited?: boolean;
}

/** Everything Settings > Plugins draws. */
export interface PluginSettingsView {
  domains: DomainSummary[];
  plugins: DomainPluginSummary[];
}

/** What an uploaded archive holds, read before anything is written. */
export interface PluginUploadPreview {
  plugin: DomainPluginSummary;
  /** Where Po would keep the unpacked plugin. */
  destination: string;
}

/** Query parameter listing the domains an upload joins, comma separated (domain names have no commas). */
export const PLUGIN_UPLOAD_DOMAINS_QUERY = 'domains';
/** Query parameter naming a domain to create for an upload. */
export const PLUGIN_UPLOAD_NEW_DOMAIN_QUERY = 'newDomain';
/** The largest archive the upload accepts, under the hub's 8 MiB body limit after base64 sealing. */
export const PLUGIN_UPLOAD_MAX_BYTES = 6 * 1024 * 1024;
