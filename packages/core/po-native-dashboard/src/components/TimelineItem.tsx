import { currentLocale, useT, type OpenSettingsOptions } from '@agimon-ai/po-core/native';
import {
  AlertIcon,
  Button,
  CheckIcon,
  CodeBlock,
  fontOf,
  LinkText,
  Markdown,
  type MarkdownProps,
  MessageItem,
  MessageItemBody,
  MessageItemGroup,
  MessageItemHeader,
  SlidersIcon,
  type StatusTone,
} from '@agimon-ai/po-native-components';
import { SwipeReply } from '@agimon-ai/po-native-components/shell';
import {
  messageCards,
  type SettingsChange,
  switchHistoryCue,
  type UserImage,
  useRenderTrace,
} from '@agimon-ai/po-web-dashboard/core';
import { memo, type ReactNode, useEffect, useState } from 'react';
import { Image, Pressable, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { type MessageCardActions, MessageCardStack } from './MessageCardStack';

export interface TimelineEntry {
  entryRevision?: number;
  id: string;
  role: 'user' | 'assistant' | 'initiative' | 'intercom' | 'tool' | 'tools' | 'notice' | 'settled' | 'switch';
  text: string;
  /** Epoch milliseconds, when the journal recorded one. */
  timestamp?: number;
  /** The recorded sender snapshot, or the persona that wrote an assistant message. */
  author?: { name: string; initials: string; icon?: string };
  /** Display identity only, never proof of participation. The server authorizes the picture and name reads. */
  senderProfileId?: string;
  /** Proactive wake slot when `role` is `'initiative'`. */
  slot?: 'reminder' | 'routine' | 'self';
  /** An intercom message's intent: a plain send, an ask, or a reply closing an earlier ask. */
  intent?: 'send' | 'ask' | 'reply' | 'no_reply';
  /** The agent definition behind an intercom sender, shown as a role pill; absent when the name already is it. */
  senderRole?: string;
  /** The peer session an intercom message came from, when known, as the journal recorded it. */
  peerSessionId?: string;
  /** True when a network peer session sent an intercom message. */
  peer?: true;
  /** The computer a network peer runs on, when recorded. */
  peerHost?: string;
  /** Whom a directed message was for, shown as "to {name}". */
  recipientName?: string;
  /** A steer the server holds but the agent has not read yet: shown, but no message actions until it lands. */
  pending?: true;
  tone?: 'info' | 'error';
  /** Allowlisted reference carried from a `po-notification` entry for inline Review navigation. */
  ref?: { readonly kind: string; readonly id: string };
  /** Tool calls in the run a `settled` entry closes. */
  tools?: number;
  toolName?: string;
  payload?: unknown;
  /** Images the person attached to their message, such as a clipboard paste. */
  images?: readonly UserImage[];
  /** The consecutive tool calls a `tools` entry groups. */
  calls?: readonly TimelineEntry[];
  /** True when this turn failed due to expired provider OAuth credentials. */
  authExpired?: true;
  /** Submission ID associated with this entry when emitted by the runtime. */
  submissionId?: string;
  /** Canonical journal identity when the display id differs. */
  sourceEntryId?: string;
  /** Runtime-verified agent run, when present on the source entry. */
  turnId?: string;
  /** Server-assigned transport span when loaded from grouped transcript pages. */
  activityGroupId?: string;
  /** Durable journal sequence of the record behind this entry; keys chunks of a run whose start was not read. */
  seq?: number;
  /** 0-based place of a tool call in its run, set only when `ordinalBase` is `"start"`. */
  ordinal?: number;
  /** Whether the run start was read (`ordinal` is stable) or not (chunk keys use `seq` buckets). */
  ordinalBase?: 'start' | 'unknown';
}

export interface TimelineItemProps {
  /** Independent memo key for live rows, including rows with projected author metadata. */
  entryRevision?: number;
  entry: TimelineEntry;
  /** Session-bound authenticated loader. Returns a local/data URI, never a raw remote URL. */
  loadParticipantAvatar?: (profileId: string) => Promise<string | undefined>;
  /** Renders a tool entry with its plugin renderer; null falls back to the generic card. */
  renderTool?: (entry: TimelineEntry) => ReactNode | null;
  /** Session-bound cached display name read for a sender recorded by id alone. */
  loadParticipantName?: (profileId: string) => Promise<string | undefined>;
  /** Opens the actions for a person's or the assistant's message; absent leaves them plain text. */
  onMessageActions?: (entry: TimelineEntry) => void;
  /** Quotes a message into the composer, from a sideways swipe outside its attachment stack. */
  onQuote?: (entry: TimelineEntry) => void;
  /** True when this row continues its sender's run, so its sender header is left out. */
  continuation?: boolean;
  /** What the message's top card stack can open. */
  cardActions?: MessageCardActions;
  /** The opener for a peer session, or undefined when it is not reachable from here. */
  onOpenPeer?: (sessionId: string) => (() => void) | undefined;
  /** Routes an inline Review tap on a notice entry referencing an approval or feedback card. */
  onReviewNotice?: (ref: { kind: 'approval' | 'feedback'; id: string }) => void;
  /** True when a provider-auth-expired notice should show its Reconnect CTA (deduplicated per turn). */
  showAuthCta?: boolean;
  /** Opens Settings > Providers on this session's owning host. */
  onOpenProviders?: (options?: OpenSettingsOptions) => void;
  /** Loads the images a reply names, opens the files it links and draws its references. */
  markdown?: Pick<MarkdownProps, 'loadImage' | 'onFileLink' | 'renderReference' | 'onImagePress'>;
}

/** A sender's name: the recorded one, else the one read by profile id, else the fallback while it loads. */
function SenderName({
  name,
  profileId,
  load,
  fallback,
  style,
}: {
  name?: string;
  profileId?: string;
  load?: (profileId: string) => Promise<string | undefined>;
  fallback: string;
  style: unknown;
}) {
  const [loaded, setLoaded] = useState<{ id: string; name: string }>();
  useEffect(() => {
    if (name || !profileId || !load) return;
    let live = true;
    // A refused or missing name keeps the fallback, the same as an unnamed sender.
    void load(profileId)
      .catch(() => undefined)
      .then((value) => {
        if (live && value) setLoaded({ id: profileId, name: value });
      });
    return () => {
      live = false;
    };
  }, [name, profileId, load]);
  const shown = name || (loaded && loaded.id === profileId ? loaded.name : undefined) || fallback;
  return (
    <Text style={style as never} numberOfLines={1}>
      {shown}
    </Text>
  );
}

function Time({ timestamp }: { timestamp: number | undefined }) {
  if (timestamp === undefined) return null;
  return (
    <Text style={styles.time}>
      {new Date(timestamp).toLocaleTimeString(currentLocale(), { hour: 'numeric', minute: '2-digit' })}
    </Text>
  );
}

const COLLAPSIBLE_TOOLS = new Set(['read', 'edit', 'write', 'find', 'ls', 'grep', 'bash']);

/** A call's outcome like the cockpit's: Running, Completed or Failed; neutral before any payload. */
function callTone(entry: TimelineEntry): StatusTone {
  const run = entry.payload as { running?: boolean; isError?: boolean } | undefined;
  return run === undefined ? 'neutral' : run.running ? 'running' : run.isError ? 'error' : 'ok';
}

/** The group's status follows its final call; earlier failures stay on their own rows. */
function groupTone(calls: readonly TimelineEntry[]): StatusTone {
  const last = calls.at(-1);
  return last === undefined ? 'neutral' : callTone(last);
}

/** One tool call: its plugin renderer, else the generic card. Inside a group either becomes a row. */
const ToolCall = memo(function ToolCall({ entry, renderTool }: Pick<TimelineItemProps, 'entry' | 'renderTool'>) {
  const t = useT();
  const custom = renderTool?.(entry) ?? null;
  if (custom !== null) return custom;
  const collapsible = COLLAPSIBLE_TOOLS.has(entry.toolName ?? '');
  return (
    <MessageItem
      tone={callTone(entry)}
      expandable={collapsible}
      accessibilityLabel={
        entry.toolName === undefined
          ? t('nativeDashboard.timeline.toolCall', 'Tool call')
          : t('nativeDashboard.timeline.toolNamed', 'Tool {name}', { name: entry.toolName })
      }
    >
      {({ expanded }) => (
        <>
          <MessageItemHeader title={entry.toolName ?? t('nativeDashboard.timeline.tool', 'tool')} />
          {entry.text && (!collapsible || expanded) ? (
            <MessageItemBody>
              <CodeBlock text={entry.text} />
            </MessageItemBody>
          ) : null}
        </>
      )}
    </MessageItem>
  );
});

/** One transcript entry in the cockpit's layout, sized for a phone. */
export function TimelineItem({
  entry,
  renderTool,
  onMessageActions,
  onReviewNotice,
  showAuthCta,
  onOpenProviders,
  markdown,
  loadParticipantAvatar,
  loadParticipantName,
  onQuote,
  continuation = false,
  cardActions,
  onOpenPeer,
}: TimelineItemProps) {
  useRenderTrace('TimelineItem');
  const t = useT();
  const [failedIcon, setFailedIcon] = useState<string>();
  const [picture, setPicture] = useState<{ id: string; loader: typeof loadParticipantAvatar; uri: string }>();
  const profileId = entry.senderProfileId;
  useEffect(() => {
    if (!profileId || !loadParticipantAvatar) return;
    let live = true;
    // Refused or unavailable pictures use the same fallback as a missing picture.
    void loadParticipantAvatar(profileId)
      .catch(() => null)
      .then((uri) => {
        if (live && uri) setPicture({ id: profileId, loader: loadParticipantAvatar, uri });
      });
    return () => {
      live = false;
    };
  }, [profileId, loadParticipantAvatar]);
  const icon =
    profileId && picture && picture.id === profileId && picture.loader === loadParticipantAvatar
      ? picture.uri
      : entry.author?.icon;
  switch (entry.role) {
    case 'tool':
      return (
        <View style={styles.row}>
          <ToolCall entry={entry} renderTool={renderTool} />
        </View>
      );
    case 'tools': {
      const calls = entry.calls ?? [];
      const names = [...new Set(calls.map((call) => call.toolName ?? t('nativeDashboard.timeline.tool', 'tool')))].join(
        ', ',
      );
      return (
        <View style={styles.row}>
          <MessageItemGroup
            tone={groupTone(calls)}
            title={t('nativeDashboard.timeline.toolCalls', '{count} tool calls', { count: calls.length })}
            summary={names}
          >
            {calls.map((call) => (
              <ToolCall key={call.id} entry={call} renderTool={renderTool} />
            ))}
          </MessageItemGroup>
        </View>
      );
    }
    case 'settled':
      return (
        <View style={[styles.row, styles.settled]} accessibilityRole="text">
          <View style={styles.rule} />
          <Text style={styles.settledText}>
            {t('nativeDashboard.timeline.settled', 'Agent settled')}
            {entry.tools
              ? entry.tools === 1
                ? t('nativeDashboard.timeline.settledOneTool', ' · {count} tool', { count: entry.tools })
                : t('nativeDashboard.timeline.settledTools', ' · {count} tools', { count: entry.tools })
              : ''}
          </Text>
          <View style={styles.rule} />
        </View>
      );
    case 'switch': {
      // A completed settings switch: a quiet history line at the moment it happened, with its time.
      const change = entry.payload as Pick<SettingsChange, 'from' | 'to'> & { switchId: string };
      return (
        <View style={[styles.row, styles.notice]} accessibilityRole="text" testID="entry-switch">
          <SlidersIcon size={14} color="dim" />
          <CheckIcon size={12} color="dim" />
          <Text style={styles.switchText}>{switchHistoryCue(change, t)}</Text>
          <Time timestamp={entry.timestamp} />
        </View>
      );
    }
    case 'notice': {
      const error = entry.tone === 'error';
      const reviewRef =
        onReviewNotice && (entry.ref?.kind === 'approval' || entry.ref?.kind === 'feedback')
          ? { kind: entry.ref.kind as 'approval' | 'feedback', id: entry.ref.id }
          : undefined;
      return (
        <View style={[styles.row, styles.notice]} accessibilityRole={error ? 'alert' : 'text'}>
          <View style={styles.noticeMark(error)}>
            {error ? <AlertIcon size={14} color="red" /> : <CheckIcon size={12} color="on-selected" />}
          </View>
          <LinkText text={entry.text} style={styles.noticeText(error)} renderReference={markdown?.renderReference} />
          {showAuthCta && onOpenProviders ? (
            <Button
              variant="outline"
              size="card"
              testID="reconnect-providers-cta"
              onPress={() => onOpenProviders({ anchor: 'chat-models' })}
            >
              {t('nativeDashboard.timeline.reconnectInProviders', 'Reconnect in Providers')}
            </Button>
          ) : null}
          {reviewRef && onReviewNotice ? (
            <Button variant="outline" size="card" onPress={() => onReviewNotice(reviewRef)}>
              {t('notification.action.review', 'Review')}
            </Button>
          ) : null}
        </View>
      );
    }
    case 'user': {
      const actions = entry.pending ? undefined : onMessageActions;
      const quote = entry.pending ? undefined : onQuote;
      const longPress = actions ? () => actions(entry) : undefined;
      const built = messageCards({ kind: 'user', text: entry.text, images: [...(entry.images ?? [])] });
      const named = entry.author !== undefined || entry.senderProfileId !== undefined;
      return (
        <SwipeReply enabled={quote !== undefined} onReply={() => quote?.(entry)}>
          {(block) => (
            <Pressable
              style={[styles.row, styles.userRow, continuation && styles.continued]}
              accessibilityLabel={
                entry.author
                  ? t('nativeDashboard.timeline.said', '{name} said', { name: entry.author.name })
                  : t('nativeDashboard.timeline.youSaid', 'You said')
              }
              onLongPress={longPress}
              accessibilityActions={
                actions
                  ? [{ name: 'longpress', label: t('nativeDashboard.timeline.messageActions', 'Message actions') }]
                  : undefined
              }
              onAccessibilityAction={() => actions?.(entry)}
            >
              {named && !continuation ? (
                <View style={styles.agentHead}>
                  <SenderName
                    name={entry.author?.name}
                    profileId={entry.senderProfileId}
                    load={loadParticipantName}
                    fallback={t('nativeDashboard.timeline.participant', 'Participant')}
                    style={[styles.agentName, styles.userName]}
                  />
                  <View style={[styles.avatar, styles.humanAvatar]}>
                    {icon && icon !== failedIcon ? (
                      <Image source={{ uri: icon }} style={styles.avatarImage} onError={() => setFailedIcon(icon)} />
                    ) : (
                      <Text style={styles.humanInitials}>{entry.author?.initials ?? '\u00b7'}</Text>
                    )}
                  </View>
                </View>
              ) : null}
              {built.cards.length ? (
                <View style={styles.stack}>
                  <MessageCardStack
                    entryId={entry.id}
                    cards={built.cards}
                    images={entry.images ?? []}
                    actions={cardActions}
                    block={block}
                  />
                </View>
              ) : null}
              <View style={styles.bubble}>
                {built.text ? <Markdown text={built.text} {...markdown} onLongPress={longPress} /> : null}
                <Time timestamp={entry.timestamp} />
              </View>
            </Pressable>
          )}
        </SwipeReply>
      );
    }
    case 'initiative': {
      // Po is the brand name, the same in every language.
      const name = entry.author?.name ?? 'Po';
      const thought = entry.text.trim();
      return (
        <View
          style={[styles.row, styles.agent, continuation && styles.continued]}
          accessibilityRole="text"
          accessibilityLabel={t('nativeDashboard.timeline.initiative', '{name} checked in', { name })}
          testID="entry-initiative"
        >
          {continuation ? null : (
            <View style={styles.agentHead}>
              <View style={styles.avatar}>
                {icon && icon !== failedIcon ? (
                  <Image source={{ uri: icon }} style={styles.avatarImage} onError={() => setFailedIcon(icon)} />
                ) : (
                  // no-untranslated-jsx: ignore - Po brand initials
                  <Text style={styles.initials}>{entry.author?.initials ?? 'PO'}</Text>
                )}
              </View>
              <Text style={styles.agentName} numberOfLines={1}>
                {name}
              </Text>
              <Time timestamp={entry.timestamp} />
            </View>
          )}
          <Text style={styles.initiativeText}>
            {thought || t('nativeDashboard.timeline.initiativeDefault', 'Checked in.')}
          </Text>
        </View>
      );
    }
    case 'assistant':
    case 'intercom': {
      const intercom = entry.role === 'intercom';
      const actions = intercom || entry.pending ? undefined : onMessageActions;
      const quote = intercom || entry.pending ? undefined : onQuote;
      const longPress = actions ? () => actions(entry) : undefined;
      const built = messageCards({ kind: 'assistant', text: entry.text });
      // Po is the brand name, the same in every language.
      const name = entry.author?.name ?? 'Po';
      const openPeer = intercom && entry.peerSessionId ? onOpenPeer?.(entry.peerSessionId) : undefined;
      const pill = !intercom
        ? undefined
        : entry.senderRole ||
          (entry.peer
            ? entry.peerHost
              ? t('nativeDashboard.timeline.peerOn', 'Peer on {host}', { host: entry.peerHost })
              : t('nativeDashboard.timeline.peer', 'Peer')
            : undefined);
      return (
        <SwipeReply enabled={quote !== undefined} onReply={() => quote?.(entry)}>
          {(block) => (
            <Pressable
              style={[styles.row, styles.agent, continuation && styles.continued]}
              accessibilityLabel={t('nativeDashboard.timeline.said', '{name} said', { name })}
              onLongPress={longPress}
              accessibilityActions={
                actions
                  ? [{ name: 'longpress', label: t('nativeDashboard.timeline.messageActions', 'Message actions') }]
                  : undefined
              }
              onAccessibilityAction={() => actions?.(entry)}
            >
              {continuation ? null : (
                <View style={styles.agentHead}>
                  <View style={styles.avatar}>
                    {icon && icon !== failedIcon ? (
                      <Image source={{ uri: icon }} style={styles.avatarImage} onError={() => setFailedIcon(icon)} />
                    ) : (
                      // no-untranslated-jsx: ignore - Po brand initials
                      <Text style={styles.initials}>{entry.author?.initials ?? 'PO'}</Text>
                    )}
                  </View>
                  {openPeer ? (
                    <Text
                      style={[styles.agentName, styles.peerLink]}
                      numberOfLines={1}
                      accessibilityRole="link"
                      accessibilityHint={t('nativeDashboard.timeline.openPeer', 'Opens their session')}
                      onPress={openPeer}
                      suppressHighlighting
                    >
                      {name}
                    </Text>
                  ) : (
                    <Text style={styles.agentName} numberOfLines={1}>
                      {name}
                    </Text>
                  )}
                  {pill ? (
                    <Text style={styles.rolePill} numberOfLines={1}>
                      {pill}
                    </Text>
                  ) : null}
                  {entry.recipientName ? (
                    <Text style={styles.recipient} numberOfLines={1}>
                      {t('nativeDashboard.timeline.to', 'to {name}', { name: entry.recipientName })}
                    </Text>
                  ) : null}
                  <Time timestamp={entry.timestamp} />
                </View>
              )}
              {built.cards.length ? (
                <MessageCardStack
                  entryId={entry.id}
                  cards={built.cards}
                  images={[]}
                  actions={cardActions}
                  block={block}
                />
              ) : null}
              <Markdown text={entry.text} {...markdown} onLongPress={longPress} />
              {entry.authExpired && onOpenProviders ? (
                <View style={styles.authCtaRow}>
                  <Button
                    variant="outline"
                    size="card"
                    testID="reconnect-providers-cta"
                    onPress={() => onOpenProviders({ anchor: 'chat-models' })}
                  >
                    {t('nativeDashboard.timeline.reconnectInProviders', 'Reconnect in Providers')}
                  </Button>
                </View>
              ) : null}
            </Pressable>
          )}
        </SwipeReply>
      );
    }
  }
}

const styles = StyleSheet.create((theme) => {
  const sans = fontOf(theme.fontFamily.sans);
  const text = (size: 'xs' | 'sm' | 'base' | 'lg', color: string) => ({
    fontFamily: sans,
    fontSize: theme.fontSize[size],
    lineHeight: theme.lineHeight[size],
    color,
  });
  return {
    row: { paddingHorizontal: theme.spacing(4), paddingVertical: theme.spacing(2.5) },
    userRow: { alignItems: 'flex-end', gap: theme.spacing(1) },
    continued: { paddingTop: theme.spacing(0.5) },
    stack: { width: '82%' },
    rolePill: {
      ...text('xs', theme.colors.dim),
      paddingHorizontal: theme.spacing(1.5),
      borderRadius: theme.borderRadius.full,
      backgroundColor: theme.colors.panel,
    },
    recipient: text('xs', theme.colors.dim),
    peerLink: { color: theme.colors.green },
    humanAvatar: { backgroundColor: theme.colors.panel },
    humanInitials: { ...text('xs', theme.colors.dim), fontWeight: theme.fontWeight.semibold },
    bubble: {
      maxWidth: '82%',
      gap: theme.spacing(1),
      paddingHorizontal: theme.spacing(4),
      paddingVertical: theme.spacing(2.5),
      borderRadius: 18,
      borderBottomRightRadius: theme.borderRadius.md,
      backgroundColor: theme.colors.rail,
    },
    prose: { ...text('lg', theme.colors.text), lineHeight: theme.lineHeightRelaxed.lg },
    initiativeText: text('base', theme.colors.text),
    time: { ...text('xs', theme.colors.dim), alignSelf: 'flex-end' },
    agent: { gap: theme.spacing(2) },
    authCtaRow: { alignItems: 'flex-start', paddingTop: theme.spacing(1) },
    agentHead: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
    avatar: {
      width: 26,
      height: 26,
      borderRadius: 13,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: theme.colors['tint-green'],
    },
    avatarImage: { width: '100%', height: '100%', borderRadius: theme.borderRadius.full },
    initials: { ...text('xs', theme.colors.green), fontWeight: theme.fontWeight.semibold },
    agentName: { ...text('sm', theme.colors.hi), fontWeight: theme.fontWeight.semibold, flex: 1 },
    userName: { textAlign: 'right' },
    settled: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(3) },
    rule: { flex: 1, height: StyleSheet.hairlineWidth, backgroundColor: theme.colors.border },
    settledText: text('sm', theme.colors.dim),
    notice: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2.5) },
    noticeMark: (error: boolean) => ({
      width: 20,
      height: 20,
      borderRadius: 10,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: error ? theme.colors['tint-red'] : theme.colors.green,
    }),
    noticeText: (error: boolean) => ({ ...text('sm', error ? theme.colors.red : theme.colors.dim), flex: 1 }),
    switchText: { ...text('sm', theme.colors.dim), flex: 1 },
  };
});
