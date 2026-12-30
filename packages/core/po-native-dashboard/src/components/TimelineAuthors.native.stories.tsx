import { PoNativeProvider } from '@agimon-ai/po-native-components';
import { View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import { nativeContinuations } from './senderRuns';
import { TimelineItem, type TimelineEntry } from './TimelineItem';

export const meta = { title: 'Native/Design/Timeline authors', tags: ['style-system', 'mockup', 'native'] };
export { meta as default };
const entries: TimelineEntry[] = [
  { id: 'owner', role: 'user', text: 'Please review this layout.', author: { name: 'Ada Lee', initials: 'AL' } },
  {
    id: 'member',
    role: 'user',
    text: 'I will check the narrow screen.',
    author: { name: 'Morgan Chen', initials: 'MC' },
  },
  { id: 'legacy', role: 'user', text: 'An older message without a recorded sender.' },
  {
    id: 'photo',
    role: 'user',
    text: '',
    author: { name: 'Ada Lee', initials: 'AL' },
    images: [
      {
        mimeType: 'image/png',
        data: 'iVBORw0KGgoAAAANSUhEUgAAAKAAAABkCAAAAAAk3WRTAAAAiUlEQVR4nO3UsQ2AMBAEQfefUQ5F0AslEGERgeCt52XNxhdMdG0vXvsb8BRgNMBogNE6cL3tXC1pAQICAgICAgICAs4IzA8QEBAQcC7gNiRAQEBAQEDAr8D8AAEBAWsBxxz1mzMHBAQEBAQEvALzAwQEBAQEBAQEBAQEBATMAFYNMBpgNMBo5YEHnj+Y2UkcIwEAAAAASUVORK5CYII=',
      },
    ],
  },
];
const at = Date.UTC(2026, 0, 1, 9, 0);
/** A sender run, a peer intercom message and a reply naming an artifact, as the cockpit groups them. */
const grouped: TimelineEntry[] = [
  { id: 'g1', role: 'user', text: 'Can you check @artifact:reports/q1.pdf?', timestamp: at, turnId: 't1' },
  { id: 'g2', role: 'user', text: 'And the summary page too.', timestamp: at + 30_000, turnId: 't1' },
  {
    id: 'g3',
    role: 'intercom',
    text: 'The report build finished on my side.',
    author: { name: 'Faris', initials: 'FA' },
    senderRole: 'po-developer',
    recipientName: 'Po',
    intent: 'send',
    timestamp: at + 60_000,
    turnId: 't1',
  },
  {
    id: 'g4',
    role: 'assistant',
    text: 'Both look right. The figures are in @artifact:reports/q1-summary.md.',
    timestamp: at + 90_000,
    turnId: 't1',
  },
  {
    id: 'g5',
    role: 'assistant',
    text: 'One chart label is cropped; I noted it.',
    timestamp: at + 95_000,
    turnId: 't1',
  },
];
function Grouped({ dark = false }: { dark?: boolean }) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(dark ? 'dark' : 'light');
  const continued = nativeContinuations(grouped);
  return (
    <PoNativeProvider>
      <View style={styles.screen}>
        {grouped.map((entry) => (
          <TimelineItem key={entry.id} entry={entry} continuation={continued.has(entry.id)} />
        ))}
      </View>
    </PoNativeProvider>
  );
}
function Target({ dark = false }: { dark?: boolean }) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(dark ? 'dark' : 'light');
  return (
    <PoNativeProvider>
      <View style={styles.screen}>
        {entries.map((entry) => (
          <TimelineItem key={entry.id} entry={entry} />
        ))}
      </View>
    </PoNativeProvider>
  );
}
const styles = StyleSheet.create((theme) => ({
  screen: {
    width: 390,
    minHeight: 844,
    backgroundColor: theme.colors.bg,
    padding: theme.spacing(4),
    gap: theme.spacing(4),
  },
  narrowScreen: { width: 320 },
}));
export const Playground = { render: () => <Target /> };
export const Dark = { render: () => <Target dark /> };
export const WakeInitiative = {
  render: () => (
    <PoNativeProvider>
      <View style={styles.screen}>
        <TimelineItem
          entry={{
            id: 'cue',
            role: 'initiative',
            slot: 'routine',
            text: 'The overnight build finished. I’ll check the results before your review.',
            timestamp: at,
          }}
        />
        <TimelineItem
          continuation
          entry={{
            id: 'result',
            role: 'assistant',
            text: 'All 42 checks passed. The report is ready.',
            timestamp: at + 60_000,
          }}
        />
      </View>
    </PoNativeProvider>
  ),
};
function WakeState({
  entry,
  dark = false,
  narrow = false,
}: {
  entry: TimelineEntry;
  dark?: boolean;
  narrow?: boolean;
}) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(dark ? 'dark' : 'light');
  return (
    <PoNativeProvider>
      <View style={[styles.screen, narrow && styles.narrowScreen]}>
        <TimelineItem entry={entry} />
      </View>
    </PoNativeProvider>
  );
}
export const WakeInitiativeFallback = {
  render: () => <WakeState entry={{ id: 'cue-empty', role: 'initiative', slot: 'self', text: '', timestamp: at }} />,
};
export const WakeInitiativePlainText = {
  render: () => (
    <WakeState
      entry={{
        id: 'cue-plain',
        role: 'initiative',
        slot: 'reminder',
        text: '<script>alert(1)</script> **not bold** [link](https://example.com) The scheduled review is ready whenever you want to glance at the summary and confirm the next steps for the release.',
        timestamp: at,
      }}
    />
  ),
};
export const WakeInitiativeDark = {
  render: () => (
    <WakeState
      dark
      entry={{
        id: 'cue-dark',
        role: 'initiative',
        slot: 'routine',
        text: 'The overnight build finished. I’ll check the results before your review.',
        timestamp: at,
      }}
    />
  ),
};
export const WakeInitiativeNarrow = {
  render: () => (
    <WakeState
      narrow
      entry={{
        id: 'cue-narrow',
        role: 'initiative',
        slot: 'reminder',
        text: 'The scheduled review is ready whenever you want to glance at the summary.',
        timestamp: at,
      }}
    />
  ),
};
export const GroupedLight = { render: () => <Grouped /> };
export const GroupedDark = { render: () => <Grouped dark /> };
