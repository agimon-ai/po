import type { ReactNode } from 'react';
import { View } from 'react-native';
import { UnistylesRuntime } from 'react-native-unistyles';

import { ComputerRow } from './ComputerRow';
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
        <ComputerRow
          name="studio-MacBook-Pro"
          path="/Users/studio/workspace/sample-site"
          status="connected"
          onPress={() => undefined}
        />
        <ComputerRow
          name="studio-MacBook-Pro"
          path="/Users/studio/workspace/clients/a-rather-long-project-name/packages/app"
          status="connected"
          onPress={() => undefined}
        />
        <ComputerRow name="build-box" path="/home/ci/code" status="connecting" onPress={() => undefined} />
        <ComputerRow name="studio-mini" status="disconnected" onPress={() => undefined} />
      </View>
    </PhoneFrame>
  );
}
const meta = { title: 'Native/Components/ComputerRow', component: ComputerRow, tags: ['style-system', 'native'] };
export default meta;
export const Playground = { render: () => <Example /> };
export const Light = { render: () => <Example scheme="light" /> };
export const Dark = { render: () => <Example scheme="dark" /> };
