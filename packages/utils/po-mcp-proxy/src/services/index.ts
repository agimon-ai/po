/**
 * Services Barrel Export
 *
 * This file exports all services for convenient importing.
 * Add new service exports here as you create them.
 */

export type {
  ConfigFetcherOptions,
  ConfigMergeStrategy,
  ConfigSource,
  ConfigSourceFormat,
} from './ConfigFetcherService';
// Configuration & Discovery Services
export { ConfigFetcherService } from './ConfigFetcherService';
export { type DefinitionsCacheInspection, DefinitionsCacheService } from './DefinitionsCacheService';
export type { LoggerLike, ProxyLoggerHandle, ProxyLoggerOptions } from './logger';
export { createProxyLogger } from './logger';

// Runtime & Connection Lifecycle Services
export {
  isAuthError,
  type McpClientLifecycleState,
  type McpClientManagerAuthOptions,
  McpClientManagerService,
  type McpServerState,
  type McpServerStateChange,
} from './McpClientManagerService';
// Output Safety Services
export {
  DEFAULT_OUTPUT_MAX_BYTES,
  DEFAULT_OUTPUT_MAX_LINES,
  DEFAULT_STRUCTURED_MAX_BYTES,
  OUTPUT_GUARD_ENV_VAR,
  type OutputGuardOptions,
  type OutputGuardReport,
  OutputGuardService,
  resolveOutputGuardOptions,
} from './OutputGuardService';
// Package Prefetch Services
export {
  type PackageInfo,
  type PackageManager,
  type PrefetchResult,
  PrefetchService,
  type PrefetchServiceConfig,
  type PrefetchSummary,
} from './PrefetchService';
export { RuntimeStateService } from './RuntimeStateService';
// Skill Services
export { SkillService } from './SkillService';
export type { StopServerRequest, StopServerResult } from './StopServerService';
export { StopServerService } from './StopServerService';
