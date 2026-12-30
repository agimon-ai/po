import { PoNativeProvider } from '@agimon-ai/po-native-components';
import { useState } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import type {} from '../../../../../types/unistyles.native';
import { ACTIVITY_STATES, BUILD, inventoryFixture, type ActivityState } from './ios.fixture';
import { IosActivityView } from './IosActivityView.native';

function Activity({ state = 'ready' }: { state?: ActivityState }) {
  const [notice, setNotice] = useState<{ text: string; tone: 'info' | 'error' }>();
  const details = { ...ACTIVITY_STATES[state], action: 'Share build link' };
  const explain = (action: string) =>
    setNotice({ text: `Mockup: ${action}. No device, file or link was changed.`, tone: 'info' });
  const stateNotice =
    state === 'remote-off'
      ? {
          text: 'Remote access is off for this computer. Turn it on in Settings to share build links. You can still open it in Po.',
          tone: 'error' as const,
        }
      : state === 'build-changed'
        ? {
            text: 'This build changed or can no longer be opened. Ask Po to register it again.',
            tone: 'error' as const,
          }
        : state === 'offline'
          ? { text: 'Po could not prepare a link on this computer.', tone: 'error' as const }
          : notice;
  return (
    <IosActivityView
      inventoryNote={state === 'pending' ? 'Checking iOS on this host.' : undefined}
      devices={
        state === 'empty' || state === 'pending'
          ? []
          : [
              {
                id: 'phone',
                kind: 'device',
                state: state === 'other-session' ? 'other-session' : state === 'unavailable' ? 'disconnected' : 'owned',
                name: 'iPhone 15 Pro',
                detail: state === 'approval-pending' ? 'Approval pending' : 'iOS 18.5',
                canView: false,
              },
              {
                id: 'simulator',
                kind: 'simulator',
                state: 'owned',
                name: 'iPhone 16 Pro',
                detail: state === 'offline' ? 'Last known' : 'iOS 18.5 · Running',
                canView: state !== 'offline',
              },
            ]
      }
      build={
        state === 'empty' || state === 'pending'
          ? undefined
          : { name: BUILD.name, detail: `Build ${BUILD.number} · ${BUILD.size}` }
      }
      details={details}
      busy={state === 'preparing-link' ? 'download' : undefined}
      canOpen={state !== 'empty' && state !== 'pending' && state !== 'offline'}
      notice={stateNotice}
      footer="Design mockup · No live devices or download links."
      onView={() => explain('View screen opens a temporary view-only simulator tab')}
      onDownload={() => explain('the system share sheet opens with a short-lived download link')}
      onOpen={() => explain('the durable session artifact opens inside Po')}
    />
  );
}
function Screen({ state, scheme = 'dark' }: { state?: ActivityState; scheme?: 'light' | 'dark' }) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  return (
    <PoNativeProvider>
      <View style={styles.screen}>
        <Activity state={state} />
      </View>
    </PoNativeProvider>
  );
}
const meta = { title: 'Ios/Activity (native)', component: Activity, tags: ['style-system', 'mockup', 'native'] };
export default meta;
export const Playground = { render: () => <Screen /> };
export const Light = { render: () => <Screen scheme="light" /> };
export const Dark = { render: () => <Screen scheme="dark" /> };
export const Empty = { render: () => <Screen state="empty" /> };
export const Pending = { render: () => <Screen state="pending" /> };
export const ApprovalPending = { render: () => <Screen state="approval-pending" /> };
export const PreparingLink = { render: () => <Screen state="preparing-link" /> };
export const Expired = { render: () => <Screen state="expired" /> };
export const Revoked = { render: () => <Screen state="revoked" /> };
export const BuildChanged = { render: () => <Screen state="build-changed" /> };
export const RemoteOff = { render: () => <Screen state="remote-off" /> };
export const Offline = { render: () => <Screen state="offline" /> };
export const OtherSession = { render: () => <Screen state="other-session" /> };
export const Unavailable = { render: () => <Screen state="unavailable" /> };
function InventoryTarget({
  card = false,
  scheme = 'dark',
  count = 2,
  withBuild = false,
}: {
  card?: boolean;
  scheme?: 'light' | 'dark';
  count?: number;
  withBuild?: boolean;
}) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  const content = (
    <IosActivityView
      variant={card ? 'card' : 'tab'}
      devices={inventoryFixture(count)}
      build={withBuild ? { name: BUILD.name, detail: `Build ${BUILD.number} · ${BUILD.size}` } : undefined}
      details={{ ...ACTIVITY_STATES.ready, action: 'Share build link' }}
      canOpen={withBuild}
      onView={() => {}}
      onOpenTab={card ? () => {} : undefined}
      onDownload={() => {}}
      onOpen={() => {}}
    />
  );
  return (
    <PoNativeProvider>
      <View style={styles.screen}>
        {card ? (
          <View style={styles.card}>
            <Text accessibilityRole="header" style={styles.heading}>
              iOS
            </Text>
            {content}
          </View>
        ) : (
          content
        )}
      </View>
    </PoNativeProvider>
  );
}

export const InventoryTab = { render: () => <InventoryTarget scheme="light" /> };
export const InventoryTabDark = { render: () => <InventoryTarget /> };
export const InventoryLong = { render: () => <InventoryTarget count={16} /> };
export const InventoryDock = { render: () => <InventoryTarget card scheme="light" /> };
export const InventoryDockDark = { render: () => <InventoryTarget card /> };
export const InventoryDockWithBuild = { render: () => <InventoryTarget card withBuild scheme="light" /> };

const styles = StyleSheet.create((theme, rt) => ({
  screen: { width: rt.screen.width, height: rt.screen.height, backgroundColor: theme.colors.bg },
  card: {
    margin: theme.spacing(4),
    padding: theme.spacing(4),
    gap: theme.spacing(2),
    backgroundColor: theme.colors.panel,
  },
  heading: { fontSize: theme.fontSize.lg, fontWeight: '600', color: theme.colors.hi },
}));
