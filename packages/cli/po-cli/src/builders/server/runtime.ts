import { createStandardFileSystem } from '@agimon-ai/po-agent/env';
import { APPROVAL_PARTICIPATION_CONTRACT } from '@agimon-ai/po-approval';
import { resolveWorkspaceArtifactDirectory } from '@agimon-ai/po-artifact/artifactFiles';
import {
  createSettingsApi,
  createAdmittedConfigSources,
  createWorkspaceConfigService,
  PO_SAVED_CONFIG_CONTRACT,
  PO_DIR,
  readAdmittedPoConfig,
} from '@agimon-ai/po-config';
import type { WorkspaceCoordinationDeclaration, WorkspaceDeclaration } from '@agimon-ai/po-config';
import {
  readWorkspaceDeclarations,
  readPoConfig,
  globalPoConfigDirectory,
  refreshGlobalSettingsCache,
  SESSION_MEMBER_ENVIRONMENT,
} from '@agimon-ai/po-config/config';
import { domainWatchTargets, listDomainNamesAsync } from '@agimon-ai/po-config/domains';
import { updateHarnessStateAsync } from '@agimon-ai/po-config/harnessStore';
import { readPresetsConfig, resolveLayers, writePreset } from '@agimon-ai/po-config/presets';
import { loadProfileCatalogAsync, loadProfileManagementCatalogAsync } from '@agimon-ai/po-config/profiles';
import { sanitizePluginDbPrefix } from '@agimon-ai/po-contract/db';
import {
  isPoLogLevelEnabled,
  ObservabilityLoggerLayer,
  resolvePoLogLevel,
  type PoEmitLogLevel,
} from '@agimon-ai/po-contract/observability';
import {
  PO_CALENDAR_HOST_PAIR_SERVICE,
  PO_FEDERATION_CLIENT_SERVICE,
  type PoFederationClient,
} from '@agimon-ai/po-core';
import { WORKSPACE_COORDINATION_REVISION } from '@agimon-ai/po-core/apiContracts';
import { PO_APPROVAL_CONTRACT } from '@agimon-ai/po-core/approval';
import { PO_BACKGROUND_WORK_CHANGED_EVENT, PO_BACKGROUND_WORK_CONTRACT } from '@agimon-ai/po-core/backgroundWork';
import { createClientDeviceRegistry, type PoClientDevice } from '@agimon-ai/po-core/clientDevices';
import {
  approvedExtensionLayers,
  PO_EXTENSIONS_STATE,
  type PoHeadlessRefreshAxis,
  type PoHeadlessSelection,
} from '@agimon-ai/po-core/headless';
import {
  bindNodeConsultStorage,
  createHeadlessHub,
  makeDiResourceIssues,
  makeSavedSessionServices,
  type HeadlessHub,
  type HeadlessHubOptions,
  type HeadlessHubSession,
  type HeadlessWorkspace,
} from '@agimon-ai/po-core/headlessHub';
import { sessionParticipation } from '@agimon-ai/po-core/headlessProtocol';
import type { HeadlessSessionHost, HeadlessSessionHostOptions } from '@agimon-ai/po-core/headlessSessionHost';
import { createHeadlessSessionManager } from '@agimon-ai/po-core/headlessSessionManager';
import {
  PO_SELF_IMPROVE_CONTRACT,
  PO_SESSION_ADMIN_CONTRACT,
  type PoPackageFailureRecord,
  type PoSelfImproveReloadResult,
} from '@agimon-ai/po-core/help';
import { listSavedSessionRecords, listSavedSessions } from '@agimon-ai/po-core/history';
import type {
  OpenSessionRecord,
  SavedSessionExecution,
  SavedSessionWindow,
  WorkspaceRecord,
} from '@agimon-ai/po-core/history';
import type {
  PoAppliedProfileIdentity,
  PoHubSessionReviveOptions,
  PoSessionAssistant,
  PoSessionRecoveryChange,
  PoSessionRecoveryCheckResult,
  PoWorkspaceReportsTo,
} from '@agimon-ai/po-core/hubChannel';
import {
  COORDINATOR_SESSION_PROVENANCE,
  PO_DELEGATION_AUTHORITY_CONTRACT,
  PO_ORG_CHART_PROJECTION_CONTRACT,
  PO_APPROVAL_PROGRESS_CONTRACT,
  PO_BLOCKER_PROGRESS_CONTRACT,
  PO_FEEDBACK_PROGRESS_CONTRACT,
  PO_TASK_PROGRESS_CONTRACT,
  PO_POSITION_RESULTS_CONTRACT,
  PO_POSITIONS_CONTRACT,
  type PoPositionResultsService,
  type PoPositionsService,
  PO_FEDERATED_DIRECTORY_CONTRACT,
  type FederatedDirectory,
  PoHubParentUnavailableError,
  WORKFLOW_STEP_SESSION_PROVENANCE,
  type PoDelegationAuthorityBinding,
  type PoDelegationAuthorityCheckResult,
  type PoDelegationAuthorityService,
  type PoOrgChartProjectionService,
} from '@agimon-ai/po-core/hubChannel';
import type {
  PoHubSessionApiRequest,
  PoHubSessionCreateRequest,
  PoHubSessionScope,
  PoHubSessionSelection,
  PoHubSessionService,
} from '@agimon-ai/po-core/hubChannel';
import { PO_INTELLIGENCE_AUTHORITY_CONTRACT } from '@agimon-ai/po-core/intelligence';
import type { LiveDesktopGrantContext } from '@agimon-ai/po-core/liveDesktop';
import { PO_COMPOSITION_LOCALES_CONTRACT, PO_LANG_CONTRACT } from '@agimon-ai/po-core/locale';
import {
  CODEX_PROVIDER_ID,
  createHostModelRuntime,
  createModelGatewayContainer,
  createNodeModelDependencies,
  createProviderCapabilities,
  type HostModelRuntime,
  PO_HOST_REQUESTS_CONTRACT,
  PO_MODEL_SETTINGS_CONTRACT,
  PO_PROVIDER_CAPABILITIES_CONTRACT,
  PO_SHARED_MODELS_CONTRACT,
  registerSharedModelProviders,
  type SharedModels,
  type ModelGatewayContainer,
} from '@agimon-ai/po-core/modelGateway';
import { createModelHealth, PO_MODEL_HEALTH_CONTRACT } from '@agimon-ai/po-core/modelTiers';
import { PO_OAUTH_REDIRECT_CONTRACT, PO_SHARE_FILE_REMOTE_OFF_MESSAGE } from '@agimon-ai/po-core/packageApi';
import type { PoApiHandler, PoHostMediaArbitration, PoPeerAgentRegistry } from '@agimon-ai/po-core/packageApi';
import type { PoApiMount, PoApiScope } from '@agimon-ai/po-core/packageApi';
import {
  serveSessionApis,
  type PackageApiServer,
  type PackageReconcileResult,
} from '@agimon-ai/po-core/packageApiServer';
import { PO_PERSON_TIME_ZONE_CONTRACT } from '@agimon-ai/po-core/personTimeZone';
import { PO_PI_EXTENSION_SUPPORT_CONTRACT, type PoPiExtensionSupport } from '@agimon-ai/po-core/piExtensionSupport';
import { piAgentDirectory, poHomeDirectory } from '@agimon-ai/po-core/piSettings';
import {
  BACKGROUND_CONTEXT,
  createSerialRunner,
  getOrThrow,
  pathExists,
  makePlatform,
  PO_SESSION_ARTIFACT_DIR,
  readSessionFileDirectories,
  removeSessionFiles,
  PO_SPACE_CONTRACT,
  withAbortSignal,
} from '@agimon-ai/po-core/platform';
import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { poPluginMountToWire, poScopedToWire } from '@agimon-ai/po-core/pluginProtocol';
import { isProvenOwnerIdentity, profileOwnerKey } from '@agimon-ai/po-core/profileIdentity';
import { PO_REMOTE_ORIGIN_CONTRACT } from '@agimon-ai/po-core/remoteOrigin';
import type {
  HeadlessSessionCloseOptions,
  HeadlessSessionManager,
} from '@agimon-ai/po-core/runtimeHeadlessSessionManager';
import { PO_SANDBOX_IDENTITY_CONTRACT, type PoSandboxIdentity } from '@agimon-ai/po-core/sandboxIdentity';
import { createHostRegistries } from '@agimon-ai/po-core/server';
import {
  createHeadlessChildSessionServiceProvider,
  makeAdmittedSessionReadContext,
  readSavedPromptReceipt,
} from '@agimon-ai/po-core/server';
import {
  bindServerPluginGraph,
  createHostServicesRegistry,
  createResourceManager,
  PO_RESOURCE_MANAGER_CONTRACT,
  defineServiceContract,
  loadServerMigrationSources,
  loadServerPackages,
  PO_HOST_SERVICES_CONTRACT,
  PO_HOST_TEAM_CONTRACT,
  PO_HUMAN_IDENTITY_CONTRACT,
  PO_REMOTE_GATEWAY_CONTRACT,
  type PoClientPluginInventory,
  type PoServerScope,
  defineServerEvent,
  isOwnerSelected,
  selectedServerProviderOverrides,
  type LoadedServerPackages,
} from '@agimon-ai/po-core/serverPlugin';
import { observe } from '@agimon-ai/po-core/serverTelemetry';
import type { ReconcilePackageOutcome } from '@agimon-ai/po-core/serverTransaction';
import { PO_REMOTE_EXECUTION_CONTRACT } from '@agimon-ai/po-core/sharedModels';
import { PO_WORKFLOW_ADMISSIONS_CONTRACT } from '@agimon-ai/po-core/workflow';
import { createPoWorkspaceRegistry, PO_WORKSPACE_REGISTRY_CONTRACT } from '@agimon-ai/po-core/workspaceRegistry';
import {
  createWorkspaceSandboxRegistry,
  PO_DEFAULT_SANDBOX,
  PO_WORKSPACE_SANDBOXES_CONTRACT,
  resolveDefaultSandbox,
  sandboxProvidersByPriority,
} from '@agimon-ai/po-core/workspaceSandboxes';
import { PO_DB_CONTRACT, PO_DB_READINESS_CONTRACT, scopedNamespace } from '@agimon-ai/po-db';
import { sqliteDbAdapter } from '@agimon-ai/po-db-sqlite';
import { meshRolloutEnabled } from '@agimon-ai/po-mesh';
import { PO_ROSTER_PEER_CONTRACT, type RosterPeerLinks } from '@agimon-ai/po-mesh/rosterPeerLink';
import { PO_MODE_CATALOG_CONTRACT } from '@agimon-ai/po-mode';
import { createExecutionSource } from '@agimon-ai/po-network';
import { createNativePushSender } from '@agimon-ai/po-notification';
import { attentionReaderFor, SessionMetadataDoc } from '@agimon-ai/po-persist';
import {
  bindProfileSourcesRefresh,
  candidateOwnerIdentity,
  createDeadline,
  createSessionProfileIdentityResolver,
  mergeProfiles,
  readProfileSources,
  resolveInitialProfile,
  sessionProfileScope,
  PROFILE_RESOLUTION_TIMEOUT_MS,
  PROFILE_INITIAL_OUTCOME_CONTRACT,
  PROFILE_SOURCES_CONTRACT,
  ProfileSourcesService,
  PERSON_PROFILE_CONTRACT,
  ProfileRestoreError,
  type ProfileIntent,
  type InitialProfileOutcome,
} from '@agimon-ai/po-profile';
import { createRegistryStore, type RegistryStore } from '@agimon-ai/po-registry';
import {
  acquireRemoteRuntime,
  createDevProxyStoreAsync,
  createRemoteAccessStoreAsync,
  defaultRemoteStateDir,
  detectTailscaleHostname,
  type LoopbackProbe,
  type RemoteRuntime,
  type RemoteRuntimeOptions,
} from '@agimon-ai/po-remote';
import {
  canSessionsCommunicate,
  createCoordinatorService,
  sessionCoordinates,
  type CoordinatorService,
} from '@agimon-ai/po-session';
import { createSessionMcpServer } from '@agimon-ai/po-session-mcp';
import { createSessionAccess } from '@agimon-ai/po-session/access';
import {
  createRequestReceipts,
  moveSessionWorkspace,
  readGroupedSqliteTranscript,
  readTranscriptItemsSqlite,
  readActivityRunSqlite,
  readResumeMetadata,
  readSavedChildRuns,
  readSavedSelection,
  readSessionGitStatus,
  readSqliteTranscript,
} from '@agimon-ai/po-session/history';
import { createAccountVault, PO_VAULT_ACCOUNT_CONTRACT, PO_VAULT_MEMBER_CONTRACT } from '@agimon-ai/po-vault';
import { Cause, Deferred, Effect, Exit, Latch, Scope, Semaphore } from 'effect';
import { Hex } from 'effect/encoding';
import { FetchHttpClient } from 'effect/http';
import { makeHostRuntime } from 'virtual:po-host-entry';

import { cliHost, createNodeIsolate, createNodePhysicalWatchRegistry, path } from '../../bin/hostBootstrap';
import { HARNESS_STATE_KEYS, HARNESS_STATE_POINTER } from '../../composition/harnessState';
import { catalogPackageNames, missingLayerPackageSpecifiers } from '../../composition/layerPackageInstaller';
import { createOrgPluginActivation } from '../../composition/orgPluginActivation';
import { createOrgPluginLibrary } from '../../composition/orgPluginLibrary';
import { createPluginMarketplace } from '../../composition/pluginMarketplace';
import { resolveWorkspaceRoot } from '../../composition/repository';
import { createHarnessTelemetry } from '../../composition/runtimeLogSinkTelemetry';
import {
  extensionPackageSource,
  globalWebPluginRoots,
  processIsAlive,
  readSyncLastAttempt,
  readSyncPointer,
  SYNC_EXIT_BUSY,
  syncPointerPath,
} from '../../composition/syncService';
import type { HarnessOptions } from '../../composition/types/harness';
import { DormantRecoveryError } from '../../dataTypes/dormantRecoveryErrors';
import { AutomaticRecoveryTimeoutError, SafeModeRestrictionError, TargetedHold } from '../../dataTypes/runtimeErrors';
import { PackageReloadDeferredError } from '../../dataTypes/toolBoundaryHoldErrors';
import { installedPayloadRoot, poPackageRoot } from '../cli/entryResolution';
import {
  createLayerResolvers,
  fixedPackagesOnly,
  resolveExtensionComposition,
  unsyncedSelectors,
} from '../cli/extensionAssembler';
import { buildHarnessContext } from '../cli/harnessContext';
import { UNSELECTED_LAYERS_PRESET } from '../cli/sessionComposition';
import { createQuickJsIsolate } from '../isolate';
import { type GlobalNativeBuildRecord, readGlobalNativeBuildRecord, readGlobalNativeBuildStatus } from '../native';
import { createNodeNpm } from '../npm';
import {
  compositionPackageRoots,
  type GlobalWebBuildRecord,
  newestGlobalWebBuildKey,
  readGlobalWebBuildRecord,
  readGlobalWebBuildStatus,
  unslottedWebPackages,
  webShellLocaleRoots,
} from '../web';
import { manageAccountRelay } from './accountRelayManagement';
import { buildServerAppliedGenerationMap, type AppliedGenerationMap } from './appliedGenerations';
import { bindAttributedRejections } from './attributedRejections';
import {
  createBackgroundSync,
  createDeferredNativeBuildRequester,
  createReloadPreparation,
  syncOperations,
  createSyncCheckpoints,
  describeSyncFailure,
  requestStartupSyncIfNeeded,
  syncedBuildKeys,
} from './backgroundSync';
import { createBundlerService } from './bundlerService';
import { collectNodeCapabilities } from './capabilities';
import { createComputerUseBinding } from './computerUseBinding';
import { createNodeConfinedWrite } from './confinedWrite';
import { registerContainedSessionMethods } from './containedSessions';
import { readHostDatabaseModels, readHostDbAdapter } from './databaseAdapter';
import {
  createNamedWorkspaceFolder,
  createSessionWorkspaceFolder,
  DEFAULT_WORKSPACE_NAME,
  discardEmptySessionFolder,
} from './defaultWorkspace';
import { buildDormantRecoveryBlockers, persistDormantSelection } from './dormantRecovery';
import { createElectronBinding } from './electronBinding';
import { nodeExecutionDispatcher } from './executionDestination';
import { nodeExecutionSource, type ExecutionRoster } from './executionSource';
import { cliFederationPlatform, openFederationAuthority } from './federation';
import { serveHeadlessServer } from './headlessServer';
import type { HeadlessServerOptions } from './headlessServerOptions';
import { publishHostControl } from './hostControlDescriptor';
import { hostDatabaseSources } from './hostDatabase';
import { hostDisplayName } from './hostDisplayName';
import { createHostExecutionBudget } from './hostExecutionBudget';
import { createHostModelGateway, type HostModelGateway } from './hostModelGateway';
import { createSessionShares, createTeamHost, remoteCallerStamps } from './hostTeam';
import { isNamedPoEnvironment, readHostServerLogLevel, createDeferredHostTelemetry } from './hostTelemetry';
import { autostopRelease, createIdleRelease, standaloneAssistant } from './idleRelease';
import {
  createIdleRestart,
  backgroundRestartBlocker,
  createRestartReporter,
  restartBlocker,
  keepRelayIntent,
  keepTunnelIntent,
  hasUnfinishedWork,
  prepareSessionRestore,
  readRecycleState,
  relayIntentKept,
  removeRecycleFile,
  reopenRecycledSessions,
  RESTART_EXIT_CODE,
  takeTunnelIntent,
  testIdleRestartOverrides,
  writeRecycleFile,
} from './idleRestart';
import { readCompositionLocales } from './index';
import {
  createHostIntelligenceAuthorityService,
  createHostPersonalPartitionResolver,
  deriveHostSelfOnlyDestinations,
  hasSharedSessionAudience,
  resolveHostCoordinatorSeatBinding,
} from './intelligenceAuthority';
import { subscribeLiveActivityPush } from './liveActivityPush';
import { ensureGlobalLogSink } from './logSink';
import { loadMcpPlugins, mcpUiResource, type LoadedMcpPlugins } from './mcpBundleLoader';
import { createConfigModelSettings, createWorkspaceModelSettings } from './modelSettings';
import { loadNativePushCredentials, subscribeNativePush } from './nativePush';
import { bindNodeConsultHost } from './nodeConsultProvider';
import { createOpeningAdmissions } from './openingAdmission';
import { createOpenSessionRegistry } from './openSessionRegistry';
import { createOrgChartPeerProjection } from './orgChartPeerProjection';
import { createOrgPluginLibraryBinding } from './orgPluginLibraryBinding';
import { nextPackageFailureReason } from './packageFailure';
import { bindPackageHealth } from './packageHealth';
import {
  createPackageReloadCheck,
  matchingReloads,
  validateWorkspaceReload,
  validateReloadSelection,
  packageDrift,
  revokedPackages,
} from './packageReloadCheck';
import { approvalContentRevision, effectiveBuildIdentity } from './packageUrl';
import { createPluginMountPublisher } from './pluginMountPublisher';
import { forwardPositionAlerts } from './positionAlerts';
import { createPrivateRelayLink, createPrivateRelayOptions, privateRelayConfiguration } from './privateRelay';
import { createRecoveryCache } from './recoveryCache';
import { createStartupStageReporter, monitorRuntimeResources, sessionTotals } from './runtimeResources';
import { assertModesLoadInSafeMode } from './safeModeAdmission';
import { createSandboxRouter, SANDBOX_UNREACHABLE, type SandboxRouter } from './sandboxRouter';
import {
  sessionFolderGone,
  createSandboxSessionHandoff,
  handoffProvider,
  type HandoffProvider,
  type SandboxSessionHandoff,
} from './sandboxSessionHandoff';
import {
  createScopeReloadController,
  refreshWithRecovery,
  requiresScopeReconcile,
  replacesHostDatabase,
  createWatchedReloads,
  type WatchedReloadTicket,
  type ScopeCheckOutcome,
} from './scopeReloadController';
import { publishHeadlessSelectionStatus } from './selectionStatus';
import { createSessionAdminHost, serializeProfileFingerprint } from './sessionAdminHost';
import {
  launchSessionRequest,
  type PinnedSelectionAxis,
  profileSelectionArgs,
  resolveSessionIdentity,
  sessionSelectionArgs,
} from './sessionArguments';
import { createSessionBudget } from './sessionBudget';
import { createSessionBundleCache, createWakeBarrier } from './sessionBundleLoad';
import { sessionIdentities } from './sessionIdentities';
import { createRecoveryFlusher, createSessionRecovery, recoveryReporter, recoveryTiming } from './sessionRecovery';
import { sessionRegistryDispatch } from './sessionRegistryDispatch';
import { createHostSessionRemoval, purgeSession, SESSION_REMOVAL_OWNER } from './sessionRemoval';
import { createSessionSettingsRefresh } from './sessionSettingsRefresh';
import { createSessionSummaries, recordCarryOver } from './sessionSummaries';
import { createSharedBuildRefresh, type SharedBuildRefreshRun } from './sharedBuildRefresh';
import {
  createSessionFinalizers,
  disposeSession,
  waitForSessionShutdown,
  isCleanUserStop,
  SANDBOX_STOP_DEADLINE_MS,
  stopSandboxProviders,
  withShutdownDeadline,
} from './shutdown';
import { createShutdownStack, runBoundedShutdownStep } from './shutdownStack';
import { createStagedUpdate, type StagedUpdate } from './stagedUpdate';
import { comparePackageVersions } from './startupPlugins';
import {
  holdAtToolBoundaries,
  holdsPackageReload,
  publishScopeMutation,
  runWithToolBoundaryOwnership,
} from './toolBoundaryHold';
import type { ServeOptions, ServerRuntimeEnvironment } from './types';
import { createWatcherService, outsideNodeModules, type WatchChangeSource } from './watcherService';
import { resolveWebTemplateDecision } from './webTemplateDecision';
import {
  buildWorkspaceDelegationAuthoritySummary,
  decisionBoundaryReviewToken,
  delegationAuthorityReviewToken,
  readAdmittedWorkspaceDeclarations,
  refreshRememberedWorkspaceDeclarations,
  repositoryCoordinationReview,
  repositoryReporting,
  resolveCoordinationMembers,
  resolveWorkspaceAdmission,
  workspaceSessionLaunch,
  type WorkspaceAdmissionOptions,
} from './workspaceAdmission';
import { checkoutWorkspaceId } from './workspaceCheckout';

const { createNodeSessionStorage, openPostgresSessionStores } = cliHost.drivers;
const { createWorkspaceRegistryAsync, readWorkspaceMarkerAsync, writeWorkspaceMarkerAsync } = cliHost.drivers.workspace;

/** What asked every scope to recheck: a watched change, a watcher tick, a finished sync or an upm install. */
/** The largest protocol message a contained server accepts from its host. */
/** Broadcast down the host scope when a federated work grant can no longer be refreshed. */
const FEDERATION_WORK_PAUSED_EVENT =
  defineServerEvent<Parameters<NonNullable<Parameters<typeof cliFederationPlatform>[0]['emitPaused']>>[0]>(
    'po/federation/work-paused',
  );

const CONTAINED_MAX_PAYLOAD_BYTES = 8 * 1024 * 1024;
type SessionMembership = { preset: string; activeLayers: readonly string[] };

// Preset edits change owner pairs in the shared inventory. Restore only the session's
// layer membership, never an old package, permission, or default owner.
function sessionOwners(owners: readonly { preset: string; layer: string }[], selection: SessionMembership) {
  const layers = new Set(selection.activeLayers);
  layers.delete('default');
  for (const owner of owners) if (owner.preset === selection.preset) layers.delete(owner.layer);
  const result = [...owners];
  for (const { layer } of owners) {
    if (layers.delete(layer)) result.push({ preset: selection.preset, layer });
  }
  return result;
}

/** The base path of po-config's settings API, the one API a sandboxed workspace still answers on the host. */
const SETTINGS_API = 'settings';
/** Package failures Help reports at once; the oldest drop first. */
const PACKAGE_FAILURE_LIMIT = 64;
// Cover a slow fetch and one periodic catalog refresh, without retrying forever.
const REVIVAL_RETRY_LIMIT = 15;
const PROFILE_CHANGED_RETRY_LIMIT = 3;
const REVIVAL_RETRY_MAX_DELAY_MS = 30_000;

function startupFailure(caught: unknown, startup: AbortSignal | undefined, state: string | undefined) {
  const timeout = startup?.reason instanceof AutomaticRecoveryTimeoutError ? startup.reason : undefined;
  const cancelled =
    state === 'stopping' ||
    state === 'dormant' ||
    state === undefined ||
    (state !== 'failed' && startup?.aborted === true && !timeout);
  const primary = caught instanceof AggregateError ? caught.errors[0] : caught;
  const error = primary instanceof Error && 'lifecycleReason' in primary ? primary : (timeout ?? caught);
  return { error, cancelled };
}
/**
 * How long a shared package swap waits for live sessions to finish their tool round before it goes ahead.
 * Short on purpose: quick rounds (read, grep, edit) land inside it, and a long build would not land in any
 * wait worth making everyone else sit through.
 */
const SHARED_RELOAD_HOLD_MS = 2_000;

/** Whether a listen address stays on this machine: `localhost`, `127.0.0.0/8`, or `::1`. */
function isLoopbackHost(host: string): boolean {
  const address = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  if (address.toLowerCase() === 'localhost') return true;
  if (cliHost.isIP(address) === 4) return address.startsWith('127.');
  if (cliHost.isIP(address) !== 6) return false;
  const lower = address.toLowerCase();
  return (
    lower === '::1' ||
    (lower.startsWith('::ffff:') && cliHost.isIP(lower.slice(7)) === 4 && lower.slice(7).startsWith('127.'))
  );
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error), { cause: error });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Whether the host itself serves the workspace: admitted here and not run by a sandbox. */
function compositionToWire<T extends { readonly scope: PoApiScope }>(composition: T | undefined) {
  return composition === undefined ? undefined : poScopedToWire(composition);
}

function templateToWire(decision: Awaited<ReturnType<typeof resolveWebTemplateDecision>>) {
  return { ...decision, mount: poPluginMountToWire(decision.mount) };
}

function servedOnHost(workspace: HeadlessWorkspace): boolean {
  return workspace.available !== false && workspace.sandbox === undefined;
}

/** A workspace's live sandbox state, as the hub carries it. */
type SandboxStatusFields = Pick<HeadlessWorkspace, 'sandboxState' | 'sandboxReason'>;

/** The hub's view of a workspace record: one mapping, so every registration carries its sandbox and its state. */
function hubWorkspace(
  record: WorkspaceRecord,
  available: boolean,
  status: SandboxStatusFields = {},
  reportsTo?: PoWorkspaceReportsTo,
): HeadlessWorkspace {
  return {
    id: record.id,
    root: record.root,
    ...(record.kind === undefined ? {} : { kind: record.kind }),
    ...(record.name === undefined ? {} : { name: record.name }),
    ...(record.sandbox === undefined ? {} : { sandbox: record.sandbox }),
    ...(record.instructions === undefined ? {} : { instructions: record.instructions }),
    ...(status.sandboxState === undefined ? {} : { sandboxState: status.sandboxState }),
    ...(status.sandboxReason === undefined ? {} : { sandboxReason: status.sandboxReason }),
    ...(reportsTo === undefined ? {} : { reportsTo }),
    available,
  };
}

const sameSandboxStatus = (left: SandboxStatusFields, right: SandboxStatusFields): boolean =>
  left.sandboxState === right.sandboxState && left.sandboxReason === right.sandboxReason;

const sameReportsTo = (left: HeadlessWorkspace, right: HeadlessWorkspace): boolean =>
  left.reportsTo?.workspaceId === right.reportsTo?.workspaceId &&
  left.reportsTo?.suspended === right.reportsTo?.suspended;

/** Paired devices reach the protocol host as remote callers; their client metadata rides along for display and arbitration. */
export function remoteProtocolAcceptor(
  cockpit: () => Pick<Awaited<ReturnType<typeof serveHeadlessServer>>, 'acceptProtocol'> | undefined,
): RemoteRuntimeOptions['acceptProtocol'] {
  return (pathname, link, deviceId, client, access, trustedDeviceId) => {
    const host = cockpit();
    if (!host) throw new Error('The headless protocol listener is not ready.');
    // On a team host the connection is the owner's or one teammate's for as long as it stays open.
    return host.acceptProtocol(
      pathname,
      link,
      remoteCallerStamps(deviceId, access),
      client,
      trustedDeviceId ? 'paired-mobile' : undefined,
    );
  };
}
/** Account admissions are never paired devices or host administrators. */
export function cloudChatAcceptor(
  cockpit: () => Pick<Awaited<ReturnType<typeof serveHeadlessServer>>, 'acceptProtocol'> | undefined,
): NonNullable<RemoteRuntimeOptions['acceptCloudChat']> {
  return (pathname, link, caller, client) => {
    const host = cockpit();
    if (!host) throw new Error('The headless protocol listener is not ready.');
    const stamps = {
      'x-po-api-caller-locality': 'remote',
      'x-po-api-caller-device-id': caller.deviceAdmissionId,
      'x-po-api-caller-step-up': 'unavailable',
      'x-po-api-caller-access': 'member',
      'x-po-api-caller-account-relay': JSON.stringify(caller),
    };
    return host.acceptProtocol(pathname, link, stamps, client);
  };
}
/** Host admission boundary shared by coordinator role changes and workspace moves. */
export function bindCoordinatorMoves(
  service: CoordinatorService,
  move: (sessionId: string, workspaceId: string) => Promise<void>,
  admit = createSerialRunner(),
): CoordinatorService & {
  moveSession(sessionId: string, workspaceId: string): Promise<void>;
} {
  // Queue only host entrypoints. The service's nested ensure calls must not re-enter this queue.
  return {
    ...service,
    ensureHome: (settings) => admit(() => service.ensureHome(settings)),
    add: (workspaceId, profile) => admit(() => service.add(workspaceId, profile)),
    setRole: (sessionId, coordinator, review, assistant) =>
      admit(() => service.setRole(sessionId, coordinator, review, assistant)),
    ...(service.reserveRemoteStart
      ? {
          reserveRemoteStart: (sessionId, request) =>
            admit(async () => service.reserveRemoteStart!(sessionId, request)),
        }
      : {}),
    startSession: (sessionId, request) => admit(() => service.startSession(sessionId, request)),
    moveSession: (sessionId, workspaceId) => admit(() => move(sessionId, workspaceId)),
  };
}

/** Reference-counted workspace root watch and cache lifecycle shared by admission and removal. */
export interface RootWatchTarget {
  readonly path: string;
  readonly recursive?: boolean;
  readonly include?: (file: string) => boolean;
}

export interface WorkspaceRootLifecycleOptions {
  readonly protectedRoot?: string;
  readonly isConfig: (file: string) => boolean;
  readonly watcher: Pick<ReturnType<typeof createWatcherService>, 'add' | 'remove'>;
  readonly discoveryWatcher: Pick<ReturnType<typeof createWatcherService>, 'add' | 'remove'>;
  readonly onRetainPackageRoot: (packageRoot: string) => void;
  readonly onReleasePackageRoot: (packageRoot: string) => void;
  readonly onForgetRoot: (root: string) => void;
  readonly onDeleteDeclarations: (root: string) => void;
  readonly onCleanupRepositoryContext: (root: string) => void;
}

export function createWorkspaceRootLifecycle(options: WorkspaceRootLifecycleOptions) {
  const localPackageRoots = new Set<string>();
  const localPackageRootRefs = new Map<string, number>();
  const rootWatches = new Map<string, { configPath: string; discoveryPaths: Set<string>; packageRoots: Set<string> }>();
  const rootEpochs = new Map<string, symbol>();

  // Only the newest pending discovery can publish. Never retain a tombstone for a retired root.
  const captureEpoch = (root: string): symbol => {
    const epoch = Symbol();
    rootEpochs.set(root, epoch);
    return epoch;
  };
  const finishDiscovery = (root: string, epoch: symbol): boolean =>
    rootEpochs.get(root) === epoch && rootEpochs.delete(root);

  const retainPackageRoot = (packageRoot: string): void => {
    const count = localPackageRootRefs.get(packageRoot) ?? 0;
    localPackageRootRefs.set(packageRoot, count + 1);
    if (count === 0) {
      localPackageRoots.add(packageRoot);
      options.onRetainPackageRoot(packageRoot);
    }
  };

  const releasePackageRoot = (packageRoot: string): void => {
    const count = localPackageRootRefs.get(packageRoot);
    if (count === undefined) return;
    if (count > 1) {
      localPackageRootRefs.set(packageRoot, count - 1);
      return;
    }
    localPackageRootRefs.delete(packageRoot);
    localPackageRoots.delete(packageRoot);
    options.onReleasePackageRoot(packageRoot);
  };

  const updateRoot = (
    root: string,
    targets: readonly RootWatchTarget[],
    packageRoots: readonly string[],
    epoch = captureEpoch(root),
  ): boolean => {
    if (!finishDiscovery(root, epoch)) return false;
    const previous = rootWatches.get(root);
    const configPath = path.join(root, '.po');
    if (previous === undefined) options.watcher.add({ path: configPath, include: options.isConfig });
    const files = new Map<string, Set<string>>();
    const nextDiscoveryPaths = new Set<string>();
    for (const target of targets) {
      if (target.recursive) {
        if (nextDiscoveryPaths.has(target.path)) continue;
        nextDiscoveryPaths.add(target.path);
        if (!previous?.discoveryPaths.has(target.path)) options.discoveryWatcher.add(target);
        continue;
      }
      const directory = path.dirname(target.path);
      const names = files.get(directory) ?? new Set<string>();
      names.add(path.basename(target.path));
      files.set(directory, names);
    }
    for (const [directory, names] of files) {
      if (nextDiscoveryPaths.has(directory)) continue;
      nextDiscoveryPaths.add(directory);
      if (!previous?.discoveryPaths.has(directory)) {
        options.discoveryWatcher.add({
          path: directory,
          include: (name) => names.has(name) && (!options.isConfig(name) || name === 'mcp-config.yaml'),
        });
      }
    }
    if (previous !== undefined) {
      for (const dir of previous.discoveryPaths) {
        if (!nextDiscoveryPaths.has(dir)) options.discoveryWatcher.remove(dir);
      }
    }
    const nextPackageRoots = new Set<string>();
    for (const pkgRoot of packageRoots) {
      if (pkgRoot.includes(`${path.sep}node_modules${path.sep}`) || nextPackageRoots.has(pkgRoot)) continue;
      nextPackageRoots.add(pkgRoot);
      if (!previous?.packageRoots.has(pkgRoot)) retainPackageRoot(pkgRoot);
    }
    if (previous !== undefined) {
      for (const pkgRoot of previous.packageRoots) {
        if (!nextPackageRoots.has(pkgRoot)) releasePackageRoot(pkgRoot);
      }
    }
    rootWatches.set(root, { configPath, discoveryPaths: nextDiscoveryPaths, packageRoots: nextPackageRoots });
    return true;
  };

  const releaseRoot = (root: string): boolean => {
    if (options.protectedRoot !== undefined && root === options.protectedRoot) return false;
    rootEpochs.delete(root);
    const tracked = rootWatches.get(root);
    if (tracked !== undefined) {
      rootWatches.delete(root);
      options.watcher.remove(tracked.configPath);
      for (const dir of tracked.discoveryPaths) options.discoveryWatcher.remove(dir);
      for (const pkgRoot of tracked.packageRoots) releasePackageRoot(pkgRoot);
    }
    options.onForgetRoot(root);
    options.onDeleteDeclarations(root);
    options.onCleanupRepositoryContext(root);
    return true;
  };

  const clear = (): void => {
    rootWatches.clear();
    rootEpochs.clear();
    localPackageRootRefs.clear();
    localPackageRoots.clear();
  };

  return {
    localPackageRoots,
    captureEpoch,
    finishDiscovery,
    updateRoot,
    releaseRoot,
    clear,
    counts: () => ({
      rootWatches: rootWatches.size,
      pendingDiscoveries: rootEpochs.size,
      localPackageRoots: localPackageRoots.size,
      localPackageRootRefs: localPackageRootRefs.size,
    }),
  };
}

export async function runServerRuntime(options: ServeOptions, runtime: ServerRuntimeEnvironment): Promise<number> {
  const startupStarted = performance.now();
  const {
    cwd: baseCwd,
    environment: incomingEnvironment,
    notice: rawNotice,
    resolveHarnessOptions,
    signal,
    onExtensionCheck,
    automation,
  } = runtime;
  // Only a contained server, reached through its sandbox's port forward, listens beyond loopback.
  if (options.host !== undefined && options.contained !== true && !isLoopbackHost(options.host))
    throw new Error(`--host ${options.host} is not a loopback address. Only a --contained server may listen on it.`);
  const sandboxIdentity: PoSandboxIdentity | undefined =
    options.contained === true
      ? Object.freeze({
          contained: true,
          ...(options.workspaceId === undefined ? {} : { workspaceId: options.workspaceId }),
        })
      : undefined;
  // Keep this selection local to this server and its admitted sessions. The
  // process environment may also serve unrelated hosts and must not be changed.
  const baseEnvironment: Record<string, string | undefined> = {
    ...incomingEnvironment,
    LOG_SINK_INSTANCE: 'global',
  };
  const directoryEnabled = () =>
    runtime.meshRollout?.callerFilteredDiscovery ?? incomingEnvironment.PO_MESH_CALLER_FILTERED_DISCOVERY === 'on';
  const executionEnabled = (crossPerson: boolean) =>
    meshRolloutEnabled(
      runtime.meshRollout ?? {
        sameOwnerExecution: incomingEnvironment.PO_MESH_SAME_OWNER_EXECUTION === 'on',
        crossPersonExecution: incomingEnvironment.PO_MESH_CROSS_PERSON_EXECUTION === 'on',
      },
      crossPerson ? 'crossPersonExecution' : 'sameOwnerExecution',
    );
  const homeDirectory = baseEnvironment.HOME ?? cliHost.homeDirectory;
  const namedEnvironment = isNamedPoEnvironment(baseEnvironment);
  const configLogLevel = await readHostServerLogLevel(homeDirectory, baseEnvironment);
  const resolvedLogLevel = resolvePoLogLevel({
    cliLogLevel: options.logLevel,
    env: baseEnvironment,
    configLogLevel,
    namedEnvironment,
  });
  if (resolvedLogLevel.invalidEnvValue !== undefined) {
    rawNotice(
      `Invalid PO_LOG_LEVEL=${JSON.stringify(resolvedLogLevel.invalidEnvValue)}; using ${resolvedLogLevel.level}.`,
    );
  }
  if (resolvedLogLevel.source === 'cli' || resolvedLogLevel.source === 'config') {
    baseEnvironment.PO_LOG_LEVEL = resolvedLogLevel.level;
  }
  const serverDirectory = path.join(piAgentDirectory(baseEnvironment, homeDirectory, cliHost.path), 'server');
  const defaultTemp =
    baseEnvironment.TMPDIR || baseEnvironment.TMP || baseEnvironment.TEMP || cliHost.runtime.temporaryDirectory;
  if (!defaultTemp) throw new Error('A host temporary directory is required.');
  const temporaryDirectory = path.resolve(defaultTemp);
  // Po Desktop's Electron, when this server runs as its child; packages read it as `po/electron`.
  const electron = runtime.parentIpc ? await createElectronBinding(runtime.parentIpc) : undefined;
  const hostRunId = globalThis.crypto.randomUUID();
  let sessionOpenGeneration = 0;
  /** Named jobs running now, and every job that ran since the last sample, so a stall names what was busy. */
  const activeJobs = new Map<string, number>();
  const recentJobs = new Set<string>();
  const trackSyncJob = <T>(name: string, run: () => T): T => {
    activeJobs.set(name, (activeJobs.get(name) ?? 0) + 1);
    recentJobs.add(name);
    try {
      return run();
    } finally {
      const left = (activeJobs.get(name) ?? 1) - 1;
      if (left === 0) activeJobs.delete(name);
      else activeJobs.set(name, left);
    }
  };
  const trackJob = async <T>(name: string, run: () => Promise<T>): Promise<T> => {
    activeJobs.set(name, (activeJobs.get(name) ?? 0) + 1);
    recentJobs.add(name);
    try {
      return await run();
    } finally {
      const left = (activeJobs.get(name) ?? 1) - 1;
      if (left === 0) activeJobs.delete(name);
      else activeJobs.set(name, left);
    }
  };
  // One host Effect runtime: host-wide layers build once and release at shutdown.
  // hostScope.serve publishes the services carried by hostPlatform below.
  await using deferredTelemetry = createDeferredHostTelemetry({
    cwd: baseCwd,
    env: baseEnvironment,
    notice: rawNotice,
    minimumLogLevel: resolvedLogLevel.level,
    consoleLogs: namedEnvironment,
  });
  // config.yaml `database:` picks the host database first: Postgres gives every root one shared adapter and pool.
  const dbAdapter = await readHostDbAdapter(homeDirectory, baseEnvironment);
  await using postgres = dbAdapter === undefined ? undefined : await openPostgresSessionStores(dbAdapter);
  const hostWatchRegistry = createNodePhysicalWatchRegistry({ minimumLogLevel: resolvedLogLevel.level });
  const hostRuntime = makeHostRuntime({
    watch: { registry: hostWatchRegistry },
    homeDirectory,
    temporaryDirectory,
    ...(postgres === undefined
      ? { sessionsRoot: path.join(serverDirectory, 'sessions') }
      : { sessions: postgres.sessions }),
  });
  // The lifetime guard owns startup failures; ordered shutdown owns its disposal deadline.
  let hostShutdownStarted = false;
  let savedSessionsScope: Scope.Closeable | undefined;
  let invalidateSavedSessions: (record?: OpenSessionRecord) => Promise<void> = async () => undefined;
  let remoteRuntimeScope: Scope.Closeable | undefined;
  const closeRemoteRuntimeScope = async () => {
    const scope = remoteRuntimeScope;
    remoteRuntimeScope = undefined;
    if (scope !== undefined) await hostRuntime.runPromise(Scope.close(scope, Exit.void));
  };
  const resourceScope = Scope.makeUnsafe();
  const stopResourceMonitor = () => hostRuntime.runPromise(Scope.close(resourceScope, Exit.void));
  let stopWatching = async (): Promise<void> => undefined;
  await using _hostLifetime = {
    [Symbol.asyncDispose]: async () => {
      if (hostShutdownStarted) return;
      try {
        await stopWatching();
        await stopResourceMonitor();
        await closeRemoteRuntimeScope();
      } finally {
        try {
          await hostWatchRegistry.shutdown();
        } finally {
          await hostRuntime.dispose();
        }
      }
    },
  };
  const hostPlatform = { ...(await hostRuntime.runPromise(makePlatform)), telemetry: deferredTelemetry.host };
  const hostLoggerLayer = ObservabilityLoggerLayer(hostPlatform.telemetry);
  const invocation: typeof PoInvocation.Service = {
    runExit: (effect, runOptions) =>
      hostRuntime.runPromiseExit(
        effect.pipe(Effect.withTracer(hostPlatform.telemetry.tracer), Effect.provide(hostLoggerLayer)),
        runOptions,
      ),
  };
  const { createWebCompositions, reapAbandonedPublications } = cliHost.drivers.web;
  const hostProcess = hostPlatform.hostProcess;
  const setFileMode = hostProcess?.setFileMode?.bind(hostProcess);
  if (!hostProcess || !setFileMode) throw new Error('Node host requires process and file mode capabilities.');
  // Telemetry's own warnings stay on the raw channel, so a failing sink cannot feed itself.
  const telemetry = deferredTelemetry.server;
  const notice = (message: string, level: PoEmitLogLevel = 'info'): void => {
    if (!isPoLogLevelEnabled(level, resolvedLogLevel.level)) return;
    rawNotice(message);
    const written =
      level === 'fatal' || level === 'error'
        ? telemetry.recordError('po_server.notice', undefined, { message })
        : level === 'warn'
          ? telemetry.recordWarning('po_server.notice', undefined, { message })
          : level === 'debug' || level === 'trace'
            ? telemetry.recordDebug('po_server.notice', { message })
            : telemetry.recordEvent('po_server.notice', { message });
    void written.catch((error: unknown) => rawNotice(`notice telemetry failed: ${String(error)}`));
  };
  if (options.safeMode === true)
    notice('Safe Mode: only the fixed host packages load in this launch. Your presets are unchanged.');
  const reportStartupStage = createStartupStageReporter(
    recoveryReporter((fields) =>
      telemetry.recordEvent('po_server.startup_stage', { host_run_id: hostRunId, ...fields }),
    ),
    startupStarted,
  );
  reportStartupStage('host_runtime_ready');
  // The Node host entry always merges the transport layer; its absence is a broken build.
  if (hostPlatform.protocol === undefined) throw new Error('The Node host runtime binds no protocol transport.');
  // One host platform for every composition root this server runs: hub, workspaces and sessions.
  const registryOwner = '@agimon-ai/po-registry';
  const homeScope = sandboxIdentity ? 'sandbox' : path.dirname(serverDirectory);
  let registryStore: RegistryStore | undefined;
  const requireRegistryStore = () => {
    if (!registryStore) throw new Error('Host registries are not ready');
    return registryStore;
  };
  const hostRegistries = createHostRegistries({
    get store() {
      return requireRegistryStore().leases;
    },
    os: cliHost.drivers.createRegistryOsCapabilities(),
    sessions: sessionRegistryDispatch(
      () => openSessions,
      async (id) => {
        if (shuttingDown || router?.owns(id) || handoff?.handedOff(id) || reviving.has(id)) return false;
        if (hub.session(id)) await hub.closeSession(id);
        else await closeManagedSession(id);
        return !openSessions.get(id);
      },
    ),
  });
  const dbDialect = dbAdapter?.dialect === 'postgres' ? 'postgres' : 'sqlite';
  const hostMigrations = await hostDatabaseSources(dbDialect);
  const platform = {
    ...(electron && { electron }),
    ...hostPlatform,
    hostRegistries,
    dbMigrationSources: hostMigrations,
    // SQLite is the default database. Postgres is loaded only when config.yaml selects it.
    dbAdapter: dbAdapter ?? sqliteDbAdapter(hostPlatform.sqlite),
    protocol: hostPlatform.protocol,
    confinedWrite: createNodeConfinedWrite(hostProcess.platform),
    isolate: createNodeIsolate({ trackSyncJob }),
    remoteIsolate: createQuickJsIsolate(),
    npm: createNodeNpm({
      poHome: poHomeDirectory(homeDirectory, baseEnvironment, cliHost.path),
      homeDirectory,
      temporaryDirectory,
      environment: baseEnvironment,
    }),
  };
  const configPathApi = platform.path ?? cliHost.path;
  const scopeReload = createScopeReloadController({ notice });
  /** Queues any trigger arriving before the host mount can publish so it never silently becomes a no-op. */
  const createQueuedTrigger = () => {
    let handler: (() => void) | undefined;
    let pending = false;
    return {
      trigger: (): void => {
        if (handler === undefined) {
          pending = true;
          return;
        }
        handler();
      },
      bind: (next: () => void): void => {
        handler = next;
        if (pending) {
          pending = false;
          next();
        }
      },
    };
  };
  const hostServicesTrigger = createQueuedTrigger();
  const hostOwnersTrigger = createQueuedTrigger();
  const hostServicesChanged = hostServicesTrigger.trigger;
  const hostOwnersChanged = hostOwnersTrigger.trigger;
  const hostFiles = platform.env(baseCwd);
  const resourceManager = createResourceManager(hostProcess);
  const executionBudget = await createHostExecutionBudget(
    hostFiles,
    homeDirectory,
    baseEnvironment,
    notice,
    resourceManager,
  );
  using _executionBudgetLifetime = { [Symbol.dispose]: () => executionBudget.close() };
  const watcherOptions: Parameters<typeof createWatcherService>[0] = {
    watch: hostWatchRegistry.directoryWatch,
    onChange: (source) => scopeReload.pickUpChange(source),
    onNotice: notice,
    minimumLogLevel: resolvedLogLevel.level,
    exists: async (directory) => {
      const info = await hostFiles.fileInfo(directory, BACKGROUND_CONTEXT);
      return info.ok && info.value.kind === 'directory';
    },
  };
  const watcher = createWatcherService(watcherOptions);
  const discoveryWatcher = createWatcherService(watcherOptions);
  const isConfig = (file: string) => /\.ya?ml$/u.test(file);
  const hostConfigRoot = globalPoConfigDirectory(homeDirectory, baseEnvironment, configPathApi);
  // One watcher per local package root, so a settled edit names the package it touched and reloads only that one.
  let packageWatchers: Map<string, ReturnType<typeof createWatcherService>> | undefined;
  const draining = new Set<Promise<void>>();
  const closePackageWatcher = (service: ReturnType<typeof createWatcherService>) => {
    const task = service.close();
    draining.add(task);
    void task.then(() => draining.delete(task));
  };
  let watchingStopped = false;
  stopWatching = async () => {
    watchingStopped = true;
    for (const watched of packageWatchers?.values() ?? []) closePackageWatcher(watched);
    packageWatchers = undefined;
    await Promise.all([watcher.close(), discoveryWatcher.close(), ...draining]);
  };
  const packageNames = new Map<string, Promise<string | undefined>>();
  const rootLifecycle = createWorkspaceRootLifecycle({
    protectedRoot: hostConfigRoot,
    isConfig,
    watcher,
    discoveryWatcher,
    onRetainPackageRoot: (packageRoot) => watchPackage(packageRoot),
    onReleasePackageRoot: (packageRoot) => {
      packageNames.delete(packageRoot);
      const watched = packageWatchers?.get(packageRoot);
      if (watched !== undefined) {
        packageWatchers?.delete(packageRoot);
        closePackageWatcher(watched);
      }
    },
    onForgetRoot: (root) => bundler.forgetRoot(root),
    onDeleteDeclarations: (root) => declarationsByRoot.delete(root),
    onCleanupRepositoryContext: (root) => {
      const context = repositoryContexts.get(root);
      if (context !== undefined) {
        repositoryContexts.delete(root);
        void context.cleanup().catch((error: unknown) => {
          notice(`Failed to clean up repository context for ${root}: ${asError(error).message}`);
        });
      }
    },
  });
  const localPackageRoots = rootLifecycle.localPackageRoots;
  const releaseRoot = rootLifecycle.releaseRoot;
  const packageNameAt = (packageRoot: string): Promise<string | undefined> => {
    let name = packageNames.get(packageRoot);
    if (name === undefined) {
      name = hostFiles.readTextFile(path.join(packageRoot, 'package.json'), BACKGROUND_CONTEXT).then((read) => {
        if (!read.ok) return undefined;
        const manifest = JSON.parse(read.value) as { name?: unknown };
        return typeof manifest.name === 'string' ? manifest.name : undefined;
      });
      packageNames.set(packageRoot, name);
    }
    return name;
  };
  const packageChanged = (packageRoot: string, source: WatchChangeSource): void => {
    if (syncSuppression.depth > 0) return;
    if (!reloadPolicy.targeted || source !== 'watch') return scopeReload.pickUpChange(source);
    void packageNameAt(packageRoot)
      .then((name) =>
        name === undefined ? scopeReload.pickUpChange(source) : scopeReload.pickUpPackages([name], source),
      )
      .catch(() => scopeReload.pickUpChange(source));
  };
  const watchPackage = (packageRoot: string): void => {
    if (packageWatchers === undefined || packageWatchers.has(packageRoot)) return;
    const watched = createWatcherService({
      ...watcherOptions,
      onChange: (source) => packageChanged(packageRoot, source),
    });
    watched.add({ path: packageRoot, recursive: true, include: outsideNodeModules });
    packageWatchers.set(packageRoot, watched);
  };
  // Read from the host config with the watching policy; both default on, and `false` restores the old behaviour.
  const reloadPolicy = { atomic: true, targeted: true };
  // While an explicit selfImprove.sync runs, its own build output must not trigger a reload of live scopes.
  const syncSuppression = { depth: 0, staged: undefined as string | undefined };
  const refreshPackageWatching = async (): Promise<void> => {
    const config = await readPoConfig(
      hostFiles,
      globalPoConfigDirectory(homeDirectory, baseEnvironment, configPathApi),
      BACKGROUND_CONTEXT,
      { path: configPathApi, homeDirectory, environment: baseEnvironment },
    );
    const enabled = config.server?.watchPackages ?? baseEnvironment.PO_CHECKOUT_PACKAGES === undefined;
    reloadPolicy.atomic = config.server?.atomicReload !== false;
    reloadPolicy.targeted = config.server?.targetedReload !== false;
    if (watchingStopped || enabled === (packageWatchers !== undefined)) return;
    for (const watched of packageWatchers?.values() ?? []) closePackageWatcher(watched);
    packageWatchers = enabled ? new Map() : undefined;
    if (enabled) for (const packageRoot of localPackageRoots) watchPackage(packageRoot);
  };
  // The Po home's documents layer under every root's own .po copy.
  watcher.add({
    path: hostConfigRoot,
    include: isConfig,
  });
  /** Compiles and loads packages once per content; every scope and session selects from it. */
  let capabilityRevision = 0;
  let packageBuildEvents = 0;
  const bundler = createBundlerService({
    recordBuild: (fields) => {
      packageBuildEvents += 1;
      void telemetry.recordEvent('po_server.package_build', fields).catch(() => undefined);
    },
    files: hostFiles,
    dbDialect,
    databaseModels: await readHostDatabaseModels(homeDirectory, baseEnvironment),
    safeMode: options.safeMode === true,
    syncManaged: () => packageWatchers === undefined,
    homeDirectory,
    environment: baseEnvironment,
    // Desktop owns this installed payload. Writing package snapshots into it breaks the app's signature.
    // Contained runtimes and operator-declared immutable installs also load their payloads in place.
    ...(sandboxIdentity !== undefined || baseEnvironment.PO_IMMUTABLE_INSTALL === '1'
      ? { immutableRoot: installedPayloadRoot(poPackageRoot()) }
      : baseEnvironment.PO_DISTRIBUTION === 'desktop' && baseEnvironment.PO_PACKAGE_ROOT
        ? {
            immutableRoot: path.resolve(baseEnvironment.PO_PACKAGE_ROOT, '../../..'),
          }
        : {}),
    onNotice: notice,
    // What a root's compositions read: its .po documents and every repo-local package it selects.
    // Versioned and installed packages change only through sync or upm, which check every scope.
    // Checkout environments default to explicit reload; the host config can enable package watching.
    onCompositions: async (root, _compositions, packageRoots) => {
      capabilityRevision += 1;
      const epoch = rootLifecycle.captureEpoch(root);
      try {
        const targets = await domainWatchTargets(
          hostFiles,
          root,
          BACKGROUND_CONTEXT,
          homeDirectory,
          baseEnvironment,
          configPathApi,
        );
        rootLifecycle.updateRoot(root, targets, packageRoots, epoch);
      } finally {
        rootLifecycle.finishDiscovery(root, epoch);
      }
    },
  });
  const shippedPackages = await catalogPackageNames(baseEnvironment);
  const packageRoot = poPackageRoot();
  const distributionManifest = JSON.parse(
    getOrThrow(await hostFiles.readTextFile(path.join(packageRoot, 'package.json'), BACKGROUND_CONTEXT)),
  ) as { version?: unknown };
  const payloadRoot = installedPayloadRoot(packageRoot);
  // Only an installed payload can run unchanged in a native sandbox: a checkout or the desktop bundle loads from
  // paths and an environment the sandbox does not grant.
  const installedLayout =
    payloadRoot !== packageRoot &&
    baseEnvironment.PO_DISTRIBUTION !== 'desktop' &&
    baseEnvironment.ELECTRON_RUN_AS_NODE !== '1';
  const nodePath = cliHost.execPath ?? hostProcess.execPath;
  if (!nodePath) throw new Error('Node host requires an executable path.');
  const distribution =
    typeof distributionManifest.version === 'string'
      ? {
          version: distributionManifest.version,
          catalogPackages: [...(shippedPackages ?? [])],
          ...(installedLayout
            ? {
                runtime: {
                  nodePath,
                  serverEntry: path.join(packageRoot, 'dist', 'bin', 'serve.mjs'),
                  installRoot: payloadRoot,
                  hubPort: options.webPort,
                },
              }
            : {}),
        }
      : undefined;
  const clientInventories = new Map<string, PoClientPluginInventory>();
  const clientInventoryFor = (mount: PoApiMount): PoClientPluginInventory => {
    const key =
      mount.scope === 'host'
        ? 'host'
        : mount.scope === 'workspace'
          ? `workspace:${mount.workspaceId}`
          : `session:${mount.sessionId}`;
    let inventory = clientInventories.get(key);
    if (!inventory) clientInventories.set(key, (inventory = { available: false, packages: [] }));
    return inventory;
  };
  // This native history has no agent lane and is deliberately outside the session-history catalog.
  const requestReceipts = createRequestReceipts({
    storage:
      postgres?.receipts ??
      createNodeSessionStorage({ sessionsRoot: path.join(serverDirectory, 'request-receipts-v1') }),
    fallback: createNodeSessionStorage({ sessionsRoot: path.join(serverDirectory, 'request-receipts-v2') }),
  });
  const clientDeviceFile = path.join(serverDirectory, 'client-devices.json');
  const clientDeviceFs = createStandardFileSystem(cliHost.files(), BACKGROUND_CONTEXT, {
    resolvePath: (base, target) => path.resolve(base, target),
  });
  const clientDevices = createClientDeviceRegistry({
    async load() {
      try {
        return JSON.parse((await clientDeviceFs.readFile(clientDeviceFile, 'utf8')) as string) as PoClientDevice[];
      } catch (error) {
        if ((error as { code?: string }).code === 'ENOENT') return [];
        throw asError(error);
      }
    },
    async save(records) {
      await clientDeviceFs.mkdir(serverDirectory, { recursive: true });
      const temporary = `${clientDeviceFile}.tmp`;
      await clientDeviceFs.writeFile(temporary, JSON.stringify(records), { mode: 0o600 });
      await clientDeviceFs.rename(temporary, clientDeviceFile);
    },
  });
  const activeMedia = new Map<() => boolean, () => string | undefined>();
  const mediaArbitration: PoHostMediaArbitration = {
    register(busy, deviceId) {
      activeMedia.set(busy, deviceId);
      return () => {
        if (activeMedia.get(busy) === deviceId) activeMedia.delete(busy);
      };
    },
    available(busy, deviceId) {
      return (
        activeMedia.has(busy) &&
        [...activeMedia].every(([other, otherDevice]) => other === busy || otherDevice() !== deviceId || !other())
      );
    },
  };
  const activePeerAgents = new Map<string, { fetch(request: Request): Promise<Response>; hubToken: string }>();
  const peerAgents: PoPeerAgentRegistry = {
    register(sessionId, agent, hubToken) {
      if (activePeerAgents.has(sessionId)) throw new Error(`Voice peer agent '${sessionId}' is already registered.`);
      const entry = {
        fetch: (request: Request) => agent.fetch(request),
        hubToken,
      };
      activePeerAgents.set(sessionId, entry);
      return () => {
        if (activePeerAgents.get(sessionId) === entry) activePeerAgents.delete(sessionId);
      };
    },
    get: (sessionId) => activePeerAgents.get(sessionId),
  };
  const workspaces = await createWorkspaceRegistryAsync({
    directory: serverDirectory,
    onNotice: notice,
  });
  const declarationsByRoot = new Map<string, readonly WorkspaceDeclaration[]>();
  const coordinationByRoot = new Map<string, WorkspaceCoordinationDeclaration | undefined>();
  const declarationNotices = new Set<string>();
  const invalidDeclarationRoots = new Map<string, string>();
  const noticeOnce = (message: string): void => {
    if (declarationNotices.has(message)) return;
    declarationNotices.add(message);
    notice(message);
  };
  /** Tells the owner what a repository's coordination block needs from them; it grants nothing by itself. */
  const noticeCoordination = (root: string): void => {
    const records = workspaces.list();
    const proposal = coordinationByRoot.get(root);
    const reporting = repositoryReporting(records, coordinationByRoot, invalidDeclarationRoots);
    for (const record of records) {
      if (record.root !== root) continue;
      const label = record.name ?? record.id;
      if (record.coordination !== undefined) {
        if (record.coordination.members.some((member) => reporting.get(member)?.suspended === true))
          noticeOnce(
            `Repository coordination for '${label}' is suspended. Review or clear the approval in the organization chart, or use GET /api/workspace-coordination and submit the quoted review token in If-Match. Home has not taken over.`,
          );
        continue;
      }
      if (proposal === undefined || proposal.coordinator !== record.declaration) continue;
      const resolved = resolveCoordinationMembers(records, record, proposal);
      noticeOnce(
        'error' in resolved
          ? `Repository coordination for '${label}' cannot be approved yet: ${resolved.error}`
          : `Repository coordination for '${label}' waits for your approval. Review it in the organization chart, or use GET /api/workspace-coordination and submit the exact member IDs with the quoted review token in If-Match.`,
      );
    }
  };
  let watchGeneration = 0;
  const declarations = createRecoveryCache<Awaited<ReturnType<typeof readAdmittedWorkspaceDeclarations>>>('generation');
  let declarationGeneration = 0;
  const invalidateDeclarations = () => {
    declarationGeneration++;
    declarations.invalidateAll();
  };
  const wakeBarrier = createWakeBarrier();
  const inventories = createSessionBundleCache<LoadedServerPackages, LoadedMcpPlugins>(
    bundler.recordLookup,
    // Session loads retain every candidate. A missing optional import is not a complete inventory.
    ({ entries, packages }) => packages.length === entries.filter((entry) => entry.scopes.includes('session')).length,
  );
  const invalidateInventories = () => {
    watchGeneration++;
    invalidateDeclarations();
    inventories.invalidateAll();
  };
  // Configuration is loaded at composition boundaries, never once per plugin lookup.
  const refreshWorkspaceDeclarations = async (root: string): Promise<void> => {
    const before = JSON.stringify([coordinationByRoot.get(root), invalidDeclarationRoots.get(root)]);
    const registrations = () => workspaces.list().filter((record) => record.root === root);
    const registered = registrations();
    const key = (records: readonly WorkspaceRecord[]) => JSON.stringify([declarationGeneration, root, records]);
    const revision = key(registered);
    const stale = () => revision !== key(registrations());
    try {
      const result = await declarations.get(revision, () =>
        readAdmittedWorkspaceDeclarations(hostFiles, root, registered),
      );
      if (stale()) return refreshWorkspaceDeclarations(root);
      declarationsByRoot.set(root, result.declarations);
      coordinationByRoot.set(root, result.coordination);
      invalidDeclarationRoots.delete(root);
      for (const message of result.notices) noticeOnce(message);
    } catch (error) {
      if (stale()) return refreshWorkspaceDeclarations(root);
      declarationsByRoot.delete(root);
      coordinationByRoot.delete(root);
      invalidDeclarationRoots.set(root, errorMessage(error));
      throw asError(error);
    } finally {
      noticeCoordination(root);
      // Before the hub exists, every first registration reads the reporting this refresh recorded.
      if ((hub as HeadlessHub | undefined) !== undefined) {
        refreshWorkspaces();
        if (before !== JSON.stringify([coordinationByRoot.get(root), invalidDeclarationRoots.get(root)]))
          hub.bumpRevision?.(WORKSPACE_COORDINATION_REVISION);
      }
    }
  };
  const workspaceInventory = createPoWorkspaceRegistry(() =>
    workspaces
      .list()
      .filter((record) => record.sandbox !== undefined || !invalidDeclarationRoots.has(record.root))
      .map((record) => {
        const declaration =
          record.sandbox !== undefined || record.declaration === undefined
            ? undefined
            : declarationsByRoot.get(record.root)?.find((entry) => entry.name === record.declaration);
        return {
          id: record.id,
          root: record.root,
          name: record.name,
          declaration: record.declaration,
          alias: declaration?.alias,
          metadata: declaration?.metadata ?? {},
        };
      }),
  );
  // A contained server's workspace keeps its host id: its checkout root is recorded under that id before anything
  // admits it, so an exact root match names it and the container's session ids belong to the host's workspace.
  if (sandboxIdentity?.workspaceId !== undefined) {
    const containedRoot = await resolveWorkspaceRoot(baseCwd);
    for (const record of workspaces.list())
      if (record.root === containedRoot && record.id !== sandboxIdentity.workspaceId)
        await workspaces.remove(record.id);
    if (!workspaces.list().some((record) => record.id === sandboxIdentity.workspaceId && record.root === containedRoot))
      await workspaces.add({ id: sandboxIdentity.workspaceId, root: containedRoot });
  }
  // Bound on the host scope before it is served, so a root's host plugin can register a provider while
  // it loads. Closed once the host scope is up.
  const sandboxes = createWorkspaceSandboxRegistry();
  const modelSources = new Set<Parameters<SharedModels['register']>[0]>();
  const logoutListeners = new Set<(providerId: string) => Promise<void> | void>();
  const sharedModels: SharedModels = {
    register(source) {
      modelSources.add(source);
      return () => {
        modelSources.delete(source);
      };
    },
    onProviderLogout(listener) {
      logoutListeners.add(listener);
      return () => {
        logoutListeners.delete(listener);
      };
    },
    async notifyProviderLogout(providerId) {
      await Promise.allSettled([...logoutListeners].map((listener) => Promise.resolve(listener(providerId))));
    },
  };
  const hostModelSettings = createConfigModelSettings({
    files: hostFiles,
    homeDirectory,
    environment: baseEnvironment,
  });
  // One failure memory for every session on this host; a sign-out forgets that provider's failures.
  const hostModelHealth = createModelHealth();
  logoutListeners.add((providerId) => hostModelHealth.clearProvider(providerId));
  // Workspaces whose scope this process served. The hub cannot serve one twice, so a workspace that gets
  // a sandbox and is cleared again in the same run is marked available again instead of readmitted.
  const servedWorkspaces = new Set<string>();
  /** Each workspace served here, first by id, with the packages its default selection offers the host scope. */
  let hostOffers: {
    readonly workspaceId: string;
    readonly packages: ReadonlyMap<
      string,
      { readonly packageRoot: string; readonly server: boolean; readonly version?: string }
    >;
  }[] = [];
  /** Set at shutdown, so no workspace copy takes over a host surface while the scopes unload. */
  let hostServicesStopping = false;
  // During restoration the plan includes scopes that have not finished mounting yet.
  let registrationOwners = new Map<string, string>();
  let restoringPlugins = true;
  const rankedOffers = (name: string) =>
    hostOffers
      .filter(({ packages }) => packages.has(name))
      .sort((a, b) => comparePackageVersions(b.packages.get(name)?.version, a.packages.get(name)?.version));
  let hostServices: ReturnType<typeof createHostServicesRegistry>;
  const createHostServices = (scope: PoServerScope) =>
    createHostServicesRegistry({
      cellFactory: scope.transactionFactory(),
      identify: (owner) => (owner.scope === 'host' ? 'host' : owner.context.workspaceId),
      registrationOwner: (name) => (hostServicesStopping ? undefined : registrationOwners.get(name)),
      rank: (ownerId, packageName) => {
        if (hostServicesStopping) return undefined;
        if (ownerId === 'host') return 0;
        return registrationOwners.get(packageName) === ownerId &&
          servedWorkspaces.has(ownerId) &&
          hostOffers.some(({ workspaceId, packages }) => workspaceId === ownerId && packages.get(packageName)?.server)
          ? 1
          : undefined;
      },
      open: async (_packageName, metadata) => scope.openActivationSite(metadata),
      onNotice: notice,
      ...(platform.telemetry === undefined ? {} : { telemetry: platform.telemetry }),
      onOwnersChanged: () => hostOwnersChanged(),
    });
  // Remembered workspaces (id to root) whose admission failed, such as a package import that ran while a build
  // rewrote it. The scope checks skip workspaces that are not served, so they retry these instead.
  const failedAdmissions = new Map<string, string>();
  // Beside the journals it names, because a record pointing at a sessions
  // directory it is not stored next to is a record that can outlive its target.
  const openSessions = createOpenSessionRegistry({
    onNotice: notice,
  });
  const recycled = await readRecycleState(serverDirectory);
  const restorePlan = prepareSessionRestore(recycled);
  // Process-local only: a manual Wake can retry after the file or software is repaired.
  const incompatibleSessions = new Set<string>();
  const pausedProfileSessions = new Set<string>();
  const recoverySessionIds = new Set(restorePlan.sessionIds);
  // A crash or recycle record wins; otherwise a named tunnel kept open through the last normal stop.
  const keptTunnel = await takeTunnelIntent(serverDirectory, notice);
  const tunnelToRestore = recycled?.tunnel ?? keptTunnel;
  let recoveryTunnel = tunnelToRestore;
  const keptRelay = await relayIntentKept(serverDirectory);
  let relayGrant: Awaited<ReturnType<typeof createPrivateRelayLink>>['grant'] | undefined;
  let relayWrites: Promise<void> = Promise.resolve();
  const persistRelay = (on: boolean) => {
    const intent = on ? relayGrant?.intent() : undefined;
    const write = relayWrites.then(() => keepRelayIntent(serverDirectory, intent));
    relayWrites = write.catch(() => notice('Could not save the Po Cloud relay state.'));
    return write;
  };
  let persistRecovery = (): void => {};
  let cleanShutdown = false;
  let recoveryWork: Promise<unknown> = Promise.resolve();
  let recoveryWrites: Promise<void> = Promise.resolve();
  let recovering = false;
  // The catalog tracks existence. Only unfinished work belongs in the restart journal.
  const trackSessionWork = (session: ReturnType<HeadlessHub['snapshot']>[number]) => {
    if (shuttingDown || signal.aborted || session.sessionProvenance === WORKFLOW_STEP_SESSION_PROVENANCE) return;
    const unfinished = hasUnfinishedWork(session);
    if (unfinished === recoverySessionIds.has(session.id)) return;
    if (unfinished) recoverySessionIds.add(session.id);
    else recoverySessionIds.delete(session.id);
    persistRecovery();
  };
  const recordLiveSession = async (
    created: Awaited<ReturnType<HeadlessHub['create']>>,
    repoRoot: string,
    groupingRoot: string,
    requireCodeMode?: boolean,
  ): Promise<void> => {
    if (created.workspaceId === undefined) throw new Error('The new session has no workspace.');
    // A revival reopens under the same id: the summary and coordinator persona live only on the record.
    const previous = openSessions.get(created.id);
    // A dormant assistant edit may be newer than the journal until revival replays it.
    const assistantState = (previous?.botRevision ?? 0) > (created.botRevision ?? 0) ? previous : created;
    const liveApplied = hub.appliedProfileState?.(created.id);
    const effectiveAppliedProfile = liveApplied?.explicitClear
      ? undefined
      : (liveApplied?.appliedProfile ?? previous?.appliedProfile);
    const saved = await openSessions.add({
      sessionId: created.id,
      workspaceId: created.workspaceId,
      cwd: created.cwd,
      repoRoot,
      groupingRoot,
      name: created.name,
      createdAt: created.createdAt,
      ...(created.parentSessionId === undefined ? {} : { parentSessionId: created.parentSessionId }),
      ...(created.sessionProvenance === undefined ? {} : { sessionProvenance: created.sessionProvenance }),
      ...(created.workflowStep === undefined ? {} : { workflowStep: created.workflowStep }),
      ...(created.startedBy === undefined ? {} : { startedBy: created.startedBy }),
      ...(requireCodeMode ? { requireCodeMode: true } : {}),
      ...(created.interaction === undefined ? {} : { interaction: created.interaction }),
      ...(created.groups === undefined || created.groups.length === 0 ? {} : { groups: [...created.groups] }),
      ...(assistantState?.bot === undefined
        ? assistantState?.botRevision
          ? { botRevision: assistantState.botRevision }
          : {}
        : { bot: { ...assistantState.bot }, botRevision: assistantState.botRevision ?? 0 }),
      ...recordCarryOver(previous),
      ...(effectiveAppliedProfile === undefined ? {} : { appliedProfile: { ...effectiveAppliedProfile } }),
    });
    if (saved === false) throw new Error('The new session could not be durably recorded.');
    hub.markAppliedProfilePersisted?.(created.id, effectiveAppliedProfile);
    incompatibleSessions.delete(created.id);
    pausedProfileSessions.delete(created.id);
    trackSessionWork(hub.session(created.id) ?? created);
    refreshSessionIdentities();
  };
  let lastBudgetSnapshot = '';
  let nextEventLoopTick = performance.now() + 1_000;
  const eventLoopMonitor = setInterval(() => {
    const now = performance.now();
    const budget = executionBudget.getSnapshot();
    const snapshot = JSON.stringify(budget);
    if (snapshot !== lastBudgetSnapshot) {
      lastBudgetSnapshot = snapshot;
      void telemetry
        .recordEvent('po_server.execution_budget', {
          host_pid: hostProcess.pid,
          running_jobs: budget.running,
          queued_jobs: budget.queued,
          limit: budget.limit,
        })
        .catch((error: unknown) => notice(`execution budget telemetry failed: ${String(error)}`));
    }
    const delay = Math.max(0, now - nextEventLoopTick);
    nextEventLoopTick = now + 1_000;
    // `none` means no named job ran: profile the host rather than reading scope checks.
    const jobs = [...recentJobs].join(':') || 'none';
    recentJobs.clear();
    for (const name of activeJobs.keys()) recentJobs.add(name);
    if (delay >= 100)
      void telemetry
        .recordEvent('po_server.event_loop_delay', {
          host_run_id: hostRunId,
          duration_ms: Math.round(delay),
          job_name: jobs,
        })
        .catch((error: unknown) => notice(`event loop telemetry failed: ${String(error)}`));
  }, 1_000);
  eventLoopMonitor.unref();
  const harnessTelemetry = createHarnessTelemetry({
    cwd: baseCwd,
    env: baseEnvironment,
    warn: rawNotice,
    host: hostPlatform.telemetry,
    deferSpans: true,
  });
  const baseSessionManager = createHeadlessSessionManager({
    publishSelectionStatus: publishHeadlessSelectionStatus,
    contextGroups: (scope) =>
      (scope.resolve(PO_MODE_CATALOG_CONTRACT)?.list() ?? [])
        .filter(({ state }) => state.activation === 'active')
        .map(({ descriptor }) => ({
          id: descriptor.id,
          label: descriptor.label,
          kind: 'mode',
        })),
  });
  const openingAdmissions = createOpeningAdmissions();
  type SessionSetup = {
    prepareContext?: (host: HeadlessSessionHost) => Promise<void>;
    placement?: Awaited<ReturnType<typeof createExecutionSource>>;
    cleanup: () => Promise<void>;
    bundle: LoadedServerPackages;
    mcpBundle: LoadedMcpPlugins;
    compositionRoot: string;
    initialProfileOutcome?: InitialProfileOutcome;
  };
  type SessionArtifacts = SessionSetup &
    Pick<HeadlessSessionHostOptions, 'inheritedSelection' | 'configHomeDirectory' | 'configEnvironment'> & {
      reloadingMembership?: SessionMembership;
      apis: PackageApiServer;
      retained: Map<
        string,
        { entry: LoadedServerPackages['entries'][number]; candidate: LoadedServerPackages['packages'][number] }
      >;
      applied?: AppliedGenerationMap<LoadedServerPackages['entries'][number]>;
    };
  /** The server's environment rooted at one configuration root, with no harness state of its own. */
  const rootEnvironment = (root: string): Record<string, string | undefined> => {
    const environment: Record<string, string | undefined> = {
      ...baseEnvironment,
      PO_ROOT: root,
    };
    for (const key of [HARNESS_STATE_POINTER, ...Object.values(HARNESS_STATE_KEYS)]) delete environment[key];
    return environment;
  };
  const pendingSessions = new Map<string, SessionSetup>();
  /** The last harness context built to report each repository's MCP projection, kept while it is current. */
  const repositoryContexts = new Map<string, { cleanup(): Promise<void> }>();
  const sessionArtifacts = new Map<string, SessionArtifacts>();
  const identities = (entries: LoadedServerPackages['entries']) =>
    entries.filter((entry) => entry.scopes.includes('session'));
  const applySessionOutcomes = (
    artifacts: SessionArtifacts,
    snapshot: LoadedServerPackages,
    outcomes: readonly ReconcilePackageOutcome[],
    packages?: ReadonlySet<string>,
  ): LoadedServerPackages => {
    const previous = artifacts.bundle;
    const applied = buildServerAppliedGenerationMap(
      artifacts.applied ?? new Map(),
      identities(snapshot.entries).filter((entry) => !packages || packages.has(entry.packageName)),
      outcomes,
      packages,
      identities(previous.entries),
    );
    // A targeted pass can withdraw a dependent outside the requested set.
    const reported = new Set(outcomes.map((outcome) => outcome.packageName));
    const prior = new Map(previous.entries.map((entry) => [entry.packageName, entry]));
    const keep = (name: string) =>
      (packages !== undefined && !packages.has(name) && !reported.has(name)) ||
      (prior.has(name) && applied.get(name)?.entry === prior.get(name));
    const useCandidate = (name: string) => !keep(name) && applied.get(name)?.entry !== undefined;
    // Keep at most one alternate per package: a pending candidate or the build probation can restore.
    for (const { packageName: name, status } of outcomes) {
      const pending =
        status === 'pending_initial' || status === 'active_with_pending_replacement' || status === 'deferred';
      if (!pending && (keep(name) || (useCandidate(name) && prior.get(name)?.url === applied.get(name)?.entry?.url)))
        continue;
      if (pending && packages && !packages.has(name)) continue;
      const source = pending ? snapshot : previous;
      const entry = source.entries.find((item) => item.packageName === name);
      const candidate = source.packages.find((item) => item.declaration.packageName === name);
      if (entry && candidate && (pending || useCandidate(name))) artifacts.retained.set(name, { entry, candidate });
      else artifacts.retained.delete(name);
    }
    artifacts.applied = applied;
    artifacts.bundle = {
      entries: [
        ...previous.entries.filter((entry) => keep(entry.packageName)),
        ...snapshot.entries.filter((entry) => useCandidate(entry.packageName)),
      ],
      packages: [
        ...previous.packages.filter(({ declaration }) => keep(declaration.packageName)),
        ...snapshot.packages.filter(({ declaration }) => useCandidate(declaration.packageName)),
      ],
    };
    return artifacts.bundle;
  };

  // Pending and deferred declarations still need a deletion check even when they serve no entry.
  const sessionMembership = (artifacts: SessionArtifacts) => {
    const names = new Set(
      artifacts.bundle.entries.filter((entry) => entry.scopes.includes('session')).map((entry) => entry.packageName),
    );
    for (const [name, outcome] of artifacts.applied ?? []) {
      if (outcome.status === 'pending_initial' || outcome.status === 'deferred' || outcome.generation !== null)
        names.add(name);
    }
    return names;
  };
  /** Each host's session package root, where its session services (background work included) live. */
  const sessionServiceRoots = new WeakMap<HeadlessSessionHost, PoServerScope>();
  const deferredReloads = new WeakSet<HeadlessSessionHost>();
  const workHoldsReload = (host: HeadlessSessionHost) => {
    const work = sessionServiceRoots.get(host)?.resolve(PO_BACKGROUND_WORK_CONTRACT);
    return work !== undefined && holdsPackageReload(work.snapshot());
  };
  const retryWatchedReload = () => {
    if (!shuttingDown && !signal.aborted)
      void scopeReload
        .pickUpSync('upm')
        .catch((error: unknown) => notice(`Deferred reload failed: ${errorMessage(error)}`));
  };
  const requireReleasedTools = (hosts: readonly HeadlessSessionHost[], watched: boolean) => {
    const busy = hosts.filter(workHoldsReload);
    if (!busy.length) return;
    if (watched) for (const host of busy) deferredReloads.add(host);
    throw new PackageReloadDeferredError({
      message: 'Package reload deferred until active work and result delivery finish.',
    });
  };
  const settingsRefresh = createSessionSettingsRefresh(notice, cliHost.bindAsyncContext);
  /** Assigned once packages can load: reloads one running session's own packages. */
  let reloadSessionPackages:
    | ((
        sessionId: string,
        ticket?: WatchedReloadTicket,
        packages?: ReadonlySet<string>,
        expected?: ReadonlyMap<string, string>,
      ) => Promise<PackageReconcileResult>)
    | undefined;
  const watchedReloads = createWatchedReloads<SessionArtifacts>(
    (id) => sessionArtifacts.get(id),
    (id) => hub.session(id)?.workspaceId,
    async (id, ticket) => {
      try {
        await reloadSessionPackages?.(id, ticket, ticket.packages);
      } catch (error) {
        if (!(error instanceof PackageReloadDeferredError))
          notice(`Session '${id}' reload failed: ${errorMessage(error)}`);
      }
    },
  );
  /** Assigned with reloadSessionPackages: re-applies one session's selection axes from disk. */
  let refreshSessionSelection:
    | ((sessionId: string, axes: readonly PoHeadlessRefreshAxis[]) => Promise<void>)
    | undefined;
  let mountSessionApis:
    | ((options: HeadlessSessionHostOptions, host: HeadlessSessionHost) => Promise<PackageApiServer>)
    | undefined;
  /**
   * Shutdown runs every session through the same close path a user-initiated
   * close uses, so without this the registry would be emptied by the very event
   * it exists to survive.
   */
  let shuttingDown = false;
  const admission = new AbortController();
  const openingSessions = new Set<Promise<PoHubSessionScope>>();
  // Host result joins and retry policy only. Attempts and phases belong to the hub.
  type Revival = { promise: Promise<void>; manual?: true; automatic?: true; profileTimedOut?: true };
  const reviving = new Map<string, Revival>();
  const wakeWaiters = new Set<() => void>();
  const resumeRecovery = () => {
    for (const resume of wakeWaiters) resume();
  };
  const revivalRetries = new Map<string, { timer: ReturnType<typeof setTimeout>; count: number }>();
  const recovery = createSessionRecovery();
  let sessionRecoveryEvents = 0;
  const reportRecovery = recoveryReporter((fields) => {
    sessionRecoveryEvents += 1;
    return telemetry.recordEvent('po_server.session_recovery', { host_run_id: hostRunId, ...fields });
  });
  const automaticRevivals = new Map<string, ReturnType<NonNullable<PoHubSessionService['revive']>>>();
  const pendingRecovery = new Set<Promise<void>>();
  const trackRecovery = (job: Promise<void>) => {
    pendingRecovery.add(job);
    void job.finally(() => pendingRecovery.delete(job));
  };
  let settleRecoveryWorkspace: ((sessionId: string) => Promise<void>) | undefined;
  const clearRevivalRetry = (sessionId: string): number => {
    const retry = revivalRetries.get(sessionId);
    if (retry === undefined) return 0;
    clearTimeout(retry.timer);
    revivalRetries.delete(sessionId);
    return retry.count;
  };
  const cancelRevival = (sessionId: string) => {
    clearRevivalRetry(sessionId);
    const opening = reviving.get(sessionId);
    if (opening === undefined) return;
    return hub
      .closeSession(sessionId, { keepDormant: true })
      .then(() => Promise.allSettled([opening.promise]))
      .catch((error: unknown) => notice(`Session '${sessionId}' recovery cancellation failed: ${errorMessage(error)}`));
  };
  let persistenceDegraded = false;
  const recoveryFlusher = createRecoveryFlusher<{ ids: string[]; details: Parameters<typeof writeRecycleFile>[2] }>(
    async ({ ids, details }) => {
      try {
        await writeRecycleFile(serverDirectory, ids, details);
        persistenceDegraded = false;
      } catch (error) {
        persistenceDegraded = true;
        throw error;
      }
    },
    (error) => notice(`Could not persist crash recovery: ${errorMessage(error)}`),
  );
  persistRecovery = () => {
    if (shuttingDown || signal.aborted) return;
    const ids = [...recoverySessionIds];
    const details = {
      kind: 'live' as const,
      crashRestores: restorePlan.crashRestores,
      ...(recoveryTunnel === undefined ? {} : { tunnel: recoveryTunnel }),
    };
    recoveryFlusher.persist({ ids, details });
  };

  /**
   * Remove: a host session is hidden and kept restorable for 7 days (the sweep tears it down later). Container
   * sessions, and a contained server's own sessions, keep the immediate path because their files live in a container.
   */
  const markSessionRemoved = async (sessionId: string): Promise<void> => {
    await cancelRevival(sessionId);
    incompatibleSessions.delete(sessionId);
    pausedProfileSessions.delete(sessionId);
    recoverySessionIds.delete(sessionId);
    persistRecovery();
    // A container session's files live in its container, which removes them, as do a host session's the host just
    // handed over.
    const handedTo = handoff?.handedOff(sessionId);
    if (router !== undefined && (router.owns(sessionId) || handedTo !== undefined)) {
      await router.removeSession(sessionId, handedTo);
      handoff?.forget(sessionId);
      await openSessions.remove(sessionId);
      return;
    }
    if (sandboxIdentity === undefined) {
      await sessionRemoval.mark(sessionId);
      return;
    }
    const directories = await readSessionFileDirectories(platform.sessions, sessionId, cliHost.path);
    await removeSessionFiles({
      platform,
      sessionId,
      environment: baseEnvironment,
      artifactDirectory: path.join(
        directories?.agentDirectory ?? piAgentDirectory(baseEnvironment, homeDirectory, cliHost.path),
        'po-artifacts',
        sessionId,
      ),
      ...(directories === undefined ? {} : { directories }),
    });
    // Leave the record available for a retry until both output roots have been removed.
    await openSessions.remove(sessionId);
  };

  /** Routes the sessions of contained workspaces into their containers; host servers only. */
  let router: SandboxRouter | undefined;
  /** Hands sessions over between the host and a sandbox's Po home when a workspace switches; host servers only. */
  let handoff: SandboxSessionHandoff | undefined;
  /** The sandboxed workspace's provider, when it runs with a Po home on host disk that sessions can move into. */
  const handoffProviderOf = (workspaceId: string | undefined): HandoffProvider | undefined => {
    const sandbox = workspaces.list().find((workspace) => workspace.id === workspaceId)?.sandbox;
    return sandbox === undefined ? undefined : handoffProvider(sandboxes.get(sandbox));
  };
  /** The host's own part of a sandbox's state: a handover in progress, or a switch that failed. */
  const sandboxTransitions = new Map<string, SandboxStatusFields & { failedDirection?: 'on' | 'off' }>();
  /** Set once the host scope has loaded, so a provider missing by then is missing for good. */
  let sandboxProvidersSettled = false;
  /**
   * A workspace's live sandbox state. A sandboxed one: the host's transition, else running while linked, else what
   * its provider reports. A local one: unavailable when no provider is loaded at all, or when every provider that
   * reports availability cannot run sandboxes now, so the switch can say why it is off.
   */
  const sandboxStatus = (record: WorkspaceRecord): SandboxStatusFields => {
    if (record.sandbox === undefined) {
      // A provider that is loaded but still checking reports nothing, and neither does a contained server.
      if (sandboxProvidersSettled && sandboxIdentity === undefined && sandboxes.list().length === 0)
        return {
          sandboxState: 'unavailable',
          sandboxReason: 'No sandbox provider is loaded. Turn on Help mode and ask Po to check the sandbox setup.',
        };
      const reports = sandboxProvidersByPriority(sandboxes.list())
        .map((provider) => provider.availability?.())
        .filter((report) => report !== undefined);
      const blocked = reports.find((report) => !report.available);
      return blocked === undefined || blocked.available || reports.some((report) => report.available)
        ? {}
        : { sandboxState: 'unavailable', sandboxReason: blocked.reason };
    }
    // A switch that is starting the sandbox gives way to running, or to a failure its provider reports.
    const transition = sandboxTransitions.get(record.id);
    if (transition !== undefined && transition.sandboxState !== 'starting')
      return { sandboxState: transition.sandboxState, sandboxReason: transition.sandboxReason };
    if (router?.connected(record.id) === true) return { sandboxState: 'running' };
    const provider = sandboxes.get(record.sandbox);
    if (provider === undefined)
      return sandboxProvidersSettled
        ? {
            sandboxState: 'unavailable',
            sandboxReason: `The sandbox provider '${record.sandbox}' is not installed.`,
          }
        : {};
    const availability = provider.availability?.();
    if (availability !== undefined && !availability.available)
      return {
        sandboxState: 'unavailable',
        sandboxReason: availability.reason,
      };
    const status = provider.status?.(record.id);
    if (status?.state === 'failed') return { sandboxState: 'failed', sandboxReason: status.reason };
    // Running in the provider but not linked yet still counts as starting, as does a provider still checking.
    return (
      transition ??
      (status !== undefined || (provider.availability !== undefined && availability === undefined)
        ? { sandboxState: 'starting' }
        : {})
    );
  };
  const hubEntry = (
    record: WorkspaceRecord,
    available: boolean,
    reporting = repositoryReporting(workspaces.list(), coordinationByRoot, invalidDeclarationRoots),
  ): HeadlessWorkspace => hubWorkspace(record, available, sandboxStatus(record), reporting.get(record.id));

  /** Publish one coherent reporting view even when several workspace edges changed. */
  const refreshWorkspaces = (workspaceId?: string): void => {
    const records = workspaces.list();
    const reporting = repositoryReporting(records, coordinationByRoot, invalidDeclarationRoots);
    const changes = hub.workspaces().flatMap((known) => {
      if (workspaceId !== undefined && known.id !== workspaceId) return [];
      const record = records.find((candidate) => candidate.id === known.id);
      // A record whose sandbox changed is registered by the switch itself.
      if (record === undefined || known.sandbox !== record.sandbox) return [];
      const available = record.sandbox === undefined ? known.available !== false : router?.connected(known.id) === true;
      const entry = hubEntry(record, available, reporting);
      return available === (known.available !== false) && sameSandboxStatus(entry, known) && sameReportsTo(entry, known)
        ? []
        : [entry];
    });
    if (!changes.length) return;
    if (hub.registerWorkspaces) hub.registerWorkspaces(changes);
    else for (const entry of changes) hub.registerWorkspace(entry);
    hostServicesChanged();
  };
  const refreshWorkspace = (workspaceId: string) => refreshWorkspaces(workspaceId);
  const stopSandboxWatches: (() => void)[] = [];
  /**
   * A host session of a workspace that is now sandboxed closed: it follows the workspace into the sandbox, and the
   * host scope, kept only for host sessions, unloads with the last of them.
   */
  const handOffClosedSession = async (sessionId: string, workspaceId: string, keepDormant: boolean): Promise<void> => {
    const provider = handoffProviderOf(workspaceId);
    if (provider === undefined || handoff === undefined) return;
    try {
      await handoff.sessionClosed(sessionId, workspaceId, keepDormant, provider);
    } catch (error) {
      notice(`Session ${sessionId} could not follow its workspace into the sandbox: ${errorMessage(error)}`);
    }
    const hostSessionsLeft = baseSessionManager
      .sessions()
      .some(
        (host) =>
          host.runtime.sessionId !== sessionId && hub.session(host.runtime.sessionId)?.workspaceId === workspaceId,
      );
    if (hostSessionsLeft || !servedWorkspaces.has(workspaceId)) return;
    servedWorkspaces.delete(workspaceId);
    await hub
      .unloadWorkspaceScope?.(workspaceId)
      .catch((error: unknown) => notice(`Workspace '${workspaceId}' scope did not unload: ${errorMessage(error)}`));
    hostServicesChanged();
  };
  const finalizers = createSessionFinalizers();
  const closeManagedSession = (sessionId: string, options?: HeadlessSessionCloseOptions): Promise<void> =>
    finalizers.run(sessionId, async () => {
      const started = performance.now();
      let outcome = 'failure';
      try {
        await disposeManagedSession(sessionId, options);
        outcome = 'success';
      } finally {
        reportRecovery({ session_id: sessionId, phase: 'disposal', outcome, duration_ms: performance.now() - started });
      }
    });
  const disposeManagedSession = async (sessionId: string, options?: HeadlessSessionCloseOptions): Promise<void> => {
    if (options?.keepDormant !== true || shuttingDown) void cancelRevival(sessionId);
    else clearRevivalRetry(sessionId);
    // A container session never had a host record or host outputs; at shutdown its mirror only lets go.
    if (router?.mirror(sessionId) !== undefined) {
      await router.closeSession(sessionId, {
        keepDormant: options?.keepDormant === true,
        disposeOnly: shuttingDown,
      });
      return;
    }
    // The hub has already unregistered the session; its record still names the workspace.
    const closingWorkspaceId = openSessions.get(sessionId)?.workspaceId;
    // A released session keeps its record, which is what lists it as dormant.
    if (!shuttingDown) {
      recoverySessionIds.delete(sessionId);
      persistRecovery();
      if (options?.keepDormant !== true) {
        incompatibleSessions.delete(sessionId);
        pausedProfileSessions.delete(sessionId);
        await openSessions.remove(sessionId);
      }
    }
    const artifacts = sessionArtifacts.get(sessionId);
    sessionArtifacts.delete(sessionId);
    clientInventories.delete(`session:${sessionId}`);
    webCompositions?.remove({ scope: 'session', sessionId });
    webCompositions?.removeNative({ scope: 'session', sessionId });
    // Stop the turn and dispatch session_shutdown while its packages are still installed.
    await disposeSession(
      sessionId,
      () => baseSessionManager.closeSession(sessionId, { reason: shuttingDown ? 'host_shutdown' : options?.reason }),
      () => artifacts?.apis.close(),
      () => artifacts?.cleanup(),
      notice,
    );
    if (!shuttingDown && closingWorkspaceId !== undefined)
      await handOffClosedSession(sessionId, closingWorkspaceId, options?.keepDormant === true);
  };
  const canReleaseAssistant = (id: string) =>
    !shuttingDown &&
    !signal.aborted &&
    !reviving.has(id) &&
    !revivalRetries.has(id) &&
    sandboxIdentity === undefined &&
    !router?.owns(id) &&
    !handoff?.handedOff(id) &&
    openSessions.complete?.() === true &&
    standaloneAssistant(hostRecord(id));
  /** Only record a successful fenced release. A concurrent admission or ownership change wins. */
  const releaseIdleSession = async (sessionId: string, source: 'autostop' | 'sweep'): Promise<boolean> => {
    const record = hostRecord(sessionId);
    const eligible = () => canReleaseAssistant(sessionId) && hostRecord(sessionId) === record;
    const matchesLiveAssistant = () => {
      const live = hub.session(sessionId);
      return live?.bot !== undefined && (live.botRevision ?? 0) === record?.botRevision && eligible();
    };
    const assistant = matchesLiveAssistant();
    const released = (await hub.dehydrateIfIdle?.(sessionId, source, matchesLiveAssistant)) ?? false;
    if (
      released &&
      assistant &&
      record?.botRevision !== undefined &&
      eligible() &&
      !hub.session(sessionId) &&
      !recoverySessionIds.has(sessionId) &&
      !(await openSessions.add({ ...record, idleAssistantRevision: record.botRevision }))
    )
      notice(`Session '${sessionId}' will use normal recovery because its idle state could not be recorded.`);
    // A held session is retried every sweep minute; only autostop reports `blocked`, so the sweep stays quiet.
    if (released || source === 'autostop')
      void telemetry
        .recordEvent('po_server.session_release', { source, outcome: released ? 'released' : 'blocked' })
        .catch((error: unknown) => notice(`session release telemetry failed: ${String(error)}`));
    return released;
  };

  const sessionManager: HeadlessSessionManager = {
    async create(sessionOptions) {
      const setup = pendingSessions.get(sessionOptions.sessionId);
      let host: HeadlessSessionHost;
      try {
        if (
          setup &&
          sessionOptions.workspaceId &&
          !sessionOptions.parentSessionId &&
          !sandboxIdentity &&
          remoteRuntime?.executionRequest
        ) {
          const session = { sessionId: sessionOptions.sessionId, workspaceId: sessionOptions.workspaceId };
          const remote = remoteRuntime;
          const source = async () => {
            const membership = remote.calendarHostPair as ExecutionRoster | undefined;
            const account = remote.accountVaultIdentity?.();
            if (!membership || !account) return;
            const database = await networkDatabase();
            if (!database) return;
            const networkId = (await remote.networkComposition?.())?.network?.networkId;
            if (!networkId) return;
            const delegation = await runtime.executionSource?.(session);
            if (runtime.executionSource && !delegation) return;
            const policy = await nodeExecutionSource(session, {
              delegation,
              discoveryEnabled: directoryEnabled,
              coordinator() {
                const live = hub
                  .snapshot()
                  .filter(
                    (s) =>
                      s.workspaceId === session.workspaceId &&
                      !s.parentSessionId &&
                      s.sessionProvenance === COORDINATOR_SESSION_PROVENANCE,
                  );
                return live.length === 1 && live[0]?.id === session.sessionId;
              },
              database: await openFederationAuthority(await hub.sessionParentScope(undefined)),
              placement: database,
              membership,
              networkId,
              enabled: executionEnabled,
              approvals: () => sessionServiceRoots.get(host)?.resolve(PO_APPROVAL_CONTRACT),
              current(owner) {
                const record = hostRecord(session.sessionId);
                const starter = record?.startedBy;
                const share = record?.share;
                return (
                  !shuttingDown &&
                  remoteRuntime === remote &&
                  remote.accountVaultIdentity?.() === account &&
                  baseSessionManager.get(session.sessionId) === host &&
                  hub.session(session.sessionId)?.workspaceId === session.workspaceId &&
                  record?.workspaceId === session.workspaceId &&
                  !record.parentSessionId &&
                  (!starter || (starter.issuer === owner.issuer && starter.subject === owner.subject)) &&
                  (!share || (share.visibility !== 'team' && !share.view?.length && !share.interact.length)) &&
                  hub
                    .workspaces()
                    .some(
                      (w) =>
                        w.id === session.workspaceId && w.available !== false && !w.sandbox && w.kind !== 'session',
                    )
                );
              },
            });
            if (!policy) return;
            return createExecutionSource(
              session,
              {
                ...policy,
                onProbeFailure(target, cause) {
                  policy.onProbeFailure?.(target, cause);
                  notice(`Remote execution probe failed for host ${target.hostId}: ${errorMessage(cause)}`);
                },
              },
              async (request) => {
                if (
                  !remoteRuntime?.executionRequest ||
                  baseSessionManager.get(session.sessionId) !== host ||
                  hub.session(session.sessionId)?.workspaceId !== session.workspaceId ||
                  shuttingDown
                )
                  throw new Error('Execution unavailable');
                return remoteRuntime.executionRequest(request);
              },
            );
          };
          setup.placement = await source().catch(() => {
            noticeOnce('Remote execution unavailable. Check the host federation authority and placement storage.');
            return undefined;
          });
        }
        const remoteChild = setup?.placement;
        // po-autostop's shutdown goes through the hub, so a released session closes its APIs and stays listed as dormant.
        host = await baseSessionManager.create({
          ...sessionOptions,
          switchPublication: wakeBarrier,
          ...(remoteChild
            ? {
                childSessions: (options) =>
                  (sessionOptions.childSessions ?? createHeadlessChildSessionServiceProvider)({
                    ...options,
                    remoteChild,
                  }),
              }
            : {}),
          requestShutdown:
            sessionOptions.requestShutdown ??
            autostopRelease(
              sessionOptions.sessionId,
              (id) => releaseIdleSession(id, 'autostop'),
              (error) => notice(`Session '${sessionOptions.sessionId}' release failed: ${errorMessage(error)}`),
            ),
        });
      } catch (error) {
        if (setup !== undefined && pendingSessions.delete(sessionOptions.sessionId))
          await setup.cleanup().catch((cleanupError: unknown) => notice(String(cleanupError)));
        throw asError(error);
      }
      if (setup === undefined || mountSessionApis === undefined) return host;
      try {
        const prepare = setup.prepareContext;
        delete setup.prepareContext;
        await prepare?.(host);
        // Let interactive Wake finish before competing for the event loop with API mounting.
        // Bound the yield: a stalled Wake may itself depend on an automatic session.
        const revival = reviving.get(sessionOptions.sessionId);
        if (revival?.automatic && !revival.manual && [...reviving.values()].some((entry) => entry.manual)) {
          await cliHost.run(
            Effect.callback<void>((done) => {
              const resume = () => {
                clearTimeout(timer);
                wakeWaiters.delete(resume);
                done(Effect.void);
              };
              const timer = setTimeout(resume, 32);
              wakeWaiters.add(resume);
              return Effect.sync(() => {
                clearTimeout(timer);
                wakeWaiters.delete(resume);
              });
            }),
          );
        }
        const apis = await mountSessionApis(sessionOptions, host);
        pendingSessions.delete(sessionOptions.sessionId);
        const { inheritedSelection, configHomeDirectory, configEnvironment } = sessionOptions;
        const artifacts: SessionArtifacts = {
          ...setup,
          retained: new Map(),
          apis,
          inheritedSelection,
          configHomeDirectory,
          configEnvironment,
        };
        const scope = sessionServiceRoots.get(host);
        if (scope) {
          const names = identities(setup.bundle.entries).map((entry) => entry.packageName);
          artifacts.bundle = { entries: [], packages: [] };
          applySessionOutcomes(artifacts, setup.bundle, scope.outcomes(names));
        }
        sessionArtifacts.set(sessionOptions.sessionId, artifacts);
        return host;
      } catch (error) {
        pendingSessions.delete(sessionOptions.sessionId);
        await baseSessionManager
          .closeSession(sessionOptions.sessionId)
          .catch((closeError: unknown) => notice(String(closeError)));
        await setup.cleanup().catch((cleanupError: unknown) => notice(String(cleanupError)));
        throw asError(error);
      }
    },
    get: (sessionId) => baseSessionManager.get(sessionId) ?? router?.mirror(sessionId),
    sessions: () => [...baseSessionManager.sessions(), ...(router?.mirrors() ?? [])],
    closeSession: closeManagedSession,
    async close() {
      const ids = sessionManager.sessions().map((session) => session.runtime.sessionId);
      // Start each session's deadline only when it gets a teardown slot.
      const failures: unknown[] = [];
      const pending = ids.values();
      const drain = async () => {
        for (const id of pending) {
          try {
            await waitForSessionShutdown(id, closeManagedSession(id), 'host_shutdown');
          } catch (error) {
            failures.push(error);
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(8, ids.length) }, drain));
      // Include closes already removed from the manager and phases still running after a caller deadline.
      await finalizers.drain();
      if (failures.length > 0) throw new AggregateError(failures, 'Headless session shutdown failed');
    },
  };

  let requestSessionApi: (scope: PoHubSessionScope, request: PoHubSessionApiRequest) => Promise<Response> = async () =>
    Response.json({ error: 'Session API unavailable.' }, { status: 404 });
  /** Assigned once the shared API context exists: the host-side APIs of a workspace whose scope it does not serve. */
  let unservedWorkspaceApi: NonNullable<HeadlessHubOptions['unservedWorkspaceApi']> = () => undefined;
  let openSession: (
    request: PoHubSessionCreateRequest,
    sessionId?: string,
    groupingWorkspaceId?: string,
    restore?: boolean | { settings: PoSessionAssistant | null; revision: number; expectedRevision: number },
    joinedAttempt?: ReturnType<HeadlessHub['lifecycle']['begin']>,
    assertCommit?: () => void,
    manualRestore?: { profileTimedOut?: true },
    freshPlacementId?: string,
  ) => Promise<PoHubSessionScope> = async () => {
    throw new Error('The cockpit session service is not ready.');
  };
  let admitWorkspace: (
    root: string,
    options?: WorkspaceAdmissionOptions,
  ) => Promise<HeadlessWorkspace & { available: boolean }> = async () => {
    throw new Error('Workspace admission is not ready.');
  };
  let generalWorkspace: Promise<HeadlessWorkspace> | undefined;
  /** Assigned once session revival is wired; absent before then, when no session or workspace can ask for one. */
  let coordinators: CoordinatorService | undefined;
  /** Assigned with the session API wiring, before any session can be revived. */
  let restoreSessionSummary: (record: OpenSessionRecord) => void = () => undefined;
  // Host packages can inspect saved sessions before the revival API is wired.
  /** Set once start-up restore has settled; until then the stored directory may still be changing. */
  let directoryRestored = false;
  // Host activation can schedule a profile refresh before the registry owner has opened the database.
  const allDormant = (): readonly OpenSessionRecord[] =>
    openSessions.hydrated ? [...openSessions.list(), ...(router?.dormant() ?? [])] : [];
  // Successful registry writes replace the list. Consult the live sandbox directory on host misses.
  const hostRecord = (id: string) => openSessions.get(id);
  const clearIdleCheckpoint = async (id: string) => {
    const saved = hostRecord(id);
    if (saved?.idleAssistantRevision === undefined) return;
    const { idleAssistantRevision: _idle, ...active } = saved;
    if (!(await openSessions.add(active))) throw new Error('Could not durably resume the saved session.');
  };
  const dormantRecordFor = (id: string) =>
    hostRecord(id) ?? router?.dormant().find((record) => record.sessionId === id);
  let ensureRememberedWorkspace: (workspaceId: string) => Promise<void> = async () => undefined;
  let restoreRememberedWorkspaces: (sessionIds: readonly string[]) => Promise<void> = async () => undefined;
  let rememberedWorkspacesRestoration: Promise<void> = Promise.resolve();
  const revivalReadyLatch = Latch.makeUnsafe(false);
  const revivalReady = cliHost.run(revivalReadyLatch.await);
  const resolveRevivalReady = () => {
    revivalReadyLatch.openUnsafe();
  };
  let reviveSession: NonNullable<PoHubSessionService['revive']> = async (sessionId, options) => {
    if (!options?.automatic) throw new Error('Session revival is not ready.');
    await revivalReady;
    if (signal.aborted || shuttingDown) return 'paused';
    return reviveSession(sessionId, options);
  };
  let remoteRuntime: RemoteRuntime | undefined;
  // One origin for the host scope and Session MCP, so both always report the same public URL.
  const remoteOrigin = {
    current: () => remoteRuntime?.remote.publicOrigin(),
    revision: () => remoteRuntime?.remote.publicOriginRevision() ?? 0,
  };
  // The global settings of everyone who granted them to this host, cached for readPoConfig; new sessions pick
  // up a refreshed copy.
  const refreshGlobalSettings = () =>
    refreshGlobalSettingsCache(
      hostFiles,
      async (operation, input) => remoteRuntime?.accountCall?.(operation, input),
      BACKGROUND_CONTEXT,
      { path: configPathApi, homeDirectory, environment: baseEnvironment },
    ).catch((error: unknown) => notice(`Global settings refresh failed: ${String(error)}`));
  const globalSettingsRefresh = setInterval(() => void refreshGlobalSettings(), 10 * 60_000);
  globalSettingsRefresh.unref();
  let notifyAttention: import('@agimon-ai/po-core/headlessProtocol').ConnectionAccess['notifyAttention'];
  let stopNativePush: (() => void) | undefined;
  let liveActivityPush: ReturnType<typeof subscribeLiveActivityPush> | undefined;
  const computerUse = runtime.parentIpc
    ? await createComputerUseBinding(runtime.parentIpc, {
        isDeviceAuthorized: (id) => remoteRuntime?.remote.isDeviceAuthorized(id) === true,
        stepUpRequired: () => remoteRuntime?.remote.stepUpRequired('computer-use.activate') === true,
      })
    : undefined;
  /** Packages whose build failed since their scope's last commit, keyed like `bundler` scopes. */
  const failedPackages = new Map<string, Set<string>>();
  const borrowedPackages = new Map<string, Set<string>>();
  const takeBorrowedPackages = (key: string) => {
    const borrowed = borrowedPackages.get(key) ?? new Set<string>();
    borrowedPackages.delete(key);
    return borrowed;
  };
  /**
   * What Help's `help_status` reads: each package's latest failure per scope, oldest dropped first. Failures stay
   * here and in the log, never in a conversation: a plugin build is not the person's chat.
   */
  const packageFailures = new Map<string, PoPackageFailureRecord>();
  const recordPackageFailure = (record: Omit<PoPackageFailureRecord, 'at'>): boolean => {
    const id = `${record.scope}\0${record.packageName}`;
    const existing = packageFailures.get(id);
    const reason = nextPackageFailureReason(existing?.reason, record.reason);
    const changed =
      existing === undefined ||
      existing.stage !== record.stage ||
      existing.reason !== reason ||
      existing.previous !== record.previous;
    packageFailures.delete(id);
    packageFailures.set(id, {
      ...record,
      reason,
      at: new Date().toISOString(),
    });
    for (const oldest of packageFailures.keys()) {
      if (packageFailures.size <= PACKAGE_FAILURE_LIMIT) break;
      packageFailures.delete(oldest);
    }
    return changed;
  };
  /** Ends one install of a scope: returns the packages that failed to apply and clears the rest's record. */
  const takeFailedPackages = (
    key: string,
    packages: readonly {
      readonly declaration: { readonly packageName: string };
    }[],
  ): ReadonlySet<string> => {
    const failed = failedPackages.get(key) ?? new Set<string>();
    failedPackages.delete(key);
    for (const { declaration } of packages)
      if (!failed.has(declaration.packageName)) packageFailures.delete(`${key}\0${declaration.packageName}`);
    return failed;
  };
  const profileSourceScopes = new Map<
    string,
    {
      context: PoServerScope;
      workspaceId?: string;
    }
  >();
  let hostProfileSourcesContext: PoServerScope | undefined;
  const profileSourceRefreshCleanups = new Map<string, () => void>();
  const runProfileLog = (effect: Effect.Effect<void>) => hostRuntime.runSync(effect);
  const profileSourcesRefresh = bindProfileSourcesRefresh(
    [],
    () => {
      void hub.refreshSessionProfiles?.();
    },
    runProfileLog,
  );
  const resolveProfileSourcesForScope = (scope?: { readonly workspaceId?: string }) => {
    if (scope?.workspaceId !== undefined) {
      const entry = profileSourceScopes.get(scope.workspaceId);
      if (entry !== undefined) {
        return readProfileSources(
          entry.context,
          entry.workspaceId === undefined ? undefined : { workspaceId: entry.workspaceId },
        );
      }
    }
    return hostProfileSourcesContext === undefined ? undefined : readProfileSources(hostProfileSourcesContext);
  };
  let hub!: HeadlessHub;
  const promoteCreation = (id: string) => {
    if ('promoteCreation' in hub && typeof hub.promoteCreation === 'function') hub.promoteCreation(id);
  };
  const nominationChangedListeners = new Set<(coordinatorWorkspaceId: string) => Promise<void> | void>();
  const notifyNominationChanged = async (coordinatorWorkspaceId: string): Promise<void> => {
    // Notify a snapshot because listeners can subscribe or unsubscribe while a callback awaits.
    for (const listener of Array.from(nominationChangedListeners)) {
      await listener(coordinatorWorkspaceId);
    }
  };
  let dormantCatalogReady = false;
  const dormantCatalogListeners = new Set<() => void>();
  const discoveryListeners = new Set<(sessionId: string) => void>();
  const notifyDiscovery = (sessionId: string) => {
    if (shuttingDown || signal.aborted) return;
    for (const listener of discoveryListeners) {
      try {
        listener(sessionId);
      } catch (error) {
        notice(`Session discovery listener failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  };
  const onSessionsReady = (listener: () => void) => {
    if (dormantCatalogReady) {
      listener();
      return () => {};
    }
    dormantCatalogListeners.add(listener);
    return () => dormantCatalogListeners.delete(listener);
  };
  const markDormantCatalogReady = (): void => {
    if (dormantCatalogReady) return;
    dormantCatalogReady = true;
    for (const listener of Array.from(dormantCatalogListeners)) {
      try {
        listener();
      } catch (error) {
        notice(`Session catalog readiness listener failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    dormantCatalogListeners.clear();
  };
  let lockedWorkspaceRecords: readonly WorkspaceRecord[] | undefined;
  const currentWorkspaceRecords = (): readonly WorkspaceRecord[] => lockedWorkspaceRecords ?? workspaces.list();

  let positionsService: PoPositionsService | undefined;
  let positionResults: PoPositionResultsService | undefined;
  let pushOwnerAlert: ((alert: import('./nativePush').OwnerAlertPush) => void) | undefined;
  const orgChartProjection: PoOrgChartProjectionService = createOrgChartPeerProjection({
    positions: () => positionsService,
    records: currentWorkspaceRecords,
    reporting: (records) => repositoryReporting(records, coordinationByRoot, new Set(invalidDeclarationRoots.keys())),
    hubWorkspaces: () => hub.workspaces(),
    liveSessions: () => hub.snapshot(),
    dormantSessions: allDormant,
  });
  const personalPartitionResolver = createHostPersonalPartitionResolver();

  const evaluateDelegationBinding = (
    binding: PoDelegationAuthorityBinding,
    checkOptions?: { readonly skipIncumbentCheck?: boolean },
  ): PoDelegationAuthorityCheckResult => {
    const records = currentWorkspaceRecords();
    const coordinator = records.find((record) => record.id === binding.coordinatorWorkspaceId);
    if (
      coordinator?.coordination === undefined ||
      coordinator.coordination.delegationAuthorityWorkspaceId !== binding.originWorkspaceId
    ) {
      return {
        ok: false,
        reason: 'not_nominated',
        message: 'This workspace is no longer nominated as the chart delegation authority.',
      };
    }
    const currentEpoch = coordinator.delegationAuthorityEpoch ?? 0;
    if (currentEpoch !== binding.delegationAuthorityEpoch) {
      return {
        ok: false,
        reason: 'epoch_mismatch',
        message: 'Delegation authority nomination changed after this request was created.',
      };
    }
    const currentCoordRevision = coordinator.coordination.coordinationRevision ?? 1;
    if (currentCoordRevision !== binding.coordinationRevision) {
      return {
        ok: false,
        reason: 'revision_mismatch',
        message: 'Repository coordination changed after this request was created.',
      };
    }
    const originRecord = records.find((record) => record.id === binding.originWorkspaceId);
    const liveWorkspace = hub.workspaces().find((workspace) => workspace.id === binding.originWorkspaceId);
    if (
      originRecord === undefined ||
      originRecord.kind === 'session' ||
      originRecord.sandbox !== undefined ||
      liveWorkspace?.available === false
    ) {
      return {
        ok: false,
        reason: 'workspace_unavailable',
        message: 'The nominated delegation authority workspace is unavailable.',
      };
    }
    if (binding.originWorkspaceId !== coordinator.id) {
      const reporting = repositoryReporting(records, coordinationByRoot, new Set(invalidDeclarationRoots.keys()));
      const edge = reporting.get(binding.originWorkspaceId);
      if (edge === undefined || edge.workspaceId !== coordinator.id || edge.suspended === true) {
        return {
          ok: false,
          reason: 'reporting_suspended',
          message: 'Reporting for the nominated workspace is suspended.',
        };
      }
    }
    if (checkOptions?.skipIncumbentCheck !== true) {
      const liveIncumbents = hub
        .snapshot()
        .filter(
          (session) =>
            session.workspaceId === binding.originWorkspaceId &&
            session.sessionProvenance === COORDINATOR_SESSION_PROVENANCE &&
            session.parentSessionId === undefined,
        );
      if (liveIncumbents.length > 1) {
        return {
          ok: false,
          reason: 'seat_ambiguous',
          message: 'Multiple coordinator incumbents occupy the nominated workspace seat.',
        };
      }
      if (liveIncumbents.length === 1) {
        if (liveIncumbents[0]!.id !== binding.originIncumbentSessionId) {
          return {
            ok: false,
            reason: 'not_incumbent',
            message: 'Another session now occupies the nominated delegation authority seat.',
          };
        }
      } else {
        const dormantIncumbents = allDormant().filter(
          (record) =>
            record.workspaceId === binding.originWorkspaceId &&
            record.sessionProvenance === COORDINATOR_SESSION_PROVENANCE &&
            !hub.snapshot().some((session) => session.id === record.sessionId),
        );
        if (dormantIncumbents.length === 0) {
          return {
            ok: false,
            reason: 'seat_vacant',
            message: 'The nominated delegation authority seat is vacant.',
          };
        }
        if (dormantIncumbents.length > 1) {
          return {
            ok: false,
            reason: 'seat_ambiguous',
            message: 'Multiple dormant coordinator incumbents occupy the nominated workspace seat.',
          };
        }
        if (dormantIncumbents[0]!.sessionId !== binding.originIncumbentSessionId) {
          return {
            ok: false,
            reason: 'not_incumbent',
            message: 'Another session now occupies the nominated delegation authority seat.',
          };
        }
      }
    }
    return { ok: true, binding };
  };

  const delegationAuthority: PoDelegationAuthorityService = {
    withRegistryLock: (fn) =>
      workspaces.withLock(async (tx) => {
        const previous = lockedWorkspaceRecords;
        lockedWorkspaceRecords = tx.latest;
        try {
          return await fn();
        } finally {
          lockedWorkspaceRecords = previous;
        }
      }),
    verifyEscalationCaller(sessionId) {
      const live = hub.session(sessionId);
      if (live === undefined || live.parentSessionId !== undefined) {
        return {
          ok: false,
          reason: 'not_main_foreground',
          message: 'Only a live main foreground session can request human escalation.',
        };
      }
      if (live.sessionProvenance !== COORDINATOR_SESSION_PROVENANCE || live.workspaceId === undefined) {
        return {
          ok: false,
          reason: 'not_incumbent',
          message: 'Only the nominated workspace coordinator incumbent can request human escalation.',
        };
      }
      const liveIncumbents = hub
        .snapshot()
        .filter(
          (session) =>
            session.workspaceId === live.workspaceId &&
            session.sessionProvenance === COORDINATOR_SESSION_PROVENANCE &&
            session.parentSessionId === undefined,
        );
      if (liveIncumbents.length !== 1 || liveIncumbents[0]!.id !== sessionId) {
        return {
          ok: false,
          reason: 'seat_ambiguous',
          message: 'The nominated workspace seat does not have a unique live incumbent.',
        };
      }
      const records = currentWorkspaceRecords();
      const coordinator = records.find(
        (record) => record.coordination?.delegationAuthorityWorkspaceId === live.workspaceId,
      );
      if (coordinator?.coordination === undefined) {
        return {
          ok: false,
          reason: 'not_nominated',
          message: 'Only the owner-nominated delegation authority seat can request optional human escalation.',
        };
      }
      const binding: PoDelegationAuthorityBinding = {
        originWorkspaceId: live.workspaceId,
        originIncumbentSessionId: sessionId,
        coordinatorWorkspaceId: coordinator.id,
        delegationAuthorityEpoch: coordinator.delegationAuthorityEpoch ?? 0,
        coordinationRevision: coordinator.coordination.coordinationRevision ?? 1,
      };
      return evaluateDelegationBinding(binding);
    },
    verifyEscalationBinding: evaluateDelegationBinding,
    onNominationChanged(listener) {
      nominationChangedListeners.add(listener);
      return () => nominationChangedListeners.delete(listener);
    },
    sessionsReady: () => dormantCatalogReady,
    onSessionsReady,
  };

  /** Assigned once the global builds can be read; no session opens before then. */
  let publishSavedNativeMount:
    | ((
        sessionId: string,
        root: string,
        preset: string,
        extraLayers: readonly string[],
      ) => HeadlessHubSession['nativeComposition'])
    | undefined;
  let publishSavedWebMount:
    | ((
        sessionId: string,
        root: string,
        preset: string,
        extraLayers: readonly string[],
      ) => HeadlessHubSession['webComposition'])
    | undefined;
  let publishSessionCompositions: NonNullable<HeadlessHubOptions['publishSessionCompositions']> = () => ({});
  hub = createHeadlessHub({
    readSavedSelection,
    readGitStatus: readSessionGitStatus,
    clientDevices,
    manager: sessionManager,
    waitForSessionShutdown,
    platform,
    communicationPolicy: canSessionsCommunicate,
    positions: () => positionsService,
    coordinationPolicy: sessionCoordinates,
    orgChartProjection,
    resolveProfileIdentity: async (root, name) => {
      const scope = Array.from(profileSourceScopes.values()).find(
        (entry) =>
          entry.workspaceId !== undefined &&
          workspaces.list().some((ws) => ws.id === entry.workspaceId && ws.root === root),
      );
      const sources =
        scope === undefined
          ? resolveProfileSourcesForScope(undefined)
          : readProfileSources(
              scope.context,
              scope.workspaceId === undefined ? undefined : { workspaceId: scope.workspaceId },
            );
      const catalog = await loadProfileCatalogAsync(
        hostFiles,
        root,
        BACKGROUND_CONTEXT,
        homeDirectory,
        baseEnvironment,
        configPathApi,
      );
      const identity = mergeProfiles(catalog.profiles, sources).find((profile) => profile.name === name)?.identity;
      return identity === undefined ? undefined : { displayName: identity.name, icon: identity.icon };
    },
    dormantProfileConfig: {
      configHomeDirectory: homeDirectory,
      configEnvironment: baseEnvironment.PO_HOME === undefined ? {} : { PO_HOME: baseEnvironment.PO_HOME },
    },
    resolveSessionProfileIdentity: createSessionProfileIdentityResolver({
      runLog: runProfileLog,
      path: platform.path ?? cliHost.path,
      fs: hostFiles,
      context: BACKGROUND_CONTEXT,
      sourcesForScope: (scope) => resolveProfileSourcesForScope(scope),
      onSourceReady: () => {
        void hub.refreshSessionProfiles?.();
      },
    }),
    // The session mounts only its preset's plugins and approved layers, republished when either changes.
    publishSessionCompositions: (sessionId, root, preset, extraLayers) =>
      publishSessionCompositions(sessionId, root, preset, extraLayers),
    admitWorkspace: async ({ root, name, declaration, instructions }) => {
      const byName = root === undefined || root.trim() === '';
      if (root !== undefined) {
        const resolved = await resolveWorkspaceRoot(root);
        if (workspaces.list().some((record) => record.kind === 'session' && record.root === resolved))
          throw new Error('The session backing workspace is managed by Po.');
      }
      const admitted = await admitWorkspace(
        byName ? await createNamedWorkspaceFolder(name ?? '', homeDirectory) : root,
        { name, declaration, instructions },
      );
      // A channel admitting a folder by name gets a host workspace; a sandboxed one is not that.
      if (byName && admitted.sandbox !== undefined)
        throw new Error(
          `Workspace '${admitted.name ?? admitted.id}' runs in a sandbox and cannot be admitted by name.`,
        );
      return admitted;
    },
    dormantSessions: allDormant,
    onSessionsReady,
    onSessionAvailable(listener) {
      discoveryListeners.add(listener);
      return () => discoveryListeners.delete(listener);
    },
    // A contained server removes its sessions at once, so it lists none.
    ...(sandboxIdentity === undefined
      ? {
          removedSessions: async (workspaceId: string) =>
            (await sessionRemoval.list(workspaceId)).map((entry) => ({
              sessionId: entry.id,
              name: entry.name ?? '',
              removedAt: entry.removedAt,
            })),
        }
      : {}),
    reviveSession: (sessionId, options) => reviveSession(sessionId, options),
    // A sandboxed workspace's sessions live in its container, so its list counts only once that link has read them.
    directoryReady: (workspaceId) =>
      directoryRestored &&
      openSessions.complete?.() === true &&
      (router?.contains(workspaceId) !== true || router.directoryReady(workspaceId)),
    onWorkspaceRemoved: async (workspaceId) => {
      const removedRoot = workspaces.list().find((entry) => entry.id === workspaceId)?.root;
      profileSourceScopes.delete(workspaceId);
      profileSourceRefreshCleanups.get(workspaceId)?.();
      profileSourceRefreshCleanups.delete(workspaceId);
      invalidateInventories();
      await workspaces.remove(workspaceId);
      servedWorkspaces.delete(workspaceId);
      failedAdmissions.delete(workspaceId);
      failedPackages.delete(`workspace:${workspaceId}`);
      borrowedPackages.delete(`workspace:${workspaceId}`);
      bundler.forgetScope(`workspace:${workspaceId}`);
      clientInventories.delete(`workspace:${workspaceId}`);
      if (removedRoot !== undefined && !workspaces.list().some((entry) => entry.root === removedRoot)) {
        releaseRoot(removedRoot);
      }
      hostServicesChanged();
      webCompositions?.remove({ scope: 'workspace', workspaceId });
      webCompositions?.removeNative({ scope: 'workspace', workspaceId });
      // A removed coordinator takes its approval with it; a removed member leaves the others' edges intact.
      refreshWorkspaces();
    },
    onSessionMetadataChanged: async (sessionId, change) => {
      const record = openSessions.get(sessionId);
      if (!record) throw new Error('No saved session record for metadata update.');
      const updated =
        'groups' in change
          ? { ...record, groups: [...change.groups] }
          : { ...record, bot: change.bot === null ? {} : { ...change.bot }, botRevision: change.botRevision };
      if (!(await openSessions.add(updated))) throw new Error('Could not persist session metadata.');
    },
    onAppliedProfileChanged: async (sessionId, appliedProfile) => {
      const record = openSessions.get(sessionId);
      if (record === undefined) return false;
      if (JSON.stringify(record.appliedProfile ?? null) === JSON.stringify(appliedProfile ?? null)) return true;
      const { appliedProfile: _previous, ...rest } = record;
      const saved = await openSessions.add({
        ...rest,
        ...(appliedProfile === undefined ? {} : { appliedProfile: { ...appliedProfile } }),
      });
      if (!saved) throw new Error('Could not persist applied session profile.');
      return true;
    },
    createSession: async (request, placement) => {
      if (placement === undefined) return openSession(request);
      // A workspace package's top-level session must run in a checkout of that same workspace.
      if ((await checkoutWorkspaceId(workspaces.list(), request.cwd, placement.workspaceId)) !== placement.workspaceId)
        throw new Error('The session directory is outside this workspace.');
      return openSession(request, undefined, placement.workspaceId);
    },
    sessionReservations: {
      read(id, parentSessionId) {
        return reservations().read(id, parentSessionId);
      },
      async prepare(id, parentSessionId, cwd) {
        return reservations().prepare(id, parentSessionId, cwd);
      },
      async complete(id, parentSessionId) {
        return reservations().complete(id, parentSessionId);
      },
    },
    onNotice: notice,
    swapMode: () => (reloadPolicy.atomic ? 'atomic' : 'replace'),
    onPackageBorrowed: (mount, packageName) => {
      if (mount.scope === 'session') return;
      const key = mount.scope === 'host' ? 'host' : `workspace:${mount.workspaceId}`;
      borrowedPackages.set(key, (borrowedPackages.get(key) ?? new Set()).add(packageName));
    },
    onPackageFailed: (mount, failure) => {
      if (mount.scope === 'session') return;
      const key = mount.scope === 'host' ? 'host' : `workspace:${mount.workspaceId}`;
      failedPackages.set(key, (failedPackages.get(key) ?? new Set()).add(failure.packageName));
      const reason =
        failure.rollbackReason === undefined
          ? failure.reason
          : `${failure.reason}; rollback failed: ${failure.rollbackReason}`;
      // Probation trips and failed consumer restarts keep their own stage, so health tells a rollback from a build
      // that never mounted.
      const stage = failure.stage ?? 'apply';
      const changed = recordPackageFailure({
        scope: key,
        stage,
        packageName: failure.packageName,
        reason,
        previous: failure.previous,
        ...(failure.rolledBackTo === undefined ? {} : { rolledBackTo: failure.rolledBackTo }),
      });
      if (changed)
        notice(
          stage === 'apply'
            ? `server package '${failure.packageName}' did not apply (${reason})`
            : `server package '${failure.packageName}' ${stage} failure (${reason})`,
        );
    },
    hubToken: () => attachToken,
    requestSessionApi: (scope, request) => requestSessionApi(scope, request),
    unservedWorkspaceApi: (workspaceId, basePath) => unservedWorkspaceApi(workspaceId, basePath),
    ...(computerUse === undefined ? {} : { computerUse }),
  });
  // An unhandled rejection attributed to a package snapshot counts against that generation only while it is on
  // probation and only when the snapshot matches it; a late rejection from a retiring snapshot never blames its
  // replacement and is only noticed.
  using _attributedRejections = {
    [Symbol.dispose]: bindAttributedRejections(({ packageName, snapshotHash }) => {
      void hub
        .sessionParentScope(undefined)
        .then((scope) => {
          if (!scope.recordAttributedRejection(packageName, snapshotHash))
            notice(`server package '${packageName}' rejected from a generation not on probation; health only.`);
        })
        .catch((error: unknown) => notice(`Rejection attribution failed: ${errorMessage(error)}`));
    }),
  };
  // Project the authority, never maintain a second phase or attempt counter in the host.
  const stopRecoveryReports = hub.lifecycle.subscribe(
    ({ sessionId, attemptId, trigger: source, state: phase, reason }) => {
      if (source || phase === 'paused')
        reportRecovery({
          session_id: sessionId,
          attempt_id: attemptId,
          trigger: source ?? 'boot',
          phase,
          outcome: phase,
          ...(reason === undefined ? {} : { reason }),
        });
      if (source === 'create' || (source === undefined && phase !== 'paused')) return;
      const trigger = source ?? 'boot';
      try {
        hub.directEvents.publish('po/session/recovery', sessionId, { attemptId, trigger, phase, reason });
      } catch (error) {
        rawNotice(`Session recovery listener failed: ${errorMessage(error)}`);
      }
      rawNotice(
        `Session '${sessionId}' recovery ${String(attemptId)} (${trigger}): ${phase}${reason === undefined ? '' : ` (${reason})`}.`,
      );
    },
  );
  const pauseRevival = (sessionId: string, reason: 'crash_limit' | 'checkout_missing' = 'crash_limit'): void => {
    hub.lifecycle.rememberDormant(sessionId);
    const snapshot = hub.lifecycle.snapshot(sessionId);
    if (snapshot?.state === 'dormant' || (snapshot?.state === 'failed' && snapshot.reason !== 'startup_cleanup_failed'))
      hub.lifecycle.transition(sessionId, snapshot.attemptId, 'paused', reason);
  };
  // A contained server holds no credentials: its sessions call models through the host's gateway.
  const modelGateway: ModelGatewayContainer | undefined =
    sandboxIdentity === undefined ? undefined : createModelGatewayContainer({ hub });
  /** Assigned once the global builds can be read: a mirror's compositions come from the host composition. */
  let publishMirrorCompositions: (
    sessionId: string,
  ) => Pick<HeadlessHubSession, 'webComposition' | 'nativeComposition'> = () => ({});
  /** Assigned once the global builds can be read: another host's sessions run this host's signed plugin copies. */
  let publishRemoteCompositions: (
    pluginIds: readonly string[],
  ) => { workspace: unknown; session: unknown } | undefined = () => undefined;
  const providerCapabilities = createProviderCapabilities(() => hub.bumpRevision?.('host:providers'));
  const requestedCodexScopes = (): readonly string[] => providerCapabilities.scopesFor(CODEX_PROVIDER_ID);
  let sandboxModelGateway: Promise<HostModelGateway | undefined> | undefined;
  // One host ModelRuntime for Native sessions, created on the first open. A failed load retries on the next open.
  let resolvePiExtensionSupport: () => PoPiExtensionSupport | undefined = () => undefined;
  let hostModelCache:
    | { support: PoPiExtensionSupport | undefined; runtime: Promise<HostModelRuntime | undefined> }
    | undefined;
  const sharedHostModelRuntime = (support: PoPiExtensionSupport | undefined): Promise<HostModelRuntime | undefined> => {
    // Provider factories close over the admitting service. Never share them across host generations.
    if (hostModelCache && hostModelCache.support === support) return hostModelCache.runtime;
    const runtime = createHostModelRuntime({
      path: cliHost.path,
      ...(support ? { piExtensionSupport: support } : {}),
      homeDirectory,
      environment: baseEnvironment,
      modelSettings: () => hostModelSettings.read(),
      onNotice: notice,
      requestedScopes: requestedCodexScopes,
      timingSafeEqual: (left, right) => cliHost.hostCrypto.timingSafeEqual(left, right),
      files: hostFiles,
    }).catch((error: unknown) => {
      notice(`The shared host model runtime could not load: ${errorMessage(error)}`);
      if (hostModelCache?.runtime === runtime) hostModelCache = undefined;
      return undefined;
    });
    hostModelCache = { support, runtime };
    return runtime;
  };
  if (sandboxIdentity === undefined)
    router = createSandboxRouter({
      hub,
      sandboxes,
      workspaces: () => workspaces.list(),
      announceWorkspace: (workspaceId) => refreshWorkspace(workspaceId),
      sessionCompositions: (sessionId) => publishMirrorCompositions(sessionId),
      forgetCompositions: (sessionId) => {
        webCompositions?.remove({ scope: 'session', sessionId });
        webCompositions?.removeNative({ scope: 'session', sessionId });
      },
      // The host's own models and credentials, created once the first container needs them.
      modelGateway: () =>
        (sandboxModelGateway ??= createHostModelGateway(
          piAgentDirectory(baseEnvironment, homeDirectory, cliHost.path),
          () => hostModelSettings.read(),
          requestedCodexScopes,
        ).catch((error: unknown) => {
          notice(
            `The host models for sandboxes could not load: ${error instanceof Error ? error.message : String(error)}`,
          );
          sandboxModelGateway = undefined;
          return undefined;
        })),
      onDormantDiscovery: notifyDiscovery,
      // Host sessions closed while the link was down, and leftovers of an interrupted switch, follow on each link.
      onLinked: (workspaceId) => {
        // A start, or a failure reported earlier, is over once the sandbox answers.
        const transition = sandboxTransitions.get(workspaceId)?.sandboxState;
        if (transition === 'starting' || transition === 'failed') sandboxTransitions.delete(workspaceId);
        refreshWorkspace(workspaceId);
        const provider = handoffProviderOf(workspaceId);
        const workspace = workspaces.list().find((entry) => entry.id === workspaceId);
        if (provider === undefined || workspace === undefined || handoff === undefined) return;
        void handoff
          .retry(workspace, provider)
          .catch((error: unknown) =>
            notice(`Workspace '${workspaceId}' handover retry failed: ${errorMessage(error)}`),
          );
      },
      onNotice: notice,
    });
  const readyDatabase = async (owner: string) => {
    const scope = await hub.sessionParentScope(undefined);
    const db = scope.resolve(PO_DB_CONTRACT);
    if (!db) return undefined;
    const readiness = scope.resolve(PO_DB_READINESS_CONTRACT);
    if (!readiness) return undefined;
    await readiness.ready(sanitizePluginDbPrefix(owner), owner);
    return scope.resolve(PO_DB_CONTRACT) === db ? db : undefined;
  };
  const networkDatabase = async () => {
    const ownerPackage = '@agimon-ai/po-network';
    const db = await readyDatabase(ownerPackage);
    return db && scopedNamespace(db.namespace(sanitizePluginDbPrefix(ownerPackage), { ownerPackage }), db);
  };
  const sessionRemoval = createHostSessionRemoval({
    database: () => readyDatabase(SESSION_REMOVAL_OWNER),
    homeScope,
    openSessions,
    summary: async (sessionId, workspaceId) => {
      const root = hub.workspaces().find((workspace) => workspace.id === workspaceId)?.root;
      if (!root) return undefined;
      // Every other stored id counts as active, so only this session's file is opened.
      const others = new Set(
        (await platform.sessions.list(BACKGROUND_CONTEXT))
          .map((stored) => stored.sessionId)
          .filter((id) => id !== sessionId),
      );
      return (await listSavedSessions(platform.sessions, root, others, workspaceId))[0];
    },
    // A session the hub let go of still runs until its host has closed.
    isLive: (sessionId) => hub.session(sessionId) !== undefined || baseSessionManager.get(sessionId) !== undefined,
    purge: (sessionId, progress) =>
      purgeSession({
        progress,
        platform,
        sessionId,
        environment: baseEnvironment,
        defaultAgentDirectory: piAgentDirectory(baseEnvironment, homeDirectory, cliHost.path),
        home: {
          poHome: poHomeDirectory(homeDirectory, baseEnvironment, cliHost.path),
          agentDir: path.dirname(serverDirectory),
        },
      }),
    onNotice: notice,
  });
  if (router !== undefined) {
    handoff = createSandboxSessionHandoff({
      host: {
        poHome: poHomeDirectory(homeDirectory, baseEnvironment, cliHost.path),
        agentDir: path.dirname(serverDirectory),
      },
      openSessions,
      savedSessionIds: async (workspace) =>
        (
          await listSavedSessionRecords(
            platform.sessions,
            workspace.root,
            await sessionRemoval.hidden(hub.snapshot().map((active) => active.id)),
            workspace.id,
          )
        ).map((saved) => saved.summary.id),
      // A session the hub let go of still runs until its host has closed.
      isLive: (sessionId) => hub.session(sessionId) !== undefined || baseSessionManager.get(sessionId) !== undefined,
      registry: requireRegistryStore,
      homeScope,
      workspace: (id) => workspaces.list().find((item) => item.id === id),
      onNotice: notice,
    });
  }
  /** Started by the idle restart once the server is serving; until then a restart waits. */
  let requestRestart: (() => void) | undefined;
  const restartReporter = createRestartReporter(notice, (category, age) => {
    // Notice text is not exported, so the fixed category goes out as its own event; `reason` passes the attribute allowlist.
    void telemetry
      .recordEvent('po_server.idle_restart_blocked', {
        reason: category,
        pending_age_ms: age,
        superseded_module_count: idleRestart.supersededCount(),
      })
      .catch((error: unknown) => notice(`idle restart telemetry failed: ${String(error)}`));
  });
  let busyRestartDeferred = false;
  const idleRestart = createIdleRestart({
    ...testIdleRestartOverrides(baseEnvironment),
    busy: async (signal) => {
      const category = await restartBlocker(
        () => sessionManager.sessions(),
        (hosts) => {
          // A host restart drops mirrors whose turns are not visible here.
          if (
            recovering ||
            reviving.size > 0 ||
            hub.lifecycle.list().some(({ sessionId }) => hub.lifecycle.opening(sessionId) !== undefined) ||
            (router?.mirrors().length ?? 0) > 0
          )
            return 'sandbox_mirror';
          for (const host of hosts) {
            const service = sessionServiceRoots.get(host)?.resolve(PO_BACKGROUND_WORK_CONTRACT);
            const working = service && backgroundRestartBlocker(service.snapshot());
            if (working) return working;
          }
          return undefined;
        },
        async (host) => {
          const state = await host.runtime.readState();
          return Boolean(state.isStreaming || state.isCompacting);
        },
        signal,
      );
      busyRestartDeferred = category !== undefined;
      if (category) restartReporter.report(category, idleRestart.pendingAgeMs());
      return category !== undefined;
    },
    onBlocked: (category, age) => restartReporter.report(category, age),
    restart: () => {
      restartReporter.reset();
      requestRestart?.();
    },
    onError: (error) => notice(`Idle restart check failed: ${error instanceof Error ? error.message : String(error)}`),
  });
  // Any hub event may be the end of a turn, so it re-arms a pending restart's debounce.
  const stopIdleRestartPoke = hub.onEvent(() => idleRestart.poke());
  const isSessionBackgroundBusy = (sessionId: string): boolean => {
    const host = hub.session(sessionId)?.host;
    const service =
      host === undefined ? undefined : sessionServiceRoots.get(host)?.resolve(PO_BACKGROUND_WORK_CONTRACT);
    return service !== undefined && backgroundRestartBlocker(service.snapshot()) !== undefined;
  };
  const sessionHoldCount = (sessionId: string): number => hub.sessionHoldCount?.(sessionId) ?? 0;
  const idleRelease = createIdleRelease({
    idleAfterMs: () => resourceManager.snapshot().idleAfterMs,
    sessions: () => hub.snapshot(),
    lifecycle: (sessionId) => hub.lifecycle.snapshot(sessionId),
    canReleaseAssistant,
    backgroundBusy: isSessionBackgroundBusy,
    hasActiveLease: (sessionId) => sessionHoldCount(sessionId) > 0,
    pendingApprovalsDurable: (sessionId) =>
      'sessionPendingApprovalsDurable' in hub &&
      typeof hub.sessionPendingApprovalsDurable === 'function' &&
      hub.sessionPendingApprovalsDurable(sessionId) === true,
    release: (sessionId) => releaseIdleSession(sessionId, 'sweep'),
    onError: (sessionId, error) => notice(`Session '${sessionId}' idle release failed: ${errorMessage(error)}`),
  });
  const sessionBudget = createSessionBudget({
    memoryPressure: () => resourceManager.snapshot().memoryPressure,
    sessions: () => hub.snapshot(),
    lifecycle: (sessionId) => hub.lifecycle.snapshot(sessionId),
    holdCount: sessionHoldCount,
    hasActiveLease: (sessionId) => sessionHoldCount(sessionId) > 0,
    backgroundBusy: isSessionBackgroundBusy,
    canReleaseAssistant,
    mode: 'observe',
    onCandidate: (candidate, plan) => {
      void telemetry
        .recordEvent('po_server.session_budget_candidate', {
          host_run_id: hostRunId,
          session_id: candidate.sessionId,
          mode: 'observe',
          reasons: candidate.reasons.join(','),
          idle_age_ms: Math.round(candidate.idleAgeMs),
          live_sessions: plan.liveCount,
          soft_cap: plan.softCap,
          over_cap_by: plan.overCapBy,
          eligible_sessions: plan.eligibleCount,
          protected_sessions: plan.protectedCount,
        })
        .catch((error: unknown) => notice(`session budget telemetry failed: ${String(error)}`));
    },
    onError: (sessionId, error) => notice(`Session '${sessionId}' soft budget check failed: ${errorMessage(error)}`),
  });
  const stopCloseTelemetry = hub.onEvent((event) => {
    if (event.kind !== 'removed') return;
    void telemetry
      .recordEvent('po_server.session_closed', {
        session_id: event.sessionId,
        outcome: event.dormant ? 'dormant' : 'closed',
      })
      .catch((error: unknown) => notice(`session close telemetry failed: ${String(error)}`));
  });
  /** One source for who an assistant is. Every session list reads it, whether the session is live or dormant. */
  const refreshSessionIdentities = (): void => {
    hub.setSessionIdentities?.(sessionIdentities(allDormant(), positionsService?.list() ?? []));
  };
  const coordinationSeats = new Map<string, string>();
  const stopCoordinationRevisions = hub.onEvent((event) => {
    switch (event.kind) {
      case 'workspace_upsert':
      case 'workspace_removed':
      case 'dormant_changed':
        break;
      case 'upsert': {
        const { id, name, workspaceId, sessionProvenance } = event.session;
        if (sessionProvenance === COORDINATOR_SESSION_PROVENANCE) {
          const seat = JSON.stringify([workspaceId, name]);
          if (coordinationSeats.get(id) === seat) return;
          coordinationSeats.set(id, seat);
        } else if (!coordinationSeats.delete(id)) return;
        break;
      }
      case 'removed':
        if (!coordinationSeats.delete(event.sessionId)) return;
        break;
      default:
        return;
    }
    refreshSessionIdentities();
    hub.bumpRevision?.(WORKSPACE_COORDINATION_REVISION);
  });
  const stopPersistSessionNames = hub.onEvent((event) => {
    if (event.kind !== 'upsert') return;
    trackSessionWork(event.session);
    const record = openSessions.get(event.session.id);
    const groups = event.session.groups ?? [];
    const sameGroups =
      groups.length === (record?.groups ?? []).length &&
      groups.every((group, index) => record?.groups?.[index] === group);
    const currentAssistant = (event.session.botRevision ?? 0) < (record?.botRevision ?? 0) ? record : event.session;
    const { bot, botRevision } = currentAssistant ?? event.session;
    const sameAssistant =
      record?.botRevision === botRevision && JSON.stringify(record?.bot ?? null) === JSON.stringify(bot ?? null);
    if (record === undefined || (record.name === event.session.name && sameGroups && sameAssistant)) return;
    if (sameGroups && sameAssistant) {
      openSessions.patchSummary(record.sessionId, { name: event.session.name });
      return;
    }
    const { bot: _bot, botRevision: _assistantRevision, ...rest } = record;
    void openSessions
      .add({
        ...rest,
        name: event.session.name,
        groups,
        ...(bot === undefined
          ? botRevision
            ? { botRevision }
            : {}
          : { bot: { ...bot }, botRevision: botRevision ?? 0 }),
      })
      .then(
        (saved) => {
          if (!saved) notice(`Session ${record.sessionId} metadata conflict`);
        },
        (error) => notice(`Session metadata: ${errorMessage(error)}`),
      );
  });
  let harnessContext: Awaited<ReturnType<typeof buildHarnessContext>> | undefined;
  let launchWorkspaceId: string | undefined;
  let removeHostControl: (() => Promise<void>) | undefined;
  let cockpit: Awaited<ReturnType<typeof serveHeadlessServer>> | undefined;
  // The cockpit gets a Session MCP server below, which owns setup reservations.
  const reservations = () => {
    if (!cockpit?.sessionReservations) throw new Error('Session setup is not ready.');
    return cockpit.sessionReservations;
  };
  // A teammate removed from the team loses every open connection at the next read, not at their next request.
  const teamHost = createTeamHost({
    auditFile: path.join(poHomeDirectory(homeDirectory, baseEnvironment, cliHost.path), 'audit.jsonl'),
    onNotice: notice,
    remote: () => remoteRuntime,
    cockpit: () => cockpit,
  });
  let sessionDirectory: FederatedDirectory | undefined;
  let cachedHostRequests: Awaited<ReturnType<NonNullable<RemoteRuntime['hostRequests']>>>;
  let attachToken: string | undefined;
  let webCompositions: ReturnType<typeof createWebCompositions> | undefined;
  /** Assigned once background sync exists: the native build is deferred until a phone needs it. */
  let requestNativeBuild: () => Promise<void> = async () => undefined;
  let stagedUpdate: StagedUpdate | undefined;
  await hostRuntime.runPromise(
    monitorRuntimeResources({
      watchStats: () => hostWatchRegistry.stats(),
      hostRunId,
      record: (attributes) => telemetry.recordEvent('po_server.resources', attributes),
      // Telemetry drops strings over 128 characters.
      recordSpike: (attributes) =>
        telemetry.recordWarning('po_server.memory_spike', undefined, {
          ...attributes,
          job_name: ([...recentJobs].join(':') || 'none').slice(0, 128),
        }),
      counts: () => {
        const budget = executionBudget.getSnapshot();
        const system = resourceManager.snapshot();
        return {
          sessions: sessionManager.sessions().length,
          ...sessionTotals(
            sessionManager.sessions().map((session) => session.runtime.sessionId),
            allDormant().map((record) => record.sessionId),
          ),
          running_jobs: budget.running,
          queued_jobs: budget.queued,
          job_limit: budget.limit,
          ...(system.cpuUtilization === undefined ? {} : { system_cpu_percent: system.cpuUtilization * 100 }),
          ...(system.availableMemoryBytes === undefined ? {} : { system_available_bytes: system.availableMemoryBytes }),
          ...(system.totalMemoryBytes === undefined ? {} : { system_total_bytes: system.totalMemoryBytes }),
          superseded_module_count: idleRestart.supersededCount(),
          idle_restart_pending_age_ms: idleRestart.pendingAgeMs(),
          package_build_event_count: packageBuildEvents,
          session_recovery_event_count: sessionRecoveryEvents,
        };
      },
      warn: notice,
    }).pipe(Scope.provide(resourceScope)),
  );

  try {
    savedSessionsScope = await hostRuntime.runPromise(Scope.make());
    const resourceIssues = await hostRuntime.runPromise(
      Scope.provide(savedSessionsScope)(
        makeDiResourceIssues(({ provider, resource, affected, boundary }) =>
          Effect.sync(() => {
            notice(
              `Workspace '${boundary}': '${provider}/${resource}' failed to load for ${affected} session(s). Check the resource provider and retry.`,
            );
          }),
        ),
      ),
    );
    await telemetry.runInSpan('po_server.startup', {}, async () => {
      await refreshPackageWatching();
      const token = getOrThrow(await hostFiles.readTextFile(options.tokenFile, BACKGROUND_CONTEXT)).trim();
      if (!token) throw new Error('The attach token file is empty.');
      attachToken = token;

      const resolved = resolveSessionIdentity(options.launchArgs, {
        sessionId: options.sessionId ?? globalThis.crypto.randomUUID(),
        sessionName: options.sessionName,
      });

      const globalRoot = globalPoConfigDirectory(homeDirectory, baseEnvironment, configPathApi);
      let reconcileOrgPlugins: (packages: readonly string[]) => Promise<void> = async () => undefined;
      const orgAccount = runtime.parentIpc
        ? createOrgPluginLibraryBinding(runtime.parentIpc, baseEnvironment)
        : undefined;
      const activation = createOrgPluginActivation({
        fs: hostFiles,
        homeDirectory,
        environment: baseEnvironment,
        globalRoot,
        reconcile: (packages) => reconcileOrgPlugins(packages),
      });
      const orgLibrary = orgAccount
        ? createOrgPluginLibrary({
            fs: hostFiles,
            directory: path.join(globalRoot, 'org-library'),
            account: orgAccount,
            activation,
          })
        : undefined;
      // Never load persisted personal membership without a verified broker subject.
      if (orgLibrary) await orgLibrary.sync();
      else await activation.revokePersonal();
      const publicationDirectory = path.join(globalRoot, 'server');
      await reapAbandonedPublications(platform.env(baseCwd), publicationDirectory, processIsAlive).catch(
        (error: unknown) =>
          notice(`Abandoned publication cleanup failed: ${error instanceof Error ? error.message : String(error)}`),
      );
      webCompositions = createWebCompositions(
        publicationDirectory,
        notice,
        {
          pid: hostProcess.pid,
          startedAt: Date.now(),
        },
        undefined,
        resolvedLogLevel.level,
      );
      reportStartupStage('publications_ready');
      // Sync is the only producer of artifacts; this server starts it in the background and
      // reads what it prepared. PO_AUTO_SYNC=0 turns that off.
      let nativeBuildRequester: ReturnType<typeof createDeferredNativeBuildRequester> | undefined;
      // Set once startup publishes what an earlier sync prepared; from then on background jobs only stage.
      let servesSyncedArtifact = false;
      const staged = createStagedUpdate({
        readSignature: async () => (await readSyncPointer(globalRoot))?.signature,
        reload: () => scopeReload.pickUpSync(),
        onChange: () => hub.touchCompositions?.([{ scope: 'host' }]),
      });
      stagedUpdate = staged;
      const backgroundSync = createBackgroundSync({
        // The server terminal is the only place a person sees sync run and how long it holds session wakes.
        announce: true,
        beginPublication: wakeBarrier.begin,
        // A staged job keeps the package watcher off its build output, as an explicit sync does.
        beginStaged: () => {
          syncSuppression.depth += 1;
          return () => {
            syncSuppression.depth -= 1;
          };
        },
        hasSyncedArtifact: () => servesSyncedArtifact,
        files: hostFiles,
        environment: baseEnvironment,
        onNotice: notice,
        recordTiming: ({ staged, childMs, onExitMs, success }) =>
          telemetry.recordDebug('po_server.background_sync', {
            staged,
            child_ms: childMs,
            on_exit_ms: onExitMs,
            success,
          }),
        onExit: async (code, job) => {
          try {
            if (code !== 0) {
              const failure =
                code === null || code === SYNC_EXIT_BUSY
                  ? undefined
                  : describeSyncFailure(await readSyncLastAttempt(globalRoot));
              if (failure !== undefined) notice(failure);
              return;
            }
            if (job.staged) {
              // Builds wait for an explicit reload; a delayed pointer notification of this job is staged too.
              const pointer = await readSyncPointer(globalRoot);
              syncSuppression.staged = pointer === undefined ? undefined : JSON.stringify(pointer);
              // A native client asked for a build no generation had: publish only that key, without a scope pass.
              if (job.newlyWanted.includes('native')) await refreshWebBuild(undefined, 'native');
              await staged.check();
              return;
            }
            // An explicit sync stages builds for new sessions; live scopes reload only on an explicit reload.
            if (syncSuppression.depth > 0) return;
            await scopeReload.pickUpSync();
            await staged.markApplied();
          } finally {
            nativeBuildRequester?.onExit();
          }
        },
        // The host serves a contained workspace's web and native UI, so its sync builds only packages.
        ...(sandboxIdentity === undefined ? {} : { skipArtifactBuilds: true }),
      });
      nativeBuildRequester = createDeferredNativeBuildRequester({
        background: backgroundSync,
        hasNativePublication: () => webCompositions?.getNative({ scope: 'host' }) !== undefined,
        isNativeDeferred: () => nativeDeferred,
      });
      requestNativeBuild = async () => {
        await nativeBuildRequester?.request();
      };
      const syncCheckpoints = createSyncCheckpoints({
        globalRoot,
        homeDirectory,
        environment: baseEnvironment,
        background: backgroundSync,
        onNotice: notice,
      });
      // A manual `po sync` moves the pointer without this server's background sync exiting, and
      // names each app bundle it exported from a source checkout in `app-<platform>.json`.
      // The very first manual sync may create the pointer before the watcher's revalidation tick.
      const pointerDirectory = path.dirname(syncPointerPath(globalRoot));
      getOrThrow(await hostFiles.createDir(pointerDirectory, { recursive: true }, BACKGROUND_CONTEXT));
      watcher.add({
        path: pointerDirectory,
        include: (file) => file === path.basename(syncPointerPath(globalRoot)) || /^app-[a-z]+\.json$/u.test(file),
        source: (file) => (file === path.basename(syncPointerPath(globalRoot)) ? 'sync-pointer' : 'watch'),
      });
      /** What the root opened without: packages that do not resolve yet and web plugins with no slot. */
      const unsyncedOf = async (root: string): Promise<{ selectors: string[]; webPackages: string[] }> => {
        try {
          const compositions = await bundler.compositions(root);
          const webPackages =
            webBuild === undefined
              ? []
              : await unslottedWebPackages(
                  webBuild,
                  await compositionPackageRoots(compositions, hostFiles),
                  hostFiles,
                  noticeOnce,
                );
          return { selectors: unsyncedSelectors(compositions), webPackages };
        } catch (error) {
          notice(`'${root}' sync state could not be read: ${error instanceof Error ? error.message : String(error)}`);
          return { selectors: [], webPackages: [] };
        }
      };
      const syncReads = createRecoveryCache<Awaited<ReturnType<typeof unsyncedOf>>>('in-flight');
      const workspaceLabel = (root: string, name?: string) => `Workspace '${name ?? path.basename(root)}'`;
      /** A checkpoint: request a background sync when the root changed since the last one, and warn. */
      const syncCheckpoint = async (root: string, label: string, request = true) => {
        const { selectors, webPackages } = await syncReads.get(JSON.stringify([watchGeneration, root]), () =>
          unsyncedOf(root),
        );
        // A selected package that gained a web plugin leaves the selection unchanged, so the stale
        // check misses it; ask once per pointer state for the build that gives it a slot.
        if (request && webPackages.length > 0)
          await syncCheckpoints.requestMissing(
            `web-slot:${root}:${webPackages.join(',')}`,
            `${label} has web plugins without a slot: ${webPackages.join(', ')}`,
          );
        return syncCheckpoints.check(
          {
            root,
            label,
            unsynced: [...new Set([...selectors, ...webPackages])],
          },
          request,
        );
      };
      let webBuild: GlobalWebBuildRecord | undefined;
      /** Workspace package roots the host mount adds: the copy of each host package a workspace runs for it. */
      let hostPackageRoots: readonly string[] = [];
      let nativeBuild: GlobalNativeBuildRecord | undefined;
      let nativeDeferred = false;
      const mountPublisher = createPluginMountPublisher({
        packageRoots: (root, preset, extraLayers) => bundler.packageRoots(root, preset, extraLayers),
        getHostPackageRoots: () => hostPackageRoots,
        getWebBuild: () => webBuild,
        getNativeBuild: () => nativeBuild,
        getCompositions: () => webCompositions,
        getChannelTypes: () => hub.channelTypes(),
        getHostLocales: () => hostLocales,
        clientInventoryFor,
        shippedPackages,
        globalRoot,
        reportPublishes: recoveryReporter((fields) =>
          telemetry.recordDebug('po_server.mount_publish', { host_run_id: hostRunId, ...fields }),
        ),
        announce: (mounts) => hub.touchCompositions?.(mounts),
      });
      const { publishSharedMounts } = mountPublisher;
      publishSavedNativeMount = mountPublisher.publishSavedNativeMount;
      publishSavedWebMount = mountPublisher.publishSavedWebMount;
      publishSessionCompositions = mountPublisher.publishSessionCompositions;
      publishMirrorCompositions = mountPublisher.publishMirrorCompositions;
      publishRemoteCompositions = mountPublisher.publishRemoteCompositions;
      /** The keys these roots derive the way sync does, each only when its build exists. */
      const ownBuildKeys = async (): Promise<{
        webKey?: string;
        nativeKey?: string;
      }> => {
        const pluginRoots = await globalWebPluginRoots(globalRoot, homeDirectory, baseEnvironment, notice);
        const web = await readGlobalWebBuildStatus({
          poHome: globalRoot,
          pluginRoots,
          environment: baseEnvironment,
          files: hostFiles,
        });
        const native = await readGlobalNativeBuildStatus({
          poHome: globalRoot,
          pluginRoots,
          files: hostFiles,
        });
        return {
          ...(web.status === 'current' ? { webKey: web.key } : {}),
          ...(native.status === 'current' ? { nativeKey: native.key } : {}),
        };
      };
      const prepareReload = createReloadPreparation({
        globalRoot,
        homeDirectory,
        environment: baseEnvironment,
        background: backgroundSync,
        isCancelled: () => shuttingDown || signal.aborted,
        skipArtifactBuilds: sandboxIdentity !== undefined,
        webIssue: async () => {
          const web = await readGlobalWebBuildStatus({
            poHome: globalRoot,
            pluginRoots: await globalWebPluginRoots(globalRoot, homeDirectory, baseEnvironment, notice),
            environment: baseEnvironment,
            files: hostFiles,
          });
          if (web.status === 'failed') return web.reason;
          if (web.status === 'missing') return `web build ${web.key} is missing`;
          if (web.status === 'current' && webBuild?.key !== web.key) {
            await refreshWebBuild();
            if (webBuild?.key !== web.key) return `web build ${web.key} was not published`;
          }
          return undefined;
        },
      });
      const currentBuildKeys = async () => {
        const pointer = await readSyncPointer(globalRoot);
        // Only a verified default selection can bootstrap a fresh Desktop home.
        const desktop = !pointer && !webBuild && !nativeBuild ? bundler.desktopBuild(globalRoot) : undefined;
        if (desktop) {
          const bundled = await readSyncPointer(desktop.home);
          if (
            bundled?.webKey &&
            bundled.nativeKey &&
            [bundled.webKey, bundled.nativeKey].every((key) => /^[a-f0-9]{32}$/u.test(key))
          ) {
            const [web, native] = await Promise.all([
              readGlobalWebBuildRecord(desktop.home, bundled.webKey, hostFiles),
              readGlobalNativeBuildRecord(desktop.home, bundled.nativeKey, hostFiles),
            ]).catch(() => [undefined, undefined] as const);
            if (web && native && web.key === bundled.webKey && native.key === bundled.nativeKey) {
              const plugins = [...web.plugins, ...native.plugins];
              if (plugins.every((p) => p.packageDir.startsWith(desktop.original + path.sep))) {
                for (const plugin of plugins)
                  plugin.packageDir = desktop.install + plugin.packageDir.slice(desktop.original.length);
                return { webKey: web.key, nativeKey: native.key, nativeDeferred: false, bundled: { web, native } };
              }
            }
          }
        }
        const ownsPointer = await syncCheckpoints.ownsPointer(pointer);
        const keys = await syncedBuildKeys({
          pointer,
          ownsPointer,
          published: {
            web: webBuild !== undefined,
            native: nativeBuild !== undefined,
          },
          ownKeys: ownBuildKeys,
          newestWebKey: () => newestGlobalWebBuildKey(globalRoot, hostFiles),
        });
        return {
          bundled: undefined,
          ...keys,
          nativeDeferred:
            ownsPointer && pointer !== undefined
              ? (pointer.deferred?.includes('native') ?? false)
              : pointer === undefined
                ? false
                : nativeDeferred,
        };
      };
      /** The served native build's record after sync rewrote it for moved packages. Its key and signed bytes stay. */
      const movedNativeBuild = async (key: string | null | undefined) => {
        const served = nativeBuild;
        if (served === undefined || key !== served.key) return undefined;
        try {
          const record = await readGlobalNativeBuildRecord(globalRoot, served.key, hostFiles);
          return JSON.stringify(record?.plugins) === JSON.stringify(served.plugins) ? undefined : record;
        } catch (error) {
          notice(`Native build check failed: ${error instanceof Error ? error.message : String(error)}`);
          return undefined;
        }
      };
      /** What sync's pointer names now, and whether either build differs from the published one. */
      const changedBuilds = async (only?: 'native') => {
        const keys = await currentBuildKeys();
        return {
          keys,
          movedNative: await movedNativeBuild(keys.nativeKey),
          // A native-only publication leaves the web build and its revision on the published generation.
          webChanged: only === undefined && keys.webKey != null && keys.webKey !== webBuild?.key,
          nativeChanged: keys.nativeKey != null && keys.nativeKey !== nativeBuild?.key,
        };
      };
      /**
       * Read-only: picks up the global web and native builds sync's pointer names, publishing
       * the shell only when a key changed, then republishes every shared mount. Never builds;
       * a missing build leaves the previous one serving. Clients pick a new composition up at
       * their next refreshWebPluginCompositions.
       */
      const publishSharedBuilds = async ({ only, isCurrent }: SharedBuildRefreshRun): Promise<boolean> => {
        const { keys, webChanged, nativeChanged, movedNative } = await changedBuilds(only);
        const nextWeb = webChanged
          ? (keys.bundled?.web ?? (await readGlobalWebBuildRecord(globalRoot, keys.webKey!, hostFiles)))
          : webBuild;
        const nextNative = nativeChanged
          ? (keys.bundled?.native ?? (await readGlobalNativeBuildRecord(globalRoot, keys.nativeKey!, hostFiles)))
          : (movedNative ?? nativeBuild);
        if (!isCurrent()) return false;
        if (webChanged && nextWeb === undefined) {
          notice(`The global web build ${String(keys.webKey)} is missing; run po sync.`);
          return false;
        }
        if (nativeChanged && nextNative === undefined) {
          notice(`The global native build ${String(keys.nativeKey)} is missing; run po sync.`);
          return false;
        }
        const mounts = hub
          .workspaces()
          .filter(servedOnHost)
          .map((workspace) => ({
            root: workspace.root,
            mount: { scope: 'workspace', workspaceId: workspace.id } as const,
          }));
        await Promise.all([globalRoot, ...mounts.map(({ root }) => root)].map((root) => bundler.packageEntries(root)));
        if (!isCurrent()) return false;
        if (webChanged || nativeChanged) {
          // Keep both pointers and all mounts on the last good generation until every part is signed.
          const ready = await telemetry.runInSpan('po_server.bundle_publication', {}, () =>
            webCompositions!.prepare(nextWeb, nextNative, isCurrent),
          );
          if (!ready || !isCurrent()) return false;
        }
        if (keys.bundled) notice('Using prepared Desktop web and native builds.');
        webBuild = nextWeb;
        nativeBuild = nextNative;
        if (webChanged) hub.bumpRevision?.('host:web-bundle');
        nativeDeferred = keys.nativeDeferred;
        try {
          publishSharedMounts('refresh', [{ root: globalRoot, mount: { scope: 'host' } }, ...mounts]);
        } finally {
          // Live sessions publish their compositions only on start or a preset change; a new build reaches them here.
          // A mount that throws must not hold it back: the retry finds the build already active, so it reports no change.
          if (nativeChanged || webChanged || movedNative !== undefined) hub.refreshSessionCompositions?.();
        }
        return true;
      };
      const sharedBuilds = createSharedBuildRefresh({
        isStopped: () => shuttingDown || signal.aborted,
        run: publishSharedBuilds,
      });
      const refreshWebBuild = sharedBuilds.refresh;
      /**
       * Publishes a workspace that was just admitted. The other mounts are already current, so they republish only when
       * a build changed or an earlier pass threw. The host mount follows its own package roots.
       */
      const publishAdmittedMount = async (id: string, root: string): Promise<void> => {
        let refreshed = false;
        try {
          const { keys, webChanged, nativeChanged, movedNative } = await changedBuilds();
          if (webChanged || nativeChanged || movedNative !== undefined || mountPublisher.isBehind())
            refreshed = await refreshWebBuild();
          else nativeDeferred = keys.nativeDeferred;
        } finally {
          // Without a completed refresh, this mount still needs the active builds. The workspace can be removed or
          // moved while the keys are read.
          if (
            !refreshed &&
            hub
              .workspaces()
              .some((workspace) => workspace.id === id && workspace.root === root && servedOnHost(workspace))
          )
            publishSharedMounts('admission', [{ root, mount: { scope: 'workspace', workspaceId: id } }]);
        }
      };
      const loadComposition = async (
        root: string,
        scope: PoApiScope,
        selection?: { root: string; preset: string; activeLayers: string[] },
        /** The `bundler` scope key a load failure is recorded under; sessions record none. */
        healthKey?: string,
      ) => {
        if (scope !== 'host') await refreshWorkspaceDeclarations(root);
        return loadDeclaredComposition(root, scope, selection, healthKey);
      };
      const loadDeclaredComposition = async (
        root: string,
        scope: PoApiScope,
        selection?: { root: string; preset: string; activeLayers: string[] },
        healthKey?: string,
      ) => {
        const generation = watchGeneration;
        const selected = selection ?? (await bundler.defaultSelection(root));
        const entries = await bundler.packageEntries(root, scope);
        const bundle = await telemetry.runInSpan('po_server.composition_load', { scope }, async () =>
          loadServerPackages(scope, {
            // Inventory is shared; each scope needs its own declaration for provenance, not a new plugin.
            entries: entries.map((entry) => ({
              ...entry,
              ...(scope === 'session' ? { owners: sessionOwners(entry.owners, selected) } : {}),
            })),
            trustedStorageSources: bundler.trustedStorageSources(entries),
            trustedParticipantSources: bundler.trustedParticipantSources(entries),
            preset: selected.preset,
            activeLayers: selected.activeLayers,
            retainCandidates: scope === 'session',
            onNotice: notice,
            ...(healthKey === undefined
              ? {}
              : {
                  onPackageFailed: (packageName: string, reason: string) => {
                    failedPackages.set(healthKey, (failedPackages.get(healthKey) ?? new Set()).add(packageName));
                    recordPackageFailure({
                      scope: healthKey,
                      packageName,
                      stage: 'load',
                      reason,
                    });
                  },
                }),
            poisoned: bundler.poisoned,
            importer: scope === 'session' ? bundler.importer : startupGraph.importer.bind(startupGraph),
          }),
        );
        if (scope !== 'session') for (const item of bundle.packages) startupGraph.admitted(item.declaration);
        await bundler.recordImports(root, scope, generation, bundle);
        // Keep the original inventory key for trusted storage and reload checks.
        return { ...bundle, entries };
      };
      const prepareHostLocales = async () => {
        await bundler.packageEntries(globalRoot);
        const roots = bundler.packageRoots(globalRoot, (await bundler.defaultSelection(globalRoot)).preset);
        return readCompositionLocales(
          [...new Set([...roots, ...(await webShellLocaleRoots(globalRoot, baseEnvironment, hostFiles))])],
          hostFiles,
        );
      };
      let hostLocales: Awaited<ReturnType<typeof prepareHostLocales>>;
      type ScopeMount = { scope: 'host' } | { scope: 'workspace'; workspaceId: string };
      const scopeKey = (mount: ScopeMount) => (mount.scope === 'host' ? 'host' : `workspace:${mount.workspaceId}`);
      const scopeChecks = new Map<string, Promise<unknown>>();
      /** Each package of a scope (`host`, `workspace:<id>`, `session:<id>`) whose current build failed. */
      const scopeFailures = (key: string) =>
        [...packageFailures.values()]
          .filter((record) => record.scope === key)
          .map(({ packageName, reason }) => ({ packageName, reason }));
      /**
       * The reload check for one served host or workspace scope: recompute its package URLs
       * and, only when they changed, load the new set and install it. Unchanged URLs come from
       * the module cache and the scope skips them, so only changed packages import and restart;
       * a package no longer selected is withdrawn. A scope this server has not served yet is
       * left to its admission. Checks of one scope run one at a time; a changed package whose
       * new build fails to apply gets its previous build back and is not committed, so the next
       * check applies it again. An import failure poisons its URL instead and waits for a rebuild,
       * which gets a new URL. Runs on a watched change, a finished sync and an upm change, never
       * on the session path.
       *
       * An `explicit` check (Help's reload) runs even when nothing looks changed, retries poisoned
       * imports, disposes installed packages the scope no longer declares, and rejects on failure.
       */
      const checkScope = (
        root: string,
        mount: ScopeMount,
        explicit = false,
        // A targeted reload: compare, install and commit only these packages; others keep their pending state.
        packages?: ReadonlySet<string>,
        validateBuild?: (entries: LoadedServerPackages['entries']) => Promise<void> | void,
      ): Promise<ScopeCheckOutcome & { readonly result?: PoSelfImproveReloadResult }> => {
        const key = scopeKey(mount);
        const run = (scopeChecks.get(key) ?? Promise.resolve()).then(async () => {
          if (shuttingDown || signal.aborted) return { status: 'deferred' as const };
          if (explicit || mount.scope === 'host') await refreshPackageWatching();
          if (explicit) {
            // Explicit single-scope reloads do not go through the all-scope pass.
            try {
              await refreshWebBuild();
            } catch (error) {
              notice(`Web build check failed: ${error instanceof Error ? error.message : String(error)}`);
            }
            invalidateInventories();
            bundler.invalidate();
            bundler.poisoned.clear();
          }
          const change = await bundler.diffScope(key, root, mount.scope, packages);
          if (shuttingDown || signal.aborted) return { status: 'deferred' as const };
          if (change.first && !explicit) return { status: 'unchanged' as const };
          const live = await hub.sessionParentScope(mount.scope === 'host' ? undefined : mount.workspaceId);
          // Do not let a failed load or a busy consumer extend a revoked grant.
          if (change.revoked?.length) await hub.uninstallPackages(mount, change.revoked);
          const selection = await bundler.defaultSelection(root);
          const declared = new Set(
            (await bundler.packageEntries(root))
              .filter(
                (entry) =>
                  entry.scopes.includes(mount.scope) && entry.owners.some((owner) => isOwnerSelected(owner, selection)),
              )
              .map((entry) => entry.packageName),
          );
          const withdrawnNames = () =>
            live.packageNames().filter((name) => (!packages || packages.has(name)) && !declared.has(name));
          const nextLocales = mount.scope === 'host' ? await prepareHostLocales() : undefined;
          if (!explicit && !requiresScopeReconcile(change) && withdrawnNames().length === 0) {
            if (nextLocales !== undefined) hostLocales = nextLocales;
            if (change.refresh) {
              const entries = await bundler.packageEntries(root);
              bundler.commitScope(key, root, mount.scope, { entries, packages: [] }, live, packages);
            }
            if (nextLocales !== undefined || change.refresh) publishSharedMounts('reload', [{ root, mount }]);
            return { status: 'unchanged' as const };
          }
          borrowedPackages.delete(key);
          failedPackages.delete(key);
          // Reject an inventory that changed in the queue before importing a candidate.
          if (validateBuild) await validateBuild(await bundler.packageEntries(root));
          if (
            mount.scope === 'host' &&
            replacesHostDatabase(change.changedPackages, live.packageNames(), () =>
              live.remountedBy(change.changedPackages).get(live),
            )
          ) {
            if (!idleRestart.pending())
              notice('Host database changed. Deferring package reload until an idle restart.');
            idleRestart.requestWhenIdle();
            return { status: 'deferred' as const };
          }
          const loaded = await loadComposition(root, mount.scope, undefined, key);
          const packageNameOf = (candidate: (typeof loaded.packages)[number]): string =>
            candidate.declaration.packageName;
          // A workspace may already be serving the host's build. Leave its incompatible local
          // candidate uncommitted until the host changes. Explicit installs still run preflight.
          const pinned = new Set<string>();
          const bundle = {
            ...loaded,
            packages: loaded.packages.filter((candidate) => {
              const name = packageNameOf(candidate);
              if (packages && !packages.has(name)) return false;
              if (explicit || mount.scope !== 'workspace' || !live.pinnedByAncestor(candidate)) return true;
              pinned.add(name);
              return false;
            }),
          };
          if (
            pinned.size &&
            change.changedPackages.every((name) => pinned.has(name)) &&
            !change.revoked?.length &&
            !change.refresh?.length &&
            !failedPackages.get(key)?.size &&
            withdrawnNames().length === 0
          )
            return { status: 'unchanged' as const };
          // Park consumers of withdrawn services, including model bindings outside the injection graph.
          const inScope = (sessionId: string): boolean => {
            if (mount.scope === 'host') return true;
            const wsId = hub.session(sessionId)?.workspaceId;
            return wsId === undefined || wsId === mount.workspaceId;
          };
          let affected: readonly HeadlessSessionHost[];
          try {
            // A shared root can remount session tools without a service injection. Use the publication
            // plan so those sessions also finish their tool round before the swap changes their prompt.
            const remounted = live.sessionsRemountedBy(bundle.packages);
            if (packages !== undefined && reloadPolicy.targeted && withdrawnNames().length === 0)
              throw new TargetedHold({ remounted });
            const withdrawn = live.withdrawnBy(bundle.packages, declared);
            // Native model bindings consume host Pi support outside the package injection graph.
            affected = withdrawn.has(PO_PI_EXTENSION_SUPPORT_CONTRACT.name)
              ? baseSessionManager.sessions().filter((host) => inScope(host.runtime.sessionId))
              : [...sessionArtifacts].flatMap(([sessionId, artifacts]) => {
                  if (!inScope(sessionId)) return [];
                  const host = baseSessionManager.get(sessionId);
                  return host !== undefined &&
                    (remounted.has(sessionId) || artifacts.apis.injectsAny?.(withdrawn) === true)
                    ? [host]
                    : [];
                });
          } catch (error) {
            if (error instanceof TargetedHold) {
              affected = baseSessionManager.sessions().filter((host) => error.remounted.has(host.runtime.sessionId));
            } else if (packages !== undefined) {
              // A targeted reload never parks every session: defer only this package and record why.
              notice(
                `Reload of ${[...packages].join(', ')} deferred: the service graph could not be read (${errorMessage(error)})`,
              );
              return { status: 'deferred' as const };
            } else {
              notice(
                `Reload of ${key} could not read the service graph, so every session waits: ${errorMessage(error)}`,
              );
              affected = baseSessionManager.sessions().filter((host) => inScope(host.runtime.sessionId));
            }
          }
          const holdStarted = performance.now();
          const { installed, removed, failed, held } = await holdAtToolBoundaries(
            affected.map((host) => host.runtime),
            async () => {
              const acquired = performance.now();
              requireReleasedTools(affected, !explicit);
              await validateBuild?.(bundle.entries);
              const installStarted = performance.now();
              let installed = await hub.installPackages(mount, bundle.packages);
              const installFinished = performance.now();
              const removed = withdrawnNames();
              if (removed.length > 0) installed = await hub.uninstallPackages(mount, removed);
              const failed = new Set(
                [...takeFailedPackages(key, bundle.packages)].filter((name) => !packages || packages.has(name)),
              );
              const held = new Set([...failed, ...takeBorrowedPackages(key)]);
              if (nextLocales !== undefined) hostLocales = nextLocales;
              idleRestart.supersede(bundler.commitScope(key, root, mount.scope, bundle, live, packages));
              const committed = performance.now();
              void telemetry
                .recordEvent('po_server.scope_apply', {
                  scope: mount.scope,
                  affected_sessions: affected.length,
                  candidate_packages: bundle.packages.length,
                  boundary_wait_ms: Math.round(acquired - holdStarted),
                  validation_ms: Math.round(installStarted - acquired),
                  install_ms: Math.round(installFinished - installStarted),
                  removal_and_commit_ms: Math.round(committed - installFinished),
                })
                .catch((error: unknown) => notice('Scope apply telemetry failed: ' + String(error)));
              // A reload can select a host package in or out, or change which copy owns it; sessions resume once it settles.
              hostServicesChanged();
              await hostCheck;
              return { installed, removed, failed, held };
            },
            {
              timeoutMs: SHARED_RELOAD_HOLD_MS,
              // Never replay a person's explicit reload against a later package selection.
              ...(!explicit ? { onReadyAfterTimeout: retryWatchedReload } : {}),
            },
          );
          publishSharedMounts('reload', [{ root, mount }]);
          // Explicit reload only inspects sync state, never requests a build.
          if (explicit)
            await syncCheckpoint(
              root,
              mount.scope === 'host'
                ? 'The host scope'
                : workspaceLabel(root, hub.workspaces().find(({ id }) => id === mount.workspaceId)?.name),
              false,
            );
          notice(
            `Reloaded ${mount.scope === 'host' ? 'host' : `workspace '${mount.workspaceId}'`} packages (${String(change.changed.length)} changed, ${String(change.removed.length)} no longer selected${removed.length === 0 ? '' : `, ${String(removed.length)} removed`}${failed.size === 0 ? '' : `, ${String(failed.size)} failed and retry at the next check`}).`,
          );
          return {
            status:
              failed.size > 0 ? ('failed' as const) : held.size > 0 ? ('deferred' as const) : ('updated' as const),
            result: {
              installed,
              removed,
              failed: scopeFailures(key).filter(({ packageName }) => !packages || packages.has(packageName)),
            },
          };
        });
        const settled = run.catch((error: unknown) => {
          borrowedPackages.delete(key);
          if (error instanceof PackageReloadDeferredError) return { status: 'deferred' as const };
          notice(
            `Extension check of ${key} failed and retries at the next check: ${error instanceof Error ? error.message : String(error)}`,
          );
          return { status: 'failed' as const };
        });
        scopeChecks.set(key, settled);
        void settled.then(() => {
          if (scopeChecks.get(key) === settled) scopeChecks.delete(key);
        });
        return explicit ? run : settled;
      };
      /** Names the host config's own default selection offers the host scope; its copies need no workspace root. */
      let hostSelected = new Set<string>();
      const hostNotices = new Set<string>();
      hostOwnersTrigger.bind(() => {
        const roots: string[] = [];
        for (const name of new Set(hostOffers.flatMap(({ packages }) => [...packages.keys()]))) {
          if (hostSelected.has(name)) continue;
          const offering = rankedOffers(name);
          // Show the UI of the active API owner, or the highest ranked UI-only offer.
          const winner = offering.some(({ packages }) => packages.get(name)?.server === true)
            ? offering.find(({ workspaceId }) => workspaceId === hostServices.owner(name))
            : offering[0];
          const packageRoot = winner?.packages.get(name)?.packageRoot;
          if (winner === undefined || packageRoot === undefined) continue;
          roots.push(packageRoot);
          for (const { workspaceId } of offering) {
            const message = `Host package '${name}' of workspace '${workspaceId}' is skipped: workspace '${winner.workspaceId}' provides it.`;
            if (workspaceId === winner.workspaceId || hostNotices.has(message)) continue;
            hostNotices.add(message);
            void hostRuntime.runPromise(Effect.logDebug(message)).catch(() => undefined);
          }
        }
        if (JSON.stringify(roots) === JSON.stringify(hostPackageRoots)) return;
        hostPackageRoots = roots;
        publishSharedMounts('host_owners', [{ root: globalRoot, mount: { scope: 'host' } }]);
      });
      hostServices = createHostServices(await hub.sessionParentScope(undefined));
      let hostCheck = Promise.resolve();
      hostServicesTrigger.bind(() => {
        hostCheck = hostCheck
          .then(async () => {
            const served = hub
              .workspaces()
              .filter((workspace) => servedOnHost(workspace) && servedWorkspaces.has(workspace.id))
              .sort((left, right) => (left.id < right.id ? -1 : 1));
            hostSelected = new Set((await bundler.globalPackages(globalRoot)).map(({ name }) => name));
            hostOffers = await Promise.all(
              served.map(async (workspace) => ({
                workspaceId: workspace.id,
                packages: new Map(
                  (await bundler.globalPackages(workspace.root)).map(({ name, ...offer }) => [name, offer] as const),
                ),
              })),
            );
            if (!restoringPlugins) {
              // After startup only live selections can take over a removed or failed owner.
              registrationOwners = new Map();
              const local = await hub.sessionParentScope(undefined);
              for (const { packageName } of local.loadedPackages()) registrationOwners.set(packageName, 'host');
              for (const name of new Set(hostOffers.flatMap(({ packages }) => [...packages.keys()]))) {
                if (registrationOwners.has(name)) continue;
                const winner = rankedOffers(name).find(({ packages }) => packages.get(name)?.server);
                if (winner) registrationOwners.set(name, winner.workspaceId);
              }
            }
            await hostServices.reconcile();
            hostOwnersChanged();
          })
          .catch((error: unknown) => notice(`Host package check failed: ${errorMessage(error)}`));
      });
      const loadSessionMcp = async (
        root: string,
        selection: { preset: string; activeLayers: readonly string[] },
      ): Promise<LoadedMcpPlugins> => {
        const correlationId = globalThis.crypto.randomUUID();
        let stage: 'entries' | 'app_build' | 'load_mcp_plugins' = 'entries';
        let buildIdentity: string | undefined;
        return telemetry.runInSpan('po_server.mcp_bundle_load', { correlation_id: correlationId }, async () => {
          try {
            const { candidates, entries } = await bundler.mcpEntries(root);
            stage = 'app_build';
            // An unreadable build leaves the session without MCP widgets; the MCP tools still load.
            const app = await import('./mcpAppBuild')
              .then(({ readMcpAppBuild }) => readMcpAppBuild({ poHome: globalRoot, candidates, files: hostFiles }))
              .catch((error: unknown) => {
                notice(
                  `The MCP app build could not be read (${correlationId}); this session runs without MCP widgets: ${errorMessage(error)}`,
                );
                const code =
                  typeof (error as { code?: unknown } | undefined)?.code === 'string'
                    ? (error as { code: string }).code
                    : undefined;
                void telemetry
                  .recordEvent('po_server.mcp_bundle_load_stage', {
                    stage: 'app_build',
                    outcome: 'error',
                    error_type: error instanceof Error ? error.name : 'Error',
                    ...(code === undefined ? {} : { error_code: code }),
                    correlation_id: correlationId,
                  })
                  .catch(() => undefined);
                return undefined;
              });
            buildIdentity = app?.key;
            if (app !== undefined && app.build === undefined) {
              const requested = await syncCheckpoints.requestMissing(
                `mcp-app:${app.key}`,
                'the MCP app build is missing',
                ['mcp-app'],
              );
              if (!requested)
                notice(
                  `MCP widgets are waiting for build ${app.key} (${correlationId}). If sync is not running, run po sync.`,
                );
            }
            stage = 'load_mcp_plugins';
            const uiResource =
              app === undefined
                ? undefined
                : app.build === undefined
                  ? mcpUiResource(app.readHtml, app.key)
                  : mcpUiResource(app.build.html, app.build.sha256);
            return await loadMcpPlugins({
              entries: entries.map((entry) => ({ ...entry, owners: sessionOwners(entry.owners, selection) })),
              ...(uiResource === undefined ? {} : { uiResource }),
              preset: selection.preset,
              activeLayers: selection.activeLayers,
              retainCandidates: true,
              onNotice: notice,
              poisoned: bundler.poisoned,
              importer: bundler.importer,
            });
          } catch (error) {
            const code =
              typeof (error as { code?: unknown } | undefined)?.code === 'string'
                ? (error as { code: string }).code
                : undefined;
            notice(`MCP bundle load failed at stage '${stage}' (${correlationId}): ${errorMessage(error)}`);
            void telemetry
              .recordEvent('po_server.mcp_bundle_load_stage', {
                stage,
                outcome: 'error',
                error_type: error instanceof Error ? error.name : 'Error',
                ...(code === undefined ? {} : { error_code: code }),
                ...(buildIdentity === undefined ? {} : { 'mcp.package': buildIdentity }),
                correlation_id: correlationId,
              })
              .catch(() => undefined);
            throw error;
          }
        });
      };
      const prepareSessionHarness = async (
        options: HarnessOptions,
        workspace: { id: string; root: string; kind?: string },
        requestSignal: AbortSignal,
        intent: ProfileIntent = options.profile === undefined
          ? { kind: 'unspecified' }
          : { kind: 'named', name: options.profile },
        // Set for a session that opens fresh, so the profile's preset and domains fill the axes nothing pinned.
        // A restored session keeps the selection it saved.
        selectionInput?: Parameters<typeof resolveHarnessOptions>[0],
        requiredProfile?: true,
        expectedOwner?: PoAppliedProfileIdentity,
        manualRestore?: { profileTimedOut?: true },
      ) => {
        const parent = await hub.sessionParentScope(workspace.id);
        const scope = sessionProfileScope({
          workspaceId: workspace.id,
          workspaceKind: workspace.kind === 'session' ? 'session' : undefined,
        });
        profileSourceScopes.set(workspace.id, {
          context: parent,
          ...(scope === undefined ? {} : scope),
        });
        if (!profileSourceRefreshCleanups.has(workspace.id)) {
          profileSourceRefreshCleanups.set(workspace.id, profileSourcesRefresh.addRoot(parent));
        }
        const configRoot = options.configRoot ?? options.repoRoot;
        const configHome = options.homeDirectory ?? homeDirectory;
        const configEnv = options.environment ?? baseEnvironment;
        const managed = await loadProfileManagementCatalogAsync(
          hostFiles,
          configRoot,
          withAbortSignal(requestSignal, BACKGROUND_CONTEXT),
          configHome,
          configEnv,
          configPathApi,
        ).catch(() => undefined);
        const files =
          managed?.profiles.map((entry) => entry.profile) ??
          (
            await loadProfileCatalogAsync(
              hostFiles,
              configRoot,
              withAbortSignal(requestSignal, BACKGROUND_CONTEXT),
              configHome,
              configEnv,
              configPathApi,
            )
          ).profiles;
        const readSources = () => readProfileSources(parent, scope);
        const manual = requiredProfile && manualRestore;
        // A host can publish or replace the registry itself while remote discovery is starting.
        const sources: Parameters<typeof resolveInitialProfile>[1] = !requiredProfile
          ? readSources()
          : {
              list: () => readSources()?.list() ?? [],
              ready: async () => undefined,
              defaultProfile: async () => undefined,
              watchReady: (_, signal, check) =>
                parent.follow(PROFILE_SOURCES_CONTRACT, (registry) => {
                  const stop = new ProfileSourcesService(registry).watchReady(scope, signal, check);
                  check();
                  return stop;
                }),
            };
        let outcome: InitialProfileOutcome;
        try {
          outcome = await resolveInitialProfile(files, sources, {
            invocation,
            intent,
            scope,
            signal: requestSignal,
            required: requiredProfile,
            waitForProfile: requiredProfile,
          });
        } catch (error) {
          requestSignal.throwIfAborted();
          if (!manual || intent.kind !== 'named' || !(error instanceof ProfileRestoreError) || error.code !== 'timeout')
            throw asError(error);
          manual.profileTimedOut = true;
          // Keep the request in the journal, but hand off a final, empty selection for this open.
          outcome = { intent, workspaceId: scope?.workspaceId, warning: { code: 'timeout', requested: intent.name } };
        }
        const staged =
          outcome.resolvedProfile === undefined
            ? undefined
            : await candidateOwnerIdentity(
                platform.path ?? cliHost.path,
                files,
                managed,
                readSources(),
                scope,
                configRoot,
                outcome.resolvedProfile,
              );
        if (
          expectedOwner !== undefined &&
          outcome.resolvedProfile !== undefined &&
          (staged?.owner === undefined ||
            !isProvenOwnerIdentity(staged.owner) ||
            profileOwnerKey(staged.owner) !== profileOwnerKey(expectedOwner))
        ) {
          throw new ProfileRestoreError({ code: 'profile-changed' });
        }
        const definition = staged?.profile;
        // A source removed between resolution and staging cannot leave an identity-only selection.
        if (outcome.resolvedProfile !== undefined && definition === undefined) {
          if (outcome.required) throw new ProfileRestoreError({ code: 'profile-changed' });
          outcome = {
            ...outcome,
            resolvedProfile: undefined,
            warning: { code: 'missing', requested: outcome.resolvedProfile },
          };
        } else if (outcome.resolvedProfile !== undefined && staged?.owner !== undefined) {
          outcome = {
            ...outcome,
            expectedOwner: staged.owner,
          };
        }
        requestSignal.throwIfAborted();
        const profileSelection =
          selectionInput === undefined
            ? undefined
            : profileSelectionArgs(selectionInput.args, selectionInput.environment ?? baseEnvironment, definition);
        // Resolved before staging, so the profile's preset picks the layers and plugins the session stages.
        const selectedOptions =
          selectionInput === undefined || profileSelection === undefined || profileSelection.args.length === 0
            ? options
            : await resolveHarnessOptions({
                ...selectionInput,
                args: [...selectionInput.args, ...profileSelection.args],
              });
        try {
          const context = await buildHarnessContext(selectedOptions, harnessTelemetry, {
            outcome,
            definition,
          });
          return profileSelection === undefined || profileSelection.applied.length === 0
            ? context
            : { ...context, profileSelectionAxes: profileSelection.applied };
        } catch (error) {
          if (profileSelection === undefined || profileSelection.applied.length === 0) throw asError(error);
          throw new Error(
            `Profile '${definition?.name}' selects an unavailable ${profileSelection.applied.join(' and ')}: ${errorMessage(error)}`,
            { cause: error },
          );
        }
      };
      const sharedApiContext = {
        configurationChanged: settingsRefresh.configurationChanged,
        clientDevices,
        homeDirectory,
        environment: baseEnvironment,
        ...(distribution === undefined ? {} : { distribution }),
        hubToken: token,
        sessionService: hub.sessionService,
        mediaArbitration,
        executionBudget,
        peerAgents,
        directEvents: hub.directEvents,
        requestApi: (...args: Parameters<HeadlessHub['requestApi']>) => hub.requestApi(...args),
        oauthRedirect: () => cockpit?.oauthRedirect(),
        // Listed for settings, sandboxed ones too, so a switched-on workspace can be switched off again. Host packages
        // still never resolve a sandboxed checkout to run anything in it (`resolveRepository` below).
        repositories: () =>
          hub
            .workspaces()
            .filter((workspace) => workspace.kind !== 'session')
            .map((workspace) => ({
              id: workspace.id,
              path: workspace.root,
              name: workspace.name ?? workspace.root.split('/').at(-1) ?? workspace.id,
              active: hub.snapshot().some((session) => session.workspaceId === workspace.id),
            })),
        resolveRepository: (id: string) =>
          hub.workspaces().find((workspace) => workspace.id === id && workspace.sandbox === undefined)?.root,
        // Read per call: the listener starts after the host scope is served.
        serverOrigin: () => {
          if (cockpit === undefined) throw new Error('The headless server is not listening yet.');
          return cockpit.url;
        },
        /**
         * Package readiness and the MCP projection, resolved live from the repository. The
         * context stays until the next read replaces it: the projection names its staged files.
         */
        readRepositorySync: async (id: string) => {
          const workspace = hub.workspaces().find((candidate) => candidate.id === id);
          if (workspace?.sandbox !== undefined)
            throw new Error('A sandboxed workspace is prepared inside its sandbox, not on the host.');
          const root = workspace?.root;
          if (!root) return undefined;
          const environment = rootEnvironment(root);
          const config = await readPresetsConfig(hostFiles, root, BACKGROUND_CONTEXT, {
            path: configPathApi,
            homeDirectory,
            environment,
          });
          const missing = missingLayerPackageSpecifiers(
            config,
            Object.keys(config.layers),
            createLayerResolvers(root, environment),
          );
          const context = await buildHarnessContext({
            ...(await resolveHarnessOptions({
              args: ['--cwd', root],
              cwd: root,
              environment,
            })),
            profile: undefined,
          });
          const previous = repositoryContexts.get(root);
          repositoryContexts.set(root, context);
          await previous?.cleanup().catch((error: unknown) => notice(String(error)));
          const status = await syncCheckpoint(
            root,
            workspaceLabel(root, hub.workspaces().find((workspace) => workspace.id === id)?.name),
            false,
          );
          return {
            fresh: missing.length === 0 && status.reasons.length === 0,
            reasons: [
              ...missing.map((specifier) => `configured package is not installed: ${specifier}`),
              ...status.reasons,
            ],
            syncing: status.syncing,
            mcpProjection: context.resources.mcpProjection,
          };
        },
        onNotice: notice,
        ...(computerUse?.permissions === undefined
          ? {}
          : {
              desktopPermissions: {
                authorize: (headers: Headers, change: boolean) =>
                  computerUse.authorizePermissions?.(headers, change) === true,
                request: (permission?: string) => computerUse.permissions!(permission),
              },
            }),
      };
      /**
       * A sandboxed workspace's settings, answered on the host while it serves no scope for it, so the person can
       * still see and change them and switch the sandbox off. Reading and writing its `.po` YAML is data only: the host
       * never loads its composition, runs git or executes anything from it. Closed once it runs on the host again.
       */
      const sandboxedSettings = new Map<string, { root: string; handler: PoApiHandler; release: () => void }>();
      const releaseSandboxedSettings = (workspaceId: string): void => {
        sandboxedSettings.get(workspaceId)?.release();
        sandboxedSettings.delete(workspaceId);
      };
      unservedWorkspaceApi = (workspaceId, basePath) => {
        const record = workspaces.list().find((workspace) => workspace.id === workspaceId);
        const held = sandboxedSettings.get(workspaceId);
        if (held !== undefined && (record?.sandbox === undefined || held.root !== record.root))
          releaseSandboxedSettings(workspaceId);
        if (basePath !== SETTINGS_API || record?.sandbox === undefined) return undefined;
        const current = sandboxedSettings.get(workspaceId);
        if (current !== undefined) return current.handler;
        const env = platform.env(record.root);
        const handler = createSettingsApi(env, undefined, configPathApi).start({
          ...sharedApiContext,
          scope: 'workspace',
          workspaceId,
          workspaceRoot: record.root,
          cwd: record.root,
          resolveRepository: () => undefined,
        });
        sandboxedSettings.set(workspaceId, {
          root: record.root,
          handler,
          release: () => {
            handler.close();
            void env.cleanup(BACKGROUND_CONTEXT).catch((error: unknown) => notice(String(error)));
          },
        });
        return handler;
      };
      stopSandboxWatches.push(() => {
        for (const workspaceId of sandboxedSettings.keys()) releaseSandboxedSettings(workspaceId);
      });
      const hostDirectoryExisted = await pathExists(hostFiles, globalRoot, BACKGROUND_CONTEXT);
      getOrThrow(await hostFiles.createDir(globalRoot, { recursive: true }, BACKGROUND_CONTEXT));
      if (!hostDirectoryExisted) await setFileMode(globalRoot, 0o700);
      await refreshRememberedWorkspaceDeclarations(workspaces.list(), refreshWorkspaceDeclarations, notice);
      // Compare every eligible selection before mounting the first package. Root reads share
      // the bundler memo, but ownership belongs to a workspace id, not a checkout path.
      const local = workspaces
        .list()
        .filter((record) => record.sandbox === undefined && !invalidDeclarationRoots.has(record.root))
        .sort((a, b) => (a.id < b.id ? -1 : 1));
      const valid = await Promise.all(
        local.map(async (record) =>
          (await resolveWorkspaceRoot(record.root).catch(() => undefined)) === record.root ? record : undefined,
        ),
      );
      const startup = await bundler.startupPlugins(
        globalRoot,
        valid.filter((record) => record !== undefined),
      );
      registrationOwners = startup.registrationOwners;
      const startupGraph = await hostRuntime.runPromise(
        bindServerPluginGraph(startup.entries, bundler.importer).pipe(Scope.provide(resourceScope)),
      );
      borrowedPackages.delete('host');
      failedPackages.delete('host');
      const hostBundle = await loadComposition(globalRoot, 'host', undefined, 'host');
      reportStartupStage('host_packages_loaded');
      // Recovery opens activity storage and remote access opens federation authority before the
      // first session mounts. Admit those fixed packages' migrations without mounting their
      // session tools on the host.
      const hostStoragePackages = new Set(['@agimon-ai/po-session-mcp', '@agimon-ai/po-federation']);
      const hostStorageEntries = hostBundle.entries.filter((entry) => hostStoragePackages.has(entry.packageName));
      const hostStorageSources = await loadServerMigrationSources({
        entries: hostStorageEntries,
        trustedStorageSources: bundler.trustedStorageSources(hostBundle.entries),
        ...(await bundler.defaultSelection(globalRoot)),
        poisoned: bundler.poisoned,
        importer: bundler.importer,
        onNotice: notice,
      });
      hostMigrations.push(...hostStorageSources);
      hostLocales = await prepareHostLocales();
      // A contained server has no remote access or native push: its host owns both.
      if (sandboxIdentity === undefined) {
        const lanAddress = incomingEnvironment.PO_PRIVATE_LAN_ADDRESS?.trim();
        const lanCertFile = incomingEnvironment.PO_PRIVATE_LAN_CERT_FILE?.trim();
        const lanKeyFile = incomingEnvironment.PO_PRIVATE_LAN_KEY_FILE?.trim();
        let lanTls: RemoteRuntimeOptions['lanTls'];
        if (lanAddress !== undefined || lanCertFile !== undefined || lanKeyFile !== undefined) {
          if (
            !lanAddress ||
            !lanCertFile ||
            !lanKeyFile ||
            !path.isAbsolute(lanCertFile) ||
            !path.isAbsolute(lanKeyFile)
          )
            throw new Error('Private LAN requires PO_PRIVATE_LAN_ADDRESS and absolute certificate and key file paths.');
          lanTls = {
            address: lanAddress,
            cert: getOrThrow(await hostFiles.readTextFile(lanCertFile, BACKGROUND_CONTEXT)),
            key: getOrThrow(await hostFiles.readTextFile(lanKeyFile, BACKGROUND_CONTEXT)),
          };
        }
        const relayConfiguration = privateRelayConfiguration(incomingEnvironment);
        // Sessions are built from this copy, so the join secret is not handed on to them. The process environment stays as it was.
        delete baseEnvironment.PO_PRIVATE_RELAY_CAPABILITY;
        if (relayConfiguration !== undefined && lanTls !== undefined)
          throw new Error('Private relay and private LAN cannot both be enabled.');
        const relayOptions = (
          configuration: NonNullable<typeof relayConfiguration>,
          saved: boolean,
          subject?: string,
          grant?: typeof relayGrant,
        ) =>
          createPrivateRelayOptions({
            ...(grant ? { grant } : {}),
            configuration,
            ...(subject === undefined ? {} : { subject }),
            fetchCloud: async (request, caller) => {
              if (!remoteRuntime) throw new Error('Remote access is not running.');
              return remoteRuntime.fetchCloudRelay(request, caller);
            },
            enrolled: async () =>
              saved
                ? { networkId: configuration.org, hostId: configuration.host }
                : (await remoteRuntime?.networkComposition?.())?.network,
            attest: (tag, fields) => webCompositions?.attestFederation(tag, fields),
            fetch: async (request) => {
              if (!remoteRuntime) throw new Error('Remote access is not running.');
              return remoteRuntime.fetchPrivateRelay(request);
            },
            onNotice: notice,
            ...(typeof distributionManifest.version === 'string' ? { build: distributionManifest.version } : {}),
            onDiagnostic: (event) => telemetry.recordDebug('po_server.private_relay', { ...event }),
          });
        const relayLinkFile = path.join(globalRoot, 'private-relay-link.json');
        const relayGrantFile = path.join(globalRoot, 'private-relay-grant.json');
        const loadRelayRecord = async (file: string): Promise<unknown> => {
          if (!(await pathExists(hostFiles, file, BACKGROUND_CONTEXT))) return undefined;
          await setFileMode(file, 0o600);
          return JSON.parse(getOrThrow(await hostFiles.readTextFile(file, BACKGROUND_CONTEXT))) as unknown;
        };
        const saveRelayRecord = async (file: string, record: object) => {
          const temp = `${file}.${globalThis.crypto.randomUUID()}.tmp`;
          try {
            getOrThrow(await hostFiles.writeFile(temp, JSON.stringify(record), BACKGROUND_CONTEXT));
            await setFileMode(temp, 0o600);
            getOrThrow(await hostFiles.renameFile(temp, file, BACKGROUND_CONTEXT));
          } catch (error) {
            await hostFiles.remove(temp, { force: true }, BACKGROUND_CONTEXT);
            throw new Error('The Po Cloud relay configuration could not be saved.', { cause: error });
          }
        };
        const privateRelaySetup =
          lanTls !== undefined
            ? undefined
            : await createPrivateRelayLink({
                hostname: incomingEnvironment.HOSTNAME ?? incomingEnvironment.COMPUTERNAME,
                fetch,
                publicKey: () => webCompositions?.publicKey(),
                attestTerminal: (fields) => webCompositions?.attestFederation('po/private-relay-host/v1', fields),
                sign: (fields) => webCompositions?.attestFederation('po/private-relay-link/v1', fields),
                carrier: (record, grant) => relayOptions(record, true, record.subject, grant),
                load: () => loadRelayRecord(relayLinkFile),
                loadGrant: () => loadRelayRecord(relayGrantFile),
                save: (record) => saveRelayRecord(relayLinkFile, record),
                saveGrant: (record) => saveRelayRecord(relayGrantFile, record),
                onNotice: notice,
                onRevoke: (reason, device) => {
                  remoteRuntime?.revokeCloudRelay(reason, device);
                  if (reason !== 'device_disconnected') void persistRelay(false);
                },
                remove: async () => {
                  getOrThrow(await hostFiles.remove(relayLinkFile, { force: true }, BACKGROUND_CONTEXT));
                },
              }).catch((error: unknown) => {
                // A parse error can quote the saved link, which holds its credentials, so it is named, not shown.
                const cause = error instanceof SyntaxError ? error.name : errorMessage(error);
                notice(
                  `The saved Po Cloud relay configuration could not be loaded (${cause}). Relay setup is unavailable.`,
                );
                return undefined;
              });
        relayGrant = privateRelaySetup?.grant;
        const hostNetwork = platform.hostNetwork;
        const connectSocket = hostNetwork?.connectSocket?.bind(hostNetwork);
        const loopbackProbe: LoopbackProbe | undefined = connectSocket
          ? async (host, port, probeSignal) => {
              try {
                await hostRuntime.runPromise(Effect.scoped(connectSocket(host, port)), { signal: probeSignal });
                return true;
              } catch {
                return false;
              }
            }
          : undefined;
        const remoteStateDir = defaultRemoteStateDir(path, homeDirectory, baseEnvironment);
        const remoteAccessStore = await createRemoteAccessStoreAsync(
          hostFiles,
          { path, stateDir: remoteStateDir, hostProcess, onNotice: notice },
          BACKGROUND_CONTEXT,
        );
        const devProxyStore = await createDevProxyStoreAsync(
          hostFiles,
          { path, stateDir: remoteStateDir, hostProcess, onNotice: notice },
          BACKGROUND_CONTEXT,
        );
        const hostFetch = await hostRuntime.runPromise(FetchHttpClient.Fetch);
        remoteRuntimeScope = await hostRuntime.runPromise(Scope.make());
        remoteRuntime = await hostRuntime.runPromise(
          Scope.provide(remoteRuntimeScope)(
            acquireRemoteRuntime({
              onLiveActivityEnrolled: () => liveActivityPush?.enrolled(),
              liveActivityReaches: (deviceId, sessionId) =>
                hub.session(sessionId) !== undefined && teamHost.pushReaches(deviceId, sessionId),
              homeDirectory,
              environment: baseEnvironment,
              remoteAccessStore,
              devProxyStore,
              tailcatFetch: (input, init) => hostFetch(input, init),
              tunnelFetch: (url, init) => hostFetch(url, init),
              frontendFetch: (input, init) => hostFetch(input, init),
              ...(loopbackProbe === undefined ? {} : { loopbackProbe }),
              devProxyTransport: cliHost.remoteHost.devProxyTransport,
              tunnelFs: cliHost.remoteHost.tunnelFs,
              tunnelSyncFs: cliHost.remoteHost.tunnelSyncFs,
              tunnelSpawnProcess: cliHost.remoteHost.tunnelSpawnProcess,
              tunnelRunCommand: cliHost.remoteHost.tunnelRunCommand,
              detectTailscale: () => detectTailscaleHostname(cliHost.remoteHost.tunnelExecFile),
              tailcatFs: cliHost.remoteHost.tailcatFs,
              tailcatSpawnProcess: cliHost.remoteHost.tailcatSpawnProcess,
              publicFileShareFs: cliHost.remoteHost.publicFileShareFs,
              createRemoteServer: cliHost.remoteHost.createRemoteServer,
              createWebSocketServer: cliHost.remoteHost.createWebSocketServer,
              createWebSocket: cliHost.remoteHost.createWebSocket,
              ...(lanTls === undefined ? {} : { lanTls }),
              ...(relayConfiguration === undefined ? {} : { privateRelay: relayOptions(relayConfiguration, false) }),
              ...(privateRelaySetup === undefined ? {} : { privateRelaySetup }),
              audit: teamHost.audit,
              pairingAccount: teamHost.pairingAccount,
              publicAuth: {
                issuer: teamHost.issuer,
                fetch: async (request) => {
                  const auth = hub.publicApi(new URL(request.url).pathname.split('/')[2] ?? '');
                  return auth
                    ? auth.handler.fetch(request)
                    : Response.json({ error: 'The sign-in server is unavailable.' }, { status: 503 });
                },
              },
              registrationToken: token,
              onStateChanged: () => hub.bumpRevision?.('host:remote'),
              onTunnelIntentChanged: (intent) => {
                recoveryTunnel = intent;
                persistRecovery();
              },
              // Written in order, as it changes, so a crash keeps it as faithfully as a normal stop.
              persistedIntent: async (transport: 'relay' | 'tunnel') => {
                if (transport === 'tunnel') return recoveryTunnel !== undefined;
                await relayWrites;
                const expected = relayGrant?.intent();
                const saved = await relayIntentKept(serverDirectory);
                return !!expected && saved?.link === expected.link && saved.grantEpoch === expected.grantEpoch;
              },
              onRelayIntentChanged: (on) => {
                void persistRelay(on);
              },
              accountRelayStop: async () => relayGrant?.stop(),
              accountRelayGrant: async (request) => {
                const runtime = remoteRuntime;
                if (!relayGrant || !runtime)
                  return Response.json({ error: 'Remote access unavailable.' }, { status: 503 });
                return manageAccountRelay(request, {
                  grant: relayGrant,
                  onNotice: notice,
                  verifiedReview: () => privateRelaySetup?.verifiedReview(),
                  inventory: () => {
                    const remembered = new Map(workspaces.list().map(({ id, root }) => [id, root]));
                    return {
                      workspaces: hub
                        .workspaces()
                        .filter((w) => w.available !== false && remembered.get(w.id) === w.root)
                        .map(({ id, name, root }) => ({ id, name: name || path.basename(root) })),
                      dormant: allDormant(),
                      live: hub.snapshot(),
                    };
                  },
                  enable: async () => (await runtime.remote.enable(undefined, 'relay')).ok,
                  disable: async () => {
                    if (runtime.remote.state().transport === 'relay') await runtime.remote.disable();
                  },
                  persist: () => persistRelay(true),
                });
              },
              onDeviceDropped: (id) => computerUse?.revokeDevice?.(id),
              reservedPorts: () => [options.webPort],
              runFederationEffect: (work) => hostRuntime.runPromise(work),
              federationPlatform: {
                openAuthority: async () => openFederationAuthority(await hub.sessionParentScope(undefined)),
                ...cliFederationPlatform({
                  mixedRosterTrust:
                    runtime.meshRollout?.mixedRosterTrust ?? incomingEnvironment.PO_MESH_MIXED_ROSTER_TRUST === 'on',
                  crossPersonChat:
                    runtime.meshRollout?.crossPersonChat ?? incomingEnvironment.PO_MESH_CROSS_PERSON_CHAT === 'on',
                  sealedRelayRpc:
                    runtime.meshRollout?.sealedRelayRpc ?? incomingEnvironment.PO_MESH_SEALED_RELAY_RPC === 'on',
                  directoryEnabled,
                  crossPersonExecutionEnabled: () => executionEnabled(true),
                  directoryRecords: allDormant,
                  bindDirectory: (directory) => {
                    sessionDirectory = directory;
                  },
                  sqlite: platform.sqlite,
                  hostCrypto: platform.hostCrypto,
                  sessionOperation: (sessionId, basePath, method, path) =>
                    sessionArtifacts.get(sessionId)?.apis.operation?.(basePath, method, path),
                  emitPaused: (event) => {
                    void hub
                      .sessionParentScope(undefined)
                      .then((scope) => scope.broadcast(FEDERATION_WORK_PAUSED_EVENT, event));
                  },
                  capabilityRevision: () =>
                    `${capabilityRevision}:${executionEnabled(false)}:${directoryEnabled()}:${hub
                      .workspaces()
                      .map((workspace) => workspace.id)
                      .sort()
                      .join(',')}`,
                  capabilities: async () => {
                    const workspaces = hub.workspaces().filter((workspace) => workspace.sandbox === undefined);
                    const decisions = [
                      { cwd: globalRoot, workspaces: [] },
                      ...workspaces.map((workspace) => ({
                        cwd: workspace.root,
                        launchWorkspaceId: workspace.id,
                        workspaces: [workspace],
                      })),
                    ];
                    const templateIds = (
                      await Promise.all(
                        decisions.flatMap((decision) =>
                          (['web', 'native'] as const).map(
                            async (host) =>
                              (
                                await resolveWebTemplateDecision({
                                  ...decision,
                                  host,
                                  homeDirectory,
                                  environment: baseEnvironment,
                                  notice,
                                })
                              ).id,
                          ),
                        ),
                      )
                    ).filter((id): id is string => Boolean(id));
                    return collectNodeCapabilities(
                      await Promise.all(
                        [
                          globalRoot,
                          ...workspaces.sort((a, b) => a.id.localeCompare(b.id)).map((workspace) => workspace.root),
                        ].map(async (root) => ({
                          root,
                          compositions: await bundler.compositions(root),
                        })),
                      ),
                      hostFiles,
                      notice,
                      templateIds,
                      await globalWebPluginRoots(globalRoot, homeDirectory, baseEnvironment, notice),
                      executionEnabled(false),
                      directoryEnabled(),
                    );
                  },
                  fetch,
                  hub,
                  onNotice: notice,
                  publicOrigin: () => remoteRuntime?.remote.publicOrigin(),
                  forwardNetwork: async (request) => {
                    if (!cockpit || !attachToken) throw new Error('Hub unavailable');
                    const from = new URL(request.url);
                    const headers = new Headers(request.headers);
                    headers.set('x-po-token', attachToken);
                    const fetchImpl = await hostRuntime.runPromise(FetchHttpClient.Fetch);
                    return fetchImpl(
                      new URL(from.pathname + from.search, cockpit.url),
                      new Request(request, { headers, redirect: 'manual' }),
                    );
                  },
                  publicKey: () => webCompositions?.publicKey(),
                  attest: (tag, fields) => webCompositions?.attestFederation(tag, fields),
                }),
                execution: nodeExecutionDispatcher({
                  childParent: runtime.childParent,
                  discoveryEnabled: directoryEnabled,
                  enrollmentGeneration(target) {
                    const self = (remoteRuntime?.calendarHostPair as ExecutionRoster | undefined)?.self();
                    return self?.hostId === target.hostId ? self.enrollmentGeneration : undefined;
                  },
                  enabled: executionEnabled,
                  signal,
                  database: networkDatabase,
                  owner: () => remoteRuntime?.federationClient?.owner?.(),
                  capacity() {
                    const budget = executionBudget.getSnapshot();
                    return !shuttingDown && budget.running < budget.limit;
                  },
                  recorded(id, workspaceId) {
                    const record = hostRecord(id);
                    return record?.workspaceId === workspaceId && !record.parentSessionId;
                  },
                  prompt: async (id, text) => hub.sessionService.prompt?.(id, text),
                  mount(workspaceId) {
                    const workspace = () =>
                      hub
                        .workspaces()
                        .find(
                          (entry) =>
                            entry.id === workspaceId &&
                            entry.available !== false &&
                            entry.sandbox === undefined &&
                            entry.kind !== 'session',
                        );
                    const root = workspace()?.root;
                    const incumbent = () =>
                      hub
                        .snapshot()
                        .filter(
                          (entry) =>
                            entry.workspaceId === workspaceId &&
                            entry.sessionProvenance === COORDINATOR_SESSION_PROVENANCE,
                        );
                    const [coordinator, other] = incumbent();
                    if (!root || !coordinator || other || !hub.sessionService.prompt) return undefined;
                    const sessionId = coordinator.id;
                    const host = hub.session(sessionId)?.host;
                    const scope = host && sessionServiceRoots.get(host);
                    if (!scope) return undefined;
                    const approvals = scope.resolve(PO_APPROVAL_CONTRACT);
                    const admissions = scope.resolve(PO_WORKFLOW_ADMISSIONS_CONTRACT);
                    return {
                      sessionId,
                      approvals,
                      admissions,
                      current() {
                        const live = incumbent();
                        return (
                          workspace()?.root === root &&
                          live.length === 1 &&
                          live[0]?.id === sessionId &&
                          hub.session(sessionId)?.host === host &&
                          scope.resolve(PO_APPROVAL_CONTRACT) === approvals &&
                          scope.resolve(PO_WORKFLOW_ADMISSIONS_CONTRACT) === admissions
                        );
                      },
                      async start(id, name, assertCommit) {
                        await openSession(
                          { cwd: root, name, signal, interaction: 'unattended' },
                          undefined,
                          workspaceId,
                          false,
                          undefined,
                          assertCommit,
                          undefined,
                          id,
                        );
                      },
                    };
                  },
                }),
                team: teamHost.team,
                memberSettings: teamHost.memberSettings,
                settingsGranted: () => void refreshGlobalSettings(),
              },
              bundleTrust: () => webCompositions?.shellTrust(),
              attestHost: (fields) => webCompositions?.attestHost(fields),
              onNotice: notice,
              telemetry,
              forward: async (request) => {
                if (!cockpit || !attachToken)
                  return Response.json({ error: 'The headless server is not ready.' }, { status: 503 });
                const from = new URL(request.url);
                const headers = new Headers(request.headers);
                headers.set('x-po-token', attachToken);
                const fetchImpl = await hostRuntime.runPromise(FetchHttpClient.Fetch);
                return fetchImpl(
                  new URL(`${from.pathname}${from.search}`, cockpit.url),
                  new Request(request, { headers, redirect: 'manual' }),
                );
              },
              acceptProtocol: remoteProtocolAcceptor(() => cockpit),
              accountRelayScope: (principal) => relayGrant?.scope(principal),
              acceptCloudChat: cloudChatAcceptor(() => cockpit),
            }),
          ),
        );
        const pushCredentials = await loadNativePushCredentials(baseEnvironment, platform.env(baseCwd), notice);
        const http2Connect = hostNetwork?.http2Connect?.bind(hostNetwork);
        const pushSender = createNativePushSender({
          ...pushCredentials,
          hostCrypto: platform.hostCrypto ?? cliHost.hostCrypto,
          runEffect: (work) => hostRuntime.runPromise(work),
          hostNetwork: {
            ...(http2Connect
              ? {
                  connectHttp2: async (origin, signal) => {
                    const scope = Scope.makeUnsafe();
                    const client = await cliHost.run(
                      http2Connect(origin).pipe(
                        Scope.provide(scope),
                        Effect.onExit((exit) => (Exit.isFailure(exit) ? Scope.close(scope, exit) : Effect.void)),
                      ),
                      { signal },
                    );
                    return {
                      request: (request) => client.request(request),
                      close: () => cliHost.run(Scope.close(scope, Exit.void)),
                    };
                  },
                }
              : {}),
            fetch: (url, init) => hostFetch(url, init),
          },
          diagnostic: ({ provider, outcome, status, reason }) =>
            notice(
              `Native push ${provider}: ${outcome}${status === undefined ? '' : ` ${status}`}${reason ? ` ${reason}` : ''}.`,
            ),
        });
        liveActivityPush = subscribeLiveActivityPush(
          hub,
          remoteRuntime.remote,
          pushSender,
          notice,
          teamHost.pushReaches,
        );
        // A teammate's phone hears only about the sessions that teammate can see.
        stopNativePush = subscribeNativePush(
          hub,
          remoteRuntime.remote,
          pushSender,
          notice,
          teamHost.pushReaches,
          async () => (await hub.sessionParentScope(undefined)).resolve(PO_LANG_CONTRACT),
          {
            recipientOf: teamHost.pushRecipient,
            ownerAlerts: {
              bind: (listener) => {
                pushOwnerAlert = listener;
              },
            },
            attention: runtime.attentionPush && {
              ...runtime.attentionPush,
              bind: (listener) => {
                notifyAttention = listener;
              },
            },
            readAlerts: async (_sessionId, cwd) => {
              try {
                const config = await readPoConfig(
                  hostFiles,
                  cwd || globalPoConfigDirectory(homeDirectory, baseEnvironment, configPathApi),
                  BACKGROUND_CONTEXT,
                  { path: configPathApi, homeDirectory, environment: baseEnvironment },
                );
                return config.notifications?.alerts;
              } catch {
                return undefined;
              }
            },
          },
        );
      }
      let hostReady = false;
      try {
        // The hub resets its host scope when serving fails, so any retry must bind the registry again.
        const hostScope = await hub.sessionParentScope(undefined);
        hostProfileSourcesContext = hostScope;
        profileSourcesRefresh.addRoot(hostScope);
        await hostScope.bind(PO_COMPOSITION_LOCALES_CONTRACT, () => hostLocales);
        // Only the long-lived hub that owns the Po home runs sandboxes: a one-shot automation run binds no registry,
        // so no provider starts a container lifecycle or a clean-stop hook that would stop shared containers.
        if (automation === undefined) await hostScope.bind(PO_WORKSPACE_SANDBOXES_CONTRACT, sandboxes);
        await hostScope.bind(PO_WORKSPACE_REGISTRY_CONTRACT, workspaceInventory);
        await hostScope.bind(PO_ORG_CHART_PROJECTION_CONTRACT, orgChartProjection);
        hostScope.own(
          hostScope.follow(PO_POSITIONS_CONTRACT, (service) => {
            positionsService = service;
            refreshSessionIdentities();
            const stop = service.onChanged(() => {
              refreshSessionIdentities();
              hub.bumpRevision?.(WORKSPACE_COORDINATION_REVISION);
            });
            return () => {
              stop();
              if (positionsService !== service) return;
              positionsService = undefined;
              refreshSessionIdentities();
            };
          }),
        );
        hostScope.own(
          hostScope.follow(PO_POSITION_RESULTS_CONTRACT, (service) => {
            positionResults = service;
            const redraw = () => hub.bumpRevision?.(WORKSPACE_COORDINATION_REVISION);
            redraw();
            const stop = service.onChanged(redraw);
            const stopAlerts = forwardPositionAlerts({
              service,
              isCurrent: () => positionResults === service,
              positions: () => positionsService,
              sessions: hub.sessionService,
              push: () => pushOwnerAlert,
            });
            return () => {
              stop();
              stopAlerts();
              if (positionResults !== service) return;
              positionResults = undefined;
              redraw();
            };
          }),
        );
        hostScope.own(hostScope.follow(PO_SPACE_CONTRACT, (space) => personalPartitionResolver.setSpaceService(space)));
        await hostScope.bind(PO_DELEGATION_AUTHORITY_CONTRACT, delegationAuthority);
        await hostScope.bind(PO_RESOURCE_MANAGER_CONTRACT, resourceManager);
        await hostScope.bind(PO_HOST_SERVICES_CONTRACT, hostServices);
        await hostScope.bind(PO_HOST_TEAM_CONTRACT, teamHost.service);
        if (sandboxIdentity !== undefined) await hostScope.bind(PO_SANDBOX_IDENTITY_CONTRACT, sandboxIdentity);
        await bindPackageHealth(hostScope, {
          failures: () => [...packageFailures.values()],
          busy: () => busyRestartDeferred && idleRestart.pending(),
          ready: () => hostReady && failedAdmissions.size === 0,
          persistenceDegraded: () => persistenceDegraded,
          retained: () =>
            bundler.retainedGenerations() +
            [...sessionArtifacts.values()].reduce((n, session) => n + session.retained.size, 0),
          scopes: () => [
            ...bundler.observedScopes(),
            ...baseSessionManager.sessions().flatMap((host) => sessionServiceRoots.get(host) ?? []),
          ],
        });
        // Who may reload which scope is Help's call (host scope needs the person's approval of exact revisions);
        // this only reloads, syncs or reports, and re-checks the approved revision set before acting.
        const selfImproveTarget = (scope: 'session' | 'workspace' | 'host', sessionId: string) => {
          const artifacts = sessionArtifacts.get(sessionId);
          const workspaceId = hub.session(sessionId)?.workspaceId;
          const currentWorkspace = () => hub.workspaces().find(({ id }) => id === workspaceId);
          const workspace = currentWorkspace();
          const validate = () => {
            if (!artifacts || sessionArtifacts.get(sessionId) !== artifacts || !baseSessionManager.get(sessionId))
              throw new Error(`Session '${sessionId}' is no longer available on this host.`);
            if (
              scope === 'session' &&
              (!reloadSessionPackages ||
                !artifacts.apis.reconcile ||
                !baseSessionManager.get(sessionId)?.reloadPackages)
            )
              throw new Error(`Session '${sessionId}' cannot reload its packages here.`);
            if (scope !== 'host' && (scope === 'workspace' || workspaceId !== undefined)) {
              const live = currentWorkspace();
              if (
                !live ||
                !servedOnHost(live) ||
                live.root !== workspace?.root ||
                hub.session(sessionId)?.workspaceId !== workspaceId
              )
                throw new Error(`Session '${sessionId}' has no matching workspace served on this host.`);
            }
          };
          validate();
          const roots = new Set([globalRoot]);
          if (scope !== 'host' && workspace) roots.add(workspace.root);
          if (scope === 'session') roots.add(artifacts!.compositionRoot);
          const root =
            scope === 'host' ? globalRoot : scope === 'workspace' ? workspace!.root : artifacts!.compositionRoot;
          return { artifacts: artifacts!, workspace, validate, roots: [...roots], root };
        };
        const identityOf = (entry: LoadedServerPackages['entries'][number]) =>
          effectiveBuildIdentity({ ...entry, moduleUrl: entry.url });
        const selectedBuilds = async (root: string, scope: PoApiScope, entries: LoadedServerPackages['entries']) => {
          const selection = await bundler.defaultSelection(root);
          return new Map(
            entries
              .filter(
                (entry) =>
                  entry.scopes.includes(scope) &&
                  (scope === 'session' || entry.owners.some((owner) => isOwnerSelected(owner, selection))),
              )
              .map((entry) => [entry.packageName, identityOf(entry)]),
          );
        };
        /** Per package of one scope: the live reload identity and the synced build's. */
        const selfImproveStatus = async (scope: 'session' | 'workspace' | 'host', sessionId: string) => {
          const target = selfImproveTarget(scope, sessionId);
          const entries = await bundler.packageEntries(target.root, scope);
          const selected = await selectedBuilds(target.root, scope, entries);
          const built = new Map(
            entries
              .filter((entry) => selected.has(entry.packageName))
              .map(
                (entry) =>
                  [
                    entry.packageName,
                    {
                      identity: identityOf(entry),
                      revision: approvalContentRevision({ ...entry, moduleUrl: entry.url }),
                    },
                  ] as const,
              ),
          );
          const loaded = new Map<string, string | null>(
            scope === 'session'
              ? target.artifacts.bundle.entries
                  .filter((entry) => entry.scopes.includes('session'))
                  .map((entry) => [entry.packageName, identityOf(entry)] as const)
              : (await hub.sessionParentScope(scope === 'host' ? undefined : target.workspace?.id))
                  .loadedPackages()
                  .map((entry) => [entry.packageName, entry.reloadIdentity ?? entry.contentRevision] as const),
          );
          // The approval digest binds dev snapshot and dependency bytes. It is not a reload or trust identity.
          if (scope === 'host') {
            for (const entry of entries) {
              const candidate = built.get(entry.packageName);
              if (!candidate || candidate.revision !== null || candidate.identity === loaded.get(entry.packageName))
                continue;
              const measured = await bundler.measureHostApproval(entry.url);
              if (measured) built.set(entry.packageName, { ...candidate, revision: measured.approvalId });
            }
          }
          const names = [...new Set([...built.keys(), ...loaded.keys()])].sort();
          const drift = await syncOperations(prepareReload).probe(target.roots);
          return {
            target,
            selected,
            status: {
              scope,
              packages: names.map((name) => packageDrift(scope, name, loaded.get(name) ?? null, built.get(name))),
              syncNeeded: drift.syncNeeded,
              ...(drift.reason === undefined ? {} : { syncDriftReason: drift.reason }),
            },
          };
        };
        /** Host scope only: the changed packages must equal the approved set exactly, revision by revision. */
        const requireApprovedRevisions = (
          scope: 'session' | 'workspace' | 'host',
          status: Awaited<ReturnType<typeof selfImproveStatus>>['status'],
          expected: Readonly<Record<string, string>> | undefined,
        ): ReadonlySet<string> | undefined => {
          if (scope !== 'host') return undefined;
          if (expected === undefined)
            throw new Error(
              "Host-scope changes need expectedRevisions from selfImprove.status() and the person's approval.",
            );
          const changed = status.packages.filter((entry) => entry.changed);
          const unknown = changed.filter((entry) => entry.built === null && !entry.removalRevision);
          if (unknown.length)
            throw new Error(
              'Host package has no measured revision for approval: ' +
                unknown.map((entry) => entry.packageName).join(', '),
            );
          const approved = new Set(Object.keys(expected));
          const unapproved = changed
            .filter((entry) => !approved.has(entry.packageName))
            .map((entry) => entry.packageName);
          const stale = Object.entries(expected)
            .filter(([name, revision]) => {
              const item = changed.find((entry) => entry.packageName === name);
              return (item?.built ?? item?.removalRevision) !== revision;
            })
            .map(([name]) => name);
          if (unapproved.length > 0 || stale.length > 0)
            throw new Error(
              `Host packages changed since approval (${[...unapproved.map((name) => `unapproved: ${name}`), ...stale.map((name) => `stale: ${name}`)].join(', ')}); run selfImprove.status() and ask again.`,
            );
          return approved;
        };
        const syncAdvice = (drift: { readonly syncNeeded: boolean; readonly syncDriftReason?: string }) =>
          drift.syncNeeded
            ? {
                syncNeeded: true,
                ...(drift.syncDriftReason === undefined ? {} : { syncDriftReason: drift.syncDriftReason }),
                advisory: `Sync drift detected (${drift.syncDriftReason ?? 'sources are newer than the synced builds'}). You might need to run selfImprove.sync().`,
              }
            : {};
        // Reload can outlive the submitting tool. Check background work in the server context,
        // not with the request lease that expires at handoff.
        const publishReload = cliHost.bindAsyncContext((run: () => Promise<PoSelfImproveReloadResult>) =>
          wakeBarrier.publish(run),
        );
        await hostScope.bind(PO_SELF_IMPROVE_CONTRACT, {
          status: async ({ scope, sessionId }) => (await selfImproveStatus(scope, sessionId)).status,
          reload: ({ scope, sessionId, packages, expectedRevisions }) =>
            publishReload(async () => {
              invalidateInventories();
              bundler.invalidate();
              const { target, status, selected } = await selfImproveStatus(scope, sessionId);
              const approved = requireApprovedRevisions(scope, status, expectedRevisions);
              // The requested scope is the upper bound. Never advance a host build without approval.
              const only = approved ?? (packages === undefined ? undefined : new Set(packages));
              target.validate();
              if (scope === 'session') {
                if (reloadSessionPackages === undefined) throw new Error('Session reload is not ready yet.');
                const result = await reloadSessionPackages(sessionId, undefined, only);
                return {
                  installed: result.installed,
                  removed: result.removed,
                  failed: result.failed.map(({ packageName, reason }) => ({ packageName, reason })),
                  ...syncAdvice(status),
                };
              }
              const planned = new Map([...selected].filter(([name]) => !only || only.has(name)));
              const validate = async (entries: LoadedServerPackages['entries']) => {
                target.validate();
                const current = await selectedBuilds(target.root, scope, entries);
                validateReloadSelection(planned, current);
                if (scope === 'workspace') {
                  const hostEntries = globalRoot === target.root ? entries : await bundler.packageEntries(globalRoot);
                  validateWorkspaceReload(
                    planned,
                    await selectedBuilds(globalRoot, 'host', hostEntries),
                    new Map(
                      hostScope.loadedPackages().map((p) => [p.packageName, p.reloadIdentity ?? p.contentRevision]),
                    ),
                  );
                }
                if (!approved) return;
                if (current.size !== selected.size)
                  throw new Error('Host selection changed since approval. Check status again.');
                validateReloadSelection(selected, current);
                for (const item of status.packages) {
                  if (!item.removalRevision) continue;
                  const live = hostScope.loadedPackages().find((entry) => entry.packageName === item.packageName);
                  if (
                    current.has(item.packageName) ||
                    !live ||
                    (live.reloadIdentity ?? live.contentRevision) !== item.loaded
                  )
                    throw new Error('Host removal changed since approval. Check status again.');
                }
                for (const entry of entries) {
                  if (!approved.has(entry.packageName) || !current.has(entry.packageName)) continue;
                  const revision = expectedRevisions![entry.packageName]!;
                  if (approvalContentRevision({ ...entry, moduleUrl: entry.url }) !== revision)
                    await bundler.verifyHostApproval(entry.url, revision);
                }
              };
              const results: PoSelfImproveReloadResult[] = [];
              const failed = new Set<string>();
              const apply = async (
                root: string,
                mount: ScopeMount,
                names: ReadonlySet<string> | undefined,
                guard: typeof validate | ((entries: LoadedServerPackages['entries']) => void),
              ) => {
                const outcome = await checkScope(root, mount, true, names, guard);
                if (!outcome.result || outcome.status === 'deferred')
                  throw new PackageReloadDeferredError({
                    message: `Reload deferred at ${scopeKey(mount)}; check status before retrying.`,
                  });
                results.push(outcome.result);
                for (const item of outcome.result.failed) failed.add(item.packageName);
              };
              await apply(
                target.root,
                scope === 'host' ? { scope: 'host' } : { scope: 'workspace', workspaceId: target.workspace!.id },
                only,
                validate,
              );
              // Follow the same package into the caller's live graph only. Existing dependent scopes
              // are handled by the shared publication; never open dormant sessions to discover consumers.
              if (scope === 'host' && target.workspace && planned.size) {
                const ws = selfImproveTarget('workspace', sessionId);
                const names = matchingReloads(
                  planned,
                  await selectedBuilds(ws.root, 'workspace', await bundler.packageEntries(ws.root)),
                  failed,
                );
                if (names.size)
                  await apply(
                    ws.root,
                    { scope: 'workspace', workspaceId: ws.workspace!.id },
                    new Set(names.keys()),
                    async (entries) => {
                      ws.validate();
                      validateReloadSelection(names, await selectedBuilds(ws.root, 'workspace', entries));
                    },
                  );
              }
              if (planned.size && reloadSessionPackages && target.artifacts.apis.reconcile) {
                const session = selfImproveTarget('session', sessionId);
                const names = matchingReloads(
                  planned,
                  await selectedBuilds(session.root, 'session', await bundler.packageEntries(session.root, 'session')),
                  failed,
                );
                if (names.size) {
                  session.validate();
                  results.push(await reloadSessionPackages(sessionId, undefined, new Set(names.keys()), names));
                }
              }
              return {
                installed: [...new Set(results.flatMap((result) => result.installed))],
                removed: [...new Set(results.flatMap((result) => result.removed))],
                failed: results.flatMap((result) =>
                  result.failed.map(({ packageName, reason }) => ({ packageName, reason })),
                ),
                ...syncAdvice(status),
              };
            }),
          sync: async ({ scope, sessionId, expectedRevisions }) => {
            const before = await selfImproveStatus(scope, sessionId);
            if (scope === 'host') requireApprovedRevisions(scope, before.status, expectedRevisions ?? {});
            watchedReloads.invalidate();
            const endSync = wakeBarrier.begin();
            syncSuppression.depth += 1;
            try {
              await syncOperations(prepareReload).sync();
              // Pointer delivery is debounced and may arrive after this explicit staging operation returns.
              syncSuppression.staged = await readSyncRevision();
            } finally {
              endSync();
              syncSuppression.depth -= 1;
              invalidateInventories();
              bundler.invalidate();
              watchedReloads.invalidate();
            }
            const after = await selfImproveStatus(scope, sessionId);
            const changedPackages = after.status.packages
              .filter((entry) => entry.changed)
              .map((entry) => entry.packageName);
            return {
              syncedRoots: after.target.roots,
              changedPackages,
              reloadRecommended: changedPackages.length > 0,
              ...(changedPackages.length === 0
                ? {}
                : {
                    advisory: `Synced updated build(s) for ${changedPackages.join(', ')}; you might need to run selfImprove.reload({ scope: '${scope}' }).`,
                  }),
            };
          },
          refresh: async ({ sessionId, axes }) => {
            if (refreshSessionSelection === undefined) throw new Error('Session refresh is not ready yet.');
            await refreshSessionSelection(sessionId, axes);
          },
        });
        if (remoteRuntime?.federationClient) {
          await hostScope.bind(
            defineServiceContract<PoFederationClient>(PO_FEDERATION_CLIENT_SERVICE, {
              scope: 'host',
              description: 'Connect to linked hosts through the federation client.',
            }),
            remoteRuntime.federationClient,
          );
          // The hub's claimed owner keeps this computer's own Personal folder; every other person gets their own.
          const federationClient = remoteRuntime.federationClient;
          const stopSpaceOwner = hostScope.follow(PO_SPACE_CONTRACT, (space) =>
            space.setOwner(() => federationClient.owner?.()),
          );
          hostScope.own(stopSpaceOwner);
          hostScope.own(
            hostScope.follow(PERSON_PROFILE_CONTRACT, (profiles) =>
              profiles.setOwner(() => federationClient.owner?.()),
            ),
          );
        }
        // Owned-host Calendar pairs stay off: the Calendar package only enables one once the owner device has
        // signed a per-pair grant. Without a claimed hub this binding finds no self, roster or grant.
        if (remoteRuntime?.calendarHostPair)
          await hostScope.bind(
            defineServiceContract<unknown>(PO_CALENDAR_HOST_PAIR_SERVICE, {
              scope: 'host',
              description: 'Resolve calendar access for paired hosts.',
            }),
            remoteRuntime.calendarHostPair,
          );
        if (sandboxIdentity === undefined)
          await hostScope.bind(PO_REMOTE_GATEWAY_CONTRACT, {
            fetch: (request: Request) => remoteRuntime!.fetchLocal(request),
          });
        await hostScope.bind(PO_REMOTE_ORIGIN_CONTRACT, remoteOrigin);
        await hostScope.bind(PO_SHARED_MODELS_CONTRACT, sharedModels);
        await hostScope.bind(PO_MODEL_SETTINGS_CONTRACT, hostModelSettings);
        await hostScope.bind(PO_MODEL_HEALTH_CONTRACT, hostModelHealth);
        await hostScope.bind(PO_PROVIDER_CAPABILITIES_CONTRACT, providerCapabilities);
        await hostScope.bind(PO_FEDERATED_DIRECTORY_CONTRACT, {
          async discover(sessionId, signal) {
            if (!directoryEnabled()) return [];
            const directory = sessionDirectory;
            const rows = await directory?.discover(sessionId, signal);
            return directoryEnabled() && directory === sessionDirectory ? (rows ?? []) : [];
          },
        });
        await hostScope.bind(PO_HOST_REQUESTS_CONTRACT, {
          machineName: hostDisplayName(cliHost.hostname()) ?? 'This computer',
          hosts: () => cachedHostRequests?.hosts() ?? [],
          fetch: async (hostId, request) => (await remoteRuntime?.hostRequests?.())?.fetch(hostId, request),
          verify: async (request, prefix) => (await remoteRuntime?.hostRequests?.())?.verify(request, prefix),
        });
        cachedHostRequests = await remoteRuntime?.hostRequests?.();
        await hostScope.bind(PO_ROSTER_PEER_CONTRACT, {
          async connect(hostId, token, exchange) {
            const peer = (await remoteRuntime?.networkPeer?.()) as RosterPeerLinks | undefined;
            if (!peer) throw new Error('Account network unavailable');
            return peer.connect(hostId, token, exchange);
          },
          async accept(proof, token) {
            const peer = (await remoteRuntime?.networkPeer?.()) as RosterPeerLinks | undefined;
            if (!peer) throw new Error('Account network unavailable');
            return peer.accept(proof, token);
          },
        });
        // A signed-out hub has no account layer. A signed-in but unreachable account fails closed.
        await hostScope.bind(
          PO_VAULT_ACCOUNT_CONTRACT,
          createAccountVault(
            async (operation, input) => remoteRuntime?.accountCall?.(operation, input),
            () => remoteRuntime?.federationClient?.owner?.() !== undefined,
            () =>
              remoteRuntime?.accountVaultIdentity?.() ??
              JSON.stringify(remoteRuntime?.federationClient?.owner?.() ?? null),
          ),
        );
        // Per-person user vault layers. The signed-in person reaches their own partition; anyone else needs a
        // live grant, and this host keeps none yet, so their user layers fail closed instead of falling through.
        await hostScope.bind(PO_VAULT_MEMBER_CONTRACT, {
          self: () => {
            const owner = remoteRuntime?.federationClient?.owner?.();
            return owner ? { issuer: owner.issuer, subject: owner.subject } : undefined;
          },
          call: async (operation, input, grant) => remoteRuntime?.accountCall?.(operation, input, grant),
          grantFor: () => undefined,
          connected: () => remoteRuntime?.federationClient?.owner?.() !== undefined,
        });
        await hostScope.bind(PO_OAUTH_REDIRECT_CONTRACT, sharedApiContext.oauthRedirect);
        void refreshGlobalSettings();
        await hub.serveScope(
          {
            ...sharedApiContext,
            scope: 'host',
            clientPlugins: clientInventoryFor({ scope: 'host' }),
            requestReceipts: requestReceipts.receipts,
          },
          hostBundle.packages,
        );
        const registryDb = await readyDatabase(registryOwner);
        if (!registryDb) throw new Error('Required host registry database is unavailable');
        registryStore = createRegistryStore(registryDb, homeScope);
        await openSessions.hydrate(registryStore.sessions, homeScope);
        await handoff?.hydrate();
        resolvePiExtensionSupport = () => hostScope.resolve(PO_PI_EXTENSION_SUPPORT_CONTRACT);
        reconcileOrgPlugins = async (packages: readonly string[]) => {
          await scopeReload.pickUpSync('upm');
          for (const { root, key, label } of [
            { root: globalRoot, key: 'host', label: 'The host scope' },
            ...hub
              .workspaces()
              .filter(servedOnHost)
              .map((workspace) => ({
                root: workspace.root,
                key: scopeKey({ scope: 'workspace', workspaceId: workspace.id }),
                label: workspaceLabel(workspace.root, workspace.name),
              })),
          ]) {
            await syncCheckpoint(root, label);
            const failed = scopeFailures(key).filter(({ packageName }) => packages.includes(packageName));
            if (failed.length)
              throw new Error(
                `Composition reconciliation failed: ${failed.map(({ packageName, reason }) => `${packageName}: ${reason}`).join('; ')}`,
              );
          }
          // Invalidate dormant placement recipes after reload without opening runtimes.
          await invalidateSavedSessions();
        };
        const hostServer = hostScope.servedHost();
        if (hostServer === undefined) throw new Error('The host scope is not served.');
        hostServer.registerApi({
          basePath: 'marketplace',
          start: () =>
            createPluginMarketplace({
              fs: hostFiles,
              homeDirectory,
              environment: baseEnvironment,
              globalRoot,
              signal,
              orgLibrary,
              workspaces: () => hub.workspaces().filter(servedOnHost),
              commit: async (input, definition) => {
                const repositories = sharedApiContext.repositories();
                const root =
                  input.scope === 'host'
                    ? undefined
                    : hub
                        .workspaces()
                        .filter(servedOnHost)
                        .find(({ id }) => input.scope === `workspace:${id}`)?.root;
                if (input.scope !== 'host' && root === undefined)
                  return Response.json({ error: 'Workspace is not served on this host.' }, { status: 404 });
                const result = await writePreset(
                  hostFiles,
                  homeDirectory,
                  baseEnvironment,
                  'add-layer',
                  {
                    ...input,
                    scope: input.scope === 'host' ? 'host' : `workspace:${input.scope.slice('workspace:'.length)}`,
                    definition,
                  },
                  root,
                  repositories,
                  configPathApi,
                );
                if ('error' in result)
                  return result.conflict
                    ? Response.json({ error: result.error, hash: result.conflict.hash }, { status: 409 })
                    : Response.json(result, { status: 422 });
                return Response.json(result);
              },
              reconcile: reconcileOrgPlugins,
            }),
        });
      } finally {
        // A reloaded po-sandbox registers its provider again; watch the new one and show its state.
        sandboxes.close((provider) => {
          if (provider.onStatusChange !== undefined)
            stopSandboxWatches.push(provider.onStatusChange(() => refreshWorkspaces()));
          refreshWorkspaces();
        });
        sandboxProvidersSettled = true;
      }
      // Each provider's own changes (its engine check, a container starting or failing) reach clients live.
      for (const provider of sandboxes.list())
        if (provider.onStatusChange !== undefined)
          stopSandboxWatches.push(provider.onStatusChange(() => refreshWorkspaces()));
      takeFailedPackages('host', hostBundle.packages);
      takeBorrowedPackages('host');
      const servedHost = await hub.sessionParentScope(undefined);
      bundler.observeScope('host', servedHost, (urls) => idleRestart.supersede(urls));
      bundler.commitScope('host', globalRoot, 'host', hostBundle, servedHost);
      reportStartupStage('host_scope_served');
      await refreshWebBuild();
      servesSyncedArtifact =
        (await readSyncPointer(globalRoot)) !== undefined && (sandboxIdentity !== undefined || webBuild !== undefined);
      await staged.markApplied();
      reportStartupStage('host_mounts_published');
      await syncCheckpoint(globalRoot, 'The host scope');
      hostReady = true;
      orgLibrary?.start(signal, notice);
      // Server start covers app launch and Po updates; skip spawning the child when sync state is already current.
      if (!backgroundSync.syncing) {
        void requestStartupSyncIfNeeded({
          globalRoot,
          homeDirectory,
          environment: baseEnvironment,
          background: backgroundSync,
          isCancelled: () => shuttingDown || signal.aborted,
          ...(sandboxIdentity === undefined ? {} : { skipArtifactBuilds: true }),
          onNotice: notice,
          onDecision: (decision) => {
            void telemetry.recordDebug('po_server.startup_sync_check', {
              needed: decision.needed,
              reason: decision.reason,
            });
          },
        }).catch((error: unknown) => {
          notice(`Startup sync check failed: ${errorMessage(error)}`);
        });
      }
      const admissions = new Map<string, Promise<HeadlessWorkspace & { available: boolean }>>();
      // A member checkout is any checkout other than its workspace root, such as a worktree.
      const isMemberCheckout = async (from: string, workspace: { root: string }): Promise<boolean> =>
        (await resolveWorkspaceRoot(from)) !== workspace.root;
      admitWorkspace = async (from, requested = {}) => {
        const requestedName = requested.name;
        const directory = await hostFiles.fileInfo(from, BACKGROUND_CONTEXT);
        if (!directory.ok || directory.value.kind !== 'directory') throw new Error(`Folder not found: ${from}`);
        const checkoutRoot = await resolveWorkspaceRoot(from);
        // A sandboxed workspace is registered and nothing else: the host never reads or writes its marker (it lives
        // behind the repository's `.git` pointer, which the sandbox controls), loads its composition, or serves its
        // scope. It is available only while the host is linked to its sandbox, which then runs its sessions. An
        // exact root match is settled before the marker is read.
        const admitSandboxed = async (
          sandboxed: WorkspaceRecord,
        ): Promise<HeadlessWorkspace & { available: boolean }> => {
          const name = requestedName?.trim() || sandboxed.name;
          const record = {
            ...sandboxed,
            name,
            ...(requested.instructions === undefined ? {} : { instructions: requested.instructions }),
          };
          if (name !== sandboxed.name || requested.instructions !== undefined) await workspaces.add(record);
          const available = router?.connected(record.id) === true;
          const entry = { ...hubEntry(record, available), available };
          const known = hub.workspaces().find((workspace) => workspace.id === record.id);
          if (
            known === undefined ||
            (known.available !== false) !== available ||
            known.name !== entry.name ||
            known.sandbox !== entry.sandbox ||
            known.instructions !== entry.instructions ||
            !sameSandboxStatus(known, entry)
          ) {
            if (known === undefined) notice(`Workspace '${record.id}' runs in sandbox '${String(record.sandbox)}'.`);
            hub.registerWorkspace(entry);
          }
          return entry;
        };
        const sandboxedHere = workspaces
          .list()
          .find(
            (workspace) =>
              workspace.sandbox !== undefined &&
              workspace.root === checkoutRoot &&
              (requested.workspaceId === undefined || workspace.id === requested.workspaceId),
          );
        if (sandboxedHere !== undefined) {
          if (requested.declaration !== undefined && requested.workspaceId === undefined)
            throw new Error('Declared workspaces cannot use a sandboxed folder.');
          return admitSandboxed(sandboxedHere);
        }
        const resolved = await resolveWorkspaceAdmission(workspaces.list(), checkoutRoot, requested, {
          files: hostFiles,
          environment: baseEnvironment,
          homeDirectory,
        });
        const { id, root, name } = resolved.record;
        const { moved } = resolved;
        const record = workspaces.list().find((workspace) => workspace.id === id);
        if (record?.sandbox !== undefined) return admitSandboxed(record);
        const named = resolved.record;
        const renamed = record !== undefined && name !== record.name;
        const existing = hub.workspaces().find((workspace) => workspace.id === id);
        if (existing !== undefined && existing.available !== false && existing.root === root) {
          await syncCheckpoint(root, workspaceLabel(root, name));
          if (renamed || requested.instructions !== undefined) {
            await workspaces.add({ ...named, id, root });
            hub.registerWorkspace(hubEntry({ ...named, id, root }, true));
          }
          return { ...hubEntry({ ...named, id, root }, true), available: true };
        }
        const pending = admissions.get(id);
        if (pending) return pending;
        const wasRemembered = record !== undefined;
        for (const sibling of resolved.siblings) {
          await workspaces.add(sibling);
          hub.registerWorkspace(hubEntry(sibling, false));
        }
        if (!wasRemembered || moved || renamed || requested.instructions !== undefined)
          await workspaces.add({ ...named, id, root });
        if (moved) invalidateInventories();
        if (moved) notice(`Workspace '${id}' moved to '${root}'.`);
        hub.registerWorkspace(hubEntry({ ...named, id, root }, false));
        const admission = (async () => {
          // Admission only reads what sync prepared; a package it has not prepared yet is left
          // out with a warning and a background sync, and mounts when that sync finishes.
          borrowedPackages.delete(`workspace:${id}`);
          failedPackages.delete(`workspace:${id}`);
          const bundle = await loadComposition(root, 'workspace', undefined, `workspace:${id}`);
          await hub.serveScope(
            {
              ...sharedApiContext,
              scope: 'workspace',
              workspaceId: id,
              ...(named.kind === 'session' ? { workspaceKind: 'session' as const } : {}),
              clientPlugins: clientInventoryFor({
                scope: 'workspace',
                workspaceId: id,
              }),
              workspaceRoot: root,
              cwd: root,
              resolveRepository: (requestedId) => (requestedId === id ? root : undefined),
            },
            bundle.packages,
          );
          servedWorkspaces.add(id);
          try {
            if (named.kind !== 'session' && (await readWorkspaceMarkerAsync(root)) === undefined)
              await writeWorkspaceMarkerAsync(root, named.repositoryId ?? id);
          } catch (error) {
            notice(
              `Workspace '${root}' id could not be recorded in its git data: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
          hostServicesChanged();
          failedAdmissions.delete(id);
          const key = 'workspace:' + id;
          takeFailedPackages(key, bundle.packages);
          takeBorrowedPackages(key);
          const servedWorkspace = await hub.sessionParentScope(id);
          bundler.observeScope(key, servedWorkspace, (urls) => idleRestart.supersede(urls));
          bundler.commitScope(key, root, 'workspace', bundle, servedWorkspace);
          // A missing web build leaves the workspace usable; the next checkpoint picks one up.
          try {
            await publishAdmittedMount(id, root);
          } catch (error) {
            notice(
              `Workspace '${id}' web build check failed: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
          await syncCheckpoint(root, workspaceLabel(root, name));
          // Serving the scope registered it without its sandbox state.
          refreshWorkspace(id);
          return { ...hubEntry({ ...named, id, root }, true), available: true };
        })();
        admissions.set(id, admission);
        try {
          return await admission;
        } catch (error) {
          if (!wasRemembered) {
            servedWorkspaces.delete(id);
            failedAdmissions.delete(id);
            failedPackages.delete(`workspace:${id}`);
            bundler.forgetScope(`workspace:${id}`);
            await hub.removeWorkspace(id);
            await workspaces.remove(id);
            if (!workspaces.list().some((entry) => entry.root === root)) releaseRoot(root);
          } else if (!servedWorkspaces.has(id)) failedAdmissions.set(id, root);
          throw asError(error);
        } finally {
          borrowedPackages.delete(`workspace:${id}`);
          admissions.delete(id);
        }
      };
      for (const record of openSessions.list()) {
        if (workspaces.list().some((workspace) => workspace.id === record.workspaceId)) continue;
        try {
          const candidate = record.groupingRoot ?? record.cwd;
          const root = await resolveWorkspaceRoot(candidate);
          // The recorded id is kept as is. It may be a legacy path hash, and journals, open-session
          // records and MCP audiences all refer to it.
          if (
            (record.groupingRoot === undefined || root === candidate) &&
            !workspaces.list().some((workspace) => workspace.root === root)
          )
            await workspaces.add({ id: record.workspaceId, root });
          else
            notice(
              `Session '${record.sessionId}' no longer resolves to its recorded workspace; skipping registration.`,
            );
        } catch (error) {
          notice(
            `Session '${record.sessionId}' workspace could not be registered: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      const rememberedAdmissions = createRecoveryCache<void>('in-flight');
      // Direct joins share the background budget. Only the cache loader takes a permit.
      const workspacePermits = Semaphore.makeUnsafe(2);
      const admitRememberedWorkspace = (workspace: WorkspaceRecord) =>
        rememberedAdmissions.get(JSON.stringify([workspace.id, workspace.root]), () =>
          hostRuntime.runPromise(workspacePermits.withPermits(1)(Effect.promise(() => restoreWorkspace(workspace)))),
        );
      const restoreWorkspace = async (workspace: WorkspaceRecord) => {
        if (signal.aborted || shuttingDown) return;
        try {
          // A sandboxed workspace is never resolved here; admission registers it unavailable.
          const root = workspace.sandbox === undefined ? await resolveWorkspaceRoot(workspace.root) : workspace.root;
          if (root !== workspace.root) {
            notice(
              `Workspace '${workspace.root}' no longer resolves to its recorded identity; leaving it unavailable.`,
            );
            return;
          }
          await admitWorkspace(workspace.root, {
            declaration: workspace.declaration,
            workspaceId: workspace.id,
          });
        } catch (error) {
          notice(
            `Workspace '${workspace.root}' could not be restored: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      };
      const rememberedOnStartup = workspaces.list();
      for (const workspace of rememberedOnStartup) {
        hub.registerWorkspace(hubEntry(workspace, false));
        // A contained server serves one workspace for its host, which expects it ready on listen.
        if (sandboxIdentity?.workspaceId !== undefined && workspace.id === sandboxIdentity.workspaceId) {
          await admitRememberedWorkspace(workspace);
        }
      }
      reportStartupStage('workspaces_registered');
      restoreRememberedWorkspaces = async (sessionIds) => {
        const priority = new Map<string, number>();
        for (const id of sessionIds) {
          const workspaceId = dormantRecordFor(id)?.workspaceId;
          if (workspaceId !== undefined && !priority.has(workspaceId)) priority.set(workspaceId, priority.size);
        }
        const rank = (workspace: WorkspaceRecord) => priority.get(workspace.id) ?? priority.size;
        await hostRuntime.runPromise(
          Effect.forEach(
            rememberedOnStartup.toSorted((a, b) => rank(a) - rank(b)),
            (workspace) =>
              Effect.promise(async () => {
                if (signal.aborted || shuttingDown) return;
                if (hub.workspaces().some((entry) => entry.id === workspace.id && entry.available !== false)) return;
                await admitRememberedWorkspace(workspace);
              }),
            { concurrency: 2, discard: true },
          ),
        );
        restoringPlugins = false;
        if (!shuttingDown && !signal.aborted) {
          hostServicesChanged();
          await hostCheck;
        }
      };
      ensureRememberedWorkspace = async (workspaceId: string): Promise<void> => {
        const existing = hub.workspaces().find((candidate) => candidate.id === workspaceId);
        if (existing?.available !== false || failedAdmissions.has(workspaceId)) return;
        const remembered = workspaces.list().find((candidate) => candidate.id === workspaceId);
        if (remembered !== undefined && remembered.sandbox === undefined) {
          await admitRememberedWorkspace(remembered);
        }
      };

      const sessionLists = createRecoveryCache<Awaited<ReturnType<typeof platform.sessions.list>>>('in-flight');
      const listStoredSessions = () => sessionLists.get('sessions', () => platform.sessions.list(BACKGROUND_CONTEXT));
      const sessionHostOptions = async (
        context: Awaited<ReturnType<typeof buildHarnessContext>>,
        bundle: LoadedServerPackages,
        mcpBundle: LoadedMcpPlugins,
        identity: {
          sessionId: string;
          sessionName: string;
          parentSessionId?: string;
          sessionProvenance?: string;
          workflowStep?: PoHubSessionCreateRequest['workflowStep'];
          interaction?: PoHubSessionCreateRequest['interaction'];
          startedBy?: PoHubSessionCreateRequest['startedBy'];
        },
        workspace: { id: string; root: string },
        explicit: {
          pinned: readonly PinnedSelectionAxis[];
          openStartedAt?: number;
          modes?: readonly string[];
          allowedTools?: readonly string[];
          initialFastMode?: boolean;
          initialAgentLocked?: boolean;
          resume?: boolean;
          metadata?: { exists: true; artifactDirectory: string | undefined };
        } = { pinned: [] },
      ): Promise<HeadlessSessionHostOptions> => {
        const lifecycle = hub.lifecycle.snapshot(identity.sessionId);
        const sessionTelemetry: typeof telemetry = {
          ...telemetry,
          recordEvent: async (name, fields) =>
            telemetry.recordEvent(name, {
              trigger: lifecycle?.trigger,
              ...fields,
              ...(name === 'po_server.session_wake' && explicit.openStartedAt !== undefined
                ? { open_elapsed_ms: Math.max(0, Date.now() - explicit.openStartedAt) }
                : {}),
              host_run_id: hostRunId,
              session_id: identity.sessionId,
              attempt_id: lifecycle?.attemptId,
              recovery_trigger: lifecycle?.trigger,
            }),
          recordDebug: async (name, fields) => {
            if (!telemetry.isLevelEnabled('debug')) return;
            await telemetry.recordDebug(name, {
              trigger: lifecycle?.trigger,
              ...fields,
              host_run_id: hostRunId,
              session_id: identity.sessionId,
              attempt_id: lifecycle?.attemptId,
              recovery_trigger: lifecycle?.trigger,
            });
          },
        };
        const policyOptions = context.options;
        // A launch can supply an old id without going through the explicit resume route.
        const stored =
          explicit.metadata?.exists ??
          ((explicit.resume === true || identity.sessionId === resolved.identity.sessionId) &&
            (await listStoredSessions()).some((entry) => entry.sessionId === identity.sessionId));
        // Every host session, launched, created or reopened, passes here before anything runs or is written.
        if (options.safeMode === true)
          await assertModesLoadInSafeMode(
            platform.sessions,
            stored ? identity.sessionId : undefined,
            explicit.modes ?? policyOptions.modes ?? [],
          );
        const artifactDirectory =
          explicit.metadata !== undefined
            ? explicit.metadata.artifactDirectory
            : stored
              ? (await readSessionFileDirectories(platform.sessions, identity.sessionId, cliHost.path))
                  ?.artifactDirectory
              : explicit.resume === true
                ? undefined
                : await resolveWorkspaceArtifactDirectory(platform.path ?? cliHost.path, {
                    workspaceConfig: createWorkspaceConfigService({
                      path: configPathApi,
                      fs: hostFiles,
                      workspaceRoot: workspace.root,
                      environment: context.environment,
                      homeDirectory,
                    }),
                    workspaceRoot: workspace.root,
                    checkoutRoot: policyOptions.repoRoot,
                    sessionId: identity.sessionId,
                    homeDirectory,
                    fs: hostFiles,
                  });
        const sessionSelection = {
          root: policyOptions.repoRoot,
          preset: policyOptions.preset,
          activeLayers: context.selectedLayers,
          domains: policyOptions.domains,
          profile: context.profile,
          state: { mode: [...(explicit.modes ?? policyOptions.modes ?? [])] },
        };
        // Composed from this session's own root, environment and selection, never from the
        // process, and without the bootstrap: no PO_COMPOSED, no composition claim.
        const sessionEnvironment = context.environment;
        const presetsConfig = await readPresetsConfig(
          hostFiles,
          policyOptions.configRoot ?? policyOptions.repoRoot,
          BACKGROUND_CONTEXT,
          { path: configPathApi, homeDirectory, environment: sessionEnvironment },
        );
        // The prompt-cache namespace keys on this, so publish it before the host reads the state.
        await updateHarnessStateAsync(
          hostFiles,
          {
            compositionFingerprint: resolveExtensionComposition({
              preset: policyOptions.preset,
              layers: [...context.selectedLayers],
              presetsConfig: options.safeMode === true ? fixedPackagesOnly(presetsConfig) : presetsConfig,
              resolvers: createLayerResolvers(policyOptions.configRoot ?? policyOptions.repoRoot, sessionEnvironment),
              tolerateUnsynced: true,
            }).fingerprint,
          },
          sessionEnvironment,
          BACKGROUND_CONTEXT,
          configPathApi,
          { pid: hostProcess.pid, temporaryDirectory },
        );
        const configRoot = policyOptions.configRoot;
        const configHomeDirectory = policyOptions.homeDirectory ?? homeDirectory;
        const admittedPoHome = (policyOptions.environment ?? baseEnvironment).PO_HOME;
        // A named checkout environment (--environment local) also moves the workspace config to .po/<name>.
        const admittedEnvironmentName = (policyOptions.environment ?? baseEnvironment).PO_ENVIRONMENT;
        const configEnvironment = Object.freeze({
          ...(admittedPoHome === undefined ? {} : { PO_HOME: admittedPoHome }),
          ...(admittedEnvironmentName === undefined ? {} : { PO_ENVIRONMENT: admittedEnvironmentName }),
        });
        let currentPresetsConfig = context.presetsConfig;
        return {
          cwd: policyOptions.cwd,
          repoRoot: policyOptions.repoRoot,
          ...(configRoot === undefined ? {} : { configRoot }),
          configHomeDirectory,
          configEnvironment,
          platform,
          resourceIssues,
          sessionId: identity.sessionId,
          workspaceId: workspace.id,
          groupingRoot: workspace.root,
          sessionName: identity.sessionName,
          // A launch snapshot: Settings edits reach the next session. The workspace's own models win.
          modelSettings: await createWorkspaceModelSettings({
            files: hostFiles,
            homeDirectory,
            environment: baseEnvironment,
            workspaceRoot: configRoot ?? policyOptions.repoRoot,
            host: hostModelSettings,
          }).read(),
          ...(explicit.initialFastMode === undefined ? {} : { initialFastMode: explicit.initialFastMode }),
          ...(explicit.initialAgentLocked === undefined ? {} : { initialAgentLocked: explicit.initialAgentLocked }),
          ...(explicit.resume ? { resume: true } : {}),
          ...(identity.parentSessionId === undefined ? {} : { parentSessionId: identity.parentSessionId }),
          ...(identity.sessionProvenance === undefined ? {} : { sessionProvenance: identity.sessionProvenance }),
          ...(identity.workflowStep === undefined ? {} : { workflowStep: identity.workflowStep }),
          ...(identity.interaction === undefined ? {} : { interaction: identity.interaction }),
          ...(identity.startedBy === undefined ? {} : { startedBy: identity.startedBy }),
          launch: workspaceSessionLaunch(
            policyOptions.launch,
            workspaces.list().find((record) => record.id === workspace.id),
            identity.parentSessionId,
          ),
          environment: Object.freeze({ ...context.environment, [PO_SESSION_ARTIFACT_DIR]: artifactDirectory }),
          ...(artifactDirectory === undefined ? {} : { artifactDirectory }),
          selection: sessionSelection,
          ...(context.initialProfileOutcome?.intent.kind === 'named'
            ? { requestedProfile: context.initialProfileOutcome.intent.name }
            : context.initialProfileOutcome?.intent.kind === 'none'
              ? { requestedProfile: null }
              : {}),
          ...(explicit.allowedTools === undefined ? {} : { allowedTools: explicit.allowedTools }),
          selectionOverrides: (['preset', 'domains', 'profile'] as const).filter((axis) => {
            if (axis === 'profile' && context.initialProfileOutcome !== undefined) return true;
            if (explicit.pinned.includes(axis)) return true;
            if (axis !== 'profile' && context.profileSelectionAxes?.includes(axis)) return true;
            const flag = `--${axis}`;
            return (
              identity.sessionId === resolved.identity.sessionId &&
              resolved.args.some((arg) => arg === flag || arg.startsWith(`${flag}=`))
            );
          }),
          inheritedSelection: async () => {
            const environment = { ...baseEnvironment };
            for (const key of [HARNESS_STATE_POINTER, ...Object.values(HARNESS_STATE_KEYS)]) delete environment[key];
            const defaults = await resolveHarnessOptions({
              args: ['--cwd', policyOptions.cwd],
              cwd: policyOptions.cwd,
              environment,
              ...(policyOptions.configRoot === undefined ? {} : { configRoot: policyOptions.configRoot }),
            });
            return {
              preset: defaults.preset,
              domains: defaults.domains,
              profile: defaults.profile,
            };
          },
          resolveOpeningHumanIdentity: async (actor) => servedHost.resolve(PO_HUMAN_IDENTITY_CONTRACT)?.resolve(actor),
          candidates: bundle.entries,
          providerOverrides: (selection) => {
            const current = sessionArtifacts.get(identity.sessionId) ?? pendingSessions.get(identity.sessionId);
            if (!current) return [];
            const selected = current.bundle.packages.flatMap((pkg) =>
              pkg.plugin.providerOverrides && pkg.declaration.owners.some((owner) => isOwnerSelected(owner, selection))
                ? [{ ...pkg, initiallyEligible: true }]
                : [],
            );
            return selectedServerProviderOverrides(selected, sessionEnvironment, notice);
          },
          mcpPlugins: mcpBundle.plugins,
          registerModelProviders: async (runtime) => {
            for (const source of modelSources) {
              try {
                registerSharedModelProviders(runtime, await source());
              } catch (error) {
                notice(`Shared models unavailable: ${errorMessage(error)}`);
              }
            }
          },
          modelDependencies: async (hostOptions) => {
            if (modelGateway) return modelGateway.modelDependencies(hostOptions, resolvePiExtensionSupport());
            const piExtensionSupport = resolvePiExtensionSupport();
            const hostModelRuntime = await sharedHostModelRuntime(piExtensionSupport);
            const dependencies = await createNodeModelDependencies(hostOptions, {
              hostModelRuntime,
              requestedScopes: requestedCodexScopes,
              timingSafeEqual: (left, right) => cliHost.hostCrypto.timingSafeEqual(left, right),
              ...(piExtensionSupport ? { piExtensionSupport } : {}),
              resolvePiExtensionSupport,
            });
            if (!hostModelRuntime || dependencies.modelRuntime !== hostModelRuntime.runtime) return dependencies;
            const shared = hostModelRuntime.runtime;
            return {
              ...dependencies,
              detachProviders: async () => {
                // Keep the existing Pi extension instances. Copy their admitted registrations,
                // not a second preload with another set of listeners and session bindings.
                const detached = await createNodeModelDependencies(
                  { ...hostOptions, piExtensions: false },
                  {
                    requestedScopes: requestedCodexScopes,
                    timingSafeEqual: (left, right) => cliHost.hostCrypto.timingSafeEqual(left, right),
                  },
                );
                for (const name of shared.getRegisteredProviderIds()) {
                  const native = shared.getRegisteredNativeProvider(name);
                  const config = shared.getRegisteredProviderConfig(name);
                  if (native) detached.modelRuntime.registerNativeProvider(native);
                  else if (config) detached.modelRuntime.registerProvider(name, config);
                }
                return detached;
              },
            };
          },
          resolveSelection: async (requested) => {
            const membership =
              sessionArtifacts.get(identity.sessionId)?.reloadingMembership ??
              baseSessionManager.get(identity.sessionId)?.host?.context.selection ??
              sessionSelection;
            const config = await readPresetsConfig(
              hostFiles,
              configRoot ?? policyOptions.repoRoot,
              BACKGROUND_CONTEXT,
              {
                path: configPathApi,
                homeDirectory: configHomeDirectory,
                environment: policyOptions.environment ?? baseEnvironment,
              },
            );
            currentPresetsConfig = config;
            return {
              ...requested,
              activeLayers:
                membership?.preset === requested.preset
                  ? [...membership.activeLayers]
                  : resolveLayers(config, requested.preset),
            };
          },
          extensionSource: (layer, entry) =>
            extensionPackageSource(
              layer,
              entry,
              policyOptions.configRoot ?? policyOptions.repoRoot,
              homeDirectory,
              sessionEnvironment,
            ),
          // A layer the workspace's own presets file declares is one this workspace lets a person turn on.
          extensionLayers: () => {
            const effectiveRoot = policyOptions.configRoot ?? policyOptions.repoRoot;
            const workspaceDirectory = path.join(effectiveRoot, PO_DIR);
            return Object.entries(currentPresetsConfig.layers)
              .filter(
                ([, layer]) => layer.filePath !== undefined && path.dirname(layer.filePath) === workspaceDirectory,
              )
              .map(([name]) => name);
          },
          expectedServiceProviders: (contractName, selection) =>
            bundler.expectedServiceProviders(
              policyOptions.configRoot ?? policyOptions.repoRoot,
              contractName,
              selection,
            ),
          telemetry: sessionTelemetry,
          onNotice: notice,
        };
      };

      const sessionSummaries = createSessionSummaries({
        setSessionSummary: (sessionId, summary) => hub.setSessionSummary?.(sessionId, summary),
        setSessionStatus: (sessionId, input, expiresAt) => hub.setSessionStatus?.(sessionId, input, expiresAt),
        currentSummary: (sessionId) => hub.session(sessionId)?.summary,
        records: () => openSessions.list(),
        saveRecord: (record) => openSessions.add(record),
        patchSummary: (id, summary) => openSessions.patchSummary(id, { summary }),
        notice,
      });
      restoreSessionSummary = (record) => sessionSummaries.restore(record);
      mountSessionApis = async (sessionOptions, host) =>
        serveSessionApis({
          clientDevices,
          publicationCoordinator: {
            onScopeMutation: ({ outcomes: reported }) =>
              publishScopeMutation(
                host.runtime,
                () => sessionServiceRoots.get(host),
                reported,
                async (fresh) => {
                  // Dependency withdrawal stops dispatch but can leave an admitted recipe waiting.
                  // Explicit uninstalls have no such recipe and must not be resurrected.
                  const scope = sessionServiceRoots.get(host);
                  const outcomes = fresh.map((item) => {
                    if (item.status !== 'withdrawn') return item;
                    const current = scope?.outcomes([item.packageName])[0];
                    return current?.status === 'pending_initial' ? current : item;
                  });
                  const id = sessionOptions.sessionId;
                  const artifacts = sessionArtifacts.get(id);
                  if (!artifacts || baseSessionManager.get(id) !== host) return;
                  const generationChanged = outcomes.some(
                    (item) => artifacts.applied?.get(item.packageName)?.generation !== item.generation,
                  );
                  const accounting = createPackageReloadCheck();
                  accounting.commit(id, identities(artifacts.bundle.entries));
                  const names = new Set(outcomes.map((outcome) => outcome.packageName));
                  const retained = outcomes.flatMap((item) => {
                    const { packageName } = item;
                    if (item.status === 'pending_initial') {
                      const candidate = artifacts.bundle.packages.find(
                        (pkg) => pkg.declaration.packageName === packageName,
                      );
                      const entry = artifacts.bundle.entries.find((entry) => entry.packageName === packageName);
                      // Admission may copy the declaration. Match the pinned import, not just the name:
                      // the retained alternate can still be the preceding probation build.
                      const desired = item.pendingDesired.candidate;
                      if (
                        candidate &&
                        entry &&
                        (candidate.declaration === desired || ('url' in desired && desired.url === entry.url))
                      )
                        return [{ candidate, entry }];
                    }
                    const alternate = artifacts.retained.get(packageName);
                    return alternate ? [alternate] : [];
                  });
                  const bundle = applySessionOutcomes(
                    artifacts,
                    {
                      entries: retained.map(({ entry }) => entry),
                      packages: retained.map(({ candidate }) => candidate),
                    },
                    outcomes,
                    names,
                  );
                  const change = accounting.diff(id, identities(bundle.entries));
                  if (!change.changed.length && !change.removed.length && !generationChanged) return;
                  const installed = sessionServiceRoots
                    .get(host)
                    ?.loadedPackages()
                    .map(({ packageName }) => packageName);
                  if (installed) await host.reloadPackages?.(bundle.entries, installed, undefined);
                  idleRestart.supersede(change.superseded);
                },
              ),
          },
          // Workspace and host contracts reach the session's packages as native services.
          parentScope: await hub.sessionParentScope(sessionOptions.workspaceId),
          sessionId: sessionOptions.sessionId,
          ...(sessionOptions.startedBy === undefined ? {} : { startedBy: sessionOptions.startedBy }),
          platform,
          cwd: sessionOptions.cwd,
          environment: sessionOptions.environment,
          ...(sessionOptions.artifactDirectory === undefined
            ? {}
            : { artifactDirectory: sessionOptions.artifactDirectory }),
          directEvents: hub.directEvents,
          requestApi: (...args) => hub.requestApi(...args),
          publishActivity: (activity, source) => hub.setSessionActivity?.(sessionOptions.sessionId, activity, source),
          publishWorkflows: (runs) => hub.setSessionWorkflows?.(sessionOptions.sessionId, runs),
          publishAsks: (count, source) => hub.setSessionPendingAsks?.(sessionOptions.sessionId, count, source),
          publishVoicePresence: (presence) => hub.setSessionVoicePresence?.(sessionOptions.sessionId, presence),
          publishSummary: (summary) => sessionSummaries.publish(sessionOptions.sessionId, summary),
          publishStatus: (input) => sessionSummaries.publishStatus(sessionOptions.sessionId, input),
          coordination: {
            reserveRemoteStart: async (request) => {
              if (!coordinators?.reserveRemoteStart) throw new Error('Coordinators are not ready.');
              return coordinators.reserveRemoteStart(sessionOptions.sessionId, request);
            },
            startSession: (request) => {
              if (coordinators === undefined) return Promise.reject(new Error('Coordinators are not ready.'));
              return coordinators.startSession(sessionOptions.sessionId, request);
            },
            setDecisionBoundary: async (request) => {
              const live = hub.session(sessionOptions.sessionId);
              if (live === undefined || live.parentSessionId !== undefined) {
                throw new Error('Only a live main foreground coordinator session can update its decision boundary.');
              }
              if (live.sessionProvenance !== COORDINATOR_SESSION_PROVENANCE || live.workspaceId === undefined) {
                throw new Error(
                  'Only the live foreground incumbent coordinator of a workspace can update its decision boundary.',
                );
              }
              const targetWorkspaceId = live.workspaceId;
              const liveIncumbents = hub
                .snapshot()
                .filter(
                  (session) =>
                    session.workspaceId === targetWorkspaceId &&
                    session.sessionProvenance === COORDINATOR_SESSION_PROVENANCE &&
                    session.parentSessionId === undefined,
                );
              if (liveIncumbents.length !== 1 || liveIncumbents[0]!.id !== sessionOptions.sessionId) {
                throw new Error(
                  'Only the unique live foreground incumbent coordinator can update this workspace boundary.',
                );
              }
              return await workspaces.withLock(async (tx) => {
                const previous = lockedWorkspaceRecords;
                lockedWorkspaceRecords = tx.latest;
                try {
                  const result = await tx.setDecisionBoundary(
                    targetWorkspaceId,
                    request.decisionBoundary,
                    { kind: 'member', sessionId: sessionOptions.sessionId },
                    request.expectedRevision,
                  );
                  lockedWorkspaceRecords = tx.latest;
                  if (!result.ok) {
                    if (result.reason === 'stale') {
                      throw new Error(
                        `Decision boundary revision is stale (current revision is ${result.currentRevision ?? 0}). Refresh via Brain and retry.`,
                      );
                    }
                    throw new Error('Workspace not found.');
                  }
                  refreshWorkspaces();
                  hub.bumpRevision?.(WORKSPACE_COORDINATION_REVISION);
                  return {
                    workspaceId: result.record.id,
                    decisionBoundary: result.record.decisionBoundary ?? null,
                    decisionBoundaryRevision: result.record.decisionBoundaryRevision ?? 0,
                    ...(result.record.decisionBoundaryAuthor === undefined
                      ? {}
                      : { decisionBoundaryAuthor: result.record.decisionBoundaryAuthor }),
                  };
                } finally {
                  lockedWorkspaceRecords = previous;
                }
              });
            },
          },
          shareRegisteredFile: (file) =>
            remoteRuntime === undefined
              ? Promise.reject(new Error(PO_SHARE_FILE_REMOTE_OFF_MESSAGE))
              : remoteRuntime.fileShares.mintRegistered(sessionOptions.sessionId, file),
          // Read per call: shares follow the remote runtime's current tunnel.
          shareFile: (filePath, label) =>
            remoteRuntime === undefined
              ? Promise.reject(new Error(PO_SHARE_FILE_REMOTE_OFF_MESSAGE))
              : remoteRuntime.fileShares.mint({
                  sessionId: sessionOptions.sessionId,
                  cwd: sessionOptions.cwd,
                  path: filePath,
                  label,
                }),
          ...(computerUse === undefined
            ? {}
            : {
                computerUse: {
                  get available() {
                    return computerUse.available;
                  },
                  get enabled() {
                    return computerUse.enabled === true;
                  },
                  get policy() {
                    return computerUse.policy;
                  },
                  subscribePolicy: computerUse.subscribePolicy?.bind(computerUse, sessionOptions.sessionId),
                  subscribeFrames: computerUse.subscribeFrames?.bind(computerUse, sessionOptions.sessionId),
                  subscribeControlEvents: computerUse.subscribeControlEvents?.bind(
                    computerUse,
                    sessionOptions.sessionId,
                  ),
                  authorize: (headers: Headers) =>
                    computerUse.authorizeSession?.(sessionOptions.sessionId, headers) === true ||
                    computerUse.authorize?.(headers) === true,
                  authorizeRecording: (headers: Headers) =>
                    computerUse.authorizeRecording?.(sessionOptions.sessionId, headers) === true,
                  authorizeActivation: (headers: Headers) => computerUse.authorizeActivation?.(headers) === true,
                  claim: (headers?: Headers) => computerUse.claimSession?.(sessionOptions.sessionId, headers),
                  claimApproved: (approvalId: string) =>
                    computerUse.claimApproved?.(sessionOptions.sessionId, approvalId),
                  releaseApproved: (approvalId: string) =>
                    computerUse.releaseApproved?.(sessionOptions.sessionId, approvalId),
                  claimFast: computerUse.claimFast?.bind(computerUse, sessionOptions.sessionId),
                  releaseFast: computerUse.releaseFast?.bind(computerUse, sessionOptions.sessionId),
                  approvalClaim: () => computerUse.approvalOf?.(sessionOptions.sessionId),
                  targets: (signal?: AbortSignal) =>
                    computerUse.request(
                      {
                        sessionId: sessionOptions.sessionId,
                        cwd: sessionOptions.cwd,
                      },
                      {
                        operation: 'targets',
                        signal,
                      },
                    ),
                  verifyWindow: async (
                    grantId: string,
                    bounds: Parameters<LiveDesktopGrantContext['verifyWindow']>[0],
                    signal: AbortSignal,
                  ) => {
                    const { left, top, width, height, pid } = bounds;
                    const id = await computerUse.request(
                      { sessionId: sessionOptions.sessionId, cwd: sessionOptions.cwd },
                      {
                        operation: 'verify_window',
                        payload: { grantId, bounds: { left, top, width, height, pid } },
                        signal,
                      },
                    );
                    return !signal.aborted &&
                      typeof id === 'number' &&
                      Number.isSafeInteger(id) &&
                      id > 0 &&
                      id <= 0xffffffff
                      ? id
                      : undefined;
                  },
                  fetchRecording: (artifactId: string, range: string) =>
                    computerUse.readRecording?.(
                      {
                        sessionId: sessionOptions.sessionId,
                        cwd: sessionOptions.cwd,
                      },
                      artifactId,
                      range,
                    ) ?? Promise.resolve(Response.json({ error: 'Not found.' }, { status: 404 })),
                  subscribe: (listener: () => void) =>
                    computerUse.subscribe?.(listener, sessionOptions.sessionId) ?? (() => undefined),
                },
              }),
          hubToken: token,
          sessionService: hub.sessionService,
          sessionProfile: () => hub.appliedProfileState?.(sessionOptions.sessionId)?.appliedProfile?.name ?? null,
          mediaArbitration,
          executionBudget,
          peerAgents,
          pluginRegistry: hub.pluginRegistry,
          apis: [],
          packages: pendingSessions.get(sessionOptions.sessionId)?.bundle.packages ?? [],
          workspaceId: sessionOptions.workspaceId,
          ...(workspaces.list().find((entry) => entry.id === sessionOptions.workspaceId)?.kind === 'session'
            ? { workspaceKind: 'session' as const }
            : {}),
          clientPlugins: clientInventoryFor({
            scope: 'session',
            sessionId: sessionOptions.sessionId,
          }),
          // The checkout, which MCP authorizes against; sessionContext carries both roots.
          workspaceRoot: sessionOptions.repoRoot,
          ...(host.sessionContext === undefined ? {} : { sessionContext: host.sessionContext }),
          homeDirectory,
          mountChannel: (channel) => {
            const dispose = hub.registerChannel(channel, {
              scope: 'session',
              sessionId: sessionOptions.sessionId,
            });
            return { mounted: true, dispose };
          },
          preparePackages: async (scope) => {
            const participation = sessionParticipation(host.runtime);
            if (participation) {
              await scope.bind(APPROVAL_PARTICIPATION_CONTRACT, {
                ...participation.controller,
                bindDecision: participation.bindDecision,
                canResume: ({ decidedBy, ownerOnly }) => {
                  if (decidedBy === 'host:owner') return true;
                  if (ownerOnly || !decidedBy?.startsWith('member:')) return false;
                  const [issuer, subject, extra] = decidedBy.slice('member:'.length).split('\0');
                  if (!issuer || !subject || extra !== undefined) return false;
                  // Use the same live ancestry and session grants as socket admission.
                  let id = sessionOptions.sessionId;
                  for (let depth = 0; depth <= 8; depth++) {
                    const record = hub.session(id) ?? allDormant().find((entry) => entry.sessionId === id);
                    if (!record) return false;
                    if (record.parentSessionId !== undefined) {
                      id = record.parentSessionId;
                      continue;
                    }
                    const starter = record.startedBy;
                    if (!starter?.org) return false;
                    const access = createSessionAccess({
                      teamMode: teamHost.teamMode,
                      member: teamHost.teamMember,
                      starter: () => starter,
                      share: (source) => allDormant().find((entry) => entry.sessionId === source)?.share,
                    });
                    return access.permits({ kind: 'member', issuer, subject, org: starter.org }, id, 'interact');
                  }
                  return false;
                },
              });
            }
            await scope.bind(
              PO_SAVED_CONFIG_CONTRACT,
              createAdmittedConfigSources(
                platform.env(sessionOptions.cwd),
                sessionOptions,
                homeDirectory,
                configPathApi,
              ),
            );
            const outcome = pendingSessions.get(sessionOptions.sessionId)?.initialProfileOutcome;
            if (outcome !== undefined) await scope.bind(PROFILE_INITIAL_OUTCOME_CONTRACT, outcome);
            const placement = pendingSessions.get(sessionOptions.sessionId)?.placement;
            if (placement) await scope.bind(PO_REMOTE_EXECUTION_CONTRACT, placement.execution);
            const intelligenceSessionGeneration = globalThis.crypto.randomUUID();
            await scope.bind(
              PO_INTELLIGENCE_AUTHORITY_CONTRACT,
              createHostIntelligenceAuthorityService({
                sessionId: sessionOptions.sessionId,
                sessionGeneration: intelligenceSessionGeneration,
                isCurrent: () =>
                  !shuttingDown &&
                  baseSessionManager.get(sessionOptions.sessionId) === host &&
                  hub.session(sessionOptions.sessionId)?.workspaceId ===
                    hostRecord(sessionOptions.sessionId)?.workspaceId,
                // Remote access also runs on personal Node hosts. Only a mounted runtime can
                // identify a personal host (team() === undefined); 'loading' is not personal.
                environmentKind: () => {
                  const record = hostRecord(sessionOptions.sessionId);
                  return !sandboxIdentity &&
                    remoteRuntime &&
                    remoteRuntime.team() === undefined &&
                    record &&
                    !record.startedBy &&
                    !record.parentSessionId &&
                    !record.share
                    ? 'local'
                    : 'hosted';
                },
                localOwner: () => ({ issuer: 'local', subject: 'owner', identityKind: 'local-owner' }),
                sessionRecord: () => {
                  const record = hostRecord(sessionOptions.sessionId);
                  if (record === undefined) return undefined;
                  // Trust boundary: OpenSessionRecord, sessionOptions, and hub.session carry no verified
                  // parentSpaceId, and po-space keeps personalPartitions disabled ({ enabled: false }).
                  // Do not fabricate parentSpaceId or prime personalPartitionResolver until a verified
                  // host source and approved storage policy exist.
                  return {
                    sessionId: record.sessionId,
                    workspaceId: record.workspaceId,
                    parentSessionId: record.parentSessionId,
                    sessionProvenance: record.sessionProvenance,
                    startedBy: record.startedBy,
                    share: record.share,
                    trustedAssistant: record.bot !== undefined,
                  };
                },
                records: currentWorkspaceRecords,
                allowsWorkspace: (workspaceId) =>
                  hub.workspaces().some((w) => w.id === workspaceId && w.available !== false && !w.sandbox),
                sessionAudience: (session) =>
                  hasSharedSessionAudience(
                    session.sessionId,
                    (id) => hostRecord(id) ?? allDormant().find((entry) => entry.sessionId === id),
                  )
                    ? 'shared'
                    : 'private',
                seatBinding: (session) =>
                  resolveHostCoordinatorSeatBinding({
                    session,
                    liveSession: hub.session(session.sessionId),
                    liveSessions: hub.snapshot(),
                    hubWorkspaces: hub.workspaces(),
                    records: currentWorkspaceRecords(),
                    coordinatorProvenance: COORDINATOR_SESSION_PROVENANCE,
                  }),
                personalPartition: (session, principal) =>
                  personalPartitionResolver.getVerifiedPartition(session, principal, intelligenceSessionGeneration),
                permittedDestinations: (session, target) => {
                  const record = hostRecord(session.sessionId);
                  const live = hub.session(session.sessionId);
                  const selfWakeAuthorized =
                    record !== undefined &&
                    !incompatibleSessions.has(session.sessionId) &&
                    !pausedProfileSessions.has(session.sessionId) &&
                    record.bot !== undefined &&
                    live?.bot !== undefined &&
                    live.id === session.sessionId &&
                    live.workspaceId === session.workspaceId &&
                    (live.botRevision ?? 0) === (record.botRevision ?? 0);
                  return deriveHostSelfOnlyDestinations({
                    ...target,
                    selfWakeAuthorized,
                  });
                },
              }),
            );
            if (
              sandboxIdentity === undefined &&
              sessionOptions.startedBy === undefined &&
              sessionOptions.parentSessionId === undefined
            ) {
              await scope.bind(
                PO_SESSION_ADMIN_CONTRACT,
                createSessionAdminHost({
                  isAuthorized: () => {
                    if (shuttingDown || sandboxIdentity !== undefined) return false;
                    if (baseSessionManager.get(sessionOptions.sessionId) !== host) return false;
                    const record = hostRecord(sessionOptions.sessionId);
                    const live = hub.session(sessionOptions.sessionId);
                    if (!record || !live) return false;
                    if (record.startedBy !== undefined || record.parentSessionId !== undefined) return false;
                    return live.workspaceId === record.workspaceId;
                  },
                  currentWorkspaceId: () => hub.session(sessionOptions.sessionId)?.workspaceId,
                  workspaces: () => hub.workspaces(),
                  resolveProfile: async (workspace, requestedProfile) => {
                    const parent = await hub.sessionParentScope(workspace.id);
                    const wsRecord = workspaces.list().find((entry) => entry.id === workspace.id);
                    const profileScope = sessionProfileScope({
                      workspaceId: workspace.id,
                      workspaceKind: wsRecord?.kind === 'session' ? 'session' : undefined,
                    });
                    const sources = readProfileSources(parent, profileScope);
                    const catalog = await loadProfileCatalogAsync(
                      hostFiles,
                      workspace.root,
                      withAbortSignal(signal, BACKGROUND_CONTEXT),
                      homeDirectory,
                      baseEnvironment,
                      configPathApi,
                    );
                    const outcome = await resolveInitialProfile(catalog.profiles, sources, {
                      invocation,
                      intent:
                        requestedProfile === undefined
                          ? { kind: 'unspecified' }
                          : { kind: 'named', name: requestedProfile },
                      scope: profileScope,
                      signal,
                    });
                    let resolvedName: string | undefined;
                    if (requestedProfile !== undefined) {
                      if (outcome.resolvedProfile !== requestedProfile) {
                        throw new Error(`Profile '${requestedProfile}' is unavailable.`);
                      }
                      resolvedName = outcome.resolvedProfile;
                    } else if (outcome.warning !== undefined) {
                      throw new Error(
                        `Default profile for workspace '${workspace.name ?? workspace.id}' could not be resolved (${outcome.warning.code}). Specify profile explicitly.`,
                      );
                    } else if (outcome.resolvedProfile !== undefined) {
                      resolvedName = outcome.resolvedProfile;
                    } else if (catalog.defaultProfile !== undefined) {
                      const available = mergeProfiles(catalog.profiles, sources).some(
                        (entry) => entry.name === catalog.defaultProfile,
                      );
                      if (!available) {
                        throw new Error(
                          `Default profile '${catalog.defaultProfile}' for workspace '${workspace.name ?? workspace.id}' is unavailable. Specify profile explicitly.`,
                        );
                      }
                      resolvedName = catalog.defaultProfile;
                    }
                    if (resolvedName === undefined) return {};
                    const definition = mergeProfiles(catalog.profiles, sources).find(
                      (entry) => entry.name === resolvedName,
                    );
                    const profileFingerprint = serializeProfileFingerprint(definition);
                    return {
                      profile: resolvedName,
                      ...(profileFingerprint === undefined ? {} : { profileFingerprint }),
                    };
                  },
                  createSession: (request) => hub.sessionService.create(request),
                  markAssistant: async (targetSessionId) => {
                    const runtime = hub.runtime(targetSessionId);
                    if (!runtime) return false;
                    const result = await runtime.setAssistant({ bot: {}, expectedRevision: 0 });
                    if (result?.ok !== true) return false;
                    return hub.session(targetSessionId)?.bot !== undefined;
                  },
                  promptSession: async (targetSessionId, promptText) => {
                    if (hub.sessionService.prompt === undefined) {
                      throw new Error('This host cannot prompt sessions.');
                    }
                    await hub.sessionService.prompt(targetSessionId, promptText);
                  },
                  sessions: () =>
                    hub
                      .snapshot()
                      .filter(
                        (session) =>
                          session.id !== sessionOptions.sessionId &&
                          session.startedBy === undefined &&
                          session.parentSessionId === undefined,
                      ),
                  requestDomains: (sessionId, request) =>
                    hub.requestApi({ scope: 'session', sessionId }, 'domains', request),
                  sha256: (bytes) => {
                    const digest = cliHost.hostCrypto.sha256Sync?.(bytes);
                    if (!digest) throw new Error('SHA-256 is unavailable.');
                    return digest;
                  },
                }),
              );
            }
            sessionServiceRoots.set(host, scope);
            const resumeReload = () => {
              if (deferredReloads.has(host) && !workHoldsReload(host)) {
                deferredReloads.delete(host);
                retryWatchedReload();
              }
            };
            // Bridge the imperative session lifetime once. Effect closes listeners in reverse order,
            // including when package preparation fails after only some registrations succeed.
            const subscriptions = Scope.makeUnsafe();
            scope.own(() => hostRuntime.runPromise(Scope.close(subscriptions, Exit.void)));
            const stopBackground = scope.on(PO_BACKGROUND_WORK_CHANGED_EVENT, resumeReload);
            hostRuntime.runSync(Scope.addFinalizer(subscriptions, Effect.sync(stopBackground)));
            hostRuntime.runSync(
              Scope.addFinalizer(
                subscriptions,
                Effect.sync(() => {
                  personalPartitionResolver.clearSession(sessionOptions.sessionId);
                  if (deferredReloads.delete(host)) retryWatchedReload();
                }),
              ),
            );
            const stopSettings = settingsRefresh.follow(
              scope,
              (apply) => runWithToolBoundaryOwnership(host.runtime, () => hub.withWatcherPermit(apply)),
              async (root) => {
                // A malformed config.yaml keeps the old settings, not the old instructions.
                await host.refreshProjectContext?.();
                return readAdmittedPoConfig(
                  platform.env(sessionOptions.cwd),
                  sessionOptions,
                  root,
                  BACKGROUND_CONTEXT,
                  configPathApi,
                );
              },
              () => hub.session(sessionOptions.sessionId)?.workspaceId,
            );
            hostRuntime.runSync(Scope.addFinalizer(subscriptions, Effect.sync(stopSettings)));
            await host.preparePackages(scope);
          },
          quiesceSession: host.quiesce,
          activatePackages: async (packages) => {
            const { sessionId } = sessionOptions;
            const attempt = hub.lifecycle.opening(sessionId);
            attempt?.signal.throwIfAborted();
            if (attempt !== undefined && pendingSessions.get(sessionId)?.initialProfileOutcome?.required)
              hub.lifecycle.transition(sessionId, attempt.id, 'waiting_provider');
            await host.activatePackages(packages);
            attempt?.signal.throwIfAborted();
          },
          dispatchSession: host,
          telemetry,
          onNotice: notice,
        });

      requestSessionApi = async (scope, request) => {
        // A container session's panels call the container's own HTTP API, with its token.
        if (router?.mirror(scope.sessionId) !== undefined) return router.requestSessionApi(scope, request);
        const session = hub.session(scope.sessionId);
        const artifacts = sessionArtifacts.get(scope.sessionId);
        if (session === undefined || session.cwd !== scope.cwd || artifacts === undefined)
          return Response.json({ error: 'Session not found.' }, { status: 404 });
        if (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u.test(request.basePath))
          return Response.json({ error: 'Invalid session API base path.' }, { status: 400 });
        if (!request.path.startsWith('/') || request.path.startsWith('//') || request.path.includes('#'))
          return Response.json({ error: 'Invalid session API path.' }, { status: 400 });
        const body = request.body === null || request.body === undefined ? undefined : request.body;
        return artifacts.apis.request(
          new Request(`http://po.local/api/plugins/${request.basePath}${request.path}`, {
            method: request.method,
            headers: request.headers,
            ...(body === undefined ? {} : { body }),
            ...(request.signal === undefined ? {} : { signal: request.signal }),
          }),
          undefined,
          { voiceAuthority: request.voiceAuthority, resolveMediaRegistration: request.resolveMediaRegistration },
        );
      };

      // An unclean boot restores recorded identities, never an extra random launch session.
      if (!options.noSession && recycled === undefined) {
        const initialOptions = await resolveHarnessOptions({
          args: resolved.args,
          cwd: baseCwd,
          environment: baseEnvironment,
        });
        const initialWorkspace = await admitWorkspace(initialOptions.repoRoot);
        launchWorkspaceId = initialWorkspace.id;
        // A sandboxed folder's launch session runs in its sandbox; nothing below may run on the host.
        if (initialWorkspace.sandbox !== undefined) {
          if (router === undefined) throw new Error(SANDBOX_UNREACHABLE);
          // The model, thinking level and selection the launch arguments ask for go with it.
          await router.openSession(initialWorkspace.id, {
            cwd: baseCwd,
            name: resolved.identity.sessionName,
            signal,
            ...launchSessionRequest(resolved.args, initialOptions),
          });
        } else if (
          !options.contained &&
          options.sessionId === undefined &&
          !options.launchArgs.includes('--session-id') &&
          resolved.args.length === 0
        ) {
          // Only a fresh host-generated identity. Publish a normal saved session before listen so
          // authorized browsing and first submit use the existing transcript and revival paths.
          const { sessionId, sessionName: name } = resolved.identity;
          const execution = {
            cwd: initialOptions.cwd,
            repoRoot: initialOptions.repoRoot,
            workspaceId: initialWorkspace.id,
            groupingRoot: initialWorkspace.root,
          };
          const artifactDirectory = await resolveWorkspaceArtifactDirectory(platform.path ?? cliHost.path, {
            workspaceConfig: createWorkspaceConfigService({
              path: configPathApi,
              fs: hostFiles,
              workspaceRoot: initialWorkspace.root,
              environment: baseEnvironment,
              homeDirectory,
            }),
            workspaceRoot: initialWorkspace.root,
            checkoutRoot: initialOptions.repoRoot,
            sessionId,
            homeDirectory,
            fs: hostFiles,
          });
          const files = {
            agentDirectory: piAgentDirectory(baseEnvironment, homeDirectory, cliHost.path),
            artifactDirectory,
          };
          const writer = await platform.sessions.open({ sessionId }, BACKGROUND_CONTEXT);
          try {
            // Storage initializes identity. Create (never replace) its ownership metadata without a harness.
            const { kind, version } = SessionMetadataDoc.definition;
            const value = {
              ...SessionMetadataDoc.definition.initial(),
              name,
              workspaceRoot: execution.repoRoot,
              execution: JSON.stringify({ ...execution, files }),
            };
            await writer.assertWritable();
            const result = await writer.storage.commit(
              [
                [
                  {
                    type: 'document.create',
                    record: { id: await writer.storage.mintId(), kind, scope: { kind: 'session' } },
                    content: { kind: 'base', version, value },
                  },
                ],
              ],
              () => {},
              BACKGROUND_CONTEXT,
            );
            if (result.kind === 'refused') throw result.refused;
          } finally {
            await writer.release(BACKGROUND_CONTEXT);
          }
          if (!(await openSessions.add({ sessionId, name, ...execution, createdAt: new Date().toISOString() })))
            throw new Error('The new session could not be durably recorded.');
        } else {
          harnessContext = await prepareSessionHarness(
            initialOptions,
            initialWorkspace,
            signal,
            undefined,
            // A launch that reuses a stored session id restores its saved selection instead.
            (await listStoredSessions()).some((entry) => entry.sessionId === resolved.identity.sessionId)
              ? undefined
              : { args: resolved.args, cwd: baseCwd, environment: baseEnvironment },
          );
          const activeHarnessContext = harnessContext;
          try {
            const loadBundle = () =>
              loadComposition(activeHarnessContext.options.repoRoot, 'session', {
                root: activeHarnessContext.options.repoRoot,
                preset: activeHarnessContext.options.preset,
                activeLayers: activeHarnessContext.selectedLayers,
              });
            const initialBundle = await loadBundle();
            const initialMcpBundle = await loadSessionMcp(harnessContext.options.repoRoot, {
              preset: harnessContext.options.preset,
              activeLayers: harnessContext.selectedLayers,
            });
            pendingSessions.set(resolved.identity.sessionId, {
              cleanup: () => activeHarnessContext.cleanup(),
              bundle: initialBundle,
              mcpBundle: initialMcpBundle,
              compositionRoot: activeHarnessContext.options.repoRoot,
              initialProfileOutcome: activeHarnessContext.initialProfileOutcome,
            });
            const created = await hub.create(
              await sessionHostOptions(
                harnessContext,
                initialBundle,
                initialMcpBundle,
                resolved.identity,
                initialWorkspace,
              ),
            );
            await recordLiveSession(created, harnessContext.options.repoRoot, initialWorkspace.root);
          } catch (error) {
            pendingSessions.delete(resolved.identity.sessionId);
            await activeHarnessContext.cleanup().catch((cleanupError: unknown) => notice(String(cleanupError)));
            throw asError(error);
          }
          await runBoundedShutdownStep('initial composition telemetry flush', () => harnessTelemetry.flush(), notice);
        }
      }

      const reservedOpens = new Map<string, Promise<PoHubSessionScope>>();
      /** Validates that explicit-ID workflow context came through the dormant step reopen path. */
      const reopeningSteps = new Set<string>();
      const startOpen: typeof openSession = async (
        request,
        sessionId,
        groupingWorkspaceId,
        restore = false,
        joinedAttempt,
        assertCommit,
        manualRestore,
        freshPlacementId,
      ) => {
        const roleAssistant = typeof restore === 'boolean' ? undefined : restore;
        request.signal?.throwIfAborted();
        const parent =
          request.parentSessionId === undefined
            ? undefined
            : (hub.session(request.parentSessionId) ??
              [...openSessions.list(), ...(router?.dormant() ?? [])].find(
                (record) => record.sessionId === request.parentSessionId,
              ));
        if (
          request.requiredParentWorkspaceId !== undefined &&
          (request.workspaceId !== undefined || parent?.workspaceId !== request.requiredParentWorkspaceId)
        )
          throw new PoHubParentUnavailableError();
        // A child cannot elevate an unattended parent, including across the sandbox boundary.
        if (parent?.interaction === 'unattended') request = { ...request, interaction: 'unattended' };
        // A known parent's person always wins. Packages cannot name one (the hub strips it), so an unknown
        // parent (a host session seen from its sandbox) keeps the starter the host sent.
        if (parent !== undefined) {
          const { startedBy: _requested, ...rest } = request;
          request = parent.startedBy === undefined ? rest : { ...rest, startedBy: parent.startedBy };
        }
        // A sandboxed workspace's sessions run in its sandbox: the host prepares nothing and records nothing.
        // Reuse the same owner for fair admission, even across multiple checkouts of one workspace.
        const inheritedWorkspaceId = groupingWorkspaceId ?? parent?.workspaceId;
        const records = workspaces.list();
        const owner = inheritedWorkspaceId ?? (await checkoutWorkspaceId(records, request.cwd));
        const sandboxed = records.find((record) => record.id === owner && record.sandbox !== undefined)?.id;
        if (freshPlacementId && (sandboxed || hostRecord(freshPlacementId) || hub.session(freshPlacementId)))
          throw new Error('Placement unavailable.');
        if (sandboxed !== undefined) {
          if (router === undefined) throw new Error(SANDBOX_UNREACHABLE);
          assertCommit?.();
          return router.openSession(sandboxed, request, sessionId);
        }
        // A workflow wakes its own dormant step session under its id, with the fresh creation-only context.
        const { reopenSessionId, ...unopened } = request;
        if (reopenSessionId !== undefined) {
          request = unopened;
          const record = openSessions.get(reopenSessionId);
          if (
            request.workflowContext === undefined ||
            sessionId !== undefined ||
            request.reservationId !== undefined ||
            record === undefined ||
            hub.session(reopenSessionId) !== undefined ||
            sessionManager.get(reopenSessionId) !== undefined ||
            hub.lifecycle.opening(reopenSessionId) !== undefined ||
            record.parentSessionId !== request.parentSessionId ||
            record.sessionProvenance !== WORKFLOW_STEP_SESSION_PROVENANCE ||
            path.resolve(record.cwd) !== path.resolve(request.cwd)
          )
            throw new Error('Only a dormant step session of this workflow session can be reopened.');
          reopeningSteps.add(reopenSessionId);
          try {
            const scope = await openSession(request, record.sessionId, record.workspaceId, true);
            restoreSessionSummary(record);
            return scope;
          } finally {
            reopeningSteps.delete(reopenSessionId);
          }
        }
        if (
          request.workflowContext !== undefined &&
          (request.reservationId !== undefined ||
            (sessionId !== undefined && !reopeningSteps.has(sessionId)) ||
            request.parentSessionId !== request.workflowContext.run.ownerSessionId ||
            request.sessionProvenance !== WORKFLOW_STEP_SESSION_PROVENANCE)
        ) {
          throw new Error('Workflow context requires a new, unreserved step session owned by its workflow session.');
        }
        if (request.reservationId !== undefined) {
          if (!request.parentSessionId || !cockpit) throw new Error('A reserved session requires its owning parent.');
          const prepared = await reservations().prepare(request.reservationId, request.parentSessionId, request.cwd);
          if (sessionId !== undefined && sessionId !== prepared.sessionId)
            throw new Error('Reserved session identity cannot change.');
          sessionId = prepared.sessionId;
          const existing = hub.session(sessionId);
          if (existing) {
            if (existing.cwd !== prepared.cwd || existing.parentSessionId !== request.parentSessionId)
              throw new Error('Reserved session target does not match.');
            return {
              sessionId,
              cwd: existing.cwd,
              workspaceId: existing.workspaceId,
            };
          }
          if (openSessions.list().some((record) => record.sessionId === sessionId))
            throw new Error('Resume the recorded session instead of recreating it.');
          const pending = reservedOpens.get(sessionId);
          if (pending) return pending;
          request = { ...request, cwd: prepared.cwd };
        }
        const identity = {
          sessionId: sessionId ?? freshPlacementId ?? globalThis.crypto.randomUUID(),
          sessionName: request.name,
          parentSessionId: request.parentSessionId,
          sessionProvenance: request.sessionProvenance,
          workflowStep: request.workflowStep,
          interaction: request.interaction,
          startedBy: request.startedBy,
        };
        const explicit = sessionSelectionArgs(request);
        const openStartedAt = Date.now();
        const sessionGeneration = ++sessionOpenGeneration;
        let preHostDurationMs = 0;
        let bundleReused: boolean | undefined;
        let bundleLoadDurationMs = 0;
        let combinedLoadDurationMs = 0;
        let mcpLoadDurationMs = 0;
        let hubCreateDurationMs = 0;
        let postOpenReconcileDurationMs = 0;
        const attempt = hub.lifecycle.begin(
          identity.sessionId,
          sessionId === undefined || request.reservationId !== undefined ? 'create' : 'wake',
          joinedAttempt,
        );
        request = {
          ...request,
          signal: AbortSignal.any(request.signal ? [request.signal, attempt.signal] : [attempt.signal]),
        };
        const trigger = hub.lifecycle.snapshot(identity.sessionId)?.trigger ?? 'create';
        const correlation = { session_id: identity.sessionId, attempt_id: attempt.id, trigger };
        const wakePhase = (phase: string, durationMs?: number, outcome?: string) => {
          const elapsed = Math.max(0, Date.now() - openStartedAt);
          observe(
            Promise.resolve().then(() =>
              telemetry.recordEvent('po_server.session_wake', {
                host_run_id: hostRunId,
                ...correlation,
                phase,
                open_elapsed_ms: elapsed,
                duration_ms: durationMs ?? elapsed,
                outcome,
              }),
            ),
          );
        };
        let retireOpening: (() => void) | undefined;
        let permitStart = Date.now();
        let permitAcquired = false;
        const prepareAndCreate = async (checkPublication?: () => void): Promise<PoHubSessionScope> => {
          permitAcquired = true;
          reportRecovery({
            ...correlation,
            phase: 'creation_permit',
            outcome: 'success',
            duration_ms: Date.now() - permitStart,
          });
          checkPublication?.();
          // Snapshot only for creation. Explicit-ID resumes retain their own durable Fast state.
          const parent =
            request.parentSessionId !== undefined && (sessionId === undefined || request.reservationId !== undefined)
              ? sessionManager.get(request.parentSessionId)
              : undefined;
          let initialFastMode: boolean | undefined;
          if (parent !== undefined) {
            const state = await parent.runtime.readState();
            if (typeof state.fastMode !== 'boolean') throw new Error('Parent Fast mode must be a boolean.');
            initialFastMode = state.fastMode;
          }
          // Validates the id; a child carries no launch arguments of its own.
          resolveSessionIdentity([], identity);
          const childEnvironment = {
            ...baseEnvironment,
            ...request.environment,
          };
          for (const key of [HARNESS_STATE_POINTER, ...Object.values(HARNESS_STATE_KEYS)]) delete childEnvironment[key];
          // The global settings a session applies are its starter's. Only the host names the starter: a value
          // a package or the launching shell put here is dropped.
          const { startedBy } = identity;
          if (startedBy?.org === undefined) delete childEnvironment[SESSION_MEMBER_ENVIRONMENT];
          else
            childEnvironment[SESSION_MEMBER_ENVIRONMENT] = JSON.stringify({
              issuer: startedBy.issuer,
              subject: startedBy.subject,
              org: startedBy.org,
            });
          // The workspace is settled first: a member checkout reads its workspace's configuration.
          let workspace =
            inheritedWorkspaceId === undefined
              ? await admitWorkspace(request.cwd)
              : hub
                  .workspaces()
                  .find((candidate) => candidate.id === inheritedWorkspaceId && candidate.available !== false);
          if (workspace === undefined && inheritedWorkspaceId !== undefined) {
            await ensureRememberedWorkspace(inheritedWorkspaceId);
            workspace = hub
              .workspaces()
              .find((candidate) => candidate.id === inheritedWorkspaceId && candidate.available !== false);
          }
          if (workspace === undefined) throw new Error('The session workspace is unavailable.');
          if (workspace.kind === 'session' && path.resolve(request.cwd) === workspace.root)
            throw new Error('Create a workspace-free session to allocate its working folder.');
          if (workspace.sandbox !== undefined) throw new Error(SANDBOX_UNREACHABLE);
          // Revival already settled the workspace and is fenced against package publication.
          // Only fresh opens need checkpoints here; admitWorkspace checks new roots itself.
          if (!joinedAttempt) {
            await syncCheckpoint(globalRoot, 'The host scope');
            if (inheritedWorkspaceId !== undefined && workspace.kind !== 'session')
              await syncCheckpoint(workspace.root, workspaceLabel(workspace.root, workspace.name));
          }
          // A member checkout composes from its workspace's configuration.
          const member = await isMemberCheckout(request.cwd, workspace);
          let profileIntent: ProfileIntent | undefined =
            request.selection?.profile === null ? { kind: 'none' } : undefined;
          let restored = false;
          let requiredProfile: true | undefined;
          // A reopened step session runs as its new step asks, never as the profile it last ran with.
          let metadata: { exists: true; artifactDirectory: string | undefined } | undefined;
          if (
            sessionId !== undefined &&
            request.reservationId === undefined &&
            !reopeningSteps.has(sessionId) &&
            !explicit.pinned.includes('profile')
          ) {
            const meta = await readResumeMetadata(platform.sessions, sessionId, platform.path ?? cliHost.path);
            metadata = { exists: true, artifactDirectory: meta.origin.directories?.artifactDirectory };
            const saved = meta.selection;
            restored = saved !== undefined;
            const name = saved?.profile ?? saved?.requestedProfile;
            if (typeof name === 'string') {
              profileIntent = { kind: 'named', name };
              requiredProfile = true;
            } else if (name === null) profileIntent = { kind: 'none' };
          }
          if (requiredProfile) {
            attempt.signal.throwIfAborted();
            hub.lifecycle.transition(identity.sessionId, attempt.id, 'waiting_profile');
          }
          const dormantRecord =
            sessionId !== undefined && request.reservationId === undefined ? hostRecord(sessionId) : undefined;
          if (dormantRecord) await clearIdleCheckpoint(dormantRecord.sessionId);
          const requireCodeMode = request.requireCodeMode || dormantRecord?.requireCodeMode;
          const expectedOwner =
            requiredProfile &&
            profileIntent?.kind === 'named' &&
            isProvenOwnerIdentity(dormantRecord?.appliedProfile) &&
            dormantRecord.appliedProfile.name === profileIntent.name
              ? dormantRecord.appliedProfile
              : undefined;
          checkPublication?.();
          const childContext = await prepareSessionHarness(
            await resolveHarnessOptions({
              args: ['--cwd', request.cwd, ...explicit.args],
              cwd: request.cwd,
              environment: childEnvironment,
              ...(member ? { configRoot: workspace.root } : {}),
            }),
            workspace,
            request.signal === undefined ? signal : AbortSignal.any([signal, request.signal]),
            profileIntent,
            restored
              ? undefined
              : {
                  args: ['--cwd', request.cwd, ...explicit.args],
                  cwd: request.cwd,
                  environment: childEnvironment,
                  ...(member ? { configRoot: workspace.root } : {}),
                },
            requiredProfile,
            expectedOwner,
            manualRestore,
          );
          try {
            // A member checkout (a worktree) has no node_modules or builds of its own, so its
            // packages, local ones included, load from the workspace checkout that sync prepared.
            const compositionRoot = childContext.options.configRoot ?? childContext.options.repoRoot;
            const selected = {
              root: compositionRoot,
              preset: childContext.options.preset,
              activeLayers: childContext.selectedLayers,
            };
            await refreshWorkspaceDeclarations(compositionRoot);
            preHostDurationMs = Math.max(0, Date.now() - openStartedAt);
            const poHome = (childContext.options.environment ?? baseEnvironment).PO_HOME;
            checkPublication?.();
            const loadInventory = async () => {
              const { bundle, mcpBundle, bundleMs, mcpMs, elapsedMs, reused, discovery } = await inventories.get(
                {
                  watchGeneration,
                  compositionRoot,
                  scope: 'session',
                  preset: selected.preset,
                  activeLayers: selected.activeLayers,
                  configHomeDirectory: childContext.options.homeDirectory ?? homeDirectory,
                  configEnvironment: poHome === undefined ? {} : { PO_HOME: poHome },
                },
                () => loadDeclaredComposition(compositionRoot, 'session', selected),
                () => loadSessionMcp(compositionRoot, selected),
                request.signal,
              );
              wakePhase('shared_discovery', elapsedMs, discovery);
              bundleReused = reused;
              bundleLoadDurationMs = bundleMs;
              mcpLoadDurationMs = mcpMs;
              combinedLoadDurationMs = elapsedMs;
              return { bundle, mcpBundle };
            };
            // New sessions and workflow launches still require the full inventory before host construction.
            const staged =
              joinedAttempt &&
              dormantRecord &&
              !request.parentSessionId &&
              !request.workflowContext &&
              !roleAssistant &&
              !sandboxIdentity &&
              dormantRecord.interaction !== 'unattended';
            const { bundle, mcpBundle } = staged
              ? { bundle: { entries: [], packages: [] }, mcpBundle: { plugins: [] } }
              : await loadInventory();
            const hubCreateStartedAt = Date.now();
            request.signal?.throwIfAborted();
            const setup: SessionSetup = {
              cleanup: () => childContext.cleanup(),
              bundle,
              mcpBundle,
              compositionRoot,
              initialProfileOutcome: childContext.initialProfileOutcome,
            };
            if (staged)
              setup.prepareContext = async (host) => {
                const current = () => {
                  if (
                    shuttingDown ||
                    request.signal?.aborted ||
                    pendingSessions.get(identity.sessionId) !== setup ||
                    hub.lifecycle.opening(identity.sessionId)?.id !== attempt.id
                  )
                    return false;
                  try {
                    checkPublication?.();
                    assertCommit?.();
                    return true;
                  } catch {
                    return false;
                  }
                };
                const capability = await host.prepareAdmission?.(current);
                if (capability) {
                  retireOpening = openingAdmissions.publish(identity.sessionId, {
                    generation: attempt.id,
                    capability,
                    current,
                  });
                  wakePhase('admission_published');
                }
                // After exclusive recovery publication changes must fail this owner, never retry its work.
                const loaded = await loadInventory();
                if (!current()) throw new Error('Session changed during context assembly.');
                setup.bundle = loaded.bundle;
                setup.mcpBundle = loaded.mcpBundle;
                await host.installInventory?.(loaded.bundle.entries, loaded.mcpBundle.plugins);
                if (!current()) throw new Error('Session changed during inventory installation.');
              };
            pendingSessions.set(identity.sessionId, setup);
            checkPublication?.();
            const prepared = await sessionHostOptions(childContext, bundle, mcpBundle, identity, workspace, {
              ...(metadata === undefined ? {} : { metadata }),
              pinned: explicit.pinned,
              openStartedAt,
              ...(initialFastMode === undefined ? {} : { initialFastMode }),
              ...(request.reservationId === undefined ? {} : { initialAgentLocked: true }),
              ...(sessionId !== undefined && request.reservationId === undefined ? { resume: true } : {}),
              ...(request.selection?.modes === undefined ? {} : { modes: request.selection.modes }),
              ...(request.tools === undefined ? {} : { allowedTools: request.tools }),
            });
            request.signal?.throwIfAborted();
            checkPublication?.();
            const created = await hub.create(
              {
                ...prepared,
                ...(dormantRecord === undefined
                  ? {}
                  : { reconcileGroups: dormantRecord.groups ?? [], restoredCreatedAt: dormantRecord.createdAt }),
                reconcileAssistant:
                  roleAssistant ??
                  (dormantRecord?.botRevision
                    ? {
                        settings: dormantRecord.bot ?? null,
                        revision: dormantRecord.botRevision,
                      }
                    : undefined),
                startupSignal: request.signal,
                assertStartupCurrent: () => {
                  try {
                    checkPublication?.();
                  } catch (cause) {
                    throw new Error('Session publication changed during activation.', { cause });
                  }
                },
                requireCodeMode,
                ...(request.workflowContext === undefined ? {} : { workflowContext: request.workflowContext }),
                ...(request.requiredPackages === undefined
                  ? {}
                  : {
                      requiredServerPackages: async () => request.requiredPackages ?? [],
                    }),
              },
              attempt,
              assertCommit,
            );
            const reconcileStartedAt = Date.now();
            if (!retireOpening) wakePhase('admission_published');
            wakePhase('live_published');
            hubCreateDurationMs = Math.max(0, reconcileStartedAt - hubCreateStartedAt);
            reportRecovery({
              ...correlation,
              phase: 'public_registration',
              outcome: 'success',
              duration_ms: hubCreateDurationMs,
              open_elapsed_ms: reconcileStartedAt - openStartedAt,
            });
            request.signal?.throwIfAborted();
            if (dormantRecord) assertCommit?.();
            await recordLiveSession(created, childContext.options.repoRoot, workspace.root, requireCodeMode);
            postOpenReconcileDurationMs = Math.max(0, Date.now() - reconcileStartedAt);
            return {
              sessionId: identity.sessionId,
              cwd: childContext.options.cwd,
              workspaceId: created.workspaceId,
            };
          } catch (error) {
            if (hub.session(identity.sessionId))
              await hub.closeSession(identity.sessionId, {
                keepDormant: restore === true,
              });
            else {
              pendingSessions.delete(identity.sessionId);
              await childContext.cleanup().catch((cleanupError: unknown) => notice(String(cleanupError)));
            }
            throw asError(error);
          }
        };
        // Wait outside the permit. Only a stale preparation can repeat, never hub.create.
        const startupSignal = request.signal ?? attempt.signal;
        const startWithPermit = (checkPublication?: () => void) => {
          permitStart = Date.now();
          permitAcquired = false;
          const work = hub.withCreationPermit(
            attempt,
            owner ?? request.cwd,
            request.parentSessionId,
            startupSignal,
            () => prepareAndCreate(checkPublication),
          );
          // A person may have joined before the automatic attempt reached this queue.
          if (reviving.get(attempt.sessionId)?.manual) promoteCreation(attempt.sessionId);
          return work;
        };
        const start = joinedAttempt ? wakeBarrier.prepare(startupSignal, startWithPermit) : startWithPermit();
        void start
          .then(
            () => 'success',
            () => 'failure',
          )
          .then((outcome) =>
            telemetry.recordEvent('po_server.session_open', {
              host_run_id: hostRunId,
              session_id: identity.sessionId,
              session_generation: sessionGeneration,
              open_attempt_id: attempt.id,
              attempt_id: attempt.id,
              trigger,
              phase: 'open',
              duration_ms: Date.now() - openStartedAt,
              pre_host_duration_ms: preHostDurationMs,
              ...(bundleReused === undefined ? {} : { bundle_reused: bundleReused }),
              combined_load_duration_ms: combinedLoadDurationMs,
              bundle_load_duration_ms: bundleLoadDurationMs,
              mcp_load_duration_ms: mcpLoadDurationMs,
              hub_create_duration_ms: hubCreateDurationMs,
              post_open_reconcile_duration_ms: postOpenReconcileDurationMs,
              outcome,
            }),
          )
          .catch((error: unknown) => rawNotice(`session open telemetry failed: ${String(error)}`));
        if (request.reservationId !== undefined) reservedOpens.set(identity.sessionId, start);
        try {
          return await start;
        } catch (error) {
          if (!permitAcquired)
            reportRecovery({
              ...correlation,
              phase: 'creation_permit',
              outcome: 'failure',
              duration_ms: Date.now() - permitStart,
            });
          const snapshot = hub.lifecycle.snapshot(identity.sessionId);
          if (snapshot?.attemptId !== attempt.id) throw asError(error);
          const failure = startupFailure(error, request.signal, snapshot.state);
          hub.lifecycle.fail(identity.sessionId, attempt.id, failure.error, {
            cancelled: failure.cancelled,
            recorded: openSessions.list().some((record) => record.sessionId === identity.sessionId),
          });
          throw asError(error instanceof AggregateError ? error : failure.error);
        } finally {
          retireOpening?.();
          if (reservedOpens.get(identity.sessionId) === start) reservedOpens.delete(identity.sessionId);
        }
      };
      openSession = async (request, ...rest) => {
        admission.signal.throwIfAborted();
        const signal = request.signal ? AbortSignal.any([request.signal, admission.signal]) : admission.signal;
        const opening = startOpen({ ...request, signal }, ...rest);
        openingSessions.add(opening);
        try {
          return await opening;
        } finally {
          openingSessions.delete(opening);
        }
      };
      // A contained server's host creates and closes its sessions over the protocol socket.
      if (sandboxIdentity !== undefined)
        registerContainedSessionMethods(hub.pluginRegistry, {
          open: (request, sessionId) => openSession(request, sessionId),
          close: (sessionId, keepDormant) =>
            hub.closeSession(sessionId, keepDormant ? { keepDormant: true } : undefined),
          // A host session the host moved in here after closing it: listed dormant, like one closed here.
          adopt: async (record) => {
            if (record.workspaceId !== sandboxIdentity.workspaceId)
              throw new Error('The adopted session belongs to another workspace.');
            if (hub.session(record.sessionId) !== undefined) return;
            if (!(await openSessions.add(record)))
              throw new Error('The adopted session could not be durably recorded.');
            hub.notifyDormantChanged(record.sessionId);
          },
        });
      // The checkpoint for package installs and removals (upm add/remove), finished syncs and
      // watched changes: every root recomputes, and each scope re-imports only moved URLs.
      let readmission: Promise<void> | undefined;
      const retryFailedAdmissions = (): Promise<void> => {
        if (readmission) return readmission;
        readmission = Promise.resolve()
          .then(async () => {
            for (const [id, root] of new Map(failedAdmissions)) {
              if (signal.aborted || shuttingDown) return;
              if (failedAdmissions.get(id) !== root) continue;
              const record = workspaces.list().find((workspace) => workspace.id === id);
              if (record?.root !== root) {
                failedAdmissions.delete(id);
                continue;
              }
              await admitWorkspace(root, { declaration: record.declaration, workspaceId: id }).catch((error: unknown) =>
                notice(`Workspace '${root}' is still unavailable and will be retried: ${errorMessage(error)}`),
              );
            }
          })
          .finally(() => {
            readmission = undefined;
          });
        return readmission;
      };
      const settlement = createRecoveryCache<void>('in-flight');
      settleRecoveryWorkspace = async (sessionId) => {
        const workspaceId = dormantRecordFor(sessionId)?.workspaceId;
        if (workspaceId === undefined) return;
        const deadline = createDeadline(signal, 30_000, invocation, {
          onTimeoutError: () => new Error('Recovery workspace preparation timed out'),
        });
        try {
          const result = await deadline.within(() =>
            settlement.get(workspaceId, async () => {
              await ensureRememberedWorkspace(workspaceId);
              const failedRoot = failedAdmissions.get(workspaceId);
              if (failedRoot !== undefined && !signal.aborted && !shuttingDown) {
                const record = workspaces.list().find((workspace) => workspace.id === workspaceId);
                if (record?.root === failedRoot) await admitRememberedWorkspace(record);
              }
              await hostCheck;
            }),
          );
          if (result.status !== 'done') notice(`Recovery workspace preparation: ${result.status}.`);
        } finally {
          deadline.dispose();
        }
      };
      const readSyncRevision = async () => {
        const pointer = await readSyncPointer(globalRoot);
        return pointer === undefined ? undefined : JSON.stringify(pointer);
      };
      scopeReload.bind({
        // After the first pickup, a pointer another process moved is staged too: only a live job or a reload applies it.
        isStagedPointer: (revision) =>
          syncSuppression.depth > 0 ||
          (revision !== undefined && revision === syncSuppression.staged) ||
          (backgroundSync.pickedUp && !backgroundSync.live),
        onStagedPointer: () => staged.check(),
        onPassStarted: (packages) => {
          const settle = watchedReloads.start(packages);
          return (scope) => {
            if (!syncSuppression.depth) settle(scope);
          };
        },
        trackJob,
        publish: (run) => wakeBarrier.publishScopeCheck(run),
        invalidateCaches: () => {
          invalidateInventories();
          bundler.invalidate();
          syncCheckpoints.invalidate();
        },
        globalRoot,
        readSyncRevision,
        refreshGlobalBuilds: (revision) => {
          const generation = sharedBuilds.startGeneration();
          return refreshWithRecovery(
            () => refreshWebBuild(generation),
            () => sharedBuilds.isCurrent(generation),
            async () => (await readSyncRevision()) === revision,
            notice,
          );
        },
        checkHostScope: (root, packages) => checkScope(root, { scope: 'host' }, false, packages),
        listServedWorkspaces: () => hub.workspaces().filter((workspace) => servedOnHost(workspace)),
        checkWorkspaceScope: (workspace, packages) =>
          checkScope(
            workspace.root,
            {
              scope: 'workspace',
              workspaceId: workspace.id,
            },
            false,
            packages,
          ),
        // A targeted pass forgets only cached session inventories; package URLs are content-addressed, so the
        // bundler re-reads just the changed packages.
        invalidatePackages: (packages) => {
          invalidateInventories();
          bundler.invalidate(packages);
        },
        // Only sessions whose own bundle declares one of the packages, or whose live graph reaches them, reload.
        refreshSessionPackages: async (packages, scope) => {
          if (scope.hostBlocked) return;
          for (const [id, artifacts] of sessionArtifacts) {
            const workspaceId = hub.session(id)?.workspaceId;
            if (workspaceId !== undefined && scope.blockedWorkspaceIds.has(workspaceId)) continue;
            const declares = [...sessionMembership(artifacts)].some((name) => packages.has(name));
            if (declares) watchedReloads.enqueue(id, artifacts, packages);
          }
        },
        retryFailedAdmissions,
        // Each refresh waits for its session's tool boundary, so a long turn must not hold up the scope check.
        refreshSessionSettings: async (scope) => {
          if (scope.hostBlocked) return;
          for (const [id, artifacts] of sessionArtifacts) {
            const workspaceId = hub.session(id)?.workspaceId;
            if (workspaceId !== undefined && scope.blockedWorkspaceIds.has(workspaceId)) continue;
            watchedReloads.enqueue(id, artifacts);
          }
          settingsRefresh.configurationChanged(scope.blockedWorkspaceIds);
        },
        recordScopeCheck: ({ source, roots, durationMs, preparationMs, hostMs, workspacesMs, sessionsMs }) =>
          telemetry.recordDebug('po_server.scope_check', {
            source,
            roots,
            duration_ms: durationMs,
            preparation_ms: preparationMs,
            host_check_ms: hostMs,
            workspace_checks_and_retries_ms: workspacesMs,
            session_dispatch_ms: sessionsMs,
          }),
        syncCheckpoint,
        workspaceLabel,
      });
      onExtensionCheck?.(() => scopeReload.checkAllScopes('upm'));
      /**
       * Reloads one session's own packages between tool rounds: changed and added packages install
       * with per-package rollback, removed ones are disposed, then the selection gates on the new set.
       */
      reloadSessionPackages = async (
        sessionId: string,
        ticket,
        packages?: ReadonlySet<string>,
        expected?: ReadonlyMap<string, string>,
      ) => {
        const watched = ticket !== undefined;
        const artifacts = sessionArtifacts.get(sessionId);
        const host = baseSessionManager.get(sessionId);
        const reconcile = artifacts?.apis.reconcile;
        if (artifacts === undefined || host?.reloadPackages === undefined || reconcile === undefined)
          throw new Error(`Session '${sessionId}' cannot reload its packages here.`);
        const skipped = { installed: [], removed: [], failed: [], outcomes: [] };
        // A busy tool round delays publication, never loss of storage or participant authority.
        // The coordinator publishes the resulting withdrawal through the same boundary as a rollback.
        if (ticket?.ready()) {
          const revision = watchGeneration;
          const root = artifacts.compositionRoot;
          const entries = await bundler.packageEntries(root, 'session').catch((error: unknown) => {
            if (ticket.ready() && revision === watchGeneration) host.host?.blockPackageDispatch(asError(error));
            throw asError(error);
          });
          if (!ticket.ready() || revision !== watchGeneration) return skipped;
          const revoked = revokedPackages(
            identities(artifacts.bundle.entries).map(bundler.packageIdentity),
            identities(entries).map(bundler.packageIdentity),
          );
          if (revoked.length) await sessionServiceRoots.get(host)?.uninstall(revoked);
        }
        const reload = async (): Promise<PackageReconcileResult> => {
          if (ticket && !ticket.ready()) return skipped;
          if (sessionArtifacts.get(sessionId) !== artifacts) throw new Error(`Session '${sessionId}' closed.`);
          // A promoted sequence can outlive the round. Keep its authorization and result hooks together.
          requireReleasedTools([host], watched);
          if (!watched) {
            invalidateInventories();
            await refreshPackageWatching();
            bundler.invalidate();
            bundler.poisoned.clear();
          }
          const revision = watchGeneration;
          const accounting = createPackageReloadCheck();
          const fingerprints = (bundle: LoadedServerPackages) => {
            const eligibility = new Map(
              bundle.packages.map((item) => [item.declaration.packageName, item.initiallyEligible]),
            );
            return identities(bundle.entries).map((entry) => ({
              ...bundler.packageIdentity(entry),
              eligible: eligibility.get(entry.packageName),
            }));
          };
          accounting.commit(sessionId, [
            ...fingerprints(artifacts.bundle),
            ...[...artifacts.retained.values()].flatMap(({ entry }) => {
              const status = artifacts.applied?.get(entry.packageName)?.status;
              return status === 'pending_initial' || status === 'deferred' ? [bundler.packageIdentity(entry)] : [];
            }),
          ]);
          const root = artifacts.compositionRoot;
          let bundle: LoadedServerPackages;
          let mcpBundle: LoadedMcpPlugins;
          let result: PackageReconcileResult;
          let inherited: Partial<PoHeadlessSelection> | undefined;
          let selected: SessionMembership;
          let stage: 'inventory' | 'reconcile' = 'inventory';
          try {
            const selection = host.host?.context.selection;
            if (watched && packages === undefined) inherited = await artifacts.inheritedSelection?.();
            const preset =
              host.host?.inheritedPatch(inherited ?? {}).preset ??
              selection?.preset ??
              (await bundler.defaultSelection(root)).preset;
            const config = await readPresetsConfig(hostFiles, root, BACKGROUND_CONTEXT, {
              path: configPathApi,
              homeDirectory: artifacts.configHomeDirectory ?? homeDirectory,
              environment: { ...baseEnvironment, ...artifacts.configEnvironment },
            });
            const currentLayers = resolveLayers(config, preset);
            const activeLayers = watched && selection?.preset === preset ? [...selection.activeLayers] : currentLayers;
            selected = { preset, activeLayers };
            const composition = { root, preset, activeLayers };
            if (ticket && (!ticket.ready() || watchGeneration !== revision)) return skipped;
            let discovery: Promise<unknown> | undefined;
            const discover = () => (discovery ??= bundler.discoverSessionEntries(root));
            if (packages !== undefined) {
              await discover();
              bundle = await loadComposition(root, 'session', composition);
              mcpBundle = artifacts.mcpBundle;
            } else
              ({ bundle, mcpBundle } = await inventories.get(
                {
                  watchGeneration: revision,
                  compositionRoot: root,
                  scope: 'session',
                  preset,
                  activeLayers,
                  extraLayers: selection?.extraLayers,
                  configHomeDirectory: artifacts.configHomeDirectory,
                  configEnvironment: artifacts.configEnvironment,
                },
                async () => {
                  await discover();
                  return loadComposition(root, 'session', composition);
                },
                async () => {
                  await discover();
                  return loadSessionMcp(root, composition);
                },
              ));
            if (sessionArtifacts.get(sessionId) !== artifacts) throw new Error(`Session '${sessionId}' closed.`);
            if (ticket && (!ticket.ready() || revision !== watchGeneration)) return skipped;
            const targeted = (name: string) => packages === undefined || packages.has(name);
            const declared = new Set([
              ...[...sessionMembership(artifacts)].filter((name) => !targeted(name)),
              ...identities(bundle.entries)
                .map((entry) => entry.packageName)
                .filter(targeted),
            ]);
            const changes = accounting.diff(sessionId, fingerprints(bundle), packages);
            const sessionScope = sessionServiceRoots.get(host);
            const candidates = bundle.packages.filter(
              (candidate) =>
                targeted(candidate.declaration.packageName) &&
                (!watched ||
                  (!changes.refresh?.includes(candidate.declaration.module) &&
                    !sessionScope?.pinnedByAncestor(candidate))),
            );
            if (ticket && !ticket.beginReconcile()) return skipped;
            stage = 'reconcile';
            if (changes.revoked?.length) await sessionServiceRoots.get(host)?.uninstall(changes.revoked);
            if (expected) {
              const selectedNames = new Set(candidates.map(({ declaration }) => declaration.packageName));
              validateReloadSelection(
                expected,
                new Map(
                  identities(bundle.entries)
                    .filter((entry) => selectedNames.has(entry.packageName))
                    .map((entry) => [entry.packageName, effectiveBuildIdentity({ ...entry, moduleUrl: entry.url })]),
                ),
              );
            }
            // Inventory and revocation can await other work. Recheck before replacing
            // live registrations, never delaying a required security withdrawal.
            requireReleasedTools([host], watched);
            result = await reconcile(candidates, [...declared]);
            bundle = applySessionOutcomes(artifacts, bundle, result.outcomes, packages);
          } catch (error) {
            if (error instanceof PackageReloadDeferredError) throw error;
            // Removal guard: when the inventory could not be read, uninstalled packages must not stay callable, so
            // dispatch blocks. A mount or reconcile failure leaves the healthy generation live and only records health.
            if (stage === 'inventory' && ticket && !ticket.ready()) return skipped;
            if (stage === 'inventory' && revision === watchGeneration) host.host?.blockPackageDispatch(asError(error));
            if (stage === 'reconcile')
              recordPackageFailure({
                scope: `session:${sessionId}`,
                stage: 'reconcile',
                packageName: packages === undefined ? '*' : [...packages].join(', '),
                reason: errorMessage(error),
                previous: 'restored',
              });
            throw asError(error);
          }
          if (packages === undefined) artifacts.mcpBundle = mcpBundle;
          artifacts.reloadingMembership = selected;
          try {
            await host.reloadPackages?.(
              bundle.entries.map((entry) => ({ ...entry, owners: sessionOwners(entry.owners, selected) })),
              result.installed,
              packages === undefined
                ? {
                    mcpPlugins: mcpBundle.plugins,
                    ...(watched ? { refresh: ['preset', 'domains', 'profile'], inherited } : {}),
                  }
                : undefined,
            );
          } finally {
            delete artifacts.reloadingMembership;
          }
          idleRestart.supersede(accounting.diff(sessionId, fingerprints(bundle)).superseded);
          return result;
        };
        return runWithToolBoundaryOwnership(host.runtime, () => (watched ? hub.withWatcherPermit(reload) : reload()));
      };
      refreshSessionSelection = async (sessionId, axes) => {
        const host = baseSessionManager.get(sessionId);
        if (host?.refreshSelection === undefined)
          throw new Error(`Session '${sessionId}' cannot refresh its selection here.`);
        await runWithToolBoundaryOwnership(host.runtime, () => host.refreshSelection!(axes));
      };
    });
    reportStartupStage('services_ready');

    const workspaceResumes = new Map<string, Promise<string>>();
    // Suppress repeated History notices without retaining deleted session IDs indefinitely.
    const historyNoticeLimit = 1024;
    const reportedUnreadable = new Set<string>();
    const unreadableHistory = (sessionId: string, error: unknown): void => {
      if (reportedUnreadable.has(sessionId)) return;
      if (reportedUnreadable.size >= historyNoticeLimit)
        reportedUnreadable.delete(reportedUnreadable.values().next().value!);
      reportedUnreadable.add(sessionId);
      notice(
        `Saved session ${sessionId} is hidden from History: ${error instanceof Error ? error.message : String(error)}`,
      );
    };
    const savedHistory = async (workspaceId: string, window?: SavedSessionWindow) => {
      await ensureRememberedWorkspace(workspaceId);
      const root = hub.workspaces().find((workspace) => workspace.id === workspaceId && servedOnHost(workspace))?.root;
      if (!root) throw new Error('Workspace not found.');
      return listSavedSessionRecords(
        platform.sessions,
        root,
        await sessionRemoval.hidden(hub.snapshot().map((active) => active.id)),
        workspaceId,
        unreadableHistory,
        window,
      );
    };
    const validateExecution = async (target: SavedSessionExecution, workspaceId: string): Promise<void> => {
      const root = hub.workspaces().find((workspace) => workspace.id === workspaceId && servedOnHost(workspace))?.root;
      if (!root || target.groupingRoot !== root || (target.workspaceId && target.workspaceId !== workspaceId))
        throw new Error('Saved session does not belong to this workspace.');
      if ((await resolveWorkspaceRoot(target.cwd)) !== target.repoRoot)
        throw new Error('Saved session checkout is unavailable.');
    };
    // Wait before taking either recovery or creation capacity. This is only a
    // scheduling hint: normal admission still verifies the saved owner and binding.
    const awaitRemoteProfile = async (id: string) => {
      const record = hostRecord(id);
      const profile = record?.appliedProfile;
      if (profile?.origin !== 'plugin' || signal.aborted || hub.session(id)) return;
      const workspace = hub.workspaces().find((w) => w.id === record?.workspaceId);
      if (!workspace || workspace.available === false || workspace.sandbox) return;
      const scope = sessionProfileScope({
        workspaceId: workspace.id,
        workspaceKind: workspace.kind === 'session' ? 'session' : undefined,
      });
      try {
        const parent = await hub.sessionParentScope(workspace.id);
        const wait = AbortSignal.any([signal, AbortSignal.timeout(60_000)]);
        if (wait.aborted) return;
        const done = Promise.withResolvers<void>();
        const finish = () => done.resolve();
        wait.addEventListener('abort', finish, { once: true });
        let unsubscribe: (() => void) | undefined;
        try {
          unsubscribe = parent.follow(PROFILE_SOURCES_CONTRACT, (registry) => {
            const sources = new ProfileSourcesService(registry);
            const check = () => {
              try {
                if (sources.list(scope).some((item) => item.name === profile.name)) finish();
              } catch {
                finish();
              }
            };
            const stop = sources.watchReady(scope, wait, check);
            check();
            return stop;
          });
          await done.promise;
        } finally {
          wait.removeEventListener('abort', finish);
          unsubscribe?.();
        }
      } catch {
        // Scope changes and source failures are diagnosed by normal admission.
      }
    };
    const reviveRecord = (
      record: OpenSessionRecord,
      options?: { automatic: true } | { automatic?: never; manual: true },
      retryCount = 0,
    ): Promise<void> => {
      if (handoff?.isTransferring(record.sessionId)) return Promise.reject(new Error('Session transfer in progress.'));
      // A container session wakes in its container; its mirror appears once it runs.
      if (router?.owns(record.sessionId) === true)
        return router.revive(record.sessionId, options?.automatic ? options : undefined).then(() => undefined);
      const id = record.sessionId;
      const pending = reviving.get(id);
      if (pending) {
        if (options?.automatic) pending.automatic = true;
        // Strict callers may share a successful restore, never a manual timeout fallback.
        if (!options || options.automatic)
          return pending.promise.then(() => {
            if (pending.profileTimedOut) throw new ProfileRestoreError({ code: 'timeout' });
          });
        pending.manual = true;
        recovery.promote(id);
        promoteCreation(id);
        resumeRecovery();
        return pending.promise;
      }
      if (sessionManager.get(id)) return Promise.resolve();
      if (shuttingDown || signal.aborted) return Promise.reject(new Error('The server is shutting down.'));
      const queuedRetry = clearRevivalRetry(id);
      const trigger = retryCount > 0 ? 'retry' : options?.automatic ? 'boot' : 'wake';
      const attempt = hub.lifecycle.begin(id, trigger);
      const timing = recovery.currentTiming(id);
      timing?.bind(attempt.id);
      const correlation = { session_id: id, attempt_id: attempt.id, trigger };
      let workspaceStarted = Date.now();
      let workspaceReady = false;
      const owner = AbortSignal.any([signal, attempt.signal]);
      const deadline = options?.automatic
        ? createDeadline(owner, 60_000, invocation, { onTimeoutError: () => new AutomaticRecoveryTimeoutError() })
        : undefined;
      const startupSignal = deadline?.signal ?? owner;
      let abortedAt: number | undefined;
      const onAbort = () => {
        abortedAt = Date.now();
        timing?.abort(startupSignal.reason instanceof AutomaticRecoveryTimeoutError ? 'recovery_timeout' : 'cancelled');
      };
      if (startupSignal.aborted) onAbort();
      else startupSignal.addEventListener('abort', onAbort, { once: true });
      const result: Revival = {
        promise: Promise.resolve(),
        manual: options && !options.automatic ? true : undefined,
        automatic: options?.automatic ?? (queuedRetry > 0 ? true : undefined),
      };
      const endWake = wakeBarrier.beginWake();
      const opening = Promise.resolve()
        .then(async () => {
          startupSignal.throwIfAborted();
          await wakeBarrier.wait(startupSignal);
          const published = Date.now();
          reportRecovery({
            ...correlation,
            phase: 'publication_wait',
            outcome: 'success',
            duration_ms: published - workspaceStarted,
          });
          workspaceStarted = published;
          await clearIdleCheckpoint(id);
          // A record taken back from a sandbox whose folder was a container worktree.
          if (!(await pathExists(hostFiles, record.cwd, BACKGROUND_CONTEXT)))
            throw new Error(sessionFolderGone(record.cwd));
          // A failed wake may be transient, for example while another server still
          // owns the journal. Keep the record so the user can retry after resolving
          // the conflict instead of losing the session from the cockpit.
          let workspace = hub.workspaces().find(({ id }) => id === record.workspaceId);
          if (!workspace || (record.groupingRoot !== undefined && workspace.root !== record.groupingRoot))
            throw new Error('The session workspace is unavailable.');
          if (record.repoRoot !== undefined && (await resolveWorkspaceRoot(record.cwd)) !== record.repoRoot)
            throw new Error('The session checkout has changed.');
          await ensureRememberedWorkspace(workspace.id);
          workspace = hub.workspaces().find(({ id }) => id === record.workspaceId);
          if (!workspace || workspace.available === false) {
            const error = new Error('The session workspace is unavailable.');
            throw workspace && failedAdmissions.has(workspace.id)
              ? Object.assign(error, { lifecycleReason: 'workspace_not_ready' })
              : error;
          }
          workspaceReady = true;
          reportRecovery({
            ...correlation,
            phase: 'workspace_ready',
            outcome: 'success',
            duration_ms: Date.now() - workspaceStarted,
          });
          await openSession(
            {
              cwd: record.cwd,
              signal: startupSignal,
              name: record.name,
              ...(record.parentSessionId === undefined ? {} : { parentSessionId: record.parentSessionId }),
              ...(record.sessionProvenance === undefined ? {} : { sessionProvenance: record.sessionProvenance }),
              ...(record.workflowStep === undefined ? {} : { workflowStep: record.workflowStep }),
              ...(record.interaction === undefined ? {} : { interaction: record.interaction }),
              ...(record.startedBy === undefined ? {} : { startedBy: record.startedBy }),
            },
            record.sessionId,
            record.workspaceId,
            true,
            attempt,
            () => {
              const current = hostRecord(record.sessionId);
              if (
                current?.createdAt !== record.createdAt ||
                current.workspaceId !== record.workspaceId ||
                current.cwd !== record.cwd
              )
                throw new Error('The saved session changed during revival.');
            },
            options && !options.automatic ? result : undefined,
          );
          startupSignal.throwIfAborted();
          incompatibleSessions.delete(id);
          pausedProfileSessions.delete(id);
          restoreSessionSummary(record);
          startupSignal.throwIfAborted();
        })
        .catch((caught: unknown) => {
          timing?.fail();
          if (!workspaceReady)
            reportRecovery({
              ...correlation,
              phase: 'workspace_ready',
              outcome: 'failure',
              duration_ms: Date.now() - workspaceStarted,
            });
          const snapshot = hub.lifecycle.snapshot(id);
          if (snapshot?.attemptId !== attempt.id || snapshot.reason === 'startup_cleanup_failed') throw asError(caught);
          const { error, cancelled: stopped } = startupFailure(caught, startupSignal, snapshot.state);
          const cancelled = stopped || signal.aborted || shuttingDown;
          hub.lifecycle.fail(id, attempt.id, error, { cancelled, recorded: true });
          if (!cancelled) {
            // A saved record can outlive its storage. Pause only this session's automatic
            // opens so report sweeps keep the report queued until a successful Wake.
            const missingStorage =
              error instanceof Error &&
              (error.message === `SQLite session not found: ${id}` ||
                error.message === `Postgres session not found: ${id}`);
            const incompatibleFormat =
              error instanceof Error && 'code' in error && error.code === 'PO_SESSION_FORMAT_INCOMPATIBLE';
            if (missingStorage || incompatibleFormat) {
              if (!incompatibleSessions.has(id)) {
                incompatibleSessions.add(id);
                const action = missingStorage ? 'Restore the session data' : 'Check the session format';
                notice(
                  `Session '${id}' automatic recovery paused: ${error.message} ${action}, then use Wake to retry.`,
                );
              }
              if (recoverySessionIds.delete(id)) persistRecovery();
              hub.lifecycle.transition(id, attempt.id, 'paused', 'open_failed');
              throw error;
            }
            if (error instanceof SafeModeRestrictionError) {
              if (!incompatibleSessions.has(id)) {
                incompatibleSessions.add(id);
                notice(`Session '${id}' stays closed: ${error.message}`);
              }
              // Its unfinished work stays in the restart journal, so the next normal launch resumes it.
              hub.lifecycle.transition(id, attempt.id, 'paused', 'open_failed');
              throw error;
            }
            const failure = hub.lifecycle.classify(error);
            const retries = Math.max(retryCount, queuedRetry);
            if (
              result.automatic &&
              (failure.reason === 'profile_timeout' ||
                (failure.reason === 'profile_changed' && retries >= PROFILE_CHANGED_RETRY_LIMIT))
            ) {
              if (!pausedProfileSessions.has(id)) {
                pausedProfileSessions.add(id);
                notice(
                  `Session '${id}' automatic recovery paused: ${errorMessage(error)} Check recovery options or use Wake to retry.`,
                );
              }
              if (recoverySessionIds.delete(id)) persistRecovery();
              hub.lifecycle.transition(id, attempt.id, 'paused', failure.reason);
              throw error;
            }
            if (result.automatic && failure.retryable && !restorePlan.blocked && !shuttingDown) {
              if (retries < REVIVAL_RETRY_LIMIT) {
                const delay = Math.min(1_000 * 2 ** retries, REVIVAL_RETRY_MAX_DELAY_MS);
                const timer = setTimeout(() => {
                  trackRecovery(
                    (async () => {
                      const stillQueued = () =>
                        revivalRetries.get(id)?.timer === timer &&
                        !signal.aborted &&
                        !shuttingDown &&
                        !restorePlan.blocked;
                      if (!stillQueued()) return;
                      const queued = Date.now();
                      await settleRecoveryWorkspace?.(id);
                      // Wake, removal or shutdown can cancel while a retry is queued or settling workspaces.
                      if (!stillQueued()) return;
                      await awaitRemoteProfile(id);
                      if (!stillQueued()) return;
                      await recovery.runAutomatic(
                        signal,
                        async () => {
                          if (!stillQueued()) return;
                          revivalRetries.delete(id);
                          const saved = hostRecord(id);
                          if (saved === undefined || hub.session(id) !== undefined) return;
                          await reviveRecord(saved, { automatic: true }, retries + 1).catch((retryError: unknown) => {
                            if (
                              !incompatibleSessions.has(id) &&
                              !revivalRetries.has(id) &&
                              !signal.aborted &&
                              !shuttingDown
                            )
                              notice(`Session '${id}' did not reopen: ${errorMessage(retryError)}`);
                          });
                        },
                        recoveryTiming(id, 'retry', reportRecovery, queued),
                      );
                    })().catch((error: unknown) => {
                      if (revivalRetries.get(id)?.timer === timer) revivalRetries.delete(id);
                      if (!signal.aborted && !shuttingDown)
                        notice(`Session '${id}' recovery preparation failed: ${errorMessage(error)}`);
                    }),
                  );
                }, delay);
                timer.unref();
                revivalRetries.set(id, { timer, count: retries + 1 });
              }
            } else if (result.automatic) {
              recoverySessionIds.delete(id);
              persistRecovery();
            }
          }
          throw asError(caught instanceof AggregateError ? caught : error);
        })
        .finally(() => {
          endWake();
          startupSignal.removeEventListener('abort', onAbort);
          if (abortedAt !== undefined)
            reportRecovery({
              ...correlation,
              phase: 'abort_to_quiescence',
              outcome: 'settled',
              duration_ms: Date.now() - abortedAt,
            });
          deadline?.dispose();
          reviving.delete(id);
          if (result.manual) resumeRecovery();
          idleRestart.poke();
        });
      result.promise = opening;
      reviving.set(id, result);
      return opening;
    };
    const reviveAdmitted: NonNullable<PoHubSessionService['revive']> = async (sessionId, options) => {
      if (signal.aborted || shuttingDown || handoff?.isTransferring(sessionId)) return 'paused';
      if (!options?.automatic) recovery.promote(sessionId);
      const record = dormantRecordFor(sessionId);
      if (record === undefined) {
        if (options?.automatic) return 'not_found';
        throw new Error('The session has no saved record.');
      }
      // A container pauses its own automatic revival; pass that on so pending reports stay queued.
      if (options?.automatic && router?.owns(sessionId) === true)
        return (await router.revive(sessionId, { automatic: true })) === 'paused' ? 'paused' : 'revived';
      if (options?.automatic && (incompatibleSessions.has(sessionId) || pausedProfileSessions.has(sessionId)))
        return 'paused';
      // Keep the record and pending reports. Automatic callers can try again if the checkout comes back.
      const racedRevival = () =>
        router?.owns(sessionId) === true || reviving.has(sessionId) || !!sessionManager.get(sessionId);
      if (options?.automatic && !racedRevival() && !(await pathExists(hostFiles, record.cwd, BACKGROUND_CONTEXT))) {
        // A wake or sandbox handoff during the check takes the normal path below.
        if (!racedRevival()) {
          if (!hostRecord(sessionId)) return 'not_found';
          clearRevivalRetry(sessionId);
          if (recoverySessionIds.delete(sessionId)) persistRecovery();
          pauseRevival(sessionId, 'checkout_missing');
          return 'paused';
        }
      }
      if (options?.automatic && (incompatibleSessions.has(sessionId) || pausedProfileSessions.has(sessionId)))
        return 'paused';
      try {
        const current = dormantRecordFor(sessionId);
        if (!current && !racedRevival()) return 'not_found';
        await reviveRecord(current ?? record, options?.automatic ? { automatic: true } : { manual: true });
      } catch (error) {
        if (options?.automatic && (incompatibleSessions.has(sessionId) || pausedProfileSessions.has(sessionId)))
          return 'paused';
        throw asError(error);
      }
      return options?.automatic ? 'revived' : undefined;
    };
    let startupQueued: number | undefined;
    const reviveAutomatic = async (sessionId: string, startup = false) => {
      const pending = automaticRevivals.get(sessionId);
      if (pending) return pending;
      // Joining an opening needs no second permit or preparation. In particular, do not
      // let a failed attempt disappear while its joiner is waiting for workspace readiness.
      if (reviving.has(sessionId)) return reviveAdmitted(sessionId, { automatic: true });
      const work = (async (): ReturnType<typeof reviveAdmitted> => {
        const queued = startup ? startupQueued : Date.now();
        await settleRecoveryWorkspace?.(sessionId);
        await awaitRemoteProfile(sessionId);
        if (shuttingDown || signal.aborted || restorePlan.blocked) return 'paused';
        return recovery.runAutomatic(
          signal,
          async () => {
            if (restorePlan.blocked || (startup && !recoverySessionIds.has(sessionId))) return 'paused' as const;
            return reviveAdmitted(sessionId, { automatic: true });
          },
          recoveryTiming(sessionId, 'boot', reportRecovery, queued),
        );
      })();
      automaticRevivals.set(sessionId, work);
      try {
        return await work;
      } finally {
        automaticRevivals.delete(sessionId);
      }
    };
    reviveSession = async (sessionId, options) => {
      if (!options?.automatic) return reviveAdmitted(sessionId, options);
      await revivalReady;
      if (restorePlan.blocked || shuttingDown || signal.aborted) {
        if (restorePlan.blocked) pauseRevival(sessionId);
        return 'paused';
      }
      return reviveAutomatic(sessionId);
    };
    const createGeneralSession = async (
      {
        name,
        selection,
        sessionProvenance,
        model,
        startedBy,
      }: {
        name?: string;
        selection?: PoHubSessionSelection;
        sessionProvenance?: string;
        model?: string;
        startedBy?: PoHubSessionCreateRequest['startedBy'];
      },
      coordinator = false,
    ): Promise<PoHubSessionScope> => {
      const { root, cwd } = await createSessionWorkspaceFolder(serverDirectory);
      try {
        // Admission is single-flight as well as directory allocation: concurrent first creates share one id.
        // Naming it at admission also renames a record saved before it had the Default name.
        generalWorkspace ??= admitWorkspace(root, {
          kind: 'session',
          name: DEFAULT_WORKSPACE_NAME,
        }).catch((error: unknown) => {
          generalWorkspace = undefined;
          throw asError(error);
        });
        const workspace = await generalWorkspace;
        return await openSession(
          {
            cwd,
            name: name?.trim() || 'New session',
            ...(selection === undefined ? {} : { selection }),
            ...(sessionProvenance === undefined ? {} : { sessionProvenance }),
            ...(model === undefined ? {} : { model }),
            ...(startedBy === undefined ? {} : { startedBy }),
          },
          undefined,
          workspace.id,
          coordinator ? { settings: {}, revision: 1, expectedRevision: 0 } : false,
        );
      } catch (error) {
        await discardEmptySessionFolder(cwd).catch((cleanupError: unknown) => notice(String(cleanupError)));
        throw asError(error);
      }
    };
    const coordinatorService = createCoordinatorService({
      liveSessions: () => hub.snapshot(),
      records: () => openSessions.list(),
      saveRecord: async (record) => {
        const changed = !hub.session(record.sessionId) && !!record.bot !== !!hostRecord(record.sessionId)?.bot;
        if (!(await openSessions.add(record))) return false;
        hub.notifyDormantChanged(
          record.sessionId,
          changed
            ? { sessionId: record.sessionId, cwd: record.cwd, workspaceId: record.workspaceId, bot: record.bot }
            : undefined,
        );
        return true;
      },
      workspaces: () => hub.workspaces(),
      revive: reviveRecord,
      createGeneral: (request) =>
        createGeneralSession(request, request.sessionProvenance === COORDINATOR_SESSION_PROVENANCE),
      createInWorkspace: (workspace, request, assertCommit) =>
        openSession(
          { cwd: workspace.root, signal, ...request },
          undefined,
          workspace.id,
          request.sessionProvenance === COORDINATOR_SESSION_PROVENANCE
            ? { settings: {}, revision: 1, expectedRevision: 0 }
            : false,
          undefined,
          assertCommit,
        ),
      prompt: async (sessionId, text) => {
        if (hub.sessionService.prompt === undefined) throw new Error('This host cannot prompt sessions.');
        return hub.sessionService.prompt(sessionId, text);
      },
      defaultProfile: async (root) =>
        (
          await loadProfileCatalogAsync(
            hostFiles,
            root ?? globalPoConfigDirectory(homeDirectory, baseEnvironment, configPathApi),
            BACKGROUND_CONTEXT,
            homeDirectory,
            baseEnvironment,
            configPathApi,
          )
        ).defaultProfile,
      validateProfile: async (profile, workspace) => {
        const parent = await hub.sessionParentScope(workspace?.id);
        const wsRecord =
          workspace === undefined ? undefined : workspaces.list().find((entry) => entry.id === workspace.id);
        const scope = sessionProfileScope({
          workspaceId: workspace?.id,
          workspaceKind: wsRecord?.kind === 'session' ? 'session' : undefined,
        });
        const sources = readProfileSources(parent, scope);
        const files = (
          await loadProfileCatalogAsync(
            hostFiles,
            workspace?.root ?? globalPoConfigDirectory(homeDirectory, baseEnvironment, configPathApi),
            withAbortSignal(signal, BACKGROUND_CONTEXT),
            homeDirectory,
            baseEnvironment,
            configPathApi,
          )
        ).profiles;
        const outcome = await resolveInitialProfile(files, sources, {
          invocation,
          intent: { kind: 'named', name: profile },
          scope,
          signal,
        });
        if (outcome.resolvedProfile !== profile) throw new Error(`Profile '${profile}' is unavailable.`);
      },
      reopen: async (sessionId, role) => {
        if (router?.mirror(sessionId) !== undefined) throw new Error('A sandboxed session cannot change its role.');
        const session = hub.session(sessionId);
        if (session === undefined) throw new Error('Session not found.');
        const record = openSessions.get(sessionId);
        if (!record || record.workspaceId !== session.workspaceId || (session.phase ?? 'idle') !== 'idle')
          throw new Error('The session is unavailable for a role change.');
        const changed = JSON.stringify(session.bot ?? null) !== JSON.stringify(role.assistant);
        const revision = (session.botRevision ?? 0) + (changed ? 1 : 0);
        await hub.closeSession(sessionId);
        try {
          await openSession(
            {
              cwd: session.cwd,
              name: session.name,
              ...(session.parentSessionId === undefined ? {} : { parentSessionId: session.parentSessionId }),
              ...(role.sessionProvenance === undefined ? {} : { sessionProvenance: role.sessionProvenance }),
              ...(role.profile === undefined ? {} : { selection: { profile: role.profile } }),
              ...(session.interaction === undefined ? {} : { interaction: session.interaction }),
              ...(session.startedBy === undefined ? {} : { startedBy: session.startedBy }),
            },
            sessionId,
            session.workspaceId,
            { settings: role.assistant, revision, expectedRevision: session.botRevision ?? 0 },
          );
        } catch (error) {
          // Fence a journal write that may have succeeded before publication failed.
          if (!(await openSessions.add(changed ? { ...record, botRevision: revision + 1 } : record)))
            throw new Error('The original session role could not be restored.', { cause: error });
          hub.notifyDormantChanged(sessionId);
          throw asError(error);
        }
      },
      notice,
    });
    const mutateCoordination = createSerialRunner();
    const coordinationHostBinding = globalThis.crypto.randomUUID();
    const coordinationReview = (
      records: readonly WorkspaceRecord[],
      record: WorkspaceRecord,
      available: ReadonlySet<string>,
    ) =>
      repositoryCoordinationReview(
        records,
        record,
        coordinationByRoot,
        invalidDeclarationRoots,
        available,
        coordinationHostBinding,
      );
    const availableWorkspaceIds = () =>
      new Set(
        hub
          .workspaces()
          .filter(({ available }) => available !== false)
          .map(({ id }) => id),
      );
    const coordinatorIncumbentSessionId = (workspaceId: string): string | undefined => {
      const live = hub
        .snapshot()
        .find(
          (session) =>
            session.workspaceId === workspaceId && session.sessionProvenance === COORDINATOR_SESSION_PROVENANCE,
        );
      if (live !== undefined) return live.id;
      const saved = allDormant().find(
        (record) => record.workspaceId === workspaceId && record.sessionProvenance === COORDINATOR_SESSION_PROVENANCE,
      );
      return saved?.sessionId;
    };
    const refreshCoordinationDeclarations = (records: readonly WorkspaceRecord[]) => {
      // An authorization review must see disk edits even before the package watcher runs.
      invalidateDeclarations();
      return refreshRememberedWorkspaceDeclarations(records, refreshWorkspaceDeclarations, noticeOnce);
    };
    const coordinatorAdmission = bindCoordinatorMoves(
      coordinatorService,
      (sessionId, workspaceId) =>
        moveSessionWorkspace(
          {
            hub,
            records: openSessions,
            sessions: platform.sessions,
            validateDestination: async (workspace) => {
              const info = await hostFiles.fileInfo(workspace.root, BACKGROUND_CONTEXT);
              if (
                !info.ok ||
                info.value.kind !== 'directory' ||
                (await resolveWorkspaceRoot(workspace.root)) !== workspace.root
              )
                throw new Error('The destination workspace folder is unavailable.');
            },
            open: async (record, workspace) => {
              await openSession(
                {
                  cwd: record.cwd,
                  name: record.name,
                  ...(record.sessionProvenance === undefined ? {} : { sessionProvenance: record.sessionProvenance }),
                  ...(record.interaction === undefined ? {} : { interaction: record.interaction }),
                  ...(record.startedBy === undefined ? {} : { startedBy: record.startedBy }),
                },
                record.sessionId,
                workspace.id,
                true,
              );
              restoreSessionSummary(record);
            },
          },
          sessionId,
          workspaceId,
        ),
      mutateCoordination,
    );
    coordinators = coordinatorAdmission;
    const listenStarted = Date.now();
    const hostControlToken =
      (options.host ?? '127.0.0.1') === '127.0.0.1' && !options.contained
        ? Hex.encode(cliHost.hostCrypto.randomBytes(32))
        : undefined;
    const savedPresets = createRecoveryCache<Awaited<ReturnType<typeof readPresetsConfig>>>('in-flight');
    const resolveSavedPlacement = async (record: OpenSessionRecord) => {
      const { workspaceId, sessionId } = record;
      const workspace = hub.workspaces().find((candidate) => candidate.id === workspaceId);
      const generation = watchGeneration;
      const savedGeneration = openSessions.get(sessionId)?.generation;
      const samePlacement = () => {
        const saved = openSessions.get(sessionId);
        return (
          saved !== undefined &&
          saved.generation === savedGeneration &&
          saved.workspaceId === workspaceId &&
          saved.cwd === record.cwd &&
          saved.groupingRoot === record.groupingRoot &&
          saved.repoRoot === record.repoRoot
        );
      };
      const attempt = hub.lifecycle.snapshot(sessionId)?.attemptId;
      const current = () =>
        sandboxIdentity === undefined &&
        !router?.owns(sessionId) &&
        !router?.contains(workspaceId) &&
        samePlacement() &&
        !hub.session(sessionId) &&
        (hub.lifecycle.opening(sessionId)
          ? reviving.has(sessionId)
          : hub.lifecycle.snapshot(sessionId)?.attemptId === attempt) &&
        generation === watchGeneration &&
        hub.workspaces().some((w) => w.id === workspaceId && w.root === workspace?.root && servedOnHost(w));
      if (!workspace || !current() || (record.groupingRoot !== undefined && record.groupingRoot !== workspace.root))
        throw new Error('Saved workspace unavailable.');
      const root = workspace.root;
      const owner = await resolveWorkspaceRoot(record.cwd);
      if ((record.repoRoot !== undefined && record.repoRoot !== owner) || !current())
        throw new Error('Saved checkout unavailable.');
      return { root, current, ownership: { sessionId, workspaceRoot: owner, workspaceId, groupingRoot: root } };
    };
    const resolveSavedSelection = async (record: OpenSessionRecord) => {
      const { root, current, ownership } = await resolveSavedPlacement(record);
      const { selection, origin } = await readResumeMetadata(
        platform.sessions,
        record.sessionId,
        platform.path ?? cliHost.path,
        ownership,
      );
      if (!selection || !current()) throw new Error('Saved selection unavailable.');
      const { preset } = selection;
      if (!preset || preset === UNSELECTED_LAYERS_PRESET) throw new Error('Saved preset unavailable.');
      // A saved loader gets only host-admitted configuration paths, never the host's secrets or workspace overrides.
      const { PO_HOME, PI_CODING_AGENT_DIR } = baseEnvironment;
      const configEnvironment = Object.freeze({
        ...(PO_HOME === undefined ? {} : { PO_HOME }),
        ...(PI_CODING_AGENT_DIR === undefined ? {} : { PI_CODING_AGENT_DIR }),
      });
      const config = await savedPresets.get(JSON.stringify([watchGeneration, root]), () =>
        readPresetsConfig(hostFiles, root, BACKGROUND_CONTEXT, {
          path: configPathApi,
          homeDirectory,
          environment: configEnvironment,
        }),
      );
      if (!current()) throw new Error('Saved selection changed.');
      const activeLayers = resolveLayers(config, preset);
      if (!(await bundler.compositions(root)).some((composition) => composition.preset?.name === preset))
        throw new Error('Saved preset unavailable.');
      const receipts = selection.state?.[PO_EXTENSIONS_STATE] ?? [];
      let extraLayers: string[] = [];
      if (receipts.length) {
        // Match the live host's offers against measured session packages, never trust layer names from storage.
        const entries = await bundler.packageEntries(root, 'session');
        const offers = Object.entries(config.layers).flatMap(([layer, source]) => {
          if (layer === 'default' || !source.filePath || path.dirname(source.filePath) !== path.join(root, PO_DIR))
            return [];
          const packages = entries
            .filter((entry) => entry.scopes.includes('session') && entry.owners.some((owner) => owner.layer === layer))
            .map(({ packageName, contentRevision }) => ({ packageName, contentRevision: contentRevision ?? null }));
          return packages.length ? [{ layer, packages }] : [];
        });
        extraLayers = approvedExtensionLayers(receipts, offers).filter((layer) => !activeLayers.includes(layer));
      }
      if (!current()) throw new Error('Saved selection changed.');
      return {
        root,
        ownership,
        preset,
        activeLayers: [...activeLayers, ...extraLayers],
        extraLayers,
        configEnvironment,
        agentDirectory: origin.directories?.agentDirectory,
        artifactDirectory: origin.directories?.artifactDirectory,
        current,
      };
    };
    const readSavedPage: NonNullable<HeadlessServerOptions['readDormantTranscript']> = async (
      record,
      request,
      context,
    ) => {
      const workspace = hub.workspaces().find((candidate) => candidate.id === record.workspaceId);
      if (
        !workspace ||
        (workspace.sandbox && workspace.available === false) ||
        (sandboxIdentity?.workspaceId !== undefined && sandboxIdentity.workspaceId !== record.workspaceId)
      )
        throw new Error('Saved transcript unavailable.');
      if (workspace.sandbox && router?.contains(record.workspaceId))
        return router.readTranscript(record.sessionId, request, record.workspaceId);
      // Host history needs no admitted workspace: the placement checks below and in the reader are what admit it.
      if (workspace.sandbox || router?.contains(record.workspaceId) || router?.owns(record.sessionId))
        throw new Error('Saved transcript unavailable.');
      const workspaceRoot = workspace.root;
      if (!workspaceRoot || (record.groupingRoot !== undefined && record.groupingRoot !== workspaceRoot))
        throw new Error('Saved transcript unavailable.');
      const owner = await resolveWorkspaceRoot(record.cwd);
      if (record.repoRoot !== undefined && record.repoRoot !== owner)
        throw new Error('Saved transcript checkout has changed.');
      const ownership = {
        sessionId: record.sessionId,
        workspaceRoot: owner,
        workspaceId: record.workspaceId,
        groupingRoot: workspaceRoot,
      };
      if (request.format === 'activity-run-v1')
        return readActivityRunSqlite(
          platform.sessions,
          record.sessionId,
          {
            groupCursor: request.cursor ?? '',
            ...(request.direction === undefined ? {} : { direction: request.direction }),
            ...(request.limit === undefined ? {} : { limit: request.limit }),
          },
          context,
          ownership,
        );
      if (request.format === 'items-v1')
        return readTranscriptItemsSqlite(platform.sessions, record.sessionId, request, context, ownership);
      return request.format === 'grouped-v1'
        ? readGroupedSqliteTranscript(platform.sessions, record.sessionId, request, context, ownership)
        : readSqliteTranscript(platform.sessions, record.sessionId, request, context, ownership);
    };
    // Keep original route errors (notably stale cursors) across the Promise boundary.
    const runSaved = async <A>(operation: Effect.Effect<A, Cause.UnknownError, Scope.Scope>) => {
      const result = await hostRuntime.runPromise(Effect.result(Effect.scoped(operation)));
      if (result._tag === 'Failure') throw result.failure.cause;
      return result.success;
    };
    // Share only concurrent metadata/config reads for the same immutable record. Each
    // plugin still authorizes its own request and validates placement before publishing.
    const selectionReads = new WeakMap<OpenSessionRecord, ReturnType<typeof resolveSavedSelection>>();
    const sharedSavedSelection = (record: OpenSessionRecord) => {
      const pending = selectionReads.get(record);
      if (pending) return pending;
      const read = resolveSavedSelection(record).finally(() => selectionReads.delete(record));
      selectionReads.set(record, read);
      return read;
    };
    const savedSession = await hostRuntime.runPromise(
      Scope.provide(savedSessionsScope)(
        makeSavedSessionServices({
          // Share the reader, never the request's authorization, cursor or result.
          reader: (record) => ({
            transcript: readSavedPage.bind(undefined, record),
            selection: () => sharedSavedSelection(record),
          }),
          open: (record) =>
            Effect.tryPromise({
              try: () => reviveRecord(record, { manual: true }),
              catch: (cause) => new Cause.UnknownError(cause),
            }),
        }),
      ),
    );
    invalidateSavedSessions = (record) => hostRuntime.runPromise(savedSession.invalidate(record));
    const readSavedSelectionForRequest = (record: OpenSessionRecord) =>
      runSaved(
        Effect.flatMap(savedSession(record).loader, (reader) =>
          Effect.tryPromise({
            try: reader.selection,
            catch: (cause) => new Cause.UnknownError(cause),
          }),
        ),
      );
    // Limit simultaneous journal reads and git children. Never queue a rail of stale requests.
    const summaryGit = createRecoveryCache<Awaited<ReturnType<typeof readSessionGitStatus>>>('in-flight');
    let summaryReads = 0;
    const loadDormantRecoveryCatalog = async (record: OpenSessionRecord) => {
      const workspace = hub.workspaces().find(({ id }) => id === record.workspaceId);
      if (!workspace || workspace.available === false) {
        throw new DormantRecoveryError({ status: 409, message: 'The session workspace is unavailable.' });
      }
      const parent = await hub.sessionParentScope(workspace.id);
      const scope = sessionProfileScope({
        workspaceId: workspace.id,
        workspaceKind: workspace.kind === 'session' ? 'session' : undefined,
      });
      const configRoot = workspace.kind === 'session' ? (record.repoRoot ?? record.cwd) : workspace.root;
      const configHome = homeDirectory;
      const configEnv = baseEnvironment;
      const deadline = createDeadline(signal, PROFILE_RESOLUTION_TIMEOUT_MS, invocation);
      try {
        const managed = await loadProfileManagementCatalogAsync(
          hostFiles,
          configRoot,
          withAbortSignal(deadline.signal, BACKGROUND_CONTEXT),
          configHome,
          configEnv,
          configPathApi,
        ).catch((error: unknown) => {
          throw new DormantRecoveryError({
            status: 503,
            message: 'The profile catalog is not ready yet. Try again shortly.',
            cause: error,
          });
        });
        const sources = readProfileSources(parent, scope);
        if (sources !== undefined) {
          const waited = await deadline
            .within((waitSignal) => sources.ready(scope, waitSignal))
            .catch((error: unknown) => {
              throw new DormantRecoveryError({
                status: 503,
                message: 'The profile catalog is not ready yet. Try again shortly.',
                cause: error,
              });
            });
          if (waited.status === 'timeout') {
            throw new DormantRecoveryError({
              status: 503,
              message: 'The profile catalog is not ready yet. Try again shortly.',
            });
          }
        }
        const files = managed.profiles.map((entry) => entry.profile);
        const merged = mergeProfiles(files, sources);
        let staleProfileName: string | undefined;
        if (
          isProvenOwnerIdentity(record.appliedProfile) &&
          merged.some((candidate) => candidate.name === record.appliedProfile?.name)
        ) {
          const staged = await candidateOwnerIdentity(
            platform.path ?? cliHost.path,
            files,
            managed,
            sources,
            scope,
            configRoot,
            record.appliedProfile.name,
          );
          if (
            staged?.owner === undefined ||
            !isProvenOwnerIdentity(staged.owner) ||
            profileOwnerKey(staged.owner) !== profileOwnerKey(record.appliedProfile)
          ) {
            staleProfileName = record.appliedProfile.name;
          }
        }
        let presets: string[] = [];
        try {
          presets = Object.keys(
            (
              await readPresetsConfig(hostFiles, configRoot, BACKGROUND_CONTEXT, {
                path: configPathApi,
                homeDirectory: configHome,
                environment: configEnv,
              })
            ).preset,
          ).sort();
        } catch {
          presets = [];
        }
        let domains: string[] = [];
        try {
          domains = [
            ...new Set(
              await listDomainNamesAsync(
                hostFiles,
                configRoot,
                BACKGROUND_CONTEXT,
                configHome,
                configEnv,
                configPathApi,
              ),
            ),
          ].sort();
        } catch {
          domains = [];
        }
        return {
          catalog: {
            profiles: [...new Set(merged.map((profile) => profile.name))].sort(),
            presets,
            domains,
          },
          staleProfileName,
        };
      } finally {
        deadline.dispose();
      }
    };
    const checkDormantRecovery = async (record: OpenSessionRecord): Promise<PoSessionRecoveryCheckResult> => {
      const current = dormantRecordFor(record.sessionId);
      if (current === undefined || hub.session(record.sessionId) !== undefined) {
        throw new DormantRecoveryError({ status: 404, message: 'Dormant session not found.' });
      }
      const meta = await readResumeMetadata(platform.sessions, record.sessionId, platform.path ?? cliHost.path);
      const { catalog, staleProfileName } = await loadDormantRecoveryCatalog(current);
      return buildDormantRecoveryBlockers(meta.selection, catalog, staleProfileName);
    };
    const applyDormantRecovery = async (
      record: OpenSessionRecord,
      changes: readonly PoSessionRecoveryChange[],
    ): Promise<void> => {
      const current = dormantRecordFor(record.sessionId);
      if (current === undefined) {
        throw new DormantRecoveryError({ status: 404, message: 'Dormant session not found.' });
      }
      if (sessionManager.get(record.sessionId) !== undefined || reviving.has(record.sessionId)) {
        throw new DormantRecoveryError({
          status: 409,
          message: 'The session is already changing. Wait for it to finish.',
        });
      }
      if (changes.length === 0) {
        throw new DormantRecoveryError({ status: 400, message: 'Recovery apply requires at least one change.' });
      }
      const { catalog, staleProfileName } = await loadDormantRecoveryCatalog(current);
      if (sessionManager.get(record.sessionId) !== undefined || reviving.has(record.sessionId)) {
        throw new DormantRecoveryError({
          status: 409,
          message: 'The session is already changing. Wait for it to finish.',
        });
      }
      const persisted = await persistDormantSelection(
        platform.sessions,
        record.sessionId,
        changes,
        catalog,
        staleProfileName,
      );
      let updatedRecord = current;
      if (persisted.profileChanged && current.appliedProfile !== undefined) {
        const { appliedProfile: _removed, ...rest } = current;
        updatedRecord = rest;
        if (!(await openSessions.add(updatedRecord))) {
          throw new DormantRecoveryError({
            status: 409,
            message: 'The repaired session record could not be durably saved.',
          });
        }
      }
      await invalidateSavedSessions(updatedRecord);
      clearRevivalRetry(record.sessionId);
      pausedProfileSessions.delete(record.sessionId);
      await runSaved(savedSession(updatedRecord).resource);
    };
    cockpit = await serveHeadlessServer({
      accountRelay: {
        scope: (principal) => relayGrant?.scope(principal),
        includeCreated: async (principal, workspaceId, sessionId) =>
          (await relayGrant?.include(principal, workspaceId, sessionId)) ?? false,
      },
      hostControlToken,
      ...(hostControlToken ? { hostRegistries } : {}),
      publicOAuthRedirect: () => remoteRuntime?.oauthRedirects.current(),
      protocol: platform.protocol,
      clientDevices,
      environment: baseEnvironment,
      directories: { files: hostFiles, homeDirectory },
      ...(platform.privateDocuments === undefined ? {} : { privateDocuments: platform.privateDocuments }),
      ...(platform.attachmentFiles === undefined ? {} : { attachmentFiles: platform.attachmentFiles }),
      teamMode: teamHost.teamMode,
      audit: teamHost.audit,
      originHostId:
        (remoteRuntime?.calendarHostPair as ExecutionRoster | undefined)?.self()?.hostId ??
        webCompositions?.publicKey() ??
        hostRunId,
      teamIncarnation: teamHost.teamIncarnation,
      teamMember: teamHost.teamMember,
      notifyAttention: runtime.attentionPush ? async (event) => notifyAttention?.(event) : undefined,
      nodeConsultHost:
        runtime.nodeConsultPolicy &&
        bindNodeConsultHost({ ...runtime.nodeConsultPolicy, storage: bindNodeConsultStorage(hub) }),
      sessionShares: createSessionShares(openSessions, allDormant),
      readSessionAttention: async (sessionId, actorId, current) => {
        if (router?.owns(sessionId)) return undefined;
        const storage = await platform.sessions.openReadOnly(sessionId, BACKGROUND_CONTEXT);
        try {
          const reader = attentionReaderFor(storage, sessionId);
          if (!reader || !current()) return undefined;
          const accessEpoch = await hostRuntime.runPromise(reader.current(sessionId, actorId));
          return await hostRuntime.runPromise(reader.list({ sessionId, actorId, accessEpoch, current }));
        } finally {
          await storage.close(BACKGROUND_CONTEXT);
        }
      },
      port: options.webPort,
      ...(options.host === undefined ? {} : { host: options.host }),
      // A contained server answers only its host, which holds the token.
      ...(sandboxIdentity === undefined
        ? {}
        : {
            publicRoutes: false,
            humanInputAttribution: false,
            webSocketMaxPayload: CONTAINED_MAX_PAYLOAD_BYTES,
          }),
      headlessHub: hub,
      openingAdmissions,
      earlyPromptAdmission: true,
      token: attachToken,
      sessionMcp: createSessionMcpServer({
        path: platform.path ?? cliHost.path,
        fs: hostFiles,
        sqlite: platform.sqlite,
        hostCrypto: hostPlatform.hostCrypto,
        temporaryDirectory,
        activityDb: async () => {
          const ownerPackage = '@agimon-ai/po-session-mcp';
          const db = await readyDatabase(ownerPackage);
          if (!db) throw new Error('Session MCP activity database is not ready.');
          return scopedNamespace(db.namespace(sanitizePluginDbPrefix(ownerPackage), { ownerPackage }), db);
        },
        stateDir: serverDirectory,
        publicOrigin: remoteOrigin,
        invocation,
      }),
      createGeneralSession,
      ensureHomeCoordinator: (request) => coordinatorAdmission.ensureHome(request),
      addCoordinator: (workspaceId, profile) => coordinatorAdmission.add(workspaceId, profile),
      setSessionRole: async (sessionId, coordinator, review, assistant) =>
        (await coordinatorAdmission.setRole(sessionId, coordinator, review, assistant)) ?? { ok: true },
      isSessionPersisted: (sessionId, cwd) =>
        openSessions.list().some((record) => record.sessionId === sessionId && record.cwd === cwd),
      declaredWorkspaces: async (from) => {
        const root = await resolveWorkspaceRoot(from);
        const { declarations, notices } = await readWorkspaceDeclarations({
          path: configPathApi,
          fs: hostFiles,
          repositoryRoot: root,
          context: BACKGROUND_CONTEXT,
        });
        for (const message of notices) {
          if (declarationNotices.has(message)) continue;
          declarationNotices.add(message);
          notice(message);
        }
        const marker = await readWorkspaceMarkerAsync(root);
        return {
          root,
          declarations: declarations.map(({ name, instructions }) => {
            const record = workspaces
              .list()
              .find(
                (record) =>
                  record.declaration === name &&
                  (record.root === root || (marker !== undefined && (record.repositoryId ?? record.id) === marker)),
              );
            return {
              name,
              instructions,
              ...(record === undefined ? {} : { workspaceId: record.id }),
            };
          }),
        };
      },
      setWorkspaceInstructions: async (workspaceId, instructions) => {
        if (!workspaces.list().some((record) => record.id === workspaceId)) return { error: 'Workspace not found.' };
        if (workspaces.list().some((record) => record.id === workspaceId && record.kind === 'session'))
          return { error: 'The session backing workspace is managed by Po.' };
        await workspaces.setInstructions(workspaceId, instructions || undefined);
        const record = workspaces.list().find((record) => record.id === workspaceId);
        if (record === undefined) return { error: 'Workspace not found.' };
        const entry = hubEntry(
          record,
          hub.workspaces().find((workspace) => workspace.id === workspaceId)?.available === true,
        );
        hub.registerWorkspace(entry);
        return { workspace: entry };
      },
      positions: () => positionsService?.list() ?? [],
      progressSources: () => ({
        tasks: hostProfileSourcesContext?.resolve(PO_TASK_PROGRESS_CONTRACT),
        approvals: hostProfileSourcesContext?.resolve(PO_APPROVAL_PROGRESS_CONTRACT),
        feedback: hostProfileSourcesContext?.resolve(PO_FEEDBACK_PROGRESS_CONTRACT),
        blockers: hostProfileSourcesContext?.resolve(PO_BLOCKER_PROGRESS_CONTRACT),
        timeZone: (id) => {
          const host = hub.session(id)?.host;
          return host && sessionServiceRoots.get(host)?.resolve(PO_PERSON_TIME_ZONE_CONTRACT)?.read()?.timeZone;
        },
      }),
      positionResults: async () => (await positionResults?.read()) ?? [],
      workspaceCoordination: (visibleWorkspaceIds, owner) =>
        mutateCoordination(async () => {
          await rememberedWorkspacesRestoration;
          const visible = new Set(visibleWorkspaceIds);
          await refreshCoordinationDeclarations(workspaces.list().filter(({ id }) => visible.has(id)));
          const declarationErrors = new Map<string, string>();
          const records = workspaces.list();
          const available = availableWorkspaceIds();
          const reporting = repositoryReporting(records, coordinationByRoot, new Set(invalidDeclarationRoots.keys()));
          const reviews = owner
            ? records.flatMap((record) => {
                if (!visible.has(record.id)) return [];
                const error = invalidDeclarationRoots.get(record.root);
                if (error !== undefined) declarationErrors.set(record.id, error);
                const review = coordinationReview(records, record, available);
                return review === undefined ? [] : [review];
              })
            : [];
          const decisionBoundaries = new Map<
            string,
            {
              readonly decisionBoundary?: string;
              readonly decisionBoundaryRevision: number;
              readonly decisionBoundaryAuthor?: WorkspaceRecord['decisionBoundaryAuthor'];
              readonly reviewToken?: string;
            }
          >();
          const delegationAuthoritySummaries = new Map<
            string,
            NonNullable<ReturnType<typeof buildWorkspaceDelegationAuthoritySummary>>
          >();
          const nomineeWorkspaceIds = new Set<string>();
          for (const record of records) {
            const nomineeId = record.coordination?.delegationAuthorityWorkspaceId;
            if (nomineeId !== undefined && visible.has(nomineeId)) {
              nomineeWorkspaceIds.add(nomineeId);
            }
            if (!visible.has(record.id)) continue;
            const boundaryRevision = record.decisionBoundaryRevision ?? 0;
            decisionBoundaries.set(record.id, {
              ...(record.decisionBoundary === undefined ? {} : { decisionBoundary: record.decisionBoundary }),
              decisionBoundaryRevision: boundaryRevision,
              ...(record.decisionBoundaryAuthor === undefined
                ? {}
                : { decisionBoundaryAuthor: record.decisionBoundaryAuthor }),
              ...(owner
                ? { reviewToken: decisionBoundaryReviewToken(coordinationHostBinding, record.id, boundaryRevision) }
                : {}),
            });
            const delegationSummary = buildWorkspaceDelegationAuthoritySummary({
              records,
              coordinator: record,
              availableWorkspaceIds: available,
              reportingByWorkspace: reporting,
              hasSeatIncumbent: (workspaceId) => coordinatorIncumbentSessionId(workspaceId) !== undefined,
              hostBinding: coordinationHostBinding,
            });
            if (delegationSummary !== undefined) {
              delegationAuthoritySummaries.set(record.id, delegationSummary);
            }
          }
          return {
            reviews,
            declarationErrors,
            decisionBoundaries,
            delegationAuthority: delegationAuthoritySummaries,
            nomineeWorkspaceIds,
          };
        }),
      setWorkspaceDecisionBoundary: (workspaceId, decisionBoundary, reviewToken) =>
        mutateCoordination(async () => {
          await rememberedWorkspacesRestoration;
          return await workspaces.withLock(async (tx) => {
            const previous = lockedWorkspaceRecords;
            lockedWorkspaceRecords = tx.latest;
            try {
              const record = tx.latest.find((workspace) => workspace.id === workspaceId);
              if (record === undefined) return { error: 'Workspace not found.', status: 404 as const };
              const currentRevision = record.decisionBoundaryRevision ?? 0;
              const expectedToken = decisionBoundaryReviewToken(coordinationHostBinding, workspaceId, currentRevision);
              if (expectedToken !== reviewToken) {
                return { error: 'The decision boundary changed. Refresh it before submitting.', stale: true as const };
              }
              let result;
              try {
                result = await tx.setDecisionBoundary(
                  workspaceId,
                  decisionBoundary,
                  { kind: 'owner' },
                  currentRevision,
                );
              } catch (error) {
                return {
                  error: error instanceof Error ? error.message : 'Invalid decision boundary.',
                  status: 400 as const,
                };
              }
              lockedWorkspaceRecords = tx.latest;
              if (!result.ok) {
                if (result.reason === 'stale') {
                  return {
                    error: 'The decision boundary changed. Refresh it before submitting.',
                    stale: true as const,
                  };
                }
                return { error: 'Workspace not found.', status: 404 as const };
              }
              refreshWorkspaces();
              hub.bumpRevision?.(WORKSPACE_COORDINATION_REVISION);
              const entry = hub.workspaces().find((workspace) => workspace.id === workspaceId);
              return entry === undefined
                ? { error: 'Workspace not found.', status: 404 as const }
                : { workspace: entry };
            } finally {
              lockedWorkspaceRecords = previous;
            }
          });
        }),
      setWorkspaceDelegationAuthority: (workspaceId, nomineeWorkspaceId, reviewToken) =>
        mutateCoordination(async () => {
          await rememberedWorkspacesRestoration;
          await refreshCoordinationDeclarations(workspaces.list());
          return await workspaces.withLock(async (tx) => {
            const previous = lockedWorkspaceRecords;
            lockedWorkspaceRecords = tx.latest;
            try {
              const records = tx.latest;
              const record = records.find((workspace) => workspace.id === workspaceId);
              if (record === undefined) return { error: 'Workspace not found.', status: 404 as const };
              if (record.coordination === undefined) {
                return {
                  error: 'Approve repository coordination before nominating delegation authority.',
                  status: 409 as const,
                };
              }
              const currentRevision = record.coordination.coordinationRevision ?? 1;
              const currentEpoch = record.delegationAuthorityEpoch ?? 0;
              const currentNominee = record.coordination.delegationAuthorityWorkspaceId ?? null;
              const expectedToken = delegationAuthorityReviewToken(
                coordinationHostBinding,
                workspaceId,
                currentRevision,
                currentEpoch,
                currentNominee,
              );
              if (expectedToken !== reviewToken) {
                return { error: 'Delegation authority changed. Refresh it before submitting.', stale: true as const };
              }
              if (nomineeWorkspaceId !== null) {
                const available = availableWorkspaceIds();
                const reporting = repositoryReporting(
                  records,
                  coordinationByRoot,
                  new Set(invalidDeclarationRoots.keys()),
                );
                const summary = buildWorkspaceDelegationAuthoritySummary({
                  records,
                  coordinator: record,
                  availableWorkspaceIds: available,
                  reportingByWorkspace: reporting,
                  hasSeatIncumbent: (id) => coordinatorIncumbentSessionId(id) !== undefined,
                  hostBinding: coordinationHostBinding,
                });
                if (summary === undefined || !summary.eligibleWorkspaceIds.includes(nomineeWorkspaceId)) {
                  return {
                    error: 'Selected workspace is not an eligible member of this approved repository chart.',
                    status: 409 as const,
                  };
                }
              }
              const result = await tx.setDelegationAuthority(workspaceId, nomineeWorkspaceId, currentRevision);
              lockedWorkspaceRecords = tx.latest;
              if (!result.ok) {
                if (result.reason === 'stale') {
                  return { error: 'Delegation authority changed. Refresh it before submitting.', stale: true as const };
                }
                if (result.reason === 'not_found') return { error: 'Workspace not found.', status: 404 as const };
                return {
                  error: 'Selected workspace is not an eligible member of this approved repository chart.',
                  status: 409 as const,
                };
              }
              await notifyNominationChanged(workspaceId);
              refreshWorkspaces();
              hub.bumpRevision?.(WORKSPACE_COORDINATION_REVISION);
              const entry = hub.workspaces().find((workspace) => workspace.id === workspaceId);
              return entry === undefined
                ? { error: 'Workspace not found.', status: 404 as const }
                : { workspace: entry };
            } finally {
              lockedWorkspaceRecords = previous;
            }
          });
        }),
      setWorkspaceCoordination: (workspaceId, coordination, reviewToken) =>
        mutateCoordination(async () => {
          await rememberedWorkspacesRestoration;
          await refreshCoordinationDeclarations(workspaces.list());
          return await workspaces.withLock(async (tx) => {
            const previous = lockedWorkspaceRecords;
            lockedWorkspaceRecords = tx.latest;
            try {
              const records = tx.latest;
              const record = records.find((workspace) => workspace.id === workspaceId);
              const review =
                record === undefined ? undefined : coordinationReview(records, record, availableWorkspaceIds());
              if (record === undefined || review?.reviewToken !== reviewToken)
                return { error: 'The review changed. Refresh it before submitting.', stale: true as const };
              if (coordination === null) {
                if (!review.permittedActions.clear) return { error: 'There is no repository approval to clear.' };
              } else {
                if (!review.permittedActions.approve)
                  return {
                    error:
                      review.unresolvedError ??
                      'The repository coordinator and all declared members must be available.',
                  };
                if (
                  review.proposedMemberIds.length !== coordination.members.length ||
                  !review.proposedMemberIds.every((member) => coordination.members.includes(member))
                )
                  return { error: 'Approve exactly the workspace IDs in the reviewed proposal.' };
              }
              await tx.setCoordination(
                workspaceId,
                coordination === null ? undefined : { root: record.root, members: coordination.members },
              );
              lockedWorkspaceRecords = tx.latest;
              await notifyNominationChanged(workspaceId);
              notice(
                coordination === null
                  ? `Repository coordination for '${record.name ?? record.id}' was cleared.`
                  : `Repository coordination for '${record.name ?? record.id}' was approved for ${JSON.stringify(coordination.members)}.`,
              );
              refreshWorkspaces();
              hub.bumpRevision?.(WORKSPACE_COORDINATION_REVISION);
              const entry = hub.workspaces().find((workspace) => workspace.id === workspaceId);
              return entry === undefined ? { error: 'Workspace not found.' } : { workspace: entry };
            } finally {
              lockedWorkspaceRecords = previous;
            }
          });
        }),
      listSandboxes: () => {
        const resolved = resolveDefaultSandbox(sandboxes);
        return {
          providers: sandboxProvidersByPriority(sandboxes.list()).map((provider) => {
            const report = provider.availability?.();
            return {
              id: provider.id,
              ...(provider.label === undefined ? {} : { label: provider.label }),
              ...(provider.priority === undefined ? {} : { priority: provider.priority }),
              available: provider.availability === undefined || report?.available === true,
              ...(provider.availability !== undefined && report === undefined ? { pending: true } : {}),
              ...(report !== undefined && !report.available ? { reason: report.reason } : {}),
            };
          }),
          ...(resolved.kind === 'resolved' ? { defaultId: resolved.provider.id } : {}),
        };
      },
      setWorkspaceSandbox: (workspaceId, requested) =>
        mutateCoordination(async () => {
          const record = workspaces.list().find((workspace) => workspace.id === workspaceId);
          if (record === undefined) return { error: 'Workspace not found.' };
          if (record.kind === 'session') return { error: 'The session backing workspace is managed by Po.' };
          let sandbox = requested;
          if (sandbox === PO_DEFAULT_SANDBOX) {
            // Only a concrete provider id is ever stored.
            const resolved = resolveDefaultSandbox(sandboxes);
            if (resolved.kind === 'pending')
              return { error: 'Sandbox providers are still checking availability. Try again in a moment.' };
            if (resolved.kind === 'unavailable') return { error: resolved.reason };
            sandbox = resolved.provider.id;
          }
          if (sandbox !== null && sandboxes.get(sandbox) === undefined)
            return { error: `Sandbox provider '${sandbox}' is not registered.` };
          // Refuse before any session moves: a sandbox that cannot start would strand them until it comes back.
          const blocked =
            sandbox === null || sandbox === record.sandbox ? undefined : sandboxes.get(sandbox)?.availability?.();
          if (blocked !== undefined && !blocked.available) return { error: blocked.reason };
          const previous = record.sandbox;
          // Asking again for the provider whose start failed starts it again; a failed stop never restarts it.
          const lastTransition = sandboxTransitions.get(workspaceId);
          const retryingFailed =
            sandbox !== null &&
            sandbox === previous &&
            ((lastTransition?.sandboxState === 'failed' && lastTransition.failedDirection !== 'off') ||
              (lastTransition?.failedDirection !== 'off' &&
                sandboxes.get(sandbox)?.status?.(workspaceId)?.state === 'failed'));
          const switchingOff = previous !== undefined && previous !== (sandbox ?? undefined);
          const switchingOn = sandbox !== null && (sandbox !== previous || retryingFailed);
          const offProvider = switchingOff ? handoffProvider(sandboxes.get(previous)) : undefined;
          const onProvider = switchingOn && sandbox !== null ? handoffProvider(sandboxes.get(sandbox)) : undefined;
          const failed = (error: unknown, failedDirection: 'on' | 'off'): void => {
            sandboxTransitions.set(workspaceId, {
              sandboxState: 'failed',
              sandboxReason: errorMessage(error),
              failedDirection,
            });
            refreshWorkspace(workspaceId);
          };
          // Sessions follow the workspace out: the host lets go of its mirrors, the sandbox stops, and only then do its
          // sessions move back to the host.
          if (offProvider !== undefined && handoff !== undefined) {
            sandboxTransitions.set(workspaceId, { sandboxState: 'stopping' });
            refreshWorkspace(workspaceId);
            try {
              await router?.release(workspaceId);
              for (const sessionId of await handoff.switchOff(record, offProvider)) hub.notifyDormantChanged(sessionId);
            } catch (error) {
              failed(error, 'off');
              // Linked again if its sandbox still runs.
              router?.start();
              return {
                error: `The workspace's sessions could not leave its sandbox: ${errorMessage(error)}`,
              };
            }
          }
          sandboxTransitions.delete(workspaceId);
          // Recorded before the handover, so no new session of the workspace starts on the host meanwhile.
          await workspaces.setSandbox(workspaceId, sandbox ?? undefined);
          const updated = workspaces.list().find((workspace) => workspace.id === workspaceId) ?? record;
          // A sandboxed workspace is unavailable on the host until its sandbox links. A cleared one is admitted again
          // as a local workspace.
          if (updated.sandbox !== undefined) {
            if (onProvider !== undefined && handoff !== undefined)
              sandboxTransitions.set(workspaceId, { sandboxState: 'starting' });
            const entry = hubEntry(updated, router?.connected(workspaceId) === true);
            hub.registerWorkspace(entry);
            // A sandboxed workspace's host copy no longer runs host surfaces.
            hostServicesChanged();
            if (onProvider !== undefined && handoff !== undefined) {
              // Saved host sessions and their records move into the sandbox, then it starts. Live host sessions follow
              // as they close; the host scope stays for them, without reloads.
              try {
                for (const sessionId of await handoff.switchOn(updated, onProvider))
                  hub.notifySessionRemoved(sessionId);
              } catch (error) {
                failed(error, 'on');
                return {
                  error: `The workspace's sandbox did not start: ${errorMessage(error)}`,
                };
              }
              // Starting until the host links to it, then running.
              router?.start();
            }
            return {
              workspace: hub.workspaces().find((workspace) => workspace.id === workspaceId) ?? entry,
            };
          }
          if (servedWorkspaces.has(workspaceId)) {
            const entry = hubEntry(updated, true);
            hub.registerWorkspace(entry);
            hostServicesChanged();
            return { workspace: entry };
          }
          // Registered unavailable first, so admission serves the scope instead of answering the sandboxed entry.
          hub.registerWorkspace(hubEntry(updated, false));
          const admitted = await admitWorkspace(updated.root, {
            declaration: updated.declaration,
            workspaceId: updated.id,
          });
          return {
            workspace: hub.workspaces().find((workspace) => workspace.id === workspaceId) ?? admitted,
          };
        }),
      workspaceHistory: async (workspaceId, window) =>
        router?.contains(workspaceId) === true
          ? ((await router.history(workspaceId, window?.containerQuery)) as Awaited<
              ReturnType<typeof savedHistory>
            >[number]['summary'][])
          : (await savedHistory(workspaceId, window)).map((record) => record.summary),
      resumeWorkspaceSession: async (workspaceId, targetSessionId) => {
        if (router?.contains(workspaceId) === true) return router.resumeWorkspace(workspaceId, targetSessionId);
        const key = `${workspaceId}\0${targetSessionId}`;
        const pending = workspaceResumes.get(key);
        if (pending) return pending;
        const resume = (async () => {
          const [target] = await savedHistory(workspaceId, { limit: 1, include: (id) => id === targetSessionId });
          if (!target)
            throw new Error('Saved Pi 1.0 session not found in this workspace. Earlier sessions cannot be resumed.');
          if (!(await pathExists(hostFiles, target.execution.cwd, BACKGROUND_CONTEXT)))
            throw new Error(sessionFolderGone(target.execution.cwd));
          await validateExecution(target.execution, workspaceId);
          await openSession(
            {
              cwd: target.execution.cwd,
              name: target.summary.name ?? 'untitled',
              ...(target.execution.parentSessionId ? { parentSessionId: target.execution.parentSessionId } : {}),
              ...(target.execution.sessionProvenance ? { sessionProvenance: target.execution.sessionProvenance } : {}),
              ...(target.execution.interaction === undefined ? {} : { interaction: target.execution.interaction }),
            },
            target.summary.id,
            workspaceId,
            false,
            undefined,
            undefined,
            {},
          );
          return target.summary.id;
        })();
        workspaceResumes.set(key, resume);
        try {
          return await resume;
        } finally {
          workspaceResumes.delete(key);
        }
      },
      sessionHistory: async (session, window) => {
        // A container session's history lives in its container.
        if (router?.mirror(session.id) !== undefined)
          return router.sessionHistory(session.id, window?.containerQuery) as ReturnType<typeof listSavedSessions>;
        const workspaceRoot = hub.workspaces().find((workspace) => workspace.id === session.workspaceId)?.root;
        if (!workspaceRoot) throw new Error('Session workspace not found.');
        return listSavedSessions(
          platform.sessions,
          workspaceRoot,
          await sessionRemoval.hidden(hub.snapshot().map((active) => active.id)),
          session.workspaceId,
          unreadableHistory,
          window,
        );
      },
      readDormantApi: async (record, basePath, request, authorized) => {
        if (!authorized()) return undefined;
        const selection = await readSavedSelectionForRequest(record);
        const current = () => selection.current() && authorized();
        let environment: Readonly<Record<string, string | undefined>> = selection.configEnvironment;
        if (basePath === 'artifacts') {
          if (!selection.artifactDirectory || path.basename(selection.artifactDirectory) !== record.sessionId)
            return undefined;
          const directory = await hostFiles.canonicalPath(selection.artifactDirectory, BACKGROUND_CONTEXT);
          if (!directory.ok || directory.value !== selection.artifactDirectory) return undefined;
          environment = Object.freeze({ ...environment, [PO_SESSION_ARTIFACT_DIR]: directory.value });
        }
        if (!current() || selection.agentDirectory !== piAgentDirectory(environment, homeDirectory, cliHost.path))
          return undefined;
        const response = await bundler.readDormantApi(
          selection.root,
          selection,
          basePath,
          {
            readContext: makeAdmittedSessionReadContext({
              record,
              sessionId: selection.ownership.sessionId,
              workspaceId: selection.ownership.workspaceId,
              revision: String(watchGeneration),
              signal: request.signal,
              ...(basePath === 'artifacts' ? { artifactRoot: environment[PO_SESSION_ARTIFACT_DIR] } : {}),
            }),
            sessionId: record.sessionId,
            cwd: record.cwd,
            homeDirectory,
            environment,
            files: platform.env(record.cwd),
            path: cliHost.path,
            request,
          },
          current,
          () => readSavedChildRuns(platform.sessions, selection.ownership),
        );
        if (current()) return response;
        await response?.body?.cancel();
        return undefined;
      },
      readDormantReceipt: async (record, clientRequestId, actorKey, authorized) => {
        if (!authorized()) return;
        const { current, ownership } = await resolveSavedPlacement(record);
        if (!current() || !authorized()) return;
        const receipt = await readSavedPromptReceipt(
          platform.sessions,
          ownership,
          clientRequestId,
          actorKey,
          BACKGROUND_CONTEXT,
        );
        return current() && authorized() ? receipt?.receiptId : undefined;
      },
      readDormantSummary: async (record, authorized) => {
        if (!authorized() || summaryReads >= 4) return undefined;
        summaryReads++;
        try {
          const { current, ownership } = await resolveSavedPlacement(record);
          if (!authorized()) return undefined;
          // One newest entry validates journal identity and placement before running git.
          const page = await readSqliteTranscript(
            platform.sessions,
            record.sessionId,
            { limit: 1 },
            BACKGROUND_CONTEXT,
            ownership,
          );
          if (!current() || !authorized()) return undefined;
          const entry = page.entries[0];
          const timestamp = entry && typeof entry === 'object' && 'timestamp' in entry ? entry.timestamp : undefined;
          const updatedAt = typeof timestamp === 'number' && timestamp > 0 ? new Date(timestamp).toJSON() : undefined;
          const git = await summaryGit.get(record.cwd, () =>
            readSessionGitStatus(record.cwd, platform.env(record.cwd)),
          );
          if (!current() || !authorized()) return undefined;
          return { ...(git && { git }), ...(updatedAt && { updatedAt }) };
        } finally {
          summaryReads--;
        }
      },
      readDormantNativeSidebar: async (record, authorized) => {
        if (!authorized()) return undefined;
        const { root, preset, extraLayers, current } = await readSavedSelectionForRequest(record);
        if (!current() || !authorized()) return undefined;
        const composition = publishSavedNativeMount?.(record.sessionId, root, preset, extraLayers);
        if (!composition) return undefined;
        const { uiEntry: _uiEntry, ...sidebar } = composition;
        return compositionToWire(sidebar);
      },
      readDormantSidebar: async (record, authorized) => {
        if (!authorized()) return undefined;
        const selection = await readSavedSelectionForRequest(record);
        const { root, preset, extraLayers, current } = selection;
        if (!current() || !authorized()) return undefined;
        // Layout follows the preset. A saved GET loader is required for data, not for a slot.
        return compositionToWire(publishSavedWebMount?.(record.sessionId, root, preset, extraLayers));
      },
      readDormantTranscript: (record, request, context) =>
        runSaved(
          Effect.flatMap(savedSession(record).loader, (reader) =>
            Effect.tryPromise({
              try: () => reader.transcript(request, context),
              catch: (cause) => new Cause.UnknownError(cause),
            }),
          ),
        ),
      moveSession: (sessionId, workspaceId) => {
        if (hub.lifecycle.opening(sessionId) !== undefined || reviving.has(sessionId))
          return Promise.reject(new Error('The session is already reopening.'));
        if (router?.owns(sessionId) === true) return Promise.reject(new Error('Container sessions cannot be moved.'));
        const moving = coordinatorAdmission.moveSession(sessionId, workspaceId);
        reviving.set(sessionId, { promise: moving });
        // Callers get the failure through `moving`; this only keeps the cleanup chain from rejecting unhandled.
        void moving.finally(() => reviving.delete(sessionId)).catch(() => undefined);
        return moving;
      },
      restartSession: async (session) => {
        if (router?.mirror(session.id) !== undefined) {
          await router.restart(session.id);
          return;
        }
        const record = openSessions.get(session.id);
        if (session.workspaceId !== undefined) await ensureRememberedWorkspace(session.workspaceId);
        const workspaceRoot = hub
          .workspaces()
          .find((workspace) => workspace.id === session.workspaceId && workspace.available !== false)?.root;
        if (!workspaceRoot) throw new Error('Session workspace not found.');
        await hub.closeSession(session.id);
        try {
          await openSession(
            {
              cwd: session.cwd,
              name: session.name,
              ...(session.parentSessionId === undefined ? {} : { parentSessionId: session.parentSessionId }),
              ...(session.sessionProvenance === undefined ? {} : { sessionProvenance: session.sessionProvenance }),
              ...(session.workflowStep === undefined ? {} : { workflowStep: session.workflowStep }),
              requireCodeMode: record?.requireCodeMode,
              ...(session.interaction === undefined ? {} : { interaction: session.interaction }),
              ...(session.startedBy === undefined ? {} : { startedBy: session.startedBy }),
            },
            session.id,
            session.workspaceId,
          );
        } catch (error) {
          // The journal lease allows one writer, so the new host cannot open before the old
          // one closes. Keep the closed session as dormant so it can be revived after a fix.
          if (record !== undefined) {
            if (!(await openSessions.add(record))) throw new Error('Session restoration failed');
          }
          throw asError(error);
        }
      },
      resumeSession: async (session, targetSessionId) => {
        if (router?.mirror(session.id) !== undefined) return router.resume(session.id, targetSessionId);
        const workspaceId = session.workspaceId;
        if (!workspaceId || !hub.workspaces().some((workspace) => workspace.id === workspaceId))
          throw new Error('Session workspace not found.');
        const [target] = await savedHistory(workspaceId, { limit: 1, include: (id) => id === targetSessionId });
        if (!target)
          throw new Error('Saved Pi 1.0 session not found in this workspace. Earlier sessions cannot be resumed.');
        await validateExecution(target.execution, workspaceId);
        const closedRecord = openSessions.get(session.id);
        await hub.closeSession(session.id);
        try {
          await openSession(
            {
              cwd: target.execution.cwd,
              name: target.summary.name ?? 'untitled',
              ...(target.execution.parentSessionId ? { parentSessionId: target.execution.parentSessionId } : {}),
              ...(target.execution.sessionProvenance ? { sessionProvenance: target.execution.sessionProvenance } : {}),
              ...(target.execution.interaction === undefined ? {} : { interaction: target.execution.interaction }),
            },
            target.summary.id,
            workspaceId,
            false,
            undefined,
            undefined,
            {},
          );
        } catch (error) {
          // Same as restart: the session given up for the resume stays revivable.
          if (closedRecord !== undefined) {
            if (!(await openSessions.add(closedRecord))) throw new Error('Session restoration failed');
          }
          throw asError(error);
        }
        return target.summary.id;
      },
      dormantSessions: allDormant,
      removeDormantSession: (record: OpenSessionRecord) => markSessionRemoved(record.sessionId),
      removeSessionFiles: markSessionRemoved,
      // A contained server removes its sessions at once, so it lists none.
      ...(sandboxIdentity === undefined
        ? {
            removedSessions: async (workspaceId: string) => sessionRemoval.list(workspaceId),
            restoreRemovedSession: async (workspaceId: string, sessionId: string) =>
              sessionRemoval.restore(workspaceId, sessionId),
          }
        : {}),
      setDormantGroups: async (record: OpenSessionRecord, groups: readonly string[]) => {
        if (router?.owns(record.sessionId) === true) return router.setDormantGroups(record.sessionId, groups);
        if (!(await openSessions.add({ ...record, groups: [...groups] })))
          throw new Error('The session groups could not be durably recorded.');
      },
      setDormantAssistant: async (record: OpenSessionRecord, bot: PoSessionAssistant | null, revision: number) => {
        if (router?.owns(record.sessionId) === true) return router.setDormantAssistant(record.sessionId, bot, revision);
        // Re-read the stored record: the revision must still be the one the person saw.
        const stored = openSessions.get(record.sessionId);
        if (stored?.bot === undefined || (stored.botRevision ?? 0) !== revision - 1)
          throw new Error('The assistant settings changed. Reload and try again.');
        if (!(await openSessions.add({ ...stored, bot: bot === null ? {} : { ...bot }, botRevision: revision })))
          throw new Error('The assistant settings could not be durably recorded.');
      },
      prepareSubmitWorkspace: ensureRememberedWorkspace,
      dormantRecovery: true,
      reviveSession: async (
        record: OpenSessionRecord,
        options?: PoHubSessionReviveOptions,
      ): Promise<void | 'paused' | PoSessionRecoveryCheckResult> => {
        if (options?.recovery?.action === 'check') {
          return checkDormantRecovery(record);
        }
        if (options?.recovery?.action === 'apply') {
          await applyDormantRecovery(record, options.recovery.changes);
          return undefined;
        }
        if (options?.automatic) {
          const result = await reviveSession(record.sessionId, { automatic: true });
          return result === 'paused' ? 'paused' : undefined;
        }
        await runSaved(savedSession(record).resource);
      },
      acceptNetworkRelay: async (socket, url) => {
        if (!remoteRuntime?.acceptNetworkRelay) {
          socket.close();
          return;
        }
        await remoteRuntime.acceptNetworkRelay(socket, url);
      },
      requestNetwork: (request) => remoteRuntime?.requestNetwork?.(request) ?? Promise.resolve(undefined),
      requestAsset: (request) => webCompositions?.request(request) ?? Promise.resolve(undefined),
      remoteCompositions: (pluginIds) => publishRemoteCompositions(pluginIds),
      stagedUpdate: {
        available: () => stagedUpdate?.available === true,
        apply: async () => stagedUpdate?.apply(),
      },
      compositions: async ({ nativeClient }) => {
        if (nativeClient) await requestNativeBuild();
        // A sandboxed workspace has no host composition, and its folder is never read here.
        const workspaces = hub.workspaces().filter((workspace) => workspace.sandbox === undefined);
        const decision = {
          cwd: baseCwd,
          launchWorkspaceId,
          workspaces,
          homeDirectory,
          environment: baseEnvironment,
          notice,
        };
        const displayName = hostDisplayName(cliHost.hostname());
        return {
          ...(await remoteRuntime?.networkComposition?.()),
          ...(displayName ? { displayName } : {}),
          host: nativeClient ? null : compositionToWire(webCompositions?.get({ scope: 'host' })),
          nativeHost: nativeClient ? compositionToWire(webCompositions?.getNative({ scope: 'host' })) : null,
          publicKey: webCompositions?.publicKey(),
          shell: webCompositions?.shellTrust(),
          template: templateToWire(await resolveWebTemplateDecision(decision)),
          nativeTemplate: templateToWire(await resolveWebTemplateDecision({ ...decision, host: 'native' })),
          workspaces: await Promise.all(
            hub.workspaces().map(async (workspace) => {
              if (workspace.sandbox !== undefined)
                // Listed with no host plugins, so its sessions (mirrors with host compositions) still mount.
                return {
                  ...workspace,
                  webComposition: null,
                  nativeComposition: null,
                };
              const { providers } = (await remoteRuntime?.workspaceProviders?.(workspace.id)) ?? {};
              return {
                ...workspace,
                ...(providers === undefined
                  ? {}
                  : {
                      providers: providers.map((provider) => ({
                        ...provider,
                        operations: provider.operations.map(poScopedToWire),
                      })),
                    }),
                webComposition: nativeClient
                  ? null
                  : compositionToWire(
                      webCompositions?.get({
                        scope: 'workspace',
                        workspaceId: workspace.id,
                      }),
                    ),
                nativeComposition: nativeClient
                  ? compositionToWire(
                      webCompositions?.getNative({
                        scope: 'workspace',
                        workspaceId: workspace.id,
                      }),
                    )
                  : null,
              };
            }),
          ),
        };
      },
      telemetry,
      hostRunId,
      onNotice: notice,
    }).catch((error: unknown) => {
      reportRecovery({ phase: 'listen', trigger: 'boot', outcome: 'failure', duration_ms: Date.now() - listenStarted });
      throw error;
    });
    reportRecovery({ phase: 'listen', trigger: 'boot', outcome: 'success', duration_ms: Date.now() - listenStarted });
    reportStartupStage('http_listening');
    let collectorEndpoint: string | undefined;
    if (hostControlToken && new URL(cockpit.url).hostname === '127.0.0.1') {
      removeHostControl = await publishHostControl(cliHost.hostControlFiles, serverDirectory, {
        bootId: hostRunId,
        hostControlToken,
        port: Number(new URL(cockpit.url).port) || 80,
      });
      if (!sandboxIdentity && baseEnvironment.PO_SANDBOX_NO_LOGSINK !== '1') {
        collectorEndpoint = await ensureGlobalLogSink({
          cwd: baseCwd,
          env: { ...baseEnvironment, LOG_SINK_INSTANCE: 'global' },
          notice: rawNotice,
        });
      }
    }
    await deferredTelemetry.bind(collectorEndpoint);
    notice(`protocol on ${cockpit.url}/api/ws`);
    void remoteRuntime
      ?.startNetwork?.()
      .catch((error: unknown) => notice(`Account network unavailable: ${errorMessage(error)}`));
    // Containers that run or were taken back show their sessions, live and dormant, through mirrors.
    router?.start();
    // Removed sessions past their 7 days go now, then hourly; a one-shot automation run leaves them to the hub.
    if (automation === undefined && sandboxIdentity === undefined) sessionRemoval.start();
    const shutdownDeferred = Deferred.makeUnsafe<number>();
    const shutdown = cliHost.run(Deferred.await(shutdownDeferred));
    const resolveShutdown = (exitCode: number) => {
      Deferred.doneUnsafe(shutdownDeferred, Exit.succeed(exitCode));
    };
    requestRestart = () => {
      // A restart does not itself give an idle session work.
      const ids = openSessions
        .list()
        .map((record) => record.sessionId)
        .filter((id) => recoverySessionIds.has(id));
      persistRecovery = () => {};
      const details = {
        crashRestores: restorePlan.crashRestores,
        ...(recoveryTunnel === undefined ? {} : { tunnel: recoveryTunnel }),
      };
      recoveryWrites = recoveryFlusher.close().then(async () => {
        try {
          await writeRecycleFile(serverDirectory, ids, details);
        } catch (error) {
          notice(`Could not write the recycle file: ${error instanceof Error ? error.message : String(error)}`);
        }
        notice(`Restarting at idle to release superseded extension versions (${String(ids.length)} sessions reopen).`);
        resolveShutdown(RESTART_EXIT_CODE);
      });
    };
    const collectStartupCandidates = (records: readonly OpenSessionRecord[], recycledIds: readonly string[]) => {
      const assistants = new Set<string>();
      const ordinary = new Set(recycledIds);
      for (const record of records) {
        const id = record.sessionId;
        if (record.sessionProvenance === WORKFLOW_STEP_SESSION_PROVENANCE) {
          ordinary.delete(id);
          recoverySessionIds.delete(id);
        } else if (record.bot !== undefined && ordinary.has(id)) {
          assistants.add(id);
          ordinary.delete(id);
        }
      }
      return { assistantIds: [...assistants], ordinaryIds: [...ordinary] };
    };
    const { assistantIds, ordinaryIds } = collectStartupCandidates(
      allDormant(),
      restorePlan.blocked ? (recycled?.sessionIds ?? []) : restorePlan.sessionIds,
    );
    const startupCandidates = [...assistantIds, ...ordinaryIds];
    const startupSessionIds = restorePlan.blocked ? [] : startupCandidates;
    persistRecovery();
    if (restorePlan.blocked) {
      for (const id of startupCandidates) pauseRevival(id);
      notice(
        'Automatic crash restore paused after two attempts in 15 minutes. Sessions remain dormant; use Wake to retry.',
      );
    }
    const stop = (): void => {
      cleanShutdown = signal.reason !== 'crash';
      resolveShutdown(0);
    };
    signal.addEventListener('abort', stop, { once: true });
    if (signal.aborted) stop();
    // Start admission and both phases of recovery only after listen.
    recovering = true;
    rememberedWorkspacesRestoration = restoreRememberedWorkspaces(startupSessionIds);
    // Shutdown and coordination routes still observe the rejection through `rememberedWorkspacesRestoration`.
    void rememberedWorkspacesRestoration.finally(() => markDormantCatalogReady()).catch(() => undefined);
    startupQueued = Date.now();
    const restoredSessions = (async () => {
      try {
        await recoveryFlusher.flush();
      } finally {
        resolveRevivalReady!();
      }
      if (restorePlan.blocked) return;
      for (const sessionIds of [assistantIds, ordinaryIds]) {
        if (signal.aborted || shuttingDown) break;
        await reopenRecycledSessions(
          serverDirectory,
          async (sessionId) => {
            if (signal.aborted || shuttingDown || !recoverySessionIds.has(sessionId)) return;
            const record = dormantRecordFor(sessionId);
            try {
              if (record === undefined) throw new Error('its record is gone.');
              if (record.sessionProvenance === WORKFLOW_STEP_SESSION_PROVENANCE) {
                recoverySessionIds.delete(sessionId);
                return;
              }
              await reviveAutomatic(sessionId, true);
            } catch (error) {
              if (!hub.lifecycle.classify(error).retryable && !hub.session(sessionId))
                recoverySessionIds.delete(sessionId);
              if (!revivalRetries.has(sessionId) && !signal.aborted && !shuttingDown) throw asError(error);
            } finally {
              persistRecovery();
            }
          },
          (sessionId, error) =>
            notice(`Session '${sessionId}' did not reopen after the restart: ${errorMessage(error)}`),
          // Workspace waiters must not consume the recovery slots enforced by recovery.runAutomatic.
          { sessionIds, concurrency: 'unbounded', removeAfter: false },
        );
      }
      await recoveryFlusher.flush();
    })().catch((error: unknown) => notice(`Crash restore failed: ${errorMessage(error)}`));
    void restoredSessions.then(() => {
      directoryRestored = true;
    });
    let restoredTunnel: Promise<unknown> | undefined;
    if (tunnelToRestore !== undefined && !signal.aborted) {
      restoredTunnel = remoteRuntime
        ?.restoreTunnel(tunnelToRestore)
        .then((result) => {
          if (!result.ok) notice(`Remote access did not restore: ${result.error}`);
        })
        .catch((error: unknown) => notice(`Remote access did not restore: ${String(error)}`))
        .finally(() => {
          recoveryTunnel = remoteRuntime?.tunnelIntent();
          persistRecovery();
        });
    }
    const relayIntent = relayGrant?.intent();
    const relayToRestore =
      !!relayIntent && keptRelay?.link === relayIntent.link && keptRelay.grantEpoch === relayIntent.grantEpoch;
    if (keptRelay !== undefined && !relayToRestore) {
      // Linked since to another account, team or Cloud, or not at all: that link was never switched on here.
      notice('The Po Cloud relay was not turned back on because this computer is no longer on the same Po Cloud link.');
      relayWrites = relayWrites
        .then(() => keepRelayIntent(serverDirectory, undefined))
        .catch((error: unknown) => notice(`Could not save the Po Cloud relay state: ${String(error)}`));
    }
    const restoredRelay =
      relayToRestore && !signal.aborted
        ? remoteRuntime
            ?.restoreRelay()
            .then((result) => {
              if (!result.ok) notice(`The Po Cloud relay did not reconnect: ${result.error}`);
            })
            .catch((error: unknown) => notice(`The Po Cloud relay did not reconnect: ${String(error)}`))
        : undefined;
    recoveryWork = Promise.allSettled([restoredSessions, restoredTunnel, restoredRelay]).then(() => {
      recovering = false;
      idleRestart.poke();
    });
    if (automation !== undefined && !signal.aborted) {
      void automation({
        hub,
        sessionHost: (sessionId) => sessionManager.get(sessionId),
        openSession: (request) => openSession(request),
        closeSession: (sessionId) => hub.closeSession(sessionId),
        signal,
      })
        .then((exitCode) => resolveShutdown(exitCode))
        .catch((error: unknown) => {
          notice(`Native automation failed: ${error instanceof Error ? error.message : String(error)}`);
          resolveShutdown(1);
        });
    }
    try {
      const exitCode = await shutdown;
      if (exitCode === 0 && signal.reason !== 'crash') cleanShutdown = true;
      return exitCode;
    } finally {
      signal.removeEventListener('abort', stop);
    }
  } finally {
    shuttingDown = true;
    const shutdownDeadline = performance.now() + 26_000;
    admission.abort(new Error('The server is shutting down.'));
    executionBudget.close();
    const stoppingRecovery = recovery.close();
    resolveRevivalReady!();
    const stoppingRevivals = [...reviving.keys()].map((id) => cancelRevival(id));
    for (const id of revivalRetries.keys()) clearRevivalRetry(id);
    persistRecovery = () => {};
    const persistOnStop = async () => {
      await recoveryFlusher.close();
      await recoveryWrites;
      await relayWrites;
    };
    const cleanUserStop = isCleanUserStop(cleanShutdown, signal);
    const saveShutdownState = async () => {
      await persistOnStop();
      if (!cleanUserStop) return;
      if (recoverySessionIds.size === 0) await removeRecycleFile(serverDirectory);
      else await writeRecycleFile(serverDirectory, [...recoverySessionIds]);
      await keepTunnelIntent(serverDirectory, recoveryTunnel);
    };
    // Started first so container stops overlap the rest of shutdown, and awaited before the host scope unloads.
    const sandboxesStopped =
      cleanUserStop && automation === undefined
        ? withShutdownDeadline(
            () => stopSandboxProviders(sandboxes.list(), notice),
            'sandbox stop',
            SANDBOX_STOP_DEADLINE_MS,
          ).catch((error: unknown) =>
            notice(`sandbox stop failed: ${error instanceof Error ? error.message : String(error)}`),
          )
        : Promise.resolve();
    const savingShutdownState = runBoundedShutdownStep('recovery persistence', saveShutdownState, notice, 12_000);
    idleRestart.dispose();
    restartReporter.reset();
    stopIdleRestartPoke();
    idleRelease.dispose();
    sessionBudget.dispose();
    stopCloseTelemetry();
    await runBoundedShutdownStep('resource monitor shutdown', stopResourceMonitor, notice);
    await stopWatching();
    rootLifecycle.clear();
    packageNames.clear();
    stopCoordinationRevisions();
    stopPersistSessionNames();
    liveActivityPush?.stop();
    stopNativePush?.();
    for (const stop of stopSandboxWatches.splice(0)) stop();
    clearInterval(eventLoopMonitor);
    clearInterval(globalSettingsRefresh);
    teamHost.stop();
    const shutdownStack = createShutdownStack({ notice, deadline: shutdownDeadline });
    shutdownStack.push('removed sessions sweep shutdown', () => sessionRemoval.stop());
    shutdownStack.push('shutdown telemetry', () => {
      stopRecoveryReports();
      return telemetry.recordEvent('po_server.shutdown');
    });
    shutdownStack.push('host control shutdown', () => removeHostControl?.());
    shutdownStack.push('listener shutdown', () => cockpit?.close());
    const savedScope = savedSessionsScope;
    invalidateSavedSessions = async () => undefined;
    if (savedScope)
      shutdownStack.push('saved session bindings', () => hostRuntime.runPromise(Scope.close(savedScope, Exit.void)));
    shutdownStack.push('remote control shutdown', () => closeRemoteRuntimeScope());
    shutdownStack.push('crash recovery shutdown', async () => {
      for (const result of await Promise.allSettled([
        recoveryWork,
        rememberedWorkspacesRestoration,
        stoppingRecovery,
        ...openingSessions,
        savingShutdownState,
        ...automaticRevivals.values(),
        ...pendingRecovery,
        ...stoppingRevivals,
      ])) {
        if (result.status === 'rejected') notice(`Crash recovery shutdown failed: ${errorMessage(result.reason)}`);
      }
    });
    // Session hooks and MCP owners must unwind before their shared hub services.
    // Each session phase has its own deadline, so one stalled session cannot block the rest.
    shutdownStack.push(
      'session manager shutdown',
      async () => {
        await sessionManager.close();
      },
      { timeoutMs: 12_000 },
    );
    shutdownStack.push('model gateway shutdown', () => modelGateway?.dispose());
    shutdownStack.push('sandbox router shutdown', () => router?.dispose());
    shutdownStack.push(
      'sandbox stop wait',
      async () => {
        await sandboxesStopped;
        // Host surfaces stop before their scopes unload, so no workspace copy takes over during shutdown.
        hostServicesStopping = true;
      },
      { timeoutMs: null },
    );
    shutdownStack.push('profile sources refresh', () => {
      profileSourcesRefresh.dispose();
      profileSourceRefreshCleanups.clear();
    });
    shutdownStack.push('open session drain', () => openSessions.drain());
    shutdownStack.push('hub shutdown', () => hub.close());
    shutdownStack.push('receipt shutdown', () => requestReceipts.close());
    shutdownStack.push('audit log flush', teamHost.sealAndFlushAudit, { timeoutMs: 5000 });
    shutdownStack.push('computer use shutdown', () => computerUse?.close?.());
    shutdownStack.push('web composition shutdown', () => webCompositions?.close());
    shutdownStack.push(
      'pending session cleanup',
      async () => {
        const pendingCleanups = [...pendingSessions.values()].map((setup) =>
          runBoundedShutdownStep('pending session cleanup', () => setup.cleanup(), notice),
        );
        pendingSessions.clear();
        await Promise.allSettled(pendingCleanups);
      },
      { timeoutMs: null },
    );
    shutdownStack.push(
      'repository context cleanup',
      async () => {
        const contextCleanups = [...repositoryContexts.values()].map((context) =>
          runBoundedShutdownStep('repository context cleanup', () => context.cleanup(), notice),
        );
        repositoryContexts.clear();
        await Promise.allSettled(contextCleanups);
      },
      { timeoutMs: null },
    );
    shutdownStack.push('host package shutdown', () => hostServices?.close());
    // A borrower hands over pending events; only host scope disposal drains its shared exporter.
    shutdownStack.push('harness telemetry shutdown', () => harnessTelemetry.shutdown());
    shutdownStack.push('watch registry shutdown', () => hostWatchRegistry.shutdown(), { timeoutMs: 5500 });
    shutdownStack.push('host runtime shutdown', () => {
      hostShutdownStarted = true;
      return hostRuntime.dispose();
    });
    await shutdownStack.runOrdered();
  }
}
