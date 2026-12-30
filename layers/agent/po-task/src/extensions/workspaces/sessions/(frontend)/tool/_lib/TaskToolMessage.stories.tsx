import { builtinTheme, themeCssVariables } from '@agimon-ai/po-theme';
/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * looking for a bare `const meta`, so the export is not named at the point of
 * definition. The props come from the contracts package's own testing fixture
 * rather than a hand-rolled stub, so a change to the tool contract breaks this
 * story at the type level instead of silently drifting.
 */
import { toolMessagePropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import type { CSSProperties } from 'react';

import { TaskToolMessage } from './TaskToolMessage';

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

const meta = {
  title: 'Task/TaskToolMessage',
  component: TaskToolMessage,
  tags: ['style-system'],
};

export default meta;

export const Playground = {
  render: () => (
    <div className="flex flex-col gap-6 bg-po-bg p-6">
      <div className="flex flex-col gap-2">
        <span className="text-sm text-po-dim">running</span>
        <TaskToolMessage
          {...props({
            args: { action: 'assign', assignments: [{ id: 2, agent: 'po-developer' }] },
            output: 'starting po-developer',
            running: true,
          })}
        />
      </div>

      <div className="flex flex-col gap-2">
        <span className="text-sm text-po-dim">list · every status</span>
        <TaskToolMessage
          {...props({
            args: { action: 'list' },
            result: { content: [], details: details({ action: 'list' }) },
          })}
        />
      </div>

      <div className="flex flex-col gap-2">
        <span className="text-sm text-po-dim">upsert · one task</span>
        <TaskToolMessage
          {...props({
            args: { action: 'upsert', tasks: [{ id: 2, status: 'in_progress' }] },
            result: {
              content: [],
              details: details({ action: 'upsert', upsert: { applied: [2], failed: 0 } }),
            },
          })}
        />
      </div>

      <div className="flex flex-col gap-2">
        <span className="text-sm text-po-dim">assign · batch with a failure</span>
        <TaskToolMessage
          {...props({
            args: {
              action: 'assign',
              assignments: [
                { id: 2, agent: 'po-developer' },
                { id: 3, agent: 'po-reviewer' },
              ],
            },
            result: {
              content: [],
              details: details({ action: 'assign', assignment: { assigned: [2, 3], failed: 1 } }),
            },
          })}
        />
      </div>

      <div className="flex flex-col gap-2">
        <span className="text-sm text-po-dim">failed</span>
        <TaskToolMessage
          {...props({
            args: { action: 'get', id: 9 },
            output: 'task #9 does not exist',
            isError: true,
          })}
        />
      </div>
    </div>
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

export const ExpandableList = {
  render: () => (
    <div className="flex flex-col gap-4 bg-po-bg p-6">
      <span className="text-sm text-po-dim">
        list · 10 rows (collapsed shows single "2 more" and struck-through deleted row)
      </span>
      <TaskToolMessage
        {...props({
          args: { action: 'list', includeDeleted: true },
          result: { content: [], details: { action: 'list', params: { includeDeleted: true }, tasks: MANY_TASKS } },
        })}
      />
    </div>
  ),
};

/** Server-paged list: 15 of 18 open rows, with completed rows hidden by default. */
export const PagedList = {
  render: () => (
    <div className="flex flex-col gap-4 bg-po-bg p-6">
      <span className="text-sm text-po-dim">list · server-paged, completed hidden</span>
      <TaskToolMessage
        {...props({
          args: { action: 'list' },
          result: {
            content: [],
            details: {
              action: 'list',
              params: {},
              tasks: MANY_TASKS.filter((task) => task.status !== 'completed' && task.status !== 'deleted'),
              total: 18,
              omitted: 12,
              completedHidden: 40,
              continuation: 'h1:2',
            },
          },
        })}
      />
    </div>
  ),
};

export const MultilineError = {
  render: () => (
    <div className="flex flex-col gap-4 bg-po-bg p-6">
      <span className="text-sm text-po-dim">failed · multi-line error output</span>
      <TaskToolMessage
        {...props({
          args: { action: 'delete', id: 2 },
          output:
            'Cannot delete task #2 while delegation is running.\nCancel the active run first.\nActive run: nadia-po-developer-1.',
          isError: true,
        })}
      />
    </div>
  ),
};

export const Dark = {
  render: () => {
    const theme = builtinTheme('po-nord-dark');
    return (
      <div
        style={theme ? ({ ...themeCssVariables(theme), colorScheme: 'dark' } as CSSProperties) : undefined}
        className="flex flex-col gap-6 bg-po-bg p-6 text-po-text"
      >
        <TaskToolMessage
          {...props({
            args: { action: 'list', includeDeleted: true },
            result: { content: [], details: { action: 'list', params: { includeDeleted: true }, tasks: MANY_TASKS } },
          })}
        />
      </div>
    );
  },
};
