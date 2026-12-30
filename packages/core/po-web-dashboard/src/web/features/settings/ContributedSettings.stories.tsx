import type { SettingsSectionContribution } from '@agimon-ai/po-core/web';
import { builtinTheme, themeCssVariables } from '@agimon-ai/po-theme';
import type { CSSProperties } from 'react';

import { SETTINGS_MODELS_API_ROUTE, type SettingsModel } from '../../../types/settings';
import { ContributedSettings } from '../../components/ContributedSettings.tsx';
import { StoryFrame } from '../../components/Story.fixture.tsx';
import { config, groupedConfig, groupedSection, poSignIn, seedSettingsStory, section } from './settings.fixture.ts';

const meta = { title: 'Web/ContributedSettings', component: ContributedSettings, tags: ['style-system'] };
export default meta;

export const Playground = {
  render: () => {
    seedSettingsStory();
    return (
      <StoryFrame>
        <ContributedSettings section={section} scope="host" />
      </StoryFrame>
    );
  },
};

export const Repository = {
  render: () => {
    seedSettingsStory();
    return (
      <StoryFrame>
        <ContributedSettings
          section={section}
          scope="repository"
          repoRoot="/workspace/po"
          workspaceId="story-workspace"
        />
      </StoryFrame>
    );
  },
};

export const Grouped = {
  render: () => {
    seedSettingsStory({
      'GET /api/settings': groupedConfig,
      'GET /api/plugins/po/providers': {
        providers: [{ ...poSignIn, authenticated: { type: 'oauth', source: 'stored' } }],
      },
    });
    return (
      <StoryFrame>
        <ContributedSettings section={groupedSection} scope="host" />
      </StoryFrame>
    );
  },
};

export const GroupedSignedOut = {
  render: () => {
    seedSettingsStory({
      'GET /api/settings': groupedConfig,
      'GET /api/plugins/po/providers': { providers: [poSignIn] },
    });
    return (
      <StoryFrame>
        <ContributedSettings section={groupedSection} scope="host" />
      </StoryFrame>
    );
  },
};

/** Snapshot of the optional Team contribution, so the host never depends on that runtime layer. */
const teamSection: SettingsSectionContribution = {
  id: 'team',
  label: 'Team',
  detail:
    'subagent defaults for new sessions, used only where agent frontmatter is unset. existing overrides still apply.',
  fields: [
    {
      id: 'model',
      label: 'default model',
      kind: 'select',
      optionsFrom: 'models',
      keyPath: ['subagents', 'model'],
      placeholder: 'inherit existing defaults',
      detail: 'model used when the agent frontmatter does not set one.',
    },
    {
      id: 'thinking',
      label: 'default thinking',
      kind: 'select',
      keyPath: ['subagents', 'thinking'],
      placeholder: 'inherit',
      detail: 'thinking level used when the agent frontmatter does not set one. off disables thinking by default.',
      options: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].map((value) => ({ value, label: value })),
    },
    {
      id: 'fallbackModels',
      label: 'fallback models',
      kind: 'text',
      keyPath: ['subagents', 'fallbackModels'],
      placeholder: 'provider/model:thinking, provider/model',
      detail: 'comma-separated model specs, tried in order. each may include a :thinking suffix.',
    },
    {
      id: 'excludeTools',
      label: 'excluded tools',
      kind: 'text',
      keyPath: ['subagents', 'excludeTools'],
      placeholder: 'tool-one, tool-two',
      detail: 'comma-separated tool names added to the layer exclusions. existing restrictions still apply.',
    },
  ],
};

function TeamPreview({ dark = false, repository = false }: { dark?: boolean; repository?: boolean }) {
  const response = {
    ...config,
    values: Object.fromEntries(
      [
        ['model', 'openai-codex/gpt-5.6'],
        ['thinking', 'medium'],
        ['fallbackModels', 'anthropic/claude-sonnet-4-6:low'],
        ['excludeTools', 'ask_user_question'],
      ].map(([key, value]) => [`subagents.${key}`, { value, origin: 'host', scope: 'both' }]),
    ),
  };
  seedSettingsStory({
    'GET /api/settings': response,
    'GET /api/workspaces/story-workspace/settings': response,
    [`GET ${SETTINGS_MODELS_API_ROUTE}`]: {
      models: [
        { value: 'openai-codex/gpt-5.6', label: 'GPT-5.6', group: 'OpenAI Codex' },
        { value: 'anthropic/claude-sonnet-4-6', label: 'Claude Sonnet 4.6', group: 'Anthropic' },
      ] satisfies SettingsModel[],
    },
  });
  const theme = builtinTheme(dark ? 'po-nord-dark' : 'po-one-light');
  return (
    <StoryFrame className="min-h-screen">
      <div
        style={
          theme ? ({ ...themeCssVariables(theme), colorScheme: dark ? 'dark' : 'light' } as CSSProperties) : undefined
        }
        className="min-h-screen bg-po-bg p-6 font-sans text-po-text"
      >
        <main className="mx-auto max-w-3xl">
          <ContributedSettings
            section={teamSection}
            scope={repository ? 'repository' : 'host'}
            repoRoot={repository ? '/workspace/po' : ''}
            workspaceId={repository ? 'story-workspace' : undefined}
          />
        </main>
      </div>
    </StoryFrame>
  );
}

export const TeamMockup = { tags: ['mockup'], render: () => <TeamPreview /> };
export const TeamDarkMockup = { tags: ['mockup'], render: () => <TeamPreview dark /> };
export const TeamRepositoryMockup = { tags: ['mockup'], render: () => <TeamPreview repository /> };

/** A workspace page where most keys are read from the computer only: they collapse into one quiet link. */
export const WorkspaceHostOnlyNotice = {
  render: () => {
    const hostOnly = {
      ...config,
      values: {
        ...config.values,
        'review.enabled': { value: 'true', origin: 'host', scope: 'host' },
        'review.model': { value: 'local', origin: 'host', scope: 'host' },
      },
    } satisfies typeof config;
    seedSettingsStory({ 'GET /api/workspaces/story-workspace/settings': hostOnly });
    return (
      <StoryFrame>
        <ContributedSettings
          section={section}
          scope="repository"
          repoRoot="/workspace/po"
          workspaceId="story-workspace"
        />
      </StoryFrame>
    );
  },
};
