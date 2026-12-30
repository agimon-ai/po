import fs from 'node:fs';
import os from 'node:os';

import type { PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';
import { renderPlugin, slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { describe, expect, it, vi } from 'vitest';

import { McpSessionAuthSection } from '../../src/extensions/workspaces/sessions/(frontend)/fill/_components/McpSessionAuthSection';
import {
  requestMcpSessionAuthorization,
  requestMcpSessionAutoApprove,
  requestMcpSessionUnauthorize,
} from '../../src/extensions/workspaces/sessions/(frontend)/fill/_lib/mcpSessionCommands';
import { McpSession } from '../../src/services/mcpSession';
import { createMcpServerRuntime } from '../../src/services/serverRuntime';
import { sessionConfigEnvironment } from '../../src/services/sessionConfig';
import {
  formatMcpSessionApprovalStatus,
  formatMcpSessionAuthStatus,
  MCP_SESSION_APPROVAL_STATUS_KEY,
  MCP_SESSION_AUTH_STATUS_KEY,
  parseMcpSessionAuthStatus,
} from '../../src/types/webMcp';
import { hostFs, path } from '../hostPath';

describe('MCP live-session authorization status', () => {
  it('renders the real server-produced status before any MCP connection or tool discovery', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-mcp-web-contract-'));
    // Keep real config collection and publication, replacing only detached network startup.
    const configure = vi.spyOn(McpSession.prototype, 'reconfigure').mockImplementation(async function (
      this: McpSession,
      config,
    ) {
      await this.install(config);
    });
    let stop: (() => void | Promise<void>) | undefined;
    try {
      fs.writeFileSync(
        path.join(root, '.mcp.json'),
        JSON.stringify({
          mcpServers: { example: { command: 'unused-fixture' }, pending: { command: 'unused-fixture' } },
        }),
      );
      const statuses: Record<string, string> = {};
      const execution = {
        cwd: root,
        repoRoot: root,
        sessionId: 'web-contract',
        selection: { preset: 'default', domains: [], activeLayers: [] },
        session: { entriesNewestFirst: () => [], appendCustomEntry: async () => undefined },
        environment: sessionConfigEnvironment({ repoRoot: root, stagingDirectory: path.join(root, 'staging') }),
        client: {
          notify: vi.fn(),
          request: vi.fn(),
          setStatus: (key: string, value?: string) => {
            if (value === undefined) delete statuses[key];
            else statuses[key] = value;
          },
        },
      } as unknown as PoHeadlessExecutionContext;
      const runtime = createMcpServerRuntime(
        path,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        () => hostFs,
      );
      const api = runtime.api[0]!.start({ scope: 'session', onNotice: () => undefined });
      // The Context tab can open before the activity restores the selected environment.
      const read = () => api.fetch(new Request('http://session/servers'));
      const first = read();
      stop = await runtime.activities[0]!.start(execution);
      const inventory = await first;
      expect(inventory.status).toBe(200);
      expect(await inventory.json()).toMatchObject({
        enabled: true,
        servers: expect.arrayContaining([
          expect.objectContaining({ name: 'example', state: 'not-connected' }),
          expect.objectContaining({ name: 'pending', state: 'not-connected' }),
        ]),
      });
      const rendered = renderPlugin(
        McpSessionAuthSection,
        slotPropsFixture({
          sessionId: execution.sessionId,
          statuses,
        }).props,
      );
      expect(rendered.error).toBeUndefined();
      expect(rendered.html).toContain('context-mcp-auth');
      expect(rendered.html).toContain('Actions for example');
      expect(rendered.html).toContain('Actions for pending');
      // A healthy catalog is not torn down when the tab reopens.
      await read();
      expect(configure).toHaveBeenCalledTimes(1);
      fs.writeFileSync(path.join(root, '.mcp.json'), JSON.stringify({ mcpServers: {} }));
      await runtime.session.install({ repoRoot: root, stagingDirectory: path.join(root, 'staging') });
      expect(runtime.session.getServers()).toHaveLength(0);
      fs.writeFileSync(path.join(root, '.mcp.json'), JSON.stringify({ mcpServers: { late: { command: 'unused' } } }));
      expect(await (await read()).json()).toMatchObject({ servers: [{ name: 'late' }] });
    } finally {
      await stop?.();
      configure.mockRestore();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  it('serializes connected completion and safe authorization URLs without diagnostics', () => {
    const authorizationUrl = 'https://auth.example.test/authorize?state=waiting';
    const status = formatMcpSessionAuthStatus([
      { name: 'ready', state: 'connected', error: 'not part of the wire contract' },
      { name: 'github', state: 'needs-auth', authorizationUrl, error: 'token=secret' },
    ]);

    expect(parseMcpSessionAuthStatus(status)).toEqual([
      { name: 'ready', state: 'connected' },
      { name: 'github', state: 'needs-auth', authorizationUrl },
    ]);
    expect(status).not.toContain('secret');
    expect(formatMcpSessionAuthStatus([])).toBeUndefined();
  });

  it.each([
    'javascript:alert(1)',
    'file:///tmp/secret',
    'https://user:password@auth.example.test/',
    'https://user@auth.example.test/',
    'https://auth.example.test/\nredirect',
    `https://auth.example.test/${String.fromCharCode(127)}`,
    `https://auth.example.test/${'a'.repeat(8192)}`,
    '/relative',
    123,
    null,
  ])('rejects unsafe authorization URL %s', (authorizationUrl) => {
    const row = { name: 'github', state: 'needs-auth', authorizationUrl };
    expect(parseMcpSessionAuthStatus(JSON.stringify([row]))).toBeUndefined();
    expect(parseMcpSessionAuthStatus(formatMcpSessionAuthStatus([row]))).toEqual([
      { name: 'github', state: 'needs-auth' },
    ]);
  });

  it('accepts HTTP callback authorization pages', () => {
    const rows = [{ name: 'local', state: 'connecting', authorizationUrl: 'http://localhost:8080/authorize' }];
    expect(parseMcpSessionAuthStatus(formatMcpSessionAuthStatus(rows))).toEqual(rows);
  });

  it('keeps undiscovered and failed servers visible without exposing diagnostics', () => {
    const servers = [
      { name: 'agiflow-mcp', state: 'not-connected', tools: [] },
      { name: 'boomlink-mcp', state: 'failed', tools: [], error: 'token=secret' },
      { name: 'pending', state: 'connecting', tools: [] },
    ];
    const status = formatMcpSessionAuthStatus(servers);
    expect(parseMcpSessionAuthStatus(status)).toEqual(servers.map(({ name, state }) => ({ name, state })));
    expect(status).not.toContain('secret');
  });

  it('treats absent and browser-cleared statuses as absent and rejects malformed rows', () => {
    expect(parseMcpSessionAuthStatus(undefined)).toBeUndefined();
    expect(parseMcpSessionAuthStatus('')).toBeUndefined();
    expect(parseMcpSessionAuthStatus('   ')).toBeUndefined();
    expect(parseMcpSessionAuthStatus('not json')).toBeUndefined();
    expect(parseMcpSessionAuthStatus(JSON.stringify([{ name: 'github', state: 'unknown' }]))).toBeUndefined();
    expect(
      parseMcpSessionAuthStatus(JSON.stringify([{ name: 'github', state: 'needs-auth', error: 'secret' }])),
    ).toBeUndefined();
    expect(parseMcpSessionAuthStatus(JSON.stringify([{ name: 'github\n', state: 'needs-auth' }]))).toBeUndefined();
    expect(
      parseMcpSessionAuthStatus(
        JSON.stringify([
          { name: 'github', state: 'needs-auth' },
          { name: 'github', state: 'needs-auth' },
        ]),
      ),
    ).toBeUndefined();
    expect(
      parseMcpSessionAuthStatus(
        JSON.stringify(Array.from({ length: 129 }, (_, index) => ({ name: `server-${index}`, state: 'needs-auth' }))),
      ),
    ).toBeUndefined();
  });

  it.each([{}, [], [null], [42], [[]], [{ state: 'connected' }], [{ name: ' ', state: 'connected' }]])(
    'rejects malformed connected-server status %j',
    (value) => {
      expect(parseMcpSessionAuthStatus(JSON.stringify(value))).toBeUndefined();
    },
  );

  it('retains connected servers when an unrecognized runtime state is omitted', () => {
    expect(
      parseMcpSessionAuthStatus(
        formatMcpSessionAuthStatus([
          { name: 'ready', state: 'connected' },
          { name: 'unsupported', state: 'unknown' },
        ]),
      ),
    ).toEqual([{ name: 'ready', state: 'connected' }]);
  });

  it('accepts terminal ANSI decoration around a valid status', () => {
    const escape = String.fromCharCode(27);
    const status = JSON.stringify([{ name: 'github', state: 'needs-auth' }]);

    expect(parseMcpSessionAuthStatus(`${escape}[33m${status}${escape}[0m`)).toEqual([
      { name: 'github', state: 'needs-auth' },
    ]);
  });
});

describe('MCP session authorization Context section', () => {
  it('offers Authorize for eligible disconnected servers before discovery', () => {
    const status = formatMcpSessionAuthStatus([
      { name: 'cloudflare', state: 'not-connected', oauthEligible: true },
      { name: 'static', state: 'not-connected', oauthEligible: false },
    ]);
    const rendered = renderPlugin(
      McpSessionAuthSection,
      slotPropsFixture({ statuses: { [MCP_SESSION_AUTH_STATUS_KEY]: status! } }).props,
    );
    expect(rendered.error).toBeUndefined();
    expect(rendered.html).toContain('aria-label="Authorize cloudflare"');
    expect(rendered.html).not.toContain('aria-label="Authorize static"');
  });
  it('does not claim authorization before checking the current account', () => {
    const status = formatMcpSessionAuthStatus([
      { name: 'oauth', state: 'connected', oauthEligible: true, oauthAuthorized: true },
      { name: 'anonymous', state: 'connected', oauthEligible: true, oauthAuthorized: false },
      { name: 'local', state: 'connected', oauthEligible: false },
      { name: 'retired', state: 'closed', oauthEligible: true, oauthAuthorized: true },
    ]);
    const rendered = renderPlugin(
      McpSessionAuthSection,
      slotPropsFixture({ statuses: { [MCP_SESSION_AUTH_STATUS_KEY]: status! } }).props,
    );
    expect(rendered.error).toBeUndefined();
    expect(rendered.html).not.toContain('Authorized');
  });

  it('requests explicit unauthorization without removing configuration', () => {
    const send = vi.fn();
    requestMcpSessionUnauthorize(send, 'session-1', 'github');
    expect(send).toHaveBeenCalledWith('session-1', { type: 'prompt', message: '/mcp unauthorize github' });
  });

  it('renders one action per needs-auth server', () => {
    const status = JSON.stringify([
      { name: 'github', state: 'needs-auth' },
      { name: 'linear', state: 'needs-auth' },
    ]);
    const rendered = renderPlugin(
      McpSessionAuthSection,
      slotPropsFixture({ statuses: { [MCP_SESSION_AUTH_STATUS_KEY]: status } }).props,
    );

    expect(rendered.error).toBeUndefined();
    expect(rendered.includes('MCP servers')).toBe(true);
    expect(rendered.includes('Checking sign-in')).toBe(true);
    expect(rendered.includes('github')).toBe(true);
    expect(rendered.includes('linear')).toBe(true);
    expect(rendered.html.match(/>Sign in<\/button>/gu)).toHaveLength(2);
    expect(rendered.html).toContain('aria-label="Authorize github"');
  });

  it('keeps a pending flow inline and never starts a second sign-in from its row', () => {
    const status = formatMcpSessionAuthStatus([
      {
        name: 'cloudflare',
        state: 'needs-auth',
        oauthEligible: true,
        authorizationUrl: 'https://example.test/authorize',
      },
      { name: 'linear', state: 'failed', oauthEligible: true },
    ]);
    const rendered = renderPlugin(
      McpSessionAuthSection,
      slotPropsFixture({ sessionId: 's1', statuses: { [MCP_SESSION_AUTH_STATUS_KEY]: status! } }).props,
    );
    expect(rendered.error).toBeUndefined();
    expect(rendered.html).not.toContain('aria-label="Authorize cloudflare"');
    expect(rendered.html).toContain('Waiting for you to complete authorization.');
    expect(rendered.html).toContain('href="https://example.test/authorize"');
    expect(rendered.html).toContain('copy link');
    expect(rendered.html).toContain('aria-label="Authorize linear"');
    expect(rendered.html).toContain('Could not verify this connection.');
  });
  it('keeps undiscovered and failed servers actionable without assuming OAuth eligibility', () => {
    const status = formatMcpSessionAuthStatus([
      { name: 'agiflow-mcp', state: 'not-connected', tools: [] },
      { name: 'boomlink-mcp', state: 'failed', tools: [] },
    ]);
    const rendered = renderPlugin(
      McpSessionAuthSection,
      slotPropsFixture({ statuses: { [MCP_SESSION_AUTH_STATUS_KEY]: status! } }).props,
    );
    expect(rendered.error).toBeUndefined();
    expect(rendered.html).toContain('aria-label="Actions for agiflow-mcp"');
    expect(rendered.html).toContain('aria-label="Actions for boomlink-mcp"');
    expect(rendered.includes('not connected')).toBe(true);
    expect(rendered.includes('failed')).toBe(true);
  });

  it('nests each MCP tool beneath its owning server and reports empty discovery', () => {
    const status = formatMcpSessionAuthStatus([
      { name: 'pencil', state: 'connected' },
      { name: 'agiflow-mcp', state: 'connected' },
    ]);
    const rendered = renderPlugin(
      McpSessionAuthSection,
      slotPropsFixture({
        statuses: { [MCP_SESSION_AUTH_STATUS_KEY]: status! },
        contextInventory: [
          { name: 'pencil_execute', itemKind: 'tool', source: 'mcp', owner: 'pencil', tokens: 320, active: true },
          { name: 'read', itemKind: 'tool', source: 'extension', owner: 'po-read', tokens: 100, active: true },
        ],
      }).props,
    );
    expect(rendered.error).toBeUndefined();
    expect(rendered.html).toContain('aria-label="pencil tools and skills"');
    expect(rendered.includes('pencil_execute')).toBe(true);
    expect(rendered.includes('~320')).toBe(true);
    expect(rendered.includes('read')).toBe(false);
    expect(rendered.includes('no tools or skills reported')).toBe(true);
  });

  it('shows registered names and hypothetical schema cost when tools are not emitted', () => {
    const status = formatMcpSessionAuthStatus([
      {
        name: 'boomlink-mcp',
        state: 'connected',
        tools: [
          { toolName: 'send_link', piName: 'boomlink_mcp_send_link', active: true, tokens: 212 },
          { toolName: 'withheld', active: false },
        ],
      },
    ]);
    expect(parseMcpSessionAuthStatus(status)).toEqual([
      {
        name: 'boomlink-mcp',
        state: 'connected',
        tools: [{ name: 'send_link', piName: 'boomlink_mcp_send_link', tokens: 212 }],
      },
    ]);
    const rendered = renderPlugin(
      McpSessionAuthSection,
      slotPropsFixture({ statuses: { [MCP_SESSION_AUTH_STATUS_KEY]: status! } }).props,
    );
    expect(rendered.error).toBeUndefined();
    expect(rendered.html).toContain('data-testid="context-mcp-reachable-boomlink-mcp-send_link"');
    expect(rendered.includes('1 available tool, not in context')).toBe(true);
    expect(rendered.includes('boomlink_mcp_send_link')).toBe(true);
    expect(rendered.includes('(~212)')).toBe(true);
    expect(rendered.includes('withheld')).toBe(false);
    expect(rendered.includes('no tools or skills reported')).toBe(false);
  });

  it('shows two configured accounts and enables schema details through exact registered mappings', () => {
    const status = formatMcpSessionAuthStatus(
      ['personal', 'work'].map((name) => ({
        name,
        state: 'connected',
        tools: [{ toolName: 'search', piName: `${name}_search`, active: true, tokens: 180 }],
      })),
    );
    const rendered = renderPlugin(
      McpSessionAuthSection,
      slotPropsFixture({
        statuses: { [MCP_SESSION_AUTH_STATUS_KEY]: status! },
        contextInventory: ['personal', 'work'].map((owner) => ({
          name: `${owner}_search`,
          itemKind: 'tool',
          source: 'mcp',
          owner,
          tokens: 180,
          active: true,
        })),
      }).props,
    );
    expect(rendered.error).toBeUndefined();
    for (const name of ['personal', 'work']) {
      expect(rendered.html).toContain(`aria-label="Actions for ${name}"`);
      expect(rendered.html).toContain(`aria-label="Open schema for ${name}_search"`);
      expect(rendered.html).toMatch(
        new RegExp(`<button(?![^>]*\\sdisabled(?:=|\\s|>))[^>]*data-testid="context-mcp-tool-${name}_search"`),
      );
    }
    expect(rendered.html.match(/>~180<\/span>/gu)).toHaveLength(2);
    expect(rendered.html).not.toContain('not in context');
    expect(rendered.html).not.toContain('via mcp_use');
    const send = vi.fn();
    requestMcpSessionAuthorization(send, 'session-1', 'work');
    expect(send).toHaveBeenCalledWith('session-1', { type: 'prompt', message: '/mcp auth work' });
  });

  it.each(['', 'work\nsearch', 'a'.repeat(257), 42])('rejects malformed registered tool identity %j', (piName) => {
    expect(
      parseMcpSessionAuthStatus(
        JSON.stringify([{ name: 'work', state: 'connected', tools: [{ name: 'search', piName }] }]),
      ),
    ).toBeUndefined();
  });

  it('rejects a status whose tool list is not a list of names', () => {
    const raw = JSON.stringify([{ name: 'boomlink-mcp', state: 'connected', tools: ['send_link'] }]);
    expect(parseMcpSessionAuthStatus(raw)).toBeUndefined();
  });

  it('keeps a connected zero-tool server visible and offers management', () => {
    const status = formatMcpSessionAuthStatus([{ name: 'agiflow-mcp', state: 'connected', tools: [] }]);
    const rendered = renderPlugin(
      McpSessionAuthSection,
      slotPropsFixture({ statuses: { [MCP_SESSION_AUTH_STATUS_KEY]: status! } }).props,
    );
    expect(rendered.error).toBeUndefined();
    expect(rendered.includes('agiflow-mcp')).toBe(true);
    expect(rendered.includes('Connected')).toBe(true);
    expect(rendered.html).toContain('aria-label="Actions for agiflow-mcp"');
    expect(rendered.html).not.toContain('aria-label="Authorize agiflow-mcp"');
  });

  it.each([
    { sessionId: null, state: 'connected' },
    { sessionId: 'session-1', state: 'disabled' },
  ])('keeps the server visible but disables unsafe actions for %j', ({ sessionId, state }) => {
    const status = formatMcpSessionAuthStatus([{ name: 'agiflow-mcp', state }]);
    const rendered = renderPlugin(
      McpSessionAuthSection,
      slotPropsFixture({ sessionId, statuses: { [MCP_SESSION_AUTH_STATUS_KEY]: status! } }).props,
    );
    expect(rendered.error).toBeUndefined();
    expect(rendered.includes('agiflow-mcp')).toBe(true);
    expect(rendered.html).toMatch(/<button[^>]*disabled/);
  });

  it('asks gently for a missing vault secret with a masked input instead of authorization', () => {
    const status = formatMcpSessionAuthStatus([
      { name: 'notion', state: 'failed', missingSecrets: ['notion-Authorization'] },
      { name: 'github', state: 'needs-auth' },
    ]);
    const rendered = renderPlugin(
      McpSessionAuthSection,
      slotPropsFixture({ sessionId: 's1', statuses: { [MCP_SESSION_AUTH_STATUS_KEY]: status! } }).props,
    );

    expect(rendered.error).toBeUndefined();
    expect(rendered.html).toContain('data-testid="context-mcp-secret-notion-notion-Authorization"');
    expect(rendered.html).toContain('type="password"');
    expect(rendered.html).toContain('text-po-magenta');
    expect(rendered.includes('needs secret')).toBe(true);
    expect(rendered.includes('failed')).toBe(false);
    expect(rendered.html).not.toContain('aria-label="Authorize notion"');
    expect(rendered.html).toContain('aria-label="Authorize github"');
    expect(rendered.html.match(/type="password"/gu)).toHaveLength(1);
  });

  it('keeps the inventory heading for absent or browser-cleared status', () => {
    expect(renderPlugin(McpSessionAuthSection, slotPropsFixture().props).html).toContain('MCP servers');
    expect(
      renderPlugin(McpSessionAuthSection, slotPropsFixture({ statuses: { [MCP_SESSION_AUTH_STATUS_KEY]: '' } }).props)
        .html,
    ).toContain('MCP servers');
  });

  it('sends one direct prompt frame with command-like punctuation without opening a browser or shell', () => {
    const send = vi.fn();
    const open = vi.fn();

    requestMcpSessionAuthorization(send, 'session-1', 'github; echo owned');

    expect(send).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledWith('session-1', {
      type: 'prompt',
      message: '/mcp auth github; echo owned',
    });
    expect(open).not.toHaveBeenCalled();
  });

  it('shows the session approval switch under the servers, locked on when the Po-wide setting is on', () => {
    const servers = formatMcpSessionAuthStatus([{ name: 'linear', state: 'connected' }])!;
    const render = (host: boolean, session: boolean) =>
      renderPlugin(
        McpSessionAuthSection,
        slotPropsFixture({
          sessionId: 's1',
          statuses: {
            [MCP_SESSION_AUTH_STATUS_KEY]: servers,
            [MCP_SESSION_APPROVAL_STATUS_KEY]: formatMcpSessionApprovalStatus({ host, session }),
          },
        }).props,
      ).html;
    const switchTag = (html: string) => html.match(/<button[^>]*context-mcp-approval-switch[^>]*>/u)?.[0] ?? '';

    expect(switchTag(render(false, false))).toContain('aria-checked="false"');
    expect(switchTag(render(false, false))).not.toMatch(/\sdisabled=""/u);
    expect(switchTag(render(false, true))).toContain('aria-checked="true"');
    const locked = switchTag(render(true, false));
    expect(locked).toContain('aria-checked="true"');
    expect(locked).toMatch(/\sdisabled=""/u);
    expect(
      renderPlugin(
        McpSessionAuthSection,
        slotPropsFixture({ sessionId: 's1', statuses: { [MCP_SESSION_AUTH_STATUS_KEY]: servers } }).props,
      ).html,
    ).not.toContain('context-mcp-approval');
  });

  it('turns session approval on and off through the /mcp approve command', () => {
    const send = vi.fn();
    requestMcpSessionAutoApprove(send, 's1', true);
    requestMcpSessionAutoApprove(send, 's1', false);
    expect(send.mock.calls).toEqual([
      ['s1', { type: 'prompt', message: '/mcp approve on' }],
      ['s1', { type: 'prompt', message: '/mcp approve off' }],
    ]);
  });
});
