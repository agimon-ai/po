import { useT } from '@agimon-ai/po-core/native';
import type { WebPluginSlotProps } from '@agimon-ai/po-core/native';
import {
  type AgentState,
  AgentAvatar,
  ArrowRightIcon,
  Button,
  fontOf,
  LoadingState,
} from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import type { SubagentRun } from '../../../../../../types/webSubagents';
import { RunElapsed } from '../../_components/CompactAgents.native';
import { agentThreadTab, subagentsTab, useSubagents } from '../../_components/SubagentsPanel.native';
import { openCatalog } from '../../_lib/catalogStore.native';
import { canControl } from '../../_lib/control';
import { agentDisplay } from '../../_lib/format';
import { visibleRuns } from '../../_lib/subagentsStore.native';
import { subagentStateLabel } from '../../tool/_lib/toolText';

const AVATAR_STATE: Readonly<Record<SubagentRun['state'], AgentState>> = {
  queued: 'waiting',
  running: 'running',
  done: 'done',
  failed: 'failed',
  stopped: 'done',
};

/** Prefer the assignment over transient activity. */
function detail(run: SubagentRun, t: (key: string, fallback: string) => string): string {
  const task = run.promptWithheld ? '' : run.task.trim().split('\n', 1)[0];
  if (task) return task;
  if (run.state === 'failed') return t('team.ui.agentRunProblem', 'Po couldn’t finish this agent run.');
  if (run.summary) return run.summary.split('\n').find((line) => line.trim() !== '') ?? '';
  return run.currentTool ?? run.tail.at(-1) ?? (run.state === 'running' ? '' : subagentStateLabel(run.state, t));
}

export function AgentsActivitySection({
  canInteract,
  surfaceVisible,
  ownerLiveStatus,
  sessionId,
  openTransientTab,
}: WebPluginSlotProps) {
  const t = useT();
  const allowed = canControl({ canInteract, surfaceVisible, ownerLiveStatus });
  const state = useSubagents(sessionId);
  const runs = visibleRuns(state).filter(
    (run) => run.state === 'queued' || run.state === 'running' || run.state === 'failed',
  );

  if (sessionId !== null && !state.loaded) {
    return (
      <LoadingState
        size="inline"
        testID="activity-agents-loading"
        label={t('team.ui.loadingAgentRuns', 'Loading agent runs')}
      />
    );
  }

  const launch = (
    <Button
      variant="ghost"
      size="sm"
      testID="activity-agents-launch"
      disabled={!allowed || sessionId === null}
      onPress={() => {
        if (allowed && sessionId !== null) {
          openCatalog(sessionId);
          openTransientTab(subagentsTab());
        }
      }}
      style={styles.action}
    >
      <Text style={styles.actionText(!allowed || sessionId === null)}>
        {t('team.ui.launchAnAgent', 'Launch an agent')}
      </Text>
      <ArrowRightIcon size={14} color={!allowed || sessionId === null ? 'dim' : 'green'} />
    </Button>
  );

  if (runs.length === 0) {
    return (
      <View style={styles.idle}>
        <Text testID="activity-summary-agents" style={styles.status}>
          {t('team.ui.idle', 'Idle')}
        </Text>
        {launch}
      </View>
    );
  }

  return (
    <View testID="activity-agent-runs" style={styles.runs}>
      <Text style={styles.status}>
        {t('team.ui.control.tally', '{running} running · {failed} failed', {
          running: runs.filter((r) => r.state !== 'failed').length,
          failed: runs.filter((r) => r.state === 'failed').length,
        })}
      </Text>
      {launch}
      {runs.map((run) => {
        const who = agentDisplay(run);
        const description = detail(run, t);
        return (
          <Button
            key={run.runId}
            variant="ghost"
            size="card"
            testID={`activity-run-${run.runId}`}
            accessibilityLabel={t('team.ui.openConversation', "Open {name}'s conversation", { name: who.name })}
            onPress={() => {
              if (sessionId !== null) openTransientTab(agentThreadTab(run));
            }}
            style={styles.run}
          >
            <View style={styles.line}>
              <AgentAvatar name={who.name} seed={who.seed} state={AVATAR_STATE[run.state]} size="sm" />
              <View style={styles.text}>
                <View style={styles.who}>
                  <Text numberOfLines={1} style={styles.name}>
                    {who.name}
                  </Text>
                </View>
                {description ? (
                  <Text numberOfLines={1} style={run.state === 'failed' ? styles.failed : styles.dim}>
                    {description}
                  </Text>
                ) : null}
              </View>
              <View style={styles.elapsed}>
                <RunElapsed item={run} style={styles.dim} />
              </View>
            </View>
          </Button>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create((theme: PoNativeTheme) => {
  const small = {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  };
  return {
    idle: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: theme.spacing(4) },
    status: { ...small, color: theme.colors.dim },
    action: { minHeight: 44, paddingHorizontal: theme.spacing(2), gap: theme.spacing(1) },
    actionText: (disabled: boolean) => ({
      fontFamily: fontOf(theme.fontFamily.sans),
      fontSize: theme.fontSize.base,
      lineHeight: theme.lineHeight.base,
      fontWeight: theme.fontWeight.medium,
      color: disabled ? theme.colors.dim : theme.colors.green,
    }),
    runs: { gap: theme.spacing(0.5) },
    elapsed: { flexDirection: 'row', alignItems: 'center' },
    run: { paddingHorizontal: theme.spacing(1), paddingVertical: theme.spacing(1) },
    line: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2), minWidth: 0 },
    text: { flex: 1, minWidth: 0 },
    who: { flexDirection: 'row', alignItems: 'baseline', gap: theme.spacing(1.5), minWidth: 0 },
    name: {
      fontFamily: fontOf(theme.fontFamily.sans),
      fontSize: theme.fontSize.base,
      lineHeight: theme.lineHeight.base,
      fontWeight: theme.fontWeight.semibold,
      color: theme.colors.hi,
      flexShrink: 1,
    },
    dim: { ...small, color: theme.colors.dim, flexShrink: 1 },
    failed: { ...small, color: theme.colors.red },
  };
});
