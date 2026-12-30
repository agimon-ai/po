import { fontOf, PoNativeProvider } from '@agimon-ai/po-native-components';
import type { ReactNode } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import type {} from '../../../../../types/unistyles.native';
import type { WorktreeView } from '../../../../../types/webWorktrees';
import { WorktreesActivityView, GitChangesRow as Changes } from '../fill/_components/WorktreesActivitySection.native';
import { WorktreesView, WorktreesHeader as Header, WorktreeForm as InlineSheet } from './WorktreesPanel.native';

// Presentation only. Paths belong to completed creations, never the new form.
const working: WorktreeView[] = [
  {
    id: 'auth',
    branch: 'wt/fix-auth',
    path: '~/.po/git/worktrees/fix-auth',
    sessionId: 'auth-session',
    orphaned: false,
    unowned: false,
  },
  {
    id: 'hub',
    branch: 'wt/split-hub-ui',
    path: '~/.po/git/worktrees/split-hub-ui',
    sessionId: 'hub-session',
    orphaned: false,
    unowned: false,
  },
];
const attention: WorktreeView[] = [
  {
    id: 'retry',
    branch: 'wt/retry-queue',
    path: '~/.po/git/worktrees/retry-queue',
    sessionId: null,
    orphaned: true,
    unowned: false,
  },
  {
    id: 'legacy',
    branch: 'wt/legacy-import',
    path: '~/.po/git/worktrees/legacy-import',
    sessionId: null,
    orphaned: false,
    unowned: true,
  },
];

function Phone({ caption, children, activity = false }: { caption: string; children: ReactNode; activity?: boolean }) {
  return (
    <View style={styles.case}>
      <Text style={styles.dim}>{caption}</Text>
      <View style={[styles.phone, activity && styles.activityPhone]}>{children}</View>
    </View>
  );
}

function WorktreesBoard({ scheme = 'dark' }: { scheme?: 'light' | 'dark' }) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme === 'light' ? 'light' : 'dark');
  return (
    <PoNativeProvider>
      <View style={styles.board}>
        <Phone caption="Working, starting and worth a look">
          <WorktreesView
            state={{
              worktrees: [...working, ...attention],
              pending: 'creating',
              requestedBranch: 'wt/new-checkout',
              error: undefined,
            }}
          />
        </Phone>
        <Phone caption="New worktree sheet">
          <WorktreesView state={{ worktrees: working, pending: undefined, error: undefined }} />
          <InlineSheet branch="wt/fix-auth" baseRef="main (current)" />
        </Phone>
        <Phone caption="Close worktree sheet">
          <WorktreesView state={{ worktrees: working, pending: undefined, error: undefined }} />
          <InlineSheet close branch="wt/fix-auth" />
        </Phone>
        <Phone caption="Close refused, checkout kept">
          <WorktreesView
            state={{
              worktrees: [working[0]!],
              pending: undefined,
              error: 'The worktree has uncommitted changes.',
              errorTarget: { action: 'close', id: working[0]!.id },
            }}
          />
        </Phone>
        <Phone caption="No worktrees yet">
          <WorktreesView state={{ worktrees: [], pending: undefined, error: undefined }} />
        </Phone>
      </View>
    </PoNativeProvider>
  );
}

function ActivityBoard({ scheme = 'dark' }: { scheme?: 'light' | 'dark' }) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme === 'light' ? 'light' : 'dark');
  return (
    <PoNativeProvider>
      <View style={styles.board}>
        <Phone caption="Activity: changes and worktrees" activity>
          <Header activity />
          <View style={styles.content}>
            <Text style={styles.heading}>Git</Text>
            <WorktreesActivityView
              git={{
                changes: { branch: 'feat/git', added: 120, removed: 34, files: 3 },
                pending: undefined,
                error: undefined,
                errorTarget: undefined,
              }}
              state={{
                worktrees: [
                  working[0]!,
                  { ...attention[0]!, branch: 'wt/split-hub' },
                  { ...working[1]!, branch: 'wt/refactor-session-orchestration-and-retry-handling' },
                ],
                pending: 'starting session…',
                requestedBranch: 'wt/new-checkout',
                error: undefined,
              }}
            />
          </View>
        </Phone>
        <Phone caption="Activity: no changes yet" activity>
          <Header activity />
          <View style={styles.content}>
            <Text style={styles.heading}>Git</Text>
            <Changes branch="feat/git" state="clean" />
          </View>
        </Phone>
        <Phone caption="Activity: pushing changes" activity>
          <Header activity />
          <View style={styles.content}>
            <Text style={styles.heading}>Git</Text>
            <Changes branch="feat/git" state="pushing" />
          </View>
        </Phone>
        <Phone caption="Activity: idle worktrees" activity>
          <Header activity />
          <View style={styles.content}>
            <Text style={styles.heading}>Git</Text>
            <WorktreesActivityView
              git={{
                changes: { branch: 'feat/git', added: 0, removed: 0, files: 0 },
                pending: undefined,
                error: undefined,
                errorTarget: undefined,
              }}
              state={{ worktrees: [], pending: undefined, error: undefined }}
            />
          </View>
        </Phone>
      </View>
    </PoNativeProvider>
  );
}

const meta = {
  title: 'Git/Design/Worktrees (native)',
  component: WorktreesBoard,
  tags: ['style-system', 'native'],
};
export default meta;
export const Worktrees = { render: () => <WorktreesBoard /> };
export const Activity = { render: () => <ActivityBoard /> };
export const Playground = { render: () => <WorktreesBoard /> };
// The native renderer pins Appearance to dark, so light cases set Unistyles explicitly.
export const WorktreesLight = { render: () => <WorktreesBoard scheme="light" /> };
export const ActivityLight = { render: () => <ActivityBoard scheme="light" /> };
export const PlaygroundLight = { render: () => <WorktreesBoard scheme="light" /> };

const styles = StyleSheet.create((theme) => ({
  board: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: theme.spacing(6),
    padding: theme.spacing(6),
    backgroundColor: theme.colors.bg,
  },
  case: { width: 393, gap: theme.spacing(2) },
  phone: {
    width: 393,
    height: 820,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.rail,
    overflow: 'hidden',
  },
  activityPhone: { backgroundColor: theme.colors.bg },
  content: { paddingHorizontal: theme.spacing(5), gap: theme.spacing(2) },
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
  jade: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    color: theme.colors.green,
    fontWeight: '500',
  },
  idle: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(4) },
  link: { minHeight: 44, paddingHorizontal: 0 },
}));
