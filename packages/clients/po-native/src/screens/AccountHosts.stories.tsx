import { View } from 'react-native';

import { PhoneFrame } from './designFrame';
import { AccountHostsView } from './HostsView';

const noop = () => undefined;
function Target({
  scheme = 'light',
  shared = false,
  manager = true,
  empty = false,
}: {
  scheme?: 'light' | 'dark';
  shared?: boolean;
  manager?: boolean;
  empty?: boolean;
}) {
  return (
    <PhoneFrame scheme={scheme}>
      <View style={{ padding: 16, gap: 16 }}>
        <AccountHostsView
          hosts={
            empty
              ? []
              : [
                  {
                    networkId: 'personal',
                    hostId: 'studio',
                    label: 'Studio Mac',
                    pairedId: 'studio',
                    visibility: shared ? 'org' : 'member',
                    canShare: manager,
                  },
                  { networkId: 'team', hostId: 'office', label: 'Office Mac', visibility: 'org', canShare: false },
                ]
          }
          onConnect={noop}
          onDetail={noop}
          onShare={noop}
        />
      </View>
    </PhoneFrame>
  );
}
export const Playground = { render: () => <Target /> };
export const Dark = { render: () => <Target scheme="dark" /> };
export const Shared = { render: () => <Target shared /> };
export const Member = { render: () => <Target manager={false} /> };
export const Empty = { render: () => <Target empty /> };
const meta = { title: 'Native/Design/Hosts in your account', tags: ['style-system', 'mockup', 'native'] };
export default meta;
