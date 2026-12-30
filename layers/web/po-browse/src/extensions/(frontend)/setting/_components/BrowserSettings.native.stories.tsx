import { fontOf, PoNativeProvider } from '@agimon-ai/po-native-components';
import { Text, View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import type {} from '../../../../types/unistyles.native';
import { BrowserSettingsView, type BrowserSettingsViewProps } from './BrowserSettingsView.native';

function Target({ scheme = 'dark', ...props }: BrowserSettingsViewProps & { scheme?: 'light' | 'dark' }) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  return (
    <PoNativeProvider>
      <View style={styles.phone}>
        <Text style={styles.heading}>Browser control</Text>
        <BrowserSettingsView {...props} />
      </View>
    </PoNativeProvider>
  );
}

const meta = {
  title: 'Browser/Design/Settings (native)',
  component: BrowserSettingsView,
  tags: ['style-system', 'mockup', 'native'],
};
export default meta;
export const Playground = { render: () => <Target values={{}} /> };
export const Light = { render: () => <Target scheme="light" values={{}} /> };
export const Configured = { render: () => <Target values={{ engine: 'cloak', fallback: 'chrome-for-testing' }} /> };
export const Conflict = {
  render: () => <Target values={{ engine: 'cloak' }} error="The settings changed on your computer. Try again." />,
};
export const Loading = { render: () => <Target values={{}} loading /> };

const styles = StyleSheet.create((theme) => ({
  phone: {
    width: 393,
    height: 852,
    padding: theme.spacing(5),
    gap: theme.spacing(5),
    backgroundColor: theme.colors.bg,
  },
  heading: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.xl,
    lineHeight: theme.lineHeight.xl,
    fontWeight: '600',
    color: theme.colors.hi,
  },
}));
