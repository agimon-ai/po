import { builtinTheme, themeCssVariables } from '@agimon-ai/po-theme';
import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import type { CSSProperties } from 'react';

import { TaskStoryPreview } from './TaskStoryPreview.fixture';

const createStoryHost = (sessionId: string) => slotPropsFixture({ sessionId }).props;
const darkTheme = builtinTheme('po-nord-dark');
const darkStyle = darkTheme ? ({ ...themeCssVariables(darkTheme), colorScheme: 'dark' } as CSSProperties) : undefined;

const meta = { title: 'Task/TaskListSheet', component: TaskStoryPreview, tags: ['style-system'] };
export default meta;

export const Playground = {
  tags: ['style-system'],
  render: () => <TaskStoryPreview createHost={createStoryHost} screen="List" />,
};

export const Completed = {
  tags: ['style-system'],
  render: () => <TaskStoryPreview createHost={createStoryHost} screen="Completed" />,
};

export const Empty = {
  tags: ['style-system'],
  render: () => <TaskStoryPreview createHost={createStoryHost} screen="Empty" />,
};

export const Recurring = {
  tags: ['style-system'],
  render: () => <TaskStoryPreview createHost={createStoryHost} screen="Recurring" />,
};

export const PlaygroundDark = {
  tags: ['style-system'],
  render: () => <TaskStoryPreview createHost={createStoryHost} darkStyle={darkStyle} screen="List" />,
};

export const CompletedDark = {
  tags: ['style-system'],
  render: () => <TaskStoryPreview createHost={createStoryHost} darkStyle={darkStyle} screen="Completed" />,
};

export const EmptyDark = {
  tags: ['style-system'],
  render: () => <TaskStoryPreview createHost={createStoryHost} darkStyle={darkStyle} screen="Empty" />,
};

export const RecurringDark = {
  tags: ['style-system'],
  render: () => <TaskStoryPreview createHost={createStoryHost} darkStyle={darkStyle} screen="Recurring" />,
};
