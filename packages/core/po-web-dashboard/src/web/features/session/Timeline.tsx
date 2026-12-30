import {
  currentLocale,
  isReadAuthorized,
  useT,
  type UserMessageActionRunContext,
  type WebPluginSlotProps,
} from '@agimon-ai/po-core/web';
import {
  AgentAvatar,
  AlertIcon,
  Avatar,
  AvatarFallback,
  AvatarImage,
  Button,
  CheckIcon,
  ChevronDownIcon,
  CopyIcon,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  EmptyState,
  LoadingState,
  cn,
  ExternalLinkIcon,
  KebabIcon,
  MessageIcon,
  MessageItemGroup,
  Popover,
  PopoverAnchor,
  PopoverContent,
  QuoteIcon,
  RewindIcon,
  Separator,
  StreamCursor,
  UserIcon,
} from '@agimon-ai/po-web-components';
import { Link } from '@tanstack/react-router';
import { useStore } from '@tanstack/react-store';
import { useVirtualizer, type VirtualItem } from '@tanstack/react-virtual';
import type { Store } from '@tanstack/store';
import {
  Fragment,
  memo,
  type ComponentType,
  type KeyboardEvent,
  type ReactNode,
  type TouchEvent,
  type WheelEvent,
  createContext,
  useContext,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

import { liveSwitchNotice } from '../../lib/switchCue';
import { useRenderTrace } from '../../lib/uiTrace';
import { SessionRecovery, SwitchHistoryRow } from './SwitchNotice';

// Where each session's reader left off: a scrollTop, or null when at the live bottom.
// Main and dense (dock/aside) views of the same store keep separate caches.
const savedScroll = new WeakMap<object, number | null>();
const savedDenseScroll = new WeakMap<object, number | null>();
// The row heights measured when the transcript last unmounted. Without them a remount starts every row at the
// estimate, the saved scrollTop is past the end, and the clamp to the bottom reads as following the live tail.
const savedSizes = new WeakMap<object, VirtualItem[]>();
const savedDenseSizes = new WeakMap<object, VirtualItem[]>();

import { FirstSessionWelcome } from '../../components/FirstSessionWelcome';
import { Region } from '../../components/Region';
import { SetupChecklist } from '../../components/SetupChecklist';
import { fileTabForPath, useFileLinks } from '../../lib/composition';
import { observeTranscriptViewport } from '../../lib/dashboardTranscript';
import { firstSessionWelcomeFor } from '../../lib/firstSessionWelcome';
import { qualifyHostId, splitHostId } from '../../lib/hostIdentity';
import { messageCards } from '../../lib/messageCards';
import {
  HOST_SLOTS,
  hostSlotFills,
  pluginToolRenderer,
  pluginUserMessageActions,
  webPluginRegistryForHost,
} from '../../lib/pluginRegistry';
import { focusPrompt } from '../../lib/promptFocus';
import { senderHeaders } from '../../lib/senderGroups';
import { loadParticipantAvatar, type SessionAsset } from '../../lib/sessionAsset';
import {
  firstSettingsMismatch,
  shouldShowNoticeAuthCta,
  type InputSender,
  type ProfileIdentity,
  type SessionState,
  type TimelineEntry,
  type ToolEntry,
} from '../../lib/sessionModel';
import { personaInitials } from '../../lib/sessionSummary';
import { groupSummary, groupTone, timelineUnits } from '../../lib/timelineGroups';
import { catchUpIsFresh, transcriptCatchUp } from '../../lib/transcriptCatchUp';
import { unitHasEntry } from '../../lib/transcriptNavigation';
import { responseTurns, transcriptTurns, type TranscriptTurnRow } from '../../lib/transcriptTurns';
import { useRoom, useTeamSession } from '../../stores/collaborationStore';
import { appendComposerQuote } from '../../stores/composerStore';
import { ImageRefScope } from '../../stores/imageRefStore';
import { navigateFromNotice } from '../../stores/inAppNoticeStore';
import { messageFocus } from '../../stores/messageFocus';
import { resolveSessionLiveStatus } from '../../stores/sessionLiveStatusStore';
import { modelMissingSessions } from '../../stores/sessionSetupStore';
import { sessionsStore } from '../../stores/sessionsStore';
import {
  isLoadingOlderHistory,
  requestOlderHistory,
  requestNewerHistory,
  requestLatestHistory,
  retryHistory,
  rewindAvailability,
  rewindBusyStore,
  rewindToMessageWithAck,
  sessionStoreFor,
  streamedSessions,
  submitMessageWithAck,
  useActiveSession,
  useCanPageHistory,
  useHasOlderHistory,
  useHistoryEdge,
  useNewerActivityWhileDetached,
  useLoadingOlderHistory,
  useTurnHeadMissing,
} from '../../stores/sessionStore';
import { openTransientTab } from '../../stores/transientTabsStore';
import { useInlineRetention } from '../../stores/useInlineRetention';
import { useOpenTab } from '../../stores/useOpenTab';
import { useWebPluginRegistry } from '../../stores/useWebPluginRegistry';
import { workspacesStore } from '../../stores/workspacesStore';
import { ChildTranscriptSurfaceContext, useTranscriptSlotProps } from './ChildTranscriptSurface';
import { HistoryEdge, historyEdgeView } from './HistoryEdge';
import { MessageCardStack } from './MessageCardStack';
import { MessageLanding } from './MessageLanding';
import { MessageMarkdown, type MessageFileLinkHandler } from './MessageMarkdown';
import { PeopleJournal } from './PeopleJournal';
import { SessionModelMissing } from './SessionModelMissing';
import { hasVisualOutput, ToolCard } from './ToolCard';
import { participantSubject, useNamedSender } from './useNamedSender';
import { useTranscriptNavigation } from './useTranscriptNavigation';

type Translate = ReturnType<typeof useT>;

const suggestions = (t: Translate): string[] => [
  t('webDashboard.session.suggestionReviewTree', 'Review the working tree and summarise the diff'),
  t('webDashboard.session.suggestionRunTargets', 'Run the affected nx targets and report failures'),
  t('webDashboard.session.suggestionExplainSocket', 'Explain how the session socket handshake works'),
];
/** A session without a workspace has no code to point at, so its starters never mention one. */
const workspaceFreeSuggestions = (t: Translate): string[] => [
  t('webDashboard.session.suggestionDraftReply', 'Draft a reply to a tricky email'),
  t('webDashboard.session.suggestionMakePlan', 'Make a plan for something I want to get done'),
  t('webDashboard.session.suggestionExplainTopic', 'Explain a topic in plain language'),
];

/** Closer than this to the end counts as reading the latest, so new frames keep the view pinned. */
const PINNED_THRESHOLD_PX = 200;
/** Closer than this to the top asks for the window above, before the reader hits the edge. */
const PAGE_BACK_THRESHOLD_PX = 400;
/** Older pages fetched on their own while the transcript is too short to scroll, per load cycle. */
const MAX_AUTO_FILL_PAGES = 4;
/** Layout passes spent re-aligning the anchored row while freshly prepended rows are measured. */
const MAX_ANCHOR_SETTLE_PASSES = 4;
/** Keys that scroll a focused transcript up, read as the same intent as an upward wheel. */
const UPWARD_KEYS = new Set(['ArrowUp', 'PageUp', 'Home']);
/** The row identity a prepend restores against, the same one the turn list keys rows by. */
const anchorKeyOf = (entry: { id: string; sourceEntryId?: string }): string => entry.sourceEntryId ?? entry.id;
/**
 * Entries at the end that are never skipped.
 *
 * Containment makes a skipped entry report its placeholder height, so a
 * transcript whose tail is contained has a scroll height that is only an
 * estimate, and following the newest line lands short of it. The tail is also
 * the part a reader is nearly always looking at, so there is nothing to skip
 * there; everything above it is what makes a long session slow.
 */

function noticeHref(line: string): string | null {
  if (/\s/u.test(line) || !/^https?:\/\//i.test(line)) return null;

  try {
    const url = new URL(line);
    if ((url.protocol !== 'http:' && url.protocol !== 'https:') || !url.host || url.username || url.password) {
      return null;
    }
    return url.href;
  } catch {
    return null;
  }
}

export type ReplyPortrait = ComponentType<{ identity: ProfileIdentity | null | undefined; streaming: boolean }>;
export const ReplyPortraitContext = createContext<ReplyPortrait | undefined>(undefined);
/**
 * How the transcript is laid out. Dense (dock or aside) rows take the whole column; the main view indents
 * tool and meta rows to the message column by the template's --po-avatar-indent (portrait plus gap, 3rem default).
 */
export const TimelineLayoutContext = createContext<{ dense: boolean }>({ dense: false });
const DENSE_LAYOUT = { dense: true };
const MAIN_LAYOUT = { dense: false };
const AVATAR_INDENT = 'sm:pl-[var(--po-avatar-indent,3rem)]';
function useEntryIndent(): string {
  return useContext(TimelineLayoutContext).dense ? 'pl-0' : AVATAR_INDENT;
}
function SpeakerAvatar({
  speaker,
  identity,
  streaming = false,
  sender,
  sessionId,
  unattributed = false,
}: {
  speaker: 'assistant' | 'user';
  identity?: ProfileIdentity | null;
  streaming?: boolean;
  /** Who sent a user row, when the host recorded it. */
  sender?: InputSender;
  sessionId?: string | null;
  /** A thread row whose sender nobody recorded: not the reader, and not guessed. */
  unattributed?: boolean;
}) {
  const t = useT();
  const Portrait = useContext(ReplyPortraitContext);
  const profileId = sender?.kind === 'human' ? sender.id : undefined;
  const [picture, setPicture] = useState<{ sessionId: string; profileId: string; url: string }>();
  useEffect(() => {
    if (!sessionId || !profileId) return;
    let live = true;
    let asset: SessionAsset | null = null;
    // Refused or unavailable pictures use the same fallback as a missing picture.
    void loadParticipantAvatar(sessionId, profileId)
      .catch(() => null)
      .then((loaded) => {
        if (!live) {
          loaded?.dispose();
          return;
        }
        asset = loaded;
        if (loaded) setPicture({ sessionId, profileId, url: loaded.url });
      });
    return () => {
      live = false;
      asset?.dispose();
    };
  }, [sessionId, profileId]);
  if (speaker === 'assistant') {
    // The icon arrives as a bounded data URL on the journalled identity entry,
    // so a persona without one, or with one that failed to load, still renders.
    if (Portrait) return <Portrait identity={identity} streaming={streaming} />;
    const label = identity?.name ?? identity?.profile ?? 'Po';
    const fallback = identity ? personaInitials(label) : 'PO';
    return (
      <Avatar aria-label={label} className="size-9 shrink-0 border border-po-border-soft bg-po-deep">
        {identity == null ? (
          <AvatarImage src="/favicon.svg" alt="" className="object-contain p-1" />
        ) : identity.icon ? (
          <AvatarImage src={identity.icon} alt="" className="rounded-full p-0.5" />
        ) : null}
        <AvatarFallback className="text-po-magenta">{fallback}</AvatarFallback>
      </Avatar>
    );
  }

  if (sender && sender.kind !== 'human') {
    // Another of Po's agents, or Po itself: drawn as Po's own work and named by the label beside it.
    return (
      <Avatar aria-label={sender.name} className="size-9 shrink-0 border border-po-border-soft bg-po-deep">
        <AvatarImage src="/favicon.svg" alt="" className="object-contain p-1" />
        <AvatarFallback className="text-po-magenta">{personaInitials(sender.name)}</AvatarFallback>
      </Avatar>
    );
  }

  const unknown = unattributed && !sender;
  return (
    <Avatar
      aria-label={
        sender?.name ||
        (unknown
          ? t('webDashboard.session.senderNotRecorded', 'Sender not recorded')
          : t('webDashboard.session.you', 'You'))
      }
      className="size-9 shrink-0 border border-po-border bg-po-panel"
    >
      {picture && picture.sessionId === sessionId && picture.profileId === profileId ? (
        <AvatarImage src={picture.url} alt="" />
      ) : null}
      <AvatarFallback className="bg-po-panel text-po-dim">
        {sender?.name ? (
          personaInitials(sender.name)
        ) : unknown ? (
          '?'
        ) : (
          <UserIcon aria-hidden="true" className="size-4" />
        )}
      </AvatarFallback>
    </Avatar>
  );
}

type UserMessageActions = ReturnType<typeof pluginUserMessageActions>;

const SLOT_ICON = 'size-6 border-0 shadow-none';
const SLOT_GLYPH = 'size-3.5';
/** Visually 24px, but a 44px tap area on touch without growing the 28px slot. */
const TOUCH_TARGET = "relative after:absolute after:-inset-2.5 after:content-['']";

/**
 * The message's fixed 112px top-right slot. Every row reserves it, streaming or settled, with or without a time, so
 * nothing reflows when a reply settles or a pointer arrives. At rest it shows the time; on hover or focus the time
 * swaps for at most four 24px icons (Rewind, Quote, Copy, and one icon plugin action or a "More" menu holding the
 * rest). Touch devices keep the time beside a single "More" trigger opening the same menu with 44px rows. Rewind
 * always asks first, then waits for the session to acknowledge it.
 */
function MessageSlot({
  timestamp,
  streaming = false,
  actions,
  visible,
  disabled,
  actionsDisabled,
  sessionId,
  onQuote,
  onCopy,
  onRewind,
  userMessage,
}: {
  timestamp: number | undefined;
  streaming?: boolean;
  actions: UserMessageActions;
  visible: boolean;
  disabled: boolean;
  actionsDisabled: boolean;
  sessionId: string | null;
  onQuote: () => void;
  onCopy: () => Promise<void>;
  onRewind: () => Promise<boolean>;
  userMessage?: UserMessageActionRunContext;
}) {
  const t = useT();
  const [confirming, setConfirming] = useState(false);
  const [copied, setCopied] = useState(false);
  const busy = useStore(rewindBusyStore, (state) => sessionId !== null && state[sessionId] === true);
  const surface = useContext(ChildTranscriptSurfaceContext);
  const rewindLabel = t('webDashboard.session.rewindToMessage', 'Rewind to message');
  const quoteLabel = t('webDashboard.session.quoteMessage', 'Quote message');
  const copyText = t('webDashboard.session.copyMessage', 'Copy message');
  const copyLabel = copied ? t('webDashboard.session.messageCopied', 'Copied') : copyText;
  const moreLabel = t('webDashboard.session.moreMessageActions', 'More message actions');
  const rewindingLabel = t('webDashboard.session.rewinding', 'Rewinding...');
  const rewindDisabled = disabled || actionsDisabled || busy;
  const rewindTitle = disabled
    ? t('webDashboard.session.rewindWait', 'Wait for the current response before rewinding')
    : busy
      ? rewindingLabel
      : rewindLabel;
  const plugins = userMessage && !surface ? actions : [];
  const inlinePlugin = plugins.length === 1 && plugins[0]?.icon ? plugins[0] : undefined;
  const overflow = inlinePlugin ? [] : plugins;
  const showActions = (surface ? surface.capabilities.allowCopy : visible) && !streaming;
  const allowQuote =
    !surface ||
    (surface.capabilities.mode === 'child-guidance' && surface.capabilities.allowQuote && !!surface.onQuote);
  const runPlugin = (action: UserMessageActions[number]) => {
    if (userMessage) action.run(userMessage);
  };
  const copy = () => {
    void onCopy().then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    });
  };
  // A menu closing hands focus back to its trigger; the confirmation opens once that settles.
  const askRewind = () => window.setTimeout(() => setConfirming(true), 0);
  const confirmRewind = () => {
    void onRewind().then((ok) => {
      if (ok) setConfirming(false);
    });
  };
  const availability = confirming ? rewindAvailability(sessionId) : { available: true };
  const reasons = {
    disconnected: t('webDashboard.session.rewindDisconnected', 'Rewind needs a live connection.'),
    dormant: t('webDashboard.session.rewindDormant', 'Wake the session to rewind.'),
    streaming: t('webDashboard.session.rewindStreaming', 'Wait for the response to finish to rewind.'),
    busy: rewindingLabel,
  };
  const reason = availability.available || availability.reason === undefined ? undefined : reasons[availability.reason];
  const menuItems = (all: boolean) => (
    <>
      {all ? (
        <>
          {!surface ? (
            <DropdownMenuItem
              data-testid="entry-menu-rewind"
              disabled={rewindDisabled}
              onSelect={askRewind}
              className="min-h-11"
            >
              <RewindIcon aria-hidden="true" className={SLOT_GLYPH} />
              {rewindLabel}
            </DropdownMenuItem>
          ) : null}
          {allowQuote ? (
            <DropdownMenuItem
              data-testid="entry-menu-quote"
              disabled={actionsDisabled}
              onSelect={onQuote}
              className="min-h-11"
            >
              <QuoteIcon aria-hidden="true" className={SLOT_GLYPH} />
              {quoteLabel}
            </DropdownMenuItem>
          ) : null}
          <DropdownMenuItem data-testid="entry-menu-copy" onSelect={copy} className="min-h-11">
            <CopyIcon aria-hidden="true" className={SLOT_GLYPH} />
            {copyText}
          </DropdownMenuItem>
        </>
      ) : null}
      {(all ? plugins : overflow).map((action) => {
        const ActionIcon = action.icon;
        const label = action.translateLabel?.(t) ?? action.label;
        return (
          <DropdownMenuItem
            key={`${action.pluginId}.${action.id}`}
            data-testid="entry-menu-plugin-action"
            disabled={actionsDisabled}
            onSelect={() => runPlugin(action)}
            className="min-h-11"
          >
            {ActionIcon ? <ActionIcon aria-hidden={true} className={SLOT_GLYPH} /> : null}
            {label}
          </DropdownMenuItem>
        );
      })}
    </>
  );
  const moreTrigger = (testId: string, className: string, all: boolean) => (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="subtle"
          size="icon"
          data-testid={testId}
          aria-label={moreLabel}
          title={moreLabel}
          onMouseDown={(event) => event.preventDefault()}
          className={cn(SLOT_ICON, className)}
        >
          <KebabIcon aria-hidden="true" className={SLOT_GLYPH} />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">{menuItems(all)}</DropdownMenuContent>
    </DropdownMenu>
  );
  const slotButton = (
    testId: string,
    label: string,
    onClick: () => void,
    glyph: ReactNode,
    off = false,
    title = label,
  ) => (
    <Button
      variant="subtle"
      size="icon"
      data-testid={testId}
      aria-label={label}
      title={title}
      disabled={off}
      onMouseDown={(event) => event.preventDefault()}
      onClick={onClick}
      className={SLOT_ICON}
    >
      {glyph}
    </Button>
  );
  return (
    <Popover open={confirming} onOpenChange={setConfirming}>
      <PopoverAnchor asChild>
        <div data-testid="entry-slot" className={MESSAGE_TIME_SLOT}>
          {streaming ? null : (
            <span
              className={cn(
                'transition-opacity duration-140 motion-reduce:transition-none',
                showActions &&
                  '[@media(hover:hover)]:group-hover/message:opacity-0 [@media(hover:hover)]:group-focus-within/message:opacity-0',
              )}
            >
              <MessageTime timestamp={timestamp} />
            </span>
          )}
          {showActions ? (
            <>
              <div
                data-testid="entry-actions"
                className="pointer-events-none absolute top-0 right-0 flex gap-1 opacity-0 transition-opacity duration-140 group-hover/message:pointer-events-auto group-hover/message:opacity-100 group-focus-within/message:pointer-events-auto group-focus-within/message:opacity-100 motion-reduce:transition-none [@media(hover:none)]:hidden"
              >
                {!surface &&
                  slotButton(
                    'entry-rewind',
                    rewindLabel,
                    () => setConfirming(true),
                    <RewindIcon aria-hidden="true" className={SLOT_GLYPH} />,
                    rewindDisabled,
                    rewindTitle,
                  )}
                {allowQuote &&
                  slotButton(
                    'entry-quote',
                    quoteLabel,
                    onQuote,
                    <QuoteIcon aria-hidden="true" className={SLOT_GLYPH} />,
                    actionsDisabled,
                  )}
                {slotButton(
                  'entry-copy',
                  copyLabel,
                  copy,
                  copied ? (
                    <CheckIcon aria-hidden="true" className={cn(SLOT_GLYPH, 'text-po-green')} />
                  ) : (
                    <CopyIcon aria-hidden="true" className={SLOT_GLYPH} />
                  ),
                )}
                {inlinePlugin
                  ? (() => {
                      const ActionIcon = inlinePlugin.icon;
                      const label = inlinePlugin.translateLabel?.(t) ?? inlinePlugin.label;
                      return slotButton(
                        'entry-plugin-action',
                        label,
                        () => runPlugin(inlinePlugin),
                        ActionIcon ? <ActionIcon aria-hidden={true} className={SLOT_GLYPH} /> : null,
                        actionsDisabled,
                      );
                    })()
                  : overflow.length > 0
                    ? moreTrigger('entry-overflow', '', false)
                    : null}
              </div>
              {moreTrigger('entry-touch-actions', cn('hidden [@media(hover:none)]:inline-flex', TOUCH_TARGET), true)}
            </>
          ) : null}
        </div>
      </PopoverAnchor>
      <PopoverContent align="end" data-testid="entry-rewind-confirm" className="w-72 gap-3 p-3">
        <p className="text-base text-po-hi">
          {t(
            'webDashboard.session.rewindConfirm',
            'Rewind to here? Later messages leave this conversation; your message returns to the composer.',
          )}
        </p>
        {reason ? <p className="text-sm text-po-dim">{reason}</p> : null}
        <div className="flex justify-end gap-2">
          <Button
            variant="outline"
            size="sm"
            className="[@media(hover:none)]:min-h-11"
            onClick={() => setConfirming(false)}
          >
            {t('webDashboard.session.rewindCancel', 'Cancel')}
          </Button>
          <Button
            data-testid="entry-rewind-confirm-action"
            variant="danger-outline"
            size="sm"
            className="[@media(hover:none)]:min-h-11"
            disabled={busy || reason !== undefined}
            onClick={confirmRewind}
          >
            {busy ? rewindingLabel : t('webDashboard.session.rewindAction', 'Rewind')}
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}

const MESSAGE_TIME_SLOT = 'relative flex h-7 w-[112px] shrink-0 items-start justify-end gap-1';

/** The message's wall-clock time, quiet at the end of its first line; nothing when the entry carries none. */
function MessageTime({ timestamp }: { timestamp: number | undefined }) {
  if (timestamp === undefined) return null;
  const at = new Date(timestamp);
  return (
    <time
      data-testid="entry-time"
      dateTime={at.toISOString()}
      className="shrink-0 pt-0.5 text-sm text-po-dim tabular-nums"
    >
      {at.toLocaleTimeString(currentLocale(), { hour: 'numeric', minute: '2-digit' })}
    </time>
  );
}
function ToolEntryRow({
  entry,
  slotProps,
  statuses,
  suppressOutputs = false,
}: {
  entry: Extract<TimelineEntry, { kind: 'tool' }>;
  slotProps: WebPluginSlotProps;
  statuses: Readonly<Record<string, string>>;
  suppressOutputs?: boolean;
}) {
  const presentation = pluginToolRenderer(entry.name, statuses, entry.result?.details)?.timelinePresentation ?? 'tool';
  const indent = useEntryIndent();
  return (
    <div
      data-transcript-entry={entry.id}
      data-anchor-key={anchorKeyOf(entry)}
      data-testid="entry-tool-row"
      data-tool-presentation={presentation}
      className={presentation === 'tool' ? `min-w-0 ${indent}` : 'min-w-0'}
    >
      <ToolCard entry={entry} slotProps={slotProps} statuses={statuses} suppressOutputs={suppressOutputs} />
    </div>
  );
}

/**
 * A run of calls to one tool, under one frame, indented to the message column. The rows
 * inside are the same cards the tool renders on its own; the group only takes
 * their border, so each call still opens and closes by itself. A run holding an image,
 * a video or an App opens, so merging never hides what a call showed.
 */
function ToolGroupRow({
  name,
  entries,
  slotProps,
  statuses,
}: {
  name: string;
  entries: readonly ToolEntry[];
  slotProps: WebPluginSlotProps;
  statuses: Readonly<Record<string, string>>;
}) {
  const visual = useMemo(() => entries.some(hasVisualOutput), [entries]);
  const indent = useEntryIndent();
  return (
    <div
      data-testid="entry-tool-row"
      data-anchor-key={entries[0] ? anchorKeyOf(entries[0]) : undefined}
      data-tool-presentation="tool"
      className={`min-w-0 ${indent}`}
    >
      <MessageItemGroup
        // A visual arriving after the group mounted (a streamed call's result) opens it: the key remounts it expanded.
        key={visual ? 'visual' : 'plain'}
        data-testid="entry-tool-group"
        data-tool-name={name}
        data-tool-count={entries.length}
        tone={groupTone(entries)}
        title={name}
        summary={`· ${groupSummary(entries)}`}
        defaultExpanded={visual}
        className="min-w-0"
      >
        {entries.map((entry) => (
          <ToolCard key={entry.id} entry={entry} slotProps={slotProps} statuses={statuses} />
        ))}
      </MessageItemGroup>
    </div>
  );
}
interface EntryProps {
  entry: TimelineEntry;
  onFileLink: MessageFileLinkHandler;
  pluginActions: UserMessageActions;
  sessionId: string | null;
  sessionIdentity: ProfileIdentity | null;
  profilePageId?: string;
  sessionStreaming: boolean;
  runtimeActionsDisabled: boolean;
  canInteract: boolean;
  slotProps: WebPluginSlotProps;
  toolStatuses: Readonly<Record<string, string>>;
  /** A grid card or thread fold: prose drops from the conversation's 15px to 13px. */
  compact: boolean;
  /** A team session or child run: never guess the sender of an unattributed row. */
  unattributed: boolean;
  viewerId?: string;
  showThinking: boolean;
  suppressOutputs?: boolean;
  /** A narrow column (the dock, the phone sheet): the person's bubble drops below their avatar and takes the full width. */
  stacked?: boolean;
  /** True when a provider-auth-expired notice should show its Reconnect CTA (deduplicated per turn). */
  showAuthCta?: boolean;
  /** The first message of a sender run shows who sent it; continuations drop the repeated avatar and name. */
  showHeader?: boolean;
}

const Entry = memo(function Entry({
  entry,
  onFileLink,
  pluginActions,
  sessionId,
  sessionIdentity,
  profilePageId,
  sessionStreaming,
  runtimeActionsDisabled,
  canInteract,
  slotProps,
  toolStatuses,
  compact,
  unattributed,
  viewerId,
  showThinking,
  suppressOutputs,
  stacked = false,
  showAuthCta = false,
  showHeader = true,
}: EntryProps) {
  const t = useT();
  const quoteSource = useRef<HTMLDivElement>(null);
  const sender = useNamedSender(sessionId, entry.kind === 'user' ? entry.sender : undefined);
  const indent = useEntryIndent();
  // The sender name centres on the avatar beside it: a template portrait (44px) is taller than the 36px default.
  const portraitOffset = useContext(ReplyPortraitContext) ? 'pt-3' : 'pt-2';
  // A continuation keeps the avatar's column so every message in a run starts on the same edge.
  const avatarSpace = (
    <div
      aria-hidden
      data-testid="entry-avatar-space"
      className="w-[calc(var(--po-avatar-indent,3rem)-0.75rem)] shrink-0"
    />
  );
  const surface = useContext(ChildTranscriptSurfaceContext);
  const copyMessage = (text: string): Promise<void> => {
    if (surface) {
      const current = resolveSessionLiveStatus(sessionId ?? '');
      if (
        !surface.capabilities.allowCopy ||
        !isReadAuthorized(current) ||
        current.authGeneration !== slotProps.authGeneration
      )
        return Promise.resolve();
    }
    return navigator.clipboard?.writeText(text).catch(() => undefined) ?? Promise.resolve();
  };
  const rewind = (): Promise<boolean> =>
    surface ? Promise.resolve(false) : rewindToMessageWithAck(entry.id, sessionId);
  // A peer's name links to its session only when this page knows that session.
  const peerReachable = useStore(
    sessionsStore,
    (state) => entry.kind === 'intercom' && entry.sessionId !== undefined && state.byId[entry.sessionId] !== undefined,
  );
  const quoteMessage = (text: string): void => {
    const selection = window.getSelection();
    const source = quoteSource.current;
    const selected =
      source !== null &&
      selection !== null &&
      !selection.isCollapsed &&
      selection.anchorNode !== null &&
      selection.focusNode !== null &&
      source.contains(selection.anchorNode) &&
      source.contains(selection.focusNode)
        ? selection.toString()
        : text;
    if (surface) {
      if (surface.capabilities.mode === 'child-guidance' && surface.capabilities.allowQuote)
        surface.onQuote?.(selected);
      return;
    }
    const caret = appendComposerQuote(sessionId, selected);
    if (caret !== null) requestAnimationFrame(() => focusPrompt(caret));
  };

  if (entry.kind === 'user') {
    const own = !!viewerId && sender?.kind === 'human' && sender.id === viewerId;
    const other = !!viewerId && !own;
    const senderLabel = own
      ? t('webDashboard.session.you', 'You')
      : sender?.name ||
        (unattributed
          ? t('webDashboard.session.senderNotRecorded', 'Sender not recorded')
          : t('webDashboard.session.you', 'You'));
    // The composer's notes tell the agent where attachments are saved; the reader sees them as cards instead.
    const parts = messageCards(entry);
    return (
      <div
        data-testid="entry-user"
        data-anchor-key={anchorKeyOf(entry)}
        data-pending={entry.pending ? 'true' : undefined}
        data-sender-header={showHeader ? 'true' : 'false'}
        className={`group/message relative flex ${stacked ? (other ? 'flex-col items-start gap-1.5' : 'flex-col items-end gap-1.5') : other ? 'items-start gap-3' : 'flex-row-reverse items-start gap-3'}`}
      >
        {showHeader ? (
          <SpeakerAvatar speaker="user" sender={sender} sessionId={sessionId} unattributed={unattributed && !own} />
        ) : stacked ? null : (
          avatarSpace
        )}
        {/* Mirrored and shrink-wrapped, so who spoke reads at a glance; stacked, the bubble gets the whole column. */}
        <div
          className={`flex min-w-0 flex-col ${other ? 'items-start' : 'items-end'} ${stacked ? 'w-full' : 'relative max-w-4/5'}`}
        >
          {showHeader ? (
            <div
              data-testid="entry-user-sender"
              className={`mb-1 max-w-full truncate text-right text-sm text-po-dim ${stacked ? '' : portraitOffset}`}
            >
              {senderLabel}
            </div>
          ) : null}
          {parts.cards.length > 0 ? (
            <MessageCardStack
              sessionId={sessionId}
              entryId={entry.id}
              cards={parts.cards}
              images={entry.images}
              onFileLink={onFileLink}
              slotProps={slotProps}
              className="mb-2"
            />
          ) : null}
          <div
            ref={quoteSource}
            className={`flex w-full flex-col gap-2 rounded-lg bg-po-rail px-4 py-3 leading-relaxed break-words text-po-hi ${compact ? 'text-base' : 'text-lg'}`}
          >
            <div className={stacked ? (showHeader ? 'w-full' : 'w-full pt-7') : 'flex items-start gap-4'}>
              <div className="min-w-0 flex-1">
                {parts.text ? (
                  <MessageMarkdown
                    sessionId={sessionId}
                    slotProps={slotProps}
                    onFileLink={onFileLink}
                    text={parts.text}
                  />
                ) : null}
              </div>
              <div
                className={stacked ? (showHeader ? 'absolute top-0 right-12' : 'absolute top-1 right-2') : 'contents'}
              >
                <MessageSlot
                  timestamp={entry.timestamp}
                  actions={pluginActions}
                  visible={canInteract && !entry.pending}
                  disabled={sessionStreaming}
                  actionsDisabled={runtimeActionsDisabled}
                  sessionId={sessionId}
                  onQuote={() => quoteMessage(parts.text)}
                  onCopy={() => copyMessage(parts.text)}
                  onRewind={rewind}
                  userMessage={
                    sessionId !== null && entry.text.trim().length > 0
                      ? { sessionId, messageId: entry.id, text: entry.text }
                      : undefined
                  }
                />
              </div>
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (entry.kind === 'assistant') {
    const identity = entry.identity === undefined ? sessionIdentity : entry.identity;
    const time = (
      <MessageSlot
        timestamp={entry.timestamp}
        streaming={entry.streaming === true}
        actions={pluginActions}
        visible={canInteract}
        disabled={sessionStreaming}
        actionsDisabled={runtimeActionsDisabled}
        sessionId={sessionId}
        onQuote={() => quoteMessage(entry.text)}
        onCopy={() => copyMessage(entry.text)}
        onRewind={rewind}
      />
    );
    const assistantName = identity?.name ?? identity?.profile ?? 'Po';
    const cards = messageCards(entry).cards;
    const face = <SpeakerAvatar speaker="assistant" identity={identity} streaming={entry.streaming === true} />;
    const openProfileLabel = t('webDashboard.session.openProfile', 'Open profile for {name}', {
      name: identity?.name ?? identity?.profile ?? '',
    });
    const avatar =
      profilePageId && identity?.profile ? (
        <Link
          to="/page/$pageId"
          params={{ pageId: profilePageId }}
          search={{ item: identity.profile, workspace: slotProps.sessionContext?.workspaceId }}
          aria-label={openProfileLabel}
          title={openProfileLabel}
          className="shrink-0 rounded-full focus-visible:ring-2 focus-visible:ring-po-green/70 focus-visible:outline-none"
        >
          {face}
        </Link>
      ) : (
        face
      );
    return (
      <div
        data-testid="entry-assistant"
        data-anchor-key={anchorKeyOf(entry)}
        data-streaming={entry.streaming}
        data-sender-header={showHeader ? 'true' : 'false'}
        className={`group/message flex ${stacked ? 'flex-col gap-1.5' : 'items-start gap-3'}`}
      >
        {/* Stacked, the avatar, name and time head the reply so the words get the whole column. */}
        {stacked ? (
          <div className={`flex items-center gap-3 ${showHeader ? 'justify-between' : 'justify-end'}`}>
            {showHeader ? (
              <span className="flex min-w-0 items-center gap-2">
                {avatar}
                <span data-testid="entry-assistant-sender" className="truncate text-sm font-semibold text-po-hi">
                  {assistantName}
                </span>
              </span>
            ) : null}
            {time}
          </div>
        ) : showHeader ? (
          avatar
        ) : (
          avatarSpace
        )}
        <div className="relative min-w-0 flex-1">
          <div className="flex items-start gap-4">
            <div className="flex min-w-0 flex-1 flex-col gap-2">
              {showHeader && !stacked ? (
                <div
                  data-testid="entry-assistant-sender"
                  className={`truncate text-sm font-semibold text-po-hi ${portraitOffset}`}
                >
                  {assistantName}
                </div>
              ) : null}
              {cards.length > 0 ? (
                <MessageCardStack
                  sessionId={sessionId}
                  entryId={entry.id}
                  cards={cards}
                  onFileLink={onFileLink}
                  slotProps={slotProps}
                />
              ) : null}
              {showThinking && entry.thinking ? (
                <div
                  data-testid="entry-thinking"
                  // Thinking stays quiet and neutral, even when its Markdown source
                  // uses strong emphasis for status updates.
                  className={`font-normal text-po-dim [&_p]:whitespace-pre-wrap [&_strong]:font-normal [&_strong]:text-po-dim ${compact ? 'text-sm' : 'text-base'}`}
                >
                  <MessageMarkdown
                    sessionId={sessionId}
                    slotProps={slotProps}
                    onFileLink={onFileLink}
                    text={entry.thinking}
                  />
                </div>
              ) : null}
              <div
                ref={quoteSource}
                data-testid="entry-text"
                className={`leading-relaxed break-words text-po-text ${compact ? 'text-base' : 'text-lg'}`}
              >
                <MessageMarkdown
                  sessionId={sessionId}
                  slotProps={slotProps}
                  onFileLink={onFileLink}
                  text={entry.text}
                />
                {entry.streaming ? <StreamCursor /> : null}
              </div>
              {entry.authExpired && !entry.streaming ? (
                <div className="pt-1">
                  <Button asChild variant="outline" size="sm" className="min-h-11">
                    <Link
                      to="/settings/$section"
                      params={{ section: 'providers' }}
                      hash="chat-models"
                      data-testid="reconnect-providers-cta"
                    >
                      {t('webDashboard.session.reconnectInProviders', 'Reconnect in Providers')}
                    </Link>
                  </Button>
                </div>
              ) : null}
            </div>
            {stacked ? null : time}
          </div>
        </div>
      </div>
    );
  }

  if (entry.kind === 'tool')
    return (
      <ToolEntryRow entry={entry} slotProps={slotProps} statuses={toolStatuses} suppressOutputs={suppressOutputs} />
    );

  if (entry.kind === 'intercom') {
    const chip =
      entry.intent === 'ask'
        ? {
            text: t('webDashboard.session.intercomAsked', 'Asked you'),
            className: 'bg-po-tint-magenta text-po-magenta',
          }
        : entry.intent === 'reply'
          ? { text: t('webDashboard.session.intercomReplied', 'Replied'), className: 'bg-po-tint-green text-po-green' }
          : null;
    if (entry.intent === 'no_reply') {
      return (
        <div
          data-testid="entry-intercom"
          data-anchor-key={anchorKeyOf(entry)}
          data-intent="no_reply"
          className="flex items-center gap-3"
        >
          <AgentAvatar name={entry.name} seed={entry.seed} />
          <span className="flex min-w-0 flex-1 items-center gap-2 text-base text-po-dim">
            <span aria-hidden className="size-2 shrink-0 rounded-full bg-po-yellow" />
            {t('webDashboard.session.intercomNoReply', '{name} did not reply', { name: entry.name })}
          </span>
          <MessageTime timestamp={entry.timestamp} />
        </div>
      );
    }
    const peer = entry.senderRole === 'session';
    // Role pills are for crew and peers only; the reader's own assistant never wears one.
    const rolePill = peer
      ? entry.hostName
        ? t('webDashboard.session.intercomPeerOn', 'Peer on {host}', { host: entry.hostName })
        : t('webDashboard.session.intercomPeer', 'Peer')
      : entry.role || undefined;
    const name =
      peer && peerReachable && entry.sessionId ? (
        <Link
          to="/session/$sessionId"
          params={{ sessionId: entry.sessionId }}
          data-testid="entry-intercom-peer-link"
          className="rounded text-base font-semibold text-po-hi hover:underline focus-visible:ring-2 focus-visible:ring-po-green/70 focus-visible:outline-none"
        >
          {entry.name}
        </Link>
      ) : (
        <span className="text-base font-semibold text-po-hi">{entry.name}</span>
      );
    return (
      <div
        data-testid="entry-intercom"
        data-anchor-key={anchorKeyOf(entry)}
        data-intent={entry.intent}
        data-sender-header={showHeader ? 'true' : 'false'}
        className="flex items-start gap-3"
      >
        {showHeader ? <AgentAvatar name={entry.name} seed={entry.seed} /> : avatarSpace}
        <div className="min-w-0 max-w-4/5 rounded-lg bg-po-rail px-4 py-3">
          {showHeader || chip ? (
            <div className="mb-1 flex flex-wrap items-center gap-x-2 gap-y-1">
              {showHeader ? (
                <>
                  {name}
                  {rolePill ? (
                    <span
                      data-testid="entry-intercom-role"
                      className="rounded-full bg-po-panel px-2 py-0.5 text-sm text-po-dim"
                    >
                      {rolePill}
                    </span>
                  ) : null}
                  {entry.recipientName ? (
                    <span data-testid="entry-intercom-recipient" className="text-sm text-po-dim">
                      {t('webDashboard.session.intercomTo', '-> {name}', { name: entry.recipientName })}
                    </span>
                  ) : null}
                </>
              ) : null}
              {chip ? <span className={`rounded-full px-2 py-0.5 text-sm ${chip.className}`}>{chip.text}</span> : null}
            </div>
          ) : null}
          <div className="flex items-start gap-4">
            <div
              className={`min-w-0 flex-1 leading-relaxed break-words text-po-hi ${compact ? 'text-base' : 'text-lg'}`}
            >
              <MessageMarkdown sessionId={sessionId} slotProps={slotProps} onFileLink={onFileLink} text={entry.text} />
            </div>
            <MessageTime timestamp={entry.timestamp} />
          </div>
        </div>
      </div>
    );
  }

  if (entry.kind === 'initiative') {
    const assistantName = sessionIdentity?.name ?? sessionIdentity?.profile ?? 'Po';
    const time = (
      <div className={MESSAGE_TIME_SLOT}>
        <span>
          <MessageTime timestamp={entry.timestamp} />
        </span>
      </div>
    );
    const avatar = <SpeakerAvatar speaker="assistant" identity={sessionIdentity} />;
    const text = entry.thought ?? t('webDashboard.session.wakeInitiativeCue', 'Checking in on a scheduled update.');
    return (
      <div
        data-testid="entry-initiative"
        data-anchor-key={anchorKeyOf(entry)}
        data-slot={entry.slot}
        data-sender-header={showHeader ? 'true' : 'false'}
        className={`group/message flex ${stacked ? 'flex-col gap-1.5' : 'items-start gap-3'}`}
      >
        {stacked ? (
          <div className={`flex items-center gap-3 ${showHeader ? 'justify-between' : 'justify-end'}`}>
            {showHeader ? (
              <span className="flex min-w-0 items-center gap-2">
                {avatar}
                <span data-testid="entry-initiative-sender" className="truncate text-sm font-semibold text-po-hi">
                  {assistantName}
                </span>
              </span>
            ) : null}
            {time}
          </div>
        ) : showHeader ? (
          avatar
        ) : (
          avatarSpace
        )}
        <div className="relative min-w-0 flex-1">
          <div className="flex items-start gap-4">
            <div className="flex min-w-0 flex-1 flex-col gap-2">
              {showHeader && !stacked ? (
                <div
                  data-testid="entry-initiative-sender"
                  className={`truncate text-sm font-semibold text-po-hi ${portraitOffset}`}
                >
                  {assistantName}
                </div>
              ) : null}
              <p
                data-testid="entry-initiative-text"
                className={`leading-relaxed whitespace-pre-wrap break-words text-po-text ${compact ? 'text-base' : 'text-lg'}`}
              >
                {text}
              </p>
            </div>
            {stacked ? null : time}
          </div>
        </div>
      </div>
    );
  }

  if (entry.kind === 'settled') {
    return (
      <div
        data-testid="entry-settled"
        data-anchor-key={anchorKeyOf(entry)}
        className={`flex items-center gap-3 ${indent}`}
      >
        <Separator className="flex-1" />
        <span className="text-sm text-po-dim">
          {t('webDashboard.session.agentSettled', 'Agent settled')}
          {entry.tools > 0
            ? ` · ${
                entry.tools === 1
                  ? t('webDashboard.session.toolCountOne', '{count} tool', { count: entry.tools })
                  : t('webDashboard.session.toolCountOther', '{count} tools', { count: entry.tools })
              }`
            : ''}
        </span>
        <Separator className="flex-1" />
      </div>
    );
  }

  if (entry.kind === 'queued') return null;
  // A completed settings switch: a quiet history line at the moment it happened, with its time.
  if (entry.kind === 'switch')
    return (
      <div data-anchor-key={anchorKeyOf(entry)}>
        <SwitchHistoryRow entry={entry} time={<MessageTime timestamp={entry.timestamp} />} />
      </div>
    );
  // A notice: Po's own aside (a runner's exit, a mode switch, a refusal). It reads as a quiet meta line in the
  // message column, below the conversation's weight; only an error turns red.
  const isError = entry.tone === 'error';
  return (
    <div data-testid="entry-notice" data-anchor-key={anchorKeyOf(entry)} data-tone={entry.tone} className={indent}>
      <div className="flex items-start gap-4">
        <div className={`flex min-w-0 flex-1 items-start gap-2 text-sm ${isError ? 'text-po-red' : 'text-po-dim'}`}>
          {isError ? (
            <span aria-hidden className="flex h-5 shrink-0 items-center">
              <AlertIcon className="size-3.5" />
            </span>
          ) : null}
          <p className="min-w-0 flex-1 whitespace-pre-wrap break-words">
            {entry.text.split(/(\s+)/u).map((part, index) => {
              const href = noticeHref(part);
              return (
                <Fragment key={index}>
                  {href === null ? (
                    part
                  ) : (
                    <a href={href} target="_blank" rel="noopener noreferrer" className="underline underline-offset-2">
                      {part}
                    </a>
                  )}
                </Fragment>
              );
            })}
          </p>
          {showAuthCta ? (
            <Button asChild size="sm" variant="outline" className="min-h-11 shrink-0">
              <Link
                to="/settings/$section"
                params={{ section: 'providers' }}
                hash="chat-models"
                data-testid="reconnect-providers-cta"
              >
                {t('webDashboard.session.reconnectInProviders', 'Reconnect in Providers')}
              </Link>
            </Button>
          ) : null}
          {sessionId && (entry.ref?.kind === 'approval' || entry.ref?.kind === 'feedback') ? (
            <Button
              size="sm"
              variant="outline"
              className="shrink-0"
              onClick={() => navigateFromNotice({ sessionId, ref: entry.ref })}
            >
              {t('notification.action.review', 'Review')}
            </Button>
          ) : null}
        </div>
        <MessageTime timestamp={entry.timestamp} />
      </div>
    </div>
  );
}, entriesEqual);

function entriesEqual(previous: EntryProps, next: EntryProps): boolean {
  if (
    previous.entry !== next.entry ||
    previous.sessionId !== next.sessionId ||
    previous.compact !== next.compact ||
    previous.stacked !== next.stacked ||
    previous.unattributed !== next.unattributed ||
    previous.viewerId !== next.viewerId ||
    previous.canInteract !== next.canInteract ||
    previous.showAuthCta !== next.showAuthCta
  )
    return false;
  if (next.entry.kind === 'tool') {
    return previous.slotProps === next.slotProps && previous.toolStatuses === next.toolStatuses;
  }
  if (next.entry.kind === 'user') {
    return (
      previous.onFileLink === next.onFileLink &&
      previous.pluginActions === next.pluginActions &&
      previous.sessionStreaming === next.sessionStreaming &&
      previous.runtimeActionsDisabled === next.runtimeActionsDisabled
    );
  }
  if (next.entry.kind === 'assistant') {
    return (
      previous.onFileLink === next.onFileLink &&
      previous.sessionIdentity === next.sessionIdentity &&
      previous.profilePageId === next.profilePageId &&
      previous.slotProps.sessionContext?.workspaceId === next.slotProps.sessionContext?.workspaceId &&
      previous.sessionStreaming === next.sessionStreaming &&
      previous.runtimeActionsDisabled === next.runtimeActionsDisabled
    );
  }
  if (next.entry.kind === 'initiative') {
    return previous.sessionIdentity === next.sessionIdentity;
  }
  return true;
}

function BackgroundWorkNotice({ hook }: { hook?: string }) {
  const t = useT();
  return (
    <output data-testid="background-work-notice" className="mt-auto flex shrink-0 justify-center px-3 pt-2 pb-3">
      <span className="max-w-lg rounded-md border border-po-yellow/40 bg-po-panel px-3 py-2 text-center text-sm leading-relaxed wrap-anywhere text-po-yellow">
        {hook
          ? t('webDashboard.session.settlementHook', 'Running post-response hook: {hook}', { hook })
          : t(
              'webDashboard.session.backgroundWorkRunning',
              'Background work is still running. The agent will resume when results are ready.',
            )}
      </span>
    </output>
  );
}

/**
 * One transcript, whichever fold it reads: the focused session's own, or a
 * thread of it. Owns the scroll pinning; the caller owns the empty state and
 * the session the entries' tool cards act on.
 *
 * `limit` and `compact` are for a fold that is not a whole surface, such as a
 * grid card: only the newest entries, drawn tighter, with no history paging
 * and no jump control, because a card is a glance and not a place to read.
 */
export interface TranscriptTurnRenderProps {
  retained?: ReadonlyMap<string, string | undefined>;
  turn: Extract<TranscriptTurnRow, { kind: 'turn' }>;
  sessionId: string | null;
  slotProps: WebPluginSlotProps;
  statuses: Readonly<Record<string, string>>;
  renderEntry: (entry: TimelineEntry, options?: { suppressOutputs?: boolean }) => ReactNode;
  /** A narrow column: entries stack under their avatar, so a turn layout should drop its avatar-column indent too. */
  dense?: boolean;
}

type TranscriptTurn = TranscriptTurnRenderProps['turn'];

const sameEntries = (left: readonly TimelineEntry[], right: readonly TimelineEntry[]): boolean =>
  left.length === right.length && left.every((entry, index) => entry === right[index]);

/** A rebuilt turn holding the same entries as before keeps its object, so its memoized row can skip rendering. */
const sameTurn = (left: TranscriptTurn, right: TranscriptTurn): boolean =>
  left.settled === right.settled &&
  sameEntries(left.entries, right.entries) &&
  sameEntries(left.sequence, right.sequence);

/** Timeline opts out of the compiler, so this memo is what keeps a streaming delta from rendering every turn. */
const TurnRow = memo(function TurnRow({
  Turn,
  ...props
}: TranscriptTurnRenderProps & { Turn: ComponentType<TranscriptTurnRenderProps> }) {
  return <Turn {...props} />;
});

type TimelineViewer = { hostId: string; userId: string };

export function Transcript({
  store,
  sessionId,
  historyKey = sessionId,
  reserveHistoryEdge = false,
  loadingHistory = false,
  empty,
  testId = 'timeline',
  backgroundWorkActive = false,
  runtimeActionsDisabled = false,
  limit,
  compact = false,
  dense = false,
  childThread = false,
  viewer,
  showThinking = true,
  renderTurn: Turn,
  scrollerClassName,
}: {
  store: Store<SessionState>;
  sessionId: string | null;
  historyKey?: string | null;
  reserveHistoryEdge?: boolean;
  loadingHistory?: boolean;
  empty: ReactNode;
  testId?: string;
  backgroundWorkActive?: boolean;
  runtimeActionsDisabled?: boolean;
  limit?: number;
  compact?: boolean;
  /**
   * Compact type and spacing for a narrow column, such as the dock, while it
   * stays a whole transcript: paging, the jump button and saved scroll still follow `compact`.
   */
  dense?: boolean;
  /** A child run's thread: an input without a recorded sender is not the reader's, so it is not labelled "You". */
  childThread?: boolean;
  viewer?: TimelineViewer;
  /** Presentation only: never changes the stored transcript or the model's input. */
  showThinking?: boolean;
  /** Opt-in turn layout. Unattributed/legacy entries keep the existing renderer. */
  renderTurn?: ComponentType<TranscriptTurnRenderProps>;
  /** Merged onto the scrolling element, so a layout can let it span the window and centre the column with padding. */
  scrollerClassName?: string;
}) {
  'use no memo';
  const t = useT();
  const entries = useStore(store, (state) => state.entries);
  // Hook activity precedes the final settled frame. Never let it cover a successor run.
  const hook = useStore(store, (state) =>
    state.lifecycle?.operation === null ? state.lifecycle.settlementHook : undefined,
  );
  const notice = hook || backgroundWorkActive ? <BackgroundWorkNotice hook={hook} /> : null;
  const hasNewerHistory = useStore(store, (state) => state.hasNewerHistory);
  const pendingSteers = useStore(store, (state) => state.pendingSteers);
  const canPageHistory = !compact && limit === undefined;
  const canPersistScroll = canPageHistory;
  const hasOlderHistory = useHasOlderHistory(canPageHistory ? historyKey : null);
  const loadingOlderHistory = useLoadingOlderHistory(canPageHistory ? historyKey : null);
  const pagedHistoryKey = canPageHistory ? historyKey : null;
  const olderEdge = useHistoryEdge(pagedHistoryKey, 'older');
  const newerEdge = useHistoryEdge(pagedHistoryKey, 'newer');
  const readerCanPage = useCanPageHistory(pagedHistoryKey);
  const turnHeadMissing = useTurnHeadMissing(pagedHistoryKey);
  const olderError = olderEdge.error !== null;
  const offline = olderEdge.offline;
  const streamed = useStore(streamedSessions, (state) => historyKey !== null && state.has(historyKey));
  const scrollCache = dense ? savedDenseScroll : savedScroll;
  const sizeCache = dense ? savedDenseSizes : savedSizes;
  // Pi's protocol transcript carries no persona, and a history window taken from
  // the middle of a session carries no identity entry either, so an entry from
  // those paths has no stamp of its own. The fold's current persona is the honest
  // answer for one of them, and it corrects itself when the identity lands late,
  // which a stamp written at merge time cannot do.
  const sessionIdentity = useStore(store, (state) => state.profileIdentity);
  // The transcript's own session, not the focused one: a background session window
  // must not show the focused session's spinner or tool statuses.
  const sessionStreaming = useStore(store, (state) => state.streaming);
  const toolStatuses = useStore(store, (state) => state.statuses);
  const resolveFileLink = useFileLinks(sessionId);
  const openTab = useOpenTab();
  const registryRevision = useWebPluginRegistry();
  const slotProps = useTranscriptSlotProps(sessionId);
  const surface = useContext(ChildTranscriptSurfaceContext);
  const hostId = sessionId === null ? undefined : splitHostId(sessionId)?.hostId;
  const pages =
    hostId === undefined
      ? hostSlotFills(HOST_SLOTS.page)
      : webPluginRegistryForHost(hostId).hostSlotFills(HOST_SLOTS.page);
  const profilePageId =
    !surface && sessionId !== null && pages.some((fill) => fill.id === 'profiles' && fill.component)
      ? hostId === undefined
        ? 'profiles'
        : qualifyHostId(hostId, 'profiles')
      : undefined;
  const canInteract = useStore(
    sessionsStore,
    (state) => sessionId !== null && state.byId[sessionId]?.canInteract === true,
  );
  const pluginActions = useMemo(() => {
    return surface ? [] : pluginUserMessageActions();
  }, [registryRevision, surface]);
  const onFileLink = useCallback<MessageFileLinkHandler>(
    (label, explicit = false) => {
      if (surface || sessionId === null) return undefined;
      const tab = explicit ? fileTabForPath(sessionId, label) : resolveFileLink(label);
      if (tab === undefined) return undefined;
      return () => {
        openTransientTab(sessionId, tab);
        openTab(tab.id);
      };
    },
    [openTab, resolveFileLink, sessionId, surface],
  );
  const visibleEntries = useMemo(() => {
    const shown = entries.filter((entry) => entry.kind !== 'queued');
    // In-flight steers sit at the live tail, so a window scrolled back into history leaves them out.
    const withSteers = hasNewerHistory || pendingSteers.length === 0 ? shown : [...shown, ...pendingSteers];
    return limit === undefined ? withSteers : withSteers.slice(-limit);
  }, [entries, hasNewerHistory, limit, pendingSteers]);
  // A tool that presents itself as a message has no frame to share, so only
  // the card-shaped ones are gathered into runs.
  const retained = useInlineRetention(surface ? null : sessionId, surface ? [] : visibleEntries, toolStatuses);
  const change = useStore(store, (state) => state.settingsSwitch);
  // Only an in-progress or unresolved failed switch shows live; a completed one is a history row.
  const liveChange = liveSwitchNotice(change, entries);
  const mismatch = firstSettingsMismatch(entries) !== undefined;
  const turnCache = useRef(new Map<string, TranscriptTurn>());
  const units = useMemo(() => {
    if (Turn) {
      const previous = turnCache.current;
      const responses = responseTurns(transcriptTurns(visibleEntries), sessionStreaming);
      const rows = responses.map((row) => {
        if (row.kind === 'entry') return { kind: 'single' as const, entry: row.entry, index: 0 };
        const kept = previous.get(row.id);
        return kept !== undefined && sameTurn(kept, row) ? kept : row;
      });
      turnCache.current = new Map(rows.flatMap((row) => (row.kind === 'turn' ? [[row.id, row] as const] : [])));
      return rows;
    }
    return timelineUnits(
      visibleEntries,
      (name, entry) =>
        !retained.has(entry.id) &&
        (pluginToolRenderer(name, toolStatuses, entry.result?.details)?.timelinePresentation ?? 'tool') === 'tool',
    );
  }, [Turn, retained, registryRevision, sessionStreaming, toolStatuses, visibleEntries]);
  const viewport = useCallback(
    (element: HTMLDivElement | null) => {
      return element && historyKey ? observeTranscriptViewport(historyKey, element) : undefined;
    },
    [historyKey],
  );
  const scroller = useRef<HTMLDivElement>(null);
  const loadEarlierRef = useRef<HTMLDivElement>(null);
  const [loadEarlierHeight, setLoadEarlierHeight] = useState(0);
  // During resubscription even a complete cached page briefly reports "loading earlier".
  // Keep the previous control's measured space until the reader knows the real edge.
  const firstRow = reserveHistoryEdge && !streamed ? sizeCache.get(store)?.[0] : undefined;
  const cachedMargin = firstRow?.index === 0 ? firstRow.start : 0;
  const olderView =
    cachedMargin > 0 && !offline && !olderError
      ? null
      : canPageHistory
        ? historyEdgeView({
            hasMore: hasOlderHistory,
            loading: loadingOlderHistory,
            error: olderEdge.error,
            offline,
            reachedStart: readerCanPage && visibleEntries.length > 0,
            turnHeadMissing,
          })
        : null;
  const newerView =
    canPageHistory && hasNewerHistory
      ? historyEdgeView({
          hasMore: true,
          loading: newerEdge.loading,
          error: newerEdge.error,
          offline: newerEdge.offline,
        })
      : null;
  const showLoadEarlier = olderView !== null;
  // Only an edge that can still page keeps an empty window on screen; the start marker alone never replaces the empty state.
  const pagingOlder = olderView !== null && olderView !== 'start' && olderView !== 'turnHeadMissing';
  useLayoutEffect(() => {
    if (!showLoadEarlier) {
      setLoadEarlierHeight(0);
      return;
    }
    setLoadEarlierHeight(loadEarlierRef.current?.offsetHeight ?? 0);
  }, [showLoadEarlier, olderView, dense]);
  const scrollMargin = showLoadEarlier ? loadEarlierHeight : cachedMargin;
  const mountedKeyByMember = useRef<Map<string, string>>(new Map());
  const unitKeys = useMemo(() => {
    const previous = mountedKeyByMember.current;
    const used = new Set<string>();
    const nextMap = new Map<string, string>();
    const keys = units.map((unit) => {
      const members = unit.kind === 'turn' ? unit.sequence : unit.kind === 'group' ? unit.entries : [unit.entry];
      const baseKey =
        unit.kind === 'turn' ? unit.id : unit.kind === 'group' ? `group-${unit.entries[0]?.id ?? ''}` : unit.entry.id;
      let resolved = baseKey;
      if (unit.kind !== 'single') {
        for (const member of members) {
          const prior = previous.get(member.id);
          if (prior !== undefined && !used.has(prior)) {
            resolved = prior;
            break;
          }
        }
      }
      // A unit that inherited a prior key can already hold this unit's base key; React then keeps a stale
      // duplicate row on screen, so fall back to a suffixed key that no other unit in this pass uses.
      if (used.has(resolved)) resolved = baseKey;
      for (let suffix = 1; used.has(resolved); suffix += 1) resolved = `${baseKey}~${suffix}`;
      used.add(resolved);
      for (const member of members) nextMap.set(member.id, resolved);
      return resolved;
    });
    mountedKeyByMember.current = nextMap;
    return keys;
  }, [units]);
  const unitKey = useCallback((index: number): string => unitKeys[index] ?? String(index), [unitKeys]);
  // This component opts out of compiler memoization because the virtualizer is mutable.
  // oxlint-disable-next-line react/incompatible-library
  const virtualizer = useVirtualizer({
    count: units.length,
    getScrollElement: () => scroller.current,
    estimateSize: () => 80,
    overscan: 8,
    scrollMargin,
    getItemKey: unitKey,
    initialRect: { width: 0, height: 800 },
    initialMeasurementsCache: canPersistScroll ? sizeCache.get(store) : undefined,
    scrollToFn: (offset, options, instance) => {
      const element = instance.scrollElement;
      if (!element) return;
      const before = element.scrollTop;
      // Only suppress the resulting scroll event when the reader was already pinned to the live tail;
      // item measurements triggered by scrolling away from the bottom must still reach onScroll.
      const wasAtBottom =
        following.current &&
        before + element.clientHeight >= Math.min(lastHeight.current, element.scrollHeight) - PINNED_THRESHOLD_PX;
      element.scrollTo?.({ top: offset + (options.adjustments ?? 0), behavior: options.behavior });
      const after = element.scrollTop;
      if (wasAtBottom && Math.abs(after - before) >= 1) {
        pendingProgrammaticScrollTop.current = after;
      }
    },
  });
  // Snapshot on unmount only, under the store shown then: a store switch keeps this instance, and by its cleanup
  // the virtualizer already measures the next session.
  const sizesFor = useRef<{ store: object; cache: WeakMap<object, VirtualItem[]> } | null>(null);
  useLayoutEffect(() => {
    sizesFor.current = canPersistScroll && visibleEntries.length > 0 ? { store, cache: sizeCache } : null;
  });
  useLayoutEffect(
    () => () => {
      if (sizesFor.current !== null) sizesFor.current.cache.set(sizesFor.current.store, virtualizer.takeSnapshot());
    },
    [virtualizer],
  );
  // Rows start at the 80px estimate and grow once measured. The layout effect
  // watches this so a measured row is followed like a new one.
  const totalSize = virtualizer.getTotalSize();
  // The transcript's height as of the last entry. Whether to follow the newest
  // line is decided against this rather than against a scroll event, because
  // an event fires after the fact and a fast run can grow the transcript
  // before the browser has reported the reader's scroll.
  const lastHeight = useRef(0);
  const lastClientHeight = useRef(0);
  const lastScroller = useRef<HTMLDivElement | null>(null);
  const lastLayoutEntries = useRef(visibleEntries);
  const wasStreamed = useRef(streamed);
  const following = useRef(true);
  const pendingProgrammaticScrollTop = useRef<number | null>(null);
  // This viewport's own read position: the newest entry it has shown at its tail. Another
  // viewport on the same session keeps its own, so catching up here clears nothing elsewhere.
  const [lastSeenEntryId, setLastSeenEntryId] = useState<string | null>(null);
  const [position, setPosition] = useState<'tail' | 'near' | 'away'>('tail');
  const newestEntryId = visibleEntries.at(-1)?.id ?? null;
  const newestRef = useRef(newestEntryId);
  newestRef.current = newestEntryId;
  const setUnread = (_unread: false): void => {
    setLastSeenEntryId(newestRef.current);
    setPosition('tail');
  };
  const newerActivityWhileDetached = useNewerActivityWhileDetached(pagedHistoryKey);
  const entryIds = useMemo(() => visibleEntries.map((entry) => entry.id), [visibleEntries]);
  const catchUp = compact
    ? ({ kind: 'live' } as const)
    : transcriptCatchUp({
        entryIds,
        lastSeenEntryId,
        following: position === 'tail',
        hasNewerHistory,
        newerActivityWhileDetached,
        streaming: sessionStreaming,
        distanceFromBottom: position === 'away' ? 2 : 0,
        viewportHeight: 1,
      });
  const firstUnreadEntryId = catchUp.kind === 'unread' ? catchUp.firstUnreadEntryId : null;
  // Where the reader sat before a window was prepended.
  // Restoring against this is what keeps the reader's place: prepending grows
  // the scroll height above them, and the browser would otherwise leave the
  // viewport where it was and the content would appear to jump.
  const anchor = useRef<{
    key: string;
    entryId: string | null;
    fallbackEntryIds: string[];
    offset: number;
    settling: boolean;
    /** The first visible inner row and its top against the scroller, so a prepend restores to the pixel. */
    anchorKey: string | null;
    anchorTop: number;
    passes: number;
  } | null>(null);
  const topEdgeArmed = useRef(true);
  const lastScrollTop = useRef(0);
  const touchY = useRef<number | null>(null);
  const autoFills = useRef(0);
  // The first entry's key. A window prepended above the reader changes it, and
  // nothing else does: an entry arriving at the bottom, or the streaming one
  // growing, leaves the top of the transcript alone. That is the difference
  // between holding the reader's place and refusing to follow a live run.
  const firstId = useRef<string | null>(null);
  const wasLoadingOlder = useRef(false);

  const atBottom = (element: HTMLDivElement, height: number): boolean =>
    element.scrollTop + element.clientHeight >= height - PINNED_THRESHOLD_PX;

  const writeScrollTop = (element: HTMLDivElement, target: number): void => {
    const before = element.scrollTop;
    element.scrollTop = target;
    const after = element.scrollTop;
    lastScrollTop.current = after;
    if (Math.abs(after - before) >= 1) {
      pendingProgrammaticScrollTop.current = after;
    }
  };

  const anchorNode = (element: HTMLElement, key: string): HTMLElement | null => {
    for (const node of element.querySelectorAll<HTMLElement>('[data-anchor-key]')) {
      if (node.dataset.anchorKey === key) return node;
    }
    return null;
  };

  const followLatest = (): void => {
    const element = scroller.current;
    if (!element || !following.current) return;
    writeScrollTop(element, Math.max(0, element.scrollHeight - element.clientHeight));
    if (canPersistScroll && !hasNewerHistory) scrollCache.set(store, null);
    setUnread(false);
  };

  const jumpToLatest = (): void => {
    cancelTranscriptNavigation();
    anchor.current = null;
    following.current = true;
    setUnread(false);
    if (canPersistScroll) scrollCache.set(store, null);
    if (!requestLatestHistory(historyKey)) followLatest();
  };

  const captureAnchor = (): void => {
    const element = scroller.current;
    if (!element) return;
    const virtualItems = virtualizer.getVirtualItems();
    const item = virtualItems.find(
      (candidate) => candidate.end > element.scrollTop && candidate.start <= element.scrollTop + element.clientHeight,
    );
    // Jumping straight into the top edge can fire onScroll before the virtualizer flushes its visible range.
    // Anchor the first loaded unit so the prepend still restores the reader to the top of the prior window.
    let index = item?.index ?? -1;
    let key = item ? String(item.key) : '';
    let offset = item ? element.scrollTop - item.start : 0;
    if (index < 0) {
      if (element.scrollTop > PAGE_BACK_THRESHOLD_PX || units.length === 0) return;
      index = 0;
      key = unitKey(0);
      offset = element.scrollTop;
    }
    const unitMembers = (target: (typeof units)[number] | undefined): readonly TimelineEntry[] =>
      target?.kind === 'turn'
        ? target.sequence
        : target?.kind === 'group'
          ? target.entries
          : target
            ? [target.entry]
            : [];
    const members = unitMembers(units[index]);
    const entryId = members[0]?.id ?? null;
    const fallbackEntryIds: string[] = [];
    for (let i = 1; i < members.length; i++) fallbackEntryIds.push(members[i]!.id);
    const nextUnitMembers = unitMembers(units[index + 1]);
    if (nextUnitMembers[0]) fallbackEntryIds.push(nextUnitMembers[0].id);
    // The first inner row on screen, by its own box: a turn that grows above the reader moves this row, not the unit.
    let anchorKey: string | null = null;
    let anchorTop = 0;
    if (item) {
      const box = element.getBoundingClientRect();
      for (const node of element.querySelectorAll<HTMLElement>('[data-anchor-key]')) {
        const rect = node.getBoundingClientRect();
        if (rect.bottom > box.top && rect.top < box.bottom && node.dataset.anchorKey) {
          anchorKey = node.dataset.anchorKey;
          anchorTop = rect.top - box.top;
          break;
        }
      }
    }
    anchor.current = {
      key,
      entryId,
      fallbackEntryIds,
      offset,
      settling: false,
      anchorKey,
      anchorTop,
      passes: 0,
    };
  };

  const requestOlder = (): boolean => {
    if (!canPageHistory) return false;
    const requested = requestOlderHistory(historyKey);
    if (!requested) return false;
    following.current = false;
    captureAnchor();
    return true;
  };

  /** Reaching the bottom by hand is the same as never having left it. */
  const onScroll = (): void => {
    const element = scroller.current;
    if (!element) return;
    const expected = pendingProgrammaticScrollTop.current;
    if (expected !== null) {
      pendingProgrammaticScrollTop.current = null;
      if (Math.abs(element.scrollTop - expected) <= 1) return;
    }
    const bottom = atBottom(element, element.scrollHeight);
    following.current = bottom;
    if (!isLoadingOlderHistory(canPageHistory ? historyKey : null)) anchor.current = null;
    // Moving up again, or away from the edge, is fresh intent: the top edge may page once more.
    if (element.scrollTop > PAGE_BACK_THRESHOLD_PX || element.scrollTop < lastScrollTop.current)
      topEdgeArmed.current = true;
    lastScrollTop.current = element.scrollTop;
    if (canPersistScroll) scrollCache.set(store, bottom && !hasNewerHistory ? null : element.scrollTop);
    if (bottom) setUnread(false);
    else
      setPosition(
        element.scrollHeight - element.scrollTop - element.clientHeight > element.clientHeight ? 'away' : 'near',
      );
    // A compact fold shows a fixed tail of a live thread; asking for the
    // window above it would page history nobody can read there.
    if (canPageHistory) {
      if (element.scrollTop <= PAGE_BACK_THRESHOLD_PX) {
        if (topEdgeArmed.current && requestOlder()) {
          topEdgeArmed.current = false;
        }
      } else if (bottom && requestNewerHistory(historyKey)) {
        following.current = false;
        captureAnchor();
      }
    }
  };

  /** Explicit upward intent leaves the live tail, re-arms the top edge, and at the top pages back. */
  const upwardIntent = (): void => {
    following.current = false;
    topEdgeArmed.current = true;
    const element = scroller.current;
    if (canPageHistory && hasOlderHistory && element && element.scrollTop <= PAGE_BACK_THRESHOLD_PX) {
      if (requestOlder()) topEdgeArmed.current = false;
    }
  };
  const interrupt = (): void => {
    cancelTranscriptNavigation();
    pendingProgrammaticScrollTop.current = null;
    if (!isLoadingOlderHistory(canPageHistory ? historyKey : null)) anchor.current = null;
  };

  /** Upward vertical wheel input is explicit intent to leave the live tail, and at the top it pages back. */
  const onWheel = (event: WheelEvent<HTMLDivElement>): void => {
    const vertical = Math.abs(event.deltaY) > Math.abs(event.deltaX);
    if (vertical && event.deltaY !== 0) interrupt();
    if (event.deltaY < 0 && vertical) upwardIntent();
  };

  /** Arrow Up, Page Up and Home on the transcript itself read as the same intent as an upward wheel. */
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.target !== event.currentTarget || event.altKey || event.ctrlKey || event.metaKey) return;
    if (!UPWARD_KEYS.has(event.key)) return;
    interrupt();
    upwardIntent();
  };

  /** A finger dragging down scrolls the transcript up: the touch form of the same intent. */
  const onTouchStart = (event: TouchEvent<HTMLDivElement>): void => {
    touchY.current = event.touches[0]?.clientY ?? null;
  };
  const onTouchMove = (event: TouchEvent<HTMLDivElement>): void => {
    const y = event.touches[0]?.clientY;
    if (y === undefined || touchY.current === null) return;
    if (y - touchY.current > 4) {
      interrupt();
      upwardIntent();
    }
    touchY.current = y;
  };

  const loadOlder = (): void => {
    requestOlder();
  };
  const retryOlder = (): void => {
    if (!retryHistory(historyKey, 'older')) return;
    following.current = false;
    captureAnchor();
  };
  const loadNewer = (): void => {
    if (!requestNewerHistory(historyKey)) return;
    following.current = false;
    captureAnchor();
  };
  const retryNewer = (): void => {
    if (!retryHistory(historyKey, 'newer')) return;
    following.current = false;
    captureAnchor();
  };

  // A different fold starts at the bottom of its transcript. The unread badge
  // is cleared during render so the new fold never paints the old fold's badge;
  // the scroll bookkeeping stays in the layout effect, where refs belong.
  const [shownStore, setShownStore] = useState(store);
  if (shownStore !== store) {
    setShownStore(store);
    setLastSeenEntryId(null);
    setPosition('tail');
  }
  useLayoutEffect(() => {
    lastHeight.current = 0;
    lastClientHeight.current = 0;
    firstId.current = null;
    anchor.current = null;
    topEdgeArmed.current = true;
    lastScrollTop.current = 0;
    autoFills.current = 0;
    following.current = true;
    wasStreamed.current = streamed;
    pendingProgrammaticScrollTop.current = null;
  }, [store, dense]);

  useLayoutEffect(() => {
    const element = scroller.current;
    if (!element) {
      lastScroller.current = null;
      return;
    }
    const scrollerChanged = lastScroller.current !== element;
    const becameStreamed = !wasStreamed.current && streamed;
    wasStreamed.current = streamed;
    if (scrollerChanged || becameStreamed) {
      lastScroller.current = element;
      lastHeight.current = 0;
      lastClientHeight.current = 0;
      if (becameStreamed) {
        firstId.current = null;
        anchor.current = null;
      }
      pendingProgrammaticScrollTop.current = null;
    }
    const entriesChanged = lastLayoutEntries.current !== visibleEntries;
    lastLayoutEntries.current = visibleEntries;
    if (firstId.current === null && visibleEntries.length > 0) {
      firstId.current = visibleEntries[0]?.id ?? null;
    }
    // Registry/status regrouping can resize unchanged entries. A no-op regroup
    // must not manufacture unread activity for someone reading older content.
    if (
      !scrollerChanged &&
      !becameStreamed &&
      !entriesChanged &&
      element.scrollHeight === lastHeight.current &&
      element.clientHeight === lastClientHeight.current
    ) {
      return;
    }
    // A prepended window grew the transcript upwards; hold the reader where
    // they were by moving down by exactly what appeared above them.
    const held = anchor.current;
    const prepended =
      visibleEntries.length > 0 && firstId.current !== null && visibleEntries[0]?.id !== firstId.current;
    firstId.current = visibleEntries[0]?.id ?? null;
    if (held !== null && (prepended || held.settling)) {
      const added = Math.max(0, element.scrollHeight - lastHeight.current);
      // A prepend shorter than a viewport leaves the reader at the edge; keep it armed so the next upward move pages.
      const rearm = (targetTop: number): void => {
        if (prepended && added < element.clientHeight) topEdgeArmed.current = true;
        else if (targetTop <= PAGE_BACK_THRESHOLD_PX) topEdgeArmed.current = false;
      };
      const node = held.anchorKey === null ? null : anchorNode(element, held.anchorKey);
      if (node !== null) {
        const drift = (): number =>
          node.getBoundingClientRect().top - element.getBoundingClientRect().top - held.anchorTop;
        const delta = drift();
        const targetTop = Math.max(0, element.scrollTop + delta);
        rearm(targetTop);
        if (Math.abs(delta) > 1) writeScrollTop(element, targetTop);
        const passes = held.passes + 1;
        // Rows above may still be measuring; a few bounded passes re-align until the row sits still.
        anchor.current =
          Math.abs(drift()) <= 1 || passes >= MAX_ANCHOR_SETTLE_PASSES ? null : { ...held, passes, settling: true };
        lastHeight.current = element.scrollHeight;
        lastClientHeight.current = element.clientHeight;
        return;
      }
      let index = units.findIndex((_unit, position) => unitKey(position) === held.key);
      if (index < 0 && held.entryId !== null) {
        index = units.findIndex((unit) => unitHasEntry(unit, held.entryId!));
      }
      if (index < 0) {
        for (const fallbackId of held.fallbackEntryIds) {
          index = units.findIndex((unit) => unitHasEntry(unit, fallbackId));
          if (index >= 0) break;
        }
      }
      if (index >= 0) {
        const mountedItem = virtualizer.getVirtualItems().find((candidate) => candidate.index === index);
        const offset = mountedItem?.start ?? virtualizer.getOffsetForIndex(index, 'start')?.[0];
        if (offset !== undefined) {
          const targetTop = Math.max(0, offset + held.offset);
          rearm(targetTop);
          if (Math.abs(element.scrollTop - targetTop) > 1) {
            writeScrollTop(element, targetTop);
          }
          if (mountedItem !== undefined && Math.abs(element.scrollTop - targetTop) <= 1) {
            anchor.current = null;
          } else {
            anchor.current = { ...held, key: unitKey(index), settling: true };
          }
        } else {
          anchor.current = null;
        }
      } else {
        anchor.current = null;
        if (prepended) {
          const targetTop = element.scrollTop + added;
          rearm(targetTop);
          writeScrollTop(element, targetTop);
        }
      }
      lastHeight.current = element.scrollHeight;
      lastClientHeight.current = element.clientHeight;
      return;
    }
    // The first layout and later streaming growth pin directly to the live tail.
    // Repeated easing fights the changing target and makes token streaming jitter.
    if (lastHeight.current === 0) {
      const saved = canPersistScroll ? scrollCache.get(store) : null;
      writeScrollTop(element, saved ?? Math.max(0, element.scrollHeight - element.clientHeight));
      lastHeight.current = element.scrollHeight;
      lastClientHeight.current = element.clientHeight;
      const shouldFollow = saved === undefined || saved === null;
      following.current = shouldFollow;
      if (shouldFollow && canPersistScroll && !hasNewerHistory) scrollCache.set(store, null);
      setUnread(false);
      return;
    }
    // Measuring a row the estimate got wrong grows the transcript with nothing
    // new in it. A reader following the live tail stays pinned, and nobody else
    // is re-pinned or told there is new activity.
    if (!entriesChanged) {
      lastHeight.current = element.scrollHeight;
      lastClientHeight.current = element.clientHeight;
      if (following.current) {
        followLatest();
      }
      return;
    }
    lastHeight.current = element.scrollHeight;
    lastClientHeight.current = element.clientHeight;
    if (following.current) {
      setUnread(false);
      followLatest();
      return;
    }
    // New entries landed while this viewport was off the tail: it is no longer caught up.
    setPosition((current) => (current === 'tail' ? 'near' : current));
  }, [
    units,
    visibleEntries,
    virtualizer,
    unitKey,
    totalSize,
    dense,
    scrollMargin,
    backgroundWorkActive,
    hook,
    streamed,
  ]);

  // A transcript too short to scroll cannot reach its top edge by hand, so it pages itself, a bounded few per cycle.
  useLayoutEffect(() => {
    const element = scroller.current;
    if (!element || element.clientHeight <= 0) return;
    if (element.scrollHeight > element.clientHeight + PAGE_BACK_THRESHOLD_PX) {
      autoFills.current = 0;
      return;
    }
    if (!canPageHistory || !hasOlderHistory || loadingOlderHistory || olderError || offline) return;
    if (autoFills.current >= MAX_AUTO_FILL_PAGES) return;
    // A reader on the live tail stays there: the page lands above and the layout keeps following.
    const requested = following.current ? requestOlderHistory(historyKey) : requestOlder();
    if (requested) autoFills.current += 1;
  });

  const hasScroller = visibleEntries.length > 0 || showLoadEarlier;
  useLayoutEffect(() => {
    const element = scroller.current;
    if (!element || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      if (element.scrollHeight === lastHeight.current && element.clientHeight === lastClientHeight.current) return;
      // A hidden surface (a frozen Desktop window) measures 0; on its return, re-measure the rows the hidden
      // layout collapsed (which re-syncs the saved sizes) and put the reader back where they left off.
      const unhidden = lastClientHeight.current === 0 && lastHeight.current !== 0 && element.clientHeight > 0;
      if (unhidden) {
        virtualizer.measure();
        const saved = canPersistScroll ? scrollCache.get(store) : null;
        if (!following.current && typeof saved === 'number') writeScrollTop(element, saved);
      }
      lastHeight.current = element.scrollHeight;
      lastClientHeight.current = element.clientHeight;
      if (following.current) {
        followLatest();
      }
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [hasScroller, showLoadEarlier, store, dense, canPersistScroll, hasNewerHistory]);

  useLayoutEffect(() => {
    if (wasLoadingOlder.current && !loadingOlderHistory && !anchor.current?.settling) anchor.current = null;
    wasLoadingOlder.current = loadingOlderHistory;
  }, [loadingOlderHistory]);

  const previousNoticeAuthCtaIds = useRef<ReadonlySet<string>>(new Set());
  const noticeAuthCtaIds = useMemo(() => {
    const ids = new Set<string>();
    for (let i = 0; i < visibleEntries.length; i++) {
      const item = visibleEntries[i];
      if (item && item.kind === 'notice' && shouldShowNoticeAuthCta(visibleEntries, i)) {
        ids.add(item.id);
      }
    }
    const previous = previousNoticeAuthCtaIds.current;
    if (previous.size === ids.size && [...ids].every((id) => previous.has(id))) {
      return previous;
    }
    previousNoticeAuthCtaIds.current = ids;
    return ids;
  }, [visibleEntries]);

  const activeReader = useStore(sessionsStore, (state) => state.activeId === sessionId);
  const cancelTranscriptNavigation = useTranscriptNavigation({
    sessionId:
      activeReader && !surface && canPageHistory && !childThread && historyKey === sessionId ? sessionId : null,
    authGeneration: slotProps.authGeneration,
    scroller,
    units,
    retained,
    hasOlder: hasOlderHistory,
    loadingOlder: loadingOlderHistory,
    page: () => requestOlderHistory(historyKey),
    pause: () => {
      following.current = false;
      anchor.current = null;
      topEdgeArmed.current = false;
    },
    scroll: (index) => virtualizer.scrollToIndex(index, { align: 'center' }),
    fallback: () => slotProps.openDockFace?.('activity'),
  });
  // Rows that have ever been the first loaded row keep their sender header, so prepending an older page never
  // shrinks the row the reader is anchored on. The set only grows for this transcript's life.
  const boundaryRows = useRef<Set<string>>(new Set());
  const firstVisibleId = visibleEntries[0]?.id;
  if (firstVisibleId !== undefined) boundaryRows.current.add(firstVisibleId);
  const previousHeaderless = useRef<ReadonlySet<string>>(new Set());
  const headerless = useMemo(() => {
    const shown = senderHeaders(visibleEntries, boundaryRows.current);
    const ids = new Set(visibleEntries.filter((_, index) => shown[index] === false).map((entry) => entry.id));
    // An unchanged set keeps its object, so a streaming delta does not re-render every turn.
    const previous = previousHeaderless.current;
    if (previous.size === ids.size && [...ids].every((id) => previous.has(id))) return previous;
    previousHeaderless.current = ids;
    return ids;
  }, [visibleEntries]);
  const room = useRoom(childThread || surface || historyKey !== sessionId ? null : sessionId);
  const team = useTeamSession(sessionId, room);
  const viewerId = room
    ? participantSubject(room.actorId)
    : viewer?.hostId === (splitHostId(sessionId ?? '')?.hostId ?? 'local')
      ? viewer.userId
      : undefined;
  const unattributed = childThread || team || !!viewer;
  const approvalPending = useStore(
    sessionsStore,
    (state) => room?.state === 'off' && (state.byId[room.sessionId]?.summary.pendingApprovalCount ?? 0) > 0,
  );
  const journal = room?.events.length && !hasNewerHistory ? <PeopleJournal key={room.actorId} room={room} /> : null;
  const renderEntry = useCallback<TranscriptTurnRenderProps['renderEntry']>(
    (entry, options) => (
      <Entry
        key={entry.id}
        entry={entry}
        onFileLink={onFileLink}
        pluginActions={pluginActions}
        sessionId={sessionId}
        sessionIdentity={sessionIdentity}
        profilePageId={profilePageId}
        sessionStreaming={sessionStreaming}
        runtimeActionsDisabled={runtimeActionsDisabled}
        canInteract={canInteract}
        slotProps={slotProps}
        toolStatuses={toolStatuses}
        compact={compact || dense}
        unattributed={unattributed}
        viewerId={team || viewer ? viewerId : undefined}
        showThinking={showThinking}
        suppressOutputs={options?.suppressOutputs}
        stacked={dense}
        showAuthCta={entry.kind === 'notice' && noticeAuthCtaIds.has(entry.id)}
        showHeader={!headerless.has(entry.id)}
      />
    ),
    [
      headerless,
      canInteract,
      unattributed,
      viewerId,
      team,
      viewer,
      compact,
      dense,
      noticeAuthCtaIds,
      onFileLink,
      pluginActions,
      profilePageId,
      runtimeActionsDisabled,
      sessionId,
      sessionIdentity,
      sessionStreaming,
      showThinking,
      slotProps,
      toolStatuses,
    ],
  );
  const focus = useStore(messageFocus);
  const landing =
    activeReader &&
    !surface &&
    !childThread &&
    canPageHistory &&
    sessionId &&
    historyKey === sessionId &&
    focus?.sessionId === sessionId ? (
      <MessageLanding key={focus.eventId} target={focus} entries={entries} />
    ) : null;
  const switchNotice =
    sessionId && !surface && !childThread && !hasNewerHistory && (liveChange || mismatch) ? (
      <div className={dense ? 'min-w-0' : 'ml-[var(--po-avatar-indent,3rem)] min-w-0'}>
        <SessionRecovery sessionId={sessionId} change={change} notice={liveChange} />
      </div>
    ) : null;
  if (visibleEntries.length === 0) {
    if (loadingHistory) {
      return (
        <div ref={viewport} className="relative flex min-h-0 flex-1 flex-col">
          <LoadingState
            data-testid={testId}
            className="min-h-0 flex-1"
            label={t('webDashboard.session.loadingConversation', 'Loading conversation')}
          />
        </div>
      );
    }
    if (pagingOlder && olderView !== null) {
      return (
        <div ref={viewport} className="relative flex min-h-0 flex-1 flex-col">
          <div
            ref={scroller}
            onScroll={onScroll}
            onWheel={onWheel}
            onKeyDown={onKeyDown}
            onTouchStart={onTouchStart}
            onTouchMove={onTouchMove}
            data-testid={testId}
            data-scroll-restoration-id={`po-transcript-${historyKey ?? sessionId ?? 'none'}`}
            className={cn(
              dense
                ? '@container flex-1 overflow-y-auto px-2.5 py-2'
                : '@container flex-1 overflow-y-auto px-2 py-4 sm:py-5',
              dense && 'overflow-x-hidden',
              scrollerClassName,
            )}
          >
            <div ref={loadEarlierRef}>
              <HistoryEdge direction="older" view={olderView} onLoad={loadOlder} onRetry={retryOlder} />
            </div>
            {notice}
            {landing}
            {switchNotice}
          </div>
        </div>
      );
    }
    return (
      <div ref={viewport} className="relative flex min-h-0 flex-1 flex-col overflow-y-auto">
        {journal ?? empty}
        {landing}
        {switchNotice}
        {notice}
      </div>
    );
  }

  return (
    <ImageRefScope value={historyKey ?? null}>
      {landing}
      <TimelineLayoutContext.Provider value={dense ? DENSE_LAYOUT : MAIN_LAYOUT}>
        <div ref={viewport} className="relative flex min-h-0 flex-1 flex-col">
          <div
            ref={scroller}
            onScroll={onScroll}
            onWheel={onWheel}
            onKeyDown={onKeyDown}
            onTouchStart={onTouchStart}
            onTouchMove={onTouchMove}
            data-testid={testId}
            data-scroll-restoration-id={`po-transcript-${historyKey ?? sessionId ?? 'none'}`}
            className={cn(
              compact || dense
                ? '@container flex-1 overflow-y-auto px-2.5 py-2'
                : '@container flex-1 overflow-y-auto px-2 py-4 sm:py-5',
              // A narrow column never scrolls sideways; wide blocks such as code scroll inside themselves.
              dense && 'overflow-x-hidden',
              scrollerClassName,
            )}
          >
            {olderView !== null ? (
              <div ref={loadEarlierRef}>
                <HistoryEdge direction="older" view={olderView} onLoad={loadOlder} onRetry={retryOlder} />
              </div>
            ) : cachedMargin > 0 ? (
              <div aria-hidden="true" style={{ height: cachedMargin }} />
            ) : null}
            <div style={{ height: totalSize, position: 'relative', width: '100%' }}>
              {virtualizer.getVirtualItems().map((row) => {
                const unit = units[row.index]!;
                return (
                  <div
                    key={row.key}
                    data-index={row.index}
                    ref={virtualizer.measureElement}
                    style={{
                      position: 'absolute',
                      top: 0,
                      left: 0,
                      width: '100%',
                      transform: `translateY(${row.start - scrollMargin}px)`,
                      paddingBottom: compact || dense ? 8 : 20,
                    }}
                  >
                    {firstUnreadEntryId !== null && unitHasEntry(unit, firstUnreadEntryId) ? (
                      <div
                        role="separator"
                        data-testid="timeline-new-divider"
                        className="mb-3 flex items-center gap-3 text-xs font-medium text-po-green"
                      >
                        <span aria-hidden className="h-px flex-1 bg-po-edge-green" />
                        {t('webDashboard.session.catchUp.divider', 'New messages')}
                        <span aria-hidden className="h-px flex-1 bg-po-edge-green" />
                      </div>
                    ) : null}
                    {unit.kind === 'turn' ? (
                      Turn ? (
                        <TurnRow
                          Turn={Turn}
                          retained={retained}
                          turn={unit}
                          sessionId={sessionId}
                          slotProps={slotProps}
                          statuses={toolStatuses}
                          renderEntry={renderEntry}
                          dense={dense}
                        />
                      ) : null
                    ) : unit.kind === 'group' ? (
                      <ToolGroupRow
                        name={unit.name}
                        entries={unit.entries}
                        slotProps={slotProps}
                        statuses={toolStatuses}
                      />
                    ) : (
                      renderEntry(unit.entry)
                    )}
                    {row.index === units.length - 1 ? switchNotice : null}
                  </div>
                );
              })}
            </div>
            {journal}
            {!hasNewerHistory && approvalPending ? (
              <p role="status" className="rounded-xl border border-po-border bg-po-blue/10 p-4 text-sm text-po-text">
                {t(
                  'webDashboard.session.approvalHeld',
                  'Assistant is off. Decisions are saved. Approved work waits until the assistant is back on.',
                )}
              </p>
            ) : null}
            {newerView !== null ? (
              <HistoryEdge direction="newer" view={newerView} onLoad={loadNewer} onRetry={retryNewer} />
            ) : null}
            {notice}
          </div>
          <div aria-live="polite" className="contents">
            {catchUp.kind === 'live' ? null : catchUp.kind === 'away' ? (
              <Button
                variant="subtle"
                size="sm"
                data-testid="timeline-jump"
                data-catch-up="away"
                onClick={jumpToLatest}
                className="absolute right-3 bottom-3 border border-po-border shadow-lg [@media(pointer:coarse)]:min-h-11"
              >
                <ChevronDownIcon aria-hidden className="h-3 w-3" />
                {t('webDashboard.session.catchUp.jump', 'Jump to latest')}
              </Button>
            ) : (
              <Button
                variant="subtle"
                size="sm"
                data-testid="timeline-jump"
                data-catch-up={catchUp.kind}
                onClick={jumpToLatest}
                className={cn(
                  'absolute bottom-3 left-1/2 -translate-x-1/2 border shadow-lg animate-po-rise motion-reduce:animate-none [@media(pointer:coarse)]:min-h-11',
                  catchUpIsFresh(catchUp) ? 'border-po-edge-green bg-po-tint-green text-po-hi' : 'border-po-border',
                )}
              >
                <ChevronDownIcon aria-hidden className="h-3 w-3" />
                {catchUp.kind === 'unread'
                  ? catchUp.count === 1
                    ? t('webDashboard.session.catchUp.oneNew', '1 new message')
                    : t('webDashboard.session.catchUp.manyNew', '{n} new messages', { n: catchUp.count })
                  : catchUp.kind === 'streaming'
                    ? t('webDashboard.session.catchUp.working', 'Po is working · Jump to latest')
                    : catchUp.newerActivity
                      ? t('webDashboard.session.catchUp.detachedNew', 'New messages · Jump to latest')
                      : t('webDashboard.session.catchUp.detached', 'Viewing earlier history · Jump to latest')}
              </Button>
            )}
          </div>
        </div>
      </TimelineLayoutContext.Provider>
    </ImageRefScope>
  );
}

/** The focused session's conversation, with saved history readable before wake. */
export function Timeline({
  showHistoryLoading = false,
  viewer,
  insertStarter,
  replyPortrait,
  renderTurn,
  showThinking,
  scrollerClassName,
  dense,
  empty,
}: {
  showHistoryLoading?: boolean;
  renderTurn?: ComponentType<TranscriptTurnRenderProps>;
  showThinking?: boolean;
  scrollerClassName?: string;
  /** Compact type and spacing for a narrow column such as the dock; see `Transcript`. */
  dense?: boolean;
  viewer?: TimelineViewer;
  insertStarter?: (text: string) => void;
  replyPortrait?: ReplyPortrait;
  /**
   * A template's own empty conversation for an attached session. Dormant, read-only and
   * first-session states keep the shared ones, and a person's emptyStateRegion fill still wraps it.
   */
  empty?: (context: { ask: (text: string) => void; workspaceFree: boolean }) => ReactNode;
} = {}) {
  useRenderTrace('Timeline');
  const t = useT();
  const activeId = useStore(sessionsStore, (state) => state.activeId);
  const canInteract = useStore(
    sessionsStore,
    (state) => state.activeId !== null && state.byId[state.activeId]?.canInteract === true,
  );
  const dormant = useStore(
    sessionsStore,
    (state) => state.activeId !== null && state.byId[state.activeId]?.summary.dormant === true,
  );
  const idle = useStore(
    sessionsStore,
    (state) => state.activeId !== null && state.byId[state.activeId]?.summary.phase === 'idle',
  );
  const settled = useActiveSession((state) => state.settled);
  // Only worth saying once the agent has stopped: while it is still running the
  // transcript already shows the work, and the notice would just be noise. The
  // server's flag counts only awaited work, never a dev server or watcher.
  const awaitingWork = useStore(
    sessionsStore,
    (state) => state.activeId !== null && state.byId[state.activeId]?.summary.backgroundWorkActive === true,
  );
  const backgroundWorkActive = idle && settled && awaitingWork;
  const workspaceId = useStore(sessionsStore, (state) =>
    state.activeId === null ? undefined : state.byId[state.activeId]?.summary.workspaceId,
  );
  const workspaceFree = useStore(
    workspacesStore,
    (state) => workspaceId !== undefined && state.byId[workspaceId]?.kind === 'session',
  );
  const ask = (text: string): void => void submitMessageWithAck(text);
  // The session onboarding opened greets the person by name with their Po's starters until the first
  // message. Turning Help mode on leaves a notice, so notices alone do not end the welcome; its badge
  // already says Help mode is on.
  const welcome = dormant || !canInteract ? undefined : firstSessionWelcomeFor(activeId);
  const conversing = useActiveSession((state) =>
    state.entries.some((entry) => entry.kind === 'user' || entry.kind === 'assistant' || entry.kind === 'initiative'),
  );
  const hasOlderHistory = useHasOlderHistory(activeId);
  const room = useRoom(activeId);
  const openingMessage = useStore(messageFocus, (state) => state?.sessionId === activeId);
  const ready = useStore(streamedSessions, (state) => activeId === null || state.has(activeId));
  const attach = useStore(sessionsStore, (state) => activeId && state.byId[activeId]?.attach);
  const hasEntries = useActiveSession((state) => state.entries.length > 0);
  const history = useHistoryEdge(activeId, 'older');
  const modelMissing = useStore(modelMissingSessions, (state) => activeId !== null && state.has(activeId));
  // A missing first page is not an empty conversation. Keep cached rows visible during resubscription.
  const loadingHistory =
    showHistoryLoading &&
    !ready &&
    !hasEntries &&
    !room?.events.length &&
    !hasOlderHistory &&
    !history.offline &&
    history.error === null &&
    (attach === 'attached' || attach === 'connecting' || attach === 'detached');
  if (modelMissing && !ready && !hasEntries && !hasOlderHistory && !room?.events.length) return <SessionModelMissing />;
  if (!loadingHistory && !openingMessage && welcome && !conversing && !hasOlderHistory && !room?.events.length)
    return (
      <Region slot={HOST_SLOTS.emptyStateRegion} sessionId={activeId}>
        <FirstSessionWelcome
          po={welcome.po}
          name={welcome.name}
          interests={welcome.interests}
          onAsk={ask}
          onInsertDraft={insertStarter}
          checklist={activeId === null ? null : <SetupChecklist key={activeId} sessionId={activeId} />}
        />
      </Region>
    );
  return (
    <ReplyPortraitContext.Provider value={replyPortrait}>
      <Transcript
        key={activeId ?? 'none'}
        reserveHistoryEdge={showHistoryLoading}
        loadingHistory={loadingHistory}
        viewer={viewer}
        store={sessionStoreFor(activeId)}
        sessionId={activeId}
        runtimeActionsDisabled={dormant}
        backgroundWorkActive={backgroundWorkActive}
        renderTurn={renderTurn}
        scrollerClassName={scrollerClassName}
        showThinking={showThinking}
        dense={dense}
        empty={
          // A person's own package may wrap or replace the empty conversation in every template.
          <Region slot={HOST_SLOTS.emptyStateRegion} sessionId={activeId}>
            {empty && canInteract && !dormant ? (
              empty({ ask: insertStarter ?? ask, workspaceFree })
            ) : (
              <EmptyState
                data-testid="timeline"
                size="page"
                icon={<MessageIcon />}
                title={t('webDashboard.session.noMessagesYet', 'No messages yet')}
                description={
                  !canInteract
                    ? undefined
                    : dormant
                      ? // The composer's stopped-session panel already offers Wake session, the view's one primary.
                        t(
                          'webDashboard.session.emptyDormant',
                          'There is no saved conversation to show yet. Wake the session below to start the agent again.',
                        )
                      : t(
                          'webDashboard.session.emptyAttached',
                          'This session is attached and waiting. Anything you send goes straight to the supervised agent.',
                        )
                }
              >
                {dormant || !canInteract ? null : (
                  <div data-testid="timeline-empty" className="mt-2 flex w-full flex-col gap-1.5">
                    {(workspaceFree ? workspaceFreeSuggestions(t) : suggestions(t)).map((suggestion, index) => (
                      <Button
                        key={suggestion}
                        variant="outline"
                        size="lg"
                        data-testid={`suggestion-${index}`}
                        onClick={() => ask(suggestion)}
                        className="h-auto justify-between bg-po-panel px-3 py-2 text-left font-normal text-po-text"
                      >
                        <span className="flex-1 truncate">{suggestion}</span>
                        <ExternalLinkIcon className="h-3 w-3 shrink-0 text-po-faint" />
                      </Button>
                    ))}
                  </div>
                )}
              </EmptyState>
            )}
          </Region>
        }
      />
    </ReplyPortraitContext.Provider>
  );
}
