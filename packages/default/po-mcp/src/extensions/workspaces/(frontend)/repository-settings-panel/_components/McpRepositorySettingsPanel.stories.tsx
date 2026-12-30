/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * finding a bare `const meta`, so it is not named at the point of definition.
 *
 * The panel reads its catalog through the `request` prop, so this story answers
 * that one route instead of stubbing anything host. The catalog is typed as
 * McpRepositoryCatalog, so a change to the wire shape breaks the story.
 *
 * The matcher names the mount and the route, not the scope in front of them:
 * the real URL is workspace-scoped, and the `/api/plugins/mcp/...` this used to
 * look for never occurred, so the story rendered the panel's failure state
 * while claiming to show a synced catalog.
 *
 * Only one panel is given a repository: the settings store is a module
 * singleton keyed by repository id, so two loaded panels would fight over it.
 */
import type { RepositorySettingsPanelProps } from '@agimon-ai/po-core/web';
import { SettingsDescription, SettingsHeader, SettingsPage, SettingsTitle } from '@agimon-ai/po-web-components';

import type { McpRepositoryCatalog } from '../../../../../types/webMcp';
import { McpRepositorySettingsPanel } from './McpRepositorySettingsPanel';

const catalog: McpRepositoryCatalog = {
  repositoryId: 'repo-1',
  sync: { fresh: true, reasons: [] },
  servers: [
    {
      name: 'linear',
      state: 'connected',
      source: 'cached',
      credentialPresent: true,
      management: {
        owner: 'repository',
        source: { kind: 'repository' },
        target: 'https://mcp.linear.app/mcp',
        kind: 'remote',
        canEdit: true,
        canRemove: true,
        revision: 'c'.repeat(64),
      },
      tools: [
        { name: 'list_issues', piName: 'linear_list_issues', description: 'List issues for a team' },
        { name: 'create_issue', piName: 'linear_create_issue', description: 'Open a new issue' },
      ],
    },
    {
      name: 'github',
      state: 'needs-auth',
      source: 'live',
      credentialPresent: false,
      management: {
        owner: 'plugin',
        source: { kind: 'plugin', pluginId: 'a'.repeat(64), pluginName: 'design' },
        target: 'https://api.githubcopilot.com/mcp',
        kind: 'remote',
        canEdit: true,
        canRemove: true,
        revision: 'd'.repeat(64),
      },
      tools: [],
      error: 'The saved credential expired on 2025-06-01.',
    },
    {
      name: 'sentry',
      state: 'not-connected',
      source: 'configured',
      credentialPresent: false,
      tools: [],
      management: {
        owner: 'read-only',
        source: { kind: 'plugin', pluginId: 'e'.repeat(64), pluginName: 'observability' },
        readOnlyReason: 'Installed plugin, managed by its package.',
        canEdit: false,
        canRemove: false,
      },
    },
  ],
  targets: [{ kind: 'repository' }, { kind: 'plugin', pluginId: 'a'.repeat(64), pluginName: 'design' }],
  droppedServers: ['internal-shell'],
  diagnostics: ['stdio server "internal-shell" is not on the install allowlist'],
};

const request: RepositorySettingsPanelProps['request'] = (input) =>
  Promise.resolve(
    input.includes('/plugins/mcp/repository')
      ? new Response(JSON.stringify(catalog), { status: 200, headers: { 'content-type': 'application/json' } })
      : new Response('{}', { status: 404, headers: { 'content-type': 'application/json' } }),
  );

const repository = { id: 'repo-1', name: 'po', path: '/Users/dev/workspace/po', active: true };

const meta = {
  title: 'Mcp/McpRepositorySettingsPanel',
  component: McpRepositorySettingsPanel,
  tags: ['style-system'],
};

export default meta;

export const Playground = {
  render: () => (
    <div className="flex flex-col gap-6 bg-po-bg p-6">
      <div className="flex flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">a synced catalog</span>
        <McpRepositorySettingsPanel repository={repository} request={request} requestWithStepUp={request} />
      </div>

      <div className="flex flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">no repository selected</span>
        <McpRepositorySettingsPanel repository={null} request={request} requestWithStepUp={request} />
      </div>
    </div>
  ),
};

/** The panel as the settings host frames it: the page title and description above, in the 720px column. */
export const InSettings = {
  render: () => (
    <div className="min-h-screen bg-po-bg px-8 py-10">
      <SettingsPage className="mx-auto max-w-[720px]">
        <SettingsHeader>
          <SettingsTitle>MCP servers</SettingsTitle>
          <SettingsDescription>
            The MCP servers this repository's sessions can use, what each one offers, and where to sign in.
          </SettingsDescription>
        </SettingsHeader>
        <McpRepositorySettingsPanel repository={repository} request={request} requestWithStepUp={request} />
      </SettingsPage>
    </div>
  ),
};
