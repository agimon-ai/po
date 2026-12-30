import { SettingsCard, SettingsPage } from '@agimon-ai/po-web-components';
import { useState } from 'react';

import { StoryFrame, storyTheme } from '../../components/Story.fixture.tsx';
import { dashboardStateFor } from '../../stores/dashboardStateStore.ts';
import {
  ConnectedRow,
  DefaultThinkingSection,
  PinnedModelsSection,
  ProviderPeers,
  ProviderSettings,
} from './ProviderSettings.tsx';
import { seedSettingsStory } from './settings.fixture.ts';

const meta = { title: 'Web/ProviderSettings', component: ProviderSettings, tags: ['style-system'] };
export default meta;

export const Playground = {
  render: () => {
    seedSettingsStory();
    return (
      <StoryFrame>
        <ProviderSettings />
      </StoryFrame>
    );
  },
};

const sharingProvider = {
  id: 'openai-codex',
  name: 'OpenAI Codex',
  methods: [],
  authenticated: { type: 'oauth', source: 'stored' },
} as const;
const peers = [
  { hostId: 'studio', machineName: 'Studio', status: 'ok' },
  { hostId: 'laptop', machineName: 'Travel laptop', status: 'unreachable' },
  { hostId: 'desk', machineName: 'Desk', status: 'no-https' },
] as const;
function SharingTarget({ remote = false }: { remote?: boolean }) {
  const [shared, setShared] = useState(false);
  return (
    <StoryFrame>
      <SettingsPage>
        <SettingsCard asChild>
          <ul>
            <ConnectedRow
              provider={{ ...sharingProvider, methods: [] }}
              busy={false}
              onLogout={() => undefined}
              sharing={{ shared, editable: !remote }}
              onShare={setShared}
            />
          </ul>
        </SettingsCard>
        <ProviderPeers peers={[...peers]} />
      </SettingsPage>
    </StoryFrame>
  );
}
export const SharingLocal = { render: () => <SharingTarget /> };
export const SharingRemote = { render: () => <SharingTarget remote /> };

export const Empty = {
  render: () => {
    seedSettingsStory({ 'GET /api/plugins/po/providers': { providers: [] } });
    return (
      <StoryFrame>
        <ProviderSettings />
      </StoryFrame>
    );
  },
};

export const Unavailable = {
  render: () => {
    seedSettingsStory({
      'GET /api/plugins/po/providers': Response.json(
        { error: 'Provider settings are temporarily unavailable.' },
        { status: 503 },
      ),
    });
    return (
      <StoryFrame>
        <ProviderSettings />
      </StoryFrame>
    );
  },
};

const pinnedOptions = [
  { value: 'anthropic/claude-opus-5', label: 'Claude Opus 5', group: 'Anthropic' },
  { value: 'anthropic/claude-haiku-4-5', label: 'Claude Haiku 4.5', group: 'Anthropic' },
  { value: 'openai-codex/gpt-5.6-sol', label: 'GPT 5.6 Sol', group: 'OpenAI Codex' },
  { value: 'openai-codex/gpt-5.6-mini', label: 'GPT 5.6 Mini', group: 'OpenAI Codex' },
];
function PinnedTarget({ filter = '', scheme = 'light' }: { filter?: string; scheme?: 'light' | 'dark' }) {
  seedSettingsStory({
    'GET /api/plugins/po/models': { models: pinnedOptions },
    'GET /api/plugins/po/default-model': { model: 'anthropic/claude-opus-5' },
    'GET /api/plugins/po/default-thinking': { thinking: 'high' },
    'GET /api/plugins/po/pinned-models': {
      models: ['openai-codex/gpt-5.6-sol', 'anthropic/claude-opus-5', 'gemini/gemini-3-pro'],
    },
  });
  dashboardStateFor('providers/pinned-models/filter', '').setState(() => filter);
  return (
    <div style={storyTheme(scheme)} className="min-h-screen w-screen bg-po-bg">
      <StoryFrame>
        <SettingsPage>
          <DefaultThinkingSection revision={0} />
          <PinnedModelsSection revision={0} />
        </SettingsPage>
      </StoryFrame>
    </div>
  );
}
/** A pin whose provider was signed out stays listed under Not connected so it can be removed. */
export const PinnedModels = { render: () => <PinnedTarget /> };
export const PinnedModelsDark = { render: () => <PinnedTarget scheme="dark" /> };
export const PinnedModelsFiltered = { render: () => <PinnedTarget filter="haiku" /> };
