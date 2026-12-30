/* Each tab current in turn, with and without a waiting count, on the app background. */
import { GearIcon, HomeIcon, MessageIcon, PoNativeProvider } from '@agimon-ai/po-native-components';
import { View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { type DesignScheme, PhoneFrame } from '../screens/designFrame';
import { TabBar, type TabBarItem } from './TabBar';

const noop = () => {};

function items(badge?: number): TabBarItem[] {
  return [
    { key: 'home', label: 'Home', Icon: HomeIcon, badge },
    { key: 'sessions', label: 'Sessions', Icon: MessageIcon },
    { key: 'settings', label: 'Settings', Icon: GearIcon },
  ];
}

const STATES: readonly { active: string; badge?: number }[] = [
  { active: 'home', badge: 2 },
  { active: 'sessions', badge: 12 },
  { active: 'settings' },
];

const meta = {
  title: 'Native/Components/Tab bar',
  component: TabBar,
  tags: ['style-system', 'mockup', 'native'],
};

export default meta;
export const Playground = {
  render: () => (
    <PoNativeProvider>
      <View style={styles.page}>
        {STATES.map(({ active, badge }) => (
          <View key={active} style={styles.slot}>
            <TabBar items={items(badge)} activeKey={active} onSelect={noop} />
          </View>
        ))}
      </View>
    </PoNativeProvider>
  ),
};

const styles = StyleSheet.create((theme) => ({
  page: { width: 402, backgroundColor: theme.colors.bg, paddingVertical: theme.spacing(2) },
  slot: { height: 104 },
}));
// Resting frame only. Zero timer ticks require separate instrumentation.
function BlurredTab({ scheme }: { scheme: DesignScheme }) {
  return (
    <PhoneFrame scheme={scheme} height={104}>
      <View style={styles.page}>
        <TabBar items={items(2)} activeKey="settings" onSelect={noop} />
      </View>
    </PhoneFrame>
  );
}
export const BlurredTabZeroTick = { tags: ['mockup'], render: () => <BlurredTab scheme="light" /> };
export const BlurredTabZeroTickDark = { tags: ['mockup'], render: () => <BlurredTab scheme="dark" /> };
