import { useT } from '@agimon-ai/po-core/native';
import type { ToolMessageRenderProps } from '@agimon-ai/po-core/native';
import {
  AgentAvatar,
  Badge,
  Dot,
  fontOf,
  MessageItem,
  MessageItemBody,
  MessageItemHeader,
  MessageItemStatus,
  toolTone,
} from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import type { ReactNode } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import {
  COLLAPSED_RESULT_ROWS,
  intercomCallSummary,
  intercomListView,
  intercomOutcome,
  intercomSender,
  shapeResult,
  teamActionLabel,
} from '../_lib/toolText';

/** How the outgoing bubble settled, as a quiet line beneath it. An answer is its own bubble instead. */
const OUTCOME_LINE = (t: (key: string, fallback: string) => string) =>
  ({
    delivered: { tone: 'neutral', glyph: '\u2713', text: t('team.ui.delivered', 'Delivered') },
    queued: {
      tone: 'running',
      glyph: undefined,
      text: t('team.ui.queuedNotYetConfirmed', 'Queued, not yet confirmed'),
    },
    replied: { tone: 'neutral', glyph: '\u2713', text: t('team.ui.replied', 'Replied') },
  }) as const;

/** The chip beside the sender: what kind of message this session's agent sent. */
const ACTION_CHIP = (t: (key: string, fallback: string) => string): Readonly<Record<string, string>> => ({
  ask: t('team.ui.asked', 'Asked'),
  send: t('team.ui.message', 'Message'),
  reply: t('team.ui.reply', 'Reply'),
});

/** An agent's side of the thread: avatar, name, role when known, an optional chip, then the bubble. */
function AgentTurn({
  name,
  role,
  chip,
  state,
  testID,
  children,
}: {
  name: string;
  role?: string;
  chip?: ReactNode;
  state?: 'running';
  testID: string;
  children: ReactNode;
}) {
  return (
    <View testID={testID} style={styles.agentTurn}>
      <AgentAvatar name={name} size="sm" state={state} />
      <View style={styles.agentColumn}>
        <View style={styles.speakerRow}>
          <Text numberOfLines={1} style={[styles.small, styles.speaker, styles.agentName]}>
            {name}
          </Text>
          {role ? (
            <Text numberOfLines={1} style={[styles.small, styles.dim, styles.role]}>
              {role}
            </Text>
          ) : null}
          {chip}
        </View>
        {children}
      </View>
    </View>
  );
}

/**
 * The intercom tool's timeline item on native, drawn as a chat thread between
 * agents: this session's agent sends on the right, named with its avatar once the
 * tool reports it, with a quiet delivery tick; the recipient sits on the left with
 * its avatar and name, replying while the ask waits and answering in a rail bubble
 * once it has. Actions with no message (members, pending) show the result text. A
 * failure shows only its reason, in red.
 */
export function IntercomToolMessage({ args, result, output, running, isError }: ToolMessageRenderProps) {
  const t = useT();
  const summary = intercomCallSummary(args, result?.details);
  const listView = running || isError ? null : intercomListView(result?.details, t);
  const hiddenRows = listView ? Math.max(0, listView.rows.length - COLLAPSED_RESULT_ROWS) : 0;
  const collapsed = shapeResult(output, { expanded: false, isPartial: running, isError });
  const outcome =
    running || isError ? { outcome: 'none' as const, who: '', reply: '' } : intercomOutcome(result?.details);
  const line = outcome.outcome === 'none' || outcome.outcome === 'answered' ? null : OUTCOME_LINE(t)[outcome.outcome];
  const message = typeof args.message === 'string' ? args.message.trim() : '';
  const recipient = summary.action === 'reply' ? outcome.who || summary.target : summary.target;
  const sender = intercomSender(result?.details);
  const chip = ACTION_CHIP(t)[summary.action];
  return (
    <MessageItem tone={toolTone({ running, isError })} expandable={listView ? hiddenRows > 0 : collapsed.hidden > 0}>
      {({ expanded }) => {
        const shaped = expanded ? shapeResult(output, { expanded: true, isPartial: running, isError }) : collapsed;
        const rows = listView ? (expanded ? listView.rows : listView.rows.slice(0, COLLAPSED_RESULT_ROWS)) : [];
        return (
          <>
            {/* no-untranslated-jsx: ignore - tool identifier */}
            <MessageItemHeader title="intercom">
              <View testID="tool-call-intercom" style={styles.summary}>
                <Text numberOfLines={1} style={[styles.sans, styles.action]}>
                  {teamActionLabel(summary.action, t)}
                </Text>
                {recipient ? (
                  <Text numberOfLines={1} style={[styles.sans, styles.recipient]}>
                    → {recipient}
                  </Text>
                ) : null}
              </View>
            </MessageItemHeader>
            <MessageItemBody testID="tool-result-intercom" style={styles.body}>
              {isError ? (
                <Text selectable accessibilityRole="alert" style={[styles.sans, styles.error]}>
                  {shaped.lines.join('\n')}
                </Text>
              ) : (
                <>
                  {message ? (
                    <View testID="intercom-outgoing" style={styles.outgoing}>
                      <View style={styles.speakerRow}>
                        {/* Intercom asks go to agents, never the person, so the chip stays neutral. */}
                        {chip ? (
                          <Badge tone="neutral" size="xs">
                            {chip}
                          </Badge>
                        ) : null}
                        {/* The sending agent, never "You": intercom is agents talking to agents. */}
                        {sender ? (
                          <>
                            <AgentAvatar name={sender} size="sm" />
                            <Text numberOfLines={1} style={[styles.small, styles.speaker]}>
                              {sender}
                            </Text>
                          </>
                        ) : null}
                      </View>
                      <Text selectable style={[styles.sans, styles.bubble, styles.outgoingBubble]}>
                        {message}
                      </Text>
                      {line ? (
                        <MessageItemStatus tone={line.tone} glyph={line.glyph}>
                          {line.text}
                        </MessageItemStatus>
                      ) : null}
                      {running && summary.action !== 'ask' ? (
                        <MessageItemStatus tone="running">{t('team.ui.sendingAlt', 'Sending')}</MessageItemStatus>
                      ) : null}
                    </View>
                  ) : null}
                  {running && message && summary.action === 'ask' ? (
                    <AgentTurn
                      testID="intercom-replying"
                      name={recipient || 'reply'}
                      state="running"
                      chip={<Text style={[styles.small, styles.dim]}>{t('team.ui.isReplying', 'is replying')}</Text>}
                    >
                      <View
                        accessibilityLabel={t('team.ui.recipientReplying', '{name} is replying', {
                          name: recipient || t('team.ui.theRecipient', 'The recipient'),
                        })}
                        style={[styles.bubble, styles.incomingBubble, styles.typing]}
                      >
                        <Dot tone="muted" size="md" pulse />
                        <Dot tone="muted" size="md" pulse />
                        <Dot tone="muted" size="md" pulse />
                      </View>
                    </AgentTurn>
                  ) : null}
                  {outcome.outcome === 'answered' ? (
                    <AgentTurn
                      testID="intercom-incoming"
                      name={outcome.who}
                      chip={
                        <Badge tone="green" size="xs">
                          {t('team.ui.replied', 'Replied')}
                        </Badge>
                      }
                    >
                      <Text selectable style={[styles.sans, styles.bubble, styles.incomingBubble]}>
                        {outcome.reply}
                      </Text>
                    </AgentTurn>
                  ) : null}
                  {listView && !message ? (
                    <View testID={`intercom-${listView.kind}`} style={styles.rows}>
                      {rows.map((row) => (
                        <View key={row.key} testID="tool-result-intercom-row" style={styles.listRow}>
                          <AgentAvatar name={row.label} seed={row.seed} size="sm" />
                          <View style={styles.listRowText}>
                            <Text numberOfLines={1} style={[styles.small, styles.speaker]}>
                              {row.label}
                            </Text>
                            {row.detail ? (
                              <Text numberOfLines={1} style={[styles.small, styles.dim]}>
                                {row.detail}
                              </Text>
                            ) : null}
                          </View>
                          {row.badge ? (
                            <Badge tone="neutral" size="xs">
                              {row.badge}
                            </Badge>
                          ) : null}
                        </View>
                      ))}
                    </View>
                  ) : null}
                  {!expanded && hiddenRows > 0 ? (
                    <MessageItemStatus expands>
                      {t('team.ui.moreCount', '{count} more', { count: hiddenRows })}
                    </MessageItemStatus>
                  ) : null}
                  {!listView && !message && shaped.lines.length > 0 ? (
                    <Text selectable numberOfLines={expanded ? undefined : 1} style={[styles.sans, styles.dim]}>
                      {shaped.lines.join('\n')}
                    </Text>
                  ) : null}
                </>
              )}
              {!listView && !expanded && shaped.hidden > 0 ? (
                <MessageItemStatus expands>
                  {t('team.ui.moreLines', '{count} more line(s)', { count: shaped.hidden })}
                </MessageItemStatus>
              ) : null}
            </MessageItemBody>
          </>
        );
      }}
    </MessageItem>
  );
}

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  summary: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2), minWidth: 0 },
  sans: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
  },
  small: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  },
  // The action is one short word and always whole; the recipient yields when the row runs out.
  action: { flexShrink: 0, color: theme.colors.hi },
  recipient: { flexShrink: 1, color: theme.colors.cyan },
  body: { gap: theme.spacing(4) },
  speakerRow: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', columnGap: theme.spacing(2), rowGap: 1 },
  speaker: { color: theme.colors.hi, fontWeight: theme.fontWeight.semibold },
  // The name stays whole up to most of the row; the role yields first.
  agentName: { flexShrink: 0, maxWidth: '70%' },
  role: { flexShrink: 1 },
  rows: { gap: theme.spacing(1.5) },
  listRow: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2.5) },
  listRowText: { flex: 1, minWidth: 0 },
  outgoing: { alignItems: 'flex-end', gap: theme.spacing(1) },
  agentTurn: { flexDirection: 'row', alignItems: 'flex-start', gap: theme.spacing(2) },
  agentColumn: { flexShrink: 1, minWidth: 0, alignItems: 'flex-start', gap: theme.spacing(1) },
  bubble: {
    maxWidth: '90%',
    borderRadius: theme.borderRadius.lg,
    paddingHorizontal: theme.spacing(3),
    paddingVertical: theme.spacing(2),
    color: theme.colors.hi,
  },
  outgoingBubble: { backgroundColor: theme.colors['tint-green'] },
  incomingBubble: { maxWidth: '100%', backgroundColor: theme.colors.rail },
  typing: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(1.5), paddingVertical: theme.spacing(3) },
  dim: { color: theme.colors.dim },
  error: { color: theme.colors.red },
}));
