/*
 * Plain CSF objects, as the web stories: style-system parses the file and
 * mounts the exported `render`, so no Storybook runtime is installed.
 * Section labels match the web story word for word. `Playground` is the story
 * the style-system extension renders by default.
 */
import { View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { Button } from './Button';
import { EmptyState } from './EmptyState';
import { PoNativeProvider } from './PoNativeProvider';
import { SectionLabel } from './SectionLabel';

const meta = {
  title: 'Native/Components/PoNativeProvider',
  component: PoNativeProvider,
  tags: ['style-system', 'mockup', 'native'],
};

export default meta;

export const Playground = {
  render: () => (
    <PoNativeProvider>
      <View style={styles.frame}>
        <SectionLabel>default</SectionLabel>
        <EmptyState title="Po handles it" description="Gestures and sheets work for everything inside the provider.">
          <Button variant="primary" size="md">
            open a sheet
          </Button>
        </EmptyState>
      </View>
    </PoNativeProvider>
  ),
};

const styles = StyleSheet.create((theme) => ({
  frame: {
    flex: 1,
    minHeight: 852,
    gap: theme.spacing(2),
    padding: theme.spacing(6),
    backgroundColor: theme.colors.bg,
  },
}));
