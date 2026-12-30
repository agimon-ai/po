export {
  assertInspectionHandleAuthority,
  buildIntelligenceAuthorityContext,
  canonicalAuthorityPayload,
  checkForkContextForDestination,
  computeAuthorityFingerprint,
  createAuthorityPolicy,
  deriveCorrelatedAuthority,
  evaluatePreInferenceBarrier,
  intersectPermittedDestinations,
  isDestinationAllowedForAudience,
  isOrganizationalDestination,
  mostRestrictiveAudience,
  restrictAudience,
  sameAuthorityPartition,
  sha256Hex,
  validateAuthorityContext,
} from '../services/authority';
export { IntelligenceAuthorityError, type IntelligenceAuthorityErrorCode } from '../dataTypes/authorityErrors';
export type {
  IntelligenceAuthorityPolicy,
  IntelligenceAuthorityProjectionInput,
  IntelligenceBarrierBlockedItem,
  IntelligenceBarrierResult,
  IntelligenceCorrelationAuthorityResult,
  IntelligenceForkBlockedEntry,
  IntelligenceForkCheckResult,
  IntelligenceForkContextEntry,
  IntelligenceForkContextSource,
  IntelligenceHostCompositionInput,
  IntelligenceHostPartitionInput,
  IntelligenceHostPrincipalInput,
  IntelligenceHostSeatBinding,
  IntelligenceHostWorkspaceAdmission,
  IntelligenceInspectionHandleCheck,
} from '../services/authority/types';

export { createCircuitBreakerSeam, type CircuitBreakerOptions } from '../services/collection/circuitBreaker';
export { createCursorStore } from '../services/collection/cursors';
export type {
  CircuitBreakerState,
  ContributorCircuitBreaker,
  IntelligenceCollectionBudgets,
  IntelligenceCollectionOutcome,
  IntelligenceCollector,
  IntelligenceCollectOptions,
  IntelligenceCursorKey,
  IntelligenceCursorStore,
} from '../services/collection/types';

export { createContributorRegistry } from '../services/contributorRegistry';
export type {
  ContributorRegistry,
  ContributorRegistryOptions,
  RegisteredContributorEntry,
  RegistryInvalidationEvent,
  RegistryInvalidationKind,
  RegistryInvalidationListener,
} from '../services/contributorRegistry';

export type { CorrelatedOpportunityGroup, IntelligenceCorrelator } from '../services/correlation';
export { createIntelligenceEngine } from '../services/engine';
export type {
  IntelligenceEngine,
  IntelligenceEngineOptions,
  IntelligenceInspectionExecutionInput,
  IntelligenceInspectionExecutor,
  IntelligenceTraceCallOptions,
} from '../services/engine';
export {
  createIntelligenceNamespace,
  DEFAULT_INTELLIGENCE_NAMESPACE_LIMITS,
  INTELLIGENCE_NAMESPACE_DECLARATIONS,
  INTELLIGENCE_NAMESPACE_DEFAULT_SOURCE,
  INTELLIGENCE_NAMESPACE_GUIDE,
  INTELLIGENCE_NAMESPACE_NAME,
  mountIntelligenceNamespace,
} from '../services/intelligenceNamespace';
export { IntelligenceNamespaceError } from '../dataTypes/intelligenceNamespaceErrors';
export type {
  IntelligenceContributorLookupResult,
  IntelligenceContributorPage,
  IntelligenceContributorsInput,
  IntelligenceInspectInput,
  IntelligenceInspectionLookupResult,
  IntelligenceNamespaceApi,
  IntelligenceNamespaceFailureCode,
  IntelligenceNamespaceLimits,
  IntelligenceNamespaceMember,
  IntelligenceNamespaceOptions,
  MountIntelligenceNamespaceOptions,
} from '../services/intelligenceNamespace';
export {
  buildSourceAliasAllowlist,
  classifyInspectError,
  createIntelligenceTelemetry,
  DEFAULT_APPROVED_SOURCE_ALIASES,
  estimatePacketTokens,
  INTELLIGENCE_LATENCY_BUCKETS,
  INTELLIGENCE_SPAN_NAME,
  INTELLIGENCE_TELEMETRY_EVENT,
  latencyBucket,
  sanitizeIntelligenceUsage,
  sanitizeSourceAlias,
} from '../services/intelligenceTelemetry';
export type {
  IntelligenceCollectionCompletenessMetric,
  IntelligenceCollectionOutcomeMetric,
  IntelligenceCollectMetricInput,
  IntelligenceContributorMetricInput,
  IntelligenceContributorOutcomeMetric,
  IntelligenceDispositionMetricInput,
  IntelligenceDispositionOutcomeMetric,
  IntelligenceInspectMetricInput,
  IntelligenceInspectOutcomeMetric,
  IntelligenceLatencyBucket,
  IntelligenceLatencyHistogramSnapshot,
  IntelligenceMetricsSnapshot,
  IntelligencePacketMetricInput,
  IntelligenceRankMetricInput,
  IntelligenceRankOutcomeMetric,
  IntelligenceRetryOutcomeMetric,
  IntelligenceSanitizedUsage,
  IntelligenceSpanRunnerOptions,
  IntelligenceTelemetry,
  IntelligenceTelemetryEvent,
  IntelligenceTelemetryEventKind,
  IntelligenceTelemetryOptions,
  IntelligenceTelemetrySink,
  IntelligenceUsageTotalsSnapshot,
} from '../services/intelligenceTelemetry';
export type { IntelligenceRanker, RankedOpportunity, RankingWeights } from '../services/ranking';
export type { IntelligenceRecordAdapter, LegacyWakeRecordInput } from '../services/recordAdapter';
export type { IntelligenceRevalidator } from '../services/revalidation';

export { createSteeringPacketCache } from '../services/steeringPacket';
export type {
  SteeringPacketAssembler,
  SteeringPacketBudget,
  SteeringPacketCache,
  SteeringPacketCacheKey,
} from '../services/steeringPacket';

export type { IntelligenceSuppressor, SuppressionEvaluationResult } from '../services/suppression';
