import { builtinTheme, themeCssVariables } from '@agimon-ai/po-theme';
import { SettingsDescription, SettingsHeader, SettingsPage, SettingsTitle } from '@agimon-ai/po-web-components';
import { type CSSProperties, type ReactNode, useState } from 'react';

import type { TeamAgentModelDraft, TeamAgentModelRow } from '../../../../types/teamSettings';
import { type TeamAgentModelsViewProps, TeamAgentModelsView } from './TeamAgentModelsView';

const meta = {
  title: 'Team/TeamAgentModelsView',
  component: TeamAgentModelsView,
  tags: ['style-system'],
};
export default meta;

const MODELS = [
  { value: 'openai-codex/gpt-5.6', label: 'GPT-5.6', group: 'OpenAI Codex' },
  { value: 'openai-codex/gpt-5.6-mini', label: 'GPT-5.6 mini', group: 'OpenAI Codex' },
  { value: 'anthropic/claude-opus-4-6', label: 'Claude Opus 4.6', group: 'Anthropic' },
  { value: 'anthropic/claude-sonnet-4-6', label: 'Claude Sonnet 4.6', group: 'Anthropic' },
];
const THINKING = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

const AGENTS: TeamAgentModelRow[] = [
  {
    name: 'po-debugger',
    description: 'Finds the root cause of a failure and fixes it at the source.',
    runsOn: { model: 'anthropic/claude-opus-4-6', from: 'agent setting' },
    here: { model: 'anthropic/claude-opus-4-6', thinking: 'high' },
  },
  {
    name: 'release-notes',
    description: 'Drafts release notes from merged pull requests.',
    runsOn: { model: 'openai-codex/gpt-5.6-mini', from: 'agent file' },
  },
  {
    name: 'reviewer',
    description: 'Reviews a diff against the repository rules and reports what to fix.',
    runsOn: { model: 'openai-codex/gpt-5.6', from: 'team default' },
  },
  {
    name: 'scout',
    description: 'Maps unfamiliar code and returns the files that matter for a question.',
    runsOn: { model: 'anthropic/claude-sonnet-4-6', from: 'agent setting' },
  },
];

const REPOSITORY_AGENTS: TeamAgentModelRow[] = AGENTS.map((row) =>
  row.name === 'scout'
    ? { ...row, here: { model: 'anthropic/claude-sonnet-4-6' } }
    : row.name === 'po-debugger'
      ? {
          ...row,
          here: undefined,
          fromHost: true,
          runsOn: { model: 'anthropic/claude-opus-4-6', from: 'agent setting' },
        }
      : row,
);

type Preview = Partial<TeamAgentModelsViewProps> & { dark?: boolean };

/** The frame SettingsPanelHost draws around a package panel, plus the theme a story needs to set itself. */
function Frame({ dark = false, children }: { dark?: boolean; children: ReactNode }) {
  const theme = builtinTheme(dark ? 'po-nord-dark' : 'po-one-light');
  return (
    <div
      style={
        theme ? ({ ...themeCssVariables(theme), colorScheme: dark ? 'dark' : 'light' } as CSSProperties) : undefined
      }
      className="min-h-screen bg-po-bg p-6 font-sans text-po-text"
    >
      <main className="mx-auto max-w-3xl">
        <SettingsPage>
          <SettingsHeader>
            <SettingsTitle>Agent models</SettingsTitle>
            <SettingsDescription>
              Choose a model or thinking level for one agent. It wins over its agent file and the Team defaults.
            </SettingsDescription>
          </SettingsHeader>
          {children}
        </SettingsPage>
      </main>
    </div>
  );
}

/** Keeps its own drafts so the selects, Revert, Reset and Discard can be exercised. */
function Interactive({ dark, ...props }: Preview) {
  const [drafts, setDrafts] = useState<Record<string, TeamAgentModelDraft>>(props.drafts ?? {});
  const onDraft: TeamAgentModelsViewProps['onDraft'] = (agent, key, value) =>
    setDrafts((current) => {
      const next = { ...current[agent] };
      if (value === undefined) delete next[key];
      else next[key] = value;
      const { [agent]: _, ...rest } = current;
      return Object.keys(next).length === 0 ? rest : { ...rest, [agent]: next };
    });
  return (
    <Frame dark={dark}>
      <TeamAgentModelsView
        scope="host"
        agents={AGENTS}
        models={MODELS}
        thinkingLevels={THINKING}
        onSave={() => setDrafts({})}
        onDiscard={() => setDrafts({})}
        onReload={() => {}}
        {...props}
        drafts={drafts}
        onDraft={onDraft}
      />
    </Frame>
  );
}

export const Playground = { render: () => <Interactive /> };
export const Dark = { render: () => <Interactive dark /> };
export const Unsaved = {
  render: () => <Interactive drafts={{ reviewer: { model: 'anthropic/claude-sonnet-4-6', thinking: 'medium' } }} />,
};
export const Repository = { render: () => <Interactive scope="repository" agents={REPOSITORY_AGENTS} /> };
export const Empty = { render: () => <Interactive agents={[]} /> };
export const Loading = { render: () => <Interactive agents={undefined} /> };
export const LoadError = {
  render: () => <Interactive agents={undefined} error="The Team catalog did not answer. Is the session still open?" />,
};
/** The repository page before a repository is picked. */
export const NoRepository = {
  render: () => <Interactive scope="repository" notice="Pick a repository above to choose its agent models." />,
};
/** A save refused because config.yaml changed meanwhile: values re-read, drafts kept. */
export const StaleSave = {
  render: () => (
    <Interactive
      drafts={{ reviewer: { model: 'anthropic/claude-sonnet-4-6', thinking: 'medium' } }}
      error="The config changed since it was read."
    />
  ),
};
/** A setting names a model this machine is not signed in to and no default fits: a run takes the session's own model. */
export const NoModel = {
  render: () => (
    <Interactive
      agents={[
        {
          name: 'po-reviewer',
          description: 'Loaded by a plugin or domain when a session starts.',
          here: { model: 'anthropic/claude-sonnet-5-5' },
        },
      ]}
    />
  ),
};
