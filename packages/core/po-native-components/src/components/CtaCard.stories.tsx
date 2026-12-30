/*
 * Plain CSF objects, as the web stories: style-system parses the file and
 * mounts the exported `render`, so no Storybook runtime is installed.
 * Section labels match the web story. The app's art is shown in the client's
 * Native/Design/Grants stories, which own the images.
 */
import { View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { CtaCard } from './CtaCard';
import { SectionLabel } from './SectionLabel';

const meta = {
  title: 'Native/Components/CtaCard',
  component: CtaCard,
  tags: ['style-system', 'native'],
};

export default meta;

const noop = () => {};

export const Playground = {
  render: () => (
    <View style={styles.frame}>
      <View style={styles.section}>
        <SectionLabel>no art</SectionLabel>
        <CtaCard
          title="Your cloud sessions, here too"
          description="Sign in to Po Cloud. Paired computers stay as they are."
          action="Sign in with Po"
          onAction={noop}
        />
      </View>
      <View style={styles.section}>
        <SectionLabel>loading with notice</SectionLabel>
        <CtaCard
          title="Shared work is paused"
          description="The part on another host needs its permission renewed. Work here carries on."
          action="Renew permission"
          loading
          notice="Permission could not be renewed. You can try again."
          onAction={noop}
        />
      </View>
    </View>
  ),
};

const styles = StyleSheet.create((theme) => ({
  frame: { flex: 1, gap: theme.spacing(6), padding: theme.spacing(6), backgroundColor: theme.colors.bg },
  section: { gap: theme.spacing(2) },
}));
