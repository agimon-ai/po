import { PoNativeProvider } from '@agimon-ai/po-native-components';
import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { UnistylesRuntime } from 'react-native-unistyles';

import type {} from '../../../../../types/unistyles.native';
import { dynamicWorkflows } from '../_lib/dynamicWorkflowStore.native';
import { StoryChild } from './childConversation.fixture.native';
import { DynamicWorkflowPanel, workflowAgentTab } from './DynamicWorkflowPanel.native';
const meta = {
  title: 'Workflow/DynamicWorkflowPanel (native)',
  component: DynamicWorkflowPanel,
  tags: ['style-system', 'mockup', 'native'],
};
export default meta;
const sessionId = 'workflow-dynamic-story';
const props = slotPropsFixture({ sessionId }).props;
const live = {
  authorization: 'read-only',
  connection: 'connected',
  freshness: 'live',
  authGeneration: 'fixture',
} as const;
dynamicWorkflows.update(sessionId, () => ({
  version: 1,
  revision: 1,
  sessionId,
  runs: [],
  unlinkedAgents: [
    { runId: 'run-7f3a', status: 'completed', session: true },
    { runId: 'run-4c19', status: 'failed' },
  ],
}));
const Child = workflowAgentTab('run-7f3a', true).panel;
export const UnlinkedOnly = {
  render: () => (
    <PoNativeProvider>
      <DynamicWorkflowPanel {...props} ownerLiveStatus={live} />
    </PoNativeProvider>
  ),
};
export const Offline = {
  render: () => (
    <PoNativeProvider>
      <DynamicWorkflowPanel {...props} ownerLiveStatus={{ ...live, connection: 'offline', freshness: 'stale' }} />
    </PoNativeProvider>
  ),
};
function ReadOnlyTarget({ scheme }: { scheme: 'light' | 'dark' }) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  return (
    <PoNativeProvider>
      <Child
        {...props}
        ownerLiveStatus={live}
        resolveSessionLiveStatus={() => live}
        renderChildConversation={(spec) => <StoryChild spec={spec} />}
      />
    </PoNativeProvider>
  );
}

export const DynamicReadOnly = { render: () => <ReadOnlyTarget scheme="light" /> };
export const DynamicReadOnlyDark = { render: () => <ReadOnlyTarget scheme="dark" /> };
