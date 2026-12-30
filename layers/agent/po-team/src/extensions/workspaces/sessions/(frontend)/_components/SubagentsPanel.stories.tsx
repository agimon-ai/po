import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';

import type { SubagentRun } from '../../../../../types/webSubagents';
import { subagents } from '../_lib/subagentsStore';
import { SubagentsPanel } from './SubagentsPanel';

const NOW = Date.now();
const MINUTE = 60_000;

const run = (overrides: Partial<SubagentRun> & Pick<SubagentRun, 'runId' | 'agent' | 'state'>): SubagentRun => ({
  rawState: overrides.state,
  task: 'Task #5: Planning draft A: AgentConfig service and discovery port',
  cwd: '/Users/dev/workspace/po',
  startedAt: NOW - 7 * MINUTE,
  lastUpdate: NOW,
  tail: [],
  model: 'anthropic/claude-opus-5-5',
  ...overrides,
});

const FLEET_RUNS: SubagentRun[] = [
  run({
    runId: 'run-a',
    agent: 'planner-a',
    identity: 'faris-planner-a-1',
    state: 'running',
    toolCount: 45,
    tokens: 9_641_896,
  }),
  run({
    runId: 'run-b',
    agent: 'planner-b',
    identity: 'gita-planner-b-2',
    state: 'running',
    toolCount: 34,
    tokens: 7_610_056,
  }),
  run({
    runId: 'run-c',
    agent: 'po-tester',
    identity: 'kira-po-tester-3',
    state: 'running',
    promptWithheld: true,
    toolCount: 35,
    tokens: 2_104_330,
  }),
  run({
    runId: 'run-d',
    agent: 'po-developer',
    identity: 'jonas-po-developer-4',
    state: 'failed',
    toolCount: 52,
    tokens: 4_002_118,
    error: 'vitest exited with code 1',
  }),
];

subagents.update('fleet', (current) => ({ ...current, loaded: true, runs: FLEET_RUNS }));
subagents.update('fleet-empty', (current) => ({ ...current, loaded: true, runs: [] }));
subagents.update('fleet-details', (current) => ({
  ...current,
  loaded: true,
  runs: FLEET_RUNS,
  openRunId: 'run-a',
}));
subagents.update('fleet-stopping', (current) => ({
  ...current,
  loaded: true,
  runs: FLEET_RUNS,
  stopRequested: ['run-a'],
}));

/** Stands in for the host's timeline, which a story cannot mount. */
const thread = (runId: string) => (
  <div className="flex flex-col gap-2 px-3 py-2 text-sm text-po-dim">
    <span>Reading the service layout for {runId}…</span>
    <span className="rounded-md border border-po-border-soft px-2 py-1.5 text-po-text">
      bash · grep -rn AgentConfig
    </span>
    <span>Defining the TeamAgentConfig interface…</span>
  </div>
);

const meta = {
  title: 'Team/SubagentsPanel',
  component: SubagentsPanel,
  tags: ['style-system'],
};
export default meta;

/** Fluid-width container so 1200x800 (two columns) and 390x844 (single column) reflect real viewport layout. */
export const FluidGrid = {
  render: () => (
    <div className="flex min-h-screen w-screen bg-po-bg">
      <SubagentsPanel
        {...slotPropsFixture({ sessionId: 'fleet', thread }).props}
        sessionContext={{ sessionId: 'fleet' }}
      />
    </div>
  ),
};

export const Empty = {
  render: () => (
    <div className="flex min-h-screen w-screen bg-po-bg">
      <SubagentsPanel
        {...slotPropsFixture({ sessionId: 'fleet-empty', thread }).props}
        sessionContext={{ sessionId: 'fleet-empty' }}
      />
    </div>
  ),
};

export const DetailsOpen = {
  render: () => (
    <div className="flex min-h-screen w-screen bg-po-bg">
      <SubagentsPanel
        {...slotPropsFixture({ sessionId: 'fleet-details', thread }).props}
        sessionContext={{ sessionId: 'fleet-details' }}
      />
    </div>
  ),
};

export const StopError = {
  render: () => (
    <div className="flex min-h-screen w-screen bg-po-bg">
      <SubagentsPanel
        {...slotPropsFixture({ sessionId: 'fleet-stopping', thread }).props}
        sessionContext={{ sessionId: 'fleet-stopping' }}
      />
    </div>
  ),
};
