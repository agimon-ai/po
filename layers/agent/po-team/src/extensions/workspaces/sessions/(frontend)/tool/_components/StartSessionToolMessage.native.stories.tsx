import { PoNativeProvider } from '@agimon-ai/po-native-components';
import { toolMessagePropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { View } from 'react-native';
import { UnistylesRuntime } from 'react-native-unistyles';

import { StartSessionToolMessage } from './StartSessionToolMessage.native';

const meta = {
  title: 'Native/Team/StartSessionToolMessage',
  component: StartSessionToolMessage,
  tags: ['style-system', 'mockup', 'native'],
};
export default meta;

function Cards() {
  return (
    <View>
      {[
        { withOpenSession: true },
        { workspaceId: 'workspace-review', withOpenSession: false },
        { promptError: 'Initial prompt failed: model rate limit reached', withOpenSession: true },
        { running: true },
        { isError: true },
      ].map((state, index) => {
        const base = toolMessagePropsFixture({
          toolName: 'start_session',
          args: {
            name: 'Release review',
            brief: 'Review the release checks and report any blockers.',
            ...('workspaceId' in state && state.workspaceId ? { workspaceId: state.workspaceId } : {}),
          },
          result: {
            content: [{ type: 'text', text: 'Session started' }],
            details: {
              sessionId: 'session-review-001',
              ...('promptError' in state && state.promptError ? { promptError: state.promptError } : {}),
            },
          },
          output: state.isError ? 'Workspace is unavailable' : 'Session started',
          running: state.running ?? false,
          isError: state.isError ?? false,
        }).props;
        return (
          <StartSessionToolMessage key={index} {...base} openSession={state.withOpenSession ? () => {} : undefined} />
        );
      })}
    </View>
  );
}
function Preview({ scheme }: { scheme: 'light' | 'dark' }) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  return (
    <PoNativeProvider>
      <Cards />
    </PoNativeProvider>
  );
}
export const Playground = { render: () => <Preview scheme="dark" /> };
export const Light = { render: () => <Preview scheme="light" /> };
