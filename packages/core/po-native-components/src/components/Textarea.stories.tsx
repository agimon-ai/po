/*
 * Plain CSF objects, as the web stories: style-system parses the file and
 * mounts the exported `render`, so no Storybook runtime is installed.
 * Section labels match the web story word for word. `Playground` is the story
 * the style-system extension renders by default.
 */
import { View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { SectionLabel } from './SectionLabel';
import { Textarea } from './Textarea';

const VARIANTS = ['default', 'bare'] as const;
const SIZES = ['xs', 'sm', 'md', 'lg'] as const;

const meta = {
  title: 'Native/Components/Textarea',
  component: Textarea,
  tags: ['style-system', 'mockup', 'native'],
};

export default meta;

export const Playground = {
  render: () => (
    <View style={styles.frame}>
      {VARIANTS.map((variant) => (
        <View key={variant} style={styles.group}>
          <SectionLabel>variant {variant}</SectionLabel>
          {SIZES.map((size) => (
            <View key={size} style={styles.field}>
              <SectionLabel>size {size}</SectionLabel>
              <Textarea
                variant={variant}
                size={size}
                rows={2}
                defaultValue={`${variant} ${size}\nsecond line`}
                style={styles.width}
              />
            </View>
          ))}
        </View>
      ))}
      <View style={styles.field}>
        <SectionLabel>state placeholder</SectionLabel>
        <Textarea rows={2} placeholder="ask for something" style={styles.width} />
      </View>
      <View style={styles.field}>
        <SectionLabel>state invalid</SectionLabel>
        <Textarea rows={2} invalid defaultValue="the prompt is empty" style={styles.width} />
      </View>
      <View style={styles.field}>
        <SectionLabel>state disabled</SectionLabel>
        <Textarea rows={2} disabled defaultValue="locked while the run is live" style={styles.width} />
      </View>
    </View>
  ),
};

const styles = StyleSheet.create((theme) => ({
  frame: { flex: 1, gap: theme.spacing(6), padding: theme.spacing(6), backgroundColor: theme.colors.bg },
  group: { gap: theme.spacing(3) },
  field: { gap: theme.spacing(1) },
  width: { width: theme.spacing(64) },
}));
