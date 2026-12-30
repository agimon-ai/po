import { PoNativeProvider } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import type { ComponentProps } from 'react';
import { View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import type {} from '../../../../../../types/unistyles.native';
import { LiveDesktopTarget } from './LiveDesktopTarget.native';

function Strip({ light, ...props }: ComponentProps<typeof LiveDesktopTarget> & { light?: boolean }) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(light ? 'light' : 'dark');
  return (
    <PoNativeProvider>
      <View style={styles.strip}>
        <LiveDesktopTarget {...props} />
      </View>
    </PoNativeProvider>
  );
}
const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  strip: { padding: theme.spacing(4), backgroundColor: theme.colors.rail },
}));
export default { title: 'Native/ComputerUse/LiveDesktopStrip', tags: ['style-system', 'mockup', 'native'] };
export const Playground = { render: () => <Strip initial="takeover" delayed /> };
export const Light = { render: () => <Strip light /> };
export const Dark = { render: () => <Strip /> };
export const NonOwner = { render: () => <Strip initial="takeover" owner={false} /> };
export const Recording = { render: () => <Strip recording /> };
export const Stopping = { render: () => <Strip initial="pending" /> };
export const StopUnconfirmed = { render: () => <Strip initial="late" /> };
export const Stopped = { render: () => <Strip initial="stopped" /> };
