import type { ReactNode } from 'react';
import { View } from 'react-native';
import { UnistylesRuntime } from 'react-native-unistyles';

import { InfoStrip } from './InfoStrip';
import { PoNativeProvider } from './PoNativeProvider';

function PhoneFrame({ children, scheme }: { children: ReactNode; scheme: 'light' | 'dark' }) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  return (
    <PoNativeProvider>
      <View style={{ width: 402, height: 852 }}>{children}</View>
    </PoNativeProvider>
  );
}
function Example({ scheme = 'light' }: { scheme?: 'light' | 'dark' }) {
  return (
    <PhoneFrame scheme={scheme}>
      <View style={{ padding: 16 }}>
        <InfoStrip
          message="travel.local is offline. Showing last known sessions."
          actionLabel="Retry"
          onAction={() => undefined}
        />
      </View>
    </PhoneFrame>
  );
}
const meta = { title: 'Native/Components/InfoStrip', component: InfoStrip, tags: ['style-system', 'mockup', 'native'] };
export default meta;
export const Playground = { render: () => <Example /> };
export const Light = { render: () => <Example scheme="light" /> };
export const Dark = { render: () => <Example scheme="dark" /> };
