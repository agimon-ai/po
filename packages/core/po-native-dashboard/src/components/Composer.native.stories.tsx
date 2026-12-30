import { Button, fontOf, PoNativeProvider } from '@agimon-ai/po-native-components';
import type { ReactNode } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import { PromptFrame } from '../screens/SessionScreen';
import { Composer } from './Composer';

export const meta = { title: 'Native/Session/Composer', tags: ['style-system', 'mockup', 'native'] };
export default meta;

const noop = () => undefined;

/** A 390pt phone dock, so the composer wraps the way it does on the phone. */
function Dock({ scheme, children }: { scheme: 'light' | 'dark'; children: ReactNode }) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  return (
    <PoNativeProvider>
      <View style={styles.screen}>{children}</View>
    </PoNativeProvider>
  );
}

function Target({
  scheme = 'light',
  quiet = false,
  running = false,
  draft = '',
}: {
  scheme?: 'light' | 'dark';
  quiet?: boolean;
  running?: boolean;
  draft?: string;
}) {
  return (
    <Dock scheme={scheme}>
      <Composer
        onSend={noop}
        initialText={draft}
        quiet={quiet}
        running={running}
        onAbort={noop}
        preset="copilot"
        onOpenOptions={noop}
      />
    </Dock>
  );
}

/** A question in the shared prompt frame, in the composer's place. */
function Question({ scheme }: { scheme: 'light' | 'dark' }) {
  return (
    <Dock scheme={scheme}>
      <PromptFrame>
        <View style={styles.prompt}>
          <Text style={styles.title}>Which layout should be reviewed first?</Text>
          <Text style={styles.message}>The agent is waiting for your answer.</Text>
          <Button variant="outline" size="md" onPress={noop}>
            Desktop workspace
          </Button>
          <Button variant="outline" size="md" onPress={noop}>
            Mobile workspace
          </Button>
          <Button variant="ghost" size="sm" onPress={noop}>
            Cancel
          </Button>
        </View>
      </PromptFrame>
    </Dock>
  );
}

const DRAFT = 'Review the component styling and add the missing stories.';
export const Playground = { render: () => <Target draft={DRAFT} /> };
export const Dark = { render: () => <Target scheme="dark" draft={DRAFT} /> };
export const Quiet = { render: () => <Target quiet draft={DRAFT} /> };
export const QuietDark = { render: () => <Target scheme="dark" quiet draft={DRAFT} /> };
/** Send steers the run and Abort stops it. */
export const QuietRunning = { render: () => <Target quiet running /> };
export const QuietRunningDark = { render: () => <Target scheme="dark" quiet running /> };
export const QuestionPrompt = { render: () => <Question scheme="light" /> };
export const QuestionPromptDark = { render: () => <Question scheme="dark" /> };

const styles = StyleSheet.create((theme) => {
  const sans = fontOf(theme.fontFamily.sans);
  return {
    screen: {
      width: 390,
      minHeight: 420,
      justifyContent: 'flex-end',
      paddingHorizontal: theme.spacing(3),
      paddingVertical: theme.spacing(3),
      backgroundColor: theme.colors.bg,
    },
    prompt: { gap: theme.spacing(2), padding: theme.spacing(4) },
    title: {
      fontFamily: sans,
      fontSize: theme.fontSize.base,
      lineHeight: theme.lineHeight.base,
      fontWeight: theme.fontWeight.semibold,
      color: theme.colors.hi,
    },
    message: {
      fontFamily: sans,
      fontSize: theme.fontSize.sm,
      lineHeight: theme.lineHeight.sm,
      color: theme.colors.dim,
    },
  };
});
