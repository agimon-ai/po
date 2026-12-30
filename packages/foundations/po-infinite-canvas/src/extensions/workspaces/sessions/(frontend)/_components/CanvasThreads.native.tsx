import { t, useT } from '@agimon-ai/po-core/native';
import {
  Badge,
  type BadgeTone,
  Button,
  CheckIcon,
  ChevronRightIcon,
  Dot,
  EmptyState,
  fontOf,
  type IconProps,
  MessageIcon,
  PlusIcon,
  SegmentedControl,
  SheetBody,
  SheetHeader,
  SheetTitle,
  SparklesIcon,
  Spinner,
  Textarea,
} from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { type ComponentType, useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import type { CanvasBoardComment, CanvasBoardCommentStatus } from '../../../../../types/canvasBoard';
import { THREAD_FILTERS, type ThreadFilter } from '../_lib/canvasView';
// Type only, so the web module never loads on the phone; both boards honour one contract.
import type { ThreadActions } from './CanvasThreads';

/**
 * Comment threads on the phone board: the Threads list and the thread sheet. Same turns and copy as the web popover;
 * rose marks the person's open threads, jade marks Po's turn and the one filled action, and a resolved thread goes quiet.
 *
 * DESIGN PATTERNS:
 * - Presentational. The board owns which thread is open, the composer text, and every edit through ThreadActions.
 *
 * AVOID:
 * - Hover or drag affordances. Everything is a 44pt tap.
 */

type ThreadStatus = CanvasBoardCommentStatus | 'draft';
type Ink = 'magenta' | 'green' | 'dim';

const LOOK: Record<ThreadStatus, { label: string; tone: BadgeTone; ink: Ink; Icon: ComponentType<IconProps> }> = {
  draft: {
    get label() {
      return t('infiniteCanvas.ui.draft', 'Draft');
    },
    tone: 'magenta',
    ink: 'magenta',
    Icon: MessageIcon,
  },
  open: {
    get label() {
      return t('infiniteCanvas.ui.open', 'Open');
    },
    tone: 'magenta',
    ink: 'magenta',
    Icon: MessageIcon,
  },
  asked: {
    get label() {
      return t('infiniteCanvas.ui.waitingOnPo', 'Waiting on Po');
    },
    tone: 'green',
    ink: 'green',
    Icon: SparklesIcon,
  },
  replied: {
    get label() {
      return t('infiniteCanvas.ui.poReplied', 'Po replied');
    },
    tone: 'green',
    ink: 'green',
    Icon: SparklesIcon,
  },
  resolved: {
    get label() {
      return t('infiniteCanvas.ui.resolved', 'Resolved');
    },
    tone: 'neutral',
    ink: 'dim',
    Icon: CheckIcon,
  },
};

const EMPTY: Record<ThreadFilter, { title: string; body: string }> = {
  active: {
    get title() {
      return t('infiniteCanvas.ui.noOpenThreads', 'No open threads');
    },
    get body() {
      return t(
        'infiniteCanvas.ui.addABoardCommentHereOrCommentOnACardFromItsDetails',
        'Add a board comment here, or comment on a card from its details.',
      );
    },
  },
  waiting: {
    get title() {
      return t('infiniteCanvas.ui.nothingWaitingOnPo', 'Nothing waiting on Po');
    },
    get body() {
      return t(
        'infiniteCanvas.ui.askPoFromAnyCommentThreadAndRepliesWillAppearHere',
        'Ask Po from any comment thread and replies will appear here.',
      );
    },
  },
  resolved: {
    get title() {
      return t('infiniteCanvas.ui.noResolvedThreads', 'No resolved threads');
    },
    get body() {
      return t(
        'infiniteCanvas.ui.resolvedThreadsStayHereSoYouCanReviewOrReopenThemLater',
        'Resolved threads stay here so you can review or reopen them later.',
      );
    },
  },
  all: {
    get title() {
      return t('infiniteCanvas.ui.noCommentsYet', 'No comments yet');
    },
    get body() {
      return t(
        'infiniteCanvas.ui.addABoardCommentHereOrCommentOnACardFromItsDetails',
        'Add a board comment here, or comment on a card from its details.',
      );
    },
  },
};

const isFilter = (value: string): value is ThreadFilter => THREAD_FILTERS.some((entry) => entry.id === value);

/** One thread as a 44pt row: its status well, where it hangs, the latest message, and its state. */
export function ThreadRow({
  comment,
  title,
  onPress,
}: {
  comment: CanvasBoardComment;
  title: string;
  onPress: () => void;
}) {
  const t = useT();
  const look = LOOK[comment.status];
  const latest = comment.messages.at(-1)?.body ?? '';
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${title}, ${look.label}. ${latest}`}
      accessibilityHint={t('infiniteCanvas.ui.opensTheThread', 'Opens the thread')}
      onPress={onPress}
      style={({ pressed }) => [styles.row, pressed && styles.pressed]}
    >
      <View style={[styles.well36, styles[`well_${look.ink}`]]}>
        {comment.status === 'asked' ? <Spinner color="green" /> : <look.Icon size={16} color={look.ink} />}
      </View>
      <View style={styles.rowText}>
        <View style={styles.titleLine}>
          <Text numberOfLines={1} style={styles.title}>
            {title}
          </Text>
          <Badge tone={look.tone} size="xs">
            {look.label}
          </Badge>
        </View>
        {latest ? (
          <Text numberOfLines={2} style={styles.dim}>
            {latest}
          </Text>
        ) : null}
      </View>
      <View style={styles.chevron}>
        <ChevronRightIcon size={14} color="faint" />
      </View>
    </Pressable>
  );
}

/** The Threads segment: filters, the one way to start a board note, and every thread that matches. */
export function ThreadsList({
  comments,
  titleOf,
  filter,
  onFilter,
  onAdd,
  onPick,
}: {
  comments: readonly CanvasBoardComment[];
  titleOf: (comment: CanvasBoardComment) => string;
  filter: ThreadFilter;
  onFilter: (filter: ThreadFilter) => void;
  /** Absent while the board cannot change. */
  onAdd?: () => void;
  onPick: (id: string) => void;
}) {
  const t = useT();
  const keep = THREAD_FILTERS.find((entry) => entry.id === filter)?.keep ?? (() => true);
  const shown = comments.filter((comment) => keep(comment.status));
  return (
    <View style={styles.list}>
      <SegmentedControl
        accessibilityLabel={t('infiniteCanvas.ui.showThreads', 'Show threads')}
        options={THREAD_FILTERS.map(({ id, label }) => ({
          value: id,
          label: label(t),
        }))}
        value={filter}
        onValueChange={(value) => isFilter(value) && onFilter(value)}
        style={styles.segment}
      />
      {onAdd ? (
        <Button variant="outline" onPress={onAdd}>
          <PlusIcon size={16} />
          {t('infiniteCanvas.ui.addBoardComment', 'Add board comment')}
        </Button>
      ) : null}
      {shown.length > 0 ? (
        shown.map((comment) => (
          <ThreadRow key={comment.id} comment={comment} title={titleOf(comment)} onPress={() => onPick(comment.id)} />
        ))
      ) : (
        <EmptyState title={EMPTY[filter].title} description={EMPTY[filter].body} />
      )}
    </View>
  );
}

export interface ThreadSheetProps {
  /** Absent for a draft the person has not saved yet. */
  comment?: CanvasBoardComment;
  title: string;
  /** Why the thread cannot change right now. */
  locked?: 'conflict' | 'stopped' | 'readonly';
  sending?: boolean;
  error?: string;
  /** The composer text, kept by the board so closing the sheet loses nothing typed. */
  body: string;
  onBody: (body: string) => void;
  actions: ThreadActions;
}

/** One thread's conversation and the actions that fit its turn, at most one of them filled jade. */
export function ThreadSheetBody({
  comment,
  title,
  locked,
  sending = false,
  error,
  body,
  onBody,
  actions,
}: ThreadSheetProps) {
  const t = useT();
  const status: ThreadStatus = comment?.status ?? 'draft';
  const look = LOOK[status];
  const messages = comment?.messages ?? [];
  const [noting, setNoting] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const text = body.trim();
  const editable = locked === undefined;
  const latestPo = status === 'replied' ? messages.map((message) => message.author).lastIndexOf('po') : -1;
  const composing =
    editable && (status === 'draft' || status === 'open' || status === 'replied' || (status === 'asked' && noting));
  const canAsk = editable && !sending && (status === 'open' || text !== '');
  const detached = comment?.anchor.kind === 'point' ? comment.anchor.detachedFrom : undefined;

  const finish = () => {
    onBody('');
    setNoting(false);
  };
  const on = {
    save: () => {
      actions.save(text);
      finish();
    },
    note: () => {
      actions.note(text);
      finish();
    },
    ask: async () => {
      if (await actions.ask(text)) finish();
    },
  };
  const askButton = (variant: 'primary' | 'outline') => (
    <Button variant={variant} disabled={!canAsk} loading={sending} loadingLabel="Sending" onPress={() => void on.ask()}>
      {sending ? t('infiniteCanvas.ui.sending', 'Sending') : t('infiniteCanvas.ui.askPo', 'Ask Po')}
    </Button>
  );

  const footer = () => {
    if (!editable) return null;
    if (status === 'draft')
      return (
        <View style={styles.footer}>
          <Button variant="ghost" onPress={actions.discard}>
            {t('infiniteCanvas.ui.cancel', 'Cancel')}
          </Button>
          <View style={styles.pair}>
            <Button variant="outline" disabled={!text} onPress={on.save}>
              {t('infiniteCanvas.ui.save', 'Save')}
            </Button>
            {askButton('primary')}
          </View>
        </View>
      );
    if (status === 'open')
      return (
        <View style={styles.footer}>
          <Button variant="ghost" onPress={actions.resolve}>
            {t('infiniteCanvas.ui.resolve', 'Resolve')}
          </Button>
          <View style={styles.pair}>
            <Button variant="outline" disabled={!text} onPress={on.save}>
              {t('infiniteCanvas.ui.addReply', 'Add reply')}
            </Button>
            {askButton('primary')}
          </View>
        </View>
      );
    if (status === 'asked')
      return (
        <View style={styles.footer}>
          <Button variant="ghost" onPress={actions.resolve}>
            {t('infiniteCanvas.ui.resolve', 'Resolve')}
          </Button>
          {noting ? (
            <View style={styles.pair}>
              <Button variant="ghost" onPress={() => setNoting(false)}>
                {t('infiniteCanvas.ui.cancel', 'Cancel')}
              </Button>
              <Button variant="outline" disabled={!text} onPress={on.note}>
                {t('infiniteCanvas.ui.addNote', 'Add note')}
              </Button>
            </View>
          ) : (
            <Button variant="outline" onPress={() => setNoting(true)}>
              {t('infiniteCanvas.ui.addNote', 'Add note')}
            </Button>
          )}
        </View>
      );
    if (status === 'replied')
      return (
        <View style={styles.stack}>
          <Button variant="primary" onPress={actions.resolve}>
            <CheckIcon size={16} />
            {t('infiniteCanvas.ui.resolve', 'Resolve')}
          </Button>
          <View style={styles.footer}>
            <Button variant="ghost" disabled={!text} onPress={on.save}>
              {t('infiniteCanvas.ui.addReply', 'Add reply')}
            </Button>
            {askButton('outline')}
          </View>
        </View>
      );
    if (confirming)
      return (
        <View style={styles.footer}>
          <Text style={styles.text}>{t('infiniteCanvas.ui.deleteThisThread', 'Delete this thread?')}</Text>
          <View style={styles.pair}>
            <Button variant="ghost" onPress={() => setConfirming(false)}>
              {t('infiniteCanvas.ui.cancel', 'Cancel')}
            </Button>
            <Button variant="danger-outline" onPress={actions.remove}>
              {t('infiniteCanvas.ui.delete', 'Delete')}
            </Button>
          </View>
        </View>
      );
    return (
      <View style={styles.footer}>
        <Button variant="ghost" onPress={() => setConfirming(true)}>
          {t('infiniteCanvas.ui.delete', 'Delete')}
        </Button>
        <Button variant="outline" onPress={actions.reopen}>
          {t('infiniteCanvas.ui.reopen', 'Reopen')}
        </Button>
      </View>
    );
  };

  return (
    <>
      <SheetHeader closeLabel="Close thread">
        <View style={styles.head}>
          <SheetTitle style={styles.headTitle}>{title}</SheetTitle>
          <Badge tone={look.tone} size="xs">
            {look.label}
          </Badge>
        </View>
      </SheetHeader>
      <SheetBody style={styles.body}>
        {detached ? (
          <Text style={styles.dim}>
            {t('infiniteCanvas.ui.detachedFromValue1Removed', 'Detached from {value1} (removed)', { value1: detached })}
          </Text>
        ) : null}
        {messages.map((message, index) => (
          <View key={`${message.createdAt}-${index}`} style={styles.message}>
            {message.author === 'po' ? (
              <View style={styles.author}>
                <Dot tone="green" />
                {/* no-untranslated-jsx: ignore - Po is the product name. */}
                <Text style={[styles.authorName, styles.po]}>Po</Text>
              </View>
            ) : (
              <Text style={styles.authorName}>{t('infiniteCanvas.ui.you', 'You')}</Text>
            )}
            <Text style={[styles.text, index === latestPo && styles.latestPo]}>{message.body}</Text>
          </View>
        ))}
        {status === 'asked' ? (
          <View style={styles.waiting} accessibilityLiveRegion="polite">
            <Spinner color="green" />
            <Text style={styles.stripText}>
              {t(
                'infiniteCanvas.ui.waitingOnPoRepliesAppearHereWhenReady',
                'Waiting on Po. Replies appear here when ready.',
              )}
            </Text>
          </View>
        ) : null}
        {locked === 'conflict' || locked === 'stopped' ? (
          <Text style={[styles.stripText, styles.conflict]}>
            {t('infiniteCanvas.ui.reloadTheBoardBeforeUpdatingComments', 'Reload the board before updating comments.')}
          </Text>
        ) : null}
        {locked === 'readonly' ? (
          <Text style={styles.dim}>
            {t(
              'infiniteCanvas.ui.thisBoardIsReadOnlyCommentsCannotBeEditedHere',
              'This board is read-only. Comments cannot be edited here.',
            )}
          </Text>
        ) : null}
        {error ? (
          <Text accessibilityRole="alert" style={[styles.stripText, styles.failure]}>
            {error}
          </Text>
        ) : null}
        {composing ? (
          <View style={styles.field}>
            <Textarea
              rows={3}
              maxLength={2000}
              accessibilityLabel={
                status === 'draft'
                  ? t('infiniteCanvas.ui.newComment', 'New comment')
                  : status === 'asked'
                    ? t('infiniteCanvas.ui.noteForPo', 'Note for Po')
                    : t('infiniteCanvas.ui.reply', 'Reply')
              }
              placeholder={
                status === 'draft'
                  ? t('infiniteCanvas.ui.addACommentOrAskPo', 'Add a comment or ask Po...')
                  : t('infiniteCanvas.ui.replyOrAskPo', 'Reply or ask Po...')
              }
              value={body}
              onChangeText={onBody}
              variant="bare"
              style={styles.fieldInput}
            />
          </View>
        ) : null}
        {footer()}
      </SheetBody>
    </>
  );
}

const styles = StyleSheet.create((theme: PoNativeTheme) => {
  const sans = fontOf(theme.fontFamily.sans);
  const body = { fontFamily: sans, fontSize: theme.fontSize.base, lineHeight: theme.lineHeight.base };
  const small = { fontFamily: sans, fontSize: theme.fontSize.sm, lineHeight: theme.lineHeight.sm };
  const strip = {
    padding: theme.spacing(3),
    borderWidth: 1,
    borderRadius: theme.borderRadius.md,
    overflow: 'hidden',
  } as const;
  return {
    list: { gap: theme.spacing(3) },
    segment: { minHeight: 44 },
    row: {
      minHeight: 44,
      flexDirection: 'row',
      alignItems: 'flex-start',
      gap: theme.spacing(3),
      padding: theme.spacing(3),
      borderWidth: 1,
      borderRadius: theme.borderRadius.lg,
      borderColor: theme.colors.border,
      backgroundColor: theme.colors.panel,
    },
    pressed: { opacity: 0.85 },
    well36: { width: 36, height: 36, borderRadius: 18, alignItems: 'center', justifyContent: 'center' },
    well_magenta: { backgroundColor: theme.colors['tint-magenta'] },
    well_green: { backgroundColor: theme.colors['tint-green'] },
    well_dim: { backgroundColor: theme.colors.deep },
    rowText: { flex: 1, minWidth: 0, gap: theme.spacing(1) },
    titleLine: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
    title: { ...body, flexShrink: 1, color: theme.colors.hi, fontWeight: theme.fontWeight.semibold },
    chevron: { alignSelf: 'center' },
    dim: { ...small, color: theme.colors.dim },
    text: { ...body, color: theme.colors.text },
    head: { flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
    headTitle: { flexShrink: 1 },
    body: { gap: theme.spacing(4) },
    message: { gap: theme.spacing(1) },
    author: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(1.5) },
    authorName: { ...small, color: theme.colors.hi, fontWeight: theme.fontWeight.semibold },
    po: { color: theme.colors.green },
    latestPo: { borderLeftWidth: 2, borderLeftColor: theme.colors.green, paddingLeft: theme.spacing(2.5) },
    waiting: {
      ...strip,
      flexDirection: 'row',
      alignItems: 'center',
      gap: theme.spacing(2),
      borderColor: theme.colors['edge-green'],
      backgroundColor: theme.colors['tint-green'],
    },
    stripText: { ...small, flexShrink: 1, color: theme.colors.hi },
    conflict: { ...strip, borderColor: theme.colors.magenta, backgroundColor: theme.colors['tint-magenta'] },
    failure: { ...strip, borderColor: theme.colors['edge-red'], backgroundColor: theme.colors['tint-red'] },
    /** The shared field draws its border from a variant the sheet input can drop, so the well is restated here. */
    field: {
      width: '100%',
      borderWidth: 1,
      borderRadius: theme.borderRadius.md,
      borderColor: theme.colors.border,
      backgroundColor: theme.colors.deep,
      paddingHorizontal: theme.spacing(3),
      paddingVertical: theme.spacing(2),
    },
    fieldInput: { width: '100%' },
    footer: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: theme.spacing(2) },
    pair: { flexDirection: 'row', gap: theme.spacing(2) },
    stack: { gap: theme.spacing(3) },
  };
});
