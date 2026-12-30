import { toolMessagePropsFixture } from '@agimon-ai/po-web-dashboard/testing';

import { LogsinkToolCard } from './LogsinkToolCard';

function Search({ count, more = false }: { count: number; more?: boolean }) {
  return (
    <LogsinkToolCard
      {...toolMessagePropsFixture({ toolName: 'logsink_search' }).props}
      result={{
        content: [],
        details: {
          scope: { kind: 'session' },
          data: { count, truncated: more, pagination: { hasMore: more }, results: [] },
        },
      }}
    />
  );
}
const meta = { title: 'Log/LogsinkSearch', component: Search, tags: ['style-system', 'mockup'] };
export default meta;
export const Playground = {
  render: () => (
    <div className="flex w-full max-w-2xl flex-col gap-6 bg-po-bg p-6">
      <Search count={25} more />
      <Search count={3} />
      <Search count={0} />
    </div>
  ),
};
export const Empty = { render: () => <Search count={0} /> };
