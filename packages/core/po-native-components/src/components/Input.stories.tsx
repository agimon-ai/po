/*
 * Plain CSF objects, as the web stories: style-system parses the file and
 * mounts the exported `render`, so no Storybook runtime is installed.
 * Section labels match the web story word for word. `Playground` is the story
 * the style-system extension renders by default.
 */
import { View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { Input } from './Input';
import { SectionLabel } from './SectionLabel';

const VARIANTS = ['default', 'bare'] as const;
const SIZES = ['xs', 'sm', 'md', 'lg'] as const;

const meta = {
  title: 'Native/Components/Input',
  component: Input,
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
              <Input variant={variant} size={size} defaultValue={`${variant} ${size}`} style={styles.width} />
            </View>
          ))}
        </View>
      ))}
      <View style={styles.field}>
        <SectionLabel>state placeholder</SectionLabel>
        <Input placeholder="search sessions" style={styles.width} />
      </View>
      <View style={styles.field}>
        <SectionLabel>state invalid</SectionLabel>
        <Input invalid defaultValue="not a path" style={styles.width} />
      </View>
      <View style={styles.field}>
        <SectionLabel>state disabled</SectionLabel>
        <Input disabled defaultValue="locked while the run is live" style={styles.width} />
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
