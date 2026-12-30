/*
 * Plain CSF objects, as the web stories: style-system parses the file and
 * mounts the exported `render`, so no Storybook runtime is installed.
 */
import { View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { ActivityIcon } from '../icons/icons';
import { CountBadge } from './CountBadge';
import { SectionLabel } from './SectionLabel';

const meta = {
  title: 'Native/Components/CountBadge',
  component: CountBadge,
  tags: ['style-system', 'native'],
};

export default meta;

export const Playground = {
  render: () => (
    <View style={styles.frame}>
      <View style={styles.section}>
        <SectionLabel>counts</SectionLabel>
        <View style={styles.row}>
          {[1, 3, 9, 12].map((count) => (
            <CountBadge key={count} count={count} />
          ))}
        </View>
      </View>
      <View style={styles.section}>
        <SectionLabel>on an icon</SectionLabel>
        <View style={styles.row}>
          <View>
            <ActivityIcon size={22} color="hi" />
            <CountBadge count={2} style={styles.corner} />
          </View>
        </View>
      </View>
    </View>
  ),
};

const styles = StyleSheet.create((theme) => ({
  frame: { flex: 1, gap: theme.spacing(6), padding: theme.spacing(6), backgroundColor: theme.colors.bg },
  section: { gap: theme.spacing(2) },
  row: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(3) },
  corner: { position: 'absolute', top: -6, right: -8, borderColor: theme.colors.bg },
}));
