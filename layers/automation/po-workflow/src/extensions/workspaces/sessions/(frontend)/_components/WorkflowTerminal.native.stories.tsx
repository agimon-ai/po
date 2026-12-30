import { Button, Dot, PoNativeProvider, StatusBadge, fontOf } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { ScrollView, Text, View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

interface NativeTerminalState {
  id: string;
  stepTitle: string;
  dot: 'yellow' | 'green' | 'red' | 'muted';
  badgeTone: 'running' | 'ok' | 'error' | 'neutral';
  badgeLabel: string;
  actionLabel?: string;
  lines: string[];
  errorMessage?: string;
}

const STATES: NativeTerminalState[] = [
  {
    id: 'connecting',
    stepTitle: 'build > pnpm build',
    dot: 'yellow',
    badgeTone: 'running',
    badgeLabel: 'Connecting',
    lines: ['Attaching to runner pane %7...'],
  },
  {
    id: 'viewing',
    stepTitle: 'build > pnpm build',
    dot: 'green',
    badgeTone: 'neutral',
    badgeLabel: 'Viewing',
    actionLabel: 'Take control',
    lines: ['> @agimon-ai/po-workflow@0.4.0 build', '> tsup src/index.ts', 'ESM Build start...'],
  },
  {
    id: 'control',
    stepTitle: 'publish > npm publish',
    dot: 'green',
    badgeTone: 'ok',
    badgeLabel: 'In control',
    actionLabel: 'Release control',
    lines: ['npm notice Publishing @agimon-ai/po-workflow@0.4.0', 'Enter one-time password: _'],
  },
  {
    id: 'error',
    stepTitle: 'test > pnpm test',
    dot: 'red',
    badgeTone: 'error',
    badgeLabel: 'Disconnected',
    actionLabel: 'Retry',
    lines: [],
    errorMessage: 'Terminal connection lost. Retry to reattach to the runner.',
  },
];

function NativeTerminalGallery({ scheme = 'light' }: { scheme?: 'light' | 'dark' }) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  return (
    <PoNativeProvider>
      <ScrollView style={styles.phone} contentContainerStyle={styles.content}>
        {STATES.map((state) => (
          <View key={state.id} style={styles.card}>
            <View style={styles.header}>
              <Dot tone={state.dot} />
              <Text style={styles.title} numberOfLines={1}>
                {state.stepTitle}
              </Text>
              <StatusBadge tone={state.badgeTone}>{state.badgeLabel}</StatusBadge>
            </View>
            {state.errorMessage ? (
              <View style={styles.errorBox}>
                <Text style={styles.errorText}>{state.errorMessage}</Text>
                {state.actionLabel ? (
                  <Button variant="outline" onPress={() => undefined}>
                    {state.actionLabel}
                  </Button>
                ) : null}
              </View>
            ) : (
              <View style={styles.terminal}>
                {state.lines.map((line) => (
                  <Text key={line} style={styles.mono}>
                    {line}
                  </Text>
                ))}
              </View>
            )}
            {!state.errorMessage && state.actionLabel ? (
              <View style={styles.footer}>
                <Button variant="outline" onPress={() => undefined}>
                  {state.actionLabel}
                </Button>
              </View>
            ) : null}
          </View>
        ))}
      </ScrollView>
    </PoNativeProvider>
  );
}

const meta = {
  title: 'Workflow/Terminal (native)',
  component: NativeTerminalGallery,
  tags: ['style-system', 'mockup', 'native'],
};
export default meta;

export const Playground = { render: () => <NativeTerminalGallery scheme="light" /> };
export const Dark = { render: () => <NativeTerminalGallery scheme="dark" /> };

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  phone: { height: 852, width: '100%', backgroundColor: theme.colors.bg },
  content: { padding: theme.spacing(4), gap: theme.spacing(3) },
  card: {
    borderRadius: theme.borderRadius.md,
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.panel,
    overflow: 'hidden',
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(2),
    padding: theme.spacing(3),
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: theme.colors.border,
  },
  title: {
    flex: 1,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.hi,
  },
  terminal: {
    padding: theme.spacing(3),
    gap: theme.spacing(1),
    backgroundColor: theme.colors.deep,
  },
  mono: {
    fontFamily: fontOf(theme.fontFamily.mono),
    fontSize: theme.fontSize.xs,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.text,
  },
  footer: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    padding: theme.spacing(2),
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: theme.colors.border,
  },
  errorBox: {
    padding: theme.spacing(3),
    gap: theme.spacing(2),
  },
  errorText: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    color: theme.colors.red,
  },
}));
