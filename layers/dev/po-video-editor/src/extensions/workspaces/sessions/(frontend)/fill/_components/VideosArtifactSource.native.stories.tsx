import { PoNativeProvider, fontOf } from '@agimon-ai/po-native-components';
import { Pressable, Text, View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import type { ArtifactSourceRowProps } from '../../../../../../types/artifactSource';
import type {} from '../../../../../../types/unistyles.native';
import { VideosArtifactViewNative, type VideosArtifactViewNativeProps } from './VideosArtifactSource.native';

const NOW = Date.UTC(2026, 11, 6, 10, 0);

const SAMPLE_ITEMS = [
  {
    path: 'videos/launch/launch.hyperframes.html',
    name: 'launch.hyperframes.html',
    size: 4200,
    modifiedAt: NOW - 60_000,
  },
  {
    path: 'videos/launch/renders/launch_2026-12-06_14-32-05.mp4',
    name: 'launch_2026-12-06_14-32-05.mp4',
    size: 4_800_000,
    modifiedAt: NOW - 30_000,
  },
];

function StoryRow({ label }: ArtifactSourceRowProps) {
  return (
    <Pressable style={styles.row}>
      <Text style={styles.rowLabel}>{label}</Text>
      <Text style={styles.rowAge}>1m ago</Text>
    </Pressable>
  );
}

function Harness(props: Partial<VideosArtifactViewNativeProps> & { scheme?: 'light' | 'dark' }) {
  const { scheme = 'dark', ...rest } = props;
  UnistylesRuntime.setTheme(scheme);
  return (
    <PoNativeProvider>
      <View style={styles.frame}>
        <VideosArtifactViewNative
          sessionId="s1"
          now={NOW}
          query=""
          Row={StoryRow}
          items={SAMPLE_ITEMS}
          repositoryStatus="ready"
          repositoryItems={[{ path: 'marketing/demo/demo.hyperframes.html', name: 'demo.hyperframes.html' }]}
          repositoryBounded
          onOpenNewVideo={() => undefined}
          onOpenRepositoryItem={() => undefined}
          {...rest}
        />
      </View>
    </PoNativeProvider>
  );
}

const styles = StyleSheet.create((theme) => ({
  frame: { flex: 1, backgroundColor: theme.colors.bg },
  row: {
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: theme.spacing(3),
  },
  rowLabel: { fontFamily: fontOf(theme.fontFamily.sans), fontSize: theme.fontSize.base, color: theme.colors.hi },
  rowAge: { fontFamily: fontOf(theme.fontFamily.sans), fontSize: theme.fontSize.xs, color: theme.colors.dim },
}));

export default {
  title: 'VideoEditor/Native/VideosArtifactSource',
  component: Harness,
};

export const GroupedProjects = () => <Harness />;
export const Empty = () => <Harness items={[]} repositoryItems={[]} />;
export const RepositoryUnavailable = () => <Harness repositoryItems={[]} repositoryStatus="unavailable" />;
export const NewVideoSheet = () => (
  <Harness newSheet={{ open: true, title: 'Launch Teaser', state: { status: 'idle' } }} />
);
export const NewVideoCollision = () => (
  <Harness
    newSheet={{
      open: true,
      title: 'Launch',
      state: { status: 'error', code: 'project_exists', message: 'A project already exists at videos/launch/.' },
    }}
  />
);
export const NewVideoLostResponse = () => (
  <Harness newSheet={{ open: true, title: 'Launch', state: { status: 'lost_response', slug: 'launch' } }} />
);
