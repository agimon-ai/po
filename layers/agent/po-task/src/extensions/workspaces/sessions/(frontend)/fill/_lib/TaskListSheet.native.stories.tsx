import { TaskJourneyMockup } from './TaskJourneyMockup.native.fixture';
const meta = {
  title: 'Task/TaskListSheet (native)',
  component: TaskJourneyMockup,
  tags: ['style-system', 'native'],
};
export default meta;
export const SessionTotals = {
  tags: ['style-system', 'native'],
  render: () => <TaskJourneyMockup scene="list" />,
};

export const SessionTotalsDark = {
  tags: ['style-system', 'native'],
  render: () => <TaskJourneyMockup scene="list" dark />,
};

export const ConfirmedEmpty = {
  tags: ['style-system', 'native'],
  render: () => <TaskJourneyMockup scene="empty" />,
};

export const ConfirmedEmptyDark = {
  tags: ['style-system', 'native'],
  render: () => <TaskJourneyMockup scene="empty" dark />,
};
