/*
 * Plain CSF objects, as in EmptyState.stories.tsx: the style-system extension
 * mounts the exported `render`, so no Storybook runtime is installed.
 * `Playground` is the story the style-system extension renders by default.
 */
import type { ReactNode } from 'react';
import { ScrollView, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { LoadingState } from './LoadingState';
import { SectionLabel } from './SectionLabel';

const meta = {
  title: 'Native/Components/LoadingState',
  component: LoadingState,
  tags: ['style-system', 'mockup', 'native'],
};

export default meta;

function Section({ label, children }: { label: string; children: ReactNode }) {
  return (
    <View style={styles.section}>
      <SectionLabel>{label}</SectionLabel>
      {children}
    </View>
  );
}

export const Playground = {
  render: () => (
    <ScrollView contentContainerStyle={styles.frame}>
      <Section label="Page">
        <LoadingState size="page" label="Loading sessions" />
      </Section>
      <Section label="Panel">
        <LoadingState label="Loading worktrees" />
      </Section>
      <Section label="Compact">
        <LoadingState size="compact" rows={2} label="Loading tasks" />
      </Section>
      <Section label="Inline">
        <LoadingState size="inline" label="Loading events" />
      </Section>
    </ScrollView>
  ),
};

const styles = StyleSheet.create((theme) => ({
  frame: { gap: theme.spacing(6), padding: theme.spacing(6), backgroundColor: theme.colors.bg },
  section: { gap: theme.spacing(2) },
}));
