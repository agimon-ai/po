import { Button, fontOf } from '@agimon-ai/po-native-components';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { PhoneFrame, type DesignScheme } from '../../screens/designFrame';

function Target({ kind, scheme = 'light' }: { kind: 'story' | 'file' | 'terminal' | 'media'; scheme?: DesignScheme }) {
  const title = { story: 'Button / Primary', file: 'release-notes.html', terminal: 'pnpm dev', media: 'release.pdf' }[
    kind
  ];
  return (
    <PhoneFrame scheme={scheme}>
      <View style={styles.screen}>
        <View style={styles.header}>
          <Text style={styles.title}>{title}</Text>
          <Text style={styles.meta}>rail redesign</Text>
        </View>
        <View style={styles.content}>
          {kind === 'terminal' ? (
            <View style={styles.terminal}>
              <Text style={styles.literal}>
                $ pnpm dev{'\n\n'}VITE ready in 241 ms{'\n\n'}Local: localhost:5173{'\n\n'}Watching for changes…
              </Text>
            </View>
          ) : kind === 'media' ? (
            <View style={styles.document}>
              <Text style={styles.title}>Release notes</Text>
              <Text style={styles.body}>Po handles it.</Text>
              <Text style={styles.body}>A calmer workspace, with your work and preferences together.</Text>
              <Text style={styles.meta}>1 / 2</Text>
            </View>
          ) : (
            <View style={styles.document}>
              <Text style={styles.title}>{kind === 'story' ? 'One clear next step' : 'Release notes'}</Text>
              <Text style={styles.body}>
                {kind === 'story'
                  ? 'A self-contained preview of the primary action.'
                  : 'Your work stays in one place. Open Activity to see what Po is handling.'}
              </Text>
              {kind === 'story' ? <Button variant="primary">Continue</Button> : null}
            </View>
          )}
        </View>
        {kind === 'story' ? (
          <View style={styles.footer}>
            <Button variant="outline">Capture preview</Button>
          </View>
        ) : null}
      </View>
    </PhoneFrame>
  );
}

const meta = {
  title: 'Native/Design/Rich Activity details',
  component: Target,
  tags: ['style-system', 'mockup', 'native'],
};
export default meta;
export const Playground = { render: () => <Target kind="story" /> };
export const StoryDark = { render: () => <Target kind="story" scheme="dark" /> };
export const File = { render: () => <Target kind="file" /> };
export const Terminal = { render: () => <Target kind="terminal" /> };
export const TerminalDark = { render: () => <Target kind="terminal" scheme="dark" /> };
export const Media = { render: () => <Target kind="media" /> };

const styles = StyleSheet.create((theme) => ({
  screen: { flex: 1, backgroundColor: theme.colors.bg },
  header: {
    padding: theme.spacing(4),
    paddingTop: theme.spacing(8),
    gap: theme.spacing(1),
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: theme.colors.border,
  },
  title: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.lg,
    lineHeight: theme.lineHeight.lg,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.hi,
  },
  meta: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.dim,
  },
  body: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.lg,
    lineHeight: theme.lineHeightRelaxed.lg,
    color: theme.colors.text,
  },
  literal: {
    fontFamily: fontOf(theme.fontFamily.mono),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeightRelaxed.sm,
    color: theme.colors.text,
  },
  content: { flex: 1, padding: theme.spacing(4) },
  document: {
    padding: theme.spacing(5),
    gap: theme.spacing(4),
    backgroundColor: theme.colors.panel,
    borderRadius: theme.borderRadius.lg,
  },
  terminal: {
    flex: 1,
    padding: theme.spacing(3),
    backgroundColor: theme.colors.deep,
    borderRadius: theme.borderRadius.md,
  },
  footer: { padding: theme.spacing(4), paddingBottom: theme.spacing(8) },
}));
