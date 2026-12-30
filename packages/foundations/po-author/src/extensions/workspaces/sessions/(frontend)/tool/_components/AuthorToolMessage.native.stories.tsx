import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { toolMessagePropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { AuthorStoryFrame } from '../../_lib/authorStoryFrame.native';
import { AuthorToolMessage } from './AuthorToolMessage.native';

const meta = {
  title: 'Native/Author/AuthorToolMessage',
  component: AuthorToolMessage,
  tags: ['style-system', 'native', 'mockup'],
};
export default meta;

const ready = toolMessagePropsFixture({
  toolName: 'open_authoring_file',
  sessionId: 'session-1',
  args: { path: 'docs/plan.md' },
  result: { content: [], details: { path: 'docs/plan.md', alias: 'file1' } },
}).props;
function Card({ light = false, props = ready }: { light?: boolean; props?: typeof ready }) {
  return (
    <AuthorStoryFrame scheme={light ? 'light' : 'dark'}>
      <View style={styles.card}>
        <AuthorToolMessage {...props} />
      </View>
    </AuthorStoryFrame>
  );
}
export const Playground = { render: () => <Card /> };
export const ReadyLight = { render: () => <Card light /> };
export const Running = { render: () => <Card props={{ ...ready, running: true, result: null }} /> };
export const Failed = {
  render: () => <Card props={{ ...ready, isError: true, output: 'The file could not be opened.', result: null }} />,
};
export const Unavailable = { render: () => <Card props={{ ...ready, result: { content: [], details: null } }} /> };
export const Describe = {
  render: () => (
    <Card
      props={{
        ...ready,
        toolName: 'describe_author_tools',
        args: {},
        result: {
          content: [
            { type: 'text', text: 'file1: docs/plan.md\nAdd comment: attach review feedback to this document.' },
          ],
          details: {},
        },
      }}
    />
  ),
};
export const Use = {
  render: () => (
    <Card
      props={{
        ...ready,
        toolName: 'use_author_tools',
        args: { name: 'file1/add_comment' },
        result: { content: [{ type: 'text', text: 'Comment added.' }], details: {} },
      }}
    />
  ),
};

const styles = StyleSheet.create((theme: PoNativeTheme) => ({ card: { padding: theme.spacing(4) } }));
