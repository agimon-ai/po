import {
  isReadAuthorized,
  type NativeTemplateSessionProps,
  type OpenSettingsOptions,
  useT,
} from '@agimon-ai/po-core/native';
import type {
  ToolMessageRenderProps,
  ToolResultView,
  ThreadViewOptions,
  WebPluginSlotProps,
} from '@agimon-ai/po-core/web';
import {
  Button,
  EmptyState,
  fontOf,
  List,
  type ListBottomPosition,
  type ListCatchUp,
  type ListHandle,
  LoadingState,
  MessageIcon,
  type MarkdownProps,
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  Tabs,
  TabsList,
  TabsTrigger,
} from '@agimon-ai/po-native-components';
import {
  restrictSlotPropsForChildTranscript,
  formatQuotedDraft,
  historyStore,
  ImageRefScope,
  messageCards,
  rewindAvailability,
  rewindToMessageWithAck,
  subscribeWebPluginRegistry,
  personaInitials,
  requestLatestHistory,
  retryHistory,
  transcriptCatchUp,
  requestNewerHistory,
  requestOlderHistory,
  responseTurns,
  sessionStoreFor,
  retrySettingsSwitch,
  confirmSettingsSend,
  dismissSettingsSwitch,
  switchTarget,
  parseSelection,
  resolveModes,
  selectionAxes,
  type SettingsChange,
  sessionModes,
  firstSettingsMismatch,
  sharesStreamingPrefix,
  liveSwitchNotice,
  switchPending,
  subscribeThread,
  unsubscribeThread,
  threadStoreKey,
  holdSessionChannels,
  HOST_SLOTS,
  pluginUserMessageActions,
  renderRegion,
  slotFills,
  type TimelineEntry as DashboardEntry,
  transcriptTurns,
  toolMessageProps,
  toolPromptClaim,
  type ToolPromptInput,
  ToolRendererBoundary,
  streamedSessions,
  useImageRefs,
  webTabs,
  useRenderTrace,
} from '@agimon-ai/po-web-dashboard/core';
import { useStore } from '@tanstack/react-store';
import { setStringAsync } from 'expo-clipboard';
import {
  type ComponentType,
  memo,
  type ReactElement,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from 'react';
import { AccessibilityInfo, Keyboard, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { ActivityPanel, CrewActivity, CrewMotion } from '../components/ActivityPanel';
import { Composer, type ComposerProps } from '../components/Composer';
import { DialogSheet } from '../components/DialogSheet';
import { MessageActionsSheet, type MessageActionsTarget } from '../components/MessageActionsSheet';
import type { MessageCardActions } from '../components/MessageCardStack';
import { PeopleDock, PeopleJournal, type PeopleComposer } from '../components/PeopleDock';
import { SessionQueueSheet } from '../components/QueueSheet';
import { nativeContinuations } from '../components/senderRuns';
import { nativeSlotProps } from '../components/slotProps';
import { SwitchNotice } from '../components/SwitchNotice';
import { type TimelineEntry, TimelineItem } from '../components/TimelineItem';
import { childHost } from './childAuthority';
import type { NativeTranscriptNavigation } from './transcriptNavigation';

export { createTranscriptNavigation, findTranscriptRowIndex } from './transcriptNavigation';

const CONVERSATION_TAB = 'conversation';
const EMPTY_ENTRIES: readonly TimelineEntry[] = [];
const EMPTY_STATUSES: Readonly<Record<string, string>> = {};
const MemoTimelineItem = memo(TimelineItem);
/** One function for the component's lifetime that runs the latest body, for handlers that memoized rows hold. */
function useStableHandler<Args extends unknown[], Result>(handler: (...args: Args) => Result) {
  const latest = useRef(handler);
  latest.current = handler;
  return useCallback((...args: Args): Result => latest.current(...args), []);
}
const entryKey = (entry: TimelineEntry) => entry.id;
/** The most tool calls one transcript cell holds; a longer run splits into several groups. */
const TOOL_GROUP_LIMIT = 20;
/** Calls per durable seq bucket when a run's start was never scanned (ordinalBase "unknown"). */
const TOOL_SEQ_BUCKET = 40;

/**
 * The stable chunk a tool call belongs to, from its run id and position, so a chunk key never moves when older
 * pages prepend or the live tail appends. A run whose start was scanned counts calls from 0; one that was not
 * buckets by durable journal seq. Calls with neither fall back to counting within the loaded window.
 */
export function toolChunkKey(entry: TimelineEntry): string | undefined {
  const group = entry.activityGroupId;
  if (group === undefined) return undefined;
  if (entry.ordinalBase === 'start' && entry.ordinal !== undefined)
    return 'tools:' + group + ':' + Math.floor(entry.ordinal / TOOL_GROUP_LIMIT);
  if (entry.seq !== undefined) return 'tools:' + group + ':seq:' + Math.floor(entry.seq / TOOL_SEQ_BUCKET);
  return undefined;
}
/** The conversation sheet's one detent, leaving the panel above it in view. */
const ASIDE_SNAP_POINTS = ['58%'];

/** The tool entry fields a plugin renderer reads, carried as TimelineEntry.payload. */
export interface ToolPayload {
  toolCallId: string;
  args: Record<string, unknown>;
  result: ToolResultView | null;
  output: string;
  running: boolean;
  isError: boolean;
}

/**
 * The app's session contract plus the presentation hooks a template may add. Every addition is
 * optional, so a template screen typed with these props still accepts what the app hands it.
 */
export interface SessionScreenProps extends NativeTemplateSessionProps {
  collaboration?: { team: boolean; people?: PeopleComposer; approvalPending?: boolean };
  entries?: readonly TimelineEntry[];
  /** Session-bound authenticated participant picture read. Omitted until the host supplies its transport. */
  loadParticipantAvatar?: (profileId: string) => Promise<string | undefined>;
  /** Session-bound cached participant name read, for a sender recorded by id alone. */
  loadParticipantName?: (profileId: string) => Promise<string | undefined>;
  /** The opener for a peer session an intercom message came from, or undefined when it is not reachable. */
  onOpenPeer?: (sessionId: string) => (() => void) | undefined;
  /** Opens a file attached to a message; see MessageCardActions.openAttachment. */
  openAttachment?: MessageCardActions['openAttachment'];
  /** Called after a message is quoted into the draft, such as to focus the composer. */
  onQuoted?: () => void;
  /** Opens an image a message carries or names full screen; without it images are not tappable. */
  onOpenImage?: (image: { uri: string; name?: string }) => void;
  /** Options and run controls for the composer row. */
  composer?: Omit<ComposerProps, 'onSend' | 'disabled' | 'value' | 'onChangeText'>;
  /** Lets a template regroup and redraw transcript rows; absent keeps the built-in tool groups and rows. */
  transcript?: SessionTranscript;
  transcriptNavigation?: NativeTranscriptNavigation;
  /** With a retained-composer panel, the prompt lives in a conversation sheet over the panel instead of below it. */
  composerAside?: boolean;
  /** Whether that conversation sheet is open; the app owns it so the panel can open it too. */
  conversationOpen?: boolean;
  onConversationOpenChange?: (open: boolean) => void;
  /** Opens Settings > Providers on this session's owning host (consumed in Step 4c recovery actions). */
  onOpenProviders?: (options?: OpenSettingsOptions) => void;
  /** What the panel shows, named in the sheet's About line; absent leaves the line out. */
  asideLabel?: string;
  /**
   * Shown in place of the conversation while given, such as the first session's welcome; the app stops
   * giving it once the conversation has a message. A person's own package may still wrap or replace it.
   */
  empty?: ReactNode;
  /** Shown only after loading confirms there is no transcript. */
  welcome?: ReactNode;
  crew?: { name: string; icon?: string };
}

/** Live turn metadata; static entries and older hosts can omit it. */
export interface NativeTranscriptContext {
  /** Verified pending calls are neither grouped nor replaced with summaries. */
  retained?: ReadonlySet<string>;
  /** Ordered response scopes. Their entries share identity with the ungrouped timeline rows. */
  responses?: readonly { id: string; settled: boolean; entries: readonly TimelineEntry[] }[];
  streaming?: boolean;
}

type ActivityOf = (entry: TimelineEntry) => readonly string[];

export interface SessionTranscript {
  /** The returned grouper can keep unchanged groups by identity between renders. */
  createGrouper: (
    activityOf: ActivityOf,
    /** False for a call whose renderer presents it as a message (`timelinePresentation !== "tool"`); keep it inline. */
    isGroupable?: (entry: TimelineEntry) => boolean,
  ) => (entries: readonly TimelineEntry[], context?: NativeTranscriptContext) => TimelineEntry[];
  /**
   * `entry` arrives with images the transcript sent by reference filled in once read.
   * `builtIn` draws one entry the default way, with plugin tool cards, for rows the template keeps.
   */
  renderItem: (
    entry: TimelineEntry,
    builtIn: (entry: TimelineEntry) => ReactElement,
    /** The session's slot props, for a row that opens plugin surfaces such as Author. */
    slotProps: WebPluginSlotProps,
  ) => ReactElement | null;
  /** Optional overlay mounted at the transcript boundary (inside ImageRefScope), outside recycled list cells. */
  renderOverlay?: (
    entries: readonly TimelineEntry[],
    builtIn: (entry: TimelineEntry) => ReactElement,
    slotProps: WebPluginSlotProps,
  ) => ReactNode;
  /** True when a row already shows the turn at work, so the screen leaves out its own Working line. */
  showsWork?: (
    entries: readonly TimelineEntry[],
    context?: NativeTranscriptContext,
    activityOf?: ActivityOf,
  ) => boolean;
}

/** Re-renders when plugin installs change what the registry resolves. */
function useRegistryVersion(): number {
  const [version, bump] = useReducer((value: number) => value + 1, 0);
  useEffect(() => subscribeWebPluginRegistry(bump), []);
  return version;
}

export function SessionScreen(props: SessionScreenProps) {
  useRenderTrace('SessionScreen');
  const t = useT();
  const {
    sessionId,
    entries = EMPTY_ENTRIES,
    onSend,
    sessionToolRenderer,
    ask,
    onAnswer,
    onCancel,
    activity,
    error,
    composer,
    stopped,
    offline,
  } = props;
  const people = props.collaboration?.people;
  const statuses = props.statuses ?? EMPTY_STATUSES;
  const [activeTab, setActiveTab] = useState(CONVERSATION_TAB);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [actionTarget, setActionTarget] = useState<TimelineEntry>();
  const messageActions = pluginUserMessageActions();
  const updateDraft =
    props.onDraftChange ?? ((text: string) => setDrafts((current) => ({ ...current, [sessionId]: text })));
  // Text added to the composer from outside it: the shared draft store when the app owns one, else this screen's.
  const editDraft = (edit: (draft: string) => string) => {
    if (props.draftStore) {
      props.draftStore.setState((current) => ({ ...current, [sessionId]: edit(current[sessionId] ?? '') }));
      return;
    }
    if (props.onDraftChange) {
      props.onDraftChange(edit(props.draft ?? drafts[sessionId] ?? composer?.initialText ?? ''));
      return;
    }
    setDrafts((current) => ({ ...current, [sessionId]: edit(current[sessionId] ?? composer?.initialText ?? '') }));
  };
  const quote = (text: string) => {
    editDraft((draft) => formatQuotedDraft(draft, text));
    props.onQuoted?.();
  };
  const quoteEntry = useStableHandler((entry: TimelineEntry) => quote(messageProse(entry)));

  const appendDraft = useStableHandler((text: string) => {
    const addition = text.trim();
    if (!addition) return;
    editDraft((draft) => `${draft}${draft === '' || /\s$/.test(draft) ? '' : ' '}${addition}`);
  });
  // Every transcript row holds these props, so they change only with what a row reads, never with each screen render.
  const activeModes = sessionModes.active(sessionId).join('\n');
  const slotProps = useMemo(
    () =>
      props.slotProps ??
      nativeSlotProps(sessionId, statuses, (tabId) => setActiveTab(tabId ?? CONVERSATION_TAB), appendDraft),
    [props.slotProps, sessionId, statuses, activeModes, appendDraft],
  );
  const openImage = useStableHandler((image: { uri: string; name?: string }) => props.onOpenImage?.(image));
  const openAttachment = useStableHandler<
    Parameters<NonNullable<MessageCardActions['openAttachment']>>,
    ReturnType<NonNullable<MessageCardActions['openAttachment']>>
  >((file) => props.openAttachment!(file));
  const openProviders = useStableHandler((options?: OpenSettingsOptions) => props.onOpenProviders?.(options));
  const onOpenProviders = props.onOpenProviders && openProviders;
  const openReference = props.markdown?.onFileLink;
  const canOpenImage = props.onOpenImage !== undefined;
  const canOpenAttachment = props.openAttachment !== undefined;
  const cardActions = useMemo<MessageCardActions>(
    () => ({
      sessionId,
      slotProps,
      ...(openReference ? { openReference } : {}),
      ...(canOpenImage ? { openImage } : {}),
      ...(canOpenAttachment ? { openAttachment } : {}),
    }),
    [sessionId, slotProps, openReference, canOpenImage, openImage, canOpenAttachment, openAttachment],
  );
  const activityOf = useToolActivity(sessionId, statuses, slotProps, sessionToolRenderer);
  const pluginTabs = webTabs(sessionId);
  const tabs = [
    { id: CONVERSATION_TAB, label: t('nativeDashboard.session.conversation', 'Conversation') },
    ...pluginTabs.map(({ id, label }) => ({ id, label })),
  ];
  const ActivePanel = pluginTabs.find((tab) => tab.id === activeTab)?.panel;
  const prompt =
    !props.readOnly && props.promptInput && onAnswer && onCancel
      ? // The app builds it from the dashboard's own session state, so the contract's wide shape narrows back.
        toolPromptClaim(props.promptInput as ToolPromptInput, null, sessionId)
      : null;
  const fallbackAsk =
    !props.readOnly && ask && onAnswer ? (
      <DialogSheet
        ask={ask}
        onAnswer={onAnswer}
        onCancel={onCancel}
        value={props.dialogValue}
        onChangeValue={props.onDialogValueChange}
      />
    ) : null;
  const asking =
    prompt && onAnswer && onCancel ? (
      <ToolRendererBoundary key={`${sessionId}:${prompt.dialog.id}`} toolName={prompt.entry?.name ?? 'dialog'}>
        {(failed) =>
          failed ? (
            fallbackAsk
          ) : prompt.entry ? (
            <prompt.prompt.component
              {...toolMessageProps(slotProps, prompt.entry, statuses)}
              dialog={prompt.dialog}
              answer={(value) => onAnswer(prompt.dialog.id, value)}
              cancel={() => onCancel(prompt.dialog.id)}
            />
          ) : (
            <prompt.prompt.component
              {...slotProps}
              dialog={prompt.dialog}
              answer={(value) => onAnswer(prompt.dialog.id, value)}
              cancel={() => onCancel(prompt.dialog.id)}
            />
          )
        }
      </ToolRendererBoundary>
    ) : (
      fallbackAsk
    );
  const askingId = asking === null ? undefined : (prompt?.dialog.id ?? ask?.id);
  const askingTitle = prompt?.dialog.title ?? ask?.title;
  // Screen readers hear a question once when it arrives, not on every re-render.
  useEffect(() => {
    if (askingId !== undefined)
      AccessibilityInfo.announceForAccessibility(
        t('nativeDashboard.session.asking', 'Po is asking: {title}', {
          title: askingTitle ?? t('nativeDashboard.session.aQuestion', 'a question'),
        }),
      );
  }, [askingId, askingTitle, t]);
  // An empty conversation shows the app's own card unless the app gives one; a person's package may still wrap or replace it.
  // A live screen passes no `entries`; its transcript is the session store, so emptiness is read there,
  // and until the first history page lands it is loading rather than empty.
  const change = useStore(sessionStoreFor(sessionId), (state) => state.settingsSwitch);
  // A completed switch is a history row; only an in-progress or unresolved failed one shows live.
  const liveChange = useStore(sessionStoreFor(sessionId), (state) =>
    liveSwitchNotice(state.settingsSwitch, state.entries),
  );
  const recovery = useRecovery(sessionId);
  const canRetrySwitch = !offline && !stopped && !props.readOnly && !recovery.disconnected;
  const mismatch = useStore(sessionStoreFor(sessionId), (state) => firstSettingsMismatch(state.entries));
  // Confirm one held message at a time. Never label a confirmation with an unadmitted local edit.
  const remote = useStore(sessionStoreFor(sessionId), (state) => {
    if (mismatch?.kind !== 'queued' || !change) return undefined;
    // The latest receipt can cover fewer axes than changed since this message was written.
    const { statuses, widgets, modes, agent } = state;
    const preset = parseSelection(statuses['po-preset'] ?? '').preset;
    const changed = Object.entries(change?.winners ?? {})
      .filter(([key, winner]) => winner.revision !== (mismatch.displayedRevisions?.[key] ?? 0))
      .map(([key]) => key);
    const axes = new Set(changed.map((key) => key.split(':')[0]));
    const values = {
      ...Object.fromEntries(selectionAxes(statuses).map((axis) => [axis.name, axis.values])),
      ...(preset ? { preset: [preset] } : {}),
      ...(agent ? { model: [agent.provider + '/' + agent.model], thinking: [agent.thinkingLevel] } : {}),
      fast: [String(state.fastMode)],
      mode: resolveModes(statuses, widgets, modes)
        .filter((mode) => mode.availability === 'on')
        .map((mode) => mode.id),
      ...(change?.phase === 'failed' ? change.from : change?.to),
      ...change?.actual,
      ...change?.queued?.to,
    };
    const to = Object.fromEntries(Object.entries(values).filter(([key]) => axes.has(key)));
    const modeIds = changed.filter((key) => key.startsWith('mode:')).map((key) => key.slice(5));
    const off = modeIds.filter((id) => !values.mode.includes(id));
    if (modeIds.length) to.mode = modeIds.filter((id) => values.mode.includes(id));
    const ready = change && axes.size > 0 && Object.keys(to).length === axes.size;
    return ready ? switchTarget({ ...change, from: { mode: off }, to }, t) : undefined;
  });
  const editsPending = useStore(sessionStoreFor(sessionId), (state) =>
    Boolean(Object.keys(state.settingClient?.intents ?? {}).length),
  );
  const liveEmpty = useStore(
    sessionStoreFor(sessionId),
    (state) =>
      (state.hasNewerHistory || state.pendingSteers.length === 0) &&
      (state.entries.length === 0 ||
        (state.entries.at(-1)?.kind === 'queued' && state.entries.every((entry) => entry.kind === 'queued'))),
  );
  const liveLoaded = useStore(streamedSessions, (state) => state.has(sessionId));
  // A saved (dormant) session pages through the same reader as a live one.
  const canPageHistory = useStore(historyStore, (state) => state[sessionId]?.canPage === true);
  const storeTranscript = props.liveTranscript === true || canPageHistory;
  const hasOlderHistory = useStore(historyStore, (state) => storeTranscript && state[sessionId]?.hasMore === true);
  const emptyRegion = people?.entries.length ? null : props.empty === undefined &&
    props.liveTranscript &&
    liveEmpty &&
    !liveLoaded ? (
    <LoadingState size="page" label={t('nativeDashboard.session.loading', 'Loading conversation')} />
  ) : props.empty !== undefined || (storeTranscript ? liveEmpty && !hasOlderHistory : entries.length === 0) ? (
    renderRegion(
      HOST_SLOTS.emptyStateRegion,
      props.empty ?? props.welcome ?? (
        <EmptyState
          size="page"
          icon={<MessageIcon size={24} />}
          title={t('nativeDashboard.session.emptyTitle', 'No messages yet')}
          description={
            props.readOnly
              ? t('nativeDashboard.session.emptyReadOnly', 'Messages show here once the session has some.')
              : t('nativeDashboard.session.emptyHint', 'Send a message to start working with Po.')
          }
        />
      ),
      slotProps,
      sessionId,
    )
  ) : null;
  const aside = props.composerAside === true && props.panel !== undefined;
  const conversationOpen = aside && props.conversationOpen === true;
  const pendingComposer = Boolean(
    props.readOnly &&
    props.liveTranscript &&
    props.panel === undefined &&
    (offline || recovery.disconnected || !liveLoaded),
  );
  const composerShown =
    !aside &&
    (!props.readOnly || pendingComposer) &&
    !stopped &&
    !prompt &&
    (props.panel === undefined || props.retainComposer === true);
  const locked = useStore(sessionStoreFor(sessionId), (state) => state.agentLocked || state.dialog != null);
  const busyReply = useStore(sessionStoreFor(sessionId), (state) =>
    state.lifecycle ? state.lifecycle.operation?.kind === 'run' : state.streaming,
  );
  const blocked = Boolean(locked || asking || stopped || props.collaboration?.approvalPending || people?.assistantOff);
  const hasPeople = people?.hasOtherMember ?? (people?.directory?.members?.length ?? 0) > 1;
  const privateDock =
    people && !props.readOnly && (people.selected || people.assistantOff || (hasPeople && blocked)) ? (
      <PeopleDock
        busy={busyReply}
        people={people}
        locked={blocked}
        source={
          composer?.searchFiles
            ? { searchFiles: composer.searchFiles, sessions: composer.mentionSessions }
            : composer?.completion
        }
      />
    ) : null;
  const composerProps: ComposerProps = {
    ...composer,
    destination: people
      ? {
          people: {
            hasOtherMember: hasPeople,
            assistantOff: people.assistantOff,
            onSelect: people.onSelect,
            disabled: people.disabled,
            pendingOff: people.pendingOff,
            setParticipation: people.setParticipation,
            directory: people.directory,
          },
          name: props.crew?.name,
        }
      : undefined,
    portrait: props.crew?.icon,
    onSend,
    disabled: Boolean(ask) || pendingComposer,
    value: props.draftStore ? undefined : (props.draft ?? drafts[sessionId] ?? composer?.initialText ?? ''),
    onChangeText: props.draftStore ? undefined : updateDraft,
    draftStore: props.draftStore,
    sessionId,
    slotProps,
  };
  const promptDock = (inset: boolean) => (
    // ponytail: a fixed share of the screen keeps the transcript visible; the prompt scrolls inside it.
    <View style={[styles.promptDock, inset && styles.promptInset]}>
      {props.promptError ? (
        <Text style={styles.promptError} accessibilityRole="alert">
          {props.promptError}
        </Text>
      ) : null}
      {prompt ? <PromptFrame>{asking}</PromptFrame> : asking}
    </View>
  );
  const contextChips = props.contextItems?.length ? (
    <View style={styles.contextItems}>
      {props.contextItems.map((item) => (
        <Button
          key={`${item.source}:${item.id}`}
          variant="ghost"
          size="sm"
          accessibilityLabel={t('nativeDashboard.session.removeContext', 'Remove {label}', { label: item.label })}
          onPress={() => props.onRemoveContext?.(item.source, item.id)}
        >
          {item.label} ×
        </Button>
      ))}
    </View>
  ) : null;
  // The footer stays given so the sheet keeps its footer slot; its content mounts only while open, so the
  // composer's autoFocus lands after present() has dismissed the keyboard of the field behind.
  const asideFooter = aside ? (
    <View style={styles.asideFooter}>
      {conversationOpen ? (
        <>
          {privateDock ? null : contextChips}
          {props.asideLabel ? (
            <Text style={styles.about} numberOfLines={1}>
              {t('nativeDashboard.session.about', 'About {label}', { label: props.asideLabel ?? '' })}
            </Text>
          ) : null}
          {asking ? (
            promptDock(false)
          ) : !privateDock && !props.readOnly && !stopped ? (
            <Composer {...composerProps} quiet autoFocus />
          ) : null}
          {privateDock}
        </>
      ) : null}
    </View>
  ) : undefined;
  const stripFills = slotFills(HOST_SLOTS.conversationStrip, sessionId);
  return (
    <View style={styles.screen}>
      {!props.slotProps && tabs.length > 1 ? (
        <Tabs value={activeTab} onValueChange={setActiveTab}>
          <TabsList>
            {tabs.map((tab) => (
              <TabsTrigger key={tab.id} value={tab.id}>
                {tab.label}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
      ) : null}
      {/* Plugin lines about this session, such as the run a workflow step belongs to, wrapping with an 8px gap. */}
      {stripFills.length > 0 ? (
        <View testID="conversation-strip-bar" style={styles.stripBar}>
          {stripFills.map(({ pluginId, id, component: Strip }) =>
            Strip ? <Strip key={`${pluginId}:${id}`} {...slotProps} /> : null,
          )}
        </View>
      ) : null}
      {props.panel !== undefined ? (
        <View style={styles.list}>{props.panel}</View>
      ) : ActivePanel ? (
        <View style={styles.list}>
          <ActivePanel {...slotProps} />
        </View>
      ) : emptyRegion ? (
        <View style={styles.list}>{emptyRegion}</View>
      ) : (
        <SessionTimeline
          collaboration={props.collaboration}
          change={change}
          canRetrySwitch={canRetrySwitch}
          transcriptKey={sessionId}
          entries={entries}
          live={props.liveTranscript}
          slotProps={slotProps}
          statuses={statuses}
          sessionToolRenderer={sessionToolRenderer}
          onMessageActions={props.readOnly ? undefined : setActionTarget}
          onQuote={props.readOnly ? undefined : quoteEntry}
          cardActions={cardActions}
          loadParticipantName={props.loadParticipantName}
          onOpenPeer={props.onOpenPeer}
          markdown={props.markdown}
          transcript={props.transcript}
          transcriptNavigation={props.transcriptNavigation}
          activityOf={activityOf}
          crew={props.crew}
          loadParticipantAvatar={props.loadParticipantAvatar}
          onOpenProviders={onOpenProviders}
        />
      )}
      {emptyRegion && liveChange && !props.panel && !ActivePanel ? (
        <SwitchNotice
          change={liveChange}
          key={liveChange.id}
          heldCount={recovery.heldCount}
          error={recovery.error}
          pending={recovery.pending}
          onDismiss={canRetrySwitch ? () => dismissSettingsSwitch(sessionId, liveChange.id) : undefined}
          onRetry={canRetrySwitch ? () => retrySettingsSwitch(sessionId, liveChange.id) : undefined}
        />
      ) : null}
      {mismatch?.kind === 'queued' && !props.panel && !ActivePanel ? (
        <SwitchNotice
          key={JSON.stringify([mismatch.id, change?.winners])}
          preview={mismatch.text}
          remote={remote ?? t('sessionSwitch.new', 'the new settings')}
          pending={recovery.pending || editsPending || !remote || switchPending(change)}
          onSend={
            canRetrySwitch
              ? async () => {
                  // A frame may have won the race with a press on the previous label.
                  const latest = sessionStoreFor(sessionId).state;
                  if (
                    Object.keys(latest.settingClient?.intents ?? {}).length ||
                    latest.settingsSwitch !== change ||
                    !latest.entries.includes(mismatch)
                  )
                    return false;
                  return confirmSettingsSend(sessionId, mismatch.id);
                }
              : undefined
          }
        />
      ) : null}
      {/* A document panel carries its own progress in the host header; only failures still show here. */}
      {props.panel !== undefined || switchPending(change) ? (
        <ActivityPanel error={error} />
      ) : props.liveTranscript ? (
        <LiveActivity
          transcriptKey={sessionId}
          error={error}
          crew={props.crew}
          composerCue={Boolean(
            composerShown &&
            composerProps.portrait &&
            (composerProps.completion || (composerProps.live && composerProps.searchFiles)),
          )}
          showsWork={props.crew ? undefined : props.transcript?.showsWork}
          activityOf={activityOf}
        />
      ) : (
        <ActivityPanel status={props.transcript?.showsWork?.(entries) ? undefined : activity} error={error} />
      )}
      {offline ? (
        <View style={styles.offline} accessibilityLiveRegion="polite">
          <Text style={styles.offlineText}>
            {props.readOnly || stopped
              ? t('nativeDashboard.session.offlineReadOnly', 'Po on your computer is not connected.')
              : t('nativeDashboard.session.offline', 'Po on your computer is not connected. Your message is kept.')}
          </Text>
          <Button
            variant="ghost"
            size="sm"
            loading={offline.restoring ?? false}
            loadingLabel={t('nativeDashboard.session.restoring', 'Restoring the connection')}
            onPress={offline.onRestore}
          >
            {t('nativeDashboard.session.restore', 'Restore')}
          </Button>
        </View>
      ) : null}
      {/* A question stays in view below the panel while the sheet is closed; the open sheet carries it. */}
      {asking && !conversationOpen ? promptDock(!composerShown && !privateDock) : null}
      {!privateDock && !aside && (props.panel === undefined || props.retainComposer) ? contextChips : null}
      {/* Queued messages sit above the Composer, as in the cockpit: promote, remove, clear and resume. */}
      {!privateDock && composerShown && !props.readOnly ? <SessionQueueSheet sessionId={sessionId} /> : null}
      {!props.readOnly && stopped ? (
        <View style={styles.stopped}>
          <Text style={styles.stoppedTitle}>{t('nativeDashboard.session.stoppedTitle', 'Session stopped')}</Text>
          <Text style={styles.stoppedText}>
            {t('nativeDashboard.session.stoppedText', 'Review the conversation above, then wake to continue.')}
            {stopped.folder
              ? t('nativeDashboard.session.stoppedFolder', ' History is on disk in {folder}.', {
                  folder: stopped.folder,
                })
              : t('nativeDashboard.session.stoppedSaved', ' Your history is saved.')}
          </Text>
          {stopped.error ? (
            <Text style={styles.stoppedError} accessibilityRole="alert">
              {stopped.error}
            </Text>
          ) : null}
          <Button
            variant="primary"
            size="md"
            loading={stopped.waking}
            loadingLabel={t('nativeDashboard.session.waking', 'Waking')}
            onPress={stopped.onWake}
          >
            {t('nativeDashboard.session.wake', 'Wake session')}
          </Button>
        </View>
      ) : composerShown && !privateDock ? (
        <Composer {...composerProps} />
      ) : null}
      {!aside && (props.panel === undefined || props.retainComposer) ? privateDock : null}
      {aside ? (
        // No backdrop: the panel above stays visible and usable while the conversation is open.
        <Sheet open={conversationOpen} onOpenChange={props.onConversationOpenChange}>
          <SheetContent
            snapPoints={ASIDE_SNAP_POINTS}
            backdrop={false}
            keep
            background="bg"
            scrollable={false}
            footer={asideFooter}
          >
            <SheetHeader closeLabel={t('nativeDashboard.session.closeConversation', 'Close the conversation')}>
              <SheetTitle>{t('nativeDashboard.session.conversation', 'Conversation')}</SheetTitle>
            </SheetHeader>
            <SessionTimeline
              collaboration={props.collaboration}
              change={change}
              canRetrySwitch={canRetrySwitch}
              transcriptKey={sessionId}
              entries={entries}
              live={props.liveTranscript}
              slotProps={slotProps}
              statuses={statuses}
              sessionToolRenderer={sessionToolRenderer}
              onMessageActions={props.readOnly ? undefined : setActionTarget}
              onQuote={props.readOnly ? undefined : quoteEntry}
              cardActions={cardActions}
              loadParticipantName={props.loadParticipantName}
              onOpenPeer={props.onOpenPeer}
              markdown={props.markdown}
              transcript={props.transcript}
              activityOf={activityOf}
              crew={props.crew}
              loadParticipantAvatar={props.loadParticipantAvatar}
              onOpenProviders={onOpenProviders}
            />
          </SheetContent>
        </Sheet>
      ) : null}
      <MessageActionsSheet
        sessionId={sessionId}
        message={props.readOnly ? undefined : actionsTarget(actionTarget)}
        actions={messageActions}
        onClose={() => setActionTarget(undefined)}
        onQuote={quote}
        onCopy={(text) => void setStringAsync(text).catch(() => undefined)}
        rewind={
          actionTarget
            ? { ...rewindState(sessionId, t), run: (messageId) => rewindToMessageWithAck(messageId, sessionId) }
            : undefined
        }
      />
      {!props.readOnly &&
        slotFills(HOST_SLOTS.overlay, sessionId).map(({ pluginId, id, component: Overlay }) =>
          Overlay ? <Overlay key={`${pluginId}:${id}`} {...slotProps} /> : null,
        )}
    </View>
  );
}

export interface OlderPageAnchor {
  loading: boolean;
  /** The row that was first when the latest older page started loading. */
  id?: string;
}

/** Latches the first row when an older page starts loading, and keeps it until the next one starts. */
export function olderPageAnchor(
  previous: OlderPageAnchor,
  loading: boolean,
  firstId: string | undefined,
): OlderPageAnchor {
  if (loading && !previous.loading) return { loading: true, ...(firstId === undefined ? {} : { id: firstId }) };
  if (!loading && previous.loading) return { ...previous, loading: false };
  return previous;
}

/** A message's prose with agent-only notes removed, as the composer quotes and the actions sheet previews it. */
export function messageProse(entry: TimelineEntry): string {
  return entry.role === 'user'
    ? messageCards({ kind: 'user', text: entry.text, images: [...(entry.images ?? [])] }).text
    : entry.text;
}

/** The actions sheet's view of a long-pressed row; undefined for rows that have no message actions. */
export function actionsTarget(entry: TimelineEntry | undefined): MessageActionsTarget | undefined {
  if (!entry || entry.pending || (entry.role !== 'user' && entry.role !== 'assistant')) return undefined;
  return {
    id: entry.id,
    text: messageProse(entry),
    role: entry.role,
    ...(entry.author?.name ? { authorName: entry.author.name } : {}),
  };
}

/** Whether Rewind can run now, with the reason in the reader's language when it cannot. */
export function rewindState(sessionId: string, t: ReturnType<typeof useT>): { available: boolean; reason?: string } {
  const state = rewindAvailability(sessionId);
  switch (state.reason) {
    case undefined:
      return { available: state.available };
    case 'disconnected':
      return { available: false, reason: t('nativeDashboard.rewind.disconnected', 'Rewind needs a live connection.') };
    case 'dormant':
      return { available: false, reason: t('nativeDashboard.rewind.dormant', 'Wake this session to rewind.') };
    case 'streaming':
      return { available: false, reason: t('nativeDashboard.rewind.streaming', 'Wait for the reply to finish.') };
    case 'busy':
      return { available: false, reason: t('nativeDashboard.rewind.busy', 'Rewinding\u2026') };
  }
}

/** A plugin renderer reads result images inline, so one the transcript sent by reference is filled in once read. */
function PluginToolMessage<P extends { result: ToolResultView | null }>({
  message: Message,
  props,
}: {
  message: ComponentType<P>;
  props: P;
}) {
  const result = useImageRefs(props.result);
  return <Message {...props} result={result} />;
}
/** A template row reads images inline too, so it gets the entry with referenced images filled in. */
const TemplateItem = memo(function TemplateItem({
  entry,
  transcript,
  builtIn,
  slotProps,
}: {
  entry: TimelineEntry;
  transcript: SessionTranscript;
  builtIn: (entry: TimelineEntry) => ReactElement;
  slotProps: WebPluginSlotProps;
}) {
  useRenderTrace('TemplateItem');
  return transcript.renderItem(useImageRefs(entry), builtIn, slotProps);
});
/** A failed optional provider is equivalent to a missing one, never a failed transcript. */
function tryToolSummary<T>(read: () => T): T | null {
  try {
    return read();
  } catch {
    // Omit only this hint or output. The parent summary, tool card and default working state remain available.
    return null;
  }
}

/** The host has already applied the surface policy. Never spread a nested provider's call into host props. */
function nativeToolProps(
  sessionId: string,
  statuses: WebPluginSlotProps['statuses'],
  slotProps: WebPluginSlotProps,
  renderer: SessionScreenProps['sessionToolRenderer'],
  toolName: string,
  tool: ToolPayload,
): ToolMessageRenderProps {
  const host = slotProps.toolInteraction === 'inspect' ? slotProps : { ...slotProps, statuses };
  const nested = (call: Parameters<NonNullable<ToolMessageRenderProps['renderTool']>>[0]): ToolMessageRenderProps => ({
    ...host,
    toolCallId: tool.toolCallId + ':' + call.toolName,
    toolName: call.toolName,
    args: call.args,
    result: call.result,
    isError: call.isError,
    running: false,
    output: (call.result?.content ?? [])
      .flatMap((item) => {
        const block = item as { type?: unknown; text?: unknown } | null;
        return block?.type === 'text' && typeof block.text === 'string' ? [block.text] : [];
      })
      .join('\n'),
  });
  return {
    ...host,
    toolName,
    toolCallId: tool.toolCallId,
    args: tool.args,
    result: tool.result,
    isError: tool.isError,
    running: tool.running,
    output: tool.output,
    toolActivity(call) {
      return (
        tryToolSummary(() =>
          renderer?.(sessionId, call.toolName, statuses, call.result?.details)?.activity?.(nested(call)),
        ) ?? []
      );
    },
    toolOutputs(call) {
      return (
        tryToolSummary(() =>
          renderer?.(sessionId, call.toolName, statuses, call.result?.details)?.outputs?.(nested(call)),
        ) ?? []
      );
    },
    renderTool(call) {
      const Message = renderer?.(sessionId, call.toolName, statuses, call.result?.details)?.message;
      if (!Message) return null;
      const props = nested(call);
      return (
        <ToolRendererBoundary toolName={call.toolName}>
          {(failed) =>
            failed ? <Text selectable>{props.output}</Text> : <PluginToolMessage message={Message} props={props} />
          }
        </ToolRendererBoundary>
      );
    },
  };
}
export function useToolActivity(
  sessionId: string,
  statuses: WebPluginSlotProps['statuses'],
  slotProps: WebPluginSlotProps,
  sessionToolRenderer?: SessionScreenProps['sessionToolRenderer'],
) {
  const registryVersion = useRegistryVersion();
  return useCallback<ActivityOf>(
    (entry: TimelineEntry): readonly string[] => {
      const { toolName, payload } = entry;
      if (entry.role !== 'tool' || !toolName || !payload) return [];
      const tool = payload as ToolPayload;
      return (
        tryToolSummary(() => {
          const renderer = sessionToolRenderer?.(sessionId, toolName, statuses, tool.result?.details);
          return renderer?.activity?.(
            nativeToolProps(sessionId, statuses, slotProps, sessionToolRenderer, toolName, tool),
          );
        }) ?? []
      );
    },
    [sessionId, statuses, slotProps, sessionToolRenderer, registryVersion],
  );
}
function useToolCards(
  sessionId: string,
  statuses: WebPluginSlotProps['statuses'],
  slotProps: WebPluginSlotProps,
  sessionToolRenderer?: SessionScreenProps['sessionToolRenderer'],
) {
  const registryVersion = useRegistryVersion();
  return useCallback(
    (entry: TimelineEntry): ReactNode | null => {
      const toolName = entry.toolName;
      const tool = entry.payload as ToolPayload | undefined;
      if (!toolName || !tool) return null;
      const Message = sessionToolRenderer?.(sessionId, toolName, statuses, tool.result?.details)?.message;
      if (!Message) return null;
      return (
        <ToolRendererBoundary key={entry.id} toolName={toolName}>
          {(failed) =>
            failed ? (
              <TimelineItem entry={entry} />
            ) : (
              <PluginToolMessage
                message={Message}
                props={nativeToolProps(sessionId, statuses, slotProps, sessionToolRenderer, toolName, tool)}
              />
            )
          }
        </ToolRendererBoundary>
      );
    },
    [sessionId, statuses, slotProps, sessionToolRenderer, registryVersion],
  );
}
export function LiveActivity({
  transcriptKey,
  error,
  showsWork,
  composerCue,
  crew,
  activityOf,
}: {
  transcriptKey: string;
  error?: string;
  crew?: SessionScreenProps['crew'];
  showsWork?: SessionTranscript['showsWork'];
  composerCue: boolean;
  activityOf: ActivityOf;
}) {
  const t = useT();
  const mapTranscript = useMemo(() => createNativeTranscriptMapper(), [transcriptKey]);
  const compacting = useStore(sessionStoreFor(transcriptKey), (state) => state.compacting);
  const streaming = useStore(sessionStoreFor(transcriptKey), (state) => state.streaming);
  const hasNewerHistory = useStore(sessionStoreFor(transcriptKey), (state) => streaming && state.hasNewerHistory);
  // Only subscribe to entries while a template needs them to suppress the Working line.
  const raw = useStore(sessionStoreFor(transcriptKey), (state) => (streaming && showsWork ? state.entries : undefined));
  const steers = useStore(sessionStoreFor(transcriptKey), (state) =>
    streaming && showsWork && !state.hasNewerHistory ? state.pendingSteers : undefined,
  );
  const working = useMemo(() => {
    if (!streaming) return false;
    if (!showsWork || raw === undefined) return true;
    const { entries, context } = mapTranscript(raw, steers, !hasNewerHistory);
    return !showsWork(entries, context, activityOf);
  }, [streaming, hasNewerHistory, showsWork, raw, steers, mapTranscript, activityOf]);
  const status = compacting
    ? t('nativeDashboard.session.compacting', 'Compacting...')
    : working
      ? t('nativeDashboard.session.working', 'Working...')
      : undefined;
  return crew && !error && !compacting ? (
    <CrewActivity key={transcriptKey} sessionId={transcriptKey} crew={crew} composerCue={composerCue} />
  ) : (
    <ActivityPanel status={status} error={error} />
  );
}

/** Begins a jump to the latest messages. True when the scroll must wait for the latest page to commit. */
export function startLatestJump(pending: { current: boolean }, hasNewer: boolean, request: () => boolean): boolean {
  pending.current = hasNewer && request();
  return pending.current;
}

/** Finishes a deferred jump once the window reaches the live tail: scroll, honouring reduced motion, then announce. */
export function settleLatestJump(
  pending: { current: boolean },
  hasNewer: boolean,
  reducedMotion: boolean,
  scrollToEnd: (options: { animated: boolean }) => void,
  announce: () => void,
): void {
  if (!pending.current || hasNewer) return;
  pending.current = false;
  scrollToEnd({ animated: !reducedMotion });
  announce();
}

/** The list's cue from this viewport's own read position. */
export function nativeCatchUp(input: Parameters<typeof transcriptCatchUp>[0]): ListCatchUp {
  const state = transcriptCatchUp(input);
  if (state.kind === 'unread') return { kind: 'unread', count: state.count };
  if (state.kind === 'detached') return { kind: 'detached', fresh: state.newerActivity };
  return state;
}

export const SessionTimeline = memo(function SessionTimeline({
  collaboration,
  transcriptKey,
  contentSessionId = transcriptKey,
  entries,
  live,
  change,
  canRetrySwitch,
  slotProps,
  statuses,
  sessionToolRenderer,
  onMessageActions,
  markdown,
  transcript,
  transcriptNavigation,
  activityOf,
  crew,
  loadParticipantAvatar,
  loadParticipantName,
  onQuote,
  cardActions,
  onOpenPeer,
  onOpenProviders,
}: {
  /** Transcript store key, not necessarily the session that owns tool and media providers. */
  transcriptKey: string;
  collaboration?: SessionScreenProps['collaboration'];
  contentSessionId?: string;
  entries: readonly TimelineEntry[];
  live?: boolean;
  change?: SettingsChange;
  canRetrySwitch: boolean;
  slotProps: WebPluginSlotProps;
  statuses: Readonly<Record<string, string>>;
  sessionToolRenderer?: SessionScreenProps['sessionToolRenderer'];
  onMessageActions?: (entry: TimelineEntry) => void;
  markdown?: SessionScreenProps['markdown'];
  transcript?: SessionTranscript;
  transcriptNavigation?: NativeTranscriptNavigation;
  activityOf: ActivityOf;
  crew?: SessionScreenProps['crew'];
  loadParticipantAvatar?: SessionScreenProps['loadParticipantAvatar'];
  loadParticipantName?: SessionScreenProps['loadParticipantName'];
  onQuote?: (entry: TimelineEntry) => void;
  cardActions?: MessageCardActions;
  onOpenPeer?: SessionScreenProps['onOpenPeer'];
  onOpenProviders?: SessionScreenProps['onOpenProviders'];
}) {
  useRenderTrace('SessionTimeline');
  // Paging follows the reader, not liveness: a saved session with a ready reader scrolls back too.
  // live stays for streaming, steers and the switch notice.
  const canPage = useStore(historyStore, (state) => state[transcriptKey]?.canPage === true);
  const pageable = live === true || canPage;
  const raw = useStore(sessionStoreFor(transcriptKey), (state) => (pageable ? state.entries : undefined));
  const streaming = useStore(
    sessionStoreFor(transcriptKey),
    (state) => live === true && !state.hasNewerHistory && state.streaming,
  );
  const hasNewerHistory = useStore(sessionStoreFor(transcriptKey), (state) => pageable && state.hasNewerHistory);
  const hasOlderHistory = useStore(historyStore, (state) => pageable && state[transcriptKey]?.hasMore === true);
  const loadingOlderHistory = useStore(historyStore, (state) => pageable && state[transcriptKey]?.loading === true);
  const olderError = useStore(historyStore, (state) =>
    pageable ? (state[transcriptKey]?.older?.error ?? null) : null,
  );
  const olderOffline = useStore(historyStore, (state) => pageable && state[transcriptKey]?.older?.offline === true);
  const turnHeadMissing = useStore(historyStore, (state) => pageable && state[transcriptKey]?.turnHeadMissing === true);
  const t = useT();
  // In-flight steers sit at the live tail, after everything the journal already holds.
  const steers = useStore(sessionStoreFor(transcriptKey), (state) =>
    live && !state.hasNewerHistory ? state.pendingSteers : undefined,
  );
  const mapTranscript = useMemo(() => createNativeTranscriptMapper(), [transcriptKey]);
  const registryVersion = useRegistryVersion();
  const isToolGroupable = useMemo(() => {
    // A registry or permission change creates a new cache. Never cache renderer failures.
    const presentation = new WeakMap<TimelineEntry, boolean>();
    return (entry: TimelineEntry): boolean => {
      if (entry.role !== 'tool' || !entry.toolName) return false;
      const known = presentation.get(entry);
      if (known !== undefined) return known;
      const tool = entry.payload as ToolPayload | undefined;
      try {
        const renderer = sessionToolRenderer?.(contentSessionId, entry.toolName, statuses, tool?.result?.details);
        const groupable = (renderer?.timelinePresentation ?? 'tool') === 'tool';
        presentation.set(entry, groupable);
        return groupable;
      } catch {
        // A failed presentation lookup uses the same ordinary tool grouping as an absent renderer.
        return true;
      }
    };
  }, [contentSessionId, statuses, sessionToolRenderer, registryVersion]);
  const groupTools = useMemo(
    () => (transcript ? transcript.createGrouper(activityOf, isToolGroupable) : createToolGrouper(isToolGroupable)),
    [transcript, activityOf, isToolGroupable],
  );
  const recovery = useRecovery(transcriptKey);
  const liveChange = useMemo(() => liveSwitchNotice(change, raw ?? []), [change, raw]);
  // The live switch sits at the tail; history rows carry completed ones in place.
  const switchId = hasNewerHistory ? undefined : liveChange?.id;
  const switchRow = useMemo<TimelineEntry | undefined>(
    () => (switchId ? { id: `switch:${switchId}`, role: 'notice', text: '' } : undefined),
    [switchId],
  );
  const original = useMemo(
    () =>
      raw === undefined
        ? { entries: switchRow ? [...entries, switchRow] : entries, context: undefined }
        : mapTranscript(raw, steers, streaming, switchRow),
    [raw, steers, streaming, entries, mapTranscript, switchRow],
  );
  // Like withCrew below, a named row keeps its object while another entry streams.
  const withSender = useMemo(() => {
    const named = new WeakMap<TimelineEntry, TimelineEntry>();
    return (entry: TimelineEntry): TimelineEntry => {
      if (entry.role !== 'user' || entry.pending || entry.author || entry.senderProfileId) return entry;
      const known = named.get(entry);
      if (known) return known;
      const row = {
        ...entry,
        author: { name: t('nativeDashboard.people.unknown', 'Sender not recorded'), initials: '·' },
      };
      named.set(entry, row);
      return row;
    };
  }, [t]);
  const mapped = useMemo(
    () => (collaboration?.team ? { ...original, entries: original.entries.map(withSender) } : original),
    [original, collaboration?.team, withSender],
  );
  const selectTools = useMemo(createRetentionToolSelector, [transcriptKey]);
  const tools = useMemo(() => selectTools(mapped.entries), [selectTools, mapped.entries]);
  const candidates = useMemo(
    () =>
      tools.flatMap((entry) => {
        if (slotProps.toolInteraction === 'inspect' || entry.role !== 'tool' || !entry.toolName || !entry.payload)
          return [];
        const { toolCallId, result } = entry.payload as ToolPayload;
        try {
          const renderer = sessionToolRenderer?.(contentSessionId, entry.toolName, statuses, result?.details);
          const source = renderer?.inlineRetentionSource;
          return source && renderer.message
            ? [{ source, call: { id: entry.id, name: entry.toolName, toolCallId, result } }]
            : [];
        } catch {
          // Only omit the optional retention candidate. The original tool stays in mapped.entries.
          return [];
        }
      }),
    [tools, sessionToolRenderer, contentSessionId, statuses, registryVersion, slotProps.toolInteraction],
  );
  const [revision, refresh] = useReducer((value: number) => value + 1, 0);
  useEffect(() => {
    const sources = new Set(candidates.map(({ source }) => source));
    const releases = Array.from(sources, (source) => source.subscribe(transcriptKey, refresh));
    return () => releases.forEach((release) => release());
  }, [transcriptKey, candidates]);
  const { retained, requests } = useMemo(() => {
    const retained = new Set<string>();
    const requests = new Map<string, string>();
    for (const { source, call } of candidates) {
      try {
        if (!source.shouldRetainInline(transcriptKey, call)) continue;
        retained.add(call.id);
        const request = source.requestId?.(transcriptKey, call);
        if (request) requests.set(call.id, request);
      } catch {
        // Keep any confirmed retention even if its optional navigation ID failed. Other calls are independent.
        continue;
      }
    }
    return { retained, requests };
  }, [candidates, revision, transcriptKey]);
  const data = useMemo(() => {
    const context = retained.size ? { ...mapped.context, retained } : mapped.context;
    return context ? groupTools(mapped.entries, context) : groupTools(mapped.entries);
  }, [mapped, retained, groupTools]);
  useEffect(() => {
    transcriptNavigation?.update({
      rows: data,
      retained,
      requests,
      loadingOlder: loadingOlderHistory,
      older: () => hasOlderHistory && requestOlderHistory(transcriptKey),
    });
  }, [transcriptNavigation, data, retained, requests, transcriptKey, hasOlderHistory, loadingOlderHistory]);
  useEffect(() => {
    if (!transcriptNavigation) return;
    const resize = () => transcriptNavigation.list.current?.recomputeViewableItems();
    const show = Keyboard.addListener('keyboardDidShow', resize);
    const hide = Keyboard.addListener('keyboardDidHide', resize);
    return () => {
      show.remove();
      hide.remove();
      transcriptNavigation.detach();
    };
  }, [transcriptNavigation]);
  const renderTool = useToolCards(contentSessionId, statuses, slotProps, sessionToolRenderer);
  const keepAuthCtaIds = useMemo(createSetKeeper, [transcriptKey]);
  const noticeAuthCtaIds = useMemo(() => {
    const ids = new Set<string>();
    for (let i = 0; i < data.length; i++) {
      const notice = data[i];
      if (!notice || notice.role !== 'notice' || notice.authExpired !== true) continue;
      if (
        notice.submissionId !== undefined &&
        data.some(
          (item) => item.role === 'assistant' && item.authExpired === true && item.submissionId === notice.submissionId,
        )
      ) {
        continue;
      }
      let turnStart = 0;
      for (let j = i - 1; j >= 0; j--) {
        if (data[j]?.role === 'user') {
          turnStart = j + 1;
          break;
        }
      }
      let turnEnd = data.length;
      for (let j = i + 1; j < data.length; j++) {
        if (data[j]?.role === 'user') {
          turnEnd = j;
          break;
        }
      }
      let covered = false;
      for (let j = turnStart; j < turnEnd; j++) {
        const item = data[j];
        if (item?.role !== 'assistant' || item.authExpired !== true) continue;
        if (
          notice.submissionId === undefined ||
          item.submissionId === undefined ||
          item.submissionId === notice.submissionId
        ) {
          covered = true;
          break;
        }
      }
      if (!covered) ids.add(notice.id);
    }
    return keepAuthCtaIds(ids);
  }, [data, keepAuthCtaIds]);
  // The first row when an older page starts loading keeps its header after the prepend, so the anchored row
  // never shrinks while the list restores its scroll position.
  const anchor = useRef<OlderPageAnchor>({ loading: false });
  anchor.current = olderPageAnchor(anchor.current, loadingOlderHistory, data[0]?.id);
  const anchorId = anchor.current.id;
  const keepContinued = useMemo(createSetKeeper, [transcriptKey]);
  const continued = useMemo(
    () => keepContinued(nativeContinuations(data, anchorId === undefined ? undefined : new Set([anchorId]))),
    [data, anchorId, keepContinued],
  );
  const rowMarkdown = useMemo<React.ComponentProps<typeof TimelineItem>['markdown']>(
    () =>
      markdown && cardActions?.openImage
        ? { ...markdown, onImagePress: ({ uri, alt }) => cardActions.openImage?.({ uri, name: alt }) }
        : markdown,
    [markdown, cardActions],
  );
  // Keep the decorated row stable when another entry streams. A fresh author
  // object on each render would defeat MemoTimelineItem for the entire prefix.
  const withCrew = useMemo(() => {
    const decorated = new WeakMap<TimelineEntry, TimelineEntry>();
    return (item: TimelineEntry): TimelineEntry => {
      if (item.role !== 'assistant' || !crew || item.author?.icon || (item.author && item.author.name !== crew.name))
        return item;
      const cached = decorated.get(item);
      if (cached) return cached;
      const row = { ...item, author: { ...crew, initials: personaInitials(crew.name) } };
      decorated.set(item, row);
      return row;
    };
  }, [crew]);
  const renderBuiltIn = useCallback(
    (item: TimelineEntry) => (
      <MemoTimelineItem
        entryRevision={item.entryRevision}
        entry={withCrew(item)}
        renderTool={renderTool}
        onMessageActions={onMessageActions}
        onQuote={onQuote}
        continuation={continued.has(item.id)}
        cardActions={cardActions}
        showAuthCta={item.role === 'notice' && noticeAuthCtaIds.has(item.id)}
        onOpenProviders={onOpenProviders}
        markdown={rowMarkdown}
        loadParticipantAvatar={loadParticipantAvatar}
        loadParticipantName={loadParticipantName}
        onOpenPeer={onOpenPeer}
      />
    ),
    [
      renderTool,
      onMessageActions,
      onQuote,
      continued,
      cardActions,
      noticeAuthCtaIds,
      onOpenProviders,
      rowMarkdown,
      loadParticipantAvatar,
      loadParticipantName,
      onOpenPeer,
      withCrew,
    ],
  );
  const entered = useMemo(() => new Set<string>(), [transcriptKey]);
  const renderItem = useCallback(
    (entry: TimelineEntry) => {
      if (entry === switchRow && change) {
        return (
          <SwitchNotice
            change={change}
            key={change.id}
            heldCount={recovery.heldCount}
            error={recovery.error}
            pending={recovery.pending}
            onDismiss={canRetrySwitch ? () => dismissSettingsSwitch(transcriptKey, change.id) : undefined}
            onRetry={canRetrySwitch ? () => retrySettingsSwitch(transcriptKey, change.id) : undefined}
          />
        );
      }
      if (retained.has(entry.id)) {
        const request = requests.get(entry.id);
        return crew && request ? (
          <CrewMotion seen={entered} id={request}>
            {renderBuiltIn(entry)}
          </CrewMotion>
        ) : (
          renderBuiltIn(entry)
        );
      }
      return transcript ? (
        <TemplateItem entry={entry} transcript={transcript} builtIn={renderBuiltIn} slotProps={slotProps} />
      ) : (
        renderBuiltIn(entry)
      );
    },
    [
      renderBuiltIn,
      transcript,
      slotProps,
      retained,
      crew,
      entered,
      requests,
      switchRow,
      change,
      canRetrySwitch,
      recovery.error,
      recovery.heldCount,
      recovery.pending,
      transcriptKey,
    ],
  );
  // A page of tools can collapse into one row, leaving no scroll gesture to trigger paging.
  const backfill = useRef({ key: transcriptKey, pages: 0 });
  useEffect(() => {
    if (backfill.current.key !== transcriptKey) backfill.current = { key: transcriptKey, pages: 0 };
    if (!transcript || !hasOlderHistory || hasNewerHistory || loadingOlderHistory || olderOffline || olderError) return;
    if (data.length > 2 || backfill.current.pages >= 4) return;
    backfill.current.pages++;
    requestOlderHistory(transcriptKey);
  }, [
    transcript,
    transcriptKey,
    data.length,
    hasOlderHistory,
    hasNewerHistory,
    loadingOlderHistory,
    olderOffline,
    olderError,
  ]);

  const handleStartReached = useCallback(() => {
    if (pageable && hasOlderHistory) requestOlderHistory(transcriptKey);
  }, [pageable, hasOlderHistory, transcriptKey]);
  const handleEndReached = useCallback(() => {
    if (pageable && hasNewerHistory) requestNewerHistory(transcriptKey);
  }, [pageable, hasNewerHistory, transcriptKey]);
  // This viewport's own read position; another screen on the same session keeps its own.
  const ownList = useRef<ListHandle | null>(null);
  const listRef = transcriptNavigation?.list ?? ownList;
  const pendingJump = useRef(false);
  const [reducedMotion, setReducedMotion] = useState(false);
  const [position, setPosition] = useState<ListBottomPosition>('tail');
  const [lastSeenKey, setLastSeenKey] = useState<string | undefined>(undefined);
  const newestKey = data.at(-1)?.id;
  const newerActivityWhileDetached = useStore(
    historyStore,
    (state) => pageable && state[transcriptKey]?.newerActivityWhileDetached === true,
  );
  const newerLoading = useStore(historyStore, (state) => pageable && state[transcriptKey]?.newer?.loading === true);
  const newerError = useStore(historyStore, (state) =>
    pageable ? (state[transcriptKey]?.newer?.error ?? null) : null,
  );
  useEffect(() => {
    const subscription = AccessibilityInfo.addEventListener('reduceMotionChanged', setReducedMotion);
    void AccessibilityInfo.isReduceMotionEnabled().then(setReducedMotion, () => undefined);
    return () => subscription.remove();
  }, []);
  useEffect(() => {
    if (position === 'tail' || lastSeenKey === undefined) setLastSeenKey(newestKey);
  }, [position, newestKey, lastSeenKey]);
  const announceLatest = useCallback(() => {
    AccessibilityInfo.announceForAccessibility(t('nativeDashboard.session.showingLatest', 'Showing latest messages'));
  }, [t]);
  // A jump from a detached window scrolls only once the latest page has replaced it.
  useEffect(() => {
    settleLatestJump(
      pendingJump,
      hasNewerHistory,
      reducedMotion,
      (options) => listRef.current?.scrollToEnd(options),
      announceLatest,
    );
  }, [hasNewerHistory, reducedMotion, listRef, announceLatest, data]);
  const catchUp = nativeCatchUp({
    entryIds: data.map(entryKey),
    lastSeenEntryId: lastSeenKey ?? null,
    following: position === 'tail',
    hasNewerHistory,
    newerActivityWhileDetached,
    streaming,
    distanceFromBottom: position === 'away' ? 2 : 0,
    viewportHeight: 1,
  });
  const handleJumpToLatest = useCallback((): boolean => {
    const deferred = startLatestJump(pendingJump, hasNewerHistory, () => requestLatestHistory(transcriptKey));
    if (!deferred) announceLatest();
    return deferred;
  }, [hasNewerHistory, transcriptKey, announceLatest]);
  const newerFooter =
    hasNewerHistory && (newerLoading || newerError !== null) ? (
      <View style={styles.loadEarlier}>
        {newerError !== null ? (
          <>
            <Text style={styles.edgeError}>
              {t('nativeDashboard.session.historyErrorNewer', 'Could not load newer messages')}
            </Text>
            <Button variant="subtle" size="sm" onPress={() => retryHistory(transcriptKey, 'newer')}>
              {t('nativeDashboard.session.tryAgain', 'Try again')}
            </Button>
          </>
        ) : (
          <LoadingState
            size="inline"
            label={t('nativeDashboard.session.historyLoadingNewer', 'Loading newer messages')}
          />
        )}
      </View>
    ) : undefined;
  // The older edge mirrors the web HistoryEdge: loading, error with retry, offline, idle, and the start.
  const loadEarlierHeader = !pageable ? undefined : olderOffline ? (
    <View style={styles.loadEarlier} accessibilityLiveRegion="polite">
      <Text style={styles.edgeNote}>
        {t('nativeDashboard.session.historyOffline', 'Offline. Earlier messages will load when reconnected.')}
      </Text>
    </View>
  ) : olderError !== null ? (
    <View style={styles.loadEarlier} accessibilityLiveRegion="polite">
      <Text style={styles.edgeError}>
        {t('nativeDashboard.session.historyErrorOlder', 'Could not load earlier messages')}
      </Text>
      <Button variant="subtle" size="sm" onPress={() => retryHistory(transcriptKey, 'older')}>
        {t('nativeDashboard.session.tryAgain', 'Try again')}
      </Button>
    </View>
  ) : loadingOlderHistory ? (
    <View style={styles.loadEarlier} accessibilityLiveRegion="polite">
      <LoadingState
        size="inline"
        label={t('nativeDashboard.session.historyLoadingOlder', 'Loading earlier messages')}
      />
    </View>
  ) : hasOlderHistory ? (
    <View style={styles.loadEarlier}>
      <Button variant="subtle" size="sm" onPress={() => requestOlderHistory(transcriptKey)}>
        {t('nativeDashboard.session.loadEarlier', 'Load earlier')}
      </Button>
    </View>
  ) : data.length > 0 ? (
    <View style={styles.loadEarlier}>
      <Text style={styles.edgeNote}>
        {turnHeadMissing
          ? t('nativeDashboard.session.historyStartedEarlier', 'Started earlier')
          : t('nativeDashboard.session.historyStart', 'Start of conversation')}
      </Text>
    </View>
  ) : undefined;
  return (
    <ImageRefScope value={contentSessionId}>
      <List
        style={styles.list}
        startAtBottom
        separators={false}
        data={data}
        ref={listRef}
        onViewableItemsChanged={transcriptNavigation?.report}
        keyExtractor={entryKey}
        renderItem={renderItem}
        header={loadEarlierHeader}
        footer={
          !hasNewerHistory && collaboration?.people ? (
            <>
              {collaboration.people.entries.length ? (
                <PeopleJournal entries={collaboration.people.entries} />
              ) : (
                newerFooter
              )}
              {collaboration.people.assistantOff && collaboration.approvalPending ? (
                <Text accessibilityLiveRegion="polite" style={styles.edgeNote}>
                  {t(
                    'nativeDashboard.session.approvalHeld',
                    'Assistant is off. Decisions are saved. Approved work waits until the assistant is back on.',
                  )}
                </Text>
              ) : null}
            </>
          ) : (
            newerFooter
          )
        }
        onStartReached={hasOlderHistory ? handleStartReached : undefined}
        loadingStart={loadingOlderHistory}
        startBlocked={olderError !== null || olderOffline}
        onEndReached={hasNewerHistory ? handleEndReached : undefined}
        hasNewer={hasNewerHistory}
        onJumpToLatest={handleJumpToLatest}
        catchUp={catchUp}
        onBottomPositionChange={setPosition}
        reducedMotion={reducedMotion}
        accessibilityLabel={t('nativeDashboard.session.transcript', 'Transcript')}
      />
      {transcript?.renderOverlay?.(data, renderBuiltIn, slotProps)}
    </ImageRefScope>
  );
});

/** Returns the previous set while its members are unchanged, so a text-only tick keeps every row's props. */
export function createSetKeeper() {
  let previous: ReadonlySet<string> = new Set();
  return (next: ReadonlySet<string>): ReadonlySet<string> => {
    if (next.size !== previous.size || [...next].some((id) => !previous.has(id))) previous = next;
    return previous;
  };
}

/** Keep renderer lookups and retention subscriptions stable across text-only ticks.
 * Tool updates replace their mapped row, even when the call id stays the same. */
export function createRetentionToolSelector() {
  let previous: TimelineEntry[] = [];
  return (entries: readonly TimelineEntry[]) => {
    let index = 0;
    for (const entry of entries) {
      if (entry.role !== 'tool') continue;
      if (entry !== previous[index++]) {
        previous = entries.filter((row) => row.role === 'tool');
        return previous;
      }
    }
    if (index !== previous.length) previous = previous.slice(0, index);
    return previous;
  };
}

/** Each transcript owns its cache; removed dashboard entries are only weakly referenced. */
export function createNativeEntryMapper(): (entry: DashboardEntry) => TimelineEntry[] {
  const cache = new WeakMap<DashboardEntry, TimelineEntry[]>();
  return (entry) => {
    let mapped = cache.get(entry);
    if (mapped === undefined) {
      mapped = nativeEntry(entry);
      cache.set(entry, mapped);
    }
    return mapped;
  };
}

/** The one frame every docked tool prompt shares, so each plugin paints none of its own. */
export function PromptFrame({ children }: { children: ReactNode }) {
  return (
    <View style={styles.promptFrame} testID="prompt-frame">
      {children}
    </View>
  );
}

/** A visible assistant text delta cannot change turn membership. Keep earlier responses
 * intact and copy only the two arrays containing the live row. Other shapes rebuild. */
export function createNativeTranscriptMapper(mapEntry = createNativeEntryMapper()) {
  let prior: { raw: readonly DashboardEntry[]; result: ReturnType<typeof mapNativeTranscript> } | undefined;
  return (
    raw: readonly DashboardEntry[],
    steers: readonly DashboardEntry[] | undefined,
    streaming: boolean,
    switchRow?: TimelineEntry,
  ) => {
    const tail = raw.at(-1);
    if (!streaming || steers?.length || switchRow || tail?.kind !== 'assistant' || !tail.streaming || !tail.text) {
      prior = undefined;
      return mapNativeTranscript(raw, steers, streaming, mapEntry, switchRow);
    }
    const old = prior?.raw.at(-1);
    if (
      prior &&
      old?.kind === 'assistant' &&
      sharesStreamingPrefix(prior.raw, raw) &&
      old.id === tail.id &&
      old.turnId === tail.turnId &&
      old.sourceEntryId === tail.sourceEntryId &&
      old.sourceEntryIds === tail.sourceEntryIds
    ) {
      const { entries, context } = prior.result;
      const responses = context.responses;
      const last = responses?.at(-1);
      const row = mapEntry(tail)[0];
      if (row && responses && last && last.entries.at(-1) === entries.at(-1) && entries.at(-1)?.role === 'assistant') {
        const next = entries.slice();
        next[next.length - 1] = row;
        const sequence = last.entries.slice();
        sequence[sequence.length - 1] = row;
        const turns = responses.slice();
        turns[turns.length - 1] = { ...last, entries: sequence };
        const result = { entries: next, context: { ...context, responses: turns } };
        prior = { raw, result };
        return result;
      }
    }
    const result = mapNativeTranscript(raw, steers, streaming, mapEntry, switchRow);
    prior = { raw, result };
    return result;
  };
}

function mapNativeTranscript(
  raw: readonly DashboardEntry[],
  steers: readonly DashboardEntry[] | undefined,
  streaming: boolean,
  mapEntry: ReturnType<typeof createNativeEntryMapper>,
  switchRow?: TimelineEntry,
) {
  const visible: DashboardEntry[] = raw.filter((entry) => entry.kind !== 'queued');
  if (steers?.length) visible.push(...steers);
  const entries: TimelineEntry[] = [];
  const responses: NonNullable<NativeTranscriptContext['responses']>[number][] = [];
  for (const row of responseTurns(transcriptTurns(visible), streaming)) {
    if (row.kind === 'entry') {
      entries.push(...mapEntry(row.entry));
    } else {
      const mapped = row.sequence.flatMap(mapEntry);
      entries.push(...mapped);
      if (mapped.length > 0) responses.push({ id: row.id, settled: row.settled, entries: mapped });
    }
  }
  // A live (in-progress or unresolved failed) switch always belongs at the live tail.
  if (switchRow) entries.push(switchRow);
  const context: NativeTranscriptContext = { responses, streaming };
  return { entries, context };
}

/**
 * Folds each run of two or more consecutive tool calls into `tools` entries of
 * at most TOOL_GROUP_LIMIT calls, so one list cell never mounts a whole long
 * run. Chunks count from the run's start, so keys stay put as the run grows.
 * A group whose calls are unchanged keeps its object, so the memoised row and
 * the calls in it do not re-render while another entry streams.
 */
export function createToolGrouper(
  isGroupable?: (entry: TimelineEntry) => boolean,
): (entries: readonly TimelineEntry[], context?: NativeTranscriptContext) => TimelineEntry[] {
  let previous = new Map<string, TimelineEntry>();
  let previousKeyByMember = new Map<string, string>();
  return (entries, context) => {
    const starts = new Set(context?.responses?.map((response) => response.entries[0]));
    const next = new Map<string, TimelineEntry>();
    const nextKeyByMember = new Map<string, string>();
    const usedIds = new Set<string>();
    const out: TimelineEntry[] = [];
    let run: TimelineEntry[] = [];
    let runGroupId: string | undefined;
    let runChunk: string | undefined;
    const flush = () => {
      const first = run[0];
      if (first === undefined || run.length < 2) {
        out.push(...run);
      } else {
        const baseId =
          runChunk !== undefined ? runChunk : runGroupId !== undefined ? `tools:${runGroupId}` : `tools:${first.id}`;
        let id = baseId;
        // A keyed chunk is already stable; only window-counted runs borrow a prior key.
        if (runChunk === undefined)
          for (const call of run) {
            const prior = previousKeyByMember.get(call.id);
            if (prior !== undefined && !usedIds.has(prior)) {
              id = prior;
              break;
            }
          }
        if (usedIds.has(id)) id = `tools:${first.id}`;
        for (let suffix = 2; usedIds.has(id); suffix++) id = `tools:${first.id}:${suffix}`;
        usedIds.add(id);
        const old = previous.get(id);
        const same = old?.calls?.length === run.length && run.every((call, index) => old.calls?.[index] === call);
        const group: TimelineEntry = same && old !== undefined ? old : { id, role: 'tools', text: '', calls: run };
        next.set(id, group);
        for (const call of run) nextKeyByMember.set(call.id, id);
        out.push(group);
      }
      run = [];
      runGroupId = undefined;
      runChunk = undefined;
    };
    for (const entry of entries) {
      if (starts.has(entry)) flush();
      if (entry.role === 'tool' && !context?.retained?.has(entry.id) && (isGroupable ? isGroupable(entry) : true)) {
        const chunk = toolChunkKey(entry);
        // Keyed calls group by their own chunk, so a chunk boundary is a run boundary.
        if (run.length > 0 && chunk !== runChunk) flush();
        if (runGroupId === undefined && entry.activityGroupId !== undefined) {
          runGroupId = entry.activityGroupId;
        }
        runChunk = chunk;
        run.push(entry);
        if (chunk === undefined && run.length === TOOL_GROUP_LIMIT) flush();
      } else {
        flush();
        out.push(entry);
      }
    }
    flush();
    previous = next;
    previousKeyByMember = nextKeyByMember;
    return out;
  };
}

const styles = StyleSheet.create((theme, rt) => ({
  promptDock: { maxHeight: '70%' },
  promptFrame: {
    flexShrink: 1,
    overflow: 'hidden',
    marginHorizontal: theme.spacing(3),
    marginBottom: theme.spacing(2),
    borderRadius: theme.borderRadius.lg,
    borderWidth: 1,
    borderColor: theme.colors['edge-magenta'],
    backgroundColor: theme.colors.panel,
  },
  // Clears the home indicator when no composer sits below; the keyboard covers that edge while it is open.
  promptInset: { paddingBottom: rt.insets.ime > 0 ? 0 : rt.insets.bottom },
  promptError: {
    paddingHorizontal: theme.spacing(4),
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.red,
  },
  asideFooter: { gap: theme.spacing(1) },
  about: {
    paddingHorizontal: theme.spacing(4),
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.dim,
  },
  contextItems: { flexDirection: 'row', flexWrap: 'wrap', paddingHorizontal: theme.spacing(3), gap: theme.spacing(2) },
  screen: {
    flex: 1,
    backgroundColor: theme.colors.bg,
  },
  stripBar: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: theme.spacing(2),
    paddingHorizontal: theme.spacing(3),
    paddingTop: theme.spacing(2),
  },
  list: {
    flex: 1,
    paddingVertical: theme.spacing(2),
  },
  edgeError: {
    color: theme.colors.red,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    marginBottom: theme.spacing(1),
  },
  edgeNote: {
    color: theme.colors.faint,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
  },
  loadEarlier: {
    alignItems: 'center',
    paddingVertical: theme.spacing(2),
  },
  stopped: {
    gap: theme.spacing(2),
    margin: theme.spacing(3),
    padding: theme.spacing(4),
    borderRadius: theme.borderRadius.lg,
    borderWidth: 1,
    borderColor: theme.colors['border-soft'],
  },
  stoppedTitle: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.hi,
  },
  stoppedText: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeightRelaxed.sm,
    color: theme.colors.dim,
  },
  stoppedError: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeightRelaxed.sm,
    color: theme.colors.red,
  },
  offline: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(2),
    paddingLeft: theme.spacing(4),
    paddingRight: theme.spacing(2),
  },
  offlineText: {
    flex: 1,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.dim,
  },
}));

/** Maps dashboard transcript entries onto the native timeline; tool payload feeds plugin renderers. */
export function nativeEntry(entry: DashboardEntry): TimelineEntry[] {
  const at = {
    ...(entry.turnId === undefined ? {} : { turnId: entry.turnId }),
    ...(entry.timestamp === undefined ? {} : { timestamp: entry.timestamp }),
    ...(entry.sourceEntryId === undefined ? {} : { sourceEntryId: entry.sourceEntryId }),
    ...(entry.activityGroupId === undefined ? {} : { activityGroupId: entry.activityGroupId }),
    ...(entry.seq === undefined ? {} : { seq: entry.seq }),
    ...(entry.ordinal === undefined ? {} : { ordinal: entry.ordinal }),
    ...(entry.ordinalBase === undefined ? {} : { ordinalBase: entry.ordinalBase }),
  };
  switch (entry.kind) {
    case 'user':
      return [
        {
          id: entry.id,
          role: 'user',
          text: entry.text,
          // An id-only hosted sender keeps its id, so the row reads the name and picture through the session.
          ...(entry.sender?.name
            ? { author: { name: entry.sender.name, initials: personaInitials(entry.sender.name) } }
            : {}),
          ...(entry.sender?.kind === 'human' && entry.sender.id ? { senderProfileId: entry.sender.id } : {}),
          ...(entry.images?.length ? { images: entry.images } : {}),
          ...(entry.pending ? { pending: true as const } : {}),
          ...at,
        },
      ];
    case 'assistant': {
      if (!entry.text) return [];
      const name = entry.identity?.name ?? entry.identity?.profile;
      const author =
        name === undefined
          ? {}
          : {
              author: {
                name,
                initials: personaInitials(name),
                ...(entry.identity?.icon ? { icon: entry.identity.icon } : {}),
              },
            };
      return [
        {
          id: entry.id,
          role: 'assistant',
          text: entry.text,
          ...(entry.entryRevision === undefined ? {} : { entryRevision: entry.entryRevision }),
          ...author,
          ...(entry.authExpired ? { authExpired: true as const } : {}),
          ...(entry.submissionId ? { submissionId: entry.submissionId } : {}),
          ...at,
        },
      ];
    }
    case 'initiative':
      return [
        {
          id: entry.id,
          role: 'initiative',
          text: entry.thought ?? '',
          slot: entry.slot,
          ...(entry.entryRevision === undefined ? {} : { entryRevision: entry.entryRevision }),
          ...at,
        },
      ];
    case 'intercom':
      return [
        {
          id: entry.id,
          role: 'intercom',
          text: entry.text,
          author: { name: entry.name, initials: personaInitials(entry.name) },
          intent: entry.intent,
          ...(entry.role ? { senderRole: entry.role } : {}),
          ...(entry.senderRole === 'session' ? { peer: true as const } : {}),
          ...(entry.hostName ? { peerHost: entry.hostName } : {}),
          ...(entry.sessionId ? { peerSessionId: entry.sessionId } : {}),
          ...(entry.recipientName ? { recipientName: entry.recipientName } : {}),
          ...at,
        },
      ];
    case 'notice':
      return [
        {
          id: entry.id,
          role: 'notice',
          text: entry.text,
          tone: entry.tone,
          ...(entry.ref ? { ref: entry.ref } : {}),
          ...(entry.authExpired ? { authExpired: true as const } : {}),
          ...(entry.submissionId ? { submissionId: entry.submissionId } : {}),
          ...at,
        },
      ];
    case 'settled':
      return [{ id: entry.id, role: 'settled', text: '', tools: entry.tools, ...at }];
    case 'switch':
      return [
        {
          id: entry.id,
          role: 'switch',
          text: '',
          payload: { switchId: entry.switchId, from: entry.from, to: entry.to },
          ...at,
        },
      ];
    case 'tool':
      return [
        {
          id: entry.id,
          role: 'tool',
          toolName: entry.name,
          text: entry.output || entry.argSummary,
          ...at,
          payload: {
            toolCallId: entry.toolCallId,
            args: entry.args,
            argSummary: entry.argSummary,
            result: entry.result,
            output: entry.output,
            running: entry.running,
            isError: entry.isError,
          },
        },
      ];
    default:
      return [];
  }
}

/** Host-owned native transcript adapters, using the same session/thread folds as the conversation. */
export function NativeTranscript({
  sessionId,
  threadId,
  options,
  markdown,
  slotProps,
  sessionToolRenderer,
}: {
  sessionId: string;
  threadId?: string;
  options?: ThreadViewOptions;
  slotProps?: WebPluginSlotProps;
  sessionToolRenderer?: SessionScreenProps['sessionToolRenderer'];
  markdown?: Pick<MarkdownProps, 'loadImage' | 'onFileLink' | 'renderReference'>;
}) {
  useRenderTrace('NativeTranscript');
  const owner = slotProps?.ownerLiveStatus;
  const current = slotProps?.resolveSessionLiveStatus;
  const status = current ? current(sessionId) : slotProps?.sessionId === sessionId ? owner : undefined;
  const ownerId = slotProps?.sessionId;
  const currentOwner = current && ownerId ? current(ownerId) : owner;
  const readable = Boolean(
    ownerId &&
    childHost(ownerId) === childHost(sessionId) &&
    slotProps.surfaceVisible !== false &&
    isReadAuthorized(owner) &&
    isReadAuthorized(status) &&
    isReadAuthorized(currentOwner) &&
    currentOwner?.authGeneration === owner?.authGeneration,
  );
  const limit = readable ? options?.limit : 0;
  const t = useT();
  useEffect(() => {
    if (limit !== undefined && limit <= 0) return;
    if (threadId !== undefined) {
      subscribeThread(sessionId, threadId, limit === undefined ? undefined : 8);
      return () => unsubscribeThread(sessionId, threadId);
    }
    // A transcript shown outside focus keeps its session's extension channels.
    return holdSessionChannels(sessionId);
  }, [sessionId, threadId, limit, status?.authGeneration, owner?.authGeneration]);
  const key = threadId === undefined ? sessionId : threadStoreKey(sessionId, threadId);
  const raw = useStore(sessionStoreFor(readable ? key : null), (state) => state.entries);
  const mapEntry = useMemo(createNativeEntryMapper, []);
  const entries = useMemo(() => raw.flatMap(mapEntry), [raw, mapEntry]);
  const pageable = limit === undefined && threadId !== undefined;
  const older = useStore(historyStore, (state) => pageable && state[key]?.hasMore === true);
  const newer = useStore(sessionStoreFor(readable ? key : null), (state) => pageable && state.hasNewerHistory);
  const visible = useMemo(
    () => (limit === undefined ? entries : limit <= 0 ? [] : entries.slice(-limit)),
    [entries, limit],
  );
  const restricted = useMemo(
    () =>
      restrictSlotPropsForChildTranscript(slotProps ?? nativeSlotProps(sessionId, {}, () => {}), {
        contentSessionId: sessionId,
        source: threadId === undefined ? { kind: 'session', sessionId } : { kind: 'thread', threadId },
      }),
    [sessionId, threadId, slotProps, status],
  );
  const renderTool = useToolCards(
    sessionId,
    restricted.statuses,
    restricted,
    readable ? sessionToolRenderer : undefined,
  );
  const renderItem = useCallback(
    (entry: TimelineEntry) => (
      <MemoTimelineItem entryRevision={entry.entryRevision} entry={entry} markdown={markdown} renderTool={renderTool} />
    ),
    [markdown, renderTool],
  );
  return (
    <ImageRefScope
      key={JSON.stringify([key, status?.authGeneration, owner?.authGeneration, readable])}
      value={sessionId}
    >
      <List
        data={visible}
        onStartReached={older ? () => requestOlderHistory(key) : undefined}
        onEndReached={newer ? () => requestNewerHistory(key) : undefined}
        keyExtractor={entryKey}
        renderItem={renderItem}
        separators={false}
        accessibilityLabel={t('nativeDashboard.session.transcript', 'Transcript')}
      />
    </ImageRefScope>
  );
}

function useRecovery(sessionId: string) {
  const store = sessionStoreFor(sessionId);
  return {
    heldCount: useStore(store, (state) => state.lifecycle?.heldMessageCount),
    error: useStore(store, (state) => state.settingClient?.errors.recovery),
    pending: useStore(store, (state) => Boolean(state.settingClient?.pending.recovery)),
    disconnected: useStore(store, (state) => state.settingClient?.connected === false),
  };
}
