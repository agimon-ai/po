import { PoNativeProvider } from '@agimon-ai/po-native-components';
/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * looking for a bare `const meta`, so the export is not named at the point of
 * definition. The props come from the contracts package's own testing fixture,
 * so a change to the tool contract breaks this story at the type level.
 */
import { toolMessagePropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { type ReactNode, useEffect } from 'react';
import { ScrollView, Text, View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import { TaskToolMessage } from './TaskToolMessage.native';

const TASKS = [
  { id: 1, subject: 'Seed the plugin story files', status: 'completed', blockedBy: [] },
  {
    id: 2,
    subject: 'Render every story and read the PNG',
    status: 'in_progress',
    activeForm: 'rendering stories',
    blockedBy: [1],
    delegation: { agent: 'po-developer', state: 'running' },
  },
  {
    id: 3,
    subject: 'Report the tokens the panel names but the theme does not define',
    status: 'pending',
    blockedBy: [2],
  },
  { id: 4, subject: 'Re-run the lint gate', status: 'failed', blockedBy: [] },
];

const details = (extra: Record<string, unknown>) => ({ params: {}, tasks: TASKS, ...extra });

const props = (overrides: Omit<Parameters<typeof toolMessagePropsFixture>[0], 'toolName'>) =>
  toolMessagePropsFixture({ toolName: 'task', ...overrides }).props;

function Case({ label, children }: { label: string; children: ReactNode }) {
  return (
    <View style={styles.case}>
      <Text style={styles.label}>{label}</Text>
      {children}
    </View>
  );
}

const RUNNING = props({
  args: { action: 'assign', assignments: [{ id: 2, agent: 'po-developer' }] },
  output: 'starting po-developer',
  running: true,
});
const LIST = props({ args: { action: 'list' }, result: { content: [], details: details({ action: 'list' }) } });
const UPSERT = props({
  args: { action: 'upsert', tasks: [{ id: 2, status: 'in_progress' }] },
  result: { content: [], details: details({ action: 'upsert', upsert: { applied: [2], failed: 0 } }) },
});
const ASSIGN_BATCH = props({
  args: {
    action: 'assign',
    assignments: [
      { id: 2, agent: 'po-developer' },
      { id: 3, agent: 'po-reviewer' },
    ],
  },
  result: { content: [], details: details({ action: 'assign', assignment: { assigned: [2, 3], failed: 1 } }) },
});
const FAILED = props({ args: { action: 'get', id: 9 }, output: 'task #9 does not exist', isError: true });

const meta = {
  title: 'Task/TaskToolMessage (native)',
  component: TaskToolMessage,
  tags: ['style-system', 'native'],
};

export default meta;

export const Playground = {
  render: () => (
    <PoNativeProvider>
      <ScrollView style={styles.screen} contentContainerStyle={styles.stack}>
        <Case label="Running">
          <TaskToolMessage {...RUNNING} />
        </Case>
        <Case label="List with every status">
          <TaskToolMessage {...LIST} />
        </Case>
        <Case label="Upsert, one task">
          <TaskToolMessage {...UPSERT} />
        </Case>
        <Case label="Assign, a batch with a failure">
          <TaskToolMessage {...ASSIGN_BATCH} />
        </Case>
        <Case label="Failed">
          <TaskToolMessage {...FAILED} />
        </Case>
      </ScrollView>
    </PoNativeProvider>
  ),
};

export const Running = {
  render: () => (
    <PoNativeProvider>
      <View style={[styles.screen, styles.stack]}>
        <TaskToolMessage {...RUNNING} />
      </View>
    </PoNativeProvider>
  ),
};

export const List = {
  render: () => (
    <PoNativeProvider>
      <View style={[styles.screen, styles.stack]}>
        <TaskToolMessage {...LIST} />
      </View>
    </PoNativeProvider>
  ),
};

export const Failed = {
  render: () => (
    <PoNativeProvider>
      <View style={[styles.screen, styles.stack]}>
        <TaskToolMessage {...FAILED} />
      </View>
    </PoNativeProvider>
  ),
};

const MANY_TASKS = [
  ...TASKS,
  { id: 5, subject: 'Remove deprecated fallback route', status: 'deleted', blockedBy: [] },
  { id: 6, subject: 'Verify mobile safe-area inset', status: 'pending', blockedBy: [2] },
  { id: 7, subject: 'Run packed-install smoke checks', status: 'pending', blockedBy: [6] },
  { id: 8, subject: 'Audit Vietnamese locale keys', status: 'completed', blockedBy: [] },
  { id: 9, subject: 'Audit Chinese locale keys', status: 'completed', blockedBy: [] },
  { id: 10, subject: 'Capture updated story baselines', status: 'pending', blockedBy: [7] },
];

const EXPANDABLE_LIST = props({
  args: { action: 'list', includeDeleted: true },
  result: { content: [], details: { action: 'list', params: { includeDeleted: true }, tasks: MANY_TASKS } },
});

const MULTILINE_ERROR = props({
  args: { action: 'delete', id: 2 },
  output:
    'Cannot delete task #2 while delegation is running.\nCancel the active run first.\nActive run: nadia-po-developer-1.',
  isError: true,
});

export const ExpandableList = {
  render: () => (
    <PoNativeProvider>
      <View style={[styles.screen, styles.stack]}>
        <TaskToolMessage {...EXPANDABLE_LIST} />
      </View>
    </PoNativeProvider>
  ),
};

export const MultilineError = {
  render: () => (
    <PoNativeProvider>
      <View style={[styles.screen, styles.stack]}>
        <TaskToolMessage {...MULTILINE_ERROR} />
      </View>
    </PoNativeProvider>
  ),
};

function DarkBoard() {
  useEffect(() => {
    UnistylesRuntime.setAdaptiveThemes(false);
    UnistylesRuntime.setTheme('dark');
  }, []);
  return (
    <PoNativeProvider>
      <View style={[styles.screen, styles.stack]}>
        <TaskToolMessage {...EXPANDABLE_LIST} />
      </View>
    </PoNativeProvider>
  );
}

export const Dark = {
  render: () => <DarkBoard />,
};

const styles = StyleSheet.create((theme) => ({
  screen: {
    flex: 1,
    backgroundColor: theme.colors.bg,
  },
  stack: {
    gap: theme.spacing(6),
    padding: theme.spacing(4),
  },
  case: {
    gap: theme.spacing(2),
  },
  label: {
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.dim,
  },
}));
