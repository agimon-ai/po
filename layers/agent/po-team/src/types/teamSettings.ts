/** Host-neutral descriptors for config.yaml root subagent defaults. */
export const TEAM_CONFIG_SECTION_ID = 'team';

/** Mirrors PO_PLANNING_THINKING_LEVELS, pinned by the contribution test without a browser runtime import. */
export const TEAM_THINKING_LEVELS: readonly string[] = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

/** The session API's base path, for runs. */
export const TEAM_API_BASE_PATH = 'team';
/** The settings API's base path, host and workspace. Sessions also mount workspace routes, so it cannot share `team`. */
export const TEAM_SETTINGS_API_BASE_PATH = 'team-settings';
/** The agents a settings page can choose models for, at the mount's scope. */
export const TEAM_AGENTS_ROUTE = '/agents';

export interface TeamSettingsAgent {
  name: string;
  /** Empty for a name config.yaml sets that no agent file here defines, such as a plugin agent. */
  description: string;
  /** The model its agent file names, used when no setting picks one. */
  model?: string;
}

export interface TeamSettingsAgentsView {
  agents: TeamSettingsAgent[];
}

/** Which config.yaml the Agent models page edits; the workspace the page sits in decides it. */
export type TeamAgentModelsScope = 'host' | 'repository';
export type TeamAgentModelSource = 'agent file' | 'agent setting' | 'team default' | 'pi settings';
export type TeamAgentModelKey = 'model' | 'thinking';

export interface TeamAgentModelRow {
  name: string;
  description: string;
  /** What a new session runs this agent on today, and why. */
  runsOn?: { model: string; from: TeamAgentModelSource };
  /** What this scope's config.yaml sets for the agent. */
  here?: { model?: string; thinking?: string };
  /** Editing repository while host sets this agent, so clearing here falls back to host. */
  fromHost?: boolean;
}

/** A value sets the key, null clears it, an absent key is untouched. */
export type TeamAgentModelDraft = Partial<Record<TeamAgentModelKey, string | null>>;

export interface TeamAgentModelOption {
  value: string;
  label: string;
  group?: string;
}

export interface TeamSettingShape {
  readonly id: string;
  readonly label: string;
  readonly keyPath: readonly string[];
  readonly placeholder: string;
  readonly detail: string;
  readonly options?: readonly string[];
  readonly models?: boolean;
}

export const TEAM_SETTING_SHAPES: readonly TeamSettingShape[] = [
  {
    id: 'model',
    label: 'Default model',
    keyPath: ['subagents', 'model'],
    placeholder: 'Inherit existing defaults',
    detail: 'Model used when the agent frontmatter does not set one.',
    models: true,
  },
  {
    id: 'thinking',
    label: 'Default thinking',
    keyPath: ['subagents', 'thinking'],
    placeholder: 'Inherit',
    detail: 'Thinking level used when the agent frontmatter does not set one. Off disables thinking by default.',
    options: TEAM_THINKING_LEVELS,
  },
  {
    id: 'fallbackModels',
    label: 'Fallback models',
    keyPath: ['subagents', 'fallbackModels'],
    placeholder: 'provider/model:thinking, provider/model',
    detail: 'Comma-separated model specs, tried in order. Each may include a :thinking suffix.',
  },
  {
    id: 'excludeTools',
    label: 'Excluded tools',
    keyPath: ['subagents', 'excludeTools'],
    placeholder: 'tool-one, tool-two',
    detail: 'Comma-separated tool names added to the layer exclusions. Existing restrictions still apply.',
  },
];
