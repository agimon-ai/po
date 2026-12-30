/**
 * Services Exports
 */

export { buildHarnessContext, type HarnessContext, resolveHarnessProfile } from '../builders/cli/harnessContext';
// The layer installer is published so a session server can run the same
// preparation the CLI does without spawning it.
export { ensureLayerPackages, type EnsureLayerPackagesOptions } from '../composition/layerPackageInstaller';
// applyPreset, applyPersona and applyProfile are published by
// @agimon-ai/po-config/selectionSwitch, while domain staging is published
// by @agimon-ai/po-domain. These re-exports preserve the host's public API.
export { applyDomains, applyMcpAllowlist, collectResources, persistMcpConfig } from '../composition/domainStaging';
export { filterMcpServers, filterProxyConfig, PROXY_SERVER_NAME } from '@agimon-ai/po-domain/mcp';
// Mode catalog ownership belongs to the mode package.
export { createModeCatalogHost, type ModeCatalogHostOptions } from '@agimon-ai/po-mode/catalog';
export { adaptAgentDefinition, DISPATCHER_AGENT_NAME, mergeMcpConfigsAsync } from '@agimon-ai/po-domain/resources';
