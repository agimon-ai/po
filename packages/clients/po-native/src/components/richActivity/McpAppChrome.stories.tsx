import { NATIVE_THEMES, type PoNativeTheme } from '@agimon-ai/po-theme';
import { View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import { PhoneFrame } from '../../screens/designFrame';
import { McpAppChrome, type McpAppStatus } from './McpAppChrome';

function Target({
  status,
  scheme = 'light',
  large = false,
}: {
  status: McpAppStatus;
  scheme?: 'light' | 'dark';
  large?: boolean;
}) {
  const base = NATIVE_THEMES[scheme];
  const scaled = (ramp: PoNativeTheme['fontSize']) =>
    Object.fromEntries(
      Object.entries(ramp).map(([key, value]) => [key, value * (large ? 1.5 : 1)]),
    ) as PoNativeTheme['fontSize'];
  UnistylesRuntime.updateTheme(scheme, () => ({
    ...base,
    fontSize: scaled(base.fontSize),
    lineHeight: scaled(base.lineHeight),
    lineHeightRelaxed: scaled(base.lineHeightRelaxed),
  }));
  return (
    <PhoneFrame scheme={scheme}>
      <View style={styles.canvas}>
        <McpAppChrome status={status} enable={() => undefined} reopen={() => undefined} />
      </View>
    </PhoneFrame>
  );
}
const styles = StyleSheet.create((theme) => ({
  canvas: { flex: 1, backgroundColor: theme.colors.rail, padding: theme.spacing(4) },
}));
const meta = { title: 'Native/Design/McpAppChrome', component: Target, tags: ['style-system', 'mockup', 'native'] };
export default meta;
export const Playground = { render: () => <Target status="readOnly" /> };
export const LoadingLight = { render: () => <Target status="loading" /> };
export const LoadingDark = { render: () => <Target status="loading" scheme="dark" /> };
export const LoadingLargeText = { render: () => <Target status="loading" large /> };
export const ReadOnlyLight = { render: () => <Target status="readOnly" /> };
export const ReadOnlyDark = { render: () => <Target status="readOnly" scheme="dark" /> };
export const ReadOnlyLargeText = { render: () => <Target status="readOnly" large /> };
export const EnablingLight = { render: () => <Target status="enabling" /> };
export const EnablingDark = { render: () => <Target status="enabling" scheme="dark" /> };
export const EnablingLargeText = { render: () => <Target status="enabling" large /> };
export const EnabledLight = { render: () => <Target status="enabled" /> };
export const EnabledDark = { render: () => <Target status="enabled" scheme="dark" /> };
export const EnabledLargeText = { render: () => <Target status="enabled" large /> };
export const FailureLight = { render: () => <Target status="failure" /> };
export const FailureDark = { render: () => <Target status="failure" scheme="dark" /> };
export const FailureLargeText = { render: () => <Target status="failure" large /> };
export const ClosedLight = { render: () => <Target status="closed" /> };
export const ClosedDark = { render: () => <Target status="closed" scheme="dark" /> };
export const ClosedLargeText = { render: () => <Target status="closed" large /> };
export const UnsupportedLight = { render: () => <Target status="unsupported" /> };
export const UnsupportedDark = { render: () => <Target status="unsupported" scheme="dark" /> };
export const UnsupportedLargeText = { render: () => <Target status="unsupported" large /> };
