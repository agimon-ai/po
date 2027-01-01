/**
 * The fixed Po host packages: every composition loads them, no layer may select one as a feature,
 * and `@agimon-ai/po-cli` declares each as a dependency.
 *
 * Defined once here for the CLI and its tests. The lint plugin cannot depend on po-core, so it keeps
 * a copy that its tests hold to this list.
 */
export const FIXED_CORE_PACKAGES = [
  '@agimon-ai/po-cli',
  '@agimon-ai/po-approval',
  '@agimon-ai/po-artifact',
  '@agimon-ai/po-audit-trail',
  '@agimon-ai/po-author',
  '@agimon-ai/po-autocompact',
  '@agimon-ai/po-autostop',
  '@agimon-ai/po-blocker',
  '@agimon-ai/po-builtin-tools',
  '@agimon-ai/po-cache',
  '@agimon-ai/po-config',
  '@agimon-ai/po-db',
  '@agimon-ai/po-domain',
  '@agimon-ai/po-environment',
  '@agimon-ai/po-federation',
  '@agimon-ai/po-home',
  '@agimon-ai/po-infinite-canvas',
  '@agimon-ai/po-intelligence',
  '@agimon-ai/po-lang',
  '@agimon-ai/po-mode',
  '@agimon-ai/po-notification',
  '@agimon-ai/po-preset',
  '@agimon-ai/po-profile',
  '@agimon-ai/po-pi-extension',
  '@agimon-ai/po-registry',
  '@agimon-ai/po-remote',
  '@agimon-ai/po-review',
  '@agimon-ai/po-scaffold',
  '@agimon-ai/po-network',
  '@agimon-ai/po-session-mcp',
  '@agimon-ai/po-skill',
  '@agimon-ai/po-ui',
  '@agimon-ai/po-vault',
  '@agimon-ai/po-wake',
] as const;
