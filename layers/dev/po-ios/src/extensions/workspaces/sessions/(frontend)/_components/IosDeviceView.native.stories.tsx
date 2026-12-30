import { Button, fontOf, PoNativeProvider } from '@agimon-ai/po-native-components';
import { useState } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import type {} from '../../../../../types/unistyles.native';
import { VIEWER_STATES, type ViewerState } from './ios.fixture';
import { IosDeviceView } from './IosDeviceView.native';

function DeviceView({ initial = 'current' }: { initial?: ViewerState }) {
  const [state, setState] = useState<ViewerState>(initial);
  const [notice, setNotice] = useState('');
  const details = VIEWER_STATES[state];
  return (
    <IosDeviceView
      name="iPhone 15 Pro · This session"
      status={details.status}
      note={details.note}
      frame={
        details.frame ? (
          <View accessibilityLabel="Illustrative Meadow app screen, not a device capture" style={styles.phone}>
            <Text style={styles.dim}>Illustrative app screen</Text>
            <Text accessibilityRole="header" style={styles.heading}>
              Meadow
            </Text>
            <Text style={styles.title}>A little space for today</Text>
            <Text style={styles.dim}>Your notes are ready whenever you are.</Text>
            {['Morning walk', 'A good conversation', 'Something to remember'].map((label) => (
              <View key={label} style={styles.row}>
                <Text style={styles.body}>{label}</Text>
              </View>
            ))}
            <Text style={styles.dim}>Sample build 48</Text>
          </View>
        ) : (
          <View style={styles.empty}>
            <Text style={styles.dim}>{details.placeholder}</Text>
          </View>
        )
      }
      controls={
        <>
          <View style={styles.controls}>
            <Button style={styles.touch} variant="ghost" onPress={() => setState('retrying')}>
              Show retrying state
            </Button>
            <Button style={styles.touch} variant="ghost" onPress={() => setState('released')}>
              Show released state
            </Button>
            <Button style={styles.touch} variant="ghost" onPress={() => setState(initial)}>
              Reset mockup
            </Button>
          </View>
          {notice ? (
            <Text accessibilityLiveRegion="polite" style={styles.dim}>
              {notice}
            </Text>
          ) : null}
        </>
      }
      onOpenConversation={() => setNotice('Mockup: conversation sheet would open over the simulator.')}
      onClose={() => setNotice('Mockup: the temporary tab would close.')}
    />
  );
}
function Screen({ initial, scheme = 'dark' }: { initial?: ViewerState; scheme?: 'light' | 'dark' }) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  return (
    <PoNativeProvider>
      <View style={styles.screen}>
        <DeviceView initial={initial} />
      </View>
    </PoNativeProvider>
  );
}
const meta = { title: 'Ios/DeviceView (native)', component: DeviceView, tags: ['style-system', 'mockup', 'native'] };
export default meta;
export const Playground = { render: () => <Screen /> };
export const Light = { render: () => <Screen scheme="light" /> };
export const Dark = { render: () => <Screen scheme="dark" /> };
export const Connecting = { render: () => <Screen initial="connecting" /> };
export const Retrying = { render: () => <Screen initial="retrying" /> };
export const Hidden = { render: () => <Screen initial="hidden" /> };
export const InventoryError = { render: () => <Screen initial="inventory-error" /> };
export const CaptureUnavailable = { render: () => <Screen initial="capture-unavailable" /> };
export const Released = { render: () => <Screen initial="released" /> };
const styles = StyleSheet.create((theme, rt) => ({
  screen: { width: rt.screen.width, height: rt.screen.height, backgroundColor: theme.colors.bg },
  header: {
    padding: theme.spacing(4),
    gap: theme.spacing(1),
    backgroundColor: theme.colors.panel,
    borderBottomWidth: 1,
    borderColor: theme.colors.border,
  },
  viewport: { flex: 1, backgroundColor: theme.colors.deep },
  content: { padding: theme.spacing(4), alignItems: 'center', gap: theme.spacing(3) },
  phone: {
    width: '100%',
    maxWidth: 360,
    aspectRatio: 9 / 19,
    padding: theme.spacing(5),
    gap: theme.spacing(5),
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: theme.borderRadius.lg,
    backgroundColor: theme.colors.panel,
  },
  row: { paddingVertical: theme.spacing(3), borderBottomWidth: 1, borderColor: theme.colors.border },
  empty: {
    width: '100%',
    minHeight: 240,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: theme.colors.border,
    padding: theme.spacing(6),
    borderRadius: theme.borderRadius.md,
  },
  controls: { width: '100%', gap: theme.spacing(1) },
  touch: { minHeight: 44 },
  heading: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.xl,
    lineHeight: theme.lineHeight.xl,
    fontWeight: '600',
    color: theme.colors.hi,
  },
  title: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    fontWeight: '600',
    color: theme.colors.hi,
  },
  body: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    color: theme.colors.text,
  },
  dim: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.dim,
  },
}));
