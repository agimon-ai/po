import { WORKFLOW_STEP_SESSION_PROVENANCE } from '@agimon-ai/po-core/hubChannel';
import {
  t,
  useT,
  isReadAuthorized,
  type ChildConversationSpec,
  type OpenSettingsOptions,
} from '@agimon-ai/po-core/native';
import type {
  ComposerCapture,
  TabHeader,
  TransientTab,
  WebPluginContextItem,
  WebPluginSlotProps,
} from '@agimon-ai/po-core/web';
import {
  ActivityIcon,
  Button,
  CountBadge,
  ChevronRightIcon,
  EmptyState,
  fontOf,
  LiveDuration,
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  ReferenceChip,
  yieldSheets,
} from '@agimon-ai/po-native-components';
import {
  createTranscriptNavigation,
  ChildConversationScreen,
  childTranscriptIdentity,
  nativeComposerMessage,
  nativeSlotProps,
  stageNativeCapture,
  type NativeSlotHost,
  NativeTranscript,
  SessionScreen,
  type SessionScreenProps,
} from '@agimon-ai/po-native-dashboard';
import {
  abortRun,
  submitCapture,
  closeTransientTab,
  dropTransientTabs,
  openTransientTab,
  setTransientTabSession,
  useTransientTabs,
  holdSessionChannels,
  resolveTransientTab,
  retargetTransientTab,
  updateTransientTabLabel,
  webTabs,
  canonicalSettingsSection,
  subscribeWebPluginRegistry,
  answerDialogConfirm,
  answerDialogValue,
  cancelDialog,
  menuStore,
  updateDialogDraft,
  useDialogDraft,
  handoffDraft,
  sessionsStore,
  workspacesStore,
  useRailEntry,
  assistantName,
  assistantRole,
  isAssistantSummary,
  railSessionStatus,
  liveSessionOptions,
  mentionableSessions,
  resolveSessionReference,
  SESSION_REFERENCE_SCHEME,
  useActivityAttention,
  sessionStoreFor,
  sessionModes,
  sessionToolRenderer,
  builtinCommandFrame,
  bindComposerSubmitActor,
  hasSessionProtocol,
  submitMessageWithAck,
  fileTabForPath,
  fileLinkMentions,
  useFileLinks,
  qualifyHostId,
  splitHostId,
  webPluginRegistryForHost,
  HOST_SLOTS,
  useRenderTrace,
  STARTER_POS,
  ToolRendererBoundary,
  setPendingNoticeFocus,
  subscribeInAppNotices,
  getInAppNoticeState,
  consumePendingNoticeFocus,
  setOutboxAccount,
  setOutboxRoom,
} from '@agimon-ai/po-web-dashboard/core';
import { useHeaderHeight } from '@react-navigation/elements';
import { useFocusEffect, useIsFocused } from '@react-navigation/native';
import {
  createNativeStackNavigator,
  type NativeStackNavigationProp,
  type NativeStackScreenProps,
} from '@react-navigation/native-stack';
import { useStore } from '@tanstack/react-store';
import { Store } from '@tanstack/store';
import {
  cloneElement,
  isValidElement,
  type ComponentRef,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { Alert, Linking, Pressable, Text, type TextInput, View } from 'react-native';
import { KeyboardAvoidingView } from 'react-native-keyboard-controller';
import { StyleSheet } from 'react-native-unistyles';

import { refreshActivityGroup } from '../../components/ActivityPendingGroups';
import { ActivitySheet, useActivityBusy } from '../../components/ActivitySheet';
import { homePageRoute } from '../../components/homeApps';
import {
  NativeAuthorPdfView,
  NativeAuthorVideoView,
  cropAuthorImage,
} from '../../components/richActivity/AuthorMediaHost';
import { createRichActivityRenderers, nativeSaveFile } from '../../components/richActivity/createRichActivityRenderers';
import { ImageViewer } from '../../components/richActivity/ImageViewer';
import { McpAppView } from '../../components/richActivity/McpAppView';
import { NativeAuthorCaptureSurface } from '../../components/richActivity/NativeAuthorCaptureSurface';
import { NativeAuthorHtmlView } from '../../components/richActivity/NativeAuthorHtmlView';
import { RoleBadge } from '../../components/RoleBadge';
import { SessionOptionsSheet } from '../../components/SessionOptionsSheet';
import { TabHeaderContext } from '../../components/tabHeader';
import { FirstSessionWelcome } from '../../screens/HostedOnboarding';
import { MessageLanding } from '../../screens/MessageLanding';
import { accountGeneration } from '../../services/accountClient';
import { apiTransportForHost, transportForHost } from '../../services/apiTransport';
import {
  loadSessionImage,
  loadParticipantAvatar,
  loadParticipantName,
  loadSessionAttachment,
  uploadSessionAttachment,
} from '../../services/hostActions';
import { loadNativeAuthorDraft, saveNativeAuthorDraft } from '../../services/nativeAuthorDrafts';
import { bindAssistantDraft, canTransferNativeDraft } from '../../services/nativeComposerDrafts';
import { setNativeVisibleTarget } from '../../services/nativePush';
import { NativeRealtimeHost } from '../../services/nativeRealtime';
import { createNativeAudioSession } from '../../services/nativeVoice';
import { submitNativePrompt, whenConnected } from '../../services/sessionRuntime';
import { submitSavedNativePrompt } from '../../services/sessionRuntime/savedPrompt';
import { useActivityLoad } from '../activityLoads';
import { ChildConversationChrome } from '../ChildConversationChrome';
import { crewArt, crewFace } from '../crew';
import { firstSessionWelcomeStore, markSentFromPhone } from '../firstSteps';
import type { LiveRuntime } from '../liveRuntime';
import { messageOf } from '../messageOf';
import { bundledNativeTemplateScreen, NativeTemplateBoundary, useNativeTemplateScreen } from '../nativeTemplate';
import { useSessionAvatars } from '../sessionAvatars';
import { SessionHeaderAvatar } from '../SessionHeaderAvatar';
import { sessionOrganizationLinks } from '../sessionOrganizationLinks';
import { useNativeCollaboration } from '../useNativeCollaboration';
import {
  hostOwnershipPending,
  nativeStatus,
  openVaultPanel,
  providerSettingsParams,
  sessionStores,
  surfaceLayout,
  useAppActive,
  useOpenSession,
  useOpenWorkspace,
  useVisible,
} from './shared';
import type { Routes, SessionRoutes } from './types';

const SessionStack = createNativeStackNavigator<SessionRoutes>();

const inactiveHold = () => () => {};
function useChildWatcher(runtime: LiveRuntime | undefined, owner: string, id: string, visible: boolean) {
  useRailEntry(id);
  const status = nativeStatus(id);
  const readable =
    visible &&
    !!owner &&
    splitHostId(owner)?.hostId === splitHostId(id)?.hostId &&
    isReadAuthorized(nativeStatus(owner)) &&
    isReadAuthorized(status);
  useEffect(() => {
    if (!readable || id === owner) return undefined;
    const release = sessionStores.hold(id);
    const stop = runtime?.watchChildSessionTranscript?.(id);
    return () => {
      stop?.();
      release();
    };
  }, [readable, runtime, id, owner, status.authGeneration]);
  return readable;
}
function NativeChild({
  ownerSessionId,
  spec,
  host,
  foreground,
  phoneTemplate,
  runtime,
  offline,
  openFile,
}: {
  ownerSessionId: string;
  spec: ChildConversationSpec;
  host: WebPluginSlotProps;
  foreground: boolean;
  phoneTemplate: boolean;
  runtime?: LiveRuntime;
  offline?: SessionScreenProps['offline'];
  openFile: (tab: TransientTab) => void;
}) {
  const visible = useVisible(foreground);
  const { contentSessionId: id, transcriptKey } = childTranscriptIdentity({ ownerSessionId, spec });
  const readable = useChildWatcher(runtime, ownerSessionId, id, visible);
  const Template = useNativeTemplateScreen('childConversation', phoneTemplate, splitHostId(ownerSessionId)?.hostId);
  const Screen = typeof Template === 'function' ? Template : ChildConversationScreen;
  const statuses = useStore(sessionStoreFor(id), (state) => state.statuses);
  const resolve = useFileLinks(id);
  const markdown = useMemo(
    () => ({
      loadImage: (path: string) => loadSessionImage(id, path),
      onFileLink: (label: string, explicit = false) => {
        const tab = explicit ? fileTabForPath(id, label) : resolve(label);
        return tab ? () => openFile({ ...tab, targetSessionId: id }) : undefined;
      },
    }),
    [id, resolve, openFile],
  );
  if (!visible) return null;
  const ownerLiveStatus = nativeStatus(ownerSessionId);
  const childSourceLiveStatus = nativeStatus(id);
  const authorized = () =>
    [ownerSessionId, id].every((key) => {
      const now = nativeStatus(key);
      return isReadAuthorized(now) && now.authGeneration === ownerLiveStatus.authGeneration;
    });
  const props = {
    spec,
    foreground: visible,
    ownerSessionId,
    ownerLiveStatus,
    childSourceLiveStatus,
    slotProps:
      host.sessionId === ownerSessionId
        ? host
        : { ...host, sessionId: ownerSessionId, canInteract: ownerLiveStatus.authorization === 'interactive' },
    sessionToolRenderer,
    markdown,
    statuses,
    offline,
  };
  if (!readable) return <ChildConversationScreen {...props} />;
  return (
    <ChildConversationChrome
      key={JSON.stringify([transcriptKey, ownerLiveStatus.authGeneration])}
      spec={spec}
      authorized={authorized}
      canControl={() => {
        const owner = nativeStatus(ownerSessionId);
        const source = nativeStatus(id);
        return (
          !offline &&
          authorized() &&
          owner.authorization === 'interactive' &&
          owner.freshness === 'live' &&
          source.freshness === 'live' &&
          (source.authorization === 'interactive' || spec.steer?.draftTarget.kind === 'yaml-step')
        );
      }}
    >
      <NativeTemplateBoundary resetKey={Screen} fallback={<ChildConversationScreen {...props} />}>
        <Screen {...props} />
      </NativeTemplateBoundary>
    </ChildConversationChrome>
  );
}
function FocusedTranscript({
  foreground,
  runtime,
  ...props
}: React.ComponentProps<typeof NativeTranscript> & { foreground: boolean; runtime?: LiveRuntime }) {
  const visible = useVisible(foreground);
  const readable = useChildWatcher(runtime, props.slotProps?.sessionId ?? '', props.sessionId, visible);
  return readable ? <NativeTranscript {...props} /> : null;
}

/**
 * Dialog state belongs to the visible screen, not the session navigation/resource owner. On the
 * conversation route the chosen template draws the screen, else the bundled default, else the
 * built-in one; `phoneTemplate` uses the phone's own default for a list spanning several computers.
 */
function LiveSessionScreen({
  templated = false,
  phoneTemplate = false,
  ...props
}: SessionScreenProps & { templated?: boolean; phoneTemplate?: boolean }) {
  const { sessionId } = props;
  const participantAvatar = useCallback(
    (profileId: string) => loadParticipantAvatar(sessionId, profileId),
    [sessionId],
  );
  const participantName = useCallback((profileId: string) => loadParticipantName(sessionId, profileId), [sessionId]);
  const store = sessionStoreFor(sessionId);
  const dialog = useStore(store, (state) => state.dialog);
  const claimed = useStore(menuStore, (state) => state.claimed?.dialogId);
  const ownDialog = dialog !== null && claimed === dialog.id ? null : dialog;
  const focused = useIsFocused();
  const TemplateSession = useNativeTemplateScreen('session', phoneTemplate, splitHostId(sessionId)?.hostId);
  const BundledSession = bundledNativeTemplateScreen('session');
  const askId = focused && !props.readOnly ? ownDialog?.id : undefined;
  // A prompt for this screen clears the sheets over it, whether it just arrived or was waiting when the
  // screen came back into focus. A dialog an options sheet claimed is that sheet's own step.
  useEffect(() => {
    if (askId === undefined) return undefined;
    yieldSheets(t('native.app.answerBelow', 'Po needs your answer below. Close this sheet to reply.'));
    return () => yieldSheets(undefined);
  }, [askId]);
  const raw = useStore(store, (state) => (ownDialog ? state.entries : undefined));
  const activeTools = useStore(store, (state) => (ownDialog ? state.activeTools : undefined));
  const draft = useDialogDraft(sessionId, ownDialog);
  // The dialog whose reply could not be sent; a new dialog clears it without an effect.
  const [unsent, setUnsent] = useState<string>();
  const reply = (askId: string, run: () => void) => setUnsent(whenConnected(sessionId, run) ? undefined : askId);
  const ask =
    ownDialog === null || props.readOnly
      ? undefined
      : {
          id: ownDialog.id,
          method: ownDialog.method,
          title: ownDialog.title,
          placeholder: ownDialog.placeholder,
          ...(ownDialog.message ? { body: ownDialog.message } : {}),
          options:
            ownDialog.method === 'confirm'
              ? [
                  { id: 'yes', label: t('native.common.yes', 'Yes') },
                  { id: 'no', label: t('native.common.no', 'No') },
                ]
              : ownDialog.options.map((option) => ({ id: option, label: option })),
        };
  const screenProps: SessionScreenProps = {
    ...props,
    loadParticipantAvatar: participantAvatar,
    loadParticipantName: participantName,
    panel: isValidElement<WebPluginSlotProps>(props.panel)
      ? cloneElement(props.panel, { surfaceVisible: focused && dialog === null })
      : props.panel,
    liveTranscript: true,
    ...(ask
      ? {
          ask,
          onAnswer: (askId: string, optionId: string) =>
            reply(askId, () => {
              if (ownDialog?.method === 'confirm') answerDialogConfirm(askId, optionId === 'yes', sessionId);
              else answerDialogValue(askId, optionId, sessionId);
            }),
          onCancel: (askId: string) => reply(askId, () => cancelDialog(askId, sessionId)),
          ...(unsent === ask.id ? { promptError: t('native.app.notSent', 'Not sent. Reconnect and try again.') } : {}),
          dialogValue: draft.value,
          onDialogValueChange: (value: string) => updateDialogDraft(sessionId, ownDialog, { value }),
          promptInput: {
            dialog: ownDialog,
            entries: raw ?? [],
            activeTools: activeTools ?? [],
            statuses: props.statuses ?? {},
          },
        }
      : {}),
  };
  const builtIn = <SessionScreen {...screenProps} />;
  if (!templated) return builtIn;
  const bundled = BundledSession ? (
    <NativeTemplateBoundary fallback={builtIn} resetKey={BundledSession}>
      <BundledSession {...screenProps} />
    </NativeTemplateBoundary>
  ) : (
    builtIn
  );
  if (props.collaboration?.people || TemplateSession === undefined || TemplateSession === BundledSession)
    return bundled;
  return (
    <NativeTemplateBoundary fallback={bundled} resetKey={TemplateSession}>
      <TemplateSession {...screenProps} />
    </NativeTemplateBoundary>
  );
}

/** An `@session:<token>` in a message from `senderId`: that session's name as a chip, or the token once it is gone. */
function SessionReference({
  reference,
  senderId,
  onOpen,
  onLongPress,
}: {
  reference: string;
  senderId: string;
  onOpen: (sessionId: string) => void;
  onLongPress?: () => void;
}) {
  const t = useT();
  // One string, so a store update that leaves this session alone does not re-render the chip.
  const target = useStore(sessionsStore, (state) => {
    const mentioned = resolveSessionReference(
      reference,
      mentionableSessions(state, workspacesStore.state.byId, senderId, Date.now()),
    );
    return mentioned === undefined ? '' : `${mentioned.id}\n${mentioned.name}`;
  });
  if (target === '') return `@${reference}`;
  const [id, name] = target.split('\n') as [string, string];
  return (
    <ReferenceChip
      label={name.trim() || t('native.app.untitled', 'Untitled')}
      reference={`@${reference}`}
      onOpen={() => onOpen(id)}
      onLongPress={onLongPress}
    />
  );
}
function SessionTabTitle({ tab }: { tab: Pick<TransientTab, 'label' | 'translateLabel'> }) {
  const t = useT();
  return (
    <Text style={styles.headerName} numberOfLines={1}>
      {tab.translateLabel?.(t) ?? tab.label}
    </Text>
  );
}
export function SessionRoute({
  runtime,
  route,
  navigation,
  onFocus,
  onOpenHome,
  onWake,
  searchFiles,
  offline,
  onRetryActivity,
  nativeHost,
  allowGlobalActions,
  nativeAudio,
  nativeRealtime,
  runNativeVoice,
  composer,
  phoneTemplate,
  listed,
  noticeRevoked,
  hostLabel,
  draftPartition,
  orgId,
  associated,
}: NativeStackScreenProps<Routes, 'Session'> & {
  runtime?: LiveRuntime;
  /** The list this opened from spans several computers, so the phone's default template draws it. */
  phoneTemplate: boolean;
  /** The owning computer has answered with a live session list. */
  listed: boolean;
  noticeRevoked?: boolean;
  /** Display name of the owning computer for the unlisted empty state. */
  hostLabel?: string;
  draftPartition?: string;
  orgId?: string;
  associated?: boolean;
  composer: {
    text: Store<Record<string, string>>;
    captures: Store<Record<string, ComposerCapture[]>>;
    contexts: Store<Record<string, WebPluginContextItem[]>>;
  };
  allowGlobalActions: boolean;
  nativeAudio: ReturnType<typeof createNativeAudioSession>;
  nativeRealtime: NativeRealtimeHost;
  runNativeVoice: NonNullable<WebPluginSlotProps['runNativeVoice']>;
  onFocus: (sessionId: string | null) => void;
  onOpenHome?: (options?: { section?: 'approvals'; hostId?: string }) => void;
  onWake: (sessionId: string, options?: { silent?: boolean }) => Promise<void>;
  searchFiles: (sessionId: string, query: string) => Promise<string[]>;
  offline?: React.ComponentProps<typeof SessionScreen>['offline'];
  onRetryActivity: (sessionId: string) => void;
  nativeHost?: (sessionId: string) => NativeSlotHost;
}) {
  useRenderTrace('SessionRoute');
  const t = useT();
  const { sessionId: ownerSessionId } = route.params;
  const focused = useIsFocused();
  const appActive = useAppActive();
  const foreground = useVisible(appActive);
  const wakeAttempted = useRef<string | null>(null);
  const [selectedTabId, setSelectedTabId] = useState<string | null>(null);
  // The aside conversation sheet belongs to the tab that opened it, so switching tabs closes it.
  const [conversationOpen, setConversationOpen] = useState(false);
  useEffect(() => setConversationOpen(false), [selectedTabId]);
  const transientTabs = useTransientTabs(ownerSessionId);
  const selectedTab =
    transientTabs.find((tab) => tab.id === selectedTabId) ??
    webTabs(ownerSessionId).find((tab) => tab.id === selectedTabId);
  const sessionId = selectedTab?.targetSessionId ?? ownerSessionId;
  const activityScope =
    selectedTab?.targetSessionId === undefined
      ? undefined
      : transientTabs.find((tab) => tab.id === selectedTabId)?.activityScope;
  const ownerEntry = useRailEntry(ownerSessionId);
  const missing = listed && ownerEntry === undefined;
  // The parent keeps reporting workflow changes while conversation controls focus a child.
  useEffect(
    () => (!foreground || missing ? undefined : holdSessionChannels(ownerSessionId)),
    [ownerSessionId, missing, foreground],
  );
  const openSession = useOpenSession();
  const openWorkspace = useOpenWorkspace(splitHostId(sessionId)?.hostId);
  const inner = useRef<NativeStackNavigationProp<SessionRoutes> | null>(null);
  const drafts = composer.text;
  const setDrafts = (update: (current: Record<string, string>) => Record<string, string>) => drafts.setState(update);
  const captureDrafts = useStore(composer.captures);
  const captures = captureDrafts[sessionId] ?? [];
  const capturesRef = useMemo(
    () => ({
      get current() {
        return composer.captures.state[sessionId] ?? [];
      },
      set current(value: ComposerCapture[]) {
        composer.captures.setState((current) => ({ ...current, [sessionId]: value }));
      },
    }),
    [sessionId, composer],
  );
  const richRenderers = useMemo(createRichActivityRenderers, []);
  const contexts = useStore(composer.contexts);
  const [, registryChanged] = useState(0);
  useEffect(() => subscribeWebPluginRegistry(() => registryChanged((value) => value + 1)), []);
  useEffect(() => () => dropTransientTabs(ownerSessionId), [ownerSessionId]);
  // This route stays mounted under others, so its store must still be the one it reads on return.
  useEffect(() => sessionStores.hold(ownerSessionId), [ownerSessionId]);
  // One stable top-bar setter per tab screen, so a panel's header effect never loops on a new identity.
  const tabHeaders = useRef(new Map<string, (header: TabHeader) => void>());
  const [activityOpen, setActivityOpen] = useState(false);
  const [review, setReview] = useState<WebPluginSlotProps['reviewTarget'] & { sessionId: string }>();
  const [pendingDockFace, setPendingDockFace] = useState<string | undefined>(route.params.dockFace);
  useEffect(() => {
    if (!route.params.activity) return;
    if (route.params.activity === 'approval') {
      // A reused session route may still be showing a child session or another dock face.
      if (selectedTabId !== null) {
        inner.current?.popToTop();
        return;
      }
      setPendingDockFace('activity');
    }
    setPendingNoticeFocus({ sessionId: ownerSessionId, destination: route.params.activity });
    setActivityOpen(true);
    navigation.setParams({ activity: undefined });
  }, [route.params.activity, ownerSessionId, navigation, selectedTabId]);
  useEffect(() => {
    if (!route.params.dockFace) return;
    setPendingDockFace(route.params.dockFace);
    setActivityOpen(true);
    navigation.setParams({ dockFace: undefined });
  }, [route.params.dockFace, navigation]);
  const [optionsOpen, setOptionsOpen] = useState(false);
  const [waking, setWaking] = useState(false);
  const [wakeError, setWakeError] = useState<string>();
  const busy = useActivityBusy(sessionId) > 0;
  // Session attention is independent of the Home count for other sessions.
  const waiting = useActivityAttention(sessionId).waitingCount;
  // Other sessions waiting on the person, by the Home tab's reading, so the way back wears their count.
  const elsewhere = useStore(
    sessionsStore,
    (state) =>
      Object.entries(state.byId).filter(
        ([id, item]) =>
          id !== sessionId &&
          ((!item.summary.dormant && item.summary.awaitingInput) || (item.summary.pendingApprovalCount ?? 0) > 0),
      ).length,
  );
  // Only this session's entry: another session's summary push must not re-render the open conversation.
  const entry = useRailEntry(sessionId);
  const card = useMemo(() => (entry === undefined ? undefined : railSessionStatus(entry, Date.now())), [entry]);
  const summary = entry?.summary;
  // The compact role pill beside the title; ordinary sessions stay unbadged.
  const roleLabel = summary !== undefined && isAssistantSummary(summary) ? assistantRole(summary) : undefined;
  // Who is on the session, as its card in the list says it: the profile's face and name.
  const profile = summary?.profile;
  const agent =
    summary !== undefined && isAssistantSummary(summary)
      ? assistantName(summary)
      : profile && (profile.displayName ?? profile.name);
  const avatarUrl = useSessionAvatars([sessionId], entry === undefined ? {} : { [sessionId]: entry })[sessionId];
  const hostId = splitHostId(sessionId)?.hostId;
  const onOpenProviders =
    hostId === undefined
      ? undefined
      : (options?: OpenSettingsOptions) =>
          navigation.navigate('SettingsProviders', providerSettingsParams(hostId, options));
  const workspaceId = summary?.workspaceId;
  const profileName = profile?.name;
  const canOpenProfile =
    hostId !== undefined &&
    Boolean(profileName) &&
    webPluginRegistryForHost(hostId)
      .hostSlotFills(HOST_SLOTS.page)
      .some((fill) => fill.id === 'profiles' && fill.component);
  const openProfile = useCallback(() => {
    if (hostId === undefined || !profileName) return;
    navigation.push('Page', { ...homePageRoute(hostId, 'profiles'), workspaceId, pageItemId: profileName });
  }, [hostId, navigation, profileName, workspaceId]);
  const activityLoad = useActivityLoad(hostId, [
    'catalog',
    'catalog-partial',
    'host',
    'host-partial',
    'compatibility',
    `workspace:${summary?.workspaceId}`,
    `workspace-partial:${summary?.workspaceId}`,
    `session:${sessionId}`,
  ]);
  const title = ownerEntry?.summary.name || route.params.title;
  const status = listed ? (card?.status ?? '') : '';
  const clock = listed ? card?.clock : undefined;
  const tone = status.startsWith('running') ? 'running' : /(^|\s)failed/u.test(status) ? 'failed' : 'quiet';
  // A template may replace the header's title and right control; the back control stays the app's.
  const [templateHeader, setTemplateHeader] = useState<{ title?: ReactNode; right?: ReactNode } | null>(null);
  const header = useMemo(
    () => ({
      title,
      status,
      ...(clock ? { clock } : {}),
      waiting,
      busy,
      openActivity: () => setActivityOpen(true),
    }),
    [title, status, clock, waiting, busy],
  );
  // Latest slot props for the focused session, read by composer draft handoff.
  const headerSlotProps = useRef<WebPluginSlotProps | null>(null);
  // The session's own computer answers its session controls' requests, as Settings does for that computer.
  const headerApi = useMemo(
    () =>
      hostId === undefined || workspaceId === undefined
        ? undefined
        : { key: hostId, workspaceId, request: apiTransportForHost(hostId) },
    [hostId, workspaceId],
  );
  const sessionSpaceTransport = useMemo(
    () => (hostId === undefined ? undefined : { hostId, hostLabel, request: transportForHost(hostId) }),
    [hostId, hostLabel],
  );
  const sessionOptions = useMemo(
    () => ({
      headerTitle: () =>
        templateHeader?.title ?? (
          <View style={styles.headerTitle}>
            <View style={styles.headerRow}>
              {agent === undefined ? null : (
                <Pressable
                  style={styles.headerAvatar}
                  accessible={canOpenProfile}
                  accessibilityRole={canOpenProfile ? 'button' : undefined}
                  accessibilityLabel={
                    canOpenProfile ? t('native.app.openProfile', 'Open profile for {agent}', { agent }) : undefined
                  }
                  importantForAccessibility={canOpenProfile ? 'auto' : 'no-hide-descendants'}
                  accessibilityElementsHidden={!canOpenProfile}
                  disabled={!canOpenProfile}
                  onPress={openProfile}
                  hitSlop={8}
                >
                  <SessionHeaderAvatar agent={agent} avatarUrl={avatarUrl} />
                </Pressable>
              )}
              <Text style={styles.headerName} numberOfLines={1}>
                {title}
              </Text>
              {roleLabel ? <RoleBadge role={roleLabel} /> : null}
            </View>
            <View style={styles.headerRow}>
              {agent === undefined ? null : (
                <Text style={styles.headerAgent} numberOfLines={1}>
                  {status ? `${agent} ·` : agent}
                </Text>
              )}
              {clock ? (
                <LiveDuration style={styles.headerStatus(tone)} label={clock.label} since={clock.since} />
              ) : status ? (
                <Text style={styles.headerStatus(tone)} numberOfLines={1}>
                  {status}
                </Text>
              ) : null}
            </View>
          </View>
        ),
      headerRight: () =>
        templateHeader?.right ?? (
          <Button
            variant="ghost"
            size="icon"
            accessibilityLabel={
              waiting > 0
                ? t('native.app.activity.waiting', 'Activity, {count} waiting for you', { count: String(waiting) })
                : busy
                  ? t('native.app.activity.running', 'Activity, work running')
                  : t('native.app.activity', 'Activity')
            }
            onPress={() => setActivityOpen(true)}
          >
            <View>
              <ActivityIcon color={busy ? 'yellow' : 'hi'} />
              <CountBadge count={waiting} style={styles.activityBadge} />
            </View>
          </Button>
        ),
    }),
    [
      busy,
      waiting,
      status,
      tone,
      clock,
      title,
      roleLabel,
      templateHeader,
      agent,
      avatarUrl,
      profile?.name,
      canOpenProfile,
      openProfile,
    ],
  );
  useFocusEffect(
    useCallback(() => {
      onFocus(missing ? null : sessionId);
      return () => onFocus(null);
    }, [sessionId, onFocus, missing]),
  );
  useEffect(() => {
    if (!focused || selectedTabId !== null || activityOpen) {
      wakeAttempted.current = null;
      return;
    }
    // Seen live during this visit: a later dormant summary is a stop (Remove, release), not an opening.
    if (summary?.dormant === false) {
      wakeAttempted.current = sessionId;
      return;
    }
    if (
      !foreground ||
      wakeAttempted.current === sessionId ||
      route.params.activity ||
      offline ||
      summary?.dormant !== true ||
      entry?.attach === 'offline' ||
      summary.sessionProvenance === WORKFLOW_STEP_SESSION_PROVENANCE ||
      entry?.canInteract !== true
    )
      return;
    wakeAttempted.current = sessionId;
    setWaking(true);
    setWakeError(undefined);
    void onWake(sessionId, { silent: true })
      .catch((error: unknown) =>
        setWakeError(messageOf(error, t('native.app.wakeFailed', 'Po could not wake this session.'))),
      )
      .finally(() => setWaking(false));
  }, [
    focused,
    foreground,
    selectedTabId,
    activityOpen,
    route.params.activity,
    offline,
    summary?.dormant,
    entry?.attach,
    summary?.sessionProvenance,
    entry?.canInteract,
    sessionId,
    onWake,
  ]);
  const store = sessionStoreFor(sessionId);
  const statuses = useStore(store, (state) => state.statuses);
  const [, modesChanged] = useState(0);
  // active() returns a fresh array, not a stable external-store snapshot.
  useEffect(() => sessionModes.subscribe(sessionId, () => modesChanged((value) => value + 1)), [sessionId]);
  const wake = () => {
    setWaking(true);
    setWakeError(undefined);
    onWake(sessionId)
      .catch((error: unknown) =>
        setWakeError(messageOf(error, t('native.app.wakeFailed', 'Po could not wake this session.'))),
      )
      .finally(() => setWaking(false));
  };
  // Dictation and rewind hand text to the composer through the session. Only requests that arrive
  // while this screen is open apply, so reopening it does not paste the last one again.
  const editorTextRequest = useStore(store, (state) => state.editorTextRequest);
  const appliedEditorTexts = useRef<Record<string, string | undefined>>({ [sessionId]: editorTextRequest?.id });
  useEffect(() => {
    if (editorTextRequest === null || editorTextRequest.id === appliedEditorTexts.current[sessionId]) return;
    appliedEditorTexts.current[sessionId] = editorTextRequest.id;
    setDrafts((current) => {
      const draft = current[sessionId] ?? '';
      const text = editorTextRequest.append
        ? `${draft}${draft === '' || /\s$/u.test(draft) ? '' : ' '}${editorTextRequest.text}`
        : editorTextRequest.text;
      return { ...current, [sessionId]: text };
    });
  }, [editorTextRequest, sessionId]);
  const resolveFileLink = useFileLinks(sessionId);
  // Message text, as in the cockpit: images load from the session's open folders, and a path a plugin
  // claims opens that plugin's file view in this session's stack.
  const markdown = useMemo(() => {
    const hostId = splitHostId(sessionId)?.hostId;
    const openMentioned = (id: string) => openSession(hostId === undefined ? id : qualifyHostId(hostId, id));
    const onFileLink = (label: string, explicit = false) => {
      // `@session:<token>` opens that session, found among the ones on this session's computer.
      const mentioned = explicit
        ? undefined
        : resolveSessionReference(
            label,
            mentionableSessions(sessionsStore.state, workspacesStore.state.byId, sessionId, Date.now()),
          );
      if (mentioned !== undefined) return () => openMentioned(mentioned.id);
      const tab = explicit ? fileTabForPath(sessionId, label) : resolveFileLink(label);
      if (tab === undefined) return undefined;
      return () => {
        openTransientTab(ownerSessionId, tab);
        setActivityOpen(false);
        inner.current?.navigate('ActivityDetail', { tabId: tab.id }, { pop: true });
      };
    };
    return {
      loadImage: (path: string) => loadSessionImage(sessionId, path),
      onFileLink,
      // A reference draws as a chip: a session by its live name, a file a plugin claims by its basename.
      renderReference: (reference: string, options?: { onLongPress?: () => void }) => {
        if (reference.startsWith(SESSION_REFERENCE_SCHEME))
          return (
            <SessionReference
              reference={reference}
              senderId={sessionId}
              onOpen={openMentioned}
              onLongPress={options?.onLongPress}
            />
          );
        // Never the explicit path: a generic file preview would claim `space:` before po-space does.
        const open = onFileLink(reference);
        if (open === undefined) return undefined;
        const path = reference.slice(reference.indexOf(':') + 1);
        return (
          <ReferenceChip
            label={path.split('/').at(-1) || path}
            reference={`@${reference}`}
            onOpen={open}
            onLongPress={options?.onLongPress}
          />
        );
      },
    };
  }, [sessionId, ownerSessionId, resolveFileLink, openSession]);
  const openTab = useCallback((tabId: string | null) => {
    setActivityOpen(false);
    if (!inner.current) return;
    if (tabId === null) inner.current.popToTop();
    else inner.current.navigate('ActivityDetail', { tabId }, { pop: true });
  }, []);
  const observedTabs = useRef<{ owner: string; ids: Set<string> }>({ owner: ownerSessionId, ids: new Set() });
  useEffect(() => {
    if (observedTabs.current.owner !== ownerSessionId) observedTabs.current = { owner: ownerSessionId, ids: new Set() };
    const added = transientTabs.filter((tab) => !observedTabs.current.ids.has(tab.id)).at(-1);
    observedTabs.current.ids = new Set(transientTabs.map((tab) => tab.id));
    if (!added || !inner.current) return;
    const state = inner.current.getState();
    const route = state.routes[state.index];
    if (route?.name === 'ActivityDetail' && route.params?.tabId === added.id) return;
    setActivityOpen(false);
    inner.current.navigate('ActivityDetail', { tabId: added.id }, { pop: true });
  }, [ownerSessionId, transientTabs]);
  const accountGen = useStore(accountGeneration);
  const hostAuthOwnerEpoch = useStore(sessionsStore, (state) => state.hostAuthOwnerEpochs?.[hostId ?? 'default'] ?? 0);
  const collaboration = useNativeCollaboration(
    sessionId,
    foreground && focused && !missing && Boolean(draftPartition),
    hostId,
    workspaceId,
    orgId,
    associated === true,
    accountGen,
    hostAuthOwnerEpoch,
    draftPartition,
  );
  const scope = collaboration?.scope;
  const approvalPending = (summary?.pendingApprovalCount ?? 0) > 0;
  const protectedDraft = useRef(false);
  protectedDraft.current = Boolean(
    collaboration?.people && (collaboration.people.selected || collaboration.people.assistantOff || approvalPending),
  );
  const currentDraftOwner = useCallback(
    () =>
      accountGeneration.state === accountGen &&
      (sessionsStore.state.hostAuthOwnerEpochs?.[hostId ?? 'default'] ?? 0) === hostAuthOwnerEpoch &&
      sessionsStore.state.byId[sessionId]?.attach !== 'refused' &&
      sessionsStore.state.byId[sessionId]?.canInteract === true,
    [accountGen, hostAuthOwnerEpoch, hostId, sessionId],
  );
  useLayoutEffect(() => {
    if (!scope || !currentDraftOwner()) return;
    const release = bindComposerSubmitActor(sessionId, scope.accountKey.userId);
    const access = sessionsStore.subscribe(() => {
      if (!currentDraftOwner()) release();
    });
    return () => {
      access.unsubscribe();
      release();
    };
  }, [scope, sessionId, accountGen, hostAuthOwnerEpoch, entry?.canInteract, entry?.attach]);
  useEffect(() => {
    if (!scope || !currentDraftOwner()) return;
    setOutboxAccount(
      scope.hostId,
      scope.accountKey,
      () => sessionsStore.state.hostAuthOwnerEpochs?.[scope.hostId] ?? 0,
    );
    setOutboxRoom(scope.hostId, sessionId, scope.workspaceId, scope.audienceRevision, scope.participationRevision);
    return bindAssistantDraft(drafts, sessionId, scope, currentDraftOwner);
  }, [drafts, sessionId, scope, accountGen, hostAuthOwnerEpoch]);
  const dialogId = useStore(store, (state) => state.dialog?.id);
  const noticeDenied =
    noticeRevoked || missing || ownerEntry?.canInteract === false || ownerEntry?.attach === 'refused';
  const visibleLanding = useRef<string | undefined>(undefined);
  const transcriptNavigation = useMemo(
    () => createTranscriptNavigation(sessionId),
    [sessionId, accountGen, hostAuthOwnerEpoch],
  );
  useEffect(() => {
    transcriptNavigation.setActive(focused && foreground, selectedTabId === null);
  }, [transcriptNavigation, focused, foreground, selectedTabId]);
  useEffect(() => {
    const owner = splitHostId(sessionId);
    if (!owner || !focused || !foreground || selectedTabId !== null || activityOpen || optionsOpen) return;
    return setNativeVisibleTarget({
      hostRef: owner.hostId,
      sessionId: owner.localId,
      ...(dialogId && !noticeDenied ? { refKind: 'question', refId: dialogId } : {}),
      isMessageVisible: (id) =>
        visibleLanding.current ? visibleLanding.current === id : transcriptNavigation.isMessageVisible(id),
    });
  }, [
    sessionId,
    focused,
    foreground,
    selectedTabId,
    activityOpen,
    optionsOpen,
    transcriptNavigation,
    dialogId,
    noticeDenied,
  ]);
  useEffect(() => {
    const { refKind, refId, refRevision, directReview } = route.params;
    if (!refKind || !refId) return;
    if (directReview) {
      const done = () =>
        navigation.setParams({
          refKind: undefined,
          refId: undefined,
          refRevision: undefined,
          directReview: undefined,
        });
      if (!focused || noticeDenied) return done();
      if (!foreground || !listed) return;
      const kind = refKind === 'approval' ? 'approval' : refKind === 'feedback' ? 'feedback' : undefined;
      if (refRevision !== undefined && kind) {
        inner.current?.popToTop();
        setReview({ sessionId: ownerSessionId, kind, id: refId, revision: refRevision });
        setActivityOpen(true);
      }
      return done();
    }
    const finish = () => navigation.setParams({ refKind: undefined, refId: undefined });
    if (!focused || noticeDenied) return finish();
    if (!foreground || !listed) return;
    if (refKind !== 'message') {
      // Never redirect a stale question to a newer dialog on the same session.
      if (refKind === 'question') {
        if (ownerEntry?.attach !== 'attached') return;
        if (sessionStoreFor(ownerSessionId).state.dialog?.id !== refId) return finish();
      }
      if (refKind === 'approval' && !ownerEntry?.summary.pendingApprovalCount) return finish();
      setActivityOpen(false);
      inner.current?.popToTop();
      if (refKind !== 'question' && refKind !== 'idle-feedback') {
        setPendingNoticeFocus({ sessionId: ownerSessionId, ref: { kind: refKind, id: refId } });
      }
      return finish();
    }
    setActivityOpen(false);
    inner.current?.popToTop();
    if (selectedTabId !== null) return;
    // Legacy notices name a transcript entry directly, not a collaboration receipt.
    return transcriptNavigation.revealMessage(refId, finish);
  }, [
    focused,
    foreground,
    noticeDenied,
    listed,
    ownerSessionId,
    ownerEntry?.attach,
    ownerEntry?.summary.pendingApprovalCount,
    route.params.refKind,
    route.params.refId,
    route.params.refRevision,
    route.params.directReview,
    selectedTabId,
    transcriptNavigation,
    navigation,
  ]);
  const pendingFocus = useSyncExternalStore(subscribeInAppNotices, getInAppNoticeState).pendingFocus;
  useEffect(() => {
    const kind = pendingFocus?.ref?.kind;
    if (pendingFocus?.sessionId !== ownerSessionId || !pendingFocus.ref || (kind !== 'feedback' && kind !== 'approval'))
      return;
    if (!focused || noticeDenied || (kind === 'approval' && !ownerEntry?.summary.pendingApprovalCount)) {
      if (getInAppNoticeState().pendingFocus === pendingFocus) consumePendingNoticeFocus(ownerSessionId, kind);
      return;
    }
    if (!foreground || selectedTabId !== null || !listed) return;
    let active = true;
    setActivityOpen(false);
    inner.current?.popToTop();
    // Load the request now, so the Activity card (or its loading row) is ready if the transcript has no card.
    if (kind === 'approval') refreshActivityGroup(ownerSessionId, 'approval');
    void transcriptNavigation.revealRequest(pendingFocus.ref.id).then((found) => {
      if (!active || getInAppNoticeState().pendingFocus !== pendingFocus) return;
      consumePendingNoticeFocus(sessionId, kind);
      if (!found) {
        setPendingDockFace('activity');
        // Focus the Approval group itself, not just the Activity face, so its loading row shows.
        if (kind === 'approval') setPendingNoticeFocus({ sessionId: ownerSessionId, destination: 'approval' });
        setActivityOpen(true);
      }
    });
    return () => {
      active = false;
      transcriptNavigation.cancel();
      if (getInAppNoticeState().pendingFocus === pendingFocus) consumePendingNoticeFocus(sessionId, kind);
    };
  }, [
    ownerSessionId,
    sessionId,
    focused,
    foreground,
    pendingFocus,
    transcriptNavigation,
    selectedTabId,
    listed,
    noticeDenied,
    ownerEntry?.summary.pendingApprovalCount,
  ]);
  const canInteract = entry?.canInteract === true;
  const liveStatus = nativeStatus(ownerSessionId);
  const ownerLiveStatus = useMemo(
    () => liveStatus,
    [liveStatus.authGeneration, liveStatus.connection, liveStatus.freshness, liveStatus.authorization],
  );
  // The app rebuilds these callbacks on every render, so the held props call the latest one instead.
  const openHome = useRef(onOpenHome);
  openHome.current = onOpenHome;
  const restoreConnection = useRef(offline?.onRestore);
  restoreConnection.current = offline?.onRestore;
  const isOffline = offline !== undefined;
  const restoring = offline?.restoring;
  const childOffline = useMemo(
    () => (isOffline ? { onRestore: () => restoreConnection.current?.(), restoring } : undefined),
    [isOffline, restoring],
  );
  const conversationInput = useRef<ComponentRef<typeof TextInput>>(null);
  const transitioning = useRef(false);
  const activeModes = sessionModes.active(sessionId).join('\n');
  // Every transcript row holds these props, so they change only with what they carry. A summary, attention or
  // navigation update that leaves them alone draws no row again.
  const slotProps = useMemo(() => {
    const next: WebPluginSlotProps = nativeSlotProps(
      sessionId,
      statuses,
      openTab,
      (text) => {
        const addition = text.trim();
        if (!addition) return;
        setDrafts((current) => {
          const draft = current[sessionId] ?? '';
          return { ...current, [sessionId]: `${draft}${draft === '' || /\s$/.test(draft) ? '' : ' '}${addition}` };
        });
      },
      {
        ...richRenderers,
        transcriptEntry: transcriptNavigation.bridge,
        canInteract,
        authGeneration: ownerLiveStatus.authGeneration,
        ownerLiveStatus,
        resolveSessionLiveStatus: nativeStatus,
        holdSessionChannels: foreground ? (runtime?.holdSessionChannels ?? holdSessionChannels) : inactiveHold,
        retargetTransientTab: (id, patch) => {
          if (
            patch.targetSessionId &&
            splitHostId(patch.targetSessionId)?.hostId !== splitHostId(ownerSessionId)?.hostId
          )
            return;
          retargetTransientTab(ownerSessionId, id, patch);
        },
        updateTransientTabLabel: (id, label) => updateTransientTabLabel(ownerSessionId, id, label),
        renderChildConversation: (spec) => (
          <NativeChild
            spec={spec}
            host={next}
            ownerSessionId={ownerSessionId}
            foreground={foreground && focused}
            phoneTemplate={phoneTemplate}
            runtime={runtime}
            offline={childOffline}
            openFile={(tab) => {
              openTransientTab(ownerSessionId, tab);
              openTab(tab.id);
            }}
          />
        ),
        // Session pages such as the Insert sheet's reach the session's own computer, as its header controls do.
        ...(headerApi ? { dashboardApi: headerApi } : {}),
        ...(sessionSpaceTransport ? { spaceTransport: sessionSpaceTransport } : {}),
        renderMcpApp: ({ key, toolCallId }) => <McpAppView key={key} toolCallId={toolCallId} sessionId={sessionId} />,
        nativeSaveFile,
        nativeAudio,
        runNativeVoice,
        nativeAuthor: {
          renderPdf: ({ key, ...request }) => (
            <NativeAuthorPdfView key={key} {...request} expectedSessionId={sessionId} />
          ),
          renderVideo: ({ key, ...request }) => (
            <NativeAuthorVideoView key={key} {...request} expectedSessionId={sessionId} />
          ),
          renderHtml: ({ key, ...request }) => (
            <NativeAuthorHtmlView key={key} {...request} expectedSessionId={sessionId} sessionId={sessionId} />
          ),
          renderCapture: ({ key, ...request }) => (
            <NativeAuthorCaptureSurface key={key} {...request} expectedSessionId={sessionId} sessionId={sessionId} />
          ),
          cropImage: (request) => cropAuthorImage({ ...request, expectedSessionId: sessionId }),
          loadDraft: async (path) => {
            const owner = splitHostId(sessionId);
            if (!owner || !draftPartition || !currentDraftOwner())
              throw new Error('Author drafts require an admitted session.');
            return loadNativeAuthorDraft(owner.hostId, sessionId, path, draftPartition);
          },
          saveDraft: async (path, value) => {
            const owner = splitHostId(sessionId);
            if (!owner || !draftPartition || !currentDraftOwner())
              throw new Error('Author drafts require an admitted session.');
            await saveNativeAuthorDraft(owner.hostId, sessionId, path, value, draftPartition);
          },
        },
        nativeRealtime: nativeRealtime.factory,
        takeComposerDraft: () => {
          const text = drafts.state[sessionId] ?? '';
          if (!currentDraftOwner() || !canTransferNativeDraft(text, protectedDraft.current)) return '';
          setDrafts((current) => ({ ...current, [sessionId]: '' }));
          return text;
        },
        // Sessions on this session's own computer: a global server method reaches only those.
        listSessions: () =>
          liveSessionOptions(
            sessionsStore.state,
            workspacesStore.state.byId,
            sessionId,
            splitHostId(sessionId)?.hostId,
            Date.now(),
          ),
        ...nativeHost?.(sessionId),
        // Only the sections this app has a screen for; others are ignored, as the slot contract allows.
        // A session's Settings request opens its own computer, however many are paired.
        openSettings: (section: string, options?: OpenSettingsOptions) => {
          setOptionsOpen(false);
          const owner = splitHostId(sessionId)?.hostId;
          if (!owner && !allowGlobalActions) {
            Alert.alert(t('native.app.tab.settings', 'Settings'), hostOwnershipPending());
            return;
          }
          if (section === 'providers') navigation.navigate('SettingsProviders', providerSettingsParams(owner, options));
          else if (owner && canInteract && canonicalSettingsSection(section) === 'vault')
            openVaultPanel(
              navigation,
              owner,
              options?.environmentId,
              workspaceId ? { sessionId, workspaceId } : undefined,
            );
        },
        submitCapture: (capture) => submitCapture(sessionId, capture),
        attachComposerCapture: (capture) => {
          const staged = stageNativeCapture(capturesRef.current, composer.contexts.state[sessionId] ?? [], capture);
          capturesRef.current = staged;
        },
        openSession: (id, options) => {
          const target = splitHostId(id);
          if (options?.transientTab && target && target.hostId !== hostId) return;
          openSession(!target && hostId ? qualifyHostId(hostId, id) : id, options);
        },
        supportsSessionDestination: true as const,
        supportsSessionDockFace: true as const,
        openHome: (options) => {
          setActivityOpen(false);
          openHome.current?.({
            ...options,
            ...(options?.hostId === undefined && hostId !== undefined ? { hostId } : {}),
          });
          navigation.navigate('Tabs', { screen: 'Home' });
        },
        openWorkspace,
        ...(hostId
          ? {
              openPage: (pageId: string, itemId?: string) => {
                navigation.push('Page', {
                  ...homePageRoute(hostId, pageId),
                  workspaceId,
                  ...(itemId === undefined ? {} : { pageItemId: itemId }),
                });
              },
            }
          : {}),
        openTransientTab: (tab) => {
          openTransientTab(
            ownerSessionId,
            sessionId === ownerSessionId ? tab : { ...tab, targetSessionId: tab.targetSessionId ?? sessionId },
          );
          openTab(tab.id);
        },
        setTransientTabSession: (tabId, targetSessionId, retainComposer) =>
          setTransientTabSession(ownerSessionId, tabId, targetSessionId, retainComposer),
        closeTransientTab: (tabId) => {
          closeTransientTab(ownerSessionId, tabId);
          const state = inner.current?.getState();
          const current = state?.routes[state.index];
          if (current?.name === 'ActivityDetail' && current.params?.tabId === tabId) openTab(null);
        },
        renderThread: (threadId, options) => (
          <FocusedTranscript
            slotProps={next}
            sessionToolRenderer={sessionToolRenderer}
            runtime={runtime}
            foreground={foreground && focused}
            sessionId={sessionId}
            threadId={threadId}
            options={options}
            markdown={markdown}
          />
        ),
        renderSessionTranscript: (targetSessionId, options) => (
          <FocusedTranscript
            slotProps={next}
            sessionToolRenderer={sessionToolRenderer}
            runtime={runtime}
            foreground={foreground && focused}
            sessionId={targetSessionId}
            options={options}
            markdown={{ loadImage: (path) => loadSessionImage(targetSessionId, path) }}
          />
        ),
        attachComposerContext: (item) =>
          composer.contexts.setState((current) => ({
            ...current,
            [sessionId]: [
              ...(current[sessionId] ?? []).filter((entry) => entry.source !== item.source || entry.id !== item.id),
              item,
            ],
          })),
      },
    );
    next.surfaceVisible = foreground;
    next.openDockFace = (faceId) => {
      setPendingDockFace(faceId);
      setActivityOpen(true);
    };
    if (sessionId === ownerSessionId && canInteract) {
      next.handoffComposerDraft = (text) =>
        handoffDraft(sessionId, text, {
          eligible: () => {
            const current = sessionsStore.state.byId[sessionId];
            return (
              navigation.isFocused() &&
              currentDraftOwner() &&
              canTransferNativeDraft(drafts.state[sessionId] ?? '', protectedDraft.current) &&
              inner.current !== null &&
              headerSlotProps.current?.sessionId === sessionId &&
              current?.canInteract === true &&
              !current.summary.dormant
            );
          },
          append: next.appendComposerDraft,
          reveal: () => openTab(null),
          focus: () => {
            const state = inner.current?.getState();
            const input = conversationInput.current;
            if (transitioning.current || state?.routes[state.index]?.name !== 'Conversation' || !input) return false;
            input.focus();
            return true;
          },
        });
    }
    return next;
  }, [
    activeModes,
    allowGlobalActions,
    canInteract,
    capturesRef,
    childOffline,
    composer,
    currentDraftOwner,
    draftPartition,
    drafts,
    focused,
    foreground,
    headerApi,
    hostId,
    markdown,
    nativeAudio,
    nativeHost,
    nativeRealtime,
    navigation,
    openSession,
    openTab,
    openWorkspace,
    ownerLiveStatus,
    ownerSessionId,
    phoneTemplate,
    richRenderers,
    runNativeVoice,
    runtime,
    sessionId,
    sessionSpaceTransport,
    statuses,
    transcriptNavigation,
    workspaceId,
  ]);
  const request = route.params.transientTab;
  const latestSlots = useRef(slotProps);
  useLayoutEffect(() => {
    latestSlots.current = slotProps;
  }, [slotProps]);
  useEffect(() => {
    if (!request || !focused || !foreground || ownerLiveStatus.authorization === 'unknown') return;
    const controller = new AbortController();
    const slots = latestSlots.current;
    void resolveTransientTab(request, {
      sessionId: ownerSessionId,
      slotProps: { ...slots, sessionId: ownerSessionId },
      signal: controller.signal,
    }).then((result) => {
      if (controller.signal.aborted) return;
      navigation.setParams({ transientTab: undefined });
      if (
        result.status === 'resolved' &&
        isReadAuthorized(nativeStatus(ownerSessionId)) &&
        (!result.tab.targetSessionId ||
          splitHostId(result.tab.targetSessionId)?.hostId === splitHostId(ownerSessionId)?.hostId)
      ) {
        openTransientTab(ownerSessionId, result.tab);
        inner.current?.navigate('ActivityDetail', { tabId: result.tab.id }, { pop: true });
      } else Alert.alert(t('native.app.activityGone', 'This activity is no longer available'));
    });
    return () => controller.abort();
  }, [
    request,
    focused,
    foreground,
    ownerSessionId,
    navigation,
    ownerLiveStatus.authorization,
    accountGen,
    hostAuthOwnerEpoch,
    t,
  ]);
  // An image a message carries, or an attached picture, open full screen over the session.
  const [viewing, setViewing] = useState<{ uri: string; name?: string; dispose?: () => void }>();
  const closeViewer = () =>
    setViewing((current) => {
      current?.dispose?.();
      return undefined;
    });
  const openImage = (image: { uri: string; name?: string }) => setViewing(image);
  // Reads the attachment through the owning host: pictures open in the viewer, other files in the system's handler.
  // A failure rejects with the SessionAssetError, so the card shows the calm expired state or Retry.
  const openAttachment = async (file: { path: string; name: string; mimeType: string }) => {
    const asset = await loadSessionAttachment(sessionId, file.path);
    if (asset.contentType.startsWith('image/')) {
      setViewing({ uri: asset.url, name: file.name, dispose: () => asset.dispose() });
      return;
    }
    try {
      await Linking.openURL(asset.url);
    } finally {
      asset.dispose();
    }
  };
  // A peer's session opens only when this phone already knows it, qualified to the peer's own computer.
  const knownSessions = useStore(sessionsStore, (state) => Object.keys(state.byId).join('\n'));
  const openPeer = useCallback(
    (peerSessionId: string) => {
      const hostId = splitHostId(sessionId)?.hostId;
      const target =
        splitHostId(peerSessionId) !== undefined || hostId === undefined
          ? peerSessionId
          : qualifyHostId(hostId, peerSessionId);
      return sessionsStore.state.byId[target] === undefined ? undefined : () => openSession(target);
    },
    // The known sessions are the dependency: a peer's link appears once this phone lists its session.
    [sessionId, openSession, knownSessions],
  );
  headerSlotProps.current = slotProps;
  const removeContext = (source: string, id: string) => {
    capturesRef.current = capturesRef.current.filter(
      (capture) => capture.context.source !== source || capture.context.id !== id,
    );
    composer.contexts.setState((current) => ({
      ...current,
      [sessionId]: (current[sessionId] ?? []).filter((item) => item.source !== source || item.id !== id),
    }));
  };
  /** One send for the composer and the first session's starters: not connected keeps the draft rather than throw. */
  const send = (
    text: string,
    tab?: TransientTab | ReturnType<typeof webTabs>[number],
    queue = false,
    targetOperationId?: string,
  ): boolean | Promise<boolean> => {
    if (
      protectedDraft.current ||
      (collaboration && (store.state.agentLocked || store.state.dialog != null || !currentDraftOwner()))
    )
      return false;
    if (collaboration?.targeted(text) && (text.trim().startsWith('/') || capturesRef.current.length)) return false;
    if (text.trim().startsWith('/') && capturesRef.current.length > 0) return false;
    const builtin = builtinCommandFrame(text);
    if (builtin?.type === 'compact' && builtin.clear !== true) {
      let pending: Promise<boolean> | undefined;
      if (
        !whenConnected(sessionId, () => {
          pending = submitMessageWithAck(text.trim(), [], sessionId);
        })
      ) {
        return false;
      }
      return (pending ?? Promise.resolve(false)).then((accepted) => {
        if (!accepted) return false;
        capturesRef.current = [];
        composer.contexts.setState((current) => ({ ...current, [sessionId]: [] }));
        markSentFromPhone();
        return true;
      });
    }
    const read = tab && 'composerContext' in tab ? tab.composerContext : undefined;
    const submittedCaptures = [...capturesRef.current];
    const submittedContexts = [...(contexts[sessionId] ?? [])];
    const message = nativeComposerMessage(
      text,
      sessionId,
      [...submittedContexts, ...submittedCaptures.map((capture) => capture.context)],
      read,
    );
    const images = submittedCaptures.map(({ data, mimeType }) => ({ type: 'image' as const, data, mimeType }));
    const live = () => {
      let pending: Promise<boolean> | undefined;
      whenConnected(sessionId, () => {
        pending =
          collaboration && !text.trim().startsWith('/') && !submittedCaptures.length
            ? collaboration.submit(message, targetOperationId, text)
            : submitNativePrompt(message, images, sessionId, !queue, currentDraftOwner, targetOperationId);
      });
      return pending ?? Promise.resolve(false);
    };
    const ordinary =
      !queue && targetOperationId === undefined && !text.trimStart().startsWith('/') && !collaboration?.targeted(text);
    const pending =
      ordinary && headerApi && draftPartition && summary?.sessionProvenance !== WORKFLOW_STEP_SESSION_PROVENANCE
        ? submitSavedNativePrompt(
            headerApi,
            draftPartition,
            sessionId,
            { message, images },
            currentDraftOwner,
            collaboration || (!summary?.dormant && hasSessionProtocol(sessionId)) ? live : undefined,
          )
        : live();
    return pending.then((accepted) => {
      if (!accepted) return false;
      const submittedCaptureSet = new Set(submittedCaptures);
      capturesRef.current = capturesRef.current.filter((capture) => !submittedCaptureSet.has(capture));
      const submittedContextSet = new Set(submittedContexts);
      composer.contexts.setState((current) => ({
        ...current,
        [sessionId]: (current[sessionId] ?? []).filter((item) => !submittedContextSet.has(item)),
      }));
      markSentFromPhone();
      return true;
    });
  };
  // The session first run opened greets the person with their Po's starters until the first message.
  const welcome = useStore(firstSessionWelcomeStore, (saved) => (saved?.sessionId === sessionId ? saved : null));
  // Notices, such as Help mode turning on, do not end the welcome; the first message does.
  const conversing = useStore(store, (state) => {
    // Streaming deltas only replace the assistant tail. Skip scanning old notices on every tick.
    const tail = state.entries.at(-1);
    return (
      tail?.kind === 'assistant' ||
      tail?.kind === 'user' ||
      state.entries.some((entry) => entry.kind === 'user' || entry.kind === 'assistant')
    );
  });
  const welcomePo = STARTER_POS.find((po) => po.id === welcome?.poId);
  const starter = STARTER_POS.find((po) => po.alias === profile?.name) ?? welcomePo;
  const welcomeView =
    !conversing && entry?.canInteract && !summary?.dormant ? (
      <FirstSessionWelcome
        key={sessionId}
        po={starter}
        avatarUrl={welcomePo && (!profile || profile.name === welcomePo.alias) ? undefined : avatarUrl}
        interests={welcome?.interests}
        readDraft={() => drafts.state[sessionId] ?? ''}
        onInsert={(text) => {
          const input = conversationInput.current;
          if (!input) return;
          setDrafts((current) => ({ ...current, [sessionId]: text }));
          requestAnimationFrame(() => {
            if (input !== conversationInput.current || drafts.state[sessionId] !== text) return;
            input.focus();
            input.setSelection(text.length, text.length);
          });
        }}
      />
    ) : undefined;
  const crew = useMemo(
    () => ({
      name: agent ?? crewArt(starter?.id).name,
      icon: crewFace(profile?.name ?? starter?.id, avatarUrl),
    }),
    [agent, profile?.name, starter, avatarUrl],
  );
  const isAside = (tab?: TransientTab | ReturnType<typeof webTabs>[number]) =>
    tab !== undefined && 'composerAside' in tab && tab.composerAside === true;
  const unlistedEmpty = (
    <EmptyState
      size="page"
      title={t('native.app.sessionUnlisted', 'No longer listed on {host}', {
        host: hostLabel ?? t('native.app.thisComputer', 'This computer'),
      })}
      description={t('native.app.sessionUnlisted.hint', 'This session was removed or ended on that computer.')}
      action={{ label: t('native.common.goBack', 'Go back'), onAction: () => navigation.goBack() }}
    />
  );
  const renderScreen = (
    tab?: TransientTab | ReturnType<typeof webTabs>[number],
    setTabHeader?: (header: TabHeader) => void,
  ) =>
    missing ? (
      unlistedEmpty
    ) : (
      <SessionPage>
        {!tab &&
        focused &&
        foreground &&
        !noticeDenied &&
        selectedTabId === null &&
        route.params.refKind === 'message' &&
        route.params.refId ? (
          <MessageLanding
            key={JSON.stringify([sessionId, accountGen, hostAuthOwnerEpoch, route.params.refId])}
            sessionId={sessionId}
            visible={visibleLanding}
            eventId={route.params.refId}
            onClose={() => navigation.setParams({ refKind: undefined, refId: undefined })}
          />
        ) : null}
        <LiveSessionScreen
          onOpenProviders={onOpenProviders}
          collaboration={
            collaboration
              ? {
                  team: collaboration.team,
                  people: collaboration.people
                    ? {
                        ...collaboration.people,
                        directory: { ...collaboration.people.directory, profiles: agent ? [{ name: agent }] : [] },
                      }
                    : undefined,
                  approvalPending,
                }
              : associated
                ? { team: true }
                : undefined
          }
          // Only the conversation is the template's; Activity detail pages stay the app's own.
          {...(tab ? {} : { templated: true, phoneTemplate, header, setHeader: setTemplateHeader })}
          {...(tab ? {} : { crew, welcome: welcomeView, empty: welcomePo ? welcomeView : undefined })}
          readOnly={
            entry?.canInteract !== true ||
            Boolean(tab && (!tab.retainComposer || (tab.targetSessionId && summary?.dormant)))
          }
          slotProps={slotProps}
          transcriptNavigation={tab ? undefined : transcriptNavigation}
          markdown={markdown}
          // Captures show as thumbnails in the composer, so only text context gets a chip.
          contextItems={contexts[sessionId] ?? []}
          onRemoveContext={removeContext}
          draftStore={drafts}
          {...(tab
            ? {
                panel: isAside(tab) ? (
                  <tab.panel
                    {...slotProps}
                    setTabHeader={setTabHeader}
                    openConversation={() => setConversationOpen(true)}
                  />
                ) : (
                  <tab.panel {...slotProps} setTabHeader={setTabHeader} />
                ),
                retainComposer: tab.retainComposer === true && !(tab.targetSessionId && summary?.dormant),
              }
            : {})}
          {...(tab && isAside(tab)
            ? {
                composerAside: true,
                // Background stack screens keep their tabs mounted; only the selected one shows the sheet.
                conversationOpen: conversationOpen && tab.id === selectedTabId,
                onConversationOpenChange: setConversationOpen,
                asideLabel: ('translateLabel' in tab ? tab.translateLabel?.(t) : undefined) ?? tab.label,
              }
            : {})}
          sessionId={sessionId}
          statuses={statuses}
          sessionToolRenderer={sessionToolRenderer}
          {...(offline ? { offline } : {})}
          onSend={(text, targetOperationId) => send(text, tab, false, targetOperationId)}
          onOpenImage={openImage}
          openAttachment={openAttachment}
          onOpenPeer={openPeer}
          onQuoted={() => conversationInput.current?.focus()}
          composer={{
            ...(!tab ? { inputRef: conversationInput } : {}),
            live: true,
            searchFiles: (query: string) => searchFiles(sessionId, query),
            onQueueReply: collaboration ? (text: string) => send(text, tab, true) : undefined,
            mentionSessions: () =>
              mentionableSessions(sessionsStore.state, workspacesStore.state.byId, sessionId, Date.now()),
            references: (query: string) => fileLinkMentions(sessionId, query),
            uploadAttachment: uploadSessionAttachment,
            onAbort: () => whenConnected(sessionId, () => abortRun(sessionId)),
            onOpenOptions: () => setOptionsOpen(true),
            captures,
            onRemoveCapture: ({ context }) => removeContext(context.source, context.id),
          }}
          {...(summary?.dormant === true && sessionId === ownerSessionId
            ? {
                stopped: {
                  onWake: wake,
                  waking,
                  folder:
                    summary.workspaceId && workspacesStore.state.byId[summary.workspaceId]?.kind === 'session'
                      ? ''
                      : summary.cwd,
                  ...(wakeError === undefined ? {} : { error: wakeError }),
                },
              }
            : {})}
        />
        <Sheet open={viewing !== undefined} onOpenChange={(open) => !open && closeViewer()}>
          <SheetContent>
            <SheetHeader>
              <SheetTitle>{viewing?.name ?? t('native.app.image', 'Image')}</SheetTitle>
            </SheetHeader>
            {viewing ? <ImageViewer uri={viewing.uri} label={viewing.name ?? t('native.app.image', 'Image')} /> : null}
          </SheetContent>
        </Sheet>
      </SessionPage>
    );
  return (
    <View style={{ flex: 1 }}>
      <SessionStack.Navigator
        screenLayout={surfaceLayout}
        screenOptions={{ headerBackButtonDisplayMode: 'minimal' }}
        screenListeners={{
          transitionStart: () => {
            transitioning.current = true;
          },
          transitionEnd: () => {
            transitioning.current = false;
          },
          state: (event) => {
            const state = event.data.state;
            const selected = state.routes[state.index ?? 0];
            setSelectedTabId(
              selected?.name === 'ActivityDetail' ? (selected.params as SessionRoutes['ActivityDetail']).tabId : null,
            );
          },
        }}
      >
        <SessionStack.Screen
          name="Conversation"
          options={{
            ...sessionOptions,
            // A round chevron like the Activity button opposite; the stock back button spelled out the "Tabs" route.
            headerLeft: () => (
              <Button
                variant="ghost"
                size="icon"
                accessibilityLabel={
                  elsewhere > 0
                    ? elsewhere === 1
                      ? t('native.app.back.waitingOne', 'Back, 1 other session waiting for you')
                      : t('native.app.back.waitingMany', 'Back, {count} other sessions waiting for you', {
                          count: String(elsewhere),
                        })
                    : t('native.common.back', 'Back')
                }
                onPress={() => navigation.goBack()}
              >
                <View>
                  <View style={styles.backChevron}>
                    <ChevronRightIcon color="hi" />
                  </View>
                  <CountBadge count={elsewhere} style={styles.activityBadge} />
                </View>
              </Button>
            ),
          }}
        >
          {({ navigation: child }) => {
            inner.current = child;
            return renderScreen();
          }}
        </SessionStack.Screen>
        <SessionStack.Screen
          name="ActivityDetail"
          getId={({ params }) => params.tabId}
          options={({ route: detail }) => {
            const tab =
              transientTabs.find((tab) => tab.id === detail.params.tabId) ??
              webTabs(ownerSessionId).find((tab) => tab.id === detail.params.tabId);
            return {
              title:
                (tab && 'translateLabel' in tab ? tab.translateLabel?.(t) : undefined) ??
                tab?.label ??
                t('native.app.activity', 'Activity'),
              // iOS 26 defaults to a whole-screen back swipe, which steals drags on Author canvases; keep the edge swipe.
              fullScreenGestureEnabled: false,
            };
          }}
          listeners={({ route: detail }) => ({
            beforeRemove: () => {
              tabHeaders.current.delete(detail.params.tabId);
              closeTransientTab(ownerSessionId, detail.params.tabId);
            },
          })}
        >
          {({ route: detail, navigation: child }) => {
            inner.current = child;
            const tab =
              transientTabs.find((candidate) => candidate.id === detail.params.tabId) ??
              webTabs(ownerSessionId).find((candidate) => candidate.id === detail.params.tabId);
            if (missing) return unlistedEmpty;
            if (!tab)
              return (
                <EmptyState
                  size="page"
                  tone="error"
                  title={t('native.app.activityGone', 'This activity is no longer available')}
                  description={t(
                    'native.app.activityGone.hint',
                    'It closed or finished. The conversation keeps everything it produced.',
                  )}
                  action={{ label: t('native.common.goBack', 'Go back'), onAction: () => child.goBack() }}
                />
              );
            let setTabHeader = tabHeaders.current.get(tab.id);
            if (!setTabHeader) {
              setTabHeader = (header) =>
                child.setOptions({
                  headerTitle: () => (
                    <View style={styles.headerTitle}>
                      <SessionTabTitle tab={tab} />
                      {header.subtitle ? (
                        <Text style={styles.headerStatus('quiet')} numberOfLines={1}>
                          {header.subtitle}
                        </Text>
                      ) : null}
                    </View>
                  ),
                  headerRight: header.action === undefined ? undefined : () => header.action,
                });
              tabHeaders.current.set(tab.id, setTabHeader);
            }
            return (
              <TabHeaderContext.Provider value={setTabHeader}>
                {renderScreen(tab, setTabHeader)}
              </TabHeaderContext.Provider>
            );
          }}
        </SessionStack.Screen>
      </SessionStack.Navigator>
      <ActivitySheet
        sessionId={sessionId}
        scope={activityScope}
        open={activityOpen}
        onOpenChange={(open) => {
          setActivityOpen(open);
          if (!open) setReview(undefined);
        }}
        review={review?.sessionId === sessionId && !noticeDenied ? review : undefined}
        onReturnToConversation={() => inner.current?.popToTop()}
        initialFace={pendingDockFace}
        onFaceConsumed={() => setPendingDockFace(undefined)}
        slotProps={slotProps}
        load={activityLoad}
        onRetry={() => onRetryActivity(sessionId)}
      />
      {entry?.canInteract === true ? (
        <SessionOptionsSheet
          onOpenProviders={onOpenProviders}
          sessionId={sessionId}
          handoff={orgId !== undefined ? 'cloud' : (collaboration?.handoff ?? 'unavailable')}
          open={optionsOpen}
          onOpenChange={setOptionsOpen}
          sessionActions={
            optionsOpen && hostId !== undefined
              ? webPluginRegistryForHost(hostId)
                  .hostSlotFills(HOST_SLOTS.sessionMenu)
                  .map(({ pluginId, id, component: Action }) =>
                    Action ? (
                      <ToolRendererBoundary key={JSON.stringify([sessionId, pluginId, id])} toolName={id}>
                        {(failed) => (failed ? null : <Action {...slotProps} />)}
                      </ToolRendererBoundary>
                    ) : null,
                  )
              : null
          }
          onOpenWorkspaceDefaults={() => navigation.navigate('SettingsWorkspaces', hostId ? { hostId } : undefined)}
          {...sessionOrganizationLinks({
            sessionId,
            hostId,
            workspaceId,
            summary: entry.summary,
            push: (route) =>
              route.name === 'OrgChart'
                ? navigation.push('OrgChart', route.params)
                : navigation.push('Page', route.params),
          })}
        />
      ) : null}
    </View>
  );
}

function SessionPage({ children }: { children: ReactNode }) {
  const headerHeight = useHeaderHeight();
  return (
    <KeyboardAvoidingView style={{ flex: 1 }} behavior="padding" keyboardVerticalOffset={headerHeight}>
      {children}
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create((theme) => ({
  headerTitle: { alignItems: 'center', maxWidth: '100%' },
  backChevron: { transform: [{ rotate: '180deg' }] },
  // On the Activity icon's top-right, ringed in the header's background.
  activityBadge: { position: 'absolute', top: -6, right: -8, borderColor: theme.colors.bg },
  headerRow: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(1.5), maxWidth: '100%' },
  headerAvatar: {
    width: 20,
    height: 20,
    borderRadius: theme.borderRadius.full,
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
    backgroundColor: theme.colors['tint-green'],
  },
  headerName: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.lg,
    lineHeight: theme.lineHeight.lg,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.hi,
    flexShrink: 1,
  },
  headerAgent: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.hi,
    flexShrink: 1,
  },
  headerStatus: (tone: 'running' | 'failed' | 'quiet') => ({
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: tone === 'running' ? theme.colors.yellow : tone === 'failed' ? theme.colors.red : theme.colors.dim,
    flexShrink: 1,
  }),
}));
