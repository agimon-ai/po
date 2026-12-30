import { PoNativeProvider, fontOf } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { useState } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import type { DynamicWorkflowRun } from '../../../../../types/dynamicWorkflow';
import {
  FIXTURE_NOW,
  LONG_LABEL_WORKFLOW,
  MIXED_WORKFLOW,
  RUNNING_WORKFLOW,
  STOPPED_WORKFLOW,
} from './dynamicWorkflow.fixtures';
import { DynamicWorkflowActivity, DynamicWorkflowView } from './DynamicWorkflowView.native';

function Target({
  run,
  expanded = [],
  connected = true,
  scheme = 'light',
}: {
  run?: DynamicWorkflowRun;
  expanded?: string[];
  connected?: boolean;
  scheme?: 'light' | 'dark';
}) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  const [message, setMessage] = useState<string | null>(null);
  const runs = run ? [run] : [];
  return (
    <PoNativeProvider>
      <View style={styles.phone}>
        <View style={styles.activity}>
          <Text accessibilityRole="header" style={styles.heading}>
            Dynamic workflow
          </Text>
          <DynamicWorkflowActivity
            runs={run === RUNNING_WORKFLOW ? [run, MIXED_WORKFLOW] : runs}
            connected={connected}
            onOpen={() => setMessage('Workflows tab opened below.')}
          />
        </View>
        <View style={styles.header}>
          <Text accessibilityRole="header" style={styles.heading}>
            Dynamic workflows
          </Text>
        </View>
        {message && (
          <Text accessibilityLiveRegion="polite" style={styles.message}>
            {message}
          </Text>
        )}
        <DynamicWorkflowView
          runs={runs}
          now={FIXTURE_NOW}
          connected={connected}
          defaultExpandedKeys={expanded}
          onOpenAgent={(runId) => setMessage(`Live transcript tab: ${runId}`)}
        />
      </View>
    </PoNativeProvider>
  );
}

const meta = {
  title: 'Dynamic workflow/Runs (native)',
  component: DynamicWorkflowView,
  tags: ['style-system', 'mockup', 'native'],
};
export default meta;

export const Playground = { render: () => <Target run={RUNNING_WORKFLOW} /> };
export const Idle = { render: () => <Target /> };
export const Running = { render: () => <Target run={RUNNING_WORKFLOW} /> };
export const RunningDark = { render: () => <Target run={RUNNING_WORKFLOW} scheme="dark" /> };
export const MixedOutcomes = { render: () => <Target run={MIXED_WORKFLOW} /> };
export const MixedOutcomesDark = { render: () => <Target run={MIXED_WORKFLOW} scheme="dark" /> };
export const Stopped = { render: () => <Target run={STOPPED_WORKFLOW} /> };
export const ExpandedWithTranscript = { render: () => <Target run={RUNNING_WORKFLOW} expanded={['asset-1']} /> };
export const ExpandedWithTranscriptDark = {
  render: () => <Target run={RUNNING_WORKFLOW} expanded={['asset-1']} scheme="dark" />,
};
export const LongLabels = { render: () => <Target run={LONG_LABEL_WORKFLOW} /> };
export const Disconnected = { render: () => <Target run={RUNNING_WORKFLOW} connected={false} /> };

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  phone: { height: 852, width: '100%', backgroundColor: theme.colors.bg },
  activity: {
    borderBottomWidth: 1,
    borderBottomColor: theme.colors.border,
    backgroundColor: theme.colors.rail,
    padding: theme.spacing(3),
  },
  header: {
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
  message: {
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    padding: theme.spacing(3),
  },
}));
