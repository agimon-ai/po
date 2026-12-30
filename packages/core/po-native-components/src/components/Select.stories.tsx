/*
 * Plain CSF objects, as the web stories. `Playground` shows the trigger's states; `Open` holds the
 * options sheet up, grouped, with details and a way back to the default.
 */
import { useState } from 'react';
import { View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { PoNativeProvider } from './PoNativeProvider';
import { SectionLabel } from './SectionLabel';
import { Select, type SelectOption } from './Select';

const meta = {
  title: 'Native/Components/Select',
  component: Select,
  tags: ['style-system', 'mockup', 'native'],
};

export default meta;

const MODELS: SelectOption[] = [
  { value: 'claude-haiku-4-5', label: 'claude-haiku-4-5', group: 'Anthropic', detail: 'Fast, low cost' },
  { value: 'claude-sonnet-5', label: 'claude-sonnet-5', group: 'Anthropic' },
  { value: 'gpt-5-mini', label: 'gpt-5-mini', group: 'OpenAI' },
];

const ENGINES: SelectOption[] = ['auto', 'whisper-cpp', 'openai-whisper', 'mlx-whisper'].map((value) => ({
  value,
  label: value,
}));

function Model({ defaultOpen = false }: { defaultOpen?: boolean }) {
  const [value, setValue] = useState<string | undefined>('claude-haiku-4-5');
  return (
    <Select
      title="Correction and narration model"
      options={MODELS}
      value={value}
      onValueChange={setValue}
      placeholder="Default"
      clearLabel="Use the default"
      onClear={() => setValue(undefined)}
      defaultOpen={defaultOpen}
    />
  );
}

export const Playground = {
  render: () => (
    <PoNativeProvider>
      <View style={styles.frame}>
        <View style={styles.section}>
          <SectionLabel>chosen</SectionLabel>
          <Model />
        </View>
        <View style={styles.section}>
          <SectionLabel>placeholder</SectionLabel>
          <Select title="Transcriber" options={ENGINES} onValueChange={() => undefined} placeholder="Default (auto)" />
        </View>
        <View style={styles.section}>
          <SectionLabel>disabled</SectionLabel>
          <Select title="Transcriber" options={ENGINES} value="whisper-cpp" onValueChange={() => undefined} disabled />
        </View>
      </View>
    </PoNativeProvider>
  ),
};

export const Open = {
  render: () => (
    <PoNativeProvider>
      <View style={styles.frame}>
        <Model defaultOpen />
      </View>
    </PoNativeProvider>
  ),
};

const styles = StyleSheet.create((theme) => ({
  frame: {
    flex: 1,
    minHeight: 640,
    gap: theme.spacing(6),
    padding: theme.spacing(6),
    backgroundColor: theme.colors.bg,
  },
  section: { gap: theme.spacing(2), alignItems: 'flex-start' },
}));
