import { Badge, Dot, type DotTone, fontOf, PoNativeProvider } from '@agimon-ai/po-native-components';
import { NATIVE_THEMES, type PoNativeTheme } from '@agimon-ai/po-theme';
import { useState, type ReactNode } from 'react';
import { ScrollView, Text, View } from 'react-native';
import { ScopedTheme, StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import {
  VoiceChoiceSheet,
  type VoiceMode,
  VoiceSettingsView,
  VoiceValueSheet,
} from '../../../../../(frontend)/setting/_components/VoiceSettings.native';
import type { VoiceValueLabels } from '../../../../../(frontend)/setting/_lib/voicePanel.native';
import type {} from '../../../../../../types/unistyles.native';
import { type MicState, VoiceMicView } from './VoiceComposerMic.native';
import {
  type VoiceEndState,
  VoiceEndSheet,
  VoiceReceiptView,
  VoiceStartSheet,
  VoiceTransferSheet,
  VoiceWaveView,
  type WaveState,
} from './VoiceWave.native';

/*
 * Design targets for native voice: the composer mic and wave with the sheets
 * the wave opens, and the Voice settings screen. Each draws only what voice
 * owns; the host header and tabs are left out.
 */

type Scheme = 'light' | 'dark';

function Frame({ scheme = 'dark', children }: { scheme?: Scheme; children: ReactNode }) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  return (
    <PoNativeProvider>
      <View style={styles.frame}>{children}</View>
    </PoNativeProvider>
  );
}

/* Composer mic: the trailing action a composer slot would hold. */

function MicAction({ state }: { state: MicState }) {
  return <VoiceMicView state={state} elapsed={12} />;
}

const MIC_STATES: ReadonlyArray<{ caption: string; state: MicState }> = [
  { caption: 'Ready to dictate', state: 'idle' },
  { caption: 'Connecting', state: 'connecting' },
  { caption: 'Recording, tap stop to transcribe', state: 'recording' },
  { caption: 'Audio unavailable on this device', state: 'unavailable' },
];

function ComposerMicStates({ scheme }: { scheme?: Scheme }) {
  return (
    <Frame scheme={scheme}>
      <View style={styles.stack}>
        {MIC_STATES.map(({ caption, state }) => (
          <View key={state} style={styles.caseRow}>
            <Text style={styles.caption}>{caption}</Text>
            <MicAction state={state} />
          </View>
        ))}
      </View>
    </Frame>
  );
}

/* Settings: the Voice screen pushed from Settings. Paths and models live on the computer. */

const LABELS: VoiceValueLabels = {
  liveVoice: 'Juniper',
  engine: 'Auto, uses the first one it finds',
  language: 'English',
  endpoint: '1.2 seconds',
  narrationVoice: 'System default',
  narrationRate: 'Normal',
};

/**
 * The title and lede stand in for the host's header and lede, which frame the page on a phone.
 * `scrolled` shows the lower half, as after a swipe up; a mockup cannot scroll itself.
 */
function VoiceSettings({
  scheme,
  signedIn,
  mode,
  scrolled = false,
}: {
  scheme?: Scheme;
  signedIn: boolean;
  mode: VoiceMode;
  scrolled?: boolean;
}) {
  return (
    <Frame scheme={scheme}>
      <ScrollView contentContainerStyle={[styles.settings, scrolled && styles.scrolled]}>
        <View style={styles.header}>
          <Text style={styles.title} accessibilityRole="header">
            Voice
          </Text>
          <Text style={styles.lede}>Talk with Po in two ways. Pick what new sessions start with.</Text>
        </View>
        <VoiceSettingsView mode={mode} signedIn={signedIn} labels={LABELS} />
      </ScrollView>
    </Frame>
  );
}

/* Editors: a row opens a picker for a fixed list, or a field for a value. Each saves on its own. */

function Editor({ scheme, children }: { scheme?: Scheme; children: ReactNode }) {
  return (
    <Frame scheme={scheme}>
      <View style={styles.settings}>
        <VoiceSettingsView mode="legacy" signedIn labels={LABELS} />
      </View>
      {children}
    </Frame>
  );
}

/*
 * Wave: voice lives in the composer, beside the dictation mic. The bar here stands in for the host composer.
 * Off, the wave opens the mode sheet; on, a tap mutes and a long press opens End voice. No pill, no Interrupt.
 */

function ComposerBar({ wave }: { wave: WaveState }) {
  return (
    <View style={styles.bar}>
      <Text style={styles.placeholder}>Message Po</Text>
      <VoiceWaveView state={wave} />
      {/* Autonomous voice owns the microphone, so dictation steps aside while it runs, as it does today. */}
      {wave === 'off' ? <VoiceMicView state="idle" /> : null}
    </View>
  );
}

const WAVE_STATES: ReadonlyArray<{ caption: string; wave: WaveState }> = [
  { caption: 'Off: the wave opens Live or Daily work', wave: 'off' },
  { caption: 'Connecting', wave: 'connecting' },
  { caption: 'Listening: tap to mute, long press to end', wave: 'on' },
  { caption: 'Muted: tap to unmute', wave: 'muted' },
];

function WaveStates({ scheme }: { scheme?: Scheme }) {
  return (
    <Frame scheme={scheme}>
      <View style={styles.stack}>
        {WAVE_STATES.map(({ caption, wave }) => (
          <View key={wave} style={styles.waveCase}>
            <Text style={styles.caption}>{caption}</Text>
            <ComposerBar wave={wave} />
          </View>
        ))}
      </View>
    </Frame>
  );
}

const RECEIPTS = ['waiting_for_tool', 'queued', 'transfer', 'approval'] as const;

function VoiceReceipts() {
  return (
    <Frame>
      <ScrollView contentContainerStyle={styles.stack}>
        {RECEIPTS.map((kind) => (
          <View key={kind} style={styles.waveCase}>
            <VoiceReceiptView kind={kind} />
            <ComposerBar wave="on" />
          </View>
        ))}
      </ScrollView>
    </Frame>
  );
}

function WaveStart({ scheme, signIn, failure }: { scheme?: Scheme; signIn?: boolean; failure?: string }) {
  return (
    <Frame scheme={scheme}>
      <View style={styles.barDock}>
        <ComposerBar wave="off" />
      </View>
      <VoiceStartSheet signIn={signIn} failure={failure} />
    </Frame>
  );
}

const END_LISTENING: VoiceEndState = { mode: 'legacy', status: 'Listening', tone: 'green' };
const END_LIVE_MUTED: VoiceEndState = { mode: 'live', status: 'Muted', tone: 'neutral' };
// Voice was turned on from the computer and no device is capturing yet.
const END_MIC_OFF: VoiceEndState = { mode: 'legacy', status: 'No microphone', tone: 'neutral', micOff: true };

function WaveEnd({ scheme, state }: { scheme?: Scheme; state: VoiceEndState }) {
  return (
    <Frame scheme={scheme}>
      <View style={styles.barDock}>
        <ComposerBar wave={state.status === 'Muted' ? 'muted' : 'on'} />
      </View>
      <VoiceEndSheet state={state} />
    </Frame>
  );
}
const meta = {
  title: 'Native/Voice/Design',
  component: WaveStart,
  tags: ['style-system', 'mockup', 'native'],
};
export default meta;

export const ComposerMic = { render: () => <ComposerMicStates /> };
export const ComposerMicLight = { render: () => <ComposerMicStates scheme="light" /> };
export const Settings = { render: () => <VoiceSettings signedIn mode="legacy" /> };
export const SettingsScrolled = { render: () => <VoiceSettings signedIn mode="legacy" scrolled /> };
export const SettingsSignedOutLight = { render: () => <VoiceSettings scheme="light" signedIn={false} mode="live" /> };
export const SettingsVoicePicker = {
  render: () => (
    <Editor>
      <VoiceChoiceSheet field="live-voice" value="juniper" />
    </Editor>
  ),
};
export const SettingsTranscriberPicker = {
  render: () => (
    <Editor>
      <VoiceChoiceSheet field="engine" />
    </Editor>
  ),
};
export const SettingsSilenceField = {
  render: () => (
    <Editor>
      <VoiceValueSheet field="endpoint" draft="1200" />
    </Editor>
  ),
};
export const SettingsSilenceFieldInvalid = {
  render: () => (
    <Editor>
      <VoiceValueSheet field="endpoint" draft="1.5" error="Use a whole number above 0." />
    </Editor>
  ),
};
export const SettingsLanguageFieldLight = {
  render: () => (
    <Editor scheme="light">
      <VoiceValueSheet field="language" draft="" />
    </Editor>
  ),
};
export const Wave = { render: () => <WaveStates /> };
export const WaitingForCurrentTool = { render: () => <VoiceReceipts /> };
export const WaveLight = { render: () => <WaveStates scheme="light" /> };
export const WaveStartSheet = { render: () => <WaveStart /> };
export const WaveStartSheetLight = { render: () => <WaveStart scheme="light" /> };
export const WaveStartSignIn = { render: () => <WaveStart signIn /> };
export const WaveStartLiveFailed = { render: () => <WaveStart failure="The live provider did not answer." /> };
export const WaveEndSheet = { render: () => <WaveEnd state={END_LISTENING} /> };
export const WaveEndLiveMuted = { render: () => <WaveEnd state={END_LIVE_MUTED} /> };
export const WaveEndMicOff = { render: () => <WaveEnd state={END_MIC_OFF} /> };
const styles = StyleSheet.create((theme: PoNativeTheme) => {
  const sans = fontOf(theme.fontFamily.sans);
  const text = (size: 'sm' | 'base' | 'lg', color: string) => ({
    fontFamily: sans,
    fontSize: theme.fontSize[size],
    lineHeight: theme.lineHeight[size],
    color,
  });
  return {
    frame: { width: 402, height: 852, overflow: 'hidden', backgroundColor: theme.colors.bg },
    stack: { gap: theme.spacing(4), padding: theme.spacing(4) },
    caseRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: theme.spacing(3),
      minHeight: 44,
    },
    caption: { ...text('base', theme.colors.dim), flex: 1 },
    pillCase: { alignItems: 'center' },
    pillDock: { position: 'absolute', left: 0, right: 0, bottom: theme.spacing(24), alignItems: 'center' },
    settings: { gap: theme.spacing(7), padding: theme.spacing(4), paddingBottom: theme.spacing(10) },
    scrolled: { marginTop: -440 },
    header: { gap: theme.spacing(1), paddingHorizontal: theme.spacing(1) },
    title: { ...text('lg', theme.colors.hi), fontSize: theme.fontSize.xl, fontWeight: theme.fontWeight.semibold },
    lede: { ...text('base', theme.colors.dim), lineHeight: theme.lineHeightRelaxed.base },
    waveCase: { gap: theme.spacing(2) },
    barDock: { position: 'absolute', left: 0, right: 0, bottom: 0, padding: theme.spacing(3) },
    bar: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: theme.spacing(1),
      minHeight: 52,
      paddingLeft: theme.spacing(4),
      paddingRight: theme.spacing(2),
      borderRadius: theme.borderRadius.lg,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: theme.colors.border,
      backgroundColor: theme.colors.panel,
    },
    placeholder: { ...text('base', theme.colors.faint), flex: 1 },
  };
});

function TransferSheet({ live = false }: { live?: boolean }) {
  const [pending, setPending] = useState(false);
  return (
    <Frame scheme={live ? 'dark' : 'light'}>
      <View style={styles.barDock}>
        <ComposerBar wave="muted" />
      </View>
      <VoiceTransferSheet
        sourceDeviceLabel="Desk Mac"
        toolLabel="Tests"
        handoff={{
          devices: [
            {
              label: 'iPhone',
              registrationId: 'local',
              registrationGeneration: 1,
              deviceCatalogRevision: 'catalog',
              logicalDeviceId: 'phone',
            },
          ],
          select: () => undefined,
          sourceLabel: 'Release notes',
          targetLabel: 'Launch review',
          muted: true,
          pending,
          secondsLeft: live ? 8 : 18,
          moveNow: () => setPending(true),
          cancel: () => setPending(true),
          transfer: {
            transferId: 'move',
            sourceSessionId: 'release',
            targetSessionId: 'launch',
            targetDeviceId: 'phone',
            mode: live ? 'live' : 'dailyWork',
            phase: live ? 'held' : 'waiting',
            heldCount: live ? 3 : 0,
            heldBytes: live ? 12288 : 0,
            deadlineMs: 18000,
            terminalOutcome: null,
          },
        }}
      />
    </Frame>
  );
}
export const DailyWorkHandoff = { render: () => <TransferSheet /> };
export const HeldTransferAndLiveBuffer = { render: () => <TransferSheet live /> };

/* Step 2 target mockups: composer Live, muted, remote-owned, Daily Work, manual dictation, and large text. */

function ScaledFrame({
  scheme = 'dark',
  width = 402,
  height = 852,
  children,
}: {
  scheme?: Scheme;
  width?: number;
  height?: number;
  children: ReactNode;
}) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  return (
    <ScopedTheme name={scheme}>
      <PoNativeProvider>
        <View style={[styles.frame, { width, height }]}>{children}</View>
      </PoNativeProvider>
    </ScopedTheme>
  );
}

interface ComposerCase {
  id: string;
  title: string;
  tone: DotTone;
  wave: WaveState;
  mic?: MicState;
  badge?: string;
  caption?: string;
  detail: string;
}

const COMPOSER_LIVE_CASES: readonly ComposerCase[] = [
  {
    id: 'live-listening',
    title: 'Live · Listening',
    tone: 'green',
    wave: 'on',
    badge: 'This session',
    caption: 'Check what changed in the voice handoff tests.',
    detail: 'Tap wave to mute. Long press to end.',
  },
  {
    id: 'live-speaking',
    title: 'Live · Speaking',
    tone: 'cyan',
    wave: 'on',
    caption: 'All three handoff tests passed with no regressions.',
    detail: 'Po is speaking. Tap to interrupt or mute.',
  },
  {
    id: 'live-muted',
    title: 'Live · Muted',
    tone: 'muted',
    wave: 'muted',
    detail: 'Microphone muted. Dictation stays paused during Live.',
  },
  {
    id: 'live-remote',
    title: 'Live in another session',
    tone: 'magenta',
    wave: 'off',
    badge: 'Other session',
    detail: 'Bound to Release notes on Desk Mac. No caption shown here.',
  },
  {
    id: 'daily-work',
    title: 'Daily Work · Active',
    tone: 'yellow',
    wave: 'on',
    badge: 'Daily Work',
    detail: 'Transcribing locally and narrating session progress.',
  },
  {
    id: 'manual-dictation',
    title: 'Manual dictation',
    tone: 'neutral',
    wave: 'off',
    mic: 'recording',
    detail: 'Tap stop to transcribe into the message draft.',
  },
];

function ComposerLiveMatrix({
  scheme,
  largeText = false,
  cases = COMPOSER_LIVE_CASES,
  heading = 'Composer Voice states',
}: {
  scheme: Scheme;
  largeText?: boolean;
  cases?: readonly ComposerCase[];
  heading?: string;
}) {
  const theme = NATIVE_THEMES[scheme];
  const scale = largeText ? 1.35 : 1;
  const scaledText = (size: 'sm' | 'base' | 'lg') =>
    largeText ? { fontSize: theme.fontSize[size] * scale, lineHeight: theme.lineHeight[size] * scale } : undefined;
  return (
    <ScaledFrame scheme={scheme} width={largeText ? 360 : 402} height={largeText ? 780 : 852}>
      <ScrollView contentContainerStyle={composerStyles.scroll}>
        <Text style={[composerStyles.heading, scaledText('lg')]} accessibilityRole="header">
          {heading}
        </Text>
        {cases.map((item) => (
          <View key={item.id} style={composerStyles.card}>
            <View style={composerStyles.row}>
              <Dot tone={item.tone} pulse={item.id === 'live-listening' || item.id === 'live-speaking'} />
              <Text style={[composerStyles.title, scaledText('base')]}>{item.title}</Text>
              {item.badge ? (
                <Badge
                  size="xs"
                  tone={item.tone === 'magenta' ? 'magenta' : item.tone === 'yellow' ? 'yellow' : 'green'}
                >
                  {item.badge}
                </Badge>
              ) : null}
            </View>
            <Text style={[composerStyles.detail, scaledText('sm')]}>{item.detail}</Text>
            {item.caption ? <Text style={[composerStyles.caption, scaledText('sm')]}>{item.caption}</Text> : null}
            <View style={styles.bar}>
              <Text style={[styles.placeholder, scaledText('base')]}>Message Po</Text>
              <VoiceWaveView state={item.wave} />
              {item.wave === 'off' && item.mic ? <VoiceMicView state={item.mic} elapsed={12} /> : null}
            </View>
          </View>
        ))}
      </ScrollView>
    </ScaledFrame>
  );
}

const composerStyles = StyleSheet.create((theme: PoNativeTheme) => {
  const sans = fontOf(theme.fontFamily.sans);
  return {
    scroll: { gap: theme.spacing(3), padding: theme.spacing(4), paddingBottom: theme.spacing(8) },
    heading: {
      fontFamily: sans,
      fontSize: theme.fontSize.lg,
      lineHeight: theme.lineHeight.lg,
      fontWeight: theme.fontWeight.semibold,
      color: theme.colors.hi,
    },
    card: {
      gap: theme.spacing(2),
      padding: theme.spacing(3),
      borderRadius: theme.borderRadius.lg,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: theme.colors['border-soft'],
      backgroundColor: theme.colors.panel,
    },
    row: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
    title: {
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
  };
});

export const ComposerLiveAndDelegationLight = { render: () => <ComposerLiveMatrix scheme="light" /> };
export const ComposerLiveAndDelegationDark = { render: () => <ComposerLiveMatrix scheme="dark" /> };
export const WaveLargeTextLight = { render: () => <ComposerLiveMatrix scheme="light" largeText /> };
export const WaveLargeTextDark = { render: () => <ComposerLiveMatrix scheme="dark" largeText /> };
export const ComposerLivePage2Light = {
  render: () => (
    <ComposerLiveMatrix scheme="light" cases={COMPOSER_LIVE_CASES.slice(-3)} heading="Composer Voice states (2/2)" />
  ),
};
export const ComposerLivePage2Dark = {
  render: () => (
    <ComposerLiveMatrix scheme="dark" cases={COMPOSER_LIVE_CASES.slice(-3)} heading="Composer Voice states (2/2)" />
  ),
};
export const WaveLargeTextPage2Light = {
  render: () => (
    <ComposerLiveMatrix
      scheme="light"
      largeText
      cases={COMPOSER_LIVE_CASES.slice(-3)}
      heading="Composer Voice states · Large text (2/2)"
    />
  ),
};
export const WaveLargeTextPage2Dark = {
  render: () => (
    <ComposerLiveMatrix
      scheme="dark"
      largeText
      cases={COMPOSER_LIVE_CASES.slice(-3)}
      heading="Composer Voice states · Large text (2/2)"
    />
  ),
};
