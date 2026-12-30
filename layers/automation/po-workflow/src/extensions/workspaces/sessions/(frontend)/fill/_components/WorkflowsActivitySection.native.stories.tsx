import { PoNativeProvider } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { ScrollView, View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import { MIXED_WORKFLOW, RUNNING_WORKFLOW } from '../../_components/dynamicWorkflow.fixtures';
import { dynamicWorkflows } from '../../_lib/dynamicWorkflowStore.native';
import { workflows } from '../../_lib/workflowsStore.native';
import { failed, paused, running, succeeded, waiting } from '../../dock/_components/workflowDock.fixtures';
import { WorkflowsActivitySection } from './WorkflowsActivitySection.native';

const ACTIVE_SESSION = 'native-activity-active';
const PENDING_SESSION = 'native-activity-pending';
const IDLE_SESSION = 'native-activity-idle';

workflows.update(ACTIVE_SESSION, (current) => ({
  ...current,
  runs: [
    { ...running, launcherSessionId: ACTIVE_SESSION },
    { ...paused, launcherSessionId: ACTIVE_SESSION },
    { ...waiting, launcherSessionId: ACTIVE_SESSION },
    { ...failed, launcherSessionId: ACTIVE_SESSION },
    { ...succeeded, launcherSessionId: ACTIVE_SESSION },
  ],
}));

dynamicWorkflows.update(ACTIVE_SESSION, () => ({
  version: 1,
  revision: 1,
  sessionId: ACTIVE_SESSION,
  runs: [RUNNING_WORKFLOW, MIXED_WORKFLOW],
}));

workflows.update(PENDING_SESSION, (current) => ({
  ...current,
  pendingLaunch: {
    workflowPath: '.po/workflows/release.workflow.yaml',
    line: '/workflow .po/workflows/release.workflow.yaml',
    requestedAt: Date.now() - 25_000,
    knownRuns: [],
  },
  runs: [{ ...running, launcherSessionId: PENDING_SESSION }],
}));

workflows.update(IDLE_SESSION, (current) => ({
  ...current,
  runs: [],
}));

function Target({ sessionId, scheme = 'light' }: { sessionId: string; scheme?: 'light' | 'dark' }) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  return (
    <PoNativeProvider>
      <ScrollView style={styles.phone} contentContainerStyle={styles.content}>
        <View style={styles.card}>
          <WorkflowsActivitySection {...slotPropsFixture({ sessionId }).props} />
        </View>
      </ScrollView>
    </PoNativeProvider>
  );
}

const meta = {
  title: 'Workflow/WorkflowsActivitySection (native)',
  component: WorkflowsActivitySection,
  tags: ['style-system', 'mockup', 'native'],
};
export default meta;

export const Playground = { render: () => <Target sessionId={ACTIVE_SESSION} scheme="light" /> };
export const Dark = { render: () => <Target sessionId={ACTIVE_SESSION} scheme="dark" /> };
export const PendingLaunch = { render: () => <Target sessionId={PENDING_SESSION} scheme="light" /> };
export const PendingLaunchDark = { render: () => <Target sessionId={PENDING_SESSION} scheme="dark" /> };
export const Idle = { render: () => <Target sessionId={IDLE_SESSION} scheme="light" /> };

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  phone: { height: 852, width: '100%', backgroundColor: theme.colors.bg },
  content: { padding: theme.spacing(4) },
  card: {
    borderRadius: theme.borderRadius.md,
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.panel,
    padding: theme.spacing(2),
  },
}));
