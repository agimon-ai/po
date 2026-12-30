import { useT } from '@agimon-ai/po-core/native';
import {
  MessageItemContext,
  MessageItemGroupContext,
  type MessageItemState,
} from '@agimon-ai/po-native-components/shell';
import type { NativeColorToken } from '@agimon-ai/po-theme';
import { type ReactNode, useContext, useMemo } from 'react';
import { Pressable, type StyleProp, Text, type TextProps, View, type ViewProps, type ViewStyle } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { AlertIcon, CheckIcon, ChevronDownIcon, ChevronRightIcon, WrenchIcon } from '../icons/icons';
import { fontOf } from '../lib/fonts';
import { STATUS_COLORS } from '../lib/tone';
import { useControllable } from '../lib/useControllable';
import { wrapText } from '../lib/wrapText';
import { Button } from './Button';
import { Spinner } from './Spinner';
import { STATUS_EDGE, StatusBadge, type StatusTone } from './StatusBadge';

/** Tones whose outcome reads as an icon alone; the rest keep their worded badge. */
const ICON_TONES: ReadonlySet<StatusTone> = new Set<StatusTone>(['running', 'ok', 'error']);

/*
 * The message item: the timeline card a tool call, a run or a notice sits in.
 * The item owns its outcome tone and its expand state; the header, body and
 * status parts read both from it, so a card composes the parts and never
 * threads `expanded` by hand. The header is one Pressable that expands the
 * item, the native stand-in for the web's small chevron button.
 */

const MIN_ROW_HEIGHT = 44;
const LEAD_CHIP = 36;
const ROW_EDGE_WIDTH = 2;

export type { MessageItemState } from '@agimon-ai/po-native-components/shell';

/** The enclosing item's state, for a part that lives deeper than the item's render prop. */
export function useMessageItem(): MessageItemState {
  return useContext(MessageItemContext);
}

/** The tone a tool call's item wears: running while the tool runs, then its outcome. */
export function toolTone(state: { running: boolean; isError: boolean }): StatusTone {
  return state.running ? 'running' : state.isError ? 'error' : 'ok';
}

/** The badge text a tone reads as when the header is not told otherwise; empty hides the badge. */
export const STATUS_LABEL: Readonly<Record<StatusTone, string>> = {
  neutral: '',
  running: 'Running',
  ok: 'Completed',
  error: 'Failed',
  info: 'Info',
  accent: 'Note',
};

type Translate = ReturnType<typeof useT>;

/** STATUS_LABEL in the reader's language. */
function statusLabel(tone: StatusTone, t: Translate): string {
  switch (tone) {
    case 'running':
      return t('nativeComponents.messageItem.status.running', 'Running');
    case 'ok':
      return t('nativeComponents.messageItem.status.ok', 'Completed');
    case 'error':
      return t('nativeComponents.messageItem.status.error', 'Failed');
    case 'info':
      return t('nativeComponents.messageItem.status.info', 'Info');
    case 'accent':
      return t('nativeComponents.messageItem.status.accent', 'Note');
    default:
      return STATUS_LABEL[tone];
  }
}

/** The glyph a tone reads as in a status line. */
export const STATUS_GLYPH: Readonly<Record<StatusTone, string>> = {
  neutral: '\u2026',
  running: '\u25d0',
  ok: '\u2713',
  error: '\u2717',
  info: '\u25cf',
  accent: '\u25cf',
};

/** A settled OK is the calm default and keeps the soft border; only work in flight or a failure colours the edge. */
function cardEdge(tone: StatusTone): NativeColorToken {
  return tone === 'ok' ? 'border-soft' : STATUS_EDGE[tone];
}

/** As a row, a settled or neutral item keeps a quiet edge. */
function rowEdge(tone: StatusTone): NativeColorToken | undefined {
  return tone === 'ok' || tone === 'neutral' ? undefined : STATUS_EDGE[tone];
}

export interface MessageItemProps extends Omit<ViewProps, 'children' | 'style'> {
  tone?: StatusTone;
  /** Whether the header offers the expand toggle. A toggle that reveals nothing reads as broken, so the card decides. */
  expandable?: boolean;
  defaultExpanded?: boolean;
  /** Controlled mode; pair with onExpandedChange. Omit it and the item keeps its own state. */
  expanded?: boolean;
  onExpandedChange?: (expanded: boolean) => void;
  /** Plain content, or a function of the item's state for a card that picks its lines by `expanded`. */
  children?: ReactNode | ((state: MessageItemState) => ReactNode);
  style?: StyleProp<ViewStyle>;
}

export function MessageItem({
  tone = 'neutral',
  expandable = false,
  defaultExpanded = false,
  expanded,
  onExpandedChange,
  children,
  style,
  ...props
}: MessageItemProps) {
  const [current, setExpanded] = useControllable(expanded, defaultExpanded, onExpandedChange);
  const group = useContext(MessageItemGroupContext);
  const state: MessageItemState = { tone, expandable, expanded: current, toggle: () => setExpanded(!current) };
  return (
    <MessageItemContext.Provider value={state}>
      <View
        style={[group === null ? styles.cardEdge(cardEdge(tone)) : styles.rowEdge(rowEdge(tone)), style]}
        {...props}
      >
        {typeof children === 'function' ? children(state) : children}
      </View>
    </MessageItemContext.Provider>
  );
}

/** The line beside the title; a bare string stays on one line and truncates, as the web's `truncate`. */
function Summary({ children }: { children?: ReactNode }) {
  return (
    <View style={styles.summary}>
      {typeof children === 'string' ? (
        <Text numberOfLines={1} style={styles.summaryText}>
          {children}
        </Text>
      ) : (
        wrapText(children, styles.summaryText)
      )}
    </View>
  );
}

/** The card's lead: the tool chip, the "Tool call" caption, then the name and its summary on one line. */
function ToolCallLead({
  title,
  caption: captionProp,
  children,
}: {
  title: ReactNode;
  caption?: string | null;
  children?: ReactNode;
}) {
  const t = useT();
  const caption = captionProp === undefined ? t('nativeComponents.messageItem.toolCall', 'Tool call') : captionProp;
  return (
    <>
      <View accessible={false} style={styles.chip}>
        <WrenchIcon size={16} />
      </View>
      <View style={styles.lead}>
        {caption === null ? null : <Text style={styles.caption}>{caption}</Text>}
        <View style={styles.titleLine}>
          {wrapText(title, styles.title)}
          <Summary>{children}</Summary>
        </View>
      </View>
    </>
  );
}

/** A row's lead inside a group: the name and its summary, no chip or caption, since the group header carries them. */
function RowLead({ title, children }: { title: ReactNode; children?: ReactNode }) {
  return (
    <View style={[styles.lead, styles.titleLine]}>
      {wrapText(title, styles.title)}
      <Summary>{children}</Summary>
    </View>
  );
}

/** The outcome: an icon for running, done and failed, announced by its label; a worded badge for other tones. */
function Outcome({ tone, children }: { tone: StatusTone; children: ReactNode }) {
  const t = useT();
  const ink = STATUS_COLORS[tone].ink;
  if (ICON_TONES.has(tone)) {
    return (
      <View
        accessible
        accessibilityRole="image"
        accessibilityLabel={typeof children === 'string' ? children : statusLabel(tone, t)}
        style={styles.outcomeIcon}
      >
        {tone === 'running' ? <Spinner color={ink} /> : null}
        {tone === 'ok' ? <CheckIcon size={14} color={ink} /> : null}
        {tone === 'error' ? <AlertIcon size={14} color={ink} /> : null}
      </View>
    );
  }
  return (
    <StatusBadge tone={tone} size="md" style={styles.outcome}>
      {children}
    </StatusBadge>
  );
}

export interface MessageItemGroupProps extends Omit<ViewProps, 'children' | 'style'> {
  tone?: StatusTone;
  /** The bold label at the left of the group header, such as "7 tool calls". */
  title: ReactNode;
  /** The line beside it, such as which tools the group holds. */
  summary?: ReactNode;
  /** The outcome's label; defaults to the tone's label, null hides the outcome. */
  badge?: ReactNode | null;
  children?: ReactNode;
  style?: StyleProp<ViewStyle>;
}

/**
 * One frame around a run of items that belong together. It stays open: each
 * item inside becomes a row with its own name, outcome and expand, no card of
 * its own, and its tone an edge down its left side.
 */
export function MessageItemGroup({
  tone = 'neutral',
  title,
  summary,
  badge,
  children,
  style,
  ...props
}: MessageItemGroupProps) {
  const t = useT();
  const label = badge === undefined ? statusLabel(tone, t) : badge;
  // A stable value, so a group re-render does not re-render every memoised row's item.
  const group = useMemo(() => ({ tone }), [tone]);
  return (
    <MessageItem tone={tone} style={style} {...props}>
      <View style={styles.header}>
        <ToolCallLead title={title} caption={null}>
          {summary}
        </ToolCallLead>
        {label !== null && label !== '' ? <Outcome tone={tone}>{label}</Outcome> : null}
      </View>
      <MessageItemGroupContext.Provider value={group}>
        <View>{children}</View>
      </MessageItemGroupContext.Provider>
    </MessageItem>
  );
}

export interface MessageItemHeaderProps extends Omit<ViewProps, 'children' | 'style'> {
  /** The bold label at the left: the tool name. */
  title: ReactNode;
  /** The badge text; defaults to the tone's label, null hides the badge. */
  badge?: ReactNode | null;
  /** The summary beside the title; it gets the remaining width. */
  children?: ReactNode;
  style?: StyleProp<ViewStyle>;
}

/**
 * The title row: label, summary, the tone's outcome and, when the item is
 * expandable, a chevron; the whole row is the toggle. A row inside a group
 * keeps its name but drops the chip and caption the group header carries.
 */
export function MessageItemHeader({ title, badge, children, style, ...props }: MessageItemHeaderProps) {
  const { tone, expandable, expanded, toggle } = useMessageItem();
  const group = useContext(MessageItemGroupContext);
  const t = useT();
  const label = badge === undefined ? statusLabel(tone, t) : badge;
  const content = (
    <>
      {group === null ? (
        <ToolCallLead title={title}>{children}</ToolCallLead>
      ) : (
        <RowLead title={title}>{children}</RowLead>
      )}
      {label !== null && label !== '' ? <Outcome tone={tone}>{label}</Outcome> : null}
      {expandable ? expanded ? <ChevronDownIcon size={16} /> : <ChevronRightIcon size={16} /> : null}
    </>
  );
  if (!expandable) {
    return (
      <View style={[styles.header, style]} {...props}>
        {content}
      </View>
    );
  }
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ expanded }}
      accessibilityHint={
        expanded
          ? t('nativeComponents.messageItem.collapseHint', 'collapse')
          : t('nativeComponents.messageItem.expandHint', 'expand')
      }
      onPress={toggle}
      style={({ pressed }) => [styles.header, pressed && styles.headerPressed, style]}
      {...props}
    >
      {content}
    </Pressable>
  );
}

export interface MessageItemPartProps extends Omit<ViewProps, 'children' | 'style'> {
  children?: ReactNode;
  style?: StyleProp<ViewStyle>;
}

/** The body under the header, on the card's own surface. */
export function MessageItemBody({ children, style, ...props }: MessageItemPartProps) {
  return (
    <View style={[styles.body, style]} {...props}>
      {wrapText(children, styles.bodyText)}
    </View>
  );
}

export interface MessageItemStatusProps extends Omit<TextProps, 'children'> {
  tone?: StatusTone;
  /** Replaces the tone's glyph. */
  glyph?: string;
  /** Renders as a button that expands the item: the "N more line(s)" hint. */
  expands?: boolean;
  children?: ReactNode;
  /** Applied to the row; with `expands`, to the button. */
  containerStyle?: StyleProp<ViewStyle>;
}

/** The one-line status under a body: `running`, `failed`, `done`, or the hint that more is hidden. */
export function MessageItemStatus({
  tone = 'neutral',
  glyph,
  expands = false,
  children,
  containerStyle,
  style,
  ...props
}: MessageItemStatusProps) {
  const { expanded, toggle } = useMessageItem();
  const line = (
    <Text style={[styles.status, style]} {...props}>
      <Text style={styles.glyph(tone)}>{glyph ?? STATUS_GLYPH[tone]}</Text> {children}
    </Text>
  );
  if (expands) {
    return (
      <Button
        variant="ghost"
        size="xs"
        accessibilityState={{ expanded }}
        onPress={toggle}
        style={[styles.more, containerStyle]}
      >
        {line}
      </Button>
    );
  }
  return <View style={containerStyle}>{line}</View>;
}

const styles = StyleSheet.create((theme) => ({
  cardEdge: (token: NativeColorToken) => ({
    overflow: 'hidden',
    borderRadius: theme.borderRadius.lg,
    borderWidth: 1,
    borderColor: theme.colors[token],
  }),
  // A row's top rule is the group's separator; its left edge carries the tone.
  rowEdge: (token: NativeColorToken | undefined) => ({
    overflow: 'hidden',
    borderTopWidth: 1,
    borderTopColor: theme.colors['border-soft'],
    borderLeftWidth: ROW_EDGE_WIDTH,
    borderLeftColor: token === undefined ? 'transparent' : theme.colors[token],
  }),
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(3),
    minHeight: MIN_ROW_HEIGHT,
    paddingHorizontal: theme.spacing(4),
    paddingVertical: theme.spacing(3),
  },
  headerPressed: { backgroundColor: theme.colors.panel },
  chip: {
    alignItems: 'center',
    justifyContent: 'center',
    width: LEAD_CHIP,
    height: LEAD_CHIP,
    flexShrink: 0,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.rail,
  },
  lead: { flex: 1, minWidth: 0 },
  caption: {
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  },
  titleLine: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2), minWidth: 0 },
  title: {
    flexShrink: 0,
    color: theme.colors.hi,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    fontWeight: theme.fontWeight.semibold,
  },
  summary: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2), minWidth: 0 },
  summaryText: {
    flexShrink: 1,
    color: theme.colors.faint,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
  },
  outcome: { gap: theme.spacing(1) },
  outcomeIcon: { alignItems: 'center', justifyContent: 'center', width: 20, height: 20, flexShrink: 0 },
  body: {
    gap: theme.spacing(1),
    borderTopWidth: 1,
    borderTopColor: theme.colors['border-soft'],
    paddingHorizontal: theme.spacing(4),
    paddingVertical: theme.spacing(3),
  },
  bodyText: {
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
  },
  status: {
    color: theme.colors.faint,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  },
  glyph: (tone: StatusTone) => ({ color: theme.colors[STATUS_COLORS[tone].ink] }),
  more: { alignSelf: 'flex-start', minHeight: 44, justifyContent: 'center' },
}));
