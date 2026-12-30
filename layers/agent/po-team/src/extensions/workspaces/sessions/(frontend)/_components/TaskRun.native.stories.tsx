import { PoNativeProvider } from '@agimon-ai/po-native-components';
import { useWindowDimensions, View } from 'react-native';
import { UnistylesRuntime } from 'react-native-unistyles';

import { TaskRunView } from './TaskRun.native';
function TaskRun({ failed = false, scheme = 'dark' }: { failed?: boolean; scheme?: 'light' | 'dark' }) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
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
  return (
    <PoNativeProvider>
      <View style={{ height: useWindowDimensions().height }}>{view}</View>
    </PoNativeProvider>
  );
}
const meta = { title: 'Team/TaskRun (native)', component: TaskRunView, tags: ['style-system', 'native'] };
export default meta;
export const LiveWork = { render: () => <TaskRun /> };
export const Recovery = { render: () => <TaskRun failed /> };
export const LiveWorkLight = { render: () => <TaskRun scheme="light" /> };
export const RecoveryLight = { render: () => <TaskRun scheme="light" failed /> };
