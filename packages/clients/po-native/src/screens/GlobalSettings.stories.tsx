import { View } from 'react-native';

import { PhoneFrame } from './designFrame';
import { GlobalSettingsView, Group, Row } from './SettingsScreen';

const noop = () => undefined;
function Target({ scheme = 'light', notice, error }: { scheme?: 'light' | 'dark'; notice?: string; error?: string }) {
  return (
    <PhoneFrame scheme={scheme}>
      <View style={{ padding: 16, gap: 16 }}>
        <Group label="Studio Mac">
          <Row title="Host settings" description="Settings on this computer override Global." last />
        </Group>
        <Group label="Global" hint="Your portable preferences across hosts in Personal.">
          <GlobalSettingsView
            yaml={'native:\n  theme: dark\nvoice:\n  language: en\n'}
            onChange={noop}
            onSave={noop}
            notice={notice}
            error={error}
          />
        </Group>
      </View>
    </PhoneFrame>
  );
}
export const Playground = { render: () => <Target /> };
export const Dark = { render: () => <Target scheme="dark" /> };
export const DeliveryDeferred = {
  render: () => (
    <Target notice="Global settings are saved. Permission could not reach every host yet. Work here can continue." />
  ),
};
export const Conflict = { render: () => <Target error="Settings changed. Reload before saving again." /> };
const meta = { title: 'Native/Design/Settings: by host + Global', tags: ['style-system', 'mockup', 'native'] };
export default meta;
