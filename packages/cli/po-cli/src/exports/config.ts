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
