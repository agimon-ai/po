/*
 * Plain CSF objects, as the web stories: style-system parses the file and
 * mounts the exported `render`, so no Storybook runtime is installed.
 * Section labels match the web story word for word. `Playground` is the story
 * the style-system extension renders by default.
 */
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { SectionLabel } from './SectionLabel';
import { Spinner } from './Spinner';

const meta = {
  title: 'Native/Components/Spinner',
  component: Spinner,
  tags: ['style-system', 'mockup', 'native'],
};

export default meta;

export const Playground = {
  render: () => (
    <View style={styles.frame}>
      <View style={styles.section}>
        <SectionLabel>size</SectionLabel>
        <View style={styles.row}>
          <Spinner size="small" />
          <Spinner size="large" />
        </View>
      </View>
      <View style={styles.section}>
        <SectionLabel>announced</SectionLabel>
        <View style={styles.row}>
          <Spinner label="Loading providers" />
          <Text style={styles.caption}>loading providers</Text>
        </View>
      </View>
      <View style={styles.section}>
        <SectionLabel>colour</SectionLabel>
        <View style={styles.row}>
          <Spinner color="green" />
          <Spinner color="magenta" />
          <Spinner color="faint" />
        </View>
      </View>
    </View>
  ),
};

const styles = StyleSheet.create((theme) => ({
  frame: { flex: 1, gap: theme.spacing(6), padding: theme.spacing(6), backgroundColor: theme.colors.bg },
  section: { gap: theme.spacing(2) },
  row: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: theme.spacing(4) },
  caption: { color: theme.colors.text, fontSize: theme.fontSize.sm, lineHeight: theme.lineHeight.sm },
}));
