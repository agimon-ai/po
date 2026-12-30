/*
 * Plain CSF objects, as the web stories: style-system parses the file and
 * mounts the exported `render`, so no Storybook runtime is installed.
 * Section labels match the web story word for word. Native tabs have no
 * route-driven NavTab, so the nav tab sections draw the same look with a
 * TabsTrigger and its TabBadge. `Playground` is the story the style-system
 * extension renders by default.
 */
import { View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { SectionLabel } from './SectionLabel';
import { TabBadge, Tabs, TabsContent, TabsList, TabsTrigger } from './Tabs';

const meta = {
  title: 'Native/Components/Tabs',
  component: Tabs,
  tags: ['style-system', 'mockup', 'native'],
};

export default meta;

export const Playground = {
  render: () => (
    <View style={styles.frame}>
      <View style={styles.section}>
        <SectionLabel>tabs · panel swapped in place</SectionLabel>
        <Tabs defaultValue="output">
          <TabsList>
            <TabsTrigger value="output">output</TabsTrigger>
            <TabsTrigger value="diff">diff</TabsTrigger>
            <TabsTrigger value="logs" disabled>
              logs
            </TabsTrigger>
          </TabsList>
          <TabsContent value="output" style={styles.panel}>
            3 files changed, 0 failures.
          </TabsContent>
          <TabsContent value="diff" style={styles.panel}>
            src/components/Tabs.tsx
          </TabsContent>
        </Tabs>
      </View>

      <View style={styles.section}>
        <SectionLabel>nav tab · active</SectionLabel>
        <Tabs value="runs">
          <TabsList>
            <TabsTrigger value="runs">
              runs
              <TabBadge>3</TabBadge>
            </TabsTrigger>
          </TabsList>
        </Tabs>
      </View>

      <View style={styles.section}>
        <SectionLabel>nav tab · inactive</SectionLabel>
        <Tabs value="runs">
          <TabsList>
            <TabsTrigger value="queue">
              queue
              <TabBadge>12</TabBadge>
            </TabsTrigger>
            <TabsTrigger value="settings">settings</TabsTrigger>
          </TabsList>
        </Tabs>
      </View>
    </View>
  ),
};

const styles = StyleSheet.create((theme) => ({
  frame: { flex: 1, gap: theme.spacing(6), padding: theme.spacing(6), backgroundColor: theme.colors.bg },
  section: { gap: theme.spacing(2) },
  panel: { borderRadius: theme.borderRadius.md, backgroundColor: theme.colors.panel, padding: theme.spacing(3) },
}));
