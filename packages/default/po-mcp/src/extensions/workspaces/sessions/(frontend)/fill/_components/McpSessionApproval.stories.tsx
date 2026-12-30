/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * finding a bare `const meta`, so it is not named at the point of definition.
 *
 * The per-session "run tools that change data without asking" switch, the last
 * row under the session's MCP servers. The section reads both statuses the
 * runtime publishes, built here with the package's own formatters.
 */
import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';

import {
  formatMcpSessionApprovalStatus,
  formatMcpSessionAuthStatus,
  MCP_SESSION_APPROVAL_STATUS_KEY,
  MCP_SESSION_AUTH_STATUS_KEY,
  type McpSessionApprovalStatus,
} from '../../../../../../types/webMcp';
import { McpSessionApprovalRow } from './McpSessionApprovalRow';
import { McpSessionAuthSection } from './McpSessionAuthSection';

const servers =
  formatMcpSessionAuthStatus([
    {
      name: 'linear',
      state: 'connected',
      oauthEligible: true,
      oauthAuthorized: true,
      tools: [
        { toolName: 'list_issues', piName: 'linear_list_issues', active: true, tokens: 1420 },
        { toolName: 'create_issue', piName: 'linear_create_issue', active: true, tokens: 980 },
      ],
    },
    { name: 'notion', state: 'needs-auth', oauthEligible: true },
  ]) ?? '';

function Panel({ status }: { status: McpSessionApprovalStatus }) {
  const slot = slotPropsFixture({
    sessionId: 's1',
    statuses: {
      [MCP_SESSION_AUTH_STATUS_KEY]: servers,
      [MCP_SESSION_APPROVAL_STATUS_KEY]: formatMcpSessionApprovalStatus(status),
    },
    contextInventory: [
      { name: 'linear_list_issues', itemKind: 'tool', source: 'mcp', owner: 'linear', tokens: 1420, active: true },
      { name: 'linear_create_issue', itemKind: 'tool', source: 'mcp', owner: 'linear', tokens: 980, active: true },
    ],
  }).props;
  return (
    <div className="w-96 bg-po-bg">
      <McpSessionAuthSection {...slot} />
    </div>
  );
}

const meta = {
  title: 'Mcp/McpSessionApproval',
  component: McpSessionApprovalRow,
  tags: ['style-system'],
};

export default meta;

/** The default: both switches off, so tools that change data ask first. */
export const Playground = { render: () => <Panel status={{ host: false, session: false }} /> };

/** Turned on for this session only, the same as `/mcp approve on`. */
export const SessionOn = { render: () => <Panel status={{ host: false, session: true }} /> };

/** The Po-wide setting is on, so this switch shows on and points there instead of fighting it. */
export const HostOn = { render: () => <Panel status={{ host: true, session: false }} /> };
