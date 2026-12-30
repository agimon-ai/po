/*
 * Plain CSF objects, as the web stories: style-system parses the file and
 * mounts the exported `render`, so no Storybook runtime is installed.
 * Section labels match the web story word for word. `Playground` is the story
 * the style-system extension renders by default.
 */
import { CHIP_TONES } from '@agimon-ai/po-theme';
import { View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { Badge } from './Badge';
import { SectionLabel } from './SectionLabel';

const SIZES = ['xs', 'sm', 'md', 'lg'] as const;

const meta = {
  title: 'Native/Components/Badge',
  component: Badge,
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
            {CHIP_TONES.map((tone) => (
              <Badge key={tone} tone={tone} size={size}>
                {tone}
              </Badge>
            ))}
          </View>
        </View>
      ))}
    </View>
  ),
};

const styles = StyleSheet.create((theme) => ({
  frame: { flex: 1, gap: theme.spacing(6), padding: theme.spacing(6), backgroundColor: theme.colors.bg },
  section: { gap: theme.spacing(2) },
  row: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: theme.spacing(2) },
}));
