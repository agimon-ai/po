import { builtinTheme, themeCssVariables } from '@agimon-ai/po-theme';
import { useState, type CSSProperties } from 'react';

import type {
  ReviewSettingsDescriptor,
  ReviewSettingsState,
  ReviewSettingsValues,
  ReviewSettingsEffective,
  ReviewSettingsChange,
} from '../../../../types/reviewSettings';
import { ReviewsSettingsView, type ReviewsSettingsViewProps } from './ReviewsSettingsView';
import { useReviewDraft } from './storyReviewSettings.fixture';
import { StorySettingsView } from './StorySettingsView';
const meta = { title: 'Settings/Reviews', component: ReviewsSettingsView, tags: ['style-system'] };
export default meta;
const catalog = [
  { provider: 'openai', providerName: 'OpenAI', id: 'openai/gpt-5', name: 'GPT-5' },
  { provider: 'anthropic', providerName: 'Anthropic', id: 'anthropic/claude-sonnet-4-5', name: 'Claude Sonnet 4.5' },
  { provider: 'openai', providerName: 'OpenAI', id: 'openai/gpt-5-mini', name: 'GPT-5 mini' },
];
const tiers = {
  fast: { model: 'openai/gpt-5-mini', models: ['openai/gpt-5-mini'], thinking: 'low' },
  standard: { model: 'anthropic/claude-sonnet-4-5', models: ['anthropic/claude-sonnet-4-5'], thinking: 'medium' },
  strong: { model: 'openai/gpt-5', models: ['openai/gpt-5'], thinking: 'high' },
};
const descriptors: ReviewSettingsDescriptor[] = [
  {
    id: 'goal',
    order: 10,
    icon: 'target',
    label: 'Goal review',
    description: 'Check the evidence before a goal is marked complete, blocked or resumed.',
    defaultEnabled: false,
    selection: 'single',
    maxModels: 1,
    supportsWorkspace: true,
  },
  {
    id: 'code',
    order: 20,
    icon: 'code',
    label: 'Code review',
    description: 'Check code changes against project rules.',
    defaultEnabled: true,
    selection: 'multiple',
    maxModels: 3,
    supportsWorkspace: true,
    modelsHelpText: 'Each model runs separately and uses tokens.',
  },
];
const multiple = { code: { models: catalog.slice(0, 2).map((m) => m.id) } };
type Values = Record<string, ReviewSettingsValues>;
function fixture(localValues: Values = {}, workspace = false): ReviewSettingsState {
  const scope = workspace ? 'workspace' : 'host';
  return {
    scope,
    hash: 'fixture',
    registryRevision: 2,
    writable: true,
    features: descriptors.map((descriptor) => {
      const local = localValues[descriptor.id] ?? {};
      const inherited: ReviewSettingsEffective = {
        enabled: descriptor.defaultEnabled,
        models: workspace && descriptor.id === 'code' ? multiple.code.models : [],
        origins: { enabled: workspace ? 'host' : 'default', models: workspace ? 'host' : 'default' },
      };
      return {
        descriptor,
        local,
        inherited,
        effective: {
          ...inherited,
          ...local,
          origins: {
            enabled: local.enabled === undefined ? inherited.origins.enabled : scope,
            models: local.models === undefined ? inherited.origins.models : scope,
          },
        },
      };
    }),
  };
}
function Demo({
  initial = {},
  workspace = false,
  narrow = false,
  overrides = {},
}: {
  initial?: Values;
  workspace?: boolean;
  narrow?: boolean;
  overrides?: Partial<ReviewsSettingsViewProps>;
}) {
  const [values, setValues] = useState(initial);
  const change = ({ id, enabled, models }: ReviewSettingsChange) =>
    setValues((current) => {
      const next = { ...current[id] };
      if (enabled === null) delete next.enabled;
      else if (enabled !== undefined) next.enabled = enabled;
      if (models === null) delete next.models;
      else if (models !== undefined) next.models = models;
      return { ...current, [id]: next };
    });
  return (
    <main className={narrow ? 'mx-auto w-full max-w-sm p-4' : 'mx-auto w-full max-w-3xl p-4'}>
      <ReviewsSettingsView
        state={fixture(values, workspace)}
        catalog={catalog}
        tiers={tiers}
        onChange={change}
        onReload={() => setValues(initial)}
        {...overrides}
      />
    </main>
  );
}
export const Playground = { render: () => <Demo initial={multiple} /> };
export const HostDefaults = { render: () => <Demo /> };
export const WorkspaceInherited = { render: () => <Demo workspace /> };
export const WorkspaceOverride = {
  render: () => <Demo workspace initial={{ code: { models: [] }, goal: { enabled: true } }} />,
};
export const GoalEnabled = { render: () => <Demo initial={{ goal: { enabled: true, models: ['openai/gpt-5'] } }} /> };
export const GoalTier = { render: () => <Demo initial={{ goal: { enabled: true, models: ['strong'] } }} /> };
export const CodeMultiple = { render: () => <Demo initial={multiple} /> };
export const CodeWithTiers = {
  render: () => <Demo initial={{ code: { models: ['standard', 'openai/gpt-5'] } }} />,
};
export const PickerOpen = { render: () => <Demo initial={multiple} overrides={{ initiallyOpen: 'code' }} /> };
export const UnavailableModel = {
  render: () => (
    <Demo initial={{ code: { models: ['disconnected/previously-selected-reviewer-with-a-long-model-identifier'] } }} />
  ),
};
export const NoModels = { render: () => <Demo overrides={{ catalog: [], tiers: {} }} /> };
export const Loading = { render: () => <Demo overrides={{ state: undefined }} /> };
export const LoadError = { render: () => <Demo overrides={{ error: 'load' }} /> };
export const SaveConflict = { render: () => <Demo overrides={{ error: 'conflict' }} /> };
export const ReadOnly = { render: () => <Demo overrides={{ state: { ...fixture({}, true), writable: false } }} /> };
export const NoContributions = { render: () => <Demo overrides={{ state: { ...fixture(), features: [] } }} /> };
export const Narrow = { render: () => <Demo narrow initial={multiple} /> };

function WithStoryReview() {
  const d = useReviewDraft('Disabled');
  const state = fixture();
  const story = {
    ...state.features[0]!,
    descriptor: {
      ...descriptors[0]!,
      id: 'story',
      icon: 'image' as const,
      label: 'Story review',
      description: 'Check rendered stories against your design guidelines.',
    },
  };
  return (
    <main
      className="w-screen min-h-screen bg-po-bg p-5 text-po-text"
      style={{ ...themeCssVariables(builtinTheme('po-nord-dark')!), colorScheme: 'dark' } as CSSProperties}
    >
      <ReviewsSettingsView
        state={{ ...state, features: [...state.features, story] }}
        catalog={catalog}
        tiers={tiers}
        onReload={() => {}}
        onChange={() => {}}
        renderStory={() => <StorySettingsView d={d} />}
      />
    </main>
  );
}
export const StoryInContext = { tags: ['mockup'], render: () => <WithStoryReview /> };
