/**
 * DOM-free dashboard state for non-browser hosts such as po-native.
 *
 * Every module here was checked to have no DOM or browser-only imports, directly
 * or transitively. Never add browserTelemetry, sealedSession, composerStore,
 * uiStore, router files, or anything from po-web-components.
 */
export * from '../web/lib/sessionModel';
export * from '../web/lib/switchCue';
export { handoffDraft } from '../web/lib/draftHandoff';
export {
  type GroupedResponseFold,
  type GroupedResponseRow,
  resolveGroupedResponseRows,
  responseTurns,
  stableTranscriptRowKey,
  type TranscriptTurn,
  type TranscriptTurnRow,
  transcriptTurns,
} from '../web/lib/transcriptTurns';
export * from '../web/lib/commands';
export * from '../web/lib/composerCompletion';
export * from '../web/lib/sessionMentions';
export * from '../web/lib/sessionProtocolCommands';
export * from '../web/lib/transport';
export * from '../web/lib/protocolHubSocket';
export * from '../web/lib/pluginRegistry';
export * from '../web/lib/settingsNavigation';
export { settingsPanelSlot } from '../web/components/SettingsPanelSlot';
export { isHexTheme, type InstalledPluginTheme } from '../web/lib/pluginThemes';
export * from '../web/lib/pluginScopes';
export * from '../web/lib/toolPrompt';
export * from '../web/lib/uiTrace';
export * from '../web/lib/settingsWire';
export * from '../web/lib/providerRequests';
export * from '../web/lib/catalogEntries';
export {
  fillBoundaryKey,
  pluginSessionContext,
  pluginSlotProps,
  renderRegion,
  type TransientTabActions,
} from '../web/lib/pluginSlotProps';
export { IsolatedSlotFills } from '../web/components/IsolatedSlotFills';
export { toolMessageProps } from '../web/lib/toolMessageProps';
export { ToolRendererBoundary } from '../web/lib/ToolRendererBoundary';
export { updateDialogDraft, useDialogDraft } from '../web/stores/dialogDraftStore';
export {
  projectOrgChart,
  sessionOrgSummary,
  type OrgChartHost,
  type OrgChartSelection,
  type SessionOrgRole,
  type SessionOrgSummary,
} from '../web/lib/orgChartModel';
export * from '../web/lib/orgChartGraph';
export * from '../web/lib/reportingTree';
export * from '../web/lib/assistantIdentity';
export * from '../web/lib/sessionRailModel';
export { useActivityAttention } from '../web/stores/useActivityAttention';
export * from '../web/lib/sessionSummary';
export * from '../web/lib/homeActivity';
export * from '../web/lib/homeAttention';
export * from '../web/lib/homeReadState';
export * from '../web/lib/homeTabs';
export { useHomeTabs } from '../web/stores/useHomeTabs';
export * from '../web/lib/transcriptCatchUp';
export * from '../web/stores/sessionsStore';
export * from '../web/stores/inAppNoticeStore';
export * from '../web/stores/sessionSetupStore';
export * from '../web/stores/sessionStore';
export * from '../web/stores/pagedTranscriptStore';
export * from '../web/stores/imageRefStore';
export * from '../web/stores/sessionChannelHoldsStore';
export * from '../web/stores/threadStore';
export * from '../web/stores/workspacesStore';
export * from '../web/stores/accountStore';
export * from '../web/stores/teamStore';
export * from '../web/stores/browserAccountStore';
export {
  backdropId,
  bindBundledNativeTemplates,
  bundledNativeTemplate,
  type InstalledNativeTemplate,
  type NativeTemplateCatalog,
  resolveBackdrop,
  resolveNativeTemplate,
} from '../web/lib/templateCatalog';
export {
  activityGroups,
  type ActivityGroup,
  fileTabForPath,
  fileLinkMentions,
  isBackgroundBusy,
  type Mode,
  resolveModes,
  type SelectionAxis,
  selectionAxes,
  noticeFocusTransientTabRequest,
  subscribeActivitySources,
  resolveActivityDestination,
  resolveActivityNoticeGroup,
  useActivityGroups,
  useDockFaceBadges,
  useDockFaces,
  useFileLinks,
} from '../web/lib/composition';
export { parseSelection } from '../web/lib/statusLine';
export { parseWakeMinutes, useAssistantWake, wakePeriodLabel } from '../web/stores/useAssistantWake';
export {
  canSaveSettings,
  modelChoiceDrafts,
  plannedSettingsWrites,
  settingsFieldDirty,
  settingsFieldKeys,
  settingsKeyOf,
  settingsLockedReason,
  settingsThinkingKeyOf,
} from '../web/lib/settingsDraft';
export * from '../web/stores/menuStore';
export * from '../web/stores/offlineOutboxStore';
export { resolveReplacementConflict } from '../web/stores/replacementConflict';
export {
  contextGroups,
  type ContextGroup,
  type ContextItemSource,
  inactiveTotal,
  ownerLabel,
  ownersOf,
  projectedGroups,
  totalTokens,
} from '../web/lib/contextComposition';

export { restrictSlotPropsForChildTranscript } from '../core/restrictSlotProps';
export {
  resolveTransientTab,
  retargetTransientTab,
  updateTransientTabLabel,
  openTransientTab,
  closeTransientTab,
  setTransientTabSession,
  dropTransientTabs,
  findTransientTab,
  transientTabsStore,
  useTransientTabs,
} from '../web/stores/transientTabsStore';

export { validateComposerCapture } from '../web/lib/composerCapture';
export { submitCapture, applyCaptureFrame, disconnectCaptures, onCaptureStatus } from '../web/stores/captureStore';
export {
  bindComposerSubmitActor,
  captureComposerSubmit,
  composerActorId,
  composerSubmitBinding,
  onBeforeComposerSubmit,
  onComposerSubmitted,
} from '../web/lib/composerSubmissions';
export { bindSessionFileLinkModes, sessionModes } from '../web/stores/fileLinkModesStore';
export { createToolCompletionTabs } from '../web/lib/toolCompletionTabs';
export { createWebMcpSimulator } from '../web/lib/webmcpSimulator';

export * from '../web/lib/hostIdentity';
export * from '../web/lib/starterPos';
export * from '../web/lib/firstRunProfile';
export * from '../web/lib/setupChecklist';
export * from '../web/lib/cloudHub';
export * from '../web/lib/connectStages';
export { cacheParticipantAvatar } from '../web/lib/participantAvatarCache';
export { asWorkspace } from '../web/lib/workspaceSummary';
export {
  normalizeSessionGroupBulkOutcome,
  parseSessionGroupBulkResponse,
  parseStrictHostSessions,
  parseStrictHostWorkspaces,
} from '../web/lib/sessionGroupBulk';

export { homeAppEntries, homePageRoute } from '../web/lib/homeApps';
export {
  createSessionAvatarController,
  type SessionAvatarController,
  type SessionAvatarControllerOptions,
  type SessionAvatarWant,
} from '../web/lib/sessionAvatarController';
export * from '../web/lib/sessionLifecycleSelectors';
export * from '../web/lib/reconnectSupervisor';
export * from '../web/lib/attachmentNotes';
export * from '../web/lib/messageCards';
export * from '../web/lib/quote';
export * from '../web/lib/senderGroups';
export * from '../web/stores/railSummaryStore';
