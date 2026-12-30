import { PoNativeProvider } from '@agimon-ai/po-native-components';
import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { UnistylesRuntime } from 'react-native-unistyles';

import type {} from '../../../../../types/unistyles.native';
import { dynamicWorkflows } from '../_lib/dynamicWorkflowStore.native';
import { workflows } from '../_lib/workflowsStore.native';
import { running } from '../dock/_components/workflowDock.fixtures';
import { StoryChild } from './childConversation.fixture.native';
import { WorkflowStep } from './WorkflowPanel.native';
const meta = {
  title: 'Workflow/WorkflowStepEmbedded (native)',
  component: WorkflowStep,
  tags: ['style-system', 'native', 'mockup'],
};
export default meta;
const owner = 'workflow-dock';
const child = 'step-1';
const props = slotPropsFixture({ sessionId: owner }).props;
const live = {
  authorization: 'interactive',
  connection: 'connected',
  freshness: 'live',
  authGeneration: 'fixture',
} as const;
workflows.update(owner, (state) => ({
  ...state,
  runs: [{ ...running, runId: 'generation-1', ownerSessionId: owner }],
}));
dynamicWorkflows.update(child, () => ({
  version: 1,
  revision: 1,
  sessionId: child,
  runs: [],
  unlinkedAgents: [{ runId: 'run-8f21', status: 'completed' }],
}));
function Target({ viewer = false, scheme = 'light' }: { viewer?: boolean; scheme?: 'light' | 'dark' }) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  return (
    <PoNativeProvider>
      <WorkflowStep
        {...props}
        workspace={running.workspace}
        runKey={running.routeKey ?? running.runKey}
        job="build"
        step="edit token.ts"
        tabId="embedded-story"
        ownerLiveStatus={{ ...live, authorization: viewer ? 'read-only' : 'interactive' }}
        resolveSessionLiveStatus={() => live}
        renderChildConversation={(spec) => <StoryChild spec={spec} />}
      />
    </PoNativeProvider>
  );
}
export const WorkflowStepEmbedded = { render: () => <Target /> };
export const ReadOnly = { render: () => <Target viewer /> };
export const WorkflowStepEmbeddedDark = { render: () => <Target scheme="dark" /> };
export const ReadOnlyDark = { render: () => <Target viewer scheme="dark" /> };
