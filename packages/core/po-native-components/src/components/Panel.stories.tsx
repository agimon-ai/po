/*
 * Plain CSF objects, as the web stories: style-system parses the file and
 * mounts the exported `render`, so no Storybook runtime is installed.
 * Section labels match the web story word for word. `Playground` is the story
 * the style-system extension renders by default.
 */
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { Panel, PanelBody, PanelHeader } from './Panel';
import { SectionLabel } from './SectionLabel';

const meta = {
  title: 'Native/Components/Panel',
  component: Panel,
  tags: ['style-system', 'mockup', 'native'],
};

export default meta;

export const Playground = {
  render: () => (
    <View style={styles.frame}>
      <View style={styles.section}>
        <SectionLabel>surface only</SectionLabel>
        <Panel style={styles.padded}>The bordered card with nothing inside it but its own padding.</Panel>
      </View>
      <View style={styles.section}>
        <SectionLabel>header and body</SectionLabel>
        <Panel>
          <PanelHeader>
            {'bash'}
            <Text style={styles.meta}>exit 0</Text>
          </PanelHeader>
          <PanelBody>pnpm nx run po-native-components:test</PanelBody>
        </Panel>
      </View>
    </View>
  ),
};

const styles = StyleSheet.create((theme) => ({
  frame: { flex: 1, gap: theme.spacing(6), padding: theme.spacing(6), backgroundColor: theme.colors.bg },
  section: { gap: theme.spacing(2) },
  padded: { paddingHorizontal: theme.spacing(3), paddingVertical: theme.spacing(2) },
  meta: { color: theme.colors.faint, fontSize: theme.fontSize.sm, lineHeight: theme.lineHeight.sm },
}));
