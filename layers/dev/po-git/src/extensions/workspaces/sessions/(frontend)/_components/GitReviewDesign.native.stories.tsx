import { PoNativeProvider, Spinner, fontOf, AlertIcon, FileIcon } from '@agimon-ai/po-native-components';
import type { ReactNode } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import type { GitDiffRow, GitReviewFileEntry } from '../../../../../types/gitReview';
import type {} from '../../../../../types/unistyles.native';
import {
  GitReviewView,
  type GitReviewViewProps,
  Action,
  Footer,
  ConfirmSheet,
  RebaseCard,
  FileHeader,
  DiffRows,
  CommentSheet,
  CommentCards,
} from './GitReviewView.native';

const FILES: GitReviewFileEntry[] = [
  { path: 'src/services/gitCli/index.ts', status: 'modified', added: 40, removed: 8 },
  { path: 'packages/clients/po-web/src/types/plugin.ts', status: 'added', added: 12, removed: 0 },
  { path: 'src/extensions/workspaces/_lib/gitReviewTree.ts', status: 'untracked', added: 61, removed: 0 },
  { path: 'src/web/stores/usePluginSlotSync.ts', status: 'modified', added: 18, removed: 4 },
];
const ROWS: GitDiffRow[] = [
  { line: 10, marker: ' ', content: "import { execFile } from 'node:child_process';" },
  { line: 11, marker: ' ', content: "import { promisify } from 'node:util';" },
  { line: 12, marker: ' ', content: "import { GitResult } from '../types/git';" },
  { line: 13, marker: '-', content: "import fs from 'node:fs';" },
  { line: 13, marker: '+', content: "import fs from 'node:fs/promises';" },
  { line: 14, marker: '+', content: "import path from 'node:path';" },
  { line: 15, marker: ' ', content: '' },
  { line: 16, marker: ' ', content: 'export async function runGit(' },
  { line: 17, marker: ' ', content: '  cwd: string,' },
  { line: 18, marker: ' ', content: '  args: readonly string[],' },
  { line: 19, marker: ' ', content: '  timeout = 30_000,' },
  { line: 20, marker: ' ', content: '): Promise<GitResult> {' },
  { line: 21, marker: ' ', content: '  return run(cwd, args, { timeout });' },
  { line: 22, marker: ' ', content: '}' },
];
const SNIPPET = "import fs from 'node:fs/promises';\nimport path from 'node:path';";

const CHANGES = {
  branch: 'feat/git',
  base: 'origin/main',
  added: 131,
  removed: 12,
  files: 4,
  upstream: { ref: 'origin/feat/git', ahead: 2, behind: 1 },
};
const COMMENTS = [
  {
    id: 'one',
    path: FILES[0]!.path,
    relPath: FILES[0]!.path,
    side: 'new' as const,
    startLine: 13,
    endLine: 14,
    snippet: SNIPPET,
    body: 'Use the promises API and add path import.',
  },
  {
    id: 'two',
    path: FILES[0]!.path,
    relPath: FILES[0]!.path,
    startLine: 42,
    endLine: 42,
    snippet: '- return run(cwd, args, { timeout, env });\n+ return runGit(cwd, args, { timeout });',
    body: 'Call runGit directly and remove env override.',
  },
];
const CONFLICTS = ['src/services/gitCli/index.ts', 'src/types/webWorktrees.ts'];

const VIEW_PROPS: GitReviewViewProps = {
  screen: 'changes',
  activity: { changes: CHANGES },
  summary: { repository: true, branch: CHANGES.branch, base: CHANGES.base, files: FILES },
  comments: [COMMENTS[0]!, { ...COMMENTS[1]!, path: FILES[3]!.path }],
  onScreen: () => {},
  onFile: () => {},
  onLine: () => {},
  onSync: () => {},
  onForce: () => {},
  onAbort: () => {},
  onResolve: () => {},
  onDismiss: () => {},
  onComment: () => {},
  onRemove: () => {},
  onSend: () => {},
  onDiscard: () => {},
};

function Phone({ caption, title, children }: { caption: string; title: string; children: ReactNode }) {
  return (
    <View style={styles.case}>
      <Text style={styles.dim}>{caption}</Text>
      <View style={styles.phone}>
        <View style={styles.header}>
          <Text style={styles.heading}>{title}</Text>
        </View>
        {children}
      </View>
    </View>
  );
}
function Board({ children }: { children: ReactNode }) {
  return (
    <PoNativeProvider>
      <View style={styles.board}>{children}</View>
    </PoNativeProvider>
  );
}
function ChangesBoard() {
  return (
    <Board>
      <Phone caption="Changes and sync" title="Changes">
        <GitReviewView {...VIEW_PROPS} />
      </Phone>
      <Phone caption="Sync states: independent examples" title="Changes">
        <View style={styles.content}>
          <View style={styles.card}>
            <View style={styles.inline}>
              <Spinner />
              <Text style={styles.section}>Pushing...</Text>
            </View>
            <Text style={styles.dim}>Pushing 2 commits to origin/feat/git.</Text>
            <View style={styles.inline}>
              <Action disabled>Pull</Action>
              <Action disabled>Push</Action>
              <Action disabled>Rebase</Action>
            </View>
          </View>
          <View style={[styles.card, styles.caution]}>
            <View style={styles.inline}>
              <AlertIcon color="yellow" size={20} />
              <Text style={styles.section}>Push was rejected</Text>
            </View>
            <Text style={styles.body}>origin has commits you have not pulled yet.</Text>
            <Action variant="danger-outline">Force push with lease</Action>
            <Action variant="ghost">Not now</Action>
          </View>
          <View style={[styles.card, styles.failure]}>
            <Text style={[styles.section, styles.red]}>Authentication refused by github.com</Text>
            <Text style={styles.body}>Check your credentials and try again.</Text>
            <Action variant="ghost">Dismiss</Action>
          </View>
        </View>
      </Phone>
      <Phone caption="Rebase paused: abort confirmation" title="Changes">
        <View style={styles.content}>
          <RebaseCard conflicts={CONFLICTS} confirmation />
        </View>
        <View style={styles.grow} />
        <ConfirmSheet />
      </Phone>
      <Phone caption="Empty states: independent examples" title="Changes">
        <View style={styles.empty}>
          <FileIcon size={32} color="dim" />
          <Text style={styles.sheetTitle}>No changes yet</Text>
          <Text style={styles.dim}>Nothing to review on feat/git.</Text>
        </View>
        <View style={styles.divider} />
        <View style={styles.empty}>
          <FileIcon size={32} color="dim" />
          <Text style={styles.sheetTitle}>Not a Git checkout</Text>
          <Text style={styles.dim}>This folder is not a Git repository, so there is nothing to sync.</Text>
        </View>
      </Phone>
    </Board>
  );
}
function EdgeStates() {
  return (
    <View style={styles.content}>
      <View style={styles.edge}>
        <FileIcon size={24} color="dim" />
        <Text style={styles.section}>Binary file</Text>
        <Text style={[styles.dim, styles.mono]}>assets/logo.png</Text>
        <Text style={styles.dim}>This file is binary and cannot be displayed.</Text>
      </View>
      <View style={styles.edge}>
        <Text style={styles.section}>Diff too large to display</Text>
        <Text style={[styles.dim, styles.mono]}>src/generated/client.ts</Text>
        <Text style={styles.dim}>This diff is too large to draw here.</Text>
      </View>
      <View style={styles.edge}>
        <View style={styles.inline}>
          <Spinner />
          <Text style={styles.section}>Loading diff...</Text>
        </View>
        <Text style={[styles.dim, styles.mono]}>src/app.ts</Text>
      </View>
      <View style={styles.edge}>
        <Text style={[styles.section, styles.red]}>Could not load src/app.ts</Text>
        <Text style={styles.dim}>The diff could not be loaded. Please try again.</Text>
        <Action>Retry</Action>
      </View>
    </View>
  );
}
function FileDiffBoard() {
  return (
    <Board>
      <Phone caption="Unified diff: wrapping code and inline comment" title="File diff">
        <GitReviewView
          {...VIEW_PROPS}
          screen="file"
          path={FILES[0]!.path}
          summary={{ ...VIEW_PROPS.summary!, files: [FILES[1]!, FILES[0]!, FILES[2]!, FILES[3]!] }}
          file={{ path: FILES[0]!.path, hunks: [{ start: 10, rows: ROWS }] }}
          comments={COMMENTS}
        />
      </Phone>
      <Phone caption="Tap selection: lines 13 to 14" title="File diff">
        <FileHeader entry={FILES[0]!} index={1} total={4} />
        <DiffRows
          showInlineComments={false}
          rows={ROWS.slice(0, 6)}
          comments={[COMMENTS[0]!]}
          selection={{ side: 'new', startLine: 13, endLine: 14 }}
        />
        <View style={styles.grow} />
        <CommentSheet range={{ side: 'new', startLine: 13, endLine: 14 }} snippet={SNIPPET} />
      </Phone>
      <Phone caption="File edge states: independent examples" title="File diff">
        <EdgeStates />
      </Phone>
    </Board>
  );
}
function ReviewQueueBoard() {
  return (
    <Board>
      <Phone caption="Review queue" title="Review">
        <GitReviewView {...VIEW_PROPS} screen="review" comments={COMMENTS} />
      </Phone>
      <Phone caption="Discard confirmation" title="Review">
        <CommentCards comments={COMMENTS} />
        <View style={styles.grow} />
        <Footer count={2} discard confirmation />
        <ConfirmSheet discard />
      </Phone>
    </Board>
  );
}
const meta = {
  title: 'Git/Design/Changes (native)',
  component: ChangesBoard,
  tags: ['style-system', 'native'],
};
export default meta;
export const Changes = { render: () => <ChangesBoard /> };
export const FileDiff = { render: () => <FileDiffBoard /> };
export const ReviewQueue = { render: () => <ReviewQueueBoard /> };
export const RebasePaused = {
  render: () => (
    <Board>
      <Phone caption="Rebase paused" title="Changes">
        <View style={styles.content}>
          <RebaseCard conflicts={CONFLICTS} />
        </View>
      </Phone>
    </Board>
  ),
};
export const Playground = { render: () => <ChangesBoard /> };
// Native preview pins dark, so explicit light variants are needed for paired evidence.
function Light({ children }: { children: ReactNode }) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme('light');
  return children;
}
export const ChangesLight = {
  render: () => (
    <Light>
      <ChangesBoard />
    </Light>
  ),
};
export const FileDiffLight = {
  render: () => (
    <Light>
      <FileDiffBoard />
    </Light>
  ),
};
export const ReviewQueueLight = {
  render: () => (
    <Light>
      <ReviewQueueBoard />
    </Light>
  ),
};
export const RebasePausedLight = {
  render: () => (
    <Light>
      <Board>
        <Phone caption="Rebase paused" title="Changes">
          <View style={styles.content}>
            <RebaseCard conflicts={CONFLICTS} />
          </View>
        </Phone>
      </Board>
    </Light>
  ),
};
export const PlaygroundLight = {
  render: () => (
    <Light>
      <ChangesBoard />
    </Light>
  ),
};

const styles = StyleSheet.create((theme) => ({
  board: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    padding: theme.spacing(4),
    gap: theme.spacing(4),
    backgroundColor: theme.colors.bg,
    minHeight: 1000,
  },
  case: { width: 393, gap: theme.spacing(2) },
  phone: {
    height: 880,
    width: 393,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.bg,
    overflow: 'hidden',
  },
  header: {
    height: 64,
    justifyContent: 'center',
    paddingHorizontal: theme.spacing(4),
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderColor: theme.colors.border,
  },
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
  red: { fontSize: theme.fontSize.sm, color: theme.colors.red },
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
  caution: { backgroundColor: theme.colors['tint-yellow'], borderColor: theme.colors['edge-yellow'] },
  failure: { backgroundColor: theme.colors['tint-red'], borderColor: theme.colors['edge-red'] },
  empty: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: theme.spacing(3), padding: theme.spacing(6) },
  divider: { height: 1, backgroundColor: theme.colors.border, marginHorizontal: theme.spacing(4) },
  edge: {
    gap: theme.spacing(2),
    paddingVertical: theme.spacing(4),
    borderBottomWidth: 1,
    borderColor: theme.colors.border,
  },
}));
