import { runBrowserCallback } from '@agimon-ai/po-core/web';
import { builtinTheme, themeCssText } from '@agimon-ai/po-theme';
import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';

import { STEP_SESSION_PROVENANCE, type WorkflowRunView } from '../../../../../../types/webWorkflows';
import { workflows } from '../../_lib/workflowsStore';
import { StepParentFill } from './StepParentFill';

const STEP_SESSION_ID = 'web-step-parent-child';
const OWNER_SESSION_ID = 'web-step-parent-owner';
const MISSING_STEP_SESSION_ID = 'web-step-parent-missing';

const STEP_RUN: WorkflowRunView = {
  runKey: 'dev-fix-7',
  workspace: 'po',
  displayName: 'dev-fix',
  workflowPath: '.po/workflows/dev-fix.workflow.yaml',
  stage: 'running',
  startedAt: '2026-09-27T10:00:00.000Z',
  ownerSessionId: OWNER_SESSION_ID,
  jobs: [
    {
      name: 'diagnose',
      phase: 'job',
      status: 'running',
      steps: [
        {
          name: 'Diagnose the defect',
          status: 'running',
          ref: { kind: 'session', id: STEP_SESSION_ID, label: 'dev-fix: diagnose > Diagnose the defect' },
        },
      ],
    },
  ],
};

workflows.update(STEP_SESSION_ID, (current) => ({ ...current, parentRuns: [STEP_RUN] }));
workflows.update(MISSING_STEP_SESSION_ID, (current) => ({ ...current, parentRuns: [] }));

const lookups = {
  loading: () => runBrowserCallback<WorkflowRunView[]>(() => undefined),
  unavailable: async () => [],
  denied: async () => undefined,
  error: async () => {
    throw new Error('Offline');
  },
};
function Target({
  sessionId,
  scheme = 'light',
  state = 'unavailable',
}: {
  sessionId: string;
  scheme?: 'light' | 'dark';
  state?: keyof typeof lookups;
}) {
  const slotProps = {
    ...slotPropsFixture({ sessionId }).props,
    sessionContext: {
      sessionId,
      provenance: STEP_SESSION_PROVENANCE,
      parentSessionId: OWNER_SESSION_ID,
    },
  };
  return (
    <div className="bg-po-bg p-4 text-po-text">
      <style>{themeCssText(builtinTheme(scheme === 'dark' ? 'po-nord-dark' : 'po-one-light')!)}</style>
      <StepParentFill {...slotProps} lookupParent={lookups[state]} />
    </div>
  );
}
const meta = { title: 'Workflow/StepParentFill', component: StepParentFill, tags: ['style-system', 'web', 'mockup'] };
export default meta;
export const ParentFound = { render: () => <Target sessionId={STEP_SESSION_ID} /> };
export const Loading = { render: () => <Target sessionId={MISSING_STEP_SESSION_ID} state="loading" /> };
export const Unavailable = { render: () => <Target sessionId={MISSING_STEP_SESSION_ID} /> };
export const Denied = { render: () => <Target sessionId={MISSING_STEP_SESSION_ID} state="denied" /> };
export const RetryableError = { render: () => <Target sessionId={MISSING_STEP_SESSION_ID} state="error" /> };

export const ParentFoundDark = { render: () => <Target scheme="dark" sessionId={STEP_SESSION_ID} /> };
export const LoadingDark = {
  render: () => <Target scheme="dark" sessionId={MISSING_STEP_SESSION_ID} state="loading" />,
};
export const UnavailableDark = { render: () => <Target scheme="dark" sessionId={MISSING_STEP_SESSION_ID} /> };
export const DeniedDark = { render: () => <Target scheme="dark" sessionId={MISSING_STEP_SESSION_ID} state="denied" /> };
export const RetryableErrorDark = {
  render: () => <Target scheme="dark" sessionId={MISSING_STEP_SESSION_ID} state="error" />,
};
