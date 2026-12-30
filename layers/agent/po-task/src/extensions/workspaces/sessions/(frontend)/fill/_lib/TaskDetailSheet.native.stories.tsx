import { PoNativeProvider } from '@agimon-ai/po-native-components';
/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * looking for a bare `const meta`, so the export is not named at the point of
 * definition.
 *
 * One sheet per story. The sheet is a bottom sheet over the whole screen, so a second
 * mode rendered beside it would land on the same pixels. The sender comes from
 * the contracts package's own testing fixture, so an edit is recorded rather
 * than sent.
 */
import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { useEffect } from 'react';
import { View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import type { WebTask } from '../../../../../../types/webTasks';
import { markTaskPending } from '../../channel/_lib/tasksModel';
import { tasks as taskStore } from '../../channel/_lib/tasksStore.native';
import type { SubagentRunControl } from './subagentRunControl';
import { exactControl, storyTarget, uncertainControl, unconfirmedNotice } from './taskControl.fixture';
import { TaskDetailSheet, type TaskSheetMode } from './TaskDetailSheet.native';
import { TaskJourneyMockup } from './TaskJourneyMockup.native.fixture';

const NOW = Date.now();
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const isoAgo = (ms: number) => new Date(NOW - ms).toISOString();

const LINKED_TASKS: WebTask[] = [
  { id: 9, subject: 'Wire the style-system capture harness', status: 'completed', blockedBy: [] },
  { id: 11, subject: 'Verify native token exports across stories', status: 'in_progress', blockedBy: [] },
  { id: 15, subject: 'Ship updated task detail sheet screenshots', status: 'pending', blockedBy: [12] },
];

const TASK: WebTask = {
  id: 12,
  subject: 'Render every plugin story and read the PNG',
  description:
    'One story file beside each component, verified through the `style-system` renderer:\n\n- Capture light and dark views\n- Inspect every PNG for layout clipping',
  activeForm: 'rendering stories',
  status: 'in_progress',
  blockedBy: [9, 11],
  owner: 'po-developer',
  createdAt: isoAgo(3 * HOUR_MS),
  updatedAt: isoAgo(8 * 60 * 1000),
  delegation: {
    agent: 'po-developer',
    identity: 'nadia-po-developer-1',
    state: 'running',
    model: 'claude-sonnet-4-5',
    startedAt: isoAgo(12 * 60 * 1000),
  },
};

const ALL_TASKS: WebTask[] = [...LINKED_TASKS, TASK];
const slot = slotPropsFixture({ sessionId: 's1' }).props;

function Sheet({
  mode,
  task = TASK,
  tasks = ALL_TASKS,
  scheme = 'light',
  runControl,
  confirm,
  viewer = false,
  note,
}: {
  mode: TaskSheetMode;
  task?: WebTask;
  tasks?: readonly WebTask[];
  scheme?: 'light' | 'dark';
  runControl?: SubagentRunControl;
  confirm?: boolean;
  viewer?: boolean;
  note?: string;
}) {
  useEffect(() => {
    UnistylesRuntime.setAdaptiveThemes(false);
    UnistylesRuntime.setTheme(scheme);
  }, [scheme]);
  return (
    <PoNativeProvider>
      <View style={styles.screen}>
        <TaskDetailSheet
          controlAllowed={!viewer}
          writable={!viewer}
          initialConfirmation={confirm ? storyTarget : undefined}
          initialRunNote={note}
          task={task}
          tasks={tasks}
          sessionId="s1"
          mode={mode}
          send={slot.sendSessionFrame}
          onClose={() => undefined}
          onSelectTask={() => undefined}
          {...(runControl ? { runControl } : {})}
        />
      </View>
    </PoNativeProvider>
  );
}

const meta = {
  title: 'Task/TaskDetailSheet (native)',
  component: TaskDetailSheet,
  tags: ['style-system', 'mockup', 'native'],
};

export default meta;

export const Playground = {
  render: () => <Sheet mode="view" />,
};

export const Edit = {
  render: () => <Sheet mode="edit" />,
};

export const Message = {
  render: () => <Sheet mode="message" />,
};

/** A 1d timebox anchored three days before the render day in UTC, so it always reads overrun #4 in magenta. */
const OVERRUN = {
  window: '1d',
  anchor: new Date(Date.parse(new Date().toISOString().slice(0, 10)) - 3 * DAY_MS).toISOString(),
  zone: 'UTC',
};

export const PastDue = {
  render: () => <Sheet mode="view" task={{ ...TASK, timebox: OVERRUN }} />,
};

const FAILED_TASK: WebTask = {
  id: 18,
  subject: 'Run workspace typecheck and unit tests',
  description: 'Verify `po-task` passes typecheck and Vitest before merging.',
  status: 'failed',
  blockedBy: [9],
  createdAt: isoAgo(5 * HOUR_MS),
  updatedAt: isoAgo(15 * 60 * 1000),
  delegation: {
    agent: 'po-developer',
    identity: 'omar-po-developer-2',
    state: 'failed',
    model: 'claude-sonnet-4-5',
    startedAt: isoAgo(22 * 60 * 1000),
    endedAt: isoAgo(15 * 60 * 1000),
    result: {
      status: 'failed',
      error: 'Vitest failed in tests/webTasksChannel.test.ts: expected bounded output length 500.',
      output: 'Ran 22 test files: 21 passed, 1 failed (1 assertion mismatch in task-graph projection).',
      durationMs: 412_000,
      toolCount: 14,
    },
  },
};

export const FailedDelegation = {
  render: () => <Sheet mode="view" task={FAILED_TASK} tasks={[...LINKED_TASKS, FAILED_TASK]} />,
};

/** The channel's bounded preview: up to 4000 chars, ending in an ellipsis when cut. */
const LONG_OUTPUT = `${Array.from(
  { length: 60 },
  (_, index) => `PASS tests/suite-${index + 1}.test.ts (${12 + (index % 7)} tests)`,
)
  .join('\n')
  .slice(0, 3999)}\u2026`;
const LONG_OUTPUT_TASK: WebTask = {
  ...FAILED_TASK,
  id: 14,
  status: 'completed',
  delegation: {
    ...FAILED_TASK.delegation,
    state: 'completed',
    result: { status: 'completed', output: LONG_OUTPUT, durationMs: 412_000, toolCount: 31 },
  },
};

/** Step 7 target: the sheet itself scrolls, so a long outcome needs no nested scroll on the phone. */
export const LongOutput = {
  tags: ['style-system', 'native'],
  render: () => <Sheet mode="view" task={LONG_OUTPUT_TASK} tasks={[...LINKED_TASKS, LONG_OUTPUT_TASK]} />,
};
const TODAY = new Date().toISOString().slice(0, 10);
const STANDING_TASK: WebTask = {
  id: 21,
  subject: 'Triage incoming support alerts and follow up',
  description: 'Check open customer escalations and summarize blockers.',
  status: 'failed',
  blockedBy: [],
  createdAt: isoAgo(12 * DAY_MS),
  updatedAt: isoAgo(2 * HOUR_MS),
  timebox: { window: '1d', target: 3, anchor: `${TODAY}T00:00:00.000Z`, zone: 'UTC' },
  runs: { total: 41, lastDoneAt: isoAgo(2 * HOUR_MS), window: 1, count: 2 },
};

export const StandingRoutine = {
  render: () => <Sheet mode="view" task={STANDING_TASK} tasks={[STANDING_TASK]} />,
};

const MINIMAL_TASK: WebTask = {
  id: 3,
  subject: 'Confirm deployment window',
  status: 'pending',
  blockedBy: [],
};

export const MinimalEmpty = {
  render: () => <Sheet mode="view" task={MINIMAL_TASK} tasks={[MINIMAL_TASK]} />,
};

const LONG_SUBJECT_TASK: WebTask = {
  ...TASK,
  id: 24,
  subject:
    'Audit every web and native task detail sheet interaction across narrow phone viewports, keyboard navigation, and screen readers',
};

export const LongSubject = {
  render: () => <Sheet mode="view" task={LONG_SUBJECT_TASK} tasks={[...LINKED_TASKS, LONG_SUBJECT_TASK]} />,
};

/** An edit sent long ago that never landed: sentAt 0 is always past the timeout. */
const NOT_APPLIED_TASK: WebTask = { ...TASK, id: 15, status: 'pending', delegation: undefined };
taskStore.update('s1', (current) =>
  markTaskPending(
    { ...current, tasks: [NOT_APPLIED_TASK] },
    NOT_APPLIED_TASK.id,
    'edit',
    'Update task #15: set status to in_progress.',
    0,
  ),
);

/** Step 8 target: an unapplied edit says so and offers Resend; a failed task offers Retry. */
export const NotAppliedYet = {
  tags: ['style-system', 'native'],
  render: () => <Sheet mode="view" task={NOT_APPLIED_TASK} tasks={[...LINKED_TASKS, NOT_APPLIED_TASK]} />,
};

/** po-team's run control, stubbed: steering reports delivery, stopping succeeds. */
const RUN_CONTROL: SubagentRunControl = {
  version: 1,
  steer: async () => ({ state: 'delivered', message: 'Delivered.' }),
  stop: async () => true,
};

/** Step 9 target: a live delegated task offers Stop run beside Message, through po-team. */
export const RunControl = {
  tags: ['style-system', 'native'],
  render: () => <Sheet mode="view" runControl={exactControl} />,
};

export const Dark = {
  render: () => <Sheet mode="view" scheme="dark" />,
};

const styles = StyleSheet.create((theme) => ({
  screen: {
    flex: 1,
    minHeight: 852,
    backgroundColor: theme.colors.bg,
  },
}));

export const Evidence = {
  tags: ['style-system', 'native'],
  render: () => <TaskJourneyMockup scene="evidence" />,
};

export const EvidenceDark = {
  tags: ['style-system', 'native'],
  render: () => <TaskJourneyMockup scene="evidence" dark />,
};

export const Running = {
  tags: ['style-system', 'native'],
  render: () => <TaskJourneyMockup scene="running" />,
};

export const RunningDark = {
  tags: ['style-system', 'native'],
  render: () => <TaskJourneyMockup scene="running" dark />,
};

export const Outcome = {
  tags: ['style-system', 'native'],
  render: () => <TaskJourneyMockup scene="outcome" />,
};

export const OutcomeDark = {
  tags: ['style-system', 'native'],
  render: () => <TaskJourneyMockup scene="outcome" dark />,
};

export const Waiting = {
  tags: ['style-system', 'native'],
  render: () => <TaskJourneyMockup scene="waiting" />,
};

export const WaitingDark = {
  tags: ['style-system', 'native'],
  render: () => <TaskJourneyMockup scene="waiting" dark />,
};

export const Dependency = {
  tags: ['style-system', 'native'],
  render: () => <TaskJourneyMockup scene="dependency" />,
};

export const DependencyDark = {
  tags: ['style-system', 'native'],
  render: () => <TaskJourneyMockup scene="dependency" dark />,
};

export const Failure = {
  tags: ['style-system', 'native'],
  render: () => <TaskJourneyMockup scene="failure" />,
};

export const FailureDark = {
  tags: ['style-system', 'native'],
  render: () => <TaskJourneyMockup scene="failure" dark />,
};

export const InaccessibleRun = {
  tags: ['style-system', 'native'],
  render: () => <TaskJourneyMockup scene="expired" />,
};

export const InaccessibleRunDark = {
  tags: ['style-system', 'native'],
  render: () => <TaskJourneyMockup scene="expired" dark />,
};

export const LongTranslation = {
  tags: ['style-system', 'native'],
  render: () => <TaskJourneyMockup scene="translated" />,
};

export const LongTranslationDark = {
  tags: ['style-system', 'native'],
  render: () => <TaskJourneyMockup scene="translated" dark />,
};

// Control targets are snapshots: omit wall-clock facts and the live elapsed timer.
const CONTROL_TASK: WebTask = {
  ...TASK,
  createdAt: undefined,
  updatedAt: undefined,
  delegation: { ...TASK.delegation, runId: storyTarget.runId, startedAt: undefined },
};
export const StopConfirmation = {
  render: () => <Sheet task={CONTROL_TASK} mode="view" runControl={exactControl} confirm />,
};

export const ReplacementRefused = {
  render: () => (
    <Sheet task={CONTROL_TASK} mode="view" runControl={exactControl} note="This run is unavailable or has changed." />
  ),
};

export const Unavailable = {
  render: () => (
    <Sheet task={CONTROL_TASK} mode="message" runControl={{ ...exactControl, resolveTarget: () => undefined }} />
  ),
};

export const LegacyFallback = { render: () => <Sheet task={CONTROL_TASK} mode="message" runControl={RUN_CONTROL} /> };

export const StopConfirmationDark = {
  render: () => <Sheet task={CONTROL_TASK} mode="view" runControl={exactControl} confirm scheme="dark" />,
};
export const ReadOnlyViewer = { render: () => <Sheet task={CONTROL_TASK} mode="view" viewer /> };
export const ReadOnlyViewerDark = { render: () => <Sheet task={CONTROL_TASK} mode="view" viewer scheme="dark" /> };
export const SteerUnconfirmed = {
  render: () => <Sheet task={CONTROL_TASK} mode="message" runControl={uncertainControl} note={unconfirmedNotice} />,
};
export const SteerUnconfirmedDark = {
  render: () => (
    <Sheet task={CONTROL_TASK} mode="message" runControl={uncertainControl} note={unconfirmedNotice} scheme="dark" />
  ),
};
