/*
 * Plain CSF objects, as the web stories. Story renders run on react-native-web, so the thumb is the
 * browser's drawn fallback, not the iOS switch. `Playground` is the story style-system renders by default.
 */
import { useState } from 'react';
import { View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { SectionLabel } from './SectionLabel';
import { Switch } from './Switch';

const meta = {
  title: 'Native/Components/Switch',
  component: Switch,
  tags: ['style-system', 'mockup', 'native'],
};

export default meta;

function Toggle({ initial }: { initial: boolean }) {
  const [value, setValue] = useState(initial);
  return <Switch accessibilityLabel="Resize large images" value={value} onValueChange={setValue} />;
}

export const Playground = {
  render: () => (
    <View style={styles.frame}>
      <View style={styles.section}>
        <SectionLabel>on</SectionLabel>
        <Toggle initial />
      </View>
      <View style={styles.section}>
        <SectionLabel>off</SectionLabel>
        <Toggle initial={false} />
      </View>
      <View style={styles.section}>
        <SectionLabel>disabled</SectionLabel>
        <Switch value onValueChange={() => undefined} disabled />
      </View>
    </View>
  ),
};

const styles = StyleSheet.create((theme) => ({
  frame: { flex: 1, gap: theme.spacing(6), padding: theme.spacing(6), backgroundColor: theme.colors.bg },
  section: { gap: theme.spacing(2), alignItems: 'flex-start' },
}));
