import { View } from 'react-native';

import { LogsinkToolCard } from './LogsinkToolCard.native';

function Search({ count, more = false }: { count: number; more?: boolean }) {
  return (
    <LogsinkToolCard
      toolName="logsink_search"
      args={{}}
      running={false}
      isError={false}
      output=""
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
const meta = { title: 'Native/Log/LogsinkSearch', component: Search, tags: ['style-system', 'mockup', 'native'] };
export default meta;
export const Playground = {
  render: () => (
    <View>
      <Search count={25} more />
      <Search count={3} />
      <Search count={0} />
    </View>
  ),
};
export const Empty = { render: () => <Search count={0} /> };
