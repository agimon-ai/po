/* Approved target fixtures. Uses the production compact view without stores or routing. */
import { PoNativeProvider } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { useState } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import type {} from '../../../../../types/unistyles.native';
import type { SubagentRun } from '../../../../../types/webSubagents';
import { CompactAgents, CompactRunDetails, type CompactAgentAction as Action } from './CompactAgents.native';
const PHONE_WIDTH = 402;
const PHONE_HEIGHT = 852;
const NOW = Date.UTC(2026, 6, 1, 12);
const MINUTE = 60_000;
type Scheme = 'light' | 'dark';

const run = (
  overrides: Pick<SubagentRun, 'runId' | 'agent' | 'state' | 'task'> & Partial<SubagentRun>,
): SubagentRun => ({
  rawState: overrides.state,
  cwd: '/Users/dev/workspace/po',
  startedAt: NOW - 8 * MINUTE,
  lastUpdate: NOW,
  tail: [],
  model: 'anthropic/claude-sonnet-5',
  ...overrides,
});

const RUNS: readonly SubagentRun[] = [
  run({
    runId: 'native-audit',
    agent: 'po-developer',
    identity: 'alan-developer-1',
    state: 'running',
    taskRef: '#14',
    task: 'Check the native session screens',
    currentTool: 'bash: inspect native stories',
    toolCount: 8,
    tokens: 24100,
  }),
  run({
    runId: 'review',
    agent: 'po-reviewer',
    identity: 'ada-reviewer-2',
    state: 'queued',
    task: 'Review the native source changes',
    startedAt: NOW - MINUTE,
  }),
  run({
    runId: 'tests',
    agent: 'po-tester',
    identity: 'grace-tester-3',
    state: 'done',
    task: 'Run the focused parser tests',
    summary: 'All 12 focused checks passed.\nThe parser preserves the original text.',
    endedAt: NOW - 3 * MINUTE,
    toolCount: 6,
    tokens: 12400,
  }),
  run({
    runId: 'lint',
    agent: 'po-linter',
    identity: 'linus-linter-4',
    state: 'failed',
    task: 'Check the changed files',
    error: 'The lint check could not resolve a source import.',
    endedAt: NOW - 6 * MINUTE,
    toolCount: 2,
  }),
  run({
    runId: 'stopped',
    agent: 'po-developer',
    identity: 'mira-developer-5',
    state: 'stopped',
    task: 'Inspect the earlier layout direction',
    endedAt: NOW - 4 * MINUTE,
    toolCount: 3,
  }),
];

const LONG_RUN = run({
  runId: 'long-label',
  agent: 'native-accessibility-and-keyboard-navigation-reviewer',
  state: 'running',
  taskRef: '#21',
  task: 'Review long labels, text scaling, sheet dismissal and accessible touch targets across all native session screens',
  currentTool: 'Reading the native session options and agent run contracts',
});

function Preview({
  scheme = 'dark',
  items = RUNS,
  detailRunId,
  stoppingRunId,
  menuRunId,
  stopError,
}: {
  scheme?: Scheme;
  items?: readonly SubagentRun[];
  detailRunId?: string;
  stoppingRunId?: string;
  menuRunId?: string;
  stopError?: string;
}) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  const [detail, setDetail] = useState(items.find((item) => item.runId === detailRunId));
  const [action, setAction] = useState('No action selected');
  const onAction = (next: Action, item?: SubagentRun): void => {
    setAction(`${next}${item ? `:${item.runId}` : ''}`);
    if (next === 'details') setDetail(item);
  };
  return (
    <>
      <PoNativeProvider>
        <View testID="compact-agents-phone" style={styles.phone}>
          <CompactAgents
            now={NOW}
            items={items}
            stoppingRunIds={stoppingRunId ? [stoppingRunId] : []}
            menuRunId={menuRunId}
            stopError={stopError}
            stopErrorRunId={stopError ? (items[0]?.runId ?? undefined) : undefined}
            onAction={onAction}
          />
          {detail ? (
            <CompactRunDetails
              now={NOW}
              item={detail}
              stopping={stoppingRunId === detail.runId}
              onClose={() => setDetail(undefined)}
              onAction={onAction}
            />
          ) : null}
        </View>
      </PoNativeProvider>
      {/* Fixture-only callback evidence, outside the 402x852 approval viewport. */}
      <Text testID="compact-agent-preview-action">{action}</Text>
    </>
  );
}

const meta = {
  title: 'Team/Design/Compact agents (native)',
  component: CompactAgents,
  tags: ['style-system', 'mockup', 'native'],
};
export default meta;

export const Playground = { render: () => <Preview /> };
export const Dark = { render: () => <Preview /> };
export const Light = { render: () => <Preview scheme="light" /> };
export const Empty = { render: () => <Preview items={[]} /> };
export const LightEmpty = { render: () => <Preview scheme="light" items={[]} /> };
export const LongLabels = { render: () => <Preview items={[LONG_RUN, ...RUNS]} /> };
export const LightLongLabels = { render: () => <Preview scheme="light" items={[LONG_RUN, ...RUNS]} /> };
export const Stopping = { render: () => <Preview stoppingRunId="native-audit" /> };
export const StopError = {
  render: () => <Preview stopError="The stop request could not be sent. The run is still active." />,
};
export const DetailsOpen = { render: () => <Preview detailRunId="tests" /> };
export const LightDetailsOpen = { render: () => <Preview scheme="light" detailRunId="tests" /> };
export const ActiveMenu = { render: () => <Preview menuRunId="native-audit" /> };
export const TerminalMenu = { render: () => <Preview menuRunId="tests" /> };

const styles = StyleSheet.create((_theme: PoNativeTheme) => ({
  phone: { width: PHONE_WIDTH, height: PHONE_HEIGHT, overflow: 'hidden' },
}));
