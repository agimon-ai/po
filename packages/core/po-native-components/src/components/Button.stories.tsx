/*
 * Plain CSF objects, as the web stories: style-system parses the file and
 * mounts the exported `render`, so no Storybook runtime is installed.
 * Section labels match the web story word for word. `Playground` is the story
 * the style-system extension renders by default.
 */
import { ScrollView, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { GearIcon } from '../icons/icons';
import { Button } from './Button';
import { SectionLabel } from './SectionLabel';

const SIZES = ['xs', 'sm', 'md', 'lg'] as const;
const VARIANTS = [
  'outline',
  'primary',
  'secondary',
  'ghost',
  'subtle',
  'danger',
  'danger-outline',
  'success',
  'link',
] as const;

const meta = {
  title: 'Native/Components/Button',
  component: Button,
  tags: ['style-system', 'mockup', 'native'],
};

export default meta;

export const Playground = {
  render: () => (
    <ScrollView style={styles.scroll} contentContainerStyle={styles.frame}>
      {SIZES.map((size) => (
        <View key={size} style={styles.section}>
          <SectionLabel>size {size}</SectionLabel>
          <View style={styles.row}>
            {VARIANTS.map((variant) => (
              <Button key={variant} variant={variant} size={size}>
                {variant}
              </Button>
            ))}
          </View>
        </View>
      ))}
      <View style={styles.section}>
        <SectionLabel>states</SectionLabel>
        <View style={styles.row}>
          <Button loading loadingLabel="Working">
            loading
          </Button>
          <Button disabled>disabled</Button>
          <Button size="icon" accessibilityLabel="Settings">
            <GearIcon size={14} />
          </Button>
          <Button size="icon-md" accessibilityLabel="Settings">
            <GearIcon />
          </Button>
        </View>
        <Button size="card">
          {'Card action'}
          {'A multiline label keeps its padding and can wrap on a narrow screen.'}
        </Button>
      </View>
    </ScrollView>
  ),
};

const styles = StyleSheet.create((theme) => ({
  scroll: { flex: 1, backgroundColor: theme.colors.bg },
  frame: { gap: theme.spacing(6), padding: theme.spacing(6) },
  section: { gap: theme.spacing(2) },
  row: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: theme.spacing(2) },
}));
