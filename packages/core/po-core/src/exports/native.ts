export * from '@agimon-ai/po-mesh/federation';
export * from '../schemas/identity';
/**
 * The SDK a `.native` contribution may import. Identity, store and tool helpers, bounded API
 * capabilities, plugin types, and the host module lists: nothing here touches the DOM, and the
 * definers import React for types only.
 */
export * from '../schemas/home';
export * from '../schemas/homeTabs';
export { HOST_SLOTS, HOST_SLOT_METADATA } from '../web/hostSlots';
export {
  HOME_GRID_SLOT,
  HOME_TAB_SLOT,
  parseDashboardTileData,
  parseHomeGridContribution,
  parseHomeTabContribution,
} from '../web/homeContributions';
export type { HomeGridContribution, HomeTabContribution } from '../web/homeContributions';
export type { PoClientMetadata } from '../schemas/clientMetadata';
export { isPoClientToken, poClientMetadataFrom } from '../services/clientMetadata/_lib/codec';
export { clientMetadata, updateClientDeviceName } from '@agimon-ai/po-web-security/browser';
export { parsePoApprovalPrompt } from '../schemas/approvalPrompt';
export type { PoApprovalPrompt } from '../schemas/approvalPrompt';
export {
  defineActivityGroup,
  defineChannelFile,
  defineDockFace,
  defineModeFile,
  defineFileLinks,
  defineHostProvider,
  defineFill,
  defineSessionChannel,
  defineSelectionAxis,
  defineNativeTemplate,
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
  defineWebPlugin as defineNativePlugin,
} from '../extensions/webPlugin';
export { defineHostStore } from '../web/models/globalStore';
export { liveDesktopConsent } from '../web/models/liveDesktopConsent';
export { defineSessionStore } from '../web/models/sessionStore';
export { defineWorkspaceStore } from '../web/models/workspaceStore';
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
export {
  apiResponse,
  createApiClient,
  defineApiRoutes,
  type ApiCallInit,
  type ApiMethod,
  type ApiResult,
  type ApiRoutes,
  type ApiTransport,
} from '../web/services/apiClient';
export { applyPathParams } from '../web/services/apiPaths';
export { sessionApiAddress, sessionApiPath } from '../web/services/apiRoutes';
export { nativeApiTransport } from '../web/services/nativeApiTransport';
export {
  hostRevisionTopic,
  hubRevision,
  subscribeHubRevision,
  workspaceRevisionTopic,
} from '../web/services/hubRevisions';

export { parseNativeTemplate } from '../web/schemas/template';
export type {
  ActivityGroupFile,
  ChannelFile,
  FillFile,
  DockFaceFile,
  ModeFile,
  NativeTemplateFile,
  SelectionAxisFile,
  SettingsPanelFile,
  SettingsSectionFile,
  SlotFile,
  TabFile,
  LocaleFile,
  ThemeFile,
  ToolRendererFile,
  UserMessageActionFile,
} from '../web/types/extensionFile';
export type {
  ActivityAttentionCountSource,
  ActivityGroupContribution,
  DashboardTileData,
  DashboardTileSize,
  HostStore,
  DockFaceContribution,
  DialogPromptContribution,
  DialogPromptRenderProps,
  MessageContextCardContribution,
  MessageContextCardInput,
  MessageContextCardRenderProps,
  ModeContribution,
  OpenSettingsOptions,
  ProviderSettingsAnchor,
  SelectionAxisContribution,
  SessionChannelContribution,
  SessionSetupActionContribution,
  SessionFrameSender,
  SessionRecords,
  SessionStore,
  SessionStoreChannel,
  SettingsPanelContribution,
  SettingsPanelProps,
  SettingsSectionContribution,
  SlotDeclaration,
  SlotFillContribution,
  StoryPreviewInspectHandle,
  TabContribution,
  TabHeader,
  ThemeContribution,
  ToolMessageRenderProps,
  ToolPromptRenderProps,
  ToolInlineRetentionSource,
  ToolRendererContribution,
  TranscriptEntryBridge,
  ToolResultView,
  UserMessageActionContribution,
  UserMessageActionRunContext,
  WebPluginContributions,
  WebPluginDefinition,
  WebPluginRuntime,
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
  TransientTab,
} from '../web/types/webPlugin';
export type { NativeTemplateChildConversationProps } from '../web/types/nativeTemplate';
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
export { MAX_SESSION_GROUPS, MAX_SESSION_GROUP_LENGTH, normalizeSessionGroupName } from '../schemas/sessionProtocol';
export type {
  SessionGroupBulkActionResult,
  SessionGroupBulkFailureKind,
  SessionGroupBulkResult,
  WebTemplateRailActions,
  WebTemplateRailDirectoryListing,
  WebTemplateRailPendingSetup,
  WebTemplateRailPinnedSession,
  WebTemplateRailSession,
  WebTemplateRailVoicePresence,
  WebTemplateRailWorkspace,
} from '../web/types/template';
export {
  NATIVE_HOST_API_VERSION,
  NATIVE_HOST_MODULE_IDS,
  NATIVE_HOST_MODULES,
  NATIVE_UNISTYLES_COMPONENT_PREFIX,
  NATIVE_UNISTYLES_COMPONENTS,
} from '../constants/nativeHost';
export {
  checkNativeHostApiRange,
  compareNativeHostApiVersions,
  parseNativeHostApiRange,
  parseNativeHostApiVersion,
  type NativeHostApiCompatibility,
  type NativeHostApiRange,
  type NativeHostApiVersion,
} from '../web/services/nativeHostApi';
export { DEFAULT_BACKDROP_ID, DEFAULT_TEMPLATE_ID, NO_BACKDROP } from '../constants/template';
export { bindNativeByteCodec, encodeBase64, decodeBase64 } from '../web/services/nativeByteCodec';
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

export { nonPortableConfigYaml } from '../services/portableConfig';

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
