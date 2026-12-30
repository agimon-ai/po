import { t, useT } from '@agimon-ai/po-core/native';
import type { WebPluginSlotProps } from '@agimon-ai/po-core/native';
import { Badge, Button, ChevronRightIcon, FileIcon, fontOf, ListRow, Spinner } from '@agimon-ai/po-native-components';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { reviewTab, useGitChanges } from '../../_components/GitReviewPanel.native';
import { useWorktrees, worktreesTab, WorktreeRow, WorktreeStarting } from '../../_components/WorktreesPanel.native';
import type { GitChangesSession } from '../../_lib/gitChangesStore.native';
import { worktreesPresentation, type WorktreesSession } from '../../_lib/worktreesActivityStore.native';
export function GitChangesRow({
  state = 'changes',
  branch = t('git.ui.detachedHEAD', 'Detached HEAD'),
  added = 0,
  removed = 0,
  onReview,
  rebasePaused = false,
}: {
  state?: 'changes' | 'clean' | 'pushing';
  branch?: string;
  added?: number;
  removed?: number;
  rebasePaused?: boolean;
  onReview?: () => void;
}) {
  const t = useT();
  return (
    <View testID="activity-diff-changes" style={styles.changeRow}>
      <ListRow
        title={t('git.ui.changesLabel', 'Changes')}
        description={
          <View style={styles.changeDetail}>
            <Text style={[styles.branch, styles.grow]}>{branch}</Text>
            {state === 'changes' ? (
              <>
                <Text style={styles.jade}>+{added}</Text>
                <Text style={styles.error}>-{removed}</Text>
              </>
            ) : state === 'pushing' ? (
              <>
                <Spinner label={t('git.ui.pushingPending', 'Pushing...')} />
                <Text style={styles.dim}>{t('git.ui.pushingPending', 'Pushing...')}</Text>
              </>
            ) : (
              <Text style={styles.dim}>{t('git.ui.noChangesYet', 'No changes yet')}</Text>
            )}
          </View>
        }
        leading={<FileIcon size={18} color="dim" />}
        trailing={rebasePaused ? <Badge tone="yellow">{t('git.ui.rebasePaused', 'Rebase paused')}</Badge> : undefined}
        accessibilityLabel={t('git.ui.openChangesReview', 'Open changes review')}
        onPress={onReview}
        disclosure={onReview !== undefined}
      />
    </View>
  );
}

export function WorktreesActivityView({
  git,
  state,
  disabled = false,
  onReview,
  onWorktrees,
  openSession,
}: {
  git: GitChangesSession;
  state: WorktreesSession;
  disabled?: boolean;
  onReview?: () => void;
  onWorktrees?: () => void;
  openSession?: WebPluginSlotProps['openSession'];
}) {
  const t = useT();
  const { starting } = worktreesPresentation(state);
  return (
    <View style={styles.section}>
      {git.changes ? (
        <GitChangesRow
          branch={git.changes.branch ?? t('git.ui.detachedHEAD', 'Detached HEAD')}
          added={git.changes.added}
          removed={git.changes.removed}
          state={
            git.pending?.startsWith('pushing')
              ? 'pushing'
              : git.changes.added === 0 && git.changes.removed === 0 && git.changes.files === 0
                ? 'clean'
                : 'changes'
          }
          rebasePaused={git.changes.rebase !== undefined}
          onReview={disabled ? undefined : onReview}
        />
      ) : null}
      {state.worktrees.map((item) => (
        <WorktreeRow
          key={item.id}
          item={item}
          compact
          onOpen={
            disabled
              ? undefined
              : item.sessionId !== null && !item.orphaned && !item.unowned && openSession
                ? () => openSession(item.sessionId!)
                : onWorktrees
          }
        />
      ))}
      {starting ? (
        <WorktreeStarting branch={state.requestedBranch} />
      ) : state.pending ? (
        <Text style={styles.dim}>{state.pending}</Text>
      ) : null}
      {state.worktrees.length === 0 && !state.pending ? (
        <View style={styles.idle}>
          <Text style={styles.dim}>{t('git.ui.idle', 'Idle')}</Text>
          <Button
            testID="activity-git-create"
            variant="ghost"
            style={styles.link}
            disabled={disabled}
            onPress={onWorktrees}
          >
            <Text style={styles.jade}>{t('git.ui.createAWorktreeLabel', 'Create a worktree')}</Text>
            <ChevronRightIcon size={14} color="green" />
          </Button>
        </View>
      ) : null}
    </View>
  );
}
export function WorktreesActivitySection({ sessionId, openTransientTab, openSession }: WebPluginSlotProps) {
  const git = useGitChanges(sessionId);
  const state = useWorktrees(sessionId);
  return (
    <WorktreesActivityView
      git={git}
      state={{ ...state, worktrees: state.worktrees.filter((item) => item.sessionId !== sessionId) }}
      disabled={sessionId === null}
      onReview={() => openTransientTab(reviewTab())}
      openSession={openSession}
      onWorktrees={() => openTransientTab(worktreesTab())}
    />
  );
}
const styles = StyleSheet.create((theme) => ({
  section: { gap: theme.spacing(2) },
  dim: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.dim,
  },
  branch: {
    fontFamily: fontOf(theme.fontFamily.mono),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.lg,
    color: theme.colors.hi,
  },
  grow: { flex: 1, minWidth: 0, gap: theme.spacing(1) },
  jade: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    color: theme.colors.green,
    fontWeight: '500',
  },
  error: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.red,
  },
  changeRow: {
    gap: theme.spacing(1),
    paddingVertical: theme.spacing(2),
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderColor: theme.colors['border-soft'],
  },
  changeDetail: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(3),
    minHeight: 28,
  },
  idle: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(4) },
  link: { minHeight: 44, paddingHorizontal: 0 },
}));
