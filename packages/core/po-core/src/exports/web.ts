export { DEFAULT_CLOUD_ORIGIN } from '../services/cloudOrigin';
export type {
  BrainScope,
  BrainOwner,
  BrainService,
  BrainConsumer,
  BrainEdge,
  BrainServicesSnapshot,
  BrainPackage,
  BrainSlot,
  BrainFill,
  BrainSlotsSnapshot,
  PoWebBrainMetadata,
} from '../schemas/brain';
export {
  HOST_SLOTS,
  HOST_SLOT_METADATA,
  PO_REFERENCE_DRAG_TYPE,
  PO_REGIONS,
  activityGroupSlot,
  activityGroupSlotMetadata,
  type HomeAttentionCountSource,
  type PoDragReference,
  type PoRegion,
} from '../web/hostSlots';
export type {
  FederationDeletionReceipt,
  FederationHubUnlinkReason,
  FederationPartialResult,
} from '@agimon-ai/po-mesh/federation';
export * from '../schemas/home';
export * from '../schemas/homeTabs';
export {
  MODEL_CHOICE_THINKING_LEVELS,
  MODEL_CHOICE_TIERS,
  isModelChoiceThinkingLevel,
  isModelTierName,
  parseModelChoice,
  type ModelChoiceThinkingLevel,
  type ModelChoiceTier,
  type ParsedModelChoice,
} from '../schemas/modelChoice';
export { PO_APPROVAL_TEXT_LIMITS, parsePoApprovalPrompt } from '../schemas/approvalPrompt';
export type { PoApprovalPrompt } from '../schemas/approvalPrompt';
export {
  bindSessionApiWorkspace,
  hostApiPath,
  sessionApiAddress,
  sessionApiPath,
  workspaceApiPath,
} from '../web/services/apiRoutes';
export {
  apiQueryString,
  pluginApiBase,
  pluginApiUrl,
  applyPathParams,
  scopeApiRoot,
  SETTINGS_BASE_PATH,
  type ApiParams,
  type ApiQuery,
  type ApiScopeAddress,
} from '../web/services/apiPaths';
export {
  apiResponse,
  createApiClient,
  defineApiRoutes,
  type ApiCallInit,
  type ApiClient,
  type ApiClientOptions,
  type ApiMethod,
  type ApiResponseOf,
  type ApiResult,
  type ApiRouteMethod,
  type ApiRoutes,
  type ApiRouteSpec,
  type ApiScopeClient,
  type ApiScopeName,
  type ApiStreamMethod,
  type ApiTransport,
} from '../web/services/apiClient';
export { bindNativeApiTransport, isNativeApiTarget, nativeApiTransport } from '../web/services/nativeApiTransport';
export {
  hostRevisionTopic,
  hubRevision,
  setHubRevisions,
  subscribeHubRevision,
  workspaceRevisionTopic,
} from '../web/services/hubRevisions';
export {
  currentLocale,
  registerLocaleCatalog,
  resetLocaleForTests,
  setLocale,
  subscribeLocale,
  t,
  useLocale,
  useT,
} from '../web/services/i18n';
export type { LocaleCatalog, LocaleContribution, LocaleTag } from '../schemas/locale';
export { DEFAULT_LOCALE, canonicalLocale, isLocaleTag, matchLocale } from '../schemas/locale';

export {
  defineActivityGroup,
  defineChannelFile,
  defineContextAction,
  defineDockFace,
  defineFileLinks,
  defineHostProvider,
  defineFill,
  defineLeaderBinding,
  defineModeFile,
  definePaletteCommand,
  defineRepositorySettingsPanel,
  defineSelectionAxis,
  defineSessionChannel,
  defineSettingsPanel,
  defineSettingsSection,
  defineSlot,
  defineSlotFile,
  defineTab,
  defineLocale,
  defineTheme,
  defineToolRenderer,
  defineUserMessageAction,
  defineWebLifecycle,
  defineWebPlugin,
  defineWebTemplate,
} from '../extensions/webPlugin';
export type {
  ActivityGroupFile,
  ChannelFile,
  ContextActionFile,
  DockFaceFile,
  FillFile,
  LeaderBindingFile,
  ModeFile,
  PaletteCommandFile,
  SelectionAxisFile,
  SettingsPanelFile,
  SettingsSectionFile,
  SlotFile,
  TabFile,
  LocaleFile,
  ThemeFile,
  ToolRendererFile,
  UserMessageActionFile,
  WebTemplateFile,
} from '../web/types/extensionFile';
export { defineHostStore } from '../web/models/globalStore';
export type { LiveActivationProposal } from './liveDesktop';
export { liveDesktopConsent } from '../web/models/liveDesktopConsent';
export { bindPanelReads, watchPanelReads } from '../web/models/panelReads';
export { defineSessionStore } from '../web/models/sessionStore';
export { defineWorkspaceStore } from '../web/models/workspaceStore';
export {
  HUB_ADVERTISEMENT_VERSION,
  hubAdvertisementPath,
  parseHubAdvertisement,
  REGISTRY_DIR_ENV,
  resolveRegistryDir,
} from '../web/services/sessionRegistry';
export {
  railWork,
  railWorkState,
  type RailWork,
  type RailWorkChild,
  type RailWorkEntry,
  type RailWorkState,
} from '../web/services/railSteps';
export { toolResultText, toolResultTextLines } from '../web/services/toolResult';
export {
  HTML_INSPECT_LIMITS,
  HTML_INSPECT_PREFIX,
  htmlInspectBridgeScript,
  htmlInspectRequest,
  parseHtmlInspectMessage,
  withHtmlInspectBridge,
  type HtmlInspectElement,
  type HtmlInspectInspection,
  type HtmlInspectReply,
  type HtmlInspectRequestRect,
  type HtmlInspectView,
} from '../web/services/htmlInspect';
export { defineMcpWidget } from '../web/services/mcpWidget';
export type { PoMcpWidgetProps } from '../web/types/mcpWidget';
export type { HubAdvertisement, RegistryDirInput } from '../web/types/sessionRegistry';
export type {
  ModelContext,
  ModelContextAbortSignal,
  ModelContextBinding,
  ModelContextExecutionOptions,
  ModelContextRegistrationOptions,
  ModelContextTool,
  ModelContextToolChangeEvent,
  ModelContextToolChangeListener,
  ModelContextToolDescriptor,
} from '../web/types/modelContext';
export type {
  WebPluginScope,
  WebPluginContributions,
  WebPluginMount,
  ActivityAttentionCountSource,
  ActivityGroupContribution,
  DashboardTileData,
  DashboardTileSize,
  ComposerCapture,
  BeforeComposerSubmit,
  ComposerSubmission,
  CaptureStatusEvent,
  ContextAction,
  ContextActionContribution,
  ContextActionRunContext,
  DockFaceContribution,
  DialogPromptContribution,
  DialogPromptRenderProps,
  MessageContextCardContribution,
  MessageContextCardInput,
  MessageContextCardRenderProps,
  FileLinkMention,
  FileLinkSource,
  HostStore,
  LaunchProfileCatalog,
  LaunchProfileItem,
  LaunchSelection,
  LeaderBindingContribution,
  LeaderKeyContribution,
  ModeContribution,
  OpenSettingsOptions,
  PaletteCommandContext,
  PaletteCommandContribution,
  ProviderSettingsAnchor,
  RepositorySettingsPanelContribution,
  RepositorySettingsPanelProps,
  RepositorySettingsRepository,
  SelectionAxisContribution,
  SessionChannelContribution,
  SessionSetupActionContribution,
  SessionFrameSender,
  SessionRecords,
  SessionStore,
  SessionStoreChannel,
  SettingsFieldContribution,
  SettingsFieldOption,
  SettingsPanelContribution,
  SettingsPanelProps,
  SettingsSectionContribution,
  SettingsSectionGroup,
  SlotDataFill,
  SlotDeclaration,
  SlotFillContribution,
  StoryPreviewInspectHandle,
  SurfaceContribution,
  TabContribution,
  TabHeader,
  ThemeContribution,
  ThreadViewOptions,
  ToolCompletionEvent,
  ToolMessageRenderProps,
  ToolPromptContribution,
  ToolPromptDialog,
  ToolPromptRenderProps,
  ToolInlineRetentionSource,
  ToolRendererContribution,
  TranscriptEntryBridge,
  ToolOutputDescriptor,
  ToolResultView,
  TransientTab,
  UserMessageActionContribution,
  UserMessageActionRunContext,
  WebPluginContextInventoryItem,
  WebPluginContextItem,
  WebPluginDefinition,
  WebPluginRuntime,
  WebPluginNewSessionContext,
  WebPluginSessionContext,
  SpaceHandoffOutcome,
  SpaceHandoffReasonCode,
  SpaceHandoffRequest,
  SpaceTransportBinding,
  WebPluginSessionOption,
  WebPluginSlotProps,
  WorkspaceRecords,
  WorkspaceStore,
} from '../web/types/webPlugin';
export { formatCollisionAwareShortIds, isReadAuthorized } from '../web/types/webPlugin';
export type {
  ChildConversationTone,
  ToolInteractionMode,
  SessionAuthorization,
  SessionLiveStatus,
  ChildGuidanceSendOutcome,
  ChildStopOutcome,
  ChildConversationAction,
  ChildConversationSpec,
  TranscriptCapabilityPolicy,
  PluginRestoreDescriptor,
  SessionTransientTabRequest,
  TransientTabResolveContext,
  TransientTabResolveResult,
  TransientTabRetarget,
} from '../web/types/webPlugin';
export type { NativeTemplateChildConversationProps } from '../web/types/nativeTemplate';

export { MAX_SESSION_GROUPS, MAX_SESSION_GROUP_LENGTH, normalizeSessionGroupName } from '../schemas/sessionProtocol';
export type {
  SessionGroupBulkActionResult,
  SessionGroupBulkFailureKind,
  SessionGroupBulkResult,
  WebTemplateContribution,
  WebTemplateRail,
  WebTemplateRailActions,
  WebTemplateRailDirectoryListing,
  WebTemplateRailWorkspaceDeclaration,
  WebTemplateRailWorkspaceDiscovery,
  WebTemplateRailDeclaredWorkspaceResult,
  WebTemplateRailPendingSetup,
  WebTemplateRailPinnedSession,
  WebTemplateRailResult,
  WebTemplateRailSession,
  WebTemplateRailVoicePresence,
  WebTemplateRailWorkspace,
} from '../web/types/template';
export { parseNativeTemplate, parseWebTemplate } from '../web/schemas/template';
export { PO_CLOUD_HOST_ID } from '../constants/cloud';
export { FIXED_CORE_PACKAGES } from '../constants/fixedCore';
export { DEFAULT_BACKDROP_ID, DEFAULT_TEMPLATE_ID, NO_BACKDROP } from '../constants/template';
export type {
  NativeSessionView,
  NativeTemplateAsk,
  NativeTemplateComposerOptions,
  NativeTemplateContribution,
  NativeTemplateScreens,
  NativeTemplateSessionHeader,
  NativeTemplateMarkdown,
  NativeTemplateSessionProps,
  NativeTemplateSessionsActions,
  NativeTemplateSessionsProps,
} from '../web/types/nativeTemplate';
export {
  BUNDLE_ASSET_POLICY_PATH,
  BUNDLE_ASSET_POLICY_VERSION,
  parseBundleAssetPolicy,
  type BundleAssetPolicy,
} from '@agimon-ai/po-web-security/bundleAssetPolicy';

export {
  HOME_GRID_SLOT,
  HOME_TAB_SLOT,
  parseDashboardTileData,
  parseHomeGridContribution,
  parseHomeTabContribution,
} from '../web/homeContributions';
export type { HomeGridContribution, HomeTabContribution } from '../web/homeContributions';
export { defineOnboarding } from '../extensions/webPlugin';
export { parseOnboarding } from '../web/schemas/onboarding';
export type { OnboardingFile } from '../web/types/extensionFile';
export type { OnboardingContext, OnboardingContribution, OnboardingProps } from '../web/types/webPlugin';
export { pluginCatalogSchema, pluginCatalogLayerSchema, pluginTierSchema, tierOf } from '../schemas/pluginCatalog';
export type { PluginCatalog, PluginTier } from '../schemas/pluginCatalog';
export type { ProfileOrganizationView } from '../schemas/httpApiContracts';
export {
  readProfileOrganization,
  type ProfileOrganizationQuery,
  type ProfileOrganizationReadResult,
} from '../web/services/profileOrganization';
export {
  BrowserRealtimeSession,
  CLIENT_DEFAULT_MICROPHONE,
  REALTIME_CLIENT_LIMITS,
  REALTIME_RELAYED_EVENT_TYPES,
  type BrowserEnvironment,
  type BrowserMediaStream,
  type BrowserMediaTrack,
  type BrowserRealtimeOptions,
  type RealtimeBrowserState,
  type RealtimeRemoteOutput,
  type VoiceMicrophoneConstraints,
} from '../web/services/browserRealtimeSession';
export {
  createBrowserCallback,
  runBrowserCallback,
  waitWithAbortSignal,
  type BrowserCallbackHandle,
  type BrowserCallbackSettlement,
} from '../web/services/browserCallback';
export type {
  ReviewAcceptedFinding,
  ReviewerState,
  ReviewerView,
  ReviewEscalateAfter,
  ReviewEscalation,
  ReviewFindingEvidence,
  ReviewFindingView,
  ReviewTotals,
  ReviewView,
} from '../schemas/reviewActivity';
