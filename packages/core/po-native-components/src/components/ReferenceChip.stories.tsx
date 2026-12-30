import type { ReactNode } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import { PoNativeProvider } from './PoNativeProvider';
import { ReferenceChip } from './ReferenceChip';

function PhoneFrame({ children, scheme }: { children: ReactNode; scheme: 'light' | 'dark' }) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  return (
    <PoNativeProvider>
      <View style={{ width: 402, height: 852 }}>{children}</View>
    </PoNativeProvider>
  );
}

const open = () => undefined;

/** A reply and a message the person sent, naming files and a session. `missing.md` is claimed by nothing. */
function Example({ scheme }: { scheme: 'light' | 'dark' }) {
  return (
    <PhoneFrame scheme={scheme}>
      <View style={styles.frame}>
        <Text style={styles.prose}>
          Removed the repeated plugin-catalog scans.{' '}
          <ReferenceChip
            label="session-open-findings.md"
            reference="@artifact:session-open-findings.md"
            onOpen={open}
          />{' '}
          has the read-only telemetry query, live baseline, and rerun instructions. I also verified a fresh pair from{' '}
          <ReferenceChip
            label="catalog-reproduction.tar.gz"
            reference="@artifact:catalog-reproduction.tar.gz"
            onOpen={open}
          />
          .
        </Text>
        <Text style={styles.prose}>
          The brief you saved,{' '}
          <ReferenceChip
            label="quarterly-planning-brief-with-a-long-name.md"
            reference="@space:personal/briefs/quarterly-planning-brief-with-a-long-name.md"
            onOpen={open}
          />
          , and the older shelf copy{' '}
          <ReferenceChip label="notes.md" reference="@artifact:host/notes.md" onOpen={open} /> both open in Personal.
          Ask <ReferenceChip label="Release notes" reference="@session:release" onOpen={open} /> about the branch.
        </Text>
        <Text style={styles.prose}>Nothing claims @artifact:missing.md, so it stays as text.</Text>
        <View style={styles.bubble}>
          <Text style={styles.prose}>
            Can you tighten <ReferenceChip label="plan.md" reference="@artifact:plan.md" onOpen={open} /> before review?
          </Text>
        </View>
      </View>
    </PhoneFrame>
  );
}

const meta = {
  title: 'Native/Components/ReferenceChip',
  component: ReferenceChip,
  tags: ['style-system', 'mockup', 'native'],
};
export default meta;
export const Playground = { render: () => <Example scheme="light" /> };
export const Light = { render: () => <Example scheme="light" /> };
export const Dark = { render: () => <Example scheme="dark" /> };

const styles = StyleSheet.create((theme) => ({
  frame: { flex: 1, gap: theme.spacing(3), padding: theme.spacing(4), backgroundColor: theme.colors.bg },
  prose: { color: theme.colors.text, fontSize: theme.fontSize.lg, lineHeight: theme.lineHeight.lg },
  bubble: {
    alignSelf: 'flex-end',
    maxWidth: '85%',
    padding: theme.spacing(3),
    borderRadius: theme.borderRadius.md,
    backgroundColor: theme.colors.deep,
  },
}));
