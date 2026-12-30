/*
 * Plain CSF objects, as the web stories. Shows the compact single-line trigger in tier, custom
 * and inherit states, plus the open bottom sheet for tier selection and custom model/thinking.
 */
import { useState } from 'react';
import { View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { ModelChoice, type ModelChoiceModel, type ModelChoiceTiers } from './ModelChoice';
import { PoNativeProvider } from './PoNativeProvider';
import { SectionLabel } from './SectionLabel';

const meta = {
  title: 'Native/Components/ModelChoice',
  component: ModelChoice,
  tags: ['style-system', 'mockup', 'native'],
};

export default meta;

const TIERS: ModelChoiceTiers = {
  fast: { models: ['vertex-gemini/gemini-helium'], thinking: 'off' },
  standard: { models: ['vertex-gemini/gemini-helium'], thinking: 'medium' },
  strong: { models: ['vertex-anthropic/claude-opus-5-5'], thinking: 'medium' },
};

const MODELS: readonly ModelChoiceModel[] = [
  { value: 'vertex-gemini/gemini-helium', label: 'gemini-helium', group: 'Vertex Gemini' },
  { value: 'vertex-gemini/gemini-flash', label: 'gemini-flash', group: 'Vertex Gemini' },
  { value: 'vertex-anthropic/claude-opus-5-5', label: 'claude-opus-5-5', group: 'Vertex Anthropic' },
  { value: 'vertex-anthropic/claude-sonnet-5', label: 'claude-sonnet-5', group: 'Vertex Anthropic' },
];

function StatefulChoice({
  initialModel,
  initialThinking = null,
  defaultTier,
  inheritLabel,
  hasThinking = true,
  defaultOpen = false,
}: {
  initialModel?: string | null;
  initialThinking?: string | null;
  defaultTier?: 'fast' | 'standard' | 'strong';
  inheritLabel?: string;
  hasThinking?: boolean;
  defaultOpen?: boolean;
}) {
  const [model, setModel] = useState<string | null | undefined>(initialModel);
  const [thinking, setThinking] = useState<string | null | undefined>(initialThinking);
  const overridden = model !== undefined && model !== null;
  return (
    <ModelChoice
      label="Summarization model"
      value={model}
      thinking={thinking}
      tiers={TIERS}
      models={MODELS}
      defaultTier={defaultTier}
      inheritLabel={inheritLabel}
      hasThinking={hasThinking}
      overridden={overridden}
      onReset={() => {
        setModel(undefined);
        setThinking(null);
      }}
      onChange={(next) => {
        setModel(next.model);
        setThinking(next.thinking);
      }}
      onEditTiers={() => undefined}
      defaultOpen={defaultOpen}
    />
  );
}

export const Playground = {
  render: () => (
    <PoNativeProvider>
      <View style={styles.frame}>
        <View style={styles.section}>
          <SectionLabel>closed tier</SectionLabel>
          <StatefulChoice initialModel="strong" defaultTier="fast" />
        </View>
        <View style={styles.section}>
          <SectionLabel>closed custom</SectionLabel>
          <StatefulChoice initialModel="vertex-anthropic/claude-sonnet-5" initialThinking="low" defaultTier="fast" />
        </View>
        <View style={styles.section}>
          <SectionLabel>inherit</SectionLabel>
          <StatefulChoice inheritLabel="Session model" />
        </View>
        <View style={styles.section}>
          <SectionLabel>disabled</SectionLabel>
          <ModelChoice
            label="Summarization model"
            value="standard"
            tiers={TIERS}
            models={MODELS}
            defaultTier="fast"
            disabled
            onChange={() => undefined}
          />
        </View>
      </View>
    </PoNativeProvider>
  ),
};

export const OpenTier = {
  render: () => (
    <PoNativeProvider>
      <View style={styles.frame}>
        <StatefulChoice defaultTier="fast" defaultOpen />
      </View>
    </PoNativeProvider>
  ),
};

export const OpenCustom = {
  render: () => (
    <PoNativeProvider>
      <View style={styles.frame}>
        <StatefulChoice
          initialModel="vertex-anthropic/claude-sonnet-5"
          initialThinking="low"
          defaultTier="fast"
          defaultOpen
        />
      </View>
    </PoNativeProvider>
  ),
};

export const Inherit = {
  render: () => (
    <PoNativeProvider>
      <View style={styles.frame}>
        <StatefulChoice inheritLabel="Session model" defaultOpen />
      </View>
    </PoNativeProvider>
  ),
};

const styles = StyleSheet.create((theme) => ({
  frame: {
    flex: 1,
    minHeight: 640,
    gap: theme.spacing(5),
    padding: theme.spacing(5),
    backgroundColor: theme.colors.bg,
  },
  section: {
    gap: theme.spacing(2),
  },
}));
