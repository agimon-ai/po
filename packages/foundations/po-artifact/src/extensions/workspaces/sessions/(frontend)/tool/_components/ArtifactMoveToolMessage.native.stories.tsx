import { PoNativeProvider } from '@agimon-ai/po-native-components';
/*
 * Real native ArtifactMoveToolMessage stories: running, moved with Open in Space, partial move, and failure.
 */
import { toolMessagePropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import type {} from '../../../../../../types/unistyles.native';
import { ArtifactMoveToolMessage } from './ArtifactMoveToolMessage.native';

const storyProps = (overrides: Omit<Parameters<typeof toolMessagePropsFixture>[0], 'toolName'> = {}) => ({
  ...toolMessagePropsFixture({
    toolName: 'artifacts_move_to_space',
    args: { path: 'plans/launch-plan.md', space: 'personal' },
    ...overrides,
  }).props,
  openPage: () => undefined,
});

function MoveToolStory({
  scheme = 'dark',
  overrides,
}: {
  scheme?: 'light' | 'dark';
  overrides?: Omit<Parameters<typeof toolMessagePropsFixture>[0], 'toolName'>;
}) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  return (
    <PoNativeProvider style={styles.frame}>
      <View style={styles.screen}>
        <ArtifactMoveToolMessage {...storyProps(overrides)} />
      </View>
    </PoNativeProvider>
  );
}

const meta = { title: 'Artifacts/NativeMoveToolMessage', tags: ['style-system', 'mockup', 'native'] };
export default meta;

export const Moved = {
  render: () => (
    <MoveToolStory
      overrides={{
        result: { content: [], details: { reference: '@space:personal/launch-plan.md' } },
      }}
    />
  ),
};

export const MovedLight = {
  render: () => (
    <MoveToolStory
      scheme="light"
      overrides={{
        result: { content: [], details: { reference: '@space:personal/launch-plan.md' } },
      }}
    />
  ),
};

export const PartialMove = {
  render: () => (
    <MoveToolStory
      overrides={{
        result: { content: [], details: { reference: '@space:personal/launch-plan.md', partial: 'Source retained' } },
      }}
    />
  ),
};

export const Running = {
  render: () => <MoveToolStory overrides={{ running: true }} />,
};

export const Failed = {
  render: () => <MoveToolStory overrides={{ isError: true }} />,
};

const styles = StyleSheet.create((theme) => ({
  frame: { flex: 0, height: 320 },
  screen: { padding: theme.spacing(4), backgroundColor: theme.colors.bg },
}));
