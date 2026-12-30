import { Badge, Button, Dot, type DotTone, fontOf, PoNativeProvider } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { type ReactNode, useState } from 'react';
import { ScrollView, Text, View } from 'react-native';
import { ScopedTheme, StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import { VoiceMoveControls, VoiceOwnershipView, type NativeOwnershipState } from './VoiceOwnershipView.native';
export default { title: 'Native/Voice/Voice ownership', tags: ['style-system', 'mockup', 'native'] };
function Target({ state = 'conflict', dark = false }: { state?: NativeOwnershipState; dark?: boolean }) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(dark ? 'dark' : 'light');
  return (
    <PoNativeProvider>
      <View style={styles.frame}>
        <VoiceOwnershipView
          state={state}
          owner={state === 'stale' ? 'Travel phone' : 'Desk Mac'}
          deviceName="iPhone"
          onTakeOver={() => undefined}
          onMute={() => undefined}
          onEnd={() => undefined}
        />
      </View>
    </PoNativeProvider>
  );
}
const styles = StyleSheet.create((theme) => ({
  frame: {
    width: 402,
    height: 852,
    gap: theme.spacing(3),
    padding: theme.spacing(5),
    backgroundColor: theme.colors.bg,
  },
}));
export const Playground = { render: () => <Target /> };
export const ConflictDark = { render: () => <Target dark /> };
export const StaleTakeover = { render: () => <Target state="stale" /> };
export const SameDeviceStandby = { render: () => <Target state="standby" /> };
export const DeviceLive = { render: () => <Target state="live" /> };

const devices = ['iPhone', 'Studio iPad'].map((label, index) => ({
  label,
  logicalDeviceId: index ? 'tablet' : 'phone',
  registrationId: String(index),
  registrationGeneration: 1,
  deviceCatalogRevision: 'catalog',
}));
function DeviceSelector({ live = false }: { live?: boolean }) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(live ? 'dark' : 'light');
  const [selected, select] = useState(devices[0]);
  const [pending, setPending] = useState(false);
  return (
    <PoNativeProvider>
      <View style={styles.frame}>
        <VoiceMoveControls
          hostLabel="Desk Mac"
          handoff={{
            devices,
            selected,
            select,
            localDeviceId: 'phone',
            mode: live ? 'live' : 'dailyWork',
            muted: true,
            sourceLabel: 'Release notes',
            targetLabel: 'Launch review',
            pending,
            secondsLeft: 0,
            move: () => setPending(true),
          }}
        />
      </View>
    </PoNativeProvider>
  );
}
export const AuthorizedDeviceSelector = { render: () => <DeviceSelector /> };
export const ExplicitMoveControls = { render: () => <DeviceSelector live /> };

/* Step 2 target mockups: four-axis native Live state matrix, cross-session Move Live here, and large-text conflict. */

type Scheme = 'light' | 'dark';
type TargetFrameProps = { scheme?: Scheme; width?: number; height?: number; children: ReactNode };

function TargetFrame({ scheme = 'dark', width = 402, height = 852, children }: TargetFrameProps) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  return (
    <ScopedTheme name={scheme}>
      <PoNativeProvider>
        <View style={[targetStyles.frame, { width, height }]}>{children}</View>
      </PoNativeProvider>
    </ScopedTheme>
  );
}

interface VoiceMatrixRow {
  id: string;
  label: string;
  tone: DotTone;
  media: string;
  speech: string;
  ownership: string;
  delegation: string;
  detail: string;
  caption?: string;
  badge?: string;
}

const VOICE_MATRIX: readonly VoiceMatrixRow[] = [
  {
    id: 'connecting',
    label: 'Connecting Live',
    tone: 'yellow',
    media: 'connecting',
    speech: 'muted',
    ownership: 'this-session',
    delegation: 'idle',
    detail: 'Waiting for audio and session acknowledgement.',
  },
  {
    id: 'listening',
    label: 'Listening',
    tone: 'green',
    media: 'connected',
    speech: 'listening',
    ownership: 'this-session',
    delegation: 'idle',
    detail: 'Live on this device. Speak when ready.',
    caption: 'Where did we leave the release checklist?',
  },
  {
    id: 'speaking',
    label: 'Speaking',
    tone: 'cyan',
    media: 'connected',
    speech: 'speaking',
    ownership: 'this-session',
    delegation: 'idle',
    detail: 'Po is answering aloud.',
    caption: 'Two checks remain before signing the build.',
  },
  {
    id: 'muted',
    label: 'Muted',
    tone: 'muted',
    media: 'connected',
    speech: 'muted',
    ownership: 'this-session',
    delegation: 'idle',
    detail: 'Microphone paused. Tap unmute to resume.',
  },
  {
    id: 'interrupted',
    label: 'Interrupted',
    tone: 'yellow',
    media: 'connected',
    speech: 'interrupted',
    ownership: 'this-session',
    delegation: 'idle',
    detail: 'Speech stopped. Ready for your next turn.',
  },
  {
    id: 'delegating',
    label: 'Working in session',
    tone: 'green',
    media: 'connected',
    speech: 'listening',
    ownership: 'this-session',
    delegation: 'working',
    detail: 'Running targeted verification tests.',
    badge: 'Delegating',
    caption: 'Checking focused native tests.',
  },
  {
    id: 'awaiting-approval',
    label: 'Approval needed',
    tone: 'magenta',
    media: 'connected',
    speech: 'listening',
    ownership: 'this-session',
    delegation: 'awaiting-approval',
    detail: 'Review in the app before Po continues.',
    badge: 'App only',
  },
  {
    id: 'reconnecting',
    label: 'Reconnecting',
    tone: 'yellow',
    media: 'recovering',
    speech: 'muted',
    ownership: 'this-session',
    delegation: 'idle',
    detail: 'Restoring audio route without resending work.',
  },
  {
    id: 'failed',
    label: 'Live disconnected',
    tone: 'red',
    media: 'failed',
    speech: 'muted',
    ownership: 'unknown',
    delegation: 'failed',
    detail: 'Provider did not respond. Try again when ready.',
  },
];

function StateMatrix({
  scheme,
  rows = VOICE_MATRIX,
  heading = 'Live Voice states',
}: {
  scheme: Scheme;
  rows?: readonly VoiceMatrixRow[];
  heading?: string;
}) {
  return (
    <TargetFrame scheme={scheme}>
      <ScrollView contentContainerStyle={targetStyles.scroll}>
        <Text style={targetStyles.heading} accessibilityRole="header">
          {heading}
        </Text>
        {rows.map((row) => (
          <View key={row.id} style={targetStyles.card}>
            <View style={targetStyles.headerRow}>
              <Dot tone={row.tone} pulse={row.id === 'listening' || row.id === 'delegating'} />
              <Text style={targetStyles.label}>{row.label}</Text>
              {row.badge ? (
                <Badge size="xs" tone={row.tone === 'magenta' ? 'magenta' : 'green'}>
                  {row.badge}
                </Badge>
              ) : null}
            </View>
            <Text style={targetStyles.detail}>{row.detail}</Text>
            {row.caption ? <Text style={targetStyles.caption}>{row.caption}</Text> : null}
            <Text style={targetStyles.axes}>{[row.media, row.speech, row.ownership, row.delegation].join(' · ')}</Text>
          </View>
        ))}
      </ScrollView>
    </TargetFrame>
  );
}

function OtherSessionMoveHere({ scheme }: { scheme: Scheme }) {
  return (
    <TargetFrame scheme={scheme}>
      <View style={targetStyles.scroll}>
        <Text style={targetStyles.heading} accessibilityRole="header">
          Viewing Launch review
        </Text>
        <View style={targetStyles.card}>
          <View style={targetStyles.headerRow}>
            <Dot tone="magenta" />
            <Text style={targetStyles.label}>Live in Release notes</Text>
            <Badge size="xs" tone="neutral">
              Other session
            </Badge>
          </View>
          <Text style={targetStyles.detail}>
            Live stays bound to Release notes while you browse. Captions from that session stay hidden here.
          </Text>
          <View style={targetStyles.actions}>
            <Button variant="primary" size="card" onPress={() => undefined}>
              Move Live here
            </Button>
            <Button variant="outline" size="card" onPress={() => undefined}>
              End Live
            </Button>
          </View>
        </View>
      </View>
    </TargetFrame>
  );
}

const targetStyles = StyleSheet.create((theme: PoNativeTheme) => {
  const sans = fontOf(theme.fontFamily.sans);
  const mono = fontOf(theme.fontFamily.mono);
  return {
    frame: { overflow: 'hidden', backgroundColor: theme.colors.bg },
    scroll: { gap: theme.spacing(3), padding: theme.spacing(4), paddingBottom: theme.spacing(8) },
    heading: {
      fontFamily: sans,
      fontSize: theme.fontSize.lg,
      lineHeight: theme.lineHeight.lg,
      fontWeight: theme.fontWeight.semibold,
      color: theme.colors.hi,
    },
    card: {
      gap: theme.spacing(1.5),
      padding: theme.spacing(3.5),
      borderRadius: theme.borderRadius.lg,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: theme.colors['border-soft'],
      backgroundColor: theme.colors.panel,
    },
    headerRow: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
    label: {
      flex: 1,
      fontFamily: sans,
      fontSize: theme.fontSize.base,
      lineHeight: theme.lineHeight.base,
      fontWeight: theme.fontWeight.semibold,
      color: theme.colors.hi,
    },
    detail: {
      fontFamily: sans,
      fontSize: theme.fontSize.sm,
      lineHeight: theme.lineHeight.sm,
      color: theme.colors.dim,
    },
    caption: {
      fontFamily: sans,
      fontSize: theme.fontSize.sm,
      lineHeight: theme.lineHeight.sm,
      color: theme.colors.text,
      paddingLeft: theme.spacing(2.5),
      borderLeftWidth: 2,
      borderLeftColor: theme.colors.cyan,
    },
    axes: {
      fontFamily: mono,
      fontSize: theme.fontSize['2xs'],
      lineHeight: theme.lineHeight['2xs'],
      color: theme.colors.faint,
    },
    actions: { gap: theme.spacing(2), marginTop: theme.spacing(1) },
  };
});

export const StateMatrixLight = { render: () => <StateMatrix scheme="light" /> };
export const StateMatrixDark = { render: () => <StateMatrix scheme="dark" /> };
export const OtherSessionMoveHereLight = { render: () => <OtherSessionMoveHere scheme="light" /> };
export const OtherSessionMoveHereDark = { render: () => <OtherSessionMoveHere scheme="dark" /> };
export const ConflictTakeoverLargeText = {
  render: () => (
    <TargetFrame scheme="light" width={360} height={780}>
      <ScrollView contentContainerStyle={targetStyles.scroll}>
        <VoiceOwnershipView
          state="conflict"
          owner="Desk Mac"
          deviceName="iPhone"
          onTakeOver={() => undefined}
          onMute={() => undefined}
          onEnd={() => undefined}
        />
      </ScrollView>
    </TargetFrame>
  ),
};

export const StateMatrixPage2Light = {
  render: () => <StateMatrix scheme="light" rows={VOICE_MATRIX.slice(-4)} heading="Live Voice states (2/2)" />,
};
export const StateMatrixPage2Dark = {
  render: () => <StateMatrix scheme="dark" rows={VOICE_MATRIX.slice(-4)} heading="Live Voice states (2/2)" />,
};
