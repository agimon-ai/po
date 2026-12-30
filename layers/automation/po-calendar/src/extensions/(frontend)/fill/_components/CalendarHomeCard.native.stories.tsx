import { CalendarStoryFrame } from '../../../workspaces/sessions/(frontend)/_lib/calendarStoryFrame.native';
import { CalendarHomeCardView, type CalendarHomeCardRow } from './CalendarHomeCard.native';

const rows: CalendarHomeCardRow[] = [
  { id: 'standup', label: '09:30 · Summarise overnight CI', owner: 'Workspace · po-studio' },
  { id: 'review', label: '14:00 · Review open pull requests', owner: 'Global' },
];

export const meta = {
  title: 'Native/Calendar/HomeCard',
  component: CalendarHomeCardView,
  tags: ['style-system', 'mockup', 'native'],
};
export default meta;
export const Playground = {
  render: () => (
    <CalendarStoryFrame>
      <CalendarHomeCardView dueToday={2} rows={rows} state="populated" />
    </CalendarStoryFrame>
  ),
};
export const Light = {
  render: () => (
    <CalendarStoryFrame scheme="light">
      <CalendarHomeCardView dueToday={2} rows={rows} state="populated" />
    </CalendarStoryFrame>
  ),
};
export const NothingToday = {
  render: () => (
    <CalendarStoryFrame>
      <CalendarHomeCardView
        dueToday={0}
        rows={[{ id: 'later', label: 'Mon 09:00 · Weekly planning', owner: 'Global' }]}
        state="populated"
      />
    </CalendarStoryFrame>
  ),
};
export const Empty = {
  render: () => (
    <CalendarStoryFrame>
      <CalendarHomeCardView dueToday={0} rows={[]} state="populated" />
    </CalendarStoryFrame>
  ),
};
export const Failed = {
  render: () => (
    <CalendarStoryFrame>
      <CalendarHomeCardView dueToday={0} rows={[]} state="error" />
    </CalendarStoryFrame>
  ),
};
export const TileBody = {
  render: () => (
    <CalendarStoryFrame>
      <CalendarHomeCardView bodyOnly dueToday={2} rows={rows} state="populated" onOpen={() => undefined} />
    </CalendarStoryFrame>
  ),
};
export const EmptyTileBody = {
  render: () => (
    <CalendarStoryFrame>
      <CalendarHomeCardView bodyOnly dueToday={0} rows={[]} state="populated" onOpen={() => undefined} />
    </CalendarStoryFrame>
  ),
};
export const EmptyTileBodyLight = {
  render: () => (
    <CalendarStoryFrame scheme="light">
      <CalendarHomeCardView bodyOnly dueToday={0} rows={[]} state="populated" onOpen={() => undefined} />
    </CalendarStoryFrame>
  ),
};
export const LoadingTileBody = {
  render: () => (
    <CalendarStoryFrame>
      <CalendarHomeCardView bodyOnly dueToday={0} rows={[]} state="loading" onOpen={() => undefined} />
    </CalendarStoryFrame>
  ),
};
export const ErrorTileBody = {
  render: () => (
    <CalendarStoryFrame>
      <CalendarHomeCardView bodyOnly dueToday={0} rows={[]} state="error" onOpen={() => undefined} />
    </CalendarStoryFrame>
  ),
};
export const WorkspaceBody = {
  render: () => (
    <CalendarStoryFrame scheme="light">
      <CalendarHomeCardView bodyOnly dueToday={1} rows={[rows[0]!]} state="populated" onOpen={() => undefined} />
    </CalendarStoryFrame>
  ),
};
