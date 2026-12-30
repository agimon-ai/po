/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * finding a bare `const meta`, so it is not named at the point of definition.
 *
 * The Po-wide "run tools that change data without asking" preference on
 * Settings > MCP servers, above the real Servers section. The Servers section
 * is answered by a fixed request so the story never reads a config file.
 */
import type { SettingsPanelProps } from '@agimon-ai/po-core/web';

import { McpApprovalSettingsView, type McpApprovalSettingsViewProps } from './McpApprovalSettings';
import { McpHostServersSection } from './McpHostSettingsPanel';

const servers = {
  servers: [
    { name: 'linear', kind: 'remote', target: 'https://mcp.linear.app/mcp' },
    { name: 'notion', kind: 'remote', target: 'https://mcp.notion.com/mcp' },
  ],
};

const request: SettingsPanelProps['request'] = (input) =>
  Promise.resolve(
    String(input).includes('/servers/host')
      ? new Response(JSON.stringify(servers), { status: 200, headers: { 'content-type': 'application/json' } })
      : new Response('{}', { status: 404, headers: { 'content-type': 'application/json' } }),
  );

const panelProps = { request, requestWithStepUp: request } as unknown as SettingsPanelProps;

function Page(props: McpApprovalSettingsViewProps) {
  return (
    <div className="flex max-w-3xl flex-col gap-8 bg-po-bg p-6">
      <McpApprovalSettingsView {...props} />
      <McpHostServersSection {...panelProps} />
    </div>
  );
}

const meta = {
  title: 'Mcp/McpApprovalSettings',
  component: McpApprovalSettingsView,
  tags: ['style-system'],
};

export default meta;

/** The default: tools that change data ask first. */
export const Playground = { render: () => <Page checked={false} /> };

/** The person chose to skip the question everywhere; the jade edge marks a non-default value. */
export const On = { render: () => <Page checked /> };

/** The save is in flight: the switch holds its new value and waits. */
export const Saving = { render: () => <Page checked busy /> };

/** The save failed: say what that means for sessions and offer one retry. */
export const SaveFailed = {
  render: () => (
    <Page
      checked={false}
      error="Po couldn't save this just now, so sessions still ask first."
      onRetry={() => undefined}
    />
  ),
};
