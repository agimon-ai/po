// Story fixtures only: runtime code never imports this file.
import type { DomainPluginSummary, DomainSummary } from '../../../../types/webDomainSettings';

export const PANEL_LABEL = 'Codex and Claude plugins';
export const PANEL_DETAIL =
  'Codex and Claude Code plugins: their skills and MCP servers. Put one in a domain to load it where that domain is picked, or switch it on standalone to load it everywhere.';

export const domainsFixture: readonly DomainSummary[] = [
  { name: 'coding', description: 'Writing, reviewing and debugging code', plugins: ['superpowers'] },
  { name: 'design', description: 'UI design and story review', plugins: ['figma', 'superpowers'] },
  { name: 'research', description: 'Reading papers and taking notes', plugins: [] },
];

export const fieldNotesFixture: DomainPluginSummary = {
  name: 'field-notes',
  version: '0.3.0',
  description: 'Turn meeting notes into tasks and follow-ups.',
  origin: { kind: 'uploaded' },
  skills: ['summarize-meeting', 'extract-actions', 'draft-follow-up'],
  mcpServers: ['notion'],
  hooks: 2,
  domains: [],
  enabled: true,
  deletable: true,
};

export const pluginsFixture: readonly DomainPluginSummary[] = [
  {
    name: 'superpowers',
    version: '4.2.0',
    description: 'Planning, debugging and code review skills.',
    origin: { kind: 'marketplace', marketplace: 'superpowers-marketplace' },
    skills: [
      'brainstorming',
      'writing-plans',
      'executing-plans',
      'test-driven-development',
      'systematic-debugging',
      'requesting-code-review',
      'receiving-code-review',
      'verification-before-completion',
      'using-git-worktrees',
      'subagent-driven-development',
      'finishing-a-development-branch',
      'writing-skills',
    ],
    mcpServers: [],
    hooks: 3,
    domains: ['coding', 'design'],
    enabled: true,
    deletable: false,
  },
  {
    name: 'figma',
    version: '1.0.3',
    description: 'Read Figma files, frames and design tokens.',
    origin: { kind: 'uploaded' },
    skills: ['inspect-frame'],
    mcpServers: ['figma'],
    hooks: 0,
    domains: ['design'],
    enabled: false,
    deletable: true,
  },
  fieldNotesFixture,
  {
    name: 'linear',
    version: '2.1.0',
    description: 'Read and update Linear issues.',
    origin: { kind: 'marketplace', marketplace: 'claude-plugins-official' },
    skills: ['triage-issue', 'write-update'],
    mcpServers: ['linear'],
    hooks: 0,
    domains: [],
    enabled: true,
    deletable: false,
  },
];
