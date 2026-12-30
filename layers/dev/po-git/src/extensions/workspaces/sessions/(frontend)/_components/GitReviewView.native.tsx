import { t, useT } from '@agimon-ai/po-core/native';
import {
  Button,
  EmptyState,
  Input,
  SyntaxLine,
  Textarea,
  fontOf,
  BranchIcon,
  ChevronRightIcon,
  MessageIcon,
  AlertIcon,
} from '@agimon-ai/po-native-components';
import type { ReviewComment } from '@agimon-ai/po-web-components';
import { memo, useMemo, useState } from 'react';
import { Pressable, ScrollView, Text, View } from 'react-native';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';

import type {
  GitDiffRow,
  GitReviewFileEntry,
  GitChangesPayload,
  GitReviewSummary,
  GitReviewFileDiff,
  GitSyncAction,
} from '../../../../../types/gitReview';
import type {} from '../../../../../types/unistyles.native';
import type { GitLineRange } from '../_lib/gitReviewSelection';
import { suggestedSyncAction, upstreamSummary } from '../_lib/gitReviewView';
export function Action({
  children,
  variant = 'outline',
  disabled = false,
  onPress,
}: {
  children: string;
  variant?: 'primary' | 'outline' | 'ghost' | 'danger' | 'danger-outline';
  disabled?: boolean;
  onPress?: () => void;
}) {
  const { theme } = useUnistyles();
  return (
    <Button
      onPress={onPress}
      variant={variant}
      disabled={disabled}
      style={[styles.action, variant === 'primary' && styles.primary]}
    >
      {variant === 'primary' ? (
        <Text
          style={[
            styles.primaryLabel,
            { color: theme.scheme === 'dark' ? theme.colors.rail : theme.colors['on-selected'] },
          ]}
        >
          {children}
        </Text>
      ) : (
        children
      )}
    </Button>
  );
}

export function Footer({
  count,
  discard = false,
  confirmation = false,
  onReview,
  onSend,
  onDiscard,
}: {
  count: number;
  discard?: boolean;
  confirmation?: boolean;
  onReview?: () => void;
  onSend?: () => void;
  onDiscard?: () => void;
}) {
  const t = useT();
  return (
    <View style={styles.footer}>
      {discard ? (
        <Action variant="ghost" onPress={onDiscard}>
          {t('git.ui.discard', 'Discard')}
        </Action>
      ) : (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t('git.ui.reviewQueuedComments', 'Review queued comments')}
          onPress={onReview}
          style={[styles.inline, styles.action]}
        >
          <MessageIcon size={16} color="blue" />
          <Text style={styles.dim}>
            {count === 1
              ? t('git.ui.queuedCommentCount', '{count} comment queued', { count })
              : t('git.ui.queuedCommentsCount', '{count} comments queued', { count })}
          </Text>
        </Pressable>
      )}
      <Action variant={confirmation ? 'outline' : 'primary'} disabled={count === 0} onPress={onSend}>
        {t('git.ui.sendReview', 'Send review')}
      </Action>
    </View>
  );
}

export function SyncCard({
  changes,
  busy = false,
  onSync,
}: {
  changes: GitChangesPayload['changes'];
  busy?: boolean;
  onSync?: (action: GitSyncAction) => void;
}) {
  const t = useT();
  const suggested = suggestedSyncAction(changes);
  return (
    <View style={styles.card}>
      <View style={styles.inline}>
        <BranchIcon size={18} color="dim" />
        <Text style={styles.branch}>
          {changes?.branch ??
            (changes?.rebase?.branch === undefined
              ? t('git.ui.detachedHEAD', 'Detached HEAD')
              : t('git.ui.rebasingBranch', 'Rebasing {branch}', { branch: changes.rebase.branch }))}
        </Text>
        <View style={styles.grow} />
        <Text style={styles.green}>+{changes?.added ?? 0}</Text>
        <Text style={styles.red}>-{changes?.removed ?? 0}</Text>
      </View>
      <Text style={[styles.dim, styles.mono]}>
        {changes?.base
          ? t('git.review.versus', 'vs {base}', { base: changes.base })
          : t('git.ui.uncommittedChanges', 'Uncommitted changes')}
      </Text>
      <Text style={styles.dim}>{upstreamSummary(t, changes?.upstream)}</Text>
      <View style={styles.inline}>
        {(['pull', 'push', 'rebase'] as const).map((action) => (
          <Button
            key={action}
            variant={suggested === action ? 'outline' : 'ghost'}
            style={suggested === action ? [styles.action, styles.suggested] : styles.action}
            disabled={
              busy ||
              changes?.rebase !== undefined ||
              changes?.branch === undefined ||
              (action === 'pull' ? changes.upstream === undefined : action === 'rebase' && changes.base === undefined)
            }
            onPress={() => onSync?.(action)}
          >
            {action === 'pull'
              ? t('git.ui.pull', 'Pull')
              : action === 'push'
                ? t('git.ui.push', 'Push')
                : t('git.ui.rebase', 'Rebase')}
          </Button>
        ))}
      </View>
    </View>
  );
}

export function FileList({
  files,
  comments = [],
  onFile,
}: {
  files: GitReviewFileEntry[];
  comments?: ReviewComment[];
  onFile?: (path: string) => void;
}) {
  const t = useT();
  const [query, setQuery] = useState('');
  const needle = query.trim().toLowerCase();
  const shown = needle === '' ? files : files.filter((file) => file.path.toLowerCase().includes(needle));
  return (
    <View style={styles.list}>
      <Input
        testID="git-review-search"
        accessibilityLabel={t('git.ui.searchPaths', 'Search paths')}
        placeholder={t('git.ui.searchPaths', 'Search paths')}
        autoCapitalize="none"
        autoCorrect={false}
        value={query}
        onChangeText={setQuery}
      />
      <Text style={styles.section}>
        {shown.length} {t('git.ui.files', 'files')}
      </Text>
      {shown.length === 0 && needle !== '' ? (
        <EmptyState
          testID="git-review-browser-no-match"
          size="compact"
          surface="plain"
          title={t('git.ui.noPathsMatch', 'No paths match')}
          description={t('git.review.noMatchingPath', 'No changed file path contains "{query}".', {
            query: query.trim(),
          })}
          action={{ label: t('git.ui.clearFilter', 'Clear filter'), onAction: () => setQuery('') }}
        />
      ) : null}
      {shown.map((file) => (
        <Pressable
          key={file.path}
          accessibilityRole="button"
          testID={`git-review-file-${file.path}`}
          onPress={() => onFile?.(file.path)}
          style={styles.fileRow}
        >
          <Text
            style={
              file.status === 'added'
                ? styles.green
                : file.status === 'untracked'
                  ? styles.blue
                  : file.status === 'deleted' || file.status === 'conflicted'
                    ? styles.red
                    : styles.yellow
            }
          >
            {file.status[0]?.toUpperCase()}
          </Text>
          <View style={styles.grow}>
            <Text style={styles.body}>{file.path.split('/').at(-1)}</Text>
            <Text numberOfLines={1} style={[styles.dim, styles.mono]}>
              {file.path.split('/').slice(0, -1).join('/') || '.'}
            </Text>
          </View>
          {file.binary ? (
            <Text style={styles.dim}>{t('git.ui.binary', 'Binary')}</Text>
          ) : file.added === 0 && file.removed === 0 ? null : (
            <Text>
              <Text style={styles.green}>+{file.added}</Text> <Text style={styles.red}>-{file.removed}</Text>
            </Text>
          )}
          {comments.some((comment) => comment.path === file.path) ? (
            <View style={styles.inline}>
              <MessageIcon size={12} color="blue" />
              <Text style={styles.blue}>{comments.filter((comment) => comment.path === file.path).length}</Text>
            </View>
          ) : null}
          <ChevronRightIcon size={16} color="dim" />
        </Pressable>
      ))}
    </View>
  );
}

export function ConfirmSheet({
  discard = false,
  onConfirm,
  onCancel,
}: {
  discard?: boolean;
  onConfirm?: () => void;
  onCancel?: () => void;
}) {
  const t = useT();
  return (
    <View style={styles.sheet}>
      <View style={styles.handle} />
      <Text style={styles.sheetTitle}>
        {discard
          ? t('git.ui.discardReviewConfirm', 'Discard review?')
          : t('git.ui.abortRebaseConfirm', 'Abort rebase?')}
      </Text>
      <Text style={styles.dim}>
        {discard
          ? t('git.ui.yourQueuedCommentsWillBeRemoved', 'Your queued comments will be removed.')
          : t(
              'git.ui.abortDiscardsAnyConflictResolutionInProgress',
              'Abort discards any conflict resolution in progress.',
            )}
      </Text>
      <Action variant="danger" onPress={onConfirm}>
        {discard ? t('git.ui.discard', 'Discard') : t('git.ui.abortRebase', 'Abort rebase')}
      </Action>
      <Action variant="ghost" onPress={onCancel}>
        {t('git.ui.cancel', 'Cancel')}
      </Action>
    </View>
  );
}

export function RebaseCard({
  confirmation = false,
  conflicts,
  busy = false,
  onResolve,
  onAbort,
  onFile,
}: {
  confirmation?: boolean;
  conflicts: string[];
  busy?: boolean;
  onResolve?: () => void;
  onAbort?: () => void;
  /** Opens a conflicted file's diff; without it the paths are plain text. */
  onFile?: (path: string) => void;
}) {
  const t = useT();
  return (
    <View style={[styles.card, styles.caution]}>
      <View style={styles.inline}>
        <AlertIcon size={20} color="yellow" />
        <Text style={styles.section}>{t('git.ui.rebasePaused', 'Rebase paused')}</Text>
      </View>
      <Text style={styles.body}>
        {t('git.ui.resolveConflictsOrAskPoToDoItForYou', 'Resolve conflicts or ask Po to do it for you.')}
      </Text>
      {onFile ? (
        conflicts.map((path) => (
          <Pressable
            key={path}
            accessibilityRole="button"
            testID={`git-rebase-conflict-${path}`}
            onPress={() => onFile(path)}
            style={styles.conflict}
          >
            <Text style={[styles.blue, styles.mono]}>{path}</Text>
          </Pressable>
        ))
      ) : (
        <Text style={[styles.dim, styles.mono]}>{conflicts.join('\n')}</Text>
      )}
      <Action disabled={busy} onPress={onResolve} variant={confirmation ? 'outline' : 'primary'}>
        {t('git.ui.askPoToResolve', 'Ask Po to resolve')}
      </Action>
      <Action disabled={busy} onPress={onAbort} variant="danger-outline">
        {t('git.ui.abortRebase', 'Abort rebase')}
      </Action>
    </View>
  );
}

export function FileHeader({
  entry,
  index,
  total,
  onPrevious,
  onNext,
  onChanges,
}: {
  entry: GitReviewFileEntry;
  index: number;
  total: number;
  onPrevious?: () => void;
  onNext?: () => void;
  onChanges?: () => void;
}) {
  const t = useT();
  return (
    <View style={styles.content}>
      <Text style={styles.heading}>{entry.path.split('/').at(-1)}</Text>
      <Text style={[styles.dim, styles.mono]}>{entry.path.split('/').slice(0, -1).join('/') || '.'}</Text>
      <View style={styles.inline}>
        <Text style={styles.dim}>
          {entry.status[0]?.toUpperCase()}
          {entry.status.slice(1)}
        </Text>
        <Text style={styles.green}>+{entry.added}</Text>
        <Text style={styles.red}>-{entry.removed}</Text>
      </View>
      <View style={styles.navigation}>
        <Action variant="ghost" disabled={index === 0} onPress={onPrevious}>
          {t('git.ui.previous', 'Previous')}
        </Action>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t('git.ui.returnToChanges', 'Return to changes')}
          onPress={onChanges}
          style={[styles.inline, styles.action]}
        >
          <Text style={styles.dim}>
            {onChanges ? t('git.ui.changes', 'Changes · ') : ''}
            {index + 1} {t('git.ui.of', 'of')} {total}
          </Text>
        </Pressable>
        <Action variant="ghost" disabled={index === total - 1} onPress={onNext}>
          {t('git.ui.next', 'Next')}
        </Action>
      </View>
    </View>
  );
}

export const DiffRows = memo(function DiffRows({
  rows,
  comments = [],
  selection,
  onLine,
  showInlineComments = true,
  gutterDigits,
}: {
  rows: GitDiffRow[];
  comments?: ReviewComment[];
  selection?: GitLineRange;
  onLine?: (row: GitDiffRow) => void;
  showInlineComments?: boolean;
  gutterDigits?: number;
}) {
  const anchoredComments = useMemo(() => {
    const index = new Map<string, ReviewComment[]>();
    for (const comment of comments) {
      const key = `${comment.side ?? 'new'}:${comment.endLine ?? comment.startLine}`;
      const entries = index.get(key);
      if (entries) entries.push(comment);
      else index.set(key, [comment]);
    }
    return index;
  }, [comments]);
  const digits = gutterDigits ?? rows.reduce((max, row) => Math.max(max, String(row.line).length), 1);
  return (
    <View>
      {rows.map((row, i) => {
        const side = row.marker === '-' ? 'old' : 'new';
        const anchored = anchoredComments.get(`${side}:${row.line}`) ?? [];
        return (
          <View key={i}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t('git.review.selectLine', 'Select {side} line {line}', {
                side: side === 'old' ? t('git.review.oldSide', 'old') : t('git.review.newSide', 'new'),
                line: row.line,
              })}
              onPress={() => onLine?.(row)}
              style={[
                styles.diffRow,
                row.marker === '+' && styles.added,
                row.marker === '-' && styles.removed,
                selection?.side === side &&
                  row.line >= selection.startLine &&
                  row.line <= selection.endLine &&
                  styles.selection,
              ]}
            >
              <Text numberOfLines={1} style={[styles.mono, styles.gutter]}>
                {String(row.line).padStart(digits, '\u00a0')}
              </Text>
              <Text style={[styles.dim, styles.mono]}>{row.marker}</Text>
              <SyntaxLine text={row.content || ' '} style={[styles.mono, styles.code]} />
              {anchored.length ? <MessageIcon size={12} color="blue" /> : null}
            </Pressable>
            {showInlineComments &&
              anchored.map((comment) => (
                <View key={comment.id} style={styles.inlineComment}>
                  <Text style={styles.blue}>
                    {t('git.ui.queuedComment', 'Queued comment ·')} {lineLabel(comment)}
                  </Text>
                  <Text style={styles.body}>{comment.body}</Text>
                </View>
              ))}
          </View>
        );
      })}
    </View>
  );
});

function lineLabel(comment: { startLine?: number; endLine?: number }) {
  return comment.startLine === undefined
    ? t('git.ui.fileComment', 'File comment')
    : comment.endLine === comment.startLine || comment.endLine === undefined
      ? t('git.review.line', 'Line {line}', { line: comment.startLine })
      : t('git.review.lines', 'Lines {start} to {end}', { start: comment.startLine, end: comment.endLine! });
}

export function CommentSheet({
  range,
  snippet,
  value,
  onChange,
  onAdd,
  onCancel,
}: {
  range?: GitLineRange;
  snippet: string;
  value?: string;
  onChange?: (value: string) => void;
  onAdd?: () => void;
  onCancel?: () => void;
}) {
  const t = useT();
  return (
    <View style={styles.sheet}>
      <View style={styles.handle} />
      <Text style={styles.sheetTitle}>{range ? lineLabel(range) : t('git.ui.commentOnFile', 'Comment on file')}</Text>
      {snippet ? (
        <View style={styles.quote}>
          <SyntaxLine text={snippet} style={[styles.body, styles.mono]} />
        </View>
      ) : null}
      <Textarea
        accessibilityLabel={t('git.ui.whatShouldChangeHereConfirm', 'What should change here?')}
        placeholder={t('git.ui.whatShouldChangeHereConfirm', 'What should change here?')}
        rows={4}
        value={value}
        onChangeText={onChange}
      />
      <Action variant="primary" disabled={value !== undefined && value.trim() === ''} onPress={onAdd}>
        {t('git.ui.addComment', 'Add comment')}
      </Action>
      <Action variant="ghost" onPress={onCancel}>
        {t('git.ui.cancel', 'Cancel')}
      </Action>
    </View>
  );
}

export function CommentCards({ comments, onRemove }: { comments: ReviewComment[]; onRemove?: (id: string) => void }) {
  const t = useT();
  return (
    <View style={styles.content}>
      <Text style={styles.body}>
        {comments.length === 1
          ? t('git.review.readyCommentsOne', '{count} comment queued for Po, whenever you are ready.', {
              count: comments.length,
            })
          : t('git.review.readyComments', '{count} comments queued for Po, whenever you are ready.', {
              count: comments.length,
            })}
      </Text>
      {comments.map((comment) => (
        <View key={comment.id} style={styles.card}>
          <Text style={[styles.body, styles.mono]}>{comment.relPath}</Text>
          <Text style={styles.dim}>{lineLabel(comment)}</Text>
          {comment.snippet ? (
            <View style={styles.quote}>
              <SyntaxLine text={comment.snippet} style={[styles.body, styles.mono]} />
            </View>
          ) : null}
          <Text style={styles.body}>{comment.body}</Text>
          <View style={styles.remove}>
            <Action variant="ghost" onPress={() => onRemove?.(comment.id)}>
              {t('git.ui.remove', 'Remove')}
            </Action>
          </View>
        </View>
      ))}
    </View>
  );
}

export const styles = StyleSheet.create((theme) => ({
  heading: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize['2xl'],
    fontWeight: '600',
    color: theme.colors.hi,
  },
  sheetTitle: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.xl,
    fontWeight: '600',
    color: theme.colors.hi,
  },
  section: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.lg,
    fontWeight: '600',
    color: theme.colors.hi,
  },
  body: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeightRelaxed.base,
    color: theme.colors.text,
  },
  dim: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeightRelaxed.sm,
    color: theme.colors.dim,
  },
  mono: {
    fontFamily: fontOf(theme.fontFamily.mono),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeightRelaxed.sm,
  },
  branch: {
    fontFamily: fontOf(theme.fontFamily.mono),
    fontSize: theme.fontSize.lg,
    fontWeight: '600',
    color: theme.colors.hi,
  },
  green: { fontSize: theme.fontSize.sm, color: theme.colors.green },
  red: { fontSize: theme.fontSize.sm, color: theme.colors.red },
  blue: { fontFamily: fontOf(theme.fontFamily.sans), fontSize: theme.fontSize.sm, color: theme.colors.blue },
  yellow: { fontSize: theme.fontSize.sm, color: theme.colors.yellow },
  content: { padding: theme.spacing(4), gap: theme.spacing(3) },
  card: {
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: theme.borderRadius.lg,
    padding: theme.spacing(3),
    gap: theme.spacing(2),
  },
  inline: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
  grow: { flex: 1, minWidth: 0 },
  action: { minHeight: 44 },
  primary: { backgroundColor: theme.colors.green },
  primaryLabel: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    fontWeight: '600',
    color: theme.scheme === 'dark' ? theme.colors.rail : theme.colors['on-selected'],
  },
  suggested: { backgroundColor: theme.colors['tint-green'], borderColor: theme.colors['edge-green'], flex: 1 },
  list: { gap: theme.spacing(2) },
  conflict: { minHeight: 44, justifyContent: 'center' },
  fileRow: {
    minHeight: 44,
    paddingVertical: theme.spacing(2),
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(2),
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderColor: theme.colors.border,
  },
  footer: {
    minHeight: 76,
    padding: theme.spacing(4),
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: theme.spacing(2),
    borderTopWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.rail,
  },
  caution: { backgroundColor: theme.colors['tint-yellow'], borderColor: theme.colors['edge-yellow'] },
  failure: { backgroundColor: theme.colors['tint-red'], borderColor: theme.colors['edge-red'] },
  sheet: {
    padding: theme.spacing(4),
    gap: theme.spacing(3),
    borderTopWidth: 1,
    borderColor: theme.colors.border,
    borderTopLeftRadius: theme.borderRadius.lg,
    borderTopRightRadius: theme.borderRadius.lg,
    backgroundColor: theme.colors.rail,
  },
  handle: {
    height: 4,
    width: 40,
    borderRadius: theme.borderRadius.md,
    backgroundColor: theme.colors.border,
    alignSelf: 'center',
  },
  navigation: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  diffRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: theme.spacing(2),
    paddingHorizontal: theme.spacing(2),
    paddingVertical: theme.spacing(1),
    borderLeftWidth: 3,
    borderLeftColor: theme.colors.bg,
  },
  gutter: { color: theme.colors.dim, width: 'auto', minWidth: 24, flexShrink: 0, textAlign: 'right' },
  disclosure: {
    padding: theme.spacing(3),
    gap: theme.spacing(2),
    borderTopWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.bg,
  },
  code: { flex: 1, minWidth: 0, color: theme.colors.text },
  added: { backgroundColor: theme.colors['tint-green'] },
  removed: { backgroundColor: theme.colors['tint-red'] },
  selection: { borderLeftColor: theme.colors.green },
  inlineComment: {
    margin: theme.spacing(2),
    padding: theme.spacing(3),
    borderWidth: 1,
    borderColor: theme.colors['edge-blue'],
    borderRadius: theme.borderRadius.md,
    gap: theme.spacing(1),
  },
  quote: { padding: theme.spacing(2), backgroundColor: theme.colors.panel, borderRadius: theme.borderRadius.md },
  remove: { alignSelf: 'flex-end' },
}));

export interface GitReviewViewProps {
  screen: 'changes' | 'file' | 'review';
  initialVisibleRows?: number;
  activity: GitChangesPayload;
  summary?: GitReviewSummary;
  file?: GitReviewFileDiff;
  path?: string;
  comments: ReviewComment[];
  error?: string;
  /** Why the file list could not be read; the changes screen offers Retry instead of loading forever. */
  summaryError?: string;
  onRetrySummary?: () => void;
  forceRequired?: boolean;
  selection?: GitLineRange;
  onScreen: (screen: 'changes' | 'file' | 'review') => void;
  onFile: (path: string) => void;
  onLine: (row: GitDiffRow) => void;
  onSync: (action: GitSyncAction) => void;
  onForce: () => void;
  onAbort: () => void;
  onResolve: () => void;
  onDismiss: () => void;
  /** Offered when a sync failed on a dirty tree. */
  onAskToCommit?: () => void;
  /** Offered when a sync failed on credentials; absent where the host has no settings. */
  onOpenSettings?: () => void;
  onComment: () => void;
  onRemove: (id: string) => void;
  onSend: () => void;
  onDiscard: () => void;
}
const DIFF_ROW_STEP = 200;

export function GitReviewView(props: GitReviewViewProps) {
  const t = useT();
  const { screen, activity, summary, file, path, comments } = props;
  const rows = useMemo(() => file?.hunks.flatMap((hunk) => hunk.rows) ?? [], [file?.hunks]);
  const gutterDigits = useMemo(() => rows.reduce((max, row) => Math.max(max, String(row.line).length), 1), [rows]);
  const fileComments = useMemo(() => comments.filter((comment) => comment.path === path), [comments, path]);
  const initialLimit = props.initialVisibleRows ?? DIFF_ROW_STEP;
  const [disclosure, setDisclosure] = useState({ rows, path, limit: initialLimit });
  const current =
    disclosure.rows === rows && disclosure.path === path ? disclosure : { rows, path, limit: initialLimit };
  if (current !== disclosure) setDisclosure(current);
  const visibleRows = useMemo(() => rows.slice(0, current.limit), [rows, current.limit]);
  // Only diffs longer than the first page need the row count and Show-more control.
  const disclosable = !!file && !file.binary && !file.tooLarge && rows.length > initialLimit;
  const index = summary?.files.findIndex((entry) => entry.path === path) ?? -1;
  const entry = summary?.files[index];
  return (
    <View style={styles.grow}>
      {screen === 'review' ? (
        <View style={styles.inline}>
          <Action variant="ghost" onPress={() => props.onScreen('changes')}>
            {t('git.ui.changesLabel', 'Changes')}
          </Action>
          {screen === 'review' && path ? (
            <Action variant="ghost" onPress={() => props.onScreen('file')}>
              {t('git.ui.fileDiff', 'File diff')}
            </Action>
          ) : null}
        </View>
      ) : null}
      <ScrollView key={`${screen}:${path ?? ''}`} style={styles.grow}>
        {screen === 'changes' ? (
          <View style={styles.content}>
            {summary?.repository !== false ? (
              <SyncCard changes={activity.changes} busy={activity.pending !== undefined} onSync={props.onSync} />
            ) : null}
            {activity.pending ? <Text style={styles.dim}>{activity.pending}</Text> : null}
            {activity.error ? (
              <View style={[styles.card, props.forceRequired ? styles.caution : styles.failure]}>
                <Text style={styles.body}>{activity.error}</Text>
                {props.forceRequired ? (
                  <Action variant="danger-outline" onPress={props.onForce}>
                    {t('git.ui.forcePushWithLease', 'Force push with lease')}
                  </Action>
                ) : null}
                {activity.errorTarget?.code === 'worktree_dirty' && props.onAskToCommit ? (
                  <Action variant="outline" onPress={props.onAskToCommit}>
                    {t('git.ui.askPoToStashOrCommit', 'Ask Po to stash or commit')}
                  </Action>
                ) : null}
                {activity.errorTarget?.code === 'auth_failed' && props.onOpenSettings ? (
                  <Action variant="outline" onPress={props.onOpenSettings}>
                    {t('git.ui.openGitRemoteSettings', 'Open Git remote settings')}
                  </Action>
                ) : null}
                <Action variant="ghost" onPress={props.onDismiss}>
                  {t('git.ui.dismiss', 'Dismiss')}
                </Action>
              </View>
            ) : null}
            {activity.changes?.rebase ? (
              <RebaseCard
                conflicts={activity.changes.rebase.conflicts}
                busy={activity.pending !== undefined}
                onResolve={props.onResolve}
                onAbort={props.onAbort}
                onFile={props.onFile}
              />
            ) : null}
            {!summary && props.summaryError !== undefined ? (
              <EmptyState
                testID="git-review-error"
                tone="error"
                title={t('git.ui.changesCouldNotBeRead', 'Changes could not be read')}
                description={props.summaryError}
                {...(props.onRetrySummary
                  ? { action: { label: t('git.ui.retry', 'Retry'), onAction: props.onRetrySummary } }
                  : {})}
              />
            ) : !summary ? (
              <Text style={styles.dim}>{t('git.ui.loadingChangesProgress', 'Loading changes…')}</Text>
            ) : summary.files.length ? (
              <FileList files={summary.files} comments={comments} onFile={props.onFile} />
            ) : summary.repository ? (
              <EmptyState
                testID="git-review-empty"
                icon={<BranchIcon size={20} />}
                title={t('git.ui.noChangesYet', 'No changes yet')}
                description={
                  summary.base === undefined
                    ? t('git.ui.nothingUncommittedInThisCheckout', 'Nothing uncommitted in this checkout.')
                    : t('git.review.nothingDiffers', 'Nothing differs from {base}, committed or not.', {
                        base: summary.base,
                      })
                }
              />
            ) : (
              <EmptyState
                testID="git-review-no-repository"
                icon={<BranchIcon size={20} />}
                title={t('git.ui.notAGitCheckout', 'Not a Git checkout')}
                description={t(
                  'git.ui.thisSessionSFolderIsNotInsideAGitRepository',
                  "This session's folder is not inside a Git repository.",
                )}
              />
            )}
            {summary?.truncated ? (
              <Text style={styles.dim}>{t('git.ui.theFileListWasTruncated', 'The file list was truncated.')}</Text>
            ) : null}
          </View>
        ) : screen === 'file' ? (
          <>
            {entry ? (
              <FileHeader
                entry={entry}
                index={index}
                total={summary?.files.length ?? 0}
                onChanges={() => props.onScreen('changes')}
                onPrevious={() => {
                  const previous = summary?.files[index - 1];
                  if (previous) props.onFile(previous.path);
                }}
                onNext={() => {
                  const next = summary?.files[index + 1];
                  if (next) props.onFile(next.path);
                }}
              />
            ) : (
              <Text style={styles.heading}>{path}</Text>
            )}
            {!file ? (
              <View style={styles.content}>
                <Text style={styles.dim}>
                  {props.error
                    ? t(
                        'git.ui.theDiffCouldNotBeLoadedPleaseTryAgain',
                        'The diff could not be loaded. Please try again.',
                      )
                    : t('git.ui.loadingDiffProgress', 'Loading diff…')}
                </Text>
                {props.error && path ? (
                  <Action onPress={() => props.onFile(path)}>{t('git.ui.retry', 'Retry')}</Action>
                ) : null}
              </View>
            ) : file.binary || file.tooLarge ? (
              <View style={styles.content}>
                <Text style={styles.section}>
                  {file.binary
                    ? t('git.ui.binaryFile', 'Binary file')
                    : t('git.ui.diffTooLargeToDisplay', 'Diff too large to display')}
                </Text>
              </View>
            ) : (
              <DiffRows
                rows={visibleRows}
                comments={fileComments}
                selection={props.selection}
                onLine={props.onLine}
                gutterDigits={gutterDigits}
              />
            )}
            {fileComments
              .filter((comment) => comment.startLine === undefined)
              .map((comment) => (
                <View key={comment.id} style={styles.inlineComment}>
                  <Text style={styles.blue}>{t('git.ui.queuedFileComment', 'Queued file comment')}</Text>
                  <Text style={styles.body}>{comment.body}</Text>
                </View>
              ))}
            <View style={styles.content}>
              <Action onPress={props.onComment}>{t('git.ui.commentOnFile', 'Comment on file')}</Action>
            </View>
          </>
        ) : (
          <CommentCards comments={comments} onRemove={props.onRemove} />
        )}
        {props.error ? <Text style={[styles.red, styles.content]}>{props.error}</Text> : null}
      </ScrollView>
      {/* Sits above the footer; stays mounted while a line is selected so its live region announces on short diffs too. */}
      {screen === 'file' && (props.selection || disclosable) ? (
        <View style={styles.disclosure}>
          <Text style={styles.dim} accessibilityLiveRegion="polite">
            {disclosable
              ? t('git.review.rowsShown', '{shown} of {total} diff rows shown', {
                  shown: Math.min(current.limit, rows.length),
                  total: rows.length,
                })
              : ''}
            {props.selection
              ? t('git.review.selectedLine', ' · {side} line {line} selected', {
                  side:
                    props.selection.side === 'old' ? t('git.review.oldSide', 'old') : t('git.review.newSide', 'new'),
                  line: props.selection.startLine,
                })
              : ''}
          </Text>
          {!disclosable ? null : current.limit < rows.length ? (
            <Button
              variant="outline"
              onPress={() => setDisclosure({ ...current, limit: Math.min(rows.length, current.limit + DIFF_ROW_STEP) })}
            >
              {t('git.review.showMoreRows', 'Show {count} more rows', {
                count: Math.min(DIFF_ROW_STEP, rows.length - current.limit),
              })}
            </Button>
          ) : (
            <Text style={styles.dim}>{t('git.ui.allDiffRowsShown', 'All diff rows shown')}</Text>
          )}
        </View>
      ) : null}
      <Footer
        count={comments.length}
        confirmation={screen === 'changes' && activity.changes?.rebase !== undefined}
        discard={screen === 'review'}
        onReview={() => props.onScreen('review')}
        onSend={props.onSend}
        onDiscard={props.onDiscard}
      />
    </View>
  );
}
