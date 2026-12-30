import { useT } from '@agimon-ai/po-core/native';
import type { WebPluginSlotProps } from '@agimon-ai/po-core/native';
import { ChevronDownIcon, ChevronRightIcon, fontOf } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { useCallback, useState, useSyncExternalStore } from 'react';
import { Pressable, ScrollView, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { childRequest } from '../_lib/dynamicChild';
import { dynamicWorkflowRunsChannel, dynamicWorkflows } from '../_lib/dynamicWorkflowStore.native';
import { useDynamicChannel } from '../_lib/useDynamicChannel';
import { stepRunsSummary } from './dynamicWorkflowPresentation';
import { DynamicWorkflowView } from './DynamicWorkflowView.native';

function useStepRuns(stepSessionId: string) {
  const subscribe = useCallback((listener: () => void) => {
    const subscription = dynamicWorkflows.store.subscribe(listener);
    return () => subscription.unsubscribe();
  }, []);
  return useSyncExternalStore(subscribe, () => dynamicWorkflows.select(dynamicWorkflows.store.state, stepSessionId));
}

/**
 * The step row's note in the native run view. The embedded conversation holds the step session’s
 * channels while visible.
 */
export function StepDynamicRunsNote({ stepSessionId }: { stepSessionId: string }) {
  const t = useT();
  const snapshot = useStepRuns(stepSessionId);
  const runs = snapshot?.runs ?? [];
  const others = snapshot?.unlinkedAgents;
  if (!runs.length && !others?.length) return null;
  const summary = stepRunsSummary(runs, t);
  return (
    <Text testID={`step-dynamic-note-${stepSessionId}`} style={styles.summary}>
      {runs.length
        ? summary.text
        : t('workflow.ui.otherAgents', 'Other agents in this session ({count})', { count: others?.length ?? 0 })}
      {summary.failed > 0 ? (
        <Text style={styles.failed}>
          {' '}
          · {summary.failed} {t('workflow.ui.failed.lowercase', 'failed')}
        </Text>
      ) : null}
    </Text>
  );
}

/**
 * The dynamic workflows a customRun step's agent started, under that step's transcript. It folds
 * to one summary row; the transcript beside it already holds the step session's channels.
 */
export function StepDynamicRuns({
  stepSessionId,
  openSession,
  holdSessionChannels,
  surfaceVisible,
}: Pick<WebPluginSlotProps, 'openSession' | 'holdSessionChannels' | 'surfaceVisible'> & { stepSessionId: string }) {
  const t = useT();
  const snapshot = useStepRuns(stepSessionId);
  const runs = snapshot?.runs ?? [];
  const others = snapshot?.unlinkedAgents;
  useDynamicChannel(dynamicWorkflowRunsChannel, surfaceVisible === false ? undefined : holdSessionChannels, [
    stepSessionId,
  ]);
  const [open, setOpen] = useState(false);
  if (!snapshot)
    return (
      <Text style={styles.summary}>
        {holdSessionChannels
          ? t('workflow.ui.loadingAgents', 'Loading agent activity…')
          : t('workflow.ui.unsupportedAgents', 'Agent activity unavailable on this host.')}
      </Text>
    );
  if (!runs.length && !others?.length) return null;
  const summary = stepRunsSummary(runs, t);
  return (
    <View testID="step-dynamic-runs" style={styles.section(open)}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        testID="step-dynamic-runs-toggle"
        onPress={() => setOpen(!open)}
        style={styles.toggle}
      >
        {open ? <ChevronDownIcon size={12} color="faint" /> : <ChevronRightIcon size={12} color="faint" />}
        {runs.length > 0 && <Text style={styles.title}>{t('workflow.ui.dynamicWorkflows', 'Dynamic workflows')}</Text>}
        <Text numberOfLines={2} style={runs.length ? styles.summary : styles.title}>
          {runs.length
            ? summary.text
            : t('workflow.ui.otherAgents', 'Other agents in this session ({count})', { count: others?.length ?? 0 })}
          {summary.failed > 0 ? (
            <Text style={styles.failed}>
              {' '}
              · {summary.failed} {t('workflow.ui.failed.lowercase', 'failed')}
            </Text>
          ) : null}
        </Text>
      </Pressable>
      {open ? (
        <ScrollView style={styles.runs}>
          <DynamicWorkflowView
            runs={runs}
            unlinkedAgents={others}
            onOpenAgent={(id, session) => openSession?.(stepSessionId, { transientTab: childRequest(id, session) })}
          />
        </ScrollView>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  section: (open: boolean) => ({
    flex: open ? 2 : 0,
    flexShrink: open ? 1 : 0,
    borderTopWidth: 1,
    borderTopColor: theme.colors.border,
  }),
  toggle: {
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(2),
    paddingHorizontal: theme.spacing(3),
    paddingVertical: theme.spacing(2),
  },
  title: {
    flexShrink: 1,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.hi,
  },
  summary: {
    flexShrink: 1,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.dim,
  },
  failed: { color: theme.colors.red },
  runs: { flex: 1 },
}));
