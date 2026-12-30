/*
 * Plain CSF objects, as the web stories: style-system parses the file and
 * mounts the exported `render`, so no Storybook runtime is installed.
 * Section labels match the web story word for word. `Playground` is the story
 * the style-system extension renders by default.
 */
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { SectionLabel } from './SectionLabel';

const HEADINGS = ['sessions', 'activity', 'modes'] as const;

const meta = {
  title: 'Native/Components/SectionLabel',
  component: SectionLabel,
  tags: ['style-system', 'mockup', 'native'],
};

export default meta;

export const Playground = {
  render: () => (
    <View style={styles.frame}>
      <View style={styles.section}>
        <SectionLabel>default</SectionLabel>
        <View style={styles.row}>
          {HEADINGS.map((heading) => (
            <SectionLabel key={heading}>{heading}</SectionLabel>
          ))}
        </View>
      </View>
      <View style={styles.section}>
        <SectionLabel>heading a section</SectionLabel>
        <View style={styles.stack}>
          <SectionLabel>sessions</SectionLabel>
          <Text style={styles.meta}>3 running, 1 idle</Text>
        </View>
      </View>
    </View>
  ),
};

const styles = StyleSheet.create((theme) => ({
  frame: { flex: 1, gap: theme.spacing(6), padding: theme.spacing(6), backgroundColor: theme.colors.bg },
  section: { gap: theme.spacing(2) },
  row: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: theme.spacing(6) },
  stack: { gap: theme.spacing(1.5) },
  meta: { color: theme.colors.faint, fontSize: theme.fontSize.xs, lineHeight: theme.lineHeight.xs },
}));
