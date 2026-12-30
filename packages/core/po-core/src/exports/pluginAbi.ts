// The Mode A plugin ABI. Plugin bundles keep this subpath and `effect` external, so the host and every
// plugin share one copy of the tags, errors and helpers below.
export {
  acquireLazyServiceExecution,
  asContribution,
  buildContribution,
  defineActivity,
  defineChannel,
  defineCommand,
  defineContribution,
  defineHook,
  defineLazyService,
  defineLazyServiceContract,
  defineMethod,
  defineReadinessContract,
  defineRoot,
  defineRoute,
  defineRoutedContribution,
  defineServerCommand,
  defineServerTool,
  defineService,
  defineServiceContract,
  defineTool,
  getLazyServiceRuntime,
  isPoEffectContribution,
  isPoEffectRoot,
  isPoLazyServiceLayer,
  isPoLazyServiceTag,
  isPoReadinessContract,
  PO_EFFECT_CONTRIBUTION,
  PO_EFFECT_ROOT,
  PO_LAZY_SERVICE_DESCRIPTOR,
  PO_LAZY_SERVICE_RUNTIME,
  PO_READINESS_CONTRACT,
  withLazyServiceExecution,
} from '../extensions/effectExtensionFile';
export { defineSharedResource, defineSharedResourceContract } from '../extensions/sharedResource';
export type { PoSharedResource, PoSharedResourceContract } from '../extensions/sharedResource';
export type { PoRecovery } from '../extensions/layerRecovery';
export { definePackageResource } from '../services/packageResource';
export type {
  AnyPoReadinessEntry,
  PoActivityOptions,
  PoAuthored,
  PoEffectContribution,
  PoEffectRoot,
  PoEffectRootOptions,
  PoEffectSurface,
  PoLazyServiceContractOptions,
  PoLazyServiceContractTag,
  PoLazyServiceDefinition,
  PoLazyServiceDescriptor,
  PoLazyServiceRuntime,
  PoLazyServiceShape,
  PoLazyServiceTagMetadata,
  PoReadinessContract,
  PoReadinessContractOptions,
  PoReadinessDegradation,
  PoReadinessEntry,
  PoReadinessMode,
  PoReadinessPrerequisite,
  PoRootIdentity,
} from '../extensions/effectExtensionFile';
export {
  defineEffectServerPlugin,
  gateAt,
  gateLoaderAt,
  gateProvides,
  gateRoot,
  isPoEffectServerPlugin,
  PO_EFFECT_SERVER_PLUGIN,
  withIdentity,
} from '../extensions/effectServerPlugin';
export type {
  PoEffectServerLevel,
  PoEffectServerPlugin,
  PoEffectServerPluginDefinition,
  PoLoaderSurfaceGate,
  PoProvideGate,
  PoRootGate,
  PoRootGrants,
  PoScopesVisibleAt,
  PoSurfaceGate,
} from '../extensions/effectServerPlugin';
export {
  ApprovalPendingError,
  PluginCycleError,
  PluginGenerationFaultError,
  PluginMountError,
  PluginRetiredError,
  PluginShutdownTimeoutError,
  PolicyDeniedError,
  ScopeViolationError,
  ServiceUnavailableError,
} from '../dataTypes/effectErrors';
export type { PoCapabilityError } from '../dataTypes/effectErrors';
export { PO_PLUGIN_ABI_VERSION, PoInvocation, type PoInvocationService, pluginManifest } from '../schemas/pluginAbi';
export type { PoExtensionContext } from '../schemas/pluginAbi';
export { runCleanups } from '../services/pluginLifecycle';
export type {
  HookMetadata,
  PathSupplied,
  PoEffectPlugin,
  PoInjectDeclaration,
  PoInjectPolicy,
  PoPluginManifest,
} from '../schemas/pluginAbi';
export type {
  AnyPoServiceTag,
  PoServiceIdentity,
  PoServiceRequirement,
  PoServiceShape,
  PoServiceTag,
  PoServiceTagMetadata,
  PoServiceTagOptions,
} from '../schemas/serviceTag';
export type { ProviderRequestObservation } from '../types/server/providerRequest';
