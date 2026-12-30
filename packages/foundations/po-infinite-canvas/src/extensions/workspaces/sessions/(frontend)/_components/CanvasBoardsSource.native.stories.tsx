/*
 * Real native CanvasBoardsViewNative stories: This session + Temporary scratch + Repository,
 * empty state, and isolated repository-search failure in light and dark themes.
 */
import { PoNativeProvider, fontOf } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import type { ReactNode } from 'react';
import { Pressable, Text, View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import type { ArtifactSourceGroupProps, ArtifactSourceRowProps } from '../../../../../types/artifactSource';
import type {} from '../../../../../types/unistyles.native';
import { CanvasBoardsViewNative, type NativeRepositoryBoards } from './CanvasBoardsSource.native';

const NOW = Date.UTC(2026, 9, 22, 9, 0);

const SESSION_BOARDS = [
  { path: 'boards/architecture.canvas.json', name: 'architecture.canvas.json', size: 6200, modifiedAt: NOW - 120_000 },
  { path: 'temporary:ux-journey.canvas.json', name: 'ux-journey.canvas.json', size: 9100, modifiedAt: NOW - 300_000 },
];

const REPO_BOARDS = ['docs/system-map.canvas.json', 'design/mobile-flow.canvas.json'];

function StoryGroup({ title, meta, children }: ArtifactSourceGroupProps) {
  return (
    <View style={styles.group}>
      <View style={styles.groupHeader}>
        <Text style={styles.groupTitle}>{title}</Text>
        {meta ? <Text style={styles.groupMeta}>{meta}</Text> : null}
      </View>
      {children}
    </View>
  );
}

function StoryRow({ label, badge, onPress }: ArtifactSourceRowProps & { onPress?: () => void }) {
  return (
    <Pressable style={styles.row} onPress={onPress}>
      <Text style={styles.rowLabel}>{label}</Text>
      {badge as ReactNode}
    </Pressable>
  );
}

function BoardsSourceStory({
  scheme = 'dark',
  empty = false,
  repoFailed = false,
}: {
  scheme?: 'light' | 'dark';
  empty?: boolean;
  repoFailed?: boolean;
}) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  const repository: NativeRepositoryBoards = repoFailed
    ? { status: 'failed', message: 'Repository search timed out', httpStatus: 503 }
    : { status: 'ready', paths: empty ? [] : REPO_BOARDS };
  return (
    <PoNativeProvider style={styles.frame}>
      <View style={styles.screen}>
        <CanvasBoardsViewNative
          sessionId="story-session"
          items={empty ? [] : SESSION_BOARDS}
          query=""
          now={NOW}
          openInAuthor={() => undefined}
          Group={StoryGroup}
          Tile={() => null}
          Row={StoryRow}
          repository={repository}
          onRetry={() => undefined}
          api={{
            workspaceBoards: async () => (empty ? [] : REPO_BOARDS),
            newBoard: async () => 'boards/board-2.canvas.json',
          }}
        />
      </View>
    </PoNativeProvider>
  );
}

const meta = { title: 'InfiniteCanvas/NativeBoardsSource', tags: ['style-system', 'mockup', 'native'] };
export default meta;

export const Default = { render: () => <BoardsSourceStory /> };
export const Light = { render: () => <BoardsSourceStory scheme="light" /> };
export const Empty = { render: () => <BoardsSourceStory empty /> };
export const RepoSearchFailed = { render: () => <BoardsSourceStory repoFailed /> };

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  frame: { flex: 0, height: 852 },
  screen: { height: 852, backgroundColor: theme.colors.bg, padding: theme.spacing(4) },
  group: { gap: theme.spacing(2) },
  groupHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  groupTitle: { fontFamily: fontOf(theme.fontFamily.sans), fontSize: theme.fontSize.xs, color: theme.colors.dim },
  groupMeta: { fontFamily: fontOf(theme.fontFamily.mono), fontSize: theme.fontSize.xs, color: theme.colors.dim },
  row: {
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: theme.spacing(3),
    borderRadius: theme.borderRadius.md,
    borderWidth: 1,
    borderColor: theme.colors['border-soft'],
    backgroundColor: theme.colors.panel,
  },
  rowLabel: { fontFamily: fontOf(theme.fontFamily.sans), fontSize: theme.fontSize.sm, color: theme.colors.text },
}));
