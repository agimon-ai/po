import { t, useT } from '@agimon-ai/po-core/native';
import type { WebPluginSlotProps } from '@agimon-ai/po-core/native';
import {
  Badge,
  BranchIcon,
  Button,
  ListRow,
  Dot,
  EmptyState,
  fontOf,
  Input,
  Sheet,
  SheetContent,
  Spinner,
} from '@agimon-ai/po-native-components';
import { useCallback, useState, useSyncExternalStore } from 'react';
import { ScrollView, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import type { WorktreeView } from '../../../../../types/webWorktrees';
import {
  requestWorktreeClose,
  requestWorktreeCreate,
  worktreeActivity,
  worktreesPresentation,
  type WorktreesSession,
} from '../_lib/worktreesActivityStore.native';
export function useWorktrees(sessionId: string | null) {
  const subscribe = useCallback((listener: () => void) => {
    const sub = worktreeActivity.store.subscribe(listener);
    return () => sub.unsubscribe();
  }, []);
  return useSyncExternalStore(subscribe, () => worktreeActivity.select(worktreeActivity.store.state, sessionId));
}
export function worktreesTab(): Parameters<WebPluginSlotProps['openTransientTab']>[0] {
  return { id: 'git-worktrees', label: t('git.tab.worktrees', 'worktrees'), panel: WorktreesPanel };
}
export function WorktreesHeader({
  activity = false,
  onNew,
  disabled = false,
  showNew = true,
}: {
  activity?: boolean;
  onNew?: () => void;
  disabled?: boolean;
  /** False while the list is empty: the empty card offers the create step instead. */
  showNew?: boolean;
}) {
  const t = useT();
  return (
    <View style={styles.header}>
      <Text style={styles.title}>
        {activity ? t('git.ui.activity', 'Activity') : t('git.ui.worktrees', 'Worktrees')}
      </Text>
      {!activity && showNew ? (
        <Button testID="git-worktree-create" variant="ghost" style={styles.newPill} disabled={disabled} onPress={onNew}>
          <Text style={styles.jade}>{t('git.ui.new', '+ New')}</Text>
        </Button>
      ) : null}
    </View>
  );
}

export function WorktreeRow({
  item,
  error,
  compact = false,
  onClose,
  onOpen,
  disabled = false,
}: {
  item: WorktreeView;
  error?: string;
  compact?: boolean;
  onClose?: () => void;
  onOpen?: () => void;
  disabled?: boolean;
}) {
  const t = useT();
  return (
    <View style={styles.worktree}>
      <View style={styles.line}>
        <ListRow
          style={styles.grow}
          accessibilityLabel={
            onOpen ? t('git.worktree.openSession', 'Open session for {branch}', { branch: item.branch }) : undefined
          }
          leading={<Dot tone={item.orphaned ? 'yellow' : item.unowned ? 'blue' : 'green'} size="md" />}
          title={
            <Text numberOfLines={1} ellipsizeMode="middle" style={styles.branch}>
              {item.branch}
            </Text>
          }
          description={
            compact
              ? undefined
              : item.orphaned
                ? t('git.ui.itsFolderIsMissing', 'Its folder is missing')
                : item.unowned
                  ? t('git.ui.itsSessionHasEnded', 'Its session has ended')
                  : t('git.ui.sessionRunning', 'Session running')
          }
          onPress={onOpen}
          disclosure={onOpen !== undefined}
          trailing={
            item.orphaned ? (
              <Badge tone="yellow" style={styles.caution}>
                {t('git.ui.orphaned', 'Orphaned')}
              </Badge>
            ) : item.unowned ? (
              <Badge tone="blue" style={styles.info}>
                {t('git.ui.unowned', 'Unowned')}
              </Badge>
            ) : undefined
          }
        />
        {!compact ? (
          <Button
            variant="ghost"
            style={styles.close}
            accessibilityLabel={t('git.worktree.closeBranch', 'Close {branch}', { branch: item.branch })}
            testID={`git-worktree-close-${item.id}`}
            onPress={onClose}
            disabled={disabled}
          >
            {t('git.ui.close', 'Close')}
          </Button>
        ) : null}
      </View>
      {!compact ? (
        <Text numberOfLines={1} ellipsizeMode="middle" style={styles.path}>
          {item.path}
        </Text>
      ) : null}
      {error ? (
        <View style={styles.errorRow}>
          <Text accessibilityRole="alert" style={styles.error}>
            {error}
          </Text>
          {/* A refused close usually means uncommitted work; its session is where to commit or discard it. */}
          {onOpen ? (
            <Button variant="outline" onPress={onOpen} testID={`git-worktree-error-open-${item.id}`}>
              {t('git.ui.openSession', 'Open session')}
            </Button>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

export function WorktreeStarting({ branch }: { branch?: string }) {
  const t = useT();
  return (
    <View style={styles.starting}>
      <Spinner label={t('git.ui.startingSessionPending', 'Starting session...')} />
      <View style={styles.grow}>
        {branch ? (
          <Text numberOfLines={1} ellipsizeMode="middle" style={styles.branch}>
            {branch}
          </Text>
        ) : null}
        <Text style={styles.dim}>{t('git.ui.startingSessionPending', 'Starting session...')}</Text>
      </View>
    </View>
  );
}

export function WorktreeGroup({ title, count }: { title: string; count: string }) {
  return (
    <View style={styles.group}>
      <Text style={styles.heading}>{title}</Text>
      <Text style={styles.dim}>{count}</Text>
    </View>
  );
}

export function WorktreeForm({
  close = false,
  branch = '',
  baseRef = '',
  onBranch,
  onBaseRef,
  onConfirm,
  onCancel,
  disabled = false,
  framed = true,
}: {
  framed?: boolean;
  close?: boolean;
  branch?: string;
  baseRef?: string;
  onBranch?: (value: string) => void;
  onBaseRef?: (value: string) => void;
  onConfirm?: () => void;
  onCancel?: () => void;
  disabled?: boolean;
}) {
  const t = useT();
  return (
    <View style={[styles.sheet, !framed && styles.unframed]}>
      {framed ? <View style={styles.handle} /> : null}
      <Text style={styles.sheetTitle}>
        {close ? t('git.ui.closeThisWorktreeConfirm', 'Close this worktree?') : t('git.ui.newWorktree', 'New worktree')}
      </Text>
      {close ? (
        <>
          <Text style={styles.branch}>{branch}</Text>
          <Text style={styles.body}>
            {t('git.ui.removesTheCheckoutAndStopsItsSession', 'Removes the checkout and stops its session.')}
          </Text>
        </>
      ) : (
        <>
          <Text style={styles.body}>
            {t(
              'git.ui.aSeparateCheckoutOnItsOwnBranchWithItsOwnSessionThisSessionStaysWhereItIs',
              'A separate checkout on its own branch, with its own session. This session stays where it is.',
            )}
          </Text>
          <Text style={styles.label}>{t('git.ui.branch', 'Branch')}</Text>
          <Input
            accessibilityLabel={t('git.ui.branch', 'Branch')}
            value={branch}
            onChangeText={onBranch}
            style={styles.monoInput}
          />
          <Text style={styles.label}>{t('git.ui.startFrom', 'Start from')}</Text>
          <Input
            accessibilityLabel={t('git.ui.startFrom', 'Start from')}
            value={baseRef}
            onChangeText={onBaseRef}
            placeholder={t('git.ui.currentBranch', 'Current branch')}
          />
        </>
      )}
      <Button
        onPress={onConfirm}
        disabled={disabled || (!close && branch.trim() === '')}
        variant={close ? 'danger' : 'primary'}
        style={[styles.fullButton, !close && styles.createButton]}
      >
        {close ? (
          t('git.ui.closeWorktree', 'Close worktree')
        ) : (
          <Text style={styles.createLabel}>{t('git.ui.createWorktree', 'Create worktree')}</Text>
        )}
      </Button>
      <Button variant="outline" style={styles.fullButton} onPress={onCancel}>
        {t('git.ui.cancel', 'Cancel')}
      </Button>
    </View>
  );
}

export function WorktreesView({
  state,
  disabled = false,
  onNew,
  onClose,
  onOpen,
}: {
  state: WorktreesSession;
  disabled?: boolean;
  onNew?: () => void;
  onClose?: (item: WorktreeView) => void;
  onOpen?: (id: string) => void;
}) {
  const t = useT();
  const { working, attention, starting, closeErrorId } = worktreesPresentation(state);
  const empty = state.worktrees.length === 0 && !starting;
  const busy = disabled || !!state.pending;
  const row = (item: WorktreeView) => (
    <WorktreeRow
      key={item.id}
      item={item}
      disabled={disabled || !!state.pending}
      onClose={() => onClose?.(item)}
      onOpen={item.sessionId && onOpen ? () => onOpen(item.sessionId!) : undefined}
      error={state.errorTarget?.action === 'close' && state.errorTarget.id === item.id ? state.error : undefined}
    />
  );
  return (
    <View style={styles.screen}>
      <WorktreesHeader disabled={busy} onNew={onNew} showNew={!empty} />
      {!empty ? (
        <View style={styles.content}>
          <WorktreeGroup
            title={t('git.ui.working', 'Working')}
            count={t('git.worktree.openStarting', '{count} open{starting}', {
              count: working.length,
              starting: starting ? t('git.worktree.oneStarting', ' · 1 starting') : '',
            })}
          />
          {working.map(row)}
          {starting ? <WorktreeStarting branch={state.requestedBranch} /> : null}
          {attention.length ? (
            <>
              <WorktreeGroup
                title={t('git.ui.needsALook', 'Needs a look')}
                count={t('git.worktree.openCount', '{count} open', { count: attention.length })}
              />
              <Text style={styles.dim}>
                {attention.length === 1
                  ? t(
                      'git.worktree.needsCleanupOne',
                      'One worktree needs cleanup: its folder is missing or its session has ended.',
                    )
                  : t(
                      'git.worktree.needsCleanup',
                      '{count} worktrees need cleanup: their folder is missing or their session has ended.',
                      { count: attention.length },
                    )}
              </Text>
              {attention.map(row)}
            </>
          ) : null}
        </View>
      ) : (
        <EmptyState
          testID="git-worktrees-empty"
          icon={<BranchIcon size={20} />}
          title={t('git.ui.noWorktreesYet', 'No worktrees yet')}
          description={t(
            'git.ui.aWorktreeGivesABranchItsOwnCheckoutAndASessionNestedUnderThisOne',
            'A worktree gives a branch its own checkout and a session nested under this one.',
          )}
          action={
            onNew
              ? {
                  label: t('git.ui.newWorktree', 'New worktree'),
                  onAction: onNew,
                  disabled: busy,
                  testId: 'git-worktree-create',
                }
              : undefined
          }
        />
      )}
      {state.pending && !starting ? <Text style={styles.dim}>{state.pending}</Text> : null}
      {state.error && (!closeErrorId || !state.worktrees.some((item) => item.id === closeErrorId)) ? (
        <Text accessibilityRole="alert" style={styles.error}>
          {state.error}
        </Text>
      ) : null}
    </View>
  );
}
export function WorktreesPanel({ sessionId, sessionReservationId, openSession }: WebPluginSlotProps) {
  const state = useWorktrees(sessionId);
  const [creating, setCreating] = useState(false);
  const [branch, setBranch] = useState('');
  const [baseRef, setBaseRef] = useState('');
  const [closing, setClosing] = useState<WorktreeView>();
  const busy = sessionId === null || state.pending !== undefined;
  return (
    <>
      <ScrollView contentContainerStyle={styles.scroll}>
        <WorktreesView
          state={state}
          disabled={sessionId === null}
          onNew={() => setCreating(true)}
          onClose={setClosing}
          onOpen={openSession}
        />
      </ScrollView>
      <Sheet open={creating} onOpenChange={setCreating}>
        <SheetContent>
          <WorktreeForm
            framed={false}
            branch={branch}
            baseRef={baseRef}
            onBranch={setBranch}
            onBaseRef={setBaseRef}
            disabled={busy}
            onCancel={() => setCreating(false)}
            onConfirm={() => {
              if (sessionId === null) return;
              requestWorktreeCreate(sessionId, branch, baseRef, sessionReservationId);
              setCreating(false);
              if (sessionReservationId === undefined) {
                setBranch('');
                setBaseRef('');
              }
            }}
          />
        </SheetContent>
      </Sheet>
      <Sheet
        open={!!closing}
        onOpenChange={(open) => {
          if (!open) setClosing(undefined);
        }}
      >
        <SheetContent>
          <WorktreeForm
            framed={false}
            close
            branch={closing?.branch}
            disabled={busy}
            onCancel={() => setClosing(undefined)}
            onConfirm={() => {
              if (sessionId !== null && closing) requestWorktreeClose(sessionId, closing.id);
              setClosing(undefined);
            }}
          />
        </SheetContent>
      </Sheet>
    </>
  );
}
const styles = StyleSheet.create((theme) => ({
  screen: { flex: 1, backgroundColor: theme.colors.rail },
  scroll: { flexGrow: 1 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    padding: theme.spacing(5),
    minHeight: 88,
  },
  title: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize['2xl'],
    fontWeight: '600',
    color: theme.colors.hi,
  },
  newPill: {
    backgroundColor: theme.colors['tint-green'],
    borderRadius: theme.borderRadius.full,
    minHeight: 44,
    paddingHorizontal: theme.spacing(4),
  },
  content: { paddingHorizontal: theme.spacing(5), gap: theme.spacing(2) },
  group: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(3),
    paddingTop: theme.spacing(4),
    paddingBottom: theme.spacing(2),
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderColor: theme.colors['border-soft'],
  },
  heading: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.lg,
    lineHeight: theme.lineHeight.lg,
    fontWeight: '600',
    color: theme.colors.hi,
  },
  dim: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.dim,
  },
  body: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.lg,
    color: theme.colors.dim,
  },
  label: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    fontWeight: '500',
    color: theme.colors.text,
    marginTop: theme.spacing(2),
  },
  branch: {
    fontFamily: fontOf(theme.fontFamily.mono),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.lg,
    color: theme.colors.hi,
  },
  path: {
    fontFamily: fontOf(theme.fontFamily.mono),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.dim,
    marginLeft: theme.spacing(4.5),
  },
  worktree: {
    gap: theme.spacing(1),
    paddingVertical: theme.spacing(2),
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderColor: theme.colors['border-soft'],
  },
  line: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2), minHeight: 44 },
  grow: { flex: 1, minWidth: 0, minHeight: 44, justifyContent: 'center', gap: theme.spacing(1) },
  close: { minHeight: 44 },
  errorRow: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: theme.spacing(2) },
  caution: { backgroundColor: theme.colors['tint-yellow'] },
  info: { backgroundColor: theme.colors['tint-blue'] },
  starting: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2), minHeight: 52 },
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
  unframed: { borderTopWidth: 0 },
  sheet: {
    backgroundColor: theme.colors.bg,
    borderTopWidth: 1,
    borderColor: theme.colors.border,
    borderTopLeftRadius: theme.borderRadius.lg,
    borderTopRightRadius: theme.borderRadius.lg,
    padding: theme.spacing(5),
    gap: theme.spacing(3),
  },
  handle: {
    alignSelf: 'center',
    width: 40,
    height: 4,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.border,
    marginBottom: theme.spacing(2),
  },
  sheetTitle: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.xl,
    fontWeight: '600',
    color: theme.colors.hi,
  },
  monoInput: { fontFamily: fontOf(theme.fontFamily.mono) },
  fullButton: { height: 44, alignSelf: 'stretch' },
  createButton: { backgroundColor: theme.colors.green },
  createLabel: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    fontWeight: '600',
    color: theme.colors.bg,
  },
}));
