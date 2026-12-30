/*
 * Plain CSF objects, as the web stories. `Playground` is the story style-system renders by default.
 */
import { useState } from 'react';
import { View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { SectionLabel } from './SectionLabel';
import { SeekBar } from './SeekBar';

const meta = {
  title: 'Native/Components/SeekBar',
  component: SeekBar,
  tags: ['style-system', 'mockup', 'native'],
};

export default meta;

function Scrubber({ initial }: { initial: number }) {
  const [value, setValue] = useState(initial);
  return <SeekBar accessibilityLabel="Playback position" value={value} max={45} onSeek={setValue} />;
}

export const Playground = {
  render: () => (
    <View style={styles.frame}>
      <View style={styles.section}>
        <SectionLabel>start</SectionLabel>
        <Scrubber initial={0} />
      </View>
      <View style={styles.section}>
        <SectionLabel>part way</SectionLabel>
        <Scrubber initial={12.5} />
      </View>
      <View style={styles.section}>
        <SectionLabel>disabled</SectionLabel>
        <SeekBar accessibilityLabel="Playback position" value={0} max={0} onSeek={() => undefined} disabled />
      </View>
    </View>
  ),
};

const styles = StyleSheet.create((theme) => ({
  frame: { flex: 1, gap: theme.spacing(6), padding: theme.spacing(6), backgroundColor: theme.colors.bg },
  section: { gap: theme.spacing(2) },
}));
