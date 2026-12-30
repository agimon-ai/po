import { builtinTheme, themeCssText, themeCssVariables } from '@agimon-ai/po-theme';
/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * looking for a bare `const meta`, so the export is not named at the point of
 * definition.
 *
 * One dialog only. The component owns its DialogContent, which is portalled to
 * document.body and centred, so a second mode rendered beside it would land on
 * exactly the same pixels; edit and message are reached from the buttons here.
 * The sender comes from the contracts package's own testing fixture, so an edit
 * is recorded rather than sent.
 */
import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import type { CSSProperties } from 'react';

import type { WebTask } from '../../../../../../types/webTasks';
import { markTaskPending } from '../../channel/_lib/tasksModel';
import { tasks as taskStore } from '../../channel/_lib/tasksStore';
import { exactControl, storyTarget, uncertainControl, unconfirmedNotice } from './taskControl.fixture';
import { TaskDetailDialog } from './TaskDetailDialog';
import { TaskStoryPreview } from './TaskStoryPreview.fixture';

const createStoryHost = (sessionId: string) => slotPropsFixture({ sessionId }).props;

const NOW = Date.now();
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const isoAgo = (ms: number) => new Date(NOW - ms).toISOString();

const LINKED_TASKS: WebTask[] = [
  {
    id: 9,
    subject: 'Wire the style-system capture harness',
    status: 'completed',
    blockedBy: [],
  },
  {
    id: 11,
    subject: 'Verify native token exports across stories',
    status: 'in_progress',
    blockedBy: [],
  },
  {
    id: 15,
    subject: 'Ship updated task detail dialog screenshots',
    status: 'pending',
    blockedBy: [12],
  },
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

const darkTheme = builtinTheme('po-nord-dark');
const darkStyle = darkTheme ? ({ ...themeCssVariables(darkTheme), colorScheme: 'dark' } as CSSProperties) : undefined;

const meta = {
  title: 'Task/TaskDetailDialog',
  component: TaskDetailDialog,
  tags: ['style-system', 'mockup'],
};

export default meta;

export const Playground = {
  render: () => (
    <div className="flex min-h-96 flex-col gap-6 bg-po-bg p-6">
      <span className="text-sm text-po-dim">view mode · a delegated task with Markdown, blockers, and run link</span>
      <TaskDetailDialog
        controlAllowed
        task={TASK}
        tasks={ALL_TASKS}
        sessionId="s1"
        mode="view"
        send={slot.sendSessionFrame}
        onClose={() => undefined}
        onSelectTask={() => undefined}
        openRun={() => undefined}
      />
    </div>
  ),
};

/** Anchored to the render day in UTC, so the counter always reads #4. */
const OVERRUN = {
  window: '1d',
  anchor: new Date(Date.parse(new Date().toISOString().slice(0, 10)) - 3 * DAY_MS).toISOString(),
  zone: 'UTC',
};

export const PastDue = {
  render: () => (
    <div className="flex min-h-96 flex-col gap-6 bg-po-bg p-6">
      <span className="text-sm text-po-dim">
        view mode · a 1d timebox that started three days ago, so it reads overrun in magenta
      </span>
      <TaskDetailDialog
        controlAllowed
        task={{ ...TASK, timebox: OVERRUN }}
        tasks={ALL_TASKS}
        sessionId="s1"
        mode="view"
        send={slot.sendSessionFrame}
        onClose={() => undefined}
        onSelectTask={() => undefined}
      />
    </div>
  ),
};

export const Edit = {
  render: () => (
    <div className="flex min-h-96 flex-col gap-6 bg-po-bg p-6">
      <TaskDetailDialog
        controlAllowed
        task={TASK}
        tasks={ALL_TASKS}
        sessionId="s1"
        mode="edit"
        send={slot.sendSessionFrame}
        onClose={() => undefined}
      />
    </div>
  ),
};

export const Message = {
  render: () => (
    <div className="flex min-h-96 flex-col gap-6 bg-po-bg p-6">
      <TaskDetailDialog
        controlAllowed
        task={TASK}
        tasks={ALL_TASKS}
        sessionId="s1"
        mode="message"
        send={slot.sendSessionFrame}
        onClose={() => undefined}
      />
    </div>
  ),
};

const MINIMAL_TASK: WebTask = {
  id: 3,
  subject: 'Confirm deployment window',
  status: 'pending',
  blockedBy: [],
};

export const MinimalEmpty = {
  render: () => (
    <div className="flex min-h-96 flex-col gap-6 bg-po-bg p-6">
      <TaskDetailDialog
        controlAllowed
        task={MINIMAL_TASK}
        tasks={[MINIMAL_TASK]}
        sessionId="s1"
        mode="view"
        send={slot.sendSessionFrame}
        onClose={() => undefined}
      />
    </div>
  ),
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
  render: () => (
    <div className="flex min-h-96 flex-col gap-6 bg-po-bg p-6">
      <TaskDetailDialog
        controlAllowed
        task={FAILED_TASK}
        tasks={[...LINKED_TASKS, FAILED_TASK]}
        sessionId="s1"
        mode="view"
        send={slot.sendSessionFrame}
        onClose={() => undefined}
        onSelectTask={() => undefined}
        openRun={() => undefined}
      />
    </div>
  ),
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

/** Step 7 target: a long run outcome scrolls inside its box so the facts below stay in reach. */
export const LongOutput = {
  tags: ['style-system'],
  render: () => (
    <div className="flex min-h-96 flex-col gap-6 bg-po-bg p-6">
      <TaskDetailDialog
        controlAllowed
        task={LONG_OUTPUT_TASK}
        tasks={[...LINKED_TASKS, LONG_OUTPUT_TASK]}
        sessionId="s1"
        mode="view"
        send={slot.sendSessionFrame}
        onClose={() => undefined}
        onSelectTask={() => undefined}
        openRun={() => undefined}
      />
    </div>
  ),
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
  render: () => (
    <div className="flex min-h-96 flex-col gap-6 bg-po-bg p-6">
      <TaskDetailDialog
        controlAllowed
        task={STANDING_TASK}
        tasks={[STANDING_TASK]}
        sessionId="s1"
        mode="view"
        send={slot.sendSessionFrame}
        onClose={() => undefined}
      />
    </div>
  ),
};

const LONG_SUBJECT_TASK: WebTask = {
  ...TASK,
  id: 24,
  subject:
    'Audit every web and native task detail sheet interaction across narrow phone viewports, keyboard navigation, and screen readers',
};

export const LongSubject = {
  render: () => (
    <div className="flex min-h-96 flex-col gap-6 bg-po-bg p-6">
      <TaskDetailDialog
        controlAllowed
        task={LONG_SUBJECT_TASK}
        tasks={[...LINKED_TASKS, LONG_SUBJECT_TASK]}
        sessionId="s1"
        mode="view"
        send={slot.sendSessionFrame}
        onClose={() => undefined}
        onSelectTask={() => undefined}
      />
    </div>
  ),
};

/** An edit sent long ago that never landed: sentAt 0 is always past the timeout. */
const NOT_APPLIED_TASK: WebTask = { ...TASK, id: 15, status: 'pending', delegation: undefined };
taskStore.update('s-ack', () =>
  markTaskPending(
    { tasks: [NOT_APPLIED_TASK], rev: 3 },
    NOT_APPLIED_TASK.id,
    'edit',
    'Update task #15: set status to in_progress.',
    0,
  ),
);

/** Step 8 target: an unapplied edit says so and offers Resend; a failed task offers Retry. */
export const NotAppliedYet = {
  tags: ['style-system'],
  render: () => (
    <div className="flex min-h-96 flex-col gap-6 bg-po-bg p-6">
      <TaskDetailDialog
        controlAllowed
        task={NOT_APPLIED_TASK}
        tasks={[...LINKED_TASKS, NOT_APPLIED_TASK]}
        sessionId="s-ack"
        mode="view"
        send={slot.sendSessionFrame}
        onClose={() => undefined}
        onSelectTask={() => undefined}
      />
    </div>
  ),
};

/** po-team's run control, stubbed: steering reports delivery, stopping succeeds. */
const RUN_CONTROL = {
  version: 1 as const,
  steer: async () => ({ state: 'delivered' as const, message: 'Delivered.' }),
  stop: async () => true,
};

/** Step 9 target: a live delegated task offers Stop run beside Message, through po-team. */
export const RunControl = {
  tags: ['style-system'],
  render: () => (
    <div className="flex min-h-96 flex-col gap-6 bg-po-bg p-6">
      <TaskDetailDialog
        controlAllowed
        task={TASK}
        tasks={ALL_TASKS}
        sessionId="s1"
        mode="view"
        send={slot.sendSessionFrame}
        onClose={() => undefined}
        onSelectTask={() => undefined}
        openRun={() => undefined}
        runControl={exactControl}
      />
    </div>
  ),
};

export const Result = {
  tags: ['style-system'],
  render: () => <TaskStoryPreview createHost={createStoryHost} screen="Result" />,
};

export const Active = {
  tags: ['style-system'],
  render: () => <TaskStoryPreview createHost={createStoryHost} screen="Active" />,
};

export const Returned = {
  tags: ['style-system'],
  render: () => <TaskStoryPreview createHost={createStoryHost} screen="Returned" />,
};

export const Waiting = {
  tags: ['style-system'],
  render: () => <TaskStoryPreview createHost={createStoryHost} screen="Waiting" />,
};

export const Dependency = {
  tags: ['style-system'],
  render: () => <TaskStoryPreview createHost={createStoryHost} screen="Dependency" />,
};

export const Failed = {
  tags: ['style-system'],
  render: () => <TaskStoryPreview createHost={createStoryHost} screen="Failed" />,
};

export const InaccessibleRun = {
  tags: ['style-system'],
  render: () => <TaskStoryPreview createHost={createStoryHost} screen="InaccessibleRun" />,
};

export const ResultDark = {
  tags: ['style-system'],
  render: () => <TaskStoryPreview createHost={createStoryHost} darkStyle={darkStyle} screen="Result" />,
};

export const ActiveDark = {
  tags: ['style-system'],
  render: () => <TaskStoryPreview createHost={createStoryHost} darkStyle={darkStyle} screen="Active" />,
};

export const ReturnedDark = {
  tags: ['style-system'],
  render: () => <TaskStoryPreview createHost={createStoryHost} darkStyle={darkStyle} screen="Returned" />,
};

export const WaitingDark = {
  tags: ['style-system'],
  render: () => <TaskStoryPreview createHost={createStoryHost} darkStyle={darkStyle} screen="Waiting" />,
};

export const DependencyDark = {
  tags: ['style-system'],
  render: () => <TaskStoryPreview createHost={createStoryHost} darkStyle={darkStyle} screen="Dependency" />,
};

export const FailedDark = {
  tags: ['style-system'],
  render: () => <TaskStoryPreview createHost={createStoryHost} darkStyle={darkStyle} screen="Failed" />,
};

export const InaccessibleRunDark = {
  tags: ['style-system'],
  render: () => <TaskStoryPreview createHost={createStoryHost} darkStyle={darkStyle} screen="InaccessibleRun" />,
};

// Control targets are snapshots: omit wall-clock facts and the live elapsed timer.
const CONTROL_TASK: WebTask = {
  ...TASK,
  createdAt: undefined,
  updatedAt: undefined,
  delegation: { ...TASK.delegation, runId: storyTarget.runId, startedAt: undefined },
};
// The dialog is portalled to body, outside the preview wrapper. Style the portal too.
function controlStory(state: 'viewer' | 'stop' | 'uncertain', dark = false) {
  const theme = builtinTheme(dark ? 'po-nord-dark' : 'po-bloom-light');
  return {
    render: () => (
      <div className="min-h-screen w-screen bg-po-bg text-po-text">
        {theme ? <style>{themeCssText(theme, ':root body, :root body [role="dialog"]')}</style> : null}
        {state === 'viewer' ? (
          <TaskStoryPreview
            viewer
            createHost={createStoryHost}
            darkStyle={dark ? darkStyle : undefined}
            screen="Active"
          />
        ) : (
          <TaskDetailDialog
            controlAllowed
            task={CONTROL_TASK}
            sessionId="s1"
            send={slot.sendSessionFrame}
            onClose={() => undefined}
            mode={state === 'stop' ? 'view' : 'message'}
            runControl={state === 'stop' ? exactControl : uncertainControl}
            initialConfirmation={state === 'stop' ? storyTarget : undefined}
            initialRunNote={state === 'uncertain' ? unconfirmedNotice : undefined}
          />
        )}
      </div>
    ),
  };
}
export const StopConfirmation = controlStory('stop');
export const StopConfirmationDark = controlStory('stop', true);
export const ReadOnlyViewer = controlStory('viewer');
export const ReadOnlyViewerDark = controlStory('viewer', true);
export const SteerUnconfirmed = controlStory('uncertain');
export const SteerUnconfirmedDark = controlStory('uncertain', true);

export const ReplacementRefused = {
  render: () => (
    <div className="min-h-96 w-full bg-po-bg">
      <TaskDetailDialog
        controlAllowed
        task={CONTROL_TASK}
        sessionId="s1"
        send={slot.sendSessionFrame}
        onClose={() => undefined}
        mode="view"
        runControl={exactControl}
        initialRunNote="This run is unavailable or has changed."
      />
    </div>
  ),
};

export const Unavailable = {
  render: () => (
    <div className="min-h-96 w-full bg-po-bg">
      <TaskDetailDialog
        controlAllowed
        task={CONTROL_TASK}
        sessionId="s1"
        send={slot.sendSessionFrame}
        onClose={() => undefined}
        mode="message"
        runControl={{ ...exactControl, resolveTarget: () => undefined }}
      />
    </div>
  ),
};

export const LegacyFallback = {
  render: () => (
    <div className="min-h-96 w-full bg-po-bg">
      <TaskDetailDialog
        controlAllowed
        task={CONTROL_TASK}
        sessionId="s1"
        send={slot.sendSessionFrame}
        onClose={() => undefined}
        mode="message"
        runControl={RUN_CONTROL}
      />
    </div>
  ),
};
