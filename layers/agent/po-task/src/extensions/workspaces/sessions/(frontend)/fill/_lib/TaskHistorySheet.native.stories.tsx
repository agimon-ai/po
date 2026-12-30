import { TaskJourneyMockup } from './TaskJourneyMockup.native.fixture';
const meta = {
  title: 'Task/TaskHistorySheet (native)',
  component: TaskJourneyMockup,
  tags: ['style-system', 'native'],
};
export default meta;
export const Completed = {
  tags: ['style-system', 'native'],
  render: () => <TaskJourneyMockup scene="history" />,
};

export const CompletedDark = {
  tags: ['style-system', 'native'],
  render: () => <TaskJourneyMockup scene="history" dark />,
};
