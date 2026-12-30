import {
  AgentAvatar,
  Badge,
  Dot,
  type DotTone,
  fontOf,
  HostTag,
  List,
  ListRow,
  PoNativeProvider,
} from '@agimon-ai/po-native-components';
import { NATIVE_THEMES } from '@agimon-ai/po-theme';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { type DesignScheme, PhoneFrame } from './designFrame';
import { SessionListScreen, type SessionSummary } from './SessionListScreen';

const noop = () => {};
const SESSIONS: SessionSummary[] = [
  { id: 's1', title: 'Refactor pairing flow', preview: 'Moved the QR parsing into the pairing service.' },
  { id: 's2', title: 'Release notes', preview: 'Drafted the 0.4 changelog for review.' },
  { id: 's3', title: 'Flaky test triage' },
];

export const meta = {
  title: 'Native/Screens/Session list',
  component: SessionListScreen,
  tags: ['style-system', 'mockup', 'native'],
};

export default meta;
export const Playground = {
  render: () => (
    <PoNativeProvider>
      <SessionListScreen sessions={SESSIONS} onOpen={noop} />
    </PoNativeProvider>
  ),
};
export const Empty = {
  render: () => (
    <PoNativeProvider>
      <SessionListScreen sessions={[]} onOpen={noop} />
    </PoNativeProvider>
  ),
};

const ASSISTANT_SESSIONS: SessionSummary[] = [
  {
    id: 'po',
    title: 'Po',
    coordinator: true,
    status: 'Waiting for you',
    awaitingInput: true,
    hostLabel: 'Studio Mac',
  },
  {
    id: 'rowan',
    title: 'Rowan, platform coordinator with a long name that truncates',
    coordinator: true,
    status: 'Running',
    hostLabel: 'Studio Mac',
  },
  {
    id: 'mira',
    title: 'Mira',
    role: 'Director of Sales',
    assistant: true,
    status: 'Idle',
    hostLabel: 'Studio Mac',
  },
  {
    id: 'noor',
    title: 'Noor Alexandria Montgomery',
    role: 'Director of International Enterprise Sales and Customer Success',
    assistant: true,
    status: 'Idle',
    hostLabel: 'Studio Mac',
  },
  { id: 'build', title: 'Build checks', assistant: true, status: 'Idle', hostLabel: 'Studio Mac' },
  { id: 'docs', title: 'Docs writer', assistant: true, dormant: true, hostLabel: 'Travel Mac' },
  { id: 'chat', title: 'Refactor pairing flow', status: 'Done', hostLabel: 'Studio Mac' },
  { id: 'notes', title: 'Release notes', status: 'Done', hostLabel: 'Travel Mac' },
];
const hostsProp = { count: 2, onOpen: noop, onAdd: noop };
const cues = (scheme: DesignScheme) => ({
  render: () => (
    <PhoneFrame scheme={scheme} width={390} height={844}>
      <SessionListScreen sessions={ASSISTANT_SESSIONS} onOpen={noop} hosts={hostsProp} />
    </PhoneFrame>
  ),
});
export const AssistantCuesLight = cues('light');
export const AssistantCuesDark = cues('dark');
const phoneRows = Array.from({ length: 10 }, (_, i) => ({
  id: 'check-' + i,
  title: 'Release check ' + (i + 1),
  hostLabel: 'Studio Mac',
}));
function PhoneList({ scheme }: { scheme: DesignScheme }) {
  return (
    <PhoneFrame scheme={scheme}>
      <SessionListScreen sessions={phoneRows} onOpen={noop} />
    </PhoneFrame>
  );
}
export const PhoneHintsHidden = { tags: ['mockup'], render: () => <PhoneList scheme="light" /> };
export const PhoneHintsHiddenDark = { tags: ['mockup'], render: () => <PhoneList scheme="dark" /> };

/* Step 2 target mockups: independent session-row Voice presence without altering agent running/status priority. */

type VoicePresenceBadge = {
  label: string;
  tone: DotTone;
  pulse?: boolean;
};

interface VoiceRowFixture {
  id: string;
  title: string;
  status: string;
  statusTone: 'neutral' | 'running' | 'ask' | 'error';
  hostLabel: string;
  voicePresence?: VoicePresenceBadge;
}

const VOICE_ROWS: readonly VoiceRowFixture[] = [
  {
    id: 'idle-live',
    title: 'Release notes',
    status: 'Ready when you are',
    statusTone: 'neutral',
    hostLabel: 'Studio Mac',
    voicePresence: { label: 'Live', tone: 'green', pulse: true },
  },
  {
    id: 'running-live',
    title: 'Voice handoff tests',
    status: 'Running',
    statusTone: 'running',
    hostLabel: 'Studio Mac',
    voicePresence: { label: 'Live · Muted', tone: 'muted' },
  },
  {
    id: 'approval-daily',
    title: 'Deploy checklist',
    status: 'Approval needed',
    statusTone: 'ask',
    hostLabel: 'Travel Mac',
    voicePresence: { label: 'Daily Work', tone: 'yellow' },
  },
  {
    id: 'connecting-live',
    title: 'Launch review',
    status: 'Paused',
    statusTone: 'neutral',
    hostLabel: 'Studio Mac',
    voicePresence: { label: 'Live · Connecting', tone: 'yellow' },
  },
  {
    id: 'failed-quiet',
    title: 'Nightly build triage',
    status: 'Failed',
    statusTone: 'error',
    hostLabel: 'Travel Mac',
  },
];

function VoicePresenceList({
  scheme,
  width = 390,
  height = 844,
  fontScale,
}: {
  scheme: DesignScheme;
  width?: number;
  height?: number;
  fontScale?: number;
}) {
  const scale = fontScale ?? 1;
  const theme = NATIVE_THEMES[scheme];
  const scaled = (size: '2xs' | 'sm' | 'xl') =>
    scale !== 1 ? { fontSize: theme.fontSize[size] * scale, lineHeight: theme.lineHeight[size] * scale } : undefined;
  return (
    <PhoneFrame scheme={scheme} width={width} height={height}>
      <View style={voiceRowStyles.screen}>
        <Text style={[voiceRowStyles.heading, scaled('xl')]} accessibilityRole="header">
          Sessions
        </Text>
        <List
          data={VOICE_ROWS}
          keyExtractor={(row) => row.id}
          renderItem={(row) => (
            <ListRow
              key={row.id}
              title={row.title}
              leading={<AgentAvatar name={row.title} seed={row.id} />}
              onPress={noop}
              trailing={
                row.voicePresence ? (
                  <Badge
                    size="xs"
                    tone={
                      row.voicePresence.tone === 'green'
                        ? 'green'
                        : row.voicePresence.tone === 'yellow'
                          ? 'yellow'
                          : 'neutral'
                    }
                  >
                    <View style={voiceRowStyles.voiceChip}>
                      <Dot tone={row.voicePresence.tone} size="xs" pulse={row.voicePresence.pulse} />
                      <Text style={[voiceRowStyles.voiceLabel, scaled('2xs')]}>{row.voicePresence.label}</Text>
                    </View>
                  </Badge>
                ) : undefined
              }
              description={
                <View style={voiceRowStyles.details}>
                  <Text
                    style={[
                      voiceRowStyles.meta,
                      scaled('sm'),
                      row.statusTone === 'running' && voiceRowStyles.running,
                      row.statusTone === 'ask' && voiceRowStyles.ask,
                      row.statusTone === 'error' && voiceRowStyles.error,
                    ]}
                  >
                    {row.status}
                  </Text>
                  <HostTag label={row.hostLabel} />
                </View>
              }
            />
          )}
        />
      </View>
    </PhoneFrame>
  );
}

const voiceRowStyles = StyleSheet.create((theme) => {
  const sans = fontOf(theme.fontFamily.sans);
  return {
    screen: { flex: 1, backgroundColor: theme.colors.bg, padding: theme.spacing(4), gap: theme.spacing(3) },
    heading: {
      fontFamily: sans,
      fontSize: theme.fontSize.xl,
      lineHeight: theme.lineHeight.xl,
      fontWeight: theme.fontWeight.semibold,
      color: theme.colors.hi,
    },
    details: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: theme.spacing(2) },
    meta: { fontFamily: sans, fontSize: theme.fontSize.sm, lineHeight: theme.lineHeight.sm, color: theme.colors.dim },
    running: { color: theme.colors.yellow },
    ask: { color: theme.colors.magenta },
    error: { color: theme.colors.red },
    voiceChip: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(1) },
    voiceLabel: {
      fontFamily: sans,
      fontSize: theme.fontSize['2xs'],
      lineHeight: theme.lineHeight['2xs'],
      color: theme.colors.hi,
    },
  };
});

export const VoicePresenceLight = {
  tags: ['mockup'],
  render: () => <VoicePresenceList scheme="light" />,
};
export const VoicePresenceDark = {
  tags: ['mockup'],
  render: () => <VoicePresenceList scheme="dark" />,
};
export const VoicePresenceNarrowLight = {
  tags: ['mockup'],
  render: () => <VoicePresenceList scheme="light" width={360} height={780} />,
};
export const VoicePresenceLargeTextDark = {
  tags: ['mockup'],
  render: () => <VoicePresenceList scheme="dark" width={360} height={780} fontScale={1.35} />,
};
