import { runBrowserCallback, type SettingsPanelProps } from '@agimon-ai/po-core/native';
import { Button, fontOf, PoNativeProvider } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { useCallback, useState } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import type { DesktopPermissionStates } from '../../../../types/desktopPermissions';
import type {} from '../../../../types/unistyles.native';
import type { DesktopPermissionsViewState as State } from '../_lib/desktopPermissions.native';
import { DesktopPermissionsPanel } from './DesktopPermissionsPanel.native';
import { DesktopPermissionsView } from './DesktopPermissionsView.native';

const MIXED: DesktopPermissionStates = {
  accessibility: 'granted',
  'screen-recording': 'not-determined',
  microphone: 'denied',
  automation: 'per-app',
  'input-monitoring': 'not-determined',
  'full-disk-access': 'denied',
};
const ALL_ALLOWED: DesktopPermissionStates = {
  ...MIXED,
  'screen-recording': 'granted',
  microphone: 'granted',
  'input-monitoring': 'granted',
  'full-disk-access': 'granted',
};

// Exercises the real container with local responses, without requesting or granting OS permissions.
function TransportFixture() {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme('light');
  const [reply, setReply] = useState<'ready' | 'error' | 'unavailable'>('ready');
  const [mounted, setMounted] = useState(true);
  const respond = useCallback(async () => {
    await runBrowserCallback<void>(({ resolve }) => {
      const timer = setTimeout(resolve, 800);
      return () => clearTimeout(timer);
    });
    if (reply === 'unavailable') return new Response(null, { status: 404 });
    if (reply === 'error') return Response.json({ error: 'The fixture Mac did not answer.' }, { status: 502 });
    return Response.json(MIXED);
  }, [reply]);
  const request: SettingsPanelProps['request'] = useCallback(
    async (_input, init) => {
      if (init?.method === 'POST') throw new Error('Permission requests must use the step-up transport.');
      return respond();
    },
    [respond],
  );
  return (
    <PoNativeProvider>
      <View style={styles.page}>
        <Text style={styles.detail}>Fixture only. Requests stay here and never change macOS permissions.</Text>
        <Button variant="outline" onPress={() => setReply('ready')}>
          Desktop ready
        </Button>
        <Button variant="outline" onPress={() => setReply('error')}>
          Desktop request fails
        </Button>
        <Button variant="outline" onPress={() => setReply('unavailable')}>
          Desktop unavailable
        </Button>
        <Button variant="outline" onPress={() => setMounted((value) => !value)}>
          {mounted ? 'Hide permissions' : 'Show permissions'}
        </Button>
        {mounted ? <DesktopPermissionsPanel request={request} requestWithStepUp={respond} /> : null}
      </View>
    </PoNativeProvider>
  );
}

export const TransportFlow = { render: () => <TransportFixture /> };

function Frame({
  initial,
  paired = false,
  scheme = 'light',
}: {
  initial: State;
  paired?: boolean;
  scheme?: 'light' | 'dark';
}) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  const [state, setState] = useState(initial);
  return (
    <PoNativeProvider>
      <View style={styles.page}>
        <View style={styles.heading}>
          <Text accessibilityRole="header" style={styles.title}>
            Permissions
          </Text>
          <Text style={styles.detail}>What Po may do on the paired Mac</Text>
        </View>
        <DesktopPermissionsView
          state={state}
          remote={paired}
          onAsk={(permission) =>
            setState((current) => (current.status === 'ready' ? { ...current, asking: permission } : current))
          }
          onRefresh={() => setState(initial)}
        />
      </View>
    </PoNativeProvider>
  );
}

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  page: {
    minHeight: 852,
    width: '100%',
    padding: theme.spacing(4),
    gap: theme.spacing(5),
    backgroundColor: theme.colors.bg,
  },
  heading: { gap: theme.spacing(2) },
  title: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize['2xl'],
    lineHeight: theme.lineHeight['2xl'],
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.hi,
  },
  detail: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeightRelaxed.sm,
    color: theme.colors.dim,
  },
}));

const meta = {
  title: 'Native/Computer use/Permissions settings',
  tags: ['style-system', 'mockup', 'native'],
};
export default meta;

export const Playground = {
  render: () => <Frame initial={{ status: 'ready', states: MIXED }} />,
};
export const Dark = {
  render: () => <Frame initial={{ status: 'ready', states: MIXED }} scheme="dark" />,
};
export const AllAllowed = {
  render: () => <Frame initial={{ status: 'ready', states: ALL_ALLOWED }} />,
};
export const AllAllowedDark = {
  render: () => <Frame initial={{ status: 'ready', states: ALL_ALLOWED }} scheme="dark" />,
};
export const WaitingForMacOs = {
  render: () => <Frame initial={{ status: 'ready', states: MIXED, asking: 'microphone' }} />,
};
export const WaitingForMacOsDark = {
  render: () => <Frame initial={{ status: 'ready', states: MIXED, asking: 'microphone' }} scheme="dark" />,
};
export const FromPairedDevice = {
  render: () => <Frame initial={{ status: 'ready', states: MIXED }} paired />,
};
export const FromPairedDeviceDark = {
  render: () => <Frame initial={{ status: 'ready', states: MIXED }} paired scheme="dark" />,
};
export const WithoutDesktop = {
  render: () => <Frame initial={{ status: 'unavailable' }} />,
};
export const WithoutDesktopDark = {
  render: () => <Frame initial={{ status: 'unavailable' }} scheme="dark" />,
};
const TIMEOUT = 'Desktop permission request timed out.';
export const CouldNotRead = {
  render: () => <Frame initial={{ status: 'error', error: TIMEOUT }} />,
};
export const CouldNotReadDark = {
  render: () => <Frame initial={{ status: 'error', error: TIMEOUT }} scheme="dark" />,
};
export const Loading = {
  render: () => <Frame initial={{ status: 'loading' }} />,
};
export const LoadingDark = {
  render: () => <Frame initial={{ status: 'loading' }} scheme="dark" />,
};
