import { PoNativeProvider } from '@agimon-ai/po-native-components';
import { useState } from 'react';
import { View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import { type UpdatesHost, UpdatesScreen } from './UpdatesScreen';

/** App updates under This phone, over fixed hosts: the switch, a waiting update and the kept version. */

const noop = () => {};
const host = (patch: Partial<UpdatesHost>): UpdatesHost => ({
  id: 'a',
  label: 'MacBook',
  pending: false,
  held: false,
  onInstall: noop,
  onSwap: noop,
  ...patch,
});

export const meta = {
  title: 'Native/Screens/Updates',
  component: UpdatesScreen,
  tags: ['style-system', 'mockup', 'native'],
};

export default meta;

function UpdatesStory({
  scheme = 'light',
  initial = true,
  hosts,
}: {
  scheme?: 'light' | 'dark';
  initial?: boolean;
  hosts: readonly UpdatesHost[];
}) {
  const [auto, setAuto] = useState(initial);
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  return (
    <PoNativeProvider>
      <View style={frame.phone}>
        <UpdatesScreen auto={auto} onAuto={setAuto} hosts={hosts} />
      </View>
    </PoNativeProvider>
  );
}

export const Playground = { render: () => <UpdatesStory hosts={[host({ pending: true, previous: 'older' })]} /> };
export const UpToDate = { render: () => <UpdatesStory hosts={[host({})]} /> };
export const UpdateReady = { render: () => <UpdatesStory hosts={[host({ pending: true })]} /> };
export const UpdateHeld = {
  render: () => <UpdatesStory initial={false} hosts={[host({ pending: true, held: true, previous: 'older' })]} />,
};
export const PreviousKept = {
  render: () => (
    <UpdatesStory
      hosts={[host({ previous: 'older' }), host({ id: 'b', label: 'Studio', pending: true, previous: 'older' })]}
    />
  ),
};
export const RolledBack = { render: () => <UpdatesStory hosts={[host({ previous: 'newer' })]} /> };
export const RolledBackDark = { render: () => <UpdatesStory scheme="dark" hosts={[host({ previous: 'newer' })]} /> };

const frame = StyleSheet.create((theme) => ({
  phone: { width: 402, height: 852, backgroundColor: theme.colors.bg },
}));
