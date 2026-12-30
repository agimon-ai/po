import { useT } from '@agimon-ai/po-core/native';
import type { WebPluginSlotProps } from '@agimon-ai/po-core/native';
import { ArrowRightIcon, Button, Dot, fontOf, ListRow } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { dynamicWorkflowTab, useDynamicWorkflows } from '../../_components/DynamicWorkflowPanel.native';
import { DynamicWorkflowActivity } from '../../_components/DynamicWorkflowView.native';
import { WorkflowDuration } from '../../_components/WorkflowDuration.native';
import { useWorkflows, workflowTab } from '../../_components/WorkflowPanel.native';
import { openCatalog } from '../../_lib/catalogStore.native';
import {
  workflowActivityGroupLabel,
  workflowActivityGroups,
  workflowActivityRows,
  workflowRunIdentity,
  type WorkflowActivityGroupName,
} from '../../_lib/workflowActivity';
import { dotToneForState, workflowStateLabel } from '../../_lib/workflowRunPresentation';
import { dismissPendingLaunch, focusRun, requestLaunch } from '../../_lib/workflowsStore.native';
import { PendingLaunchBanner } from '../../dock/_components/WorkflowDockView.native';

export function WorkflowsActivitySection({
  sessionId,
  ownerLiveStatus,
  openSession,
  openTransientTab,
  sendSessionFrame,
}: WebPluginSlotProps) {
  const t = useT();
  const state = useWorkflows(sessionId);
  const snapshot = useDynamicWorkflows(sessionId);
  const dynamicRuns = snapshot?.runs ?? [];
  const [openedAt] = useState(Date.now);
  const [folded, setFolded] = useState<Partial<Record<WorkflowActivityGroupName, boolean>>>({});

  const groups = workflowActivityGroups(workflowActivityRows(state.runs, openedAt, sessionId, t));
  return (
    <View>
      {state.pendingLaunch ? (
        <PendingLaunchBanner
          pending={state.pendingLaunch}
          onRetry={
            sessionId !== null && state.pendingLaunch.line !== undefined
              ? () =>
                  requestLaunch(
                    sendSessionFrame,
                    sessionId,
                    state.pendingLaunch!.line!,
                    state.pendingLaunch!.workflowPath,
                  )
              : undefined
          }
          onDismiss={sessionId !== null ? () => dismissPendingLaunch(sessionId) : undefined}
        />
      ) : null}
      {groups.map((group) => {
        const open = folded[group.name] ?? group.openByDefault;
        return (
          <View key={group.name}>
            <Button
              variant="ghost"
              accessibilityState={{ expanded: open }}
              onPress={() => setFolded((current) => ({ ...current, [group.name]: !open }))}
            >
              {workflowActivityGroupLabel(t, group.name)} · {group.rows.length}
            </Button>
            {open
              ? group.rows.map((row) => (
                  <ListRow
                    key={row.identity}
                    accessibilityLabel={`${row.name}, ${workflowStateLabel(t, row.tone)}, ${row.detail}`}
                    leading={<Dot tone={dotToneForState(row.tone)} pulse={row.tone === 'running'} />}
                    title={row.name}
                    onPress={() => {
                      if (row.ownerSessionId && openSession) {
                        openSession(row.ownerSessionId);
                        return;
                      }
                      const run = state.runs.find((item) => workflowRunIdentity(item) === row.identity);
                      if (sessionId !== null) focusRun(sessionId, row.identity);
                      if (run) openTransientTab(workflowTab(run));
                    }}
                    description={
                      <View style={{ flexDirection: 'row', alignItems: 'center' }}>
                        <Text style={styles.status}>{row.detail} · </Text>
                        <WorkflowDuration startedAt={row.startedAt} endedAt={row.finishedAt} style={styles.status} />
                      </View>
                    }
                  />
                ))
              : null}
          </View>
        );
      })}
      {/* Runs the agent started with the dynamicWorkflow namespace; the tab shows their graphs. */}
      {dynamicRuns.length > 0 || snapshot?.unlinkedAgents?.length ? (
        <View testID="activity-dynamic-workflows">
          <Text style={styles.heading}>{t('workflow.ui.dynamic', 'Dynamic')}</Text>
          <DynamicWorkflowActivity
            connected={ownerLiveStatus?.connection === 'connected' && ownerLiveStatus.freshness === 'live'}
            runs={dynamicRuns}
            unlinkedAgents={snapshot?.unlinkedAgents}
            onOpen={() => openTransientTab(dynamicWorkflowTab())}
          />
        </View>
      ) : null}
      {/* The cockpit's idle line: the status, then the one jade action beside it. With runs, the action alone stays below them. */}
      <View style={styles.idle}>
        {groups.length === 0 &&
        !snapshot?.unlinkedAgents?.length &&
        dynamicRuns.length === 0 &&
        state.pendingLaunch === undefined ? (
          <Text style={styles.status}>{t('workflow.ui.idle', 'Idle')}</Text>
        ) : null}
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ disabled: sessionId === null }}
          testID="activity-workflow-launch"
          disabled={sessionId === null}
          hitSlop={10}
          onPress={() => {
            if (sessionId !== null) openCatalog(sessionId);
          }}
          style={styles.action}
        >
          <Text style={styles.actionText(sessionId === null)}>
            {t('workflow.ui.launchAWorkflow', 'Launch a workflow')}
          </Text>
          <ArrowRightIcon size={14} color={sessionId === null ? 'dim' : 'green'} />
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  idle: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: theme.spacing(4) },
  heading: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.hi,
    paddingVertical: theme.spacing(1),
  },
  status: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.dim,
  },
  action: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(1) },
  actionText: (disabled: boolean) => ({
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    fontWeight: theme.fontWeight.medium,
    color: disabled ? theme.colors.dim : theme.colors.green,
  }),
}));
