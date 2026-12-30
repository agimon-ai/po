/*
 * Plain CSF objects, as the web stories. The phone drawer's Po menu rows, as plugins fill them.
 */
import { View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { CalendarIcon, FolderIcon, UsersIcon } from '../icons/icons';
import { PoNativeProvider } from './PoNativeProvider';
import { RailItem } from './RailItem';

const meta = {
  title: 'Native/Components/RailItem',
  component: RailItem,
  tags: ['style-system', 'mockup', 'native'],
};

export default meta;

export const Playground = {
  render: () => (
    <PoNativeProvider>
      <View style={styles.frame}>
        <RailItem icon={CalendarIcon} label="Calendar" onPress={() => undefined} />
        <RailItem icon={FolderIcon} label="Spaces" onPress={() => undefined} />
        <RailItem icon={UsersIcon} label="Team" onPress={() => undefined} />
      </View>
    </PoNativeProvider>
  ),
};

const styles = StyleSheet.create((theme) => ({
  frame: { gap: theme.spacing(2), padding: theme.spacing(3), backgroundColor: theme.colors.rail },
}));
