import { useState } from 'react';
import type { ReactNode } from 'react';
import { View } from 'react-native';
import { UnistylesRuntime } from 'react-native-unistyles';

import { HostFilter } from './HostFilter';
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
function Example({ scheme = 'light', includeAll = true }: { scheme?: 'light' | 'dark'; includeAll?: boolean }) {
  const [value, setValue] = useState<string | null>(includeAll ? null : 'travel');
  return (
    <PhoneFrame scheme={scheme}>
      <View style={{ padding: 16 }}>
        <HostFilter
          hosts={[
            { id: 'studio', label: 'studio.local' },
            { id: 'travel', label: 'travel.local' },
          ]}
          value={value}
          onChange={setValue}
          includeAll={includeAll}
          {...(includeAll ? {} : { accessibilityLabel: 'Computer' })}
        />
      </View>
    </PhoneFrame>
  );
}
const meta = {
  title: 'Native/Components/HostFilter',
  component: HostFilter,
  tags: ['style-system', 'mockup', 'native'],
};
export default meta;
export const Playground = { render: () => <Example /> };
export const Light = { render: () => <Example scheme="light" /> };
export const Dark = { render: () => <Example scheme="dark" /> };
/** Settings choose where a setting lives, so one computer is always chosen and there is no All. */
export const ComputerChoice = { render: () => <Example includeAll={false} /> };
export const ComputerChoiceDark = { render: () => <Example scheme="dark" includeAll={false} /> };
