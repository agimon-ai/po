import {
  Button,
  ChevronDownIcon,
  ChevronRightIcon,
  Dot,
  ListRow,
  PoNativeProvider,
  StatusBadge,
  fontOf,
} from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { useState } from 'react';
import { Pressable, ScrollView, Text, View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import type { WorkflowJobView, WorkflowRunView } from '../../../../../../types/webWorkflows';
import { MIXED_WORKFLOW } from '../../_components/dynamicWorkflow.fixtures';
import { dynamicWorkflows } from '../../_lib/dynamicWorkflowStore.native';
import {
  NOW,
  DYNAMIC_STEP_IDS,
  running,
  earlier,
  failed,
  paused,
  waiting,
  succeeded,
  starting,
  fannedOut,
  nestedRun,
  nestedFailedRun,
  SELECTION_FALLBACKS,
} from './workflowDock.fixtures';
import { WorkflowDockView } from './WorkflowDockView.native';

DYNAMIC_STEP_IDS.forEach((sessionId) =>
  dynamicWorkflows.update(sessionId, () => ({
    version: 1,
    revision: 1,
    sessionId,
    runs: [MIXED_WORKFLOW],
  })),
);

function Target({
  initial = running,
  runs = [running, failed, paused, succeeded, earlier, starting],
  scheme = 'light',
  mode = 'overview',
}: {
  initial?: WorkflowRunView | null;
  runs?: WorkflowRunView[];
  scheme?: 'light' | 'dark';
  mode?: 'overview' | 'picker' | 'delete';
}) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  const [run, setRun] = useState(initial);
  const [opened, setOpened] = useState<string>();
  const tabs = (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      style={styles.tabsBar}
      contentContainerStyle={styles.tabs}
      accessibilityRole="tablist"
    >
      {['Activity', 'Context', 'Artifacts', 'Workflow', 'Calendar'].map((label) => (
        <View
          key={label}
          accessibilityRole="tab"
          accessibilityState={{ selected: label === 'Workflow' }}
          style={styles.tab(label === 'Workflow')}
        >
          <Text style={styles.tabText(label === 'Workflow')}>{label}</Text>
        </View>
      ))}
    </ScrollView>
  );
  return (
    <PoNativeProvider>
      <View style={styles.phone}>
        <View style={styles.handleArea}>
          <View style={styles.handle} />
        </View>
        <WorkflowDockView
          run={run ?? undefined}
          runs={runs}
          now={NOW}
          dockHeader={tabs}
          initialMode={mode}
          onSelectRun={setRun}
          onOpenStep={(_job, step) => setOpened(step)}
          onStop={() => setOpened('Stop action requires a connected session')}
          onDelete={() => setOpened('Delete action requires a connected session')}
          onLaunch={() => setOpened('Launch uses the existing workflow catalog')}
        />
        {opened ? (
          <Text accessibilityLiveRegion="polite" style={styles.notice}>
            {opened}
          </Text>
        ) : null}
      </View>
    </PoNativeProvider>
  );
}

const meta = {
  title: 'Workflow/WorkflowDockPanel (native)',
  component: WorkflowDockView,
  tags: ['style-system', 'native'],
};
export default meta;
export const Playground = { render: () => <Target /> };
export const Light = { render: () => <Target scheme="light" /> };
export const Dark = { render: () => <Target scheme="dark" /> };
export const Failed = { render: () => <Target initial={failed} /> };
export const Paused = { render: () => <Target initial={paused} /> };
export const Succeeded = { render: () => <Target initial={succeeded} /> };
export const Starting = { render: () => <Target initial={starting} /> };
export const Empty = { render: () => <Target initial={null} /> };
export const Picker = { render: () => <Target mode="picker" /> };
export const DeleteConfirmation = { render: () => <Target initial={succeeded} mode="delete" /> };
export const WithDynamicRuns = { render: () => <Target initial={fannedOut} /> };
export const LongContent = {
  render: () => (
    <Target
      initial={{
        ...failed,
        displayName: 'release-hardening with long workflow and step names',
        errorMessage: `${failed.errorMessage}. The failing browser scenario is the workflow run picker after reconnecting to a session.`,
      }}
    />
  ),
};

/*
 * A run parked on the person's approval: rose, the gentle ask, rather than "Run failed", no
 * recover hint, and the asking step is not shown as moving. Approved target images live in
 * .tmp/design/po-workflow/WorkflowDockPanel/approved.
 */
function WaitingDockTarget({ scheme = 'light' }: { scheme?: 'light' | 'dark' }) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  return (
    <PoNativeProvider>
      <View style={styles.phone}>
        <View style={styles.handleArea}>
          <View style={styles.handle} />
        </View>
        <ScrollView style={styles.list} contentContainerStyle={styles.nestedContent}>
          <View style={styles.nestedHeader}>
            <Dot tone="magenta" />
            <View style={styles.headerText}>
              <Text accessibilityRole="header" style={styles.nestedName} numberOfLines={1}>
                {waiting.displayName}
              </Text>
              <Text style={styles.nestedMeta} numberOfLines={1}>
                approve &gt; Confirm production deploy
              </Text>
            </View>
            <StatusBadge tone="accent">Waiting</StatusBadge>
          </View>
          <View accessibilityLiveRegion="polite" style={styles.waitingBanner}>
            <Text style={styles.waitingTitle}>Waiting for your approval</Text>
            <Text style={styles.nestedMeta}>
              The deploy step is paused until you approve or reject the pending request.
            </Text>
            <View style={styles.actionRow}>
              <Button variant="primary" onPress={() => undefined}>
                Review approval
              </Button>
            </View>
          </View>
          {waiting.jobs.map((job) => (
            <View key={job.name} style={styles.sectionBlock}>
              <Text style={styles.nestedName}>{job.name}</Text>
              {job.steps.map((step) => (
                <ListRow
                  key={step.name}
                  title={step.name}
                  description={step.status}
                  disabled={step.status === 'pending'}
                />
              ))}
            </View>
          ))}
        </ScrollView>
        <View style={styles.targetFooter}>
          <Button variant="outline" onPress={() => undefined}>
            Start workflow
          </Button>
          <Button variant="danger" onPress={() => undefined}>
            Stop
          </Button>
        </View>
      </View>
    </PoNativeProvider>
  );
}

function StopConfirmNativeTarget({
  variant = 'running',
  scheme = 'light',
}: {
  variant?: 'running' | 'waiting';
  scheme?: 'light' | 'dark';
}) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  const isWaiting = variant === 'waiting';
  return (
    <PoNativeProvider>
      <View style={styles.phone}>
        <View style={styles.handleArea}>
          <View style={styles.handle} />
        </View>
        <View style={styles.confirmBody}>
          <View style={styles.nestedHeader}>
            <StatusBadge tone={isWaiting ? 'accent' : 'running'}>{isWaiting ? 'Waiting' : 'Running'}</StatusBadge>
            <Text style={styles.nestedMeta}>{isWaiting ? waiting.displayName : running.displayName}</Text>
          </View>
          <Text accessibilityRole="header" style={styles.confirmTitle}>
            {isWaiting ? 'Stop waiting workflow?' : 'Stop this workflow run?'}
          </Text>
          <Text style={styles.confirmCopy}>
            {isWaiting
              ? 'This run is waiting for your approval. Stopping cancels the run and withdraws pending approval requests so nothing stays stuck in your inbox.'
              : 'Stopping cancels the active step. Child step sessions remain accessible in history, and you can start a fresh run later.'}
          </Text>
          <View style={styles.confirmActions}>
            <Button variant="danger" onPress={() => undefined}>
              {isWaiting ? 'Stop and withdraw approval' : 'Stop workflow'}
            </Button>
            <Button variant="outline" onPress={() => undefined}>
              Cancel
            </Button>
          </View>
        </View>
      </View>
    </PoNativeProvider>
  );
}

function FailedRecoverNativeTarget({ scheme = 'light' }: { scheme?: 'light' | 'dark' }) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  return (
    <PoNativeProvider>
      <View style={styles.phone}>
        <View style={styles.handleArea}>
          <View style={styles.handle} />
        </View>
        <ScrollView style={styles.list} contentContainerStyle={styles.nestedContent}>
          <View style={styles.nestedHeader}>
            <Dot tone="red" />
            <View style={styles.headerText}>
              <Text accessibilityRole="header" style={styles.nestedName} numberOfLines={1}>
                {failed.displayName}
              </Text>
              <Text style={styles.failedSubtitle} numberOfLines={1}>
                Failed at test &gt; pnpm test
              </Text>
            </View>
            <StatusBadge tone="error">Failed</StatusBadge>
          </View>
          <View accessibilityLiveRegion="polite" style={styles.failedBanner}>
            <Text style={styles.failedSubtitle}>{failed.errorMessage}</Text>
            <View style={styles.actionRow}>
              <Button variant="primary" onPress={() => undefined}>
                Ask agent to recover
              </Button>
              <Button variant="outline" onPress={() => undefined}>
                Inspect step
              </Button>
            </View>
          </View>
        </ScrollView>
      </View>
    </PoNativeProvider>
  );
}

export const Waiting = { render: () => <Target initial={waiting} /> };
export const WaitingTargetLight = { render: () => <WaitingDockTarget scheme="light" /> };
export const WaitingTargetDark = { render: () => <WaitingDockTarget scheme="dark" /> };
export const StopConfirmRunning = { render: () => <StopConfirmNativeTarget variant="running" scheme="light" /> };
export const StopConfirmWaiting = { render: () => <StopConfirmNativeTarget variant="waiting" scheme="light" /> };
export const StopConfirmWaitingDark = { render: () => <StopConfirmNativeTarget variant="waiting" scheme="dark" /> };
export const FailedRecoverTarget = { render: () => <FailedRecoverNativeTarget scheme="light" /> };

// ponytail: Fixed journal fixtures only. Connect the approved composition to the native runtime separately.
function NestedChildJobsTarget({
  scheme = 'light',
  failedChild = false,
  collapsed = false,
}: {
  scheme?: 'light' | 'dark';
  failedChild?: boolean;
  collapsed?: boolean;
}) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  const run = failedChild ? nestedFailedRun : nestedRun;
  const [closed, setClosed] = useState<string[]>(collapsed ? ['setup', 'build', 'release'] : ['setup', 'release']);
  const [opened, setOpened] = useState('');
  const childIds = new Set(
    run.children?.flatMap((group) => group.invocations.map((child) => `${child.job}:${child.invocationId}`)),
  );
  const roots = run.jobs.filter((job) => !childIds.has(job.name));
  function branch(job: WorkflowJobView, label = job.name) {
    const open = !closed.includes(job.name);
    const children =
      run.children?.filter((group) => group.lead === job.name).flatMap((group) => group.invocations) ?? [];
    return (
      <View key={job.name}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${label}, ${job.status}`}
          aria-expanded={open}
          style={styles.nestedJob}
          onPress={() =>
            setClosed((items) => (open ? [...items, job.name] : items.filter((name) => name !== job.name)))
          }
        >
          {open ? <ChevronDownIcon size={16} color="dim" /> : <ChevronRightIcon size={16} color="dim" />}
          <Text style={styles.nestedName}>{label}</Text>
          <StatusBadge
            tone={
              job.status === 'failed'
                ? 'error'
                : job.status === 'completed'
                  ? 'ok'
                  : job.status === 'running'
                    ? 'running'
                    : 'neutral'
            }
          >
            {job.status}
          </StatusBadge>
        </Pressable>
        {open ? (
          <View>
            {job.steps.map((step) => (
              <View key={step.name}>
                <ListRow
                  title={step.name}
                  description={step.status}
                  style={styles.nestedStep}
                  disabled={step.status === 'pending'}
                  onPress={() => setOpened(`Preview step: ${job.name} / ${step.name}`)}
                />
                {step.reason ? <Text style={styles.nestedError}>{step.reason}</Text> : null}
              </View>
            ))}
            {children.length ? (
              <View accessibilityLabel={`Child jobs of ${label}`} style={styles.childJobs}>
                <Text accessibilityRole="header" style={styles.nestedMeta}>
                  Child jobs {children.length}
                </Text>
                {children.map((child) => {
                  const progress = run.jobs.find((item) => item.name === `${child.job}:${child.invocationId}`);
                  return progress ? (
                    branch(progress, child.job)
                  ) : (
                    <Text key={child.invocationId} style={styles.nestedMeta}>
                      Progress unavailable for {child.job}
                    </Text>
                  );
                })}
              </View>
            ) : null}
          </View>
        ) : null}
      </View>
    );
  }
  return (
    <PoNativeProvider>
      <ScrollView style={styles.phone} contentContainerStyle={styles.nestedContent}>
        <Text style={styles.nestedMeta}>Job tree target. Child jobs stay inside their parent.</Text>
        <View style={styles.nestedHeader}>
          <Text accessibilityRole="header" style={styles.nestedName}>
            {run.displayName}
          </Text>
          <StatusBadge tone="running">running</StatusBadge>
        </View>
        <View style={styles.nestedHeader}>
          <Text accessibilityRole="header" style={styles.nestedName}>
            Jobs
          </Text>
          <Text style={styles.nestedMeta}>
            {roots.filter((job) => job.status === 'completed' || job.status === 'skipped').length}/{roots.length}
          </Text>
        </View>
        {roots.map((job) => branch(job))}
        <Text accessibilityLiveRegion="polite" style={styles.nestedMeta}>
          {opened || 'Expand a job or tap a step. Story preview only.'}
        </Text>
      </ScrollView>
    </PoNativeProvider>
  );
}
/** A run whose model choice was not declared says what it used instead. */
export const SelectionFallbackTarget = {
  tags: ['mockup', 'native'],
  render: () => <Target initial={{ ...running, selectionWarnings: SELECTION_FALLBACKS }} />,
};
export const NestedChildJobs = { render: () => <NestedChildJobsTarget /> };
export const NestedChildJobsDark = { render: () => <NestedChildJobsTarget scheme="dark" /> };
export const NestedChildJobsFailed = { render: () => <NestedChildJobsTarget failedChild /> };
export const NestedChildJobsCollapsed = { render: () => <NestedChildJobsTarget collapsed /> };

const styles = StyleSheet.create((theme: PoNativeTheme) => {
  const text = {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    color: theme.colors.text,
  };
  return {
    phone: { width: '100%', height: 852, backgroundColor: theme.colors.rail },
    nestedContent: { padding: theme.spacing(5), gap: theme.spacing(2) },
    nestedHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: theme.spacing(2),
      minHeight: 44,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: theme.colors.border,
    },
    nestedName: { ...text, color: theme.colors.hi, fontWeight: theme.fontWeight.semibold, flex: 1 },
    nestedMeta: { ...text, fontSize: theme.fontSize.sm, color: theme.colors.dim },
    nestedJob: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2), minHeight: 44 },
    nestedStep: { marginLeft: theme.spacing(4) },
    nestedError: { ...text, color: theme.colors.red, marginLeft: theme.spacing(4) },
    childJobs: {
      marginLeft: theme.spacing(4),
      borderLeftWidth: StyleSheet.hairlineWidth,
      borderLeftColor: theme.colors.border,
      paddingLeft: theme.spacing(3),
    },
    list: { flex: 1 },
    handleArea: { alignItems: 'center', padding: theme.spacing(3) },
    handle: {
      width: theme.spacing(9),
      height: theme.spacing(1),
      borderRadius: theme.borderRadius.full,
      backgroundColor: theme.colors.border,
    },
    tabsBar: {
      flexGrow: 0,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: theme.colors['border-soft'],
    },
    tabs: { gap: theme.spacing(6), paddingHorizontal: theme.spacing(5) },
    tab: (active: boolean) => ({
      minHeight: 44,
      justifyContent: 'center',
      borderBottomWidth: 2,
      borderBottomColor: active ? theme.colors.green : 'transparent',
      paddingBottom: theme.spacing(1),
    }),
    tabText: (active: boolean) => ({
      ...text,
      fontWeight: active ? theme.fontWeight.semibold : theme.fontWeight.medium,
      color: active ? theme.colors.hi : theme.colors.text,
    }),
    notice: { ...text, color: theme.colors.dim, padding: theme.spacing(3) },
    headerText: { flex: 1, minWidth: 0, gap: theme.spacing(0.5) },
    waitingBanner: {
      gap: theme.spacing(2),
      padding: theme.spacing(3),
      borderRadius: theme.borderRadius.md,
      borderWidth: 1,
      borderColor: theme.colors.magenta,
      backgroundColor: theme.colors.panel,
    },
    waitingTitle: { ...text, color: theme.colors.hi, fontWeight: theme.fontWeight.semibold },
    failedBanner: {
      gap: theme.spacing(2),
      padding: theme.spacing(3),
      borderRadius: theme.borderRadius.md,
      borderWidth: 1,
      borderColor: theme.colors.red,
      backgroundColor: theme.colors.panel,
    },
    failedSubtitle: { ...text, fontSize: theme.fontSize.sm, color: theme.colors.red },
    actionRow: { flexDirection: 'row', flexWrap: 'wrap', gap: theme.spacing(2), paddingTop: theme.spacing(1) },
    sectionBlock: { gap: theme.spacing(1), paddingTop: theme.spacing(2) },
    targetFooter: {
      flexDirection: 'row',
      justifyContent: 'space-between',
      alignItems: 'center',
      gap: theme.spacing(2),
      padding: theme.spacing(4),
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: theme.colors.border,
    },
    confirmBody: { padding: theme.spacing(5), gap: theme.spacing(3) },
    confirmTitle: {
      ...text,
      fontSize: theme.fontSize.lg,
      fontWeight: theme.fontWeight.semibold,
      color: theme.colors.hi,
    },
    confirmCopy: { ...text, color: theme.colors.text },
    confirmActions: { gap: theme.spacing(2), paddingTop: theme.spacing(2) },
  };
});
