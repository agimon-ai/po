import { runBrowserCallback } from '@agimon-ai/po-core/native';
import { PoNativeProvider, fontOf } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { Text, View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import type {} from '../../../../../../types/unistyles.native';
import { STEP_SESSION_PROVENANCE, type WorkflowRunView } from '../../../../../../types/webWorkflows';
import { workflows } from '../../_lib/workflowsStore.native';
import { StepParentFill } from './StepParentFill.native';

const STEP_SESSION_ID = 'native-step-parent-child';
const OWNER_SESSION_ID = 'native-step-parent-owner';
const MISSING_STEP_SESSION_ID = 'native-step-parent-missing';

const STEP_RUN: WorkflowRunView = {
  runKey: 'dev-fix-7',
  workspace: 'po',
  displayName: 'dev-fix',
  workflowPath: '.po/workflows/dev-fix.workflow.yaml',
  stage: 'running',
  startedAt: '2026-09-27T10:00:00.000Z',
  ownerSessionId: OWNER_SESSION_ID,
  jobs: [
    {
      name: 'diagnose',
      phase: 'job',
      status: 'running',
      steps: [
        {
          name: 'Diagnose the defect',
          status: 'running',
          ref: { kind: 'session', id: STEP_SESSION_ID, label: 'dev-fix: diagnose > Diagnose the defect' },
        },
      ],
    },
  ],
};

workflows.update(STEP_SESSION_ID, (current) => ({ ...current, parentRuns: [STEP_RUN] }));
workflows.update(MISSING_STEP_SESSION_ID, (current) => ({ ...current, parentRuns: [] }));

const lookups = {
  loading: () => runBrowserCallback<WorkflowRunView[]>(() => undefined),
  unavailable: async () => [],
  denied: async () => undefined,
  error: async () => {
    throw new Error('Offline');
  },
};
function Target({
  sessionId,
  scheme = 'light',
  state = 'unavailable',
}: {
  sessionId: string;
  scheme?: 'light' | 'dark';
  state?: keyof typeof lookups;
}) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  const slotProps = {
    ...slotPropsFixture({ sessionId }).props,
    sessionContext: {
      sessionId,
      provenance: STEP_SESSION_PROVENANCE,
      parentSessionId: OWNER_SESSION_ID,
    },
  };
  return (
    <PoNativeProvider>
      <View style={styles.phone}>
        <StepParentFill {...slotProps} lookupParent={lookups[state]} />
        <View style={styles.body}>
          <Text style={styles.bodyText}>Reproducing the login failure with the smallest request that triggers it.</Text>
        </View>
      </View>
    </PoNativeProvider>
  );
}

const meta = {
  title: 'Workflow/StepParentFill (native)',
  component: StepParentFill,
  tags: ['style-system', 'mockup', 'native'],
};
export default meta;

export const Playground = { render: () => <Target sessionId={STEP_SESSION_ID} scheme="light" /> };
export const Dark = { render: () => <Target sessionId={STEP_SESSION_ID} scheme="dark" /> };
export const RunUnavailable = { render: () => <Target sessionId={MISSING_STEP_SESSION_ID} scheme="light" /> };

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  phone: { height: 320, width: '100%', backgroundColor: theme.colors.bg },
  body: { padding: theme.spacing(4) },
  bodyText: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    color: theme.colors.text,
  },
}));

export const ParentFound = { render: () => <Target sessionId={STEP_SESSION_ID} /> };
export const Loading = { render: () => <Target sessionId={MISSING_STEP_SESSION_ID} state="loading" /> };
export const Unavailable = { render: () => <Target sessionId={MISSING_STEP_SESSION_ID} /> };
export const Denied = { render: () => <Target sessionId={MISSING_STEP_SESSION_ID} state="denied" /> };
export const RetryableError = { render: () => <Target sessionId={MISSING_STEP_SESSION_ID} state="error" /> };

export const LoadingDark = {
  render: () => <Target scheme="dark" sessionId={MISSING_STEP_SESSION_ID} state="loading" />,
};
export const UnavailableDark = { render: () => <Target scheme="dark" sessionId={MISSING_STEP_SESSION_ID} /> };
export const DeniedDark = { render: () => <Target scheme="dark" sessionId={MISSING_STEP_SESSION_ID} state="denied" /> };
export const RetryableErrorDark = {
  render: () => <Target scheme="dark" sessionId={MISSING_STEP_SESSION_ID} state="error" />,
};
