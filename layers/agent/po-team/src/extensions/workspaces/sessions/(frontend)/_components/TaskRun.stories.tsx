import { builtinTheme, themeCssVariables } from '@agimon-ai/po-theme';

import { TaskRunView } from './TaskRun';
function TaskRun({ failed = false }: { failed?: boolean }) {
  const run = {
    runId: failed ? 'calendar' : 'workspace',
    agent: failed ? 'Calendar agent' : 'Workspace agent',
    state: failed ? 'failed' : 'running',
    rawState: failed ? 'failed' : 'running',
    task: '',
    cwd: '',
    startedAt: 1,
    lastUpdate: 2,
    tail: failed
      ? []
      : [
          '✓　Created a test file',
          '✓　Ran the workflow',
          '●　Checking spreadsheet access',
          'Next: remove temporary files.',
        ],
  } as const;
  const task = {
    taskRef: failed ? '#7' : '#6',
    title: failed ? 'Check Calendar access' : 'Checking the temporary Space',
    followUpDraft: 'Review task #7.',
  };
  const view = (
    <TaskRunView run={{ ...run, tail: [...run.tail] }} task={task} onBack={() => {}} handoffComposerDraft={() => {}} />
  );
  return view;
}
const meta = { title: 'Team/TaskRun', component: TaskRunView, tags: ['style-system'] };
export default meta;
export const LiveWork = { render: () => <TaskRun /> };
export const Recovery = { render: () => <TaskRun failed /> };
export const LiveWorkDark = {
  render: () => (
    <div className="min-h-screen w-screen bg-po-bg" style={themeCssVariables(builtinTheme('po-nord-dark')!)}>
      <TaskRun />
    </div>
  ),
};
export const RecoveryDark = {
  render: () => (
    <div className="min-h-screen w-screen bg-po-bg" style={themeCssVariables(builtinTheme('po-nord-dark')!)}>
      <TaskRun failed />
    </div>
  ),
};
