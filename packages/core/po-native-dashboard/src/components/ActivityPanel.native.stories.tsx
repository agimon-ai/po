import { PoNativeProvider } from '@agimon-ai/po-native-components';
import { View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import { ActivityPanel, type ActivityPanelProps } from './ActivityPanel';

export const meta = { title: 'Native/Session/ActivityPanel', tags: ['style-system', 'mockup', 'native'] };
export default meta;

/** The working line above the composer on a 390pt phone. */
function Target({ scheme = 'light', ...props }: ActivityPanelProps & { scheme?: 'light' | 'dark' }) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  return (
    <PoNativeProvider>
      <View style={styles.screen}>
        <ActivityPanel {...props} />
      </View>
    </PoNativeProvider>
  );
}

const WORKING = 'Running the bridge checks';
const LONG = 'Reading src/bridge/service.ts, src/bridge/index.ts and every downstream caller of the bridge exports';
const ERROR = 'Checks could not finish: the test runner is unavailable.';

export const Playground = { render: () => <Target status={WORKING} /> };
export const Dark = { render: () => <Target scheme="dark" status={WORKING} /> };
/** A long status stays on one line. */
export const LongStatus = { render: () => <Target status={LONG} /> };
export const LongStatusDark = { render: () => <Target scheme="dark" status={LONG} /> };
export const Failed = { render: () => <Target error={ERROR} /> };
export const FailedDark = { render: () => <Target scheme="dark" error={ERROR} /> };

const styles = StyleSheet.create((theme) => ({
  screen: {
    width: 390,
    minHeight: 160,
    justifyContent: 'flex-end',
    paddingHorizontal: theme.spacing(3),
    paddingVertical: theme.spacing(3),
    backgroundColor: theme.colors.bg,
  },
}));
