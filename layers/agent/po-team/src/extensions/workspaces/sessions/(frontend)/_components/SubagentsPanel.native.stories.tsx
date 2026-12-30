import { PoNativeProvider } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * looking for a bare `const meta`. Rows come from the plugin's native session
 * store seeded per session id, which is where the hub channel puts them. The
 * catalog Sheet is left out: it is a modal that fetches on open.
 */
import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import type { ReactNode } from 'react';
import { ScrollView, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import type { SubagentRun } from '../../../../../types/webSubagents';
import { subagents } from '../_lib/subagentsStore.native';
import { AgentsActivitySection } from '../fill/_components/AgentsActivitySection.native';
import { AgentThreadPanel, SubagentsPanel } from './SubagentsPanel.native';

// Anchored on the clock, as the web stories are, so running elapsed times read as minutes.
const T0 = Date.now() - 14 * 60_000;

const RUNNING: SubagentRun = {
  runId: 'r-run',
  agent: 'po-developer',
  identity: 'alan-developer-1',
  state: 'running',
  rawState: 'running',
  task: 'Render every native story of po-team into one image',
  model: 'claude-sonnet-5',
  cwd: '/repo',
  startedAt: T0,
  lastUpdate: T0 + 84_000,
  currentTool: 'bash: style-system get-ui-component',
  tail: [],
};

const QUEUED: SubagentRun = {
  ...RUNNING,
  runId: 'r-queued',
  agent: 'po-reviewer',
  identity: 'ada-reviewer-2',
  state: 'queued',
  rawState: 'queued',
  task: 'Review the rendered PNG',
  currentTool: undefined,
  lastUpdate: T0,
};

const DONE: SubagentRun = {
  ...RUNNING,
  runId: 'r-done',
  agent: 'po-tester',
  identity: 'grace-tester-3',
  state: 'done',
  rawState: 'completed',
  endedAt: T0 + 312_000,
  currentTool: undefined,
  summary: 'All 12 native tests pass.\nNo regressions.',
};

const FAILED: SubagentRun = {
  ...RUNNING,
  runId: 'r-failed',
  agent: 'po-linter',
  identity: 'linus-linter-4',
  state: 'failed',
  rawState: 'failed',
  endedAt: T0 + 40_000,
  currentTool: undefined,
  error: 'vibe-lint exited with code 1',
};

const seed = (sessionId: string, runs: SubagentRun[]) =>
  subagents.update(sessionId, (current) => ({ ...current, runs }));

seed('s-active', [RUNNING, QUEUED]);
seed('s-fleet', [RUNNING, QUEUED, DONE, FAILED]);

const transcript = (threadId: string) => (
  <View style={styles.transcript}>
    <Text style={styles.label}>transcript of {threadId} renders here</Text>
  </View>
);

const slot = (sessionId: string | null) => slotPropsFixture({ sessionId, thread: transcript }).props;

function Case({ label, children }: { label: string; children: ReactNode }) {
  return (
    <View style={styles.case}>
      <Text style={styles.label}>{label}</Text>
      {children}
    </View>
  );
}

const meta = {
  title: 'Team/SubagentsPanel (native)',
  component: SubagentsPanel,
  tags: ['style-system', 'mockup', 'native'],
};

export default meta;

export const Playground = {
  render: () => (
    <PoNativeProvider>
      <ScrollView style={styles.screen} contentContainerStyle={styles.stack}>
        <Case label="Activity: running and queued runs">
          <AgentsActivitySection {...slot('s-active')} />
        </Case>
        <Case label="Activity: idle">
          <AgentsActivitySection {...slot('s-idle')} />
        </Case>
        <Case label="Activity: no session, launch disabled">
          <AgentsActivitySection {...slot(null)} />
        </Case>
        <Case label="Subagents tab: every run state">
          <SubagentsPanel {...slot('s-fleet')} />
        </Case>
        <Case label="Thread: running, with steering">
          <View style={styles.frame}>
            <AgentThreadPanel {...slot('s-fleet')} runId="r-run" />
          </View>
        </Case>
        <Case label="Thread: finished">
          <View style={styles.frame}>
            <AgentThreadPanel {...slot('s-fleet')} runId="r-done" />
          </View>
        </Case>
        <Case label="Thread: run no longer listed">
          <View style={styles.frame}>
            <AgentThreadPanel {...slot('s-fleet')} runId="r-gone" />
          </View>
        </Case>
      </ScrollView>
    </PoNativeProvider>
  ),
};

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  screen: { flex: 1, backgroundColor: theme.colors.bg },
  stack: { gap: theme.spacing(6), padding: theme.spacing(4) },
  case: { gap: theme.spacing(2) },
  frame: { minHeight: 320, borderWidth: 1, borderColor: theme.colors.border },
  transcript: { flex: 1, padding: theme.spacing(3) },
  label: { fontSize: theme.fontSize.sm, lineHeight: theme.lineHeight.sm, color: theme.colors.dim },
}));
