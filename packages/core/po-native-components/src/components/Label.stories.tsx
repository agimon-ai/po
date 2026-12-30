/*
 * Plain CSF objects, as the web stories: style-system parses the file and
 * mounts the exported `render`, so no Storybook runtime is installed.
 * Section labels match the web story word for word. `Playground` is the story
 * the style-system extension renders by default.
 */
import { View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { Input } from './Input';
import { Label } from './Label';
import { SectionLabel } from './SectionLabel';

const meta = {
  title: 'Native/Components/Label',
  component: Label,
  tags: ['style-system', 'mockup', 'native'],
};

export default meta;

export const Playground = {
  render: () => (
    <View style={styles.frame}>
      <View style={styles.section}>
        <SectionLabel>default</SectionLabel>
        <Label nativeID="story-label-name">Session name</Label>
      </View>
      <View style={styles.section}>
        <SectionLabel>wrapping a control</SectionLabel>
        <View style={styles.field}>
          <Label nativeID="story-label-host">Host name</Label>
          <Input accessibilityLabelledBy="story-label-host" defaultValue="studio-mac" style={styles.width} />
        </View>
      </View>
      <View style={styles.section}>
        <SectionLabel>disabled control</SectionLabel>
        <View style={styles.field}>
          <Label nativeID="story-label-disabled" disabled>
            Notify on finish
          </Label>
          <Input accessibilityLabelledBy="story-label-disabled" disabled defaultValue="off" style={styles.width} />
        </View>
      </View>
    </View>
  ),
};

const styles = StyleSheet.create((theme) => ({
  frame: { flex: 1, gap: theme.spacing(6), padding: theme.spacing(6), backgroundColor: theme.colors.bg },
  section: { gap: theme.spacing(2) },
  field: { gap: theme.spacing(1.5) },
  width: { width: theme.spacing(64) },
}));
