import { View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { Progress } from './Progress';
import { SectionLabel } from './SectionLabel';

const meta = {
  title: 'Native/Components/Progress',
  component: Progress,
  tags: ['style-system', 'native'],
};
export default meta;

export const Playground = {
  render: () => (
    <View style={styles.stack}>
      {[0, 14, 17].map((value) => (
        <View key={value} style={styles.row}>
          <SectionLabel>{value} of 17 complete</SectionLabel>
          <Progress label="Tasks completed" value={value} max={17} />
        </View>
      ))}
    </View>
  ),
};
const styles = StyleSheet.create((theme) => ({
  stack: { gap: theme.spacing(5), padding: theme.spacing(4), backgroundColor: theme.colors.bg },
  row: { gap: theme.spacing(2) },
}));
