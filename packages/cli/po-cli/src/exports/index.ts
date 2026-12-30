/**
 * @agimon-ai/po-cli
 *
 * po is an opinionated, context light, lazy config agent inspired by po
 * emacs.
 *
 * DESIGN PRINCIPLES:
 * - Barrel exports for a clean API surface
 * - Explicit public API definition
 * - Executable Pi entries are published separately under extensions.
 */

// CLI Core - application, argument parsing, and the command framework
/**
 * CLI Application Exports
 */

export { CliApp, runCli, runHarness } from '../cli/cliApp';
// Published so a session server settles the same option matrix the launcher
// does, instead of shelling out to the CLI purely to parse arguments.
export { resolveHarnessOptions, type ResolveHarnessOptionsInput } from '../cli/harnessOptions';
export { doctorHelp, HARNESS_VERSION, initHelp, printHelp, syncHelp } from '../cli/help';
export { parseHarnessArgs } from '../cli/options';
export { informationalRequest, KNOWN_COMMANDS, type KnownCommand, routeCommand, wantsHelp } from '../cli/router';

/**
 * Commands Exports
 */

export { BaseCommand } from '../cli/commands/baseCommand';
export { DoctorCommand, type DoctorOutput } from '../cli/commands/doctor';
export { EmitMcpCommand } from '../cli/commands/emit-mcp';
export { ExplainCommand, explainMatrix, type MatrixExplanation } from '../cli/commands/explain';
export { InitCommand } from '../cli/commands/init';
export { SyncCommand, type SyncCommandOptions } from '../cli/commands/sync';
export { formatSyncResult, type SyncReport, type SyncResult } from '../composition/syncService';

// Configuration - the .po mode, profile, and theme surfaces
/**
 * Configuration for `.po`, plus the resolved process state.
 *
 * Profiles (persona and env), layers (behavior), domains (content), and the default theme are loaded from
 * disk per run. harnessState is the other direction: the already-resolved
 * matrix as the child process reads it back out of the environment.
 */

export {
  PO_DIR,
  type DomainDefinition,
  type DomainManifest,
  type DomainMcpAllowlist,
  type DomainPlugin,
  domainCompletionItems,
  domainCompletionPrefix,
  type PluginEntry,
} from '@agimon-ai/po-config/domains';
export {
  type LayerDefinition,
  type LayerPackage,
  type LayerPackageConfig,
  type LayerResolvers,
  layerEntries,
  type PresetsConfig,
  type ResolvedPackageConfiguration,
  resolveLayers,
  resolvePackageConfigurations,
} from '@agimon-ai/po-config/presets';
export {
  type AgentProfile,
  applyProfileEnvironment,
  PERSONA_FILES,
  replaceProfileEnvironment,
} from '@agimon-ai/po-config/profiles';
export { DEFAULT_THEME, DEFAULT_THEME_NAME, writeDefaultThemeFile } from '@agimon-ai/po-ui/theme';
export {
  HARNESS_STATE_KEYS,
  HARNESS_STATE_POINTER,
  type HarnessState,
  projectHarnessEnvironment,
  readHarnessState,
  requireHarnessPaths,
  requireHarnessRoot,
  resetHarnessStore,
} from '../composition/harnessState';
export {
  applyProjectTrust,
  type PoConfig,
  hasProjectTrustOption,
  loadPoConfig,
  type ProjectTrust,
} from '../composition/projectTrust';

// Services - matrix resolution and session composition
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
// ModeCatalogHost itself now lives in @agimon-ai/po-mode/transition,
// where the packages that consume it can reach it without depending on the host.
export { createModeCatalogHost, type ModeCatalogHostOptions } from '@agimon-ai/po-mode/catalog';
export { adaptAgentDefinition, DISPATCHER_AGENT_NAME, mergeMcpConfigsAsync } from '@agimon-ai/po-domain/resources';

// Interfaces - TypeScript contracts and types
export type { HarnessOptions, ParsedHarnessArgs } from '../composition/types/harness';
export type { HarnessResourceOptions } from '../composition/domainStaging';
export type { HarnessResources } from '@agimon-ai/po-domain/resources';
// Utilities - module and repository resolution
/**
 * Utility Exports
 */

export { findRepositoryRoot, isRepositoryRoot } from '../composition/repository';
