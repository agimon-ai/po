import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';

import type { SubagentRun } from '../../../../../../types/webSubagents';
import { subagents } from '../../_lib/subagentsStore';
import { AgentsActivitySection } from './AgentsActivitySection';

const NOW = Date.now();
const MINUTE = 60_000;

const run = (overrides: Partial<SubagentRun> & Pick<SubagentRun, 'runId' | 'agent' | 'state'>): SubagentRun => ({
  rawState: overrides.state,
  task: 'review the team stories',
  cwd: '/Users/dev/workspace/po',
  startedAt: NOW - 4 * MINUTE,
  lastUpdate: NOW,
  tail: [],
  ...overrides,
});

subagents.update('agents-idle', (current) => ({ ...current, loaded: true, runs: [] }));
subagents.update('agents-busy', (current) => ({
  ...current,
  loaded: true,
  runs: [
    run({
      runId: 'run-8f21',
      agent: 'reviewer',
      identity: 'faris-reviewer-1',
      state: 'running',
      startedAt: NOW - 7 * MINUTE,
      currentTool: 'read · packages/core/po-core',
      toolCount: 24,
    }),
    run({
      runId: 'run-8f22',
      agent: 'tester',
      state: 'failed',
      startedAt: NOW - 2 * MINUTE,
      toolCount: 6,
      error: 'vitest exited with code 1',
    }),
    run({ runId: 'run-8f23', agent: 'scout', state: 'queued', startedAt: NOW, toolCount: 0 }),
    run({ runId: 'run-8f14', agent: 'reviewer', state: 'done', summary: 'two defects filed' }),
  ],
}));

const meta = {
  title: 'Team/AgentsActivitySection',
  component: AgentsActivitySection,
  tags: ['style-system'],
};

export default meta;

export const Loading = {
  render: () => (
    <div className="flex max-w-lg flex-col gap-4 bg-po-bg p-4">
      <div className="rounded-md border border-po-border-soft bg-po-panel p-2">
        <AgentsActivitySection
          {...slotPropsFixture({ sessionId: 'agents-loading' }).props}
          sessionContext={{ sessionId: 'agents-loading' }}
        />
      </div>
    </div>
  ),
};

export const Idle = {
  render: () => (
    <div className="flex max-w-lg flex-col gap-4 bg-po-bg p-4">
      <div className="rounded-md border border-po-border-soft bg-po-panel p-2">
        <AgentsActivitySection
          {...slotPropsFixture({ sessionId: 'agents-idle' }).props}
          sessionContext={{ sessionId: 'agents-idle' }}
        />
      </div>
    </div>
  ),
};

export const RunningAndFailed = {
  render: () => (
    <div className="flex max-w-lg flex-col gap-4 bg-po-bg p-4">
      <div className="rounded-md border border-po-border-soft bg-po-panel p-2">
        <AgentsActivitySection
          {...slotPropsFixture({ sessionId: 'agents-busy' }).props}
          sessionContext={{ sessionId: 'agents-busy' }}
        />
      </div>
    </div>
  ),
};
