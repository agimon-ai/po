import { PoNativeProvider, fontOf } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { useState } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import type { DynamicWorkflowRun } from '../../../../../types/dynamicWorkflow';
import { dynamicWorkflows } from '../_lib/dynamicWorkflowStore.native';
import { MIXED_WORKFLOW, STOPPED_WORKFLOW } from './dynamicWorkflow.fixtures';
import { StepDynamicRuns } from './StepDynamicRuns.native';

/*
 * A customRun step in the native run view: the host draws the step's transcript, and the dynamic
 * workflows its agent started sit below it. The transcript here is a stand-in, since the story has
 * no session to draw. Only finished runs are used: a running one ticks against the wall clock.
 */
function seed(stepSessionId: string, runs: DynamicWorkflowRun[]): string {
  dynamicWorkflows.update(stepSessionId, () => ({ version: 1, revision: 1, sessionId: stepSessionId, runs }));
  return stepSessionId;
}
const MIXED = seed('native-step-mixed', [MIXED_WORKFLOW]);
const STOPPED = seed('native-step-stopped', [STOPPED_WORKFLOW]);
const NONE = seed('native-step-none', []);

function Target({ stepSessionId, scheme = 'light' }: { stepSessionId: string; scheme?: 'light' | 'dark' }) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  const [opened, setOpened] = useState<string | null>(null);
  return (
    <PoNativeProvider>
      <View style={styles.phone}>
        <View style={styles.header}>
          <Text accessibilityRole="header" style={styles.heading}>
            Diagnose the defect
          </Text>
          <Text style={styles.dim}>dev-fix-7 · diagnose</Text>
        </View>
        <View style={styles.transcript}>
          <Text style={styles.body}>Reproducing the login failure with the smallest request that triggers it.</Text>
          <Text style={styles.dim}>read src/auth/session.ts</Text>
          {opened && (
            <Text accessibilityLiveRegion="polite" style={styles.dim}>
              Opened session {opened}
            </Text>
          )}
        </View>
        <StepDynamicRuns stepSessionId={stepSessionId} openSession={setOpened} />
      </View>
    </PoNativeProvider>
  );
}

const meta = {
  title: 'Workflow/Step with dynamic runs (native)',
  component: StepDynamicRuns,
  tags: ['style-system', 'mockup', 'native'],
};
export default meta;

export const Playground = { render: () => <Target stepSessionId={MIXED} /> };
export const MixedOutcomesDark = { render: () => <Target stepSessionId={MIXED} scheme="dark" /> };
export const Stopped = { render: () => <Target stepSessionId={STOPPED} /> };
/** A step whose agent never fanned out shows only its transcript. */
export const NoRuns = { render: () => <Target stepSessionId={NONE} /> };

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  phone: { height: 852, width: '100%', backgroundColor: theme.colors.bg },
  header: {
    gap: theme.spacing(1),
    padding: theme.spacing(4),
    borderBottomWidth: 1,
    borderBottomColor: theme.colors.border,
    backgroundColor: theme.colors.rail,
  },
  heading: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.lg,
    lineHeight: theme.lineHeight.lg,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.hi,
  },
  transcript: { flex: 1, gap: theme.spacing(2), padding: theme.spacing(4) },
  body: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.text,
  },
  dim: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.dim,
  },
}));
