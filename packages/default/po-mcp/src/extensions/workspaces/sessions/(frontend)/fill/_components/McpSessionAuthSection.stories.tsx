import { builtinTheme, themeCssVariables } from '@agimon-ai/po-theme';
import { Button } from '@agimon-ai/po-web-components';
/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * finding a bare `const meta`, so it is not named at the point of definition.
 *
 * The servers arrive as the session status string this package publishes, and
 * are built with `formatMcpSessionAuthStatus` rather than a hand-written JSON
 * literal, so a story cannot show a shape the parser would reject.
 */
import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { useState } from 'react';

import { formatMcpSessionAuthStatus, MCP_SESSION_AUTH_STATUS_KEY } from '../../../../../../types/webMcp';
import { McpSecretPrompt } from './McpSecretPrompt';
import { McpSessionAuthSection, SessionInventoryView, SessionServerCard } from './McpSessionAuthSection';

export const PendingOAuth = {
  render: () => (
    <div
      style={{ ...themeCssVariables(builtinTheme('po-nord-dark')!), colorScheme: 'dark' }}
      className="min-h-screen w-screen bg-po-bg"
    >
      <SessionInventoryView title="MCP servers" label="Default" permissionTitle="MCP permissions">
        <ul>
          <SessionServerCard>
            <h4 className="text-base font-semibold text-po-hi">Cloudflare</h4>
            <p className="text-sm text-po-dim">Sign in to use Cloudflare tools in this session.</p>
            <Button variant="primary" asChild className="mt-2 w-full">
              <a href="https://example.test/oauth" target="_blank" rel="noopener noreferrer">
                Sign in with Cloudflare ↗
              </a>
            </Button>
            <div className="flex items-center justify-between">
              <Button variant="ghost" size="sm">
                Copy link
              </Button>
              <Button variant="ghost" size="sm">
                Cancel
              </Button>
            </div>
          </SessionServerCard>
        </ul>
      </SessionInventoryView>
    </div>
  ),
};
/** Deterministic event-driven transport fixture. Never contacts a provider or mutates config. */
function AuthorizationFlowFixture() {
  const [phase, setPhase] = useState<'closed' | 'connecting' | 'needs-auth' | 'connected' | 'failed'>('closed');
  const [lastCommand, setLastCommand] = useState('');
  const [session, setSession] = useState('flow');
  const fixture = slotPropsFixture({ sessionId: session }).props;
  const wireStatus = formatMcpSessionAuthStatus([
    {
      name: 'github',
      state: phase,
      oauthEligible: true,
      oauthAuthorized: phase === 'connected',
      ...(phase === 'needs-auth' ? { authorizationUrl: 'https://example.test/oauth/fixture' } : {}),
    },
  ]);
  return (
    <div className="bg-po-bg p-6">
      <McpSessionAuthSection
        {...fixture}
        statuses={{ [MCP_SESSION_AUTH_STATUS_KEY]: wireStatus ?? '' }}
        sendSessionFrame={(_sessionId, frame) => {
          if (frame.type !== 'prompt' || typeof frame.message !== 'string') return;
          setLastCommand(frame.message);
          setPhase(frame.message.startsWith('/mcp auth ') ? 'connecting' : 'closed');
        }}
      />
      <div className="mt-6 flex flex-col gap-2 border-t border-dashed border-po-border pt-3">
        <span className="text-2xs text-po-dim uppercase tracking-widest">Storybook simulator (not in app UI)</span>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="ghost" data-testid="flow-url" onClick={() => setPhase('needs-auth')}>
            Publish URL
          </Button>
          <Button size="sm" variant="ghost" data-testid="flow-complete" onClick={() => setPhase('connected')}>
            Complete
          </Button>
          <Button size="sm" variant="ghost" data-testid="flow-fail" onClick={() => setPhase('failed')}>
            Fail
          </Button>
          <Button size="sm" variant="ghost" data-testid="flow-session" onClick={() => setSession('other')}>
            Switch session
          </Button>
        </div>
        <output data-testid="flow-command" className="text-2xs text-po-dim">
          {lastCommand}
        </output>
      </div>
    </div>
  );
}

export const AuthorizationFlow = { render: () => <AuthorizationFlowFixture /> };

const status = formatMcpSessionAuthStatus([
  {
    name: 'linear',
    state: 'connected',
    oauthEligible: true,
    oauthAuthorized: true,
    tools: [
      { toolName: 'list_issues', piName: 'linear_list_issues', active: true },
      { toolName: 'create_issue', piName: 'linear_create_issue', active: true },
    ],
  },
  {
    name: 'github',
    state: 'needs-auth',
    oauthEligible: true,
    authorizationUrl: 'https://github.com/login/oauth/authorize?client_id=x',
  },
  { name: 'sentry', state: 'connecting', oauthEligible: true },
  { name: 'notion', state: 'failed', oauthEligible: true },
  { name: 'slack', state: 'disabled', oauthEligible: true },
]);

const slot = slotPropsFixture({
  sessionId: 's1',
  statuses: { [MCP_SESSION_AUTH_STATUS_KEY]: status ?? '' },
  contextInventory: [
    { name: 'linear_list_issues', itemKind: 'tool', source: 'mcp', owner: 'linear', tokens: 1420, active: true },
    { name: 'linear_create_issue', itemKind: 'tool', source: 'mcp', owner: 'linear', tokens: 980, active: true },
    { name: 'linear_search_docs', itemKind: 'tool', source: 'mcp', owner: 'linear', tokens: 610, active: false },
    { name: 'github_list_repos', itemKind: 'tool', source: 'mcp', owner: 'github', tokens: null, active: false },
  ],
}).props;

/** No session focused: every button is disabled, which is the read-only shape. */
const noSession = slotPropsFixture({
  sessionId: null,
  statuses: { [MCP_SESSION_AUTH_STATUS_KEY]: status ?? '' },
}).props;

const meta = {
  title: 'Mcp/McpSessionAuthSection',
  component: McpSessionAuthSection,
  tags: ['style-system', 'mockup'],
};

export default meta;

export const SessionInventory = {
  render: () => (
    <SessionInventoryView
      title="MCP servers"
      label="Production"
      permissionTitle="MCP permissions"
      permissions={<span />}
    >
      <ul>
        <SessionServerCard>
          <div className="flex items-center justify-between">
            <strong className="text-base font-semibold">cloudflare</strong>
            <Button variant="ghost" size="icon" aria-label="Actions for cloudflare">
              ⋮
            </Button>
          </div>
          <p>Sign-in saved for Production</p>
          <p className="text-po-dim">Connected · 2 tools</p>
          <Button variant="ghost" size="sm" className="self-start">
            search
          </Button>
          <Button variant="ghost" size="sm" className="self-start">
            execute
          </Button>
        </SessionServerCard>
      </ul>
    </SessionInventoryView>
  ),
};

export const ServerListStates = {
  render: () => (
    <div className="flex flex-col gap-4 bg-po-bg p-3">
      {['Loading MCP servers…', 'No MCP servers are configured for this session.', 'Could not load MCP servers.'].map(
        (message, index) => (
          <section key={message} className="flex flex-col gap-2 border-b border-po-border px-3 py-3">
            <p className="text-sm font-semibold text-po-dim">External MCP servers Po uses</p>
            <p className="text-sm leading-relaxed text-po-dim">{message}</p>
            {index === 2 ? (
              <Button className="self-start" size="sm" variant="outline">
                Retry
              </Button>
            ) : null}
          </section>
        ),
      )}
    </div>
  ),
};

export const Playground = {
  render: () => (
    <div className="flex flex-col gap-6 bg-po-bg p-6">
      <div className="flex flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">
          five states, with the tools each server contributes
        </span>
        <McpSessionAuthSection {...slot} />
      </div>

      <div className="flex flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">no session focused · nothing actionable</span>
        <McpSessionAuthSection {...noSession} />
      </div>
    </div>
  ),
};

export const Manage = {
  render: () => (
    <div className="bg-po-bg p-6">
      <McpSessionAuthSection
        {...slotPropsFixture({
          sessionId: 's1',
          statuses: {
            [MCP_SESSION_AUTH_STATUS_KEY]:
              formatMcpSessionAuthStatus([{ name: 'scaffold-mcp', state: 'connected' }]) ?? '',
          },
        }).props}
      />
    </div>
  ),
};

export const Accounts = {
  render: () => (
    <div className="bg-po-bg p-6">
      <McpSessionAuthSection
        {...slotPropsFixture({
          sessionId: 'accounts',
          statuses: {
            [MCP_SESSION_AUTH_STATUS_KEY]:
              formatMcpSessionAuthStatus([
                {
                  name: 'personal',
                  state: 'connected',
                  tools: [{ toolName: 'search', piName: 'personal_search', active: true, tokens: 180 }],
                },
                {
                  name: 'work',
                  state: 'connected',
                  tools: [{ toolName: 'search', piName: 'work_search', active: true, tokens: 180 }],
                },
              ]) ?? '',
          },
          contextInventory: [
            { name: 'personal_search', itemKind: 'tool', source: 'mcp', owner: 'personal', tokens: 180, active: true },
            { name: 'work_search', itemKind: 'tool', source: 'mcp', owner: 'work', tokens: 180, active: true },
          ],
        }).props}
      />
    </div>
  ),
};

/** A `${vault:NAME}` the vault does not hold yet: a rose ask with a masked input, not a failure. */
export const NeedsSecret = {
  render: () => (
    <div className="bg-po-bg p-6">
      <McpSessionAuthSection
        {...slotPropsFixture({
          sessionId: 'vault',
          statuses: {
            [MCP_SESSION_AUTH_STATUS_KEY]:
              formatMcpSessionAuthStatus([
                {
                  name: 'linear',
                  state: 'connected',
                  tools: [{ toolName: 'list_issues', piName: 'linear_list_issues', active: true, tokens: 1420 }],
                },
                { name: 'notion', state: 'failed', missingSecrets: ['notion-Authorization'] },
                {
                  name: 'brave-search',
                  state: 'failed',
                  missingSecrets: ['brave-search-BRAVE_API_KEY', 'brave-search-BRAVE_REGION'],
                },
              ]) ?? '',
          },
          contextInventory: [
            {
              name: 'linear_list_issues',
              itemKind: 'tool',
              source: 'mcp',
              owner: 'linear',
              tokens: 1420,
              active: true,
            },
          ],
        }).props}
      />
    </div>
  ),
};

/** The ask while saving, and after the session refused the value with its generic error. */
export const SecretPromptStates = {
  render: () => (
    <div className="flex w-96 flex-col gap-4 bg-po-bg p-6">
      <McpSecretPrompt server="notion" name="notion-Authorization" onSubmit={() => undefined} />
      <McpSecretPrompt server="notion" name="notion-Authorization" pending onSubmit={() => undefined} />
      <McpSecretPrompt
        server="notion"
        name="notion-Authorization"
        error="Po could not save that secret."
        onSubmit={() => undefined}
      />
    </div>
  ),
};
