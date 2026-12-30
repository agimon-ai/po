import { builtinTheme, themeCssText } from '@agimon-ai/po-theme';
import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';

import { dynamicWorkflows } from '../_lib/dynamicWorkflowStore';
import { DynamicWorkflowPanel, workflowAgentTab } from './DynamicWorkflowPanel';

const meta = {
  title: 'Workflow/DynamicWorkflowPanel',
  component: DynamicWorkflowPanel,
  tags: ['style-system', 'mockup', 'web'],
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
    <div className="bg-po-bg p-4 text-po-text">
      <DynamicWorkflowPanel {...props} ownerLiveStatus={live} />
    </div>
  ),
};
export const Offline = {
  render: () => (
    <div className="bg-po-bg p-4 text-po-text">
      <DynamicWorkflowPanel {...props} ownerLiveStatus={{ ...live, connection: 'offline', freshness: 'stale' }} />
    </div>
  ),
};
function ReadOnlyTarget({ scheme }: { scheme: 'light' | 'dark' }) {
  return (
    <div className="bg-po-bg p-4 text-po-text">
      <style>{themeCssText(builtinTheme(scheme === 'dark' ? 'po-nord-dark' : 'po-one-light')!)}</style>
      <Child
        {...props}
        ownerLiveStatus={live}
        resolveSessionLiveStatus={() => live}
        renderChildConversation={(spec) => (
          <section>
            <h2>
              {spec.identity.name} {spec.identity.shortId} · {spec.status?.label}
            </h2>
            <p>Checked the six source files.</p>
            <footer>
              {spec.readOnly?.reason} · {spec.readOnly?.action?.label}
            </footer>
          </section>
        )}
      />
    </div>
  );
}

export const DynamicReadOnly = { render: () => <ReadOnlyTarget scheme="light" /> };
export const DynamicReadOnlyDark = { render: () => <ReadOnlyTarget scheme="dark" /> };
