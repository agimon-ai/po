import type { ReactNode } from 'react';

import { CalendarHomeCardView } from './CalendarHomeCard';

const meta = {
  title: 'Calendar/HomeCard',
  component: CalendarHomeCardView,
  tags: ['style-system', 'mockup', 'web'],
};
export default meta;

const rows = [
  { id: 'triage', at: '09:00', title: 'Triage inbox', owner: 'Workspace · po-studio' },
  { id: 'reviews', at: '11:00', title: 'Review PRs', owner: 'Session · po-studio' },
  { id: 'notes', at: 'Thu 14:30', title: 'Ship release notes', owner: 'Workspace · atlas' },
];
const frame = (node: ReactNode) => <div className="w-[640px] p-4">{node}</div>;

export const Playground = {
  render: () => frame(<CalendarHomeCardView dueToday={2} rows={rows} state="populated" onOpen={() => undefined} />),
};
export const NothingToday = {
  render: () =>
    frame(
      <CalendarHomeCardView
        dueToday={0}
        rows={[{ id: 'later', at: 'Mon 09:00', title: 'Weekly planning', owner: 'Global' }]}
        state="populated"
        onOpen={() => undefined}
      />,
    ),
};
export const Empty = {
  render: () => frame(<CalendarHomeCardView dueToday={0} rows={[]} state="populated" onOpen={() => undefined} />),
};
export const Loading = {
  render: () => frame(<CalendarHomeCardView dueToday={0} rows={[]} state="loading" onOpen={() => undefined} />),
};
export const Error = {
  render: () => frame(<CalendarHomeCardView dueToday={0} rows={[]} state="error" onOpen={() => undefined} />),
};
/** Body-only contribution: the host supplies its title and icon; the body owns its labeled action. */
export const TileBody = {
  render: () =>
    frame(<CalendarHomeCardView bodyOnly dueToday={2} rows={rows} state="populated" onOpen={() => undefined} />),
};
export const WorkspaceBody = {
  render: () =>
    frame(<CalendarHomeCardView bodyOnly dueToday={1} rows={[rows[0]!]} state="populated" onOpen={() => undefined} />),
};
export const EmptyTileBody = {
  render: () =>
    frame(<CalendarHomeCardView bodyOnly dueToday={0} rows={[]} state="populated" onOpen={() => undefined} />),
};
export const LoadingTileBody = {
  render: () =>
    frame(<CalendarHomeCardView bodyOnly dueToday={0} rows={[]} state="loading" onOpen={() => undefined} />),
};
export const ErrorTileBody = {
  render: () => frame(<CalendarHomeCardView bodyOnly dueToday={0} rows={[]} state="error" onOpen={() => undefined} />),
};
