import type { SettingsSectionContribution } from '@agimon-ai/po-core/web';

import type { ProviderAuthSummary } from '../../../types/auth.ts';
import type {
  RepositorySettingsView,
  SettingsConfigView,
  SettingsPresetsView,
  SettingsRepository,
} from '../../../types/settings.ts';
import { mockStoryRequests, seedStorySession, STORY_WORKSPACE_ID } from '../../components/Story.fixture.tsx';
import { seedTemplateStory, templateConfig } from '../../components/Template.fixture.tsx';
import {
  activateWebPluginWorkspace,
  installHostWebPlugins,
  installWorkspaceWebPlugins,
} from '../../lib/pluginRegistry.ts';

export const repository: SettingsRepository = {
  id: STORY_WORKSPACE_ID,
  name: 'po',
  path: '/workspace/po',
  active: true,
};

export const section: SettingsSectionContribution = {
  id: 'story-settings',
  label: 'Agent defaults',
  detail: 'Review editable, inherited, and read-only values before saving.',
  fields: [
    {
      id: 'name',
      label: 'Session name',
      kind: 'text',
      keyPath: ['review', 'name'],
      detail: 'A descriptive name for a new review.',
    },
    { id: 'limit', label: 'Iteration limit', kind: 'number', keyPath: ['review', 'limit'] },
    { id: 'enabled', label: 'Enable review', kind: 'toggle', keyPath: ['review', 'enabled'] },
    {
      id: 'model',
      label: 'Model',
      kind: 'select',
      keyPath: ['review', 'model'],
      options: [
        { value: 'local', label: 'Local model' },
        { value: 'remote', label: 'Remote model' },
      ],
    },
    { id: 'source', label: 'Configuration source', kind: 'info', keyPath: ['review', 'source'] },
  ],
};

export const config: SettingsConfigView = {
  ...templateConfig,
  values: {
    ...templateConfig.values,
    'review.name': { value: 'Component review', origin: 'host', scope: 'both' },
    'review.limit': { value: '5', origin: 'default', scope: 'both' },
    'review.enabled': { value: 'true', origin: 'host', scope: 'both' },
    'review.model': { value: 'local', origin: 'repository', scope: 'both' },
    'review.source': { value: 'Machine configuration', origin: 'host', scope: 'host' },
  },
};

export const repositorySettings: RepositorySettingsView = {
  repository,
  hash: 'story-repository',
  catalogs: {
    presets: [
      { name: 'copilot', description: 'Interactive development' },
      { name: 'review', description: 'Source review' },
    ],
    domains: [{ name: 'development' }, { name: 'testing' }],
    profiles: [{ name: 'ponytail' }, { name: 'reviewer' }],
  },
  selection: {
    preset: { effective: 'copilot', origin: 'host' },
    domains: { effective: ['development', 'testing'], repository: ['development', 'testing'], origin: 'repository' },
    profile: { effective: 'ponytail', origin: 'default' },
  },
};

const apiKey = { type: 'api_key', label: 'API key' } as const;
const oauth = { type: 'oauth', label: 'Browser sign-in' } as const;

/** A slice of Pi's real catalog: one stored sign-in, one environment key, and the long tail. */
export const providers: ProviderAuthSummary[] = [
  { id: 'openai-codex', name: 'OpenAI Codex', methods: [oauth], authenticated: { type: 'oauth', source: 'stored' } },
  {
    id: 'anthropic',
    name: 'Anthropic',
    methods: [oauth, apiKey],
    authenticated: { type: 'api_key', source: 'ANTHROPIC_API_KEY' },
  },
  { id: 'amazon-bedrock', name: 'Amazon Bedrock', methods: [apiKey] },
  { id: 'ant-ling', name: 'Ant Ling', methods: [apiKey] },
  { id: 'azure-openai-responses', name: 'Azure OpenAI', methods: [apiKey] },
  { id: 'baseten', name: 'Baseten', methods: [apiKey] },
  { id: 'cerebras', name: 'Cerebras', methods: [apiKey] },
  { id: 'cloudflare-ai-gateway', name: 'Cloudflare AI Gateway', methods: [apiKey] },
  { id: 'deepseek', name: 'DeepSeek', methods: [apiKey] },
  { id: 'github-copilot', name: 'GitHub Copilot', methods: [oauth] },
  { id: 'google', name: 'Google Gemini', methods: [oauth, apiKey] },
  { id: 'google-vertex', name: 'Google Vertex AI', methods: [] },
  { id: 'groq', name: 'Groq', methods: [apiKey] },
  { id: 'mistral', name: 'Mistral', methods: [apiKey] },
  { id: 'openrouter', name: 'OpenRouter', methods: [apiKey] },
];

/** Mirrors .po/presets.yaml in this repository, trimmed. */
export const presetsView: SettingsPresetsView = {
  defaultPreset: 'copilot',
  presets: [
    {
      name: 'copilot',
      description:
        'General-purpose coding with delegation, persistent tasks, supervised commands, and structured feedback.',
      layers: [
        { name: 'team', packages: ['po-team'] },
        { name: 'task', packages: ['po-task'] },
        { name: 'source-control', packages: ['po-git'] },
        { name: 'browser', packages: ['po-browse'] },
      ],
    },
    {
      name: 'minimal',
      description: 'Lean preset with Team delegation and persistent tasks.',
      layers: [
        { name: 'team', packages: ['po-team'] },
        { name: 'task', packages: ['po-task'] },
      ],
    },
    { name: 'examples', description: 'Layer-free base for the plugin and workflow examples.', layers: [] },
  ],
  alwaysIncluded: ['po-codemode', 'po-help', 'po-runner', 'po-read', 'po-edit', 'po-log', 'po-mcp'],
  hash: 'story-modes-hash',
};
export function seedSettingsStory(responses: Readonly<Record<string, unknown>> = {}): void {
  seedStorySession();
  seedTemplateStory();
  mockStoryRequests({
    'GET /api/settings': config,
    [`GET /api/workspaces/${STORY_WORKSPACE_ID}/settings`]: config,
    'GET /api/settings/repositories': { repositories: [repository] },
    [`GET /api/workspaces/${STORY_WORKSPACE_ID}/settings/repository`]: repositorySettings,
    'GET /api/settings/images': { autoResize: true, maxDimension: 1568, minDimension: 256, maxAllowedDimension: 2048 },
    'GET /api/settings/presets': presetsView,
    'GET /api/plugins/po/providers': { providers },
    // Provider sharing is optional; without this the providers page logs a missing fixture.
    'GET /api/plugins/gateway/settings': { providers: [], peers: [], editable: false },
    ...responses,
  });
}

/** A voice-shaped grouped section: radio cards, a sign-in row, and titled groups. */
export const groupedSection: SettingsSectionContribution = {
  id: 'voice',
  label: 'voice',
  detail: 'Talk with Po in two ways. Pick what new sessions start with; switch from the Voice panel while voice runs.',
  groups: [
    { id: 'start', label: 'New sessions start with', detail: 'Press v e in a session to start voice.' },
    {
      id: 'live',
      label: 'Live conversation',
      detail: 'Live handles the talking. Po still does the work in your session.',
      signInProvider: 'openai-codex',
    },
    {
      id: 'daily',
      label: 'Daily work',
      detail: 'Listens with a transcriber on this computer. Dictation from the composer uses the same transcriber.',
    },
    { id: 'narration', label: 'Narration', detail: 'How daily work corrects what it heard and speaks back.' },
  ],
  fields: [
    {
      id: 'mode',
      label: 'New sessions start with',
      kind: 'select',
      keyPath: ['voice', 'mode'],
      group: 'start',
      presentation: 'cards',
      defaultValue: 'legacy',
      options: [
        {
          value: 'live',
          label: 'Live conversation',
          detail: 'Experimental. Back-and-forth talk that answers as you speak. Best for thinking out loud with Po.',
        },
        {
          value: 'legacy',
          label: 'Daily work',
          detail: 'Say a request, Po transcribes it on this computer and narrates as it works. Best while Po is busy.',
        },
      ],
    },
    {
      id: 'live-voice',
      label: 'Voice',
      kind: 'select',
      keyPath: ['voice', 'live', 'voice'],
      group: 'live',
      placeholder: 'Default (cove)',
      options: ['cove', 'juniper', 'maple'].map((value) => ({ value, label: value })),
    },
    {
      id: 'live-model',
      label: 'Model',
      kind: 'text',
      keyPath: ['voice', 'live', 'model'],
      group: 'live',
      placeholder: 'gpt-live-1-codex',
    },
    {
      id: 'engine',
      label: 'Transcriber',
      kind: 'select',
      keyPath: ['voice', 'engine'],
      group: 'daily',
      detail: 'Auto uses the first one it finds.',
      options: ['auto', 'whisper-cpp', 'openai-whisper', 'mlx-whisper'].map((value) => ({ value, label: value })),
    },
    {
      id: 'language',
      label: 'Language',
      kind: 'text',
      keyPath: ['voice', 'language'],
      group: 'daily',
      placeholder: 'en',
    },
    {
      id: 'narration-voice',
      label: 'Narration voice',
      kind: 'text',
      keyPath: ['voice', 'autoCapture', 'tts', 'voice'],
      group: 'narration',
    },
  ],
};

export const groupedConfig: SettingsConfigView = {
  ...templateConfig,
  values: {
    ...templateConfig.values,
    'voice.mode': { origin: 'default', scope: 'host' },
    'voice.live.voice': { origin: 'default', scope: 'host' },
    'voice.live.model': { origin: 'default', scope: 'host' },
    'voice.engine': { value: 'auto', origin: 'host', scope: 'both' },
    'voice.language': { origin: 'default', scope: 'both' },
    'voice.autoCapture.tts.voice': { origin: 'default', scope: 'both' },
  },
};

export const poSignIn: ProviderAuthSummary = {
  id: 'openai-codex',
  name: 'OpenAI Codex',
  methods: [oauth],
};

/** One voice page offered for the host and for the story workspace: Settings lists it once. */
export function seedPairedScopeStory(): void {
  seedSettingsStory();
  installHostWebPlugins([{ id: 'voice', host: { settingsSections: [groupedSection] } }]);
  installWorkspaceWebPlugins(STORY_WORKSPACE_ID, [{ id: 'voice', workspace: { settingsSections: [groupedSection] } }]);
  activateWebPluginWorkspace(STORY_WORKSPACE_ID);
}
