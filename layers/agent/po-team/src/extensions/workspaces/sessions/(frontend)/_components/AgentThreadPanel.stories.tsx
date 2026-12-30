import { builtinTheme, themeCssVariables } from '@agimon-ai/po-theme';
import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import type { CSSProperties } from 'react';
import type { ReactNode } from 'react';

import type { SubagentRun } from '../../../../../types/webSubagents';
import { subagents } from '../_lib/subagentsStore';
import { AgentThreadPanel } from './AgentThreadPanel';
import { AgentThreadView } from './AgentThreadView';
import { RunControl, RunElapsed } from './RunControl';
import { SubagentsPanel } from './SubagentsPanel';
import { threadScenario } from './threadScenario.fixture';

const NOW = Date.now();
const MINUTE = 60_000;

const run = (overrides: Partial<SubagentRun> & Pick<SubagentRun, 'runId' | 'agent' | 'state'>): SubagentRun => ({
  rawState: overrides.state,
  task: 'review the team stories\nand file anything that will not mount',
  cwd: '/Users/dev/workspace/po',
  startedAt: NOW - 7 * MINUTE,
  lastUpdate: NOW,
  tail: [],
  tokens: 48_250,
  toolCount: 14,
  thinking: 'high',
  ...overrides,
});

const LIVE_RUN = run({
  runId: 'run-8f21',
  agent: 'reviewer',
  identity: 'faris-reviewer-1',
  state: 'running',
  model: 'anthropic/claude-sonnet-4-5',
});

subagents.update('thread-live', (current) => ({ ...current, loaded: true, runs: [LIVE_RUN] }));
subagents.update('thread-stopping', (current) => ({
  ...current,
  loaded: true,
  runs: [run({ runId: 'run-8f22', agent: 'tester', state: 'running' })],
  stopRequested: ['run-8f22'],
}));
subagents.update('thread-done', (current) => ({
  ...current,
  loaded: true,
  runs: [
    run({
      runId: 'run-8f14',
      agent: 'reviewer',
      state: 'done',
      endedAt: NOW - MINUTE,
      summary: 'two defects filed',
    }),
  ],
}));
subagents.update('thread-gone', (current) => ({ ...current, loaded: true, runs: [] }));

const thread = (threadId: string): ReactNode => (
  <div className="min-h-0 flex-1 overflow-auto px-6 py-4 text-xs text-po-dim">
    <p className="text-po-faint">transcript of {threadId}</p>
    <p className="pt-2 text-po-text">read packages/core/po-core/src/services/testing/slotProps.ts</p>
    <p className="pt-1 text-po-text">the fixture already builds every slot prop, so the story stays honest</p>
  </div>
);

const meta = {
  title: 'Team/AgentThreadPanel',
  component: AgentThreadPanel,
  tags: ['style-system', 'mockup'],
};

export default meta;

export const Running = {
  render: () => (
    <div className="flex h-[760px] w-full bg-po-bg">
      <AgentThreadPanel
        {...slotPropsFixture({ sessionId: 'thread-live', thread }).props}
        runId="run-8f21"
        canInteract
      />
    </div>
  ),
};

export const RunDetailsOpen = {
  render: () => (
    <div className="flex h-[760px] w-full bg-po-bg">
      <AgentThreadView
        run={LIVE_RUN}
        gone={false}
        elapsed={<RunElapsed run={LIVE_RUN} />}
        stopControl={<RunControl sessionId="thread-live" run={LIVE_RUN} stopping={false} />}
        onAllAgents={() => {}}
        thread={thread('run-8f21')}
        canSteer
        stopping={false}
        guidance=""
        sending={false}
        onGuidanceChange={() => {}}
        onSubmit={() => {}}
        initialInfoOpen
      />
    </div>
  ),
};

export const Gone = {
  render: () => (
    <div className="flex h-[760px] w-full bg-po-bg">
      <AgentThreadPanel {...slotPropsFixture({ sessionId: 'thread-gone', thread }).props} runId="run-8f09xyz" />
    </div>
  ),
};

export const SteerError = {
  render: () => (
    <div className="flex h-[760px] w-full bg-po-bg">
      <AgentThreadView
        run={LIVE_RUN}
        gone={false}
        elapsed={<RunElapsed run={LIVE_RUN} />}
        stopControl={<RunControl sessionId="thread-live" run={LIVE_RUN} stopping={false} />}
        onAllAgents={() => {}}
        thread={thread('run-8f21')}
        canSteer
        stopping={false}
        guidance="Skip the layout pass and check the empty states."
        sending={false}
        error="Run is no longer accepting steering messages."
        onGuidanceChange={() => {}}
        onSubmit={() => {}}
      />
    </div>
  ),
};

function scenario(name: string, dark = false) {
  const theme = builtinTheme(dark ? 'po-nord-dark' : 'po-bloom-light');
  const style = theme ? ({ ...themeCssVariables(theme), colorScheme: theme.scheme } as CSSProperties) : undefined;
  const data = threadScenario(name);
  const sessionId = 'thread-' + name;
  subagents.update(sessionId, (state) => ({ ...state, ...data.fleet }));
  const props = {
    ...slotPropsFixture({ sessionId, thread }).props,
    canInteract: data.status.authorization === 'interactive',
    ownerLiveStatus: data.status,
    renderChildConversation: undefined,
  };
  return {
    render: () => (
      <div style={style} className="flex h-[760px] w-screen bg-po-bg text-po-text">
        {data.overview ? (
          <SubagentsPanel {...props} />
        ) : (
          <AgentThreadPanel
            {...props}
            runId="run-8f21"
            initialReceipt={data.receipt}
            initialInfoOpen={name === 'PromptWithheld'}
            initialConfirm={name === 'StopConfirmation'}
            initialRun={name === 'StoppingFeedGap' ? data.run : undefined}
          />
        )}
      </div>
    ),
  };
}
export const IdenticalTasks = scenario('IdenticalTasks');
export const PromptWithheld = scenario('PromptWithheld');
export const ReadOnlyViewer = scenario('ReadOnlyViewer');
export const ReadRevoked = scenario('ReadRevoked');
export const SteerDelivered = scenario('SteerDelivered');
export const SteerLegacyResumed = scenario('SteerLegacyResumed');
export const SteerUnconfirmed = scenario('SteerUnconfirmed');
export const SteerLostResponse = scenario('SteerLostResponse');
export const SteerRejected = scenario('SteerRejected');
export const StopConfirmation = scenario('StopConfirmation');
export const StopUncertain = scenario('StopUncertain');
export const StoppingFeedGap = scenario('StoppingFeedGap');
export const FailedOnlyFleet = scenario('FailedOnlyFleet');
export const Offline = scenario('Offline');
export const Finished = scenario('Finished');

export const ReadOnlyViewerDark = scenario('ReadOnlyViewer', true);

export const StopConfirmationDark = scenario('StopConfirmation', true);

export const SteerUnconfirmedDark = scenario('SteerUnconfirmed', true);
