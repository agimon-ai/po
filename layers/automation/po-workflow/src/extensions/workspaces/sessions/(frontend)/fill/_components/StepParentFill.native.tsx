import { useT } from '@agimon-ai/po-core/native';
import type { WebPluginSlotProps } from '@agimon-ai/po-core/native';
import { fontOf, StatusBadge, WorkflowIcon } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { useCallback, useEffect, useSyncExternalStore } from 'react';
import { Pressable, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { STEP_SESSION_PROVENANCE } from '../../../../../../types/webWorkflows';
import { stepPlace } from '../../_lib/stepPlace';
import { fetchStepRuns } from '../../_lib/terminalApi.native';
import { useStepParent } from '../../_lib/useStepParent';
import { workflowRunIdentity } from '../../_lib/workflowActivity';
import { runState, statusToneForState, workflowStateLabel } from '../../_lib/workflowRunPresentation';
import { focusRun, workflowRunsChannel, workflows } from '../../_lib/workflowsStore.native';

/** Non-step conversations have no strip. Never subscribe to the owner's channel. */
export function StepParentFill({
  sessionId,
  sessionContext,
  openSession,
  supportsSessionDockFace,
  holdSessionChannels,
  resolveSessionLiveStatus,
  lookupParent = fetchStepRuns,
}: WebPluginSlotProps & { lookupParent?: typeof fetchStepRuns }) {
  const t = useT();
  const step = sessionId !== null && sessionContext?.provenance === STEP_SESSION_PROVENANCE;
  useEffect(() => {
    if (!step || sessionId === null || holdSessionChannels === undefined) return;
    return holdSessionChannels(sessionId, (frame) => {
      if (frame.type !== workflowRunsChannel.channel) return;
      const payload = workflowRunsChannel.parse(frame.payload);
      if (payload !== null) workflowRunsChannel.apply(sessionId, payload);
    });
  }, [step, sessionId, holdSessionChannels]);
  const subscribe = useCallback((listener: () => void) => {
    const subscription = workflows.store.subscribe(listener);
    return () => subscription.unsubscribe();
  }, []);
  // Native plugins may not import @tanstack/react-store; it is not a native host module.
  const state = useSyncExternalStore(subscribe, () => workflows.store.state);
  const parentRuns = workflows.select(state, sessionId).parentRuns;
  const place = step ? stepPlace(parentRuns, sessionId) : undefined;
  const {
    denied,
    status: lookupStatus,
    label,
    retry,
  } = useStepParent(
    step ? sessionId : null,
    sessionContext?.parentSessionId,
    place,
    resolveSessionLiveStatus,
    lookupParent,
    workflows,
    t,
  );
  if (!step || sessionId === null) return null;
  if (denied || !place) {
    return (
      <View style={styles.strip}>
        <Text accessibilityLiveRegion="polite" style={styles.text}>
          {label}
        </Text>
        {lookupStatus === 'error' && (
          <Pressable accessibilityRole="button" hitSlop={12} onPress={retry}>
            <Text style={styles.back}>{t('workflow.ui.retryParent', 'Retry')}</Text>
          </Pressable>
        )}
      </View>
    );
  }
  const owner = place.run.ownerSessionId ?? sessionContext.parentSessionId;
  const status = runState(place.run);
  const actionLabel =
    supportsSessionDockFace === true
      ? t('workflow.ui.openRunAction', 'Open run')
      : t('workflow.ui.openOwnerSession', 'Open owner session');
  return (
    <View testID="step-parent-strip" style={styles.strip}>
      <WorkflowIcon size={16} color="dim" />
      <Text style={styles.text} numberOfLines={1}>
        {t('workflow.ui.stepOf', 'Step of')}{' '}
        <Text style={styles.name}>{place.run.workflowName ?? place.run.displayName}</Text> · {place.jobLabel}
      </Text>
      <StatusBadge size="xs" tone={statusToneForState(status)}>
        {t('workflow.ui.runStatusBadge', 'Run: {status}', { status: workflowStateLabel(t, status) })}
      </StatusBadge>
      {owner === undefined || openSession === undefined ? null : (
        <Pressable
          accessibilityRole="link"
          testID="step-parent-back"
          hitSlop={10}
          onPress={() => {
            focusRun(owner, workflowRunIdentity(place.run), place.run.runId);
            if (supportsSessionDockFace === true) openSession(owner, { dockFace: 'workflow' });
            else openSession(owner);
          }}
        >
          <Text style={styles.back}>{actionLabel}</Text>
        </Pressable>
      )}
    </View>
  );
}

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  strip: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: theme.spacing(2),
    minHeight: 44,
    maxWidth: '100%',
    paddingHorizontal: theme.spacing(2.5),
    paddingVertical: theme.spacing(1),
    borderRadius: theme.borderRadius.md,
    borderWidth: 1,
    borderColor: theme.colors['border-soft'],
    backgroundColor: theme.colors.panel,
  },
  text: {
    flexShrink: 1,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.dim,
  },
  name: { fontWeight: theme.fontWeight.semibold, color: theme.colors.hi },
  back: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.text,
  },
}));
