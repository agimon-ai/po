/*
 * Plain CSF objects, as the web stories: style-system parses the file and
 * mounts the exported `render`, so no Storybook runtime is installed.
 * SegmentedControl is native only (the web uses a Select for task status), so
 * its sections are its own. Story renders run on react-native-web and show
 * the library's drawn fallback, not the iOS control. `Playground` is the
 * story the style-system extension renders by default.
 */
import { useState } from 'react';
import { View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { SectionLabel } from './SectionLabel';
import { SegmentedControl } from './SegmentedControl';

const meta = {
  title: 'Native/Components/SegmentedControl',
  component: SegmentedControl,
  tags: ['style-system', 'mockup', 'native'],
};

export default meta;

const STATUS_OPTIONS = [
  { value: 'pending', label: 'Pending' },
  { value: 'in_progress', label: 'In progress' },
  { value: 'completed', label: 'Done' },
];

function TaskStatus() {
  const [value, setValue] = useState('in_progress');
  return (
    <SegmentedControl accessibilityLabel="Status" options={STATUS_OPTIONS} value={value} onValueChange={setValue} />
  );
}

export const Playground = {
  render: () => (
    <View style={styles.frame}>
      <View style={styles.section}>
        <SectionLabel>task status</SectionLabel>
        <TaskStatus />
      </View>
      <View style={styles.section}>
        <SectionLabel>two options</SectionLabel>
        <SegmentedControl
          options={[
            { value: 'output', label: 'Output' },
            { value: 'diff', label: 'Diff' },
          ]}
          value="diff"
          onValueChange={() => undefined}
        />
      </View>
      <View style={styles.section}>
        <SectionLabel>disabled</SectionLabel>
        <SegmentedControl options={STATUS_OPTIONS} value="completed" onValueChange={() => undefined} disabled />
      </View>
    </View>
  ),
};

const styles = StyleSheet.create((theme) => ({
  frame: { flex: 1, gap: theme.spacing(6), padding: theme.spacing(6), backgroundColor: theme.colors.bg },
  section: { gap: theme.spacing(2) },
}));
