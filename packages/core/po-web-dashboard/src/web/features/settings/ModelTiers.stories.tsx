import { ArrowLeftIcon, Button, SettingsPage } from '@agimon-ai/po-web-components';
import { useState } from 'react';

import type { ModelHealthEntryView, ModelTierName, ModelTiersView } from '../../../types/settings';
import { StoryFrame, storyTheme } from '../../components/Story.fixture.tsx';
import { ModelTiers } from './ModelTiers.tsx';
import { seedSettingsStory } from './settings.fixture.ts';
import { SettingsMenu } from './SettingsMenu.tsx';

const models = [
  ['openai-codex', 'OpenAI Codex', 'gpt-5.6-luna'],
  ['openai-codex', 'OpenAI Codex', 'gpt-6.3-astra'],
  ['anthropic', 'Anthropic', 'claude-haiku-5'],
  ['anthropic', 'Anthropic', 'claude-sonnet-5'],
  ['anthropic', 'Anthropic', 'claude-opus-5'],
].map(([provider, group, label]) => ({ value: `${provider}/${label}`, label: label!, group: group! }));
// Fixed clock so the cooldown time renders the same in every screenshot.
const NOW = Date.UTC(2026, 11, 23, 2, 30);
const configured: ModelTiersView = {
  fast: { models: ['anthropic/claude-haiku-5', 'openai-codex/gpt-5.6-luna'], thinking: 'low' },
  standard: { models: ['anthropic/claude-sonnet-5'] },
  strong: { models: ['anthropic/claude-opus-5', 'openai-codex/gpt-6.3-astra:high'], thinking: 'high' },
};
const empty: ModelTiersView = { fast: { models: [] }, standard: { models: [] }, strong: { models: [] } };
const cooling: ModelHealthEntryView[] = [
  {
    key: 'anthropic',
    scope: 'provider',
    kind: 'billing',
    until: NOW + 10 * 60_000,
    error: 'credit balance is too low',
  },
];
type State = 'configured' | 'cooling' | 'empty' | 'loading' | 'error';

function Fixture({ state }: { state: State }) {
  const [tiers, setTiers] = useState(state === 'empty' ? empty : configured);
  const [health, setHealth] = useState(state === 'cooling' ? cooling : []);
  const [defaultTier, setDefaultTier] = useState<ModelTierName | null>(state === 'empty' ? null : 'standard');
  return (
    <ModelTiers
      models={models}
      tiers={state === 'loading' || state === 'error' ? undefined : tiers}
      defaultModel="openai-codex/gpt-6.3-astra"
      defaultTier={defaultTier}
      health={health}
      now={NOW}
      loading={state === 'loading'}
      onChange={setTiers}
      onDefaultChange={setDefaultTier}
      onTryAgain={() => setHealth([])}
    />
  );
}

function render(state: State) {
  seedSettingsStory({
    'GET /api/plugins/po/models': { models },
    'GET /api/plugins/po/default-model': { model: 'openai-codex/gpt-6.3-astra' },
    'GET /api/plugins/po/default-tier': { tier: 'standard' },
  });
  return (
    <StoryFrame path="/settings/providers" className="min-h-screen w-screen min-w-0">
      <div style={storyTheme('dark')} className="flex min-h-screen flex-col bg-po-bg font-sans text-po-text">
        <header className="flex h-14 items-center justify-between border-b border-po-border px-3 sm:px-6">
          <h1 className="text-xl font-semibold text-po-hi">Settings</h1>
          <Button variant="outline" size="sm">
            <ArrowLeftIcon aria-hidden className="size-3.5" />
            Back to Remote control
          </Button>
        </header>
        <div className="flex flex-1 flex-col lg:flex-row">
          <SettingsMenu active="providers" workspace="general" />
          <main className="min-w-0 flex-1 px-3 py-3 sm:px-8">
            <SettingsPage className="mx-auto max-w-5xl gap-4">
              <Fixture state={state} />
            </SettingsPage>
          </main>
        </div>
      </div>
    </StoryFrame>
  );
}

export default { title: 'Web/Settings/Model tiers', component: ModelTiers, tags: ['style-system'] };
export const Configured = { render: () => render('configured') };
export const CoolingDown = { render: () => render('cooling') };
export const Empty = { render: () => render('empty') };
export const Loading = { render: () => render('loading') };
export const Unavailable = { render: () => render('error') };
