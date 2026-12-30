import { formatCollisionAwareShortIds, useT } from '@agimon-ai/po-core/native';
import { Button, Dot, EmptyState, fontOf, InfoStrip, StatusBadge, WorkflowIcon } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { useState } from 'react';
import { Pressable, ScrollView, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import type {
  DynamicWorkflowItem,
  DynamicWorkflowPhase,
  DynamicWorkflowRun,
  DynamicWorkflowShape,
} from '../../../../../types/dynamicWorkflow';
import {
  type DynamicWorkflowActivityProps,
  type DynamicWorkflowViewProps,
  activitySummary,
  activityCounts,
  statusDot,
  groupSummary,
  WORKFLOW_STATUS,
  workflowStatusLabel,
} from './dynamicWorkflowPresentation';
import { WorkflowDuration } from './WorkflowDuration.native';

export function DynamicWorkflowActivity({
  runs,
  unlinkedAgents = [],
  connected = true,
  onOpen,
}: DynamicWorkflowActivityProps) {
  const t = useT();
  return (
    <View style={styles.run}>
      <Text style={styles.dim}>
        {connected
          ? activitySummary(runs, t)
          : t('workflow.extra.connectionPausedShowingLastUpdate', 'Connection paused. Showing last update.')}
      </Text>
      {unlinkedAgents.length > 0 && (
        <Button variant="ghost" size="sm" onPress={onOpen}>
          {t('workflow.ui.otherAgents', 'Other agents in this session ({count})', { count: unlinkedAgents.length })}
        </Button>
      )}
      {!runs.length && !unlinkedAgents.length && (
        <Button
          variant="ghost"
          size="card"
          onPress={onOpen}
          accessibilityLabel={t('workflow.ui.openDynamicWorkflows', 'Open dynamic workflows')}
        >
          <Text style={styles.itemTitle}>{t('workflow.ui.noWorkflowsYet', 'No workflows yet')}</Text>
          <Text style={styles.dim}>{t('workflow.ui.idle', 'Idle')}</Text>
          <Text style={styles.link}>{t('workflow.ui.viewWorkflows', 'View workflows →')}</Text>
        </Button>
      )}
      {runs.map((run) => {
        const counts = activityCounts(run);
        return (
          <Pressable
            key={run.key}
            onPress={onOpen}
            accessibilityRole="button"
            accessibilityLabel={t('workflow.ui.openRun', 'Open {name}', { name: run.label })}
            style={styles.activityRow}
          >
            <View style={styles.inline}>
              <Dot tone={statusDot(run.status)} size="md" />
              <Text style={styles.itemTitle}>{run.label}</Text>
              <Text style={styles.dim}>{workflowStatusLabel(t, run.status)} ›</Text>
            </View>
            {counts.total > 0 && (
              <View style={styles.activityDetail}>
                <Text style={styles.dim}>
                  {run.status === 'running'
                    ? t('workflow.dynamic.runningOf', '{count} of {total} running', {
                        count: counts.running,
                        total: counts.total,
                      })
                    : t('workflow.ui.itemCount', '{count} items', { count: counts.total })}{' '}
                  · {counts.done} {t('workflow.ui.done.lowercase', 'done')}
                  {counts.failed > 0 && (
                    <Text style={styles.error}>
                      {' '}
                      · {counts.failed} {t('workflow.ui.failed.lowercase', 'failed')}
                    </Text>
                  )}
                </Text>
                <View
                  style={styles.progress}
                  accessibilityLabel={
                    counts.failed > 0
                      ? t(
                          'workflow.ui.progressCountsWithFailed',
                          '{done} done, {running} running, {failed} failed, {total} total',
                          {
                            done: counts.done,
                            running: counts.running,
                            failed: counts.failed,
                            total: counts.total,
                          },
                        )
                      : t('workflow.ui.progressCounts', '{done} done, {running} running, {total} total', {
                          done: counts.done,
                          running: counts.running,
                          total: counts.total,
                        })
                  }
                >
                  <View style={[styles.progressDone, { width: `${(counts.done / counts.total) * 100}%` }]} />
                  <View style={[styles.progressRunning, { width: `${(counts.running / counts.total) * 100}%` }]} />
                  {counts.failed > 0 ? (
                    <View style={[styles.progressFailed, { width: `${(counts.failed / counts.total) * 100}%` }]} />
                  ) : null}
                </View>
              </View>
            )}
          </Pressable>
        );
      })}
    </View>
  );
}

function PhaseTrack({ shape, phases }: { shape: DynamicWorkflowShape; phases: DynamicWorkflowPhase[] }) {
  const t = useT();
  if (shape.kind === 'step') {
    const phase = phases.find((entry) => entry.key === shape.key);
    return phase ? (
      <View style={styles.phase}>
        <StatusBadge tone={WORKFLOW_STATUS[phase.status].tone}>
          {phase.label} · {workflowStatusLabel(t, phase.status)}
        </StatusBadge>
      </View>
    ) : null;
  }
  const leaves = (node: DynamicWorkflowShape): boolean =>
    node.kind === 'step' ? phases.some((phase) => phase.key === node.key) : node.children.some(leaves);
  if (!leaves(shape)) return null;
  const grouped = shape.kind === 'parallel' || shape.kind === 'branch';
  return (
    <View style={grouped ? styles.phaseGroup : styles.phaseSequence}>
      {grouped && (
        <Text style={styles.dim}>
          {shape.kind === 'parallel' ? t('workflow.extra.parallel', 'Parallel') : t('workflow.extra.branch', 'Branch')}
        </Text>
      )}
      {shape.children.map((child) => (
        <PhaseTrack key={child.key} shape={child} phases={phases} />
      ))}
    </View>
  );
}

function ItemRow({
  labels,
  item,
  run,
  now,
  defaultExpanded,
  onOpenAgent,
}: {
  item: DynamicWorkflowItem;
  run: DynamicWorkflowRun;
  now?: number;
  defaultExpanded: boolean;
  labels: ReadonlyMap<string, string>;
  onOpenAgent: (runId: string, session?: true) => void;
}) {
  const t = useT();
  const [expanded, setExpanded] = useState(defaultExpanded);
  return (
    <View style={styles.item}>
      <Pressable
        onPress={() => setExpanded(!expanded)}
        accessibilityRole="button"
        accessibilityLabel={`${item.label}, ${workflowStatusLabel(t, item.status)}`}
        accessibilityState={{ expanded }}
        style={styles.toggle}
      >
        <Text style={styles.dim}>{expanded ? '▾' : '▸'}</Text>
        <Text style={styles.itemTitle}>{item.label}</Text>
        <StatusBadge tone={WORKFLOW_STATUS[item.status].tone}>{workflowStatusLabel(t, item.status)}</StatusBadge>
      </Pressable>
      <View style={styles.track}>
        <PhaseTrack shape={run.shape} phases={item.phases} />
      </View>
      {expanded && (
        <View style={styles.details}>
          {item.phases.map((phase) => (
            <View key={phase.key} style={styles.detail}>
              <View style={styles.inline}>
                <Text style={styles.title}>{phase.label}</Text>
                <WorkflowDuration
                  seconds
                  style={styles.dim}
                  startedAt={phase.startedAt}
                  endedAt={phase.finishedAt}
                  running={phase.status === 'running'}
                  now={now}
                />
              </View>
              {phase.executionStatus !== phase.status && (
                <Text style={styles.dim}>
                  {t('workflow.ui.stepExecutionState', 'Step: {state}', {
                    state: workflowStatusLabel(t, phase.executionStatus),
                  })}
                </Text>
              )}
              {phase.status === 'failed' && (
                <Text accessibilityRole="alert" style={styles.error}>
                  {t('workflow.ui.workflowStepProblem', 'Po couldn’t finish this step.')}
                </Text>
              )}
              {phase.agents.map((agent) => (
                <View key={String(agent.session) + agent.runId} style={styles.inline}>
                  <Button
                    variant="link"
                    size="sm"
                    onPress={() => onOpenAgent(agent.runId, agent.session)}
                    accessibilityLabel={t('workflow.ui.openAgentTranscript', 'Open {name} agent {number} transcript', {
                      name: phase.label,
                      number: labels.get(agent.runId)!,
                    })}
                  >
                    {t('workflow.ui.agentTranscriptNumber', 'Agent {number} transcript ↗', {
                      number: labels.get(agent.runId)!,
                    })}
                  </Button>
                  <StatusBadge tone={WORKFLOW_STATUS[agent.status].tone}>
                    {workflowStatusLabel(t, agent.status)}
                  </StatusBadge>
                </View>
              ))}
              {!phase.agents.length && (
                <Text style={styles.dim}>{t('workflow.ui.noAgentTranscript', 'No agent transcript')}</Text>
              )}
            </View>
          ))}
        </View>
      )}
    </View>
  );
}

export function DynamicWorkflowView({
  unlinkedAgents = [],
  runs,
  now,
  connected = true,
  defaultExpandedKeys = [],
  onOpenAgent,
}: Omit<DynamicWorkflowViewProps, 'now'> & { now?: number }) {
  const t = useT();
  const labels = formatCollisionAwareShortIds([
    ...runs.flatMap((run) =>
      run.groups.flatMap((group) =>
        group.items.flatMap((item) => item.phases.flatMap((phase) => phase.agents.map((a) => a.runId))),
      ),
    ),
    ...unlinkedAgents.map((a) => a.runId),
  ]);
  const other = t('workflow.ui.otherAgents', 'Other agents in this session ({count})', {
    count: unlinkedAgents.length,
  });
  const [show, setShow] = useState(runs.length === 0);
  return (
    <ScrollView
      style={styles.screen}
      contentContainerStyle={styles.content}
      accessibilityLabel={t('workflow.ui.dynamicWorkflows', 'Dynamic workflows')}
    >
      {!connected && (
        <InfoStrip
          message={t(
            'workflow.ui.connectionPausedTheseAreTheLastReportedWorkflowStates',
            'Connection paused. These are the last reported workflow states.',
          )}
        />
      )}
      {unlinkedAgents.length > 0 && (
        <View>
          <Button variant="ghost" size="lg" onPress={() => setShow(!show)}>
            {other}
          </Button>
          {show &&
            unlinkedAgents.map((agent) => (
              <Button
                key={String(agent.session) + agent.runId}
                size="lg"
                variant="ghost"
                onPress={() => onOpenAgent(agent.runId, agent.session)}
              >
                {labels.get(agent.runId)} · {workflowStatusLabel(t, agent.status)}
              </Button>
            ))}
        </View>
      )}
      {!runs.length && !unlinkedAgents.length && (
        <EmptyState
          surface="plain"
          icon={<WorkflowIcon size={20} />}
          title={t('workflow.ui.noWorkflowsYet', 'No workflows yet')}
          description={t(
            'workflow.ui.workflowsAppearHereWhenPoStartsThemYouCanCarryOnWithYourConversation',
            'Workflows appear here when Po starts them. You can carry on with your conversation.',
          )}
        />
      )}
      {runs.map((run) => (
        <View key={run.key} style={styles.run}>
          <View style={styles.inline}>
            <Text accessibilityRole="header" style={styles.runTitle}>
              {run.label}
            </Text>
            <StatusBadge tone={WORKFLOW_STATUS[run.status].tone}>{workflowStatusLabel(t, run.status)}</StatusBadge>
          </View>
          <View style={styles.inline}>
            <WorkflowDuration
              seconds
              style={styles.dim}
              startedAt={run.startedAt}
              endedAt={run.finishedAt}
              running={run.status === 'running'}
              now={now}
            />
            {run.executionStatus !== run.status &&
              (run.executionStatus === 'failed' || run.executionStatus === 'running') && (
                <Text style={styles.dim}>
                  {t('workflow.ui.executionStateCaption', ' · Execution: {state}', {
                    state: workflowStatusLabel(t, run.executionStatus),
                  })}
                </Text>
              )}
          </View>
          {run.status === 'failed' && (
            <Text
              accessibilityRole={run.status === 'failed' ? 'alert' : undefined}
              style={run.status === 'failed' ? styles.error : styles.dim}
            >
              {t('workflow.ui.workflowRunProblem', 'Po couldn’t finish this workflow run.')}
            </Text>
          )}
          {run.groups.map((group) => (
            <View key={group.key} style={styles.group}>
              <Text accessibilityRole="header" style={styles.title}>
                {group.label}
              </Text>
              <Text style={styles.dim}>
                {groupSummary(group, t)}
                {group.concurrency
                  ? t('workflow.ui.concurrencyCaption', ' · Up to {count} at once', { count: group.concurrency })
                  : ''}
              </Text>
              {group.items.map((item) => (
                <ItemRow
                  labels={labels}
                  key={item.key}
                  item={item}
                  run={run}
                  now={now}
                  defaultExpanded={defaultExpandedKeys.includes(item.key)}
                  onOpenAgent={onOpenAgent}
                />
              ))}
              {group.truncated && (
                <Text style={styles.dim}>
                  {t('workflow.ui.showingItems', 'Showing {shown} of {total} items.', {
                    shown: group.items.length,
                    total: group.total,
                  })}
                </Text>
              )}
            </View>
          ))}
        </View>
      ))}
    </ScrollView>
  );
}

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  activityRow: { minHeight: 44, padding: theme.spacing(3), gap: theme.spacing(2) },
  activityDetail: { paddingLeft: theme.spacing(5), gap: theme.spacing(2) },
  progress: {
    height: 6,
    borderRadius: theme.borderRadius.full,
    overflow: 'hidden',
    flexDirection: 'row',
    backgroundColor: theme.colors.deep,
  },
  progressDone: { backgroundColor: theme.colors.green },
  progressRunning: { backgroundColor: theme.colors.yellow },
  progressFailed: { backgroundColor: theme.colors.red },
  screen: { flex: 1, minHeight: 0, backgroundColor: theme.colors.bg },
  content: { padding: theme.spacing(4), gap: theme.spacing(6) },
  run: { gap: theme.spacing(2) },
  inline: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: theme.spacing(1.5), minWidth: 0 },
  title: {
    color: theme.colors.hi,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    fontWeight: theme.fontWeight.semibold,
    flexShrink: 1,
  },
  runTitle: {
    color: theme.colors.hi,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.lg,
    lineHeight: theme.lineHeight.lg,
    fontWeight: theme.fontWeight.semibold,
    flex: 1,
    minWidth: 0,
  },
  itemTitle: {
    color: theme.colors.hi,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    fontWeight: theme.fontWeight.semibold,
    flex: 1,
    minWidth: 0,
  },
  dim: {
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    flexShrink: 1,
  },
  link: {
    color: theme.colors.blue,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  },
  error: {
    color: theme.colors.red,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  },
  group: {
    minWidth: 0,
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: theme.borderRadius.md,
    paddingHorizontal: theme.spacing(3),
    paddingTop: theme.spacing(3),
    gap: theme.spacing(2),
  },
  item: {
    minWidth: 0,
    borderTopWidth: 1,
    borderTopColor: theme.colors['border-soft'],
    paddingVertical: theme.spacing(3),
    gap: theme.spacing(2),
  },
  toggle: { minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
  track: { minWidth: 0, paddingLeft: theme.spacing(4) },
  phaseSequence: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: theme.spacing(1.5),
    minWidth: 0,
    width: '100%',
    maxWidth: '100%',
    flexShrink: 1,
  },
  phase: { maxWidth: '100%', flexShrink: 1 },
  phaseGroup: {
    minWidth: 0,
    maxWidth: '100%',
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: theme.spacing(1.5),
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: theme.borderRadius.md,
    padding: theme.spacing(1.5),
  },
  details: {
    borderLeftWidth: 1,
    borderLeftColor: theme.colors.border,
    paddingLeft: theme.spacing(3),
    gap: theme.spacing(3),
  },
  detail: { gap: theme.spacing(1) },
}));
