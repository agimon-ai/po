import { TaskJourneyMockup } from './TaskJourneyMockup.native.fixture';
const meta = {
  title: 'Task/RecurringTasksSheet (native)',
  component: TaskJourneyMockup,
  tags: ['style-system', 'native'],
};
export default meta;
export const Daily = { tags: ['style-system', 'native'], render: () => <TaskJourneyMockup scene="daily" /> };

export const DailyDark = {
  tags: ['style-system', 'native'],
  render: () => <TaskJourneyMockup scene="daily" dark />,
};

export const Rollover = {
  tags: ['style-system', 'native'],
  render: () => <TaskJourneyMockup scene="rollover" />,
};

export const RolloverDark = {
  tags: ['style-system', 'native'],
  render: () => <TaskJourneyMockup scene="rollover" dark />,
};
