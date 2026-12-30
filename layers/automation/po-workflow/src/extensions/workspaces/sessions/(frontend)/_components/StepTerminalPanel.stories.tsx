/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * looking for a bare `const meta`, so the export is not named at the point of
 * definition. The slot props come from the contracts package's own testing
 * fixture rather than a hand-rolled stub.
 *
 * The panel attaches a terminal that streams from the runner, which the
 * headless renderer has no backend for. What a story can show is the frame:
 * the header naming the job and step, and the empty terminal body. A customRun
 * step shows its agent session instead; the host's conversation view is a
 * stand-in here, since the headless renderer has no session to draw.
 */
import { bindSessionApiWorkspace } from '@agimon-ai/po-core/web';
import { builtinTheme, themeCssText } from '@agimon-ai/po-theme';
import { Button, Dot, EmptyState, StatusBadge, Input } from '@agimon-ai/po-web-components';
import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';

import type { DynamicWorkflowRun } from '../../../../../types/dynamicWorkflow';
import type { WorkflowRunView } from '../../../../../types/webWorkflows';
import { dynamicWorkflows } from '../_lib/dynamicWorkflowStore';
import { workflows } from '../_lib/workflowsStore';
import { MIXED_WORKFLOW, STOPPED_WORKFLOW } from './dynamicWorkflow.fixtures';
import { StepTerminalPanel, type StepTabTarget } from './StepTerminalPanel';

/*
 * The cockpit host resolves which workspace owns a session, and a story has no
 * host. Without this the generated client throws while building its first URL,
 * which happens inside the effect this story's component runs on mount.
 */
bindSessionApiWorkspace(() => 'stories');

const props = slotPropsFixture({ sessionId: 'step-terminal' }).props;

const AGENT_SESSION_ID = 'step-conversation';
function agentRun(stepSessionId: string): WorkflowRunView {
  return {
    runKey: 'dev-fix-7',
    workspace: 'po',
    displayName: 'dev-fix-7',
    workflowPath: 'automations/workflows/dev-fix.workflow.yml',
    stage: 'running',
    startedAt: '2026-09-27T10:00:00.000Z',
    jobs: [
      {
        name: 'diagnose',
        phase: 'job',
        status: 'running',
        steps: [
          {
            name: 'Diagnose the defect',
            status: 'running',
            ref: { kind: 'session', id: stepSessionId, label: 'dev-fix: diagnose > Diagnose the defect' },
          },
        ],
      },
    ],
  };
}
const transcript = (sessionId: string) => (
  <div className="flex flex-col gap-2 p-3 text-sm text-po-text">
    <span className="text-2xs text-po-dim uppercase tracking-widest">conversation of {sessionId}</span>
    <span>Reproducing the login failure with the smallest request that triggers it.</span>
    <span className="text-po-dim">read src/auth/session.ts</span>
  </div>
);
/**
 * A customRun step whose agent fanned out with dynamicWorkflow. Each story owns its own sessions,
 * and only finished runs are used: a running one ticks against the wall clock.
 */
function seedAgentStep(ownerSessionId: string, stepSessionId: string, runs: DynamicWorkflowRun[]) {
  workflows.update(ownerSessionId, (current) => ({
    ...current,
    runs: [{ ...agentRun(stepSessionId), ownerSessionId, runId: 'generation-1' }],
  }));
  dynamicWorkflows.update(stepSessionId, () => ({ version: 1, revision: 1, sessionId: stepSessionId, runs }));
  return slotPropsFixture({ sessionId: ownerSessionId, sessionTranscript: transcript }).props;
}
const agentProps = seedAgentStep(AGENT_SESSION_ID, 'child-session', [MIXED_WORKFLOW]);
const mixedProps = seedAgentStep('step-dynamic-mixed', 'child-dynamic-mixed', [MIXED_WORKFLOW]);
const stoppedProps = seedAgentStep('step-dynamic-stopped', 'child-dynamic-stopped', [STOPPED_WORKFLOW]);
const noRunsProps = seedAgentStep('step-dynamic-none', 'child-dynamic-none', []);
const agentTarget: StepTabTarget = {
  workspace: 'po',
  runKey: 'dev-fix-7',
  job: 'diagnose',
  step: 'Diagnose the defect',
};

const target: StepTabTarget = {
  workspace: 'po',
  runKey: 'release-14',
  job: 'build',
  step: 'pnpm build',
};

const jobOnly: StepTabTarget = {
  workspace: 'po',
  runKey: 'release-14',
  job: 'test',
};

const meta = {
  title: 'Workflow/StepTerminalPanel',
  component: StepTerminalPanel,
  tags: ['style-system'],
};

export default meta;

export const Playground = {
  render: () => (
    <div className="flex flex-col gap-6 bg-po-bg p-6">
      <div className="flex flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">job and step</span>
        <div className="h-56 w-full max-w-3xl rounded-md border border-po-border bg-po-deep">
          <StepTerminalPanel {...props} target={target} />
        </div>
      </div>

      <div className="flex flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">customRun step as an agent session</span>
        <div className="flex h-56 w-full max-w-3xl flex-col rounded-md border border-po-border bg-po-deep">
          <StepTerminalPanel {...agentProps} target={agentTarget} />
        </div>
      </div>

      <div className="flex flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">job with no step named</span>
        <div className="h-56 w-full max-w-3xl rounded-md border border-po-border bg-po-deep">
          <StepTerminalPanel {...props} target={jobOnly} />
        </div>
      </div>
    </div>
  ),
};

function StepWithDynamicRuns({
  slotProps,
  scheme = 'light',
}: {
  slotProps: typeof agentProps;
  scheme?: 'light' | 'dark';
}) {
  return (
    <div className="min-h-screen w-screen bg-po-bg p-6 font-sans text-po-text">
      <style>{themeCssText(builtinTheme(scheme === 'dark' ? 'po-nord-dark' : 'po-one-light')!)}</style>
      <div className="flex h-160 w-full max-w-3xl flex-col rounded-md border border-po-border bg-po-deep">
        <StepTerminalPanel {...slotProps} target={agentTarget} />
      </div>
    </div>
  );
}

/** The step's conversation on top, the dynamic workflows its agent started below it. */
export const WithDynamicRuns = {
  tags: ['mockup'],
  render: () => <StepWithDynamicRuns slotProps={mixedProps} />,
};
export const WithDynamicRunsDark = {
  tags: ['mockup'],
  render: () => <StepWithDynamicRuns slotProps={mixedProps} scheme="dark" />,
};
export const WithStoppedDynamicRun = {
  tags: ['mockup'],
  render: () => <StepWithDynamicRuns slotProps={stoppedProps} />,
};
/** A step whose agent never fanned out shows only its conversation. */
export const WithoutDynamicRuns = {
  tags: ['mockup'],
  render: () => <StepWithDynamicRuns slotProps={noRunsProps} />,
};

interface TerminalStateCardProps {
  label: string;
  dot: 'yellow' | 'green' | 'red' | 'muted';
  badgeTone: 'running' | 'ok' | 'error' | 'neutral';
  badgeLabel: string;
  action?: { label: string; variant: 'primary' | 'outline' };
  body: string;
  isError?: boolean;
}

const TERMINAL_STATES: TerminalStateCardProps[] = [
  {
    label: 'Connecting / reconnecting',
    dot: 'yellow',
    badgeTone: 'running',
    badgeLabel: 'Reconnecting',
    body: 'Reattaching terminal stream for build > pnpm build...',
  },
  {
    label: 'Viewer mode (read-only)',
    dot: 'green',
    badgeTone: 'neutral',
    badgeLabel: 'Viewing',
    action: { label: 'Take control', variant: 'outline' },
    body: '> @agimon-ai/po-workflow@0.4.0 build\n> tsup src/index.ts\nESM Build start...',
  },
  {
    label: 'In control (interactive)',
    dot: 'green',
    badgeTone: 'ok',
    badgeLabel: 'In control',
    action: { label: 'Release control', variant: 'outline' },
    body: 'Enter OTP for npm publish: _',
  },
  {
    label: 'Ended (exit 0)',
    dot: 'muted',
    badgeTone: 'ok',
    badgeLabel: 'Completed',
    body: 'Build succeeded in 14.2s. Terminal session closed.',
  },
  {
    label: 'Connection error',
    dot: 'red',
    badgeTone: 'error',
    badgeLabel: 'Disconnected',
    body: 'Lost connection to the runner terminal.',
    isError: true,
  },
];

function TerminalStatesGallery({ scheme = 'light' }: { scheme?: 'light' | 'dark' }) {
  return (
    <div className="min-h-screen w-screen bg-po-bg p-6 font-sans text-po-text">
      <style>{themeCssText(builtinTheme(scheme === 'dark' ? 'po-nord-dark' : 'po-one-light')!)}</style>
      <div className="flex max-w-3xl flex-col gap-4">
        {TERMINAL_STATES.map((state) => (
          <div key={state.label} className="overflow-hidden rounded-md border border-po-border bg-po-deep">
            <div className="flex items-center justify-between gap-2 border-b border-po-border bg-po-panel px-3 py-2">
              <div className="flex min-w-0 items-center gap-2">
                <Dot tone={state.dot} />
                <span className="truncate text-sm font-medium text-po-hi">build &gt; pnpm build</span>
                <StatusBadge tone={state.badgeTone}>{state.badgeLabel}</StatusBadge>
              </div>
              {state.action ? (
                <Button size="sm" variant={state.action.variant}>
                  {state.action.label}
                </Button>
              ) : null}
            </div>
            {state.isError ? (
              <div className="p-4">
                <EmptyState
                  tone="error"
                  title="Terminal disconnected"
                  description={state.body}
                  action={{ label: 'Retry', onAction: () => undefined }}
                />
              </div>
            ) : (
              <pre className="whitespace-pre-wrap p-3 font-mono text-xs text-po-text">{state.body}</pre>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

export const TerminalStates = {
  tags: ['style-system', 'mockup', 'web'],
  render: () => <TerminalStatesGallery scheme="light" />,
};

export const TerminalStatesDark = {
  tags: ['style-system', 'mockup', 'web'],
  render: () => <TerminalStatesGallery scheme="dark" />,
};

const live = {
  authorization: 'interactive',
  connection: 'connected',
  freshness: 'live',
  authGeneration: 'fixture',
} as const;
function Embedded({ viewer = false }: { viewer?: boolean }) {
  return (
    <StepTerminalPanel
      {...mixedProps}
      target={agentTarget}
      ownerLiveStatus={{ ...live, authorization: viewer ? 'read-only' : 'interactive' }}
      resolveSessionLiveStatus={() => live}
      renderChildConversation={(spec) => (
        <section className="flex flex-col gap-3 bg-po-bg p-4 text-po-text">
          <h2>
            {spec.identity.name} {spec.identity.shortId}
          </h2>
          {transcript('child-dynamic-mixed')}
          {spec.steer ? (
            <Input className="w-full" aria-label={spec.steer.placeholder} placeholder={spec.steer.placeholder} />
          ) : (
            <p>{spec.readOnly?.reason}</p>
          )}
          {spec.footer}
        </section>
      )}
    />
  );
}
export const WorkflowStepEmbedded = { tags: ['mockup'], render: () => <Embedded /> };
export const OwnerReadOnly = { tags: ['mockup'], render: () => <Embedded viewer /> };
