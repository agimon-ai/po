/*
 * Plain CSF objects, as the web stories: style-system parses the file and
 * mounts the exported `render`, so no Storybook runtime is installed.
 * Section labels match the web story word for word. `Playground` is the story
 * the style-system extension renders by default.
 */
import { STATUS_TONES } from '@agimon-ai/po-theme';
import { View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { SectionLabel } from './SectionLabel';
import { STATUS_EDGE, StatusBadge } from './StatusBadge';

const SIZES = ['xs', 'sm', 'md', 'lg'] as const;

const meta = {
  title: 'Native/Components/StatusBadge',
  component: StatusBadge,
  tags: ['style-system', 'mockup', 'native'],
};

export default meta;

export const Playground = {
  render: () => (
    <View style={styles.frame}>
      {SIZES.map((size) => (
        <View key={size} style={styles.section}>
          <SectionLabel>size {size}</SectionLabel>
          <View style={styles.row}>
            {STATUS_TONES.map((tone) => (
              <StatusBadge key={tone} tone={tone} size={size}>
                {tone}
              </StatusBadge>
            ))}
          </View>
        </View>
      ))}
      <View style={styles.section}>
        <SectionLabel>status edge</SectionLabel>
        <View style={styles.row}>
          {STATUS_TONES.map((tone) => (
            <View key={tone} style={[styles.edge, styles.edgeColor(STATUS_EDGE[tone])]}>
              <StatusBadge tone={tone} size="xs">
                {tone}
              </StatusBadge>
            </View>
          ))}
        </View>
      </View>
    </View>
  ),
};

const styles = StyleSheet.create((theme) => ({
  frame: { flex: 1, gap: theme.spacing(6), padding: theme.spacing(6), backgroundColor: theme.colors.bg },
  section: { gap: theme.spacing(2) },
  row: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: theme.spacing(2) },
  edge: {
    borderWidth: 1,
    borderRadius: theme.borderRadius.md,
    padding: theme.spacing(2),
    backgroundColor: theme.colors.panel,
  },
  edgeColor: (token: keyof typeof theme.colors) => ({ borderColor: theme.colors[token] }),
}));
