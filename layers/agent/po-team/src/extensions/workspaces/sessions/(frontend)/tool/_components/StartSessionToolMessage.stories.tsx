import { builtinTheme, themeCssVariables } from '@agimon-ai/po-theme';
import { toolMessagePropsFixture } from '@agimon-ai/po-web-dashboard/testing';

import { StartSessionToolMessage } from './StartSessionToolMessage';

const meta = {
  title: 'Team/StartSessionToolMessage',
  component: StartSessionToolMessage,
  tags: ['style-system', 'mockup'],
};
export default meta;

function Cards() {
  return (
    <div className="flex max-w-4xl flex-col gap-6 bg-po-bg p-6">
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
    </div>
  );
}
export const Playground = { render: () => <Cards /> };

export const Dark = {
  render: () => (
    <div style={themeCssVariables(builtinTheme('po-nord-dark')!)}>
      <Cards />
    </div>
  ),
};
