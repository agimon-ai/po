// @vitest-environment jsdom
import { createRequire } from 'node:module';

import type { SettingsPanelProps } from '@agimon-ai/po-core/web';
import { registerLocaleCatalog, resetLocaleForTests, setLocale } from '@agimon-ai/po-core/web';
import { act, createElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { McpHostServersSection } from '../../src/extensions/(frontend)/setting/_components/McpHostSettingsPanel';
import { McpAddServerDialog } from '../../src/extensions/workspaces/(frontend)/repository-settings-panel/_components/McpAddServerDialog';
import { McpSavedServerDialog } from '../../src/extensions/workspaces/(frontend)/repository-settings-panel/_components/McpSavedServerMenu';
import { McpSignIn } from '../../src/extensions/workspaces/(frontend)/repository-settings-panel/_components/McpSignIn';
import {
  addMcpServer,
  readMcpCatalog,
  readMcpEnvironments,
  mutateSavedMcpServer,
  readMcpSettings,
  saveMcpSettings,
  supplyRepositorySecret,
} from '../../src/extensions/workspaces/(frontend)/repository-settings-panel/_lib/mcpSettingsApi';
import {
  authorizeMcpServer,
  cancelMcpFlow,
  checkMcpAuthorization,
  discoverMcpSettings,
  followMcpAuthorization,
  loadMcpSettings,
  mcpSettings,
} from '../../src/extensions/workspaces/(frontend)/repository-settings-panel/_lib/mcpSettingsStore';
import { McpSessionApprovalRow } from '../../src/extensions/workspaces/sessions/(frontend)/fill/_components/McpSessionApprovalRow';
import { formatMcpSessionAuthStatus, parseMcpSessionAuthStatus } from '../../src/types/webMcp';

// This package has React DOM at runtime but does not publish its client declaration types.
const { createRoot } = createRequire(import.meta.url)('react-dom/client') as {
  createRoot(container: Element): { render(node: ReactNode): void; unmount(): void };
};

describe('saved MCP settings mutations', () => {
  const revision = 'a'.repeat(64);
  it('uses the elevated workspace route for a host-owned row viewed in a repository, preserving args by omission', async () => {
    const value = {
      scope: 'host',
      name: 'example',
      credentialsPreserved: true,
      liveSessionsChanged: false,
      syncRequired: true,
      shadowedDefinition: 'possible',
    };
    const requestWithStepUp = vi.fn(async () => Response.json(value));
    const body = {
      scope: 'host' as const,
      repositoryId: 'repo',
      name: 'example',
      revision,
      trusted: true,
      entry: { command: 'npx', env: { MODE: 'safe' } },
    };
    expect(await mutateSavedMcpServer(requestWithStepUp, 'edit', body)).toEqual({ value });
    const [url, init] = requestWithStepUp.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toContain('/servers');
    expect(url).toContain('repo');
    expect(init.method).toBe('PATCH');
    expect(JSON.parse(init.body as string)).toEqual({ ...body, scope: 'host' });
    expect(JSON.parse(init.body as string).entry).not.toHaveProperty('args');
    expect(JSON.parse(init.body as string)).not.toHaveProperty('secretFields');
  });
  it('uses DELETE with the revision and preserves the backend stale-conflict message', async () => {
    const requestWithStepUp = vi.fn(async () =>
      Response.json({ error: 'That saved server changed. Refresh settings before trying again.' }, { status: 409 }),
    );
    const body = { scope: 'host' as const, name: 'example', revision };
    expect(await mutateSavedMcpServer(requestWithStepUp, 'remove', body)).toEqual({
      error: 'That saved server changed. Refresh settings before trying again.',
    });
    const [, init] = requestWithStepUp.mock.calls[0] as unknown as [string, RequestInit];
    expect(init.method).toBe('DELETE');
    expect(JSON.parse(init.body as string)).toEqual({ ...body, scope: 'host' });
  });

  it('reads the approval setting with the plain request and saves it only through the elevated one', async () => {
    const request = vi.fn(async () => Response.json({ autoApproveDestructiveTools: false }));
    const requestWithStepUp = vi.fn(async () => Response.json({ autoApproveDestructiveTools: true }));
    expect(await readMcpSettings(request)).toEqual({ value: { autoApproveDestructiveTools: false } });
    expect(await saveMcpSettings(requestWithStepUp, { autoApproveDestructiveTools: true })).toEqual({
      value: { autoApproveDestructiveTools: true },
    });
    const [url, init] = requestWithStepUp.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toContain('/settings');
    expect(init.method).toBe('PUT');
    expect(JSON.parse(init.body as string)).toEqual({ autoApproveDestructiveTools: true });
    expect(request).toHaveBeenCalledOnce();
  });
});

describe('repository settings state', () => {
  afterEach(() => {
    vi.useRealTimers();
    mcpSettings.setState(() => ({
      repositoryId: undefined,
      catalog: undefined,
      authorization: undefined,
      busy: undefined,
      error: undefined,
    }));
  });
  const catalog = {
    repositoryId: 'repo',
    sync: { fresh: true, reasons: [] },
    servers: [],
    droppedServers: [],
    diagnostics: [],
  };
  const flow = { id: 'flow', repositoryId: 'repo', serverName: 'example', status: 'waiting' as const, expiresAt: 123 };
  it('uses only the chosen environment for each action, never the host preference or the previous action', async () => {
    const request = vi.fn(async (url: string) =>
      Response.json(
        url.endsWith('/environment')
          ? {
              defaultId: 'work',
              profiles: [
                { id: 'default', label: 'Default' },
                { id: 'work', label: 'Work' },
              ],
            }
          : catalog,
      ),
    );
    expect(await readMcpEnvironments(request)).toEqual([{ id: 'work', label: 'Work' }]);
    await readMcpCatalog(request, 'repo', 'work');
    expect(request.mock.calls[1]?.[0]).toContain('environmentId=work');
    const elevated = vi.fn(async (url: string, _init?: RequestInit) =>
      Response.json(url.endsWith('/authorize') ? flow : catalog),
    );
    await discoverMcpSettings(elevated, 'repo', 'work');
    expect(mcpSettings.state.discoveryEnvironment).toBe('work');
    await authorizeMcpServer(elevated, 'repo', 'example');
    await authorizeMcpServer(elevated, 'repo', 'example', 'work', { pluginId: 'a'.repeat(64), pluginName: 'Example' });
    await addMcpServer(elevated, {
      scope: 'host',
      name: 'example',
      entry: { type: 'http', url: 'https://example.test' },
      environmentId: 'work',
    });
    await supplyRepositorySecret(elevated, {
      repositoryId: 'repo',
      serverName: 'example',
      name: 'TOKEN',
      value: 'synthetic',
      environmentId: 'work',
    });
    const bodies = elevated.mock.calls.map(([, init]) => JSON.parse(init?.body as string));
    expect(bodies.map((body) => body.environmentId)).toEqual(['work', undefined, 'work', 'work', 'work']);
    expect(bodies[2].expectedPluginOwner.pluginName).toBe('Example');
    await loadMcpSettings(request, 'repo');
    expect(request.mock.calls.at(-1)?.[0]).not.toContain('environmentId');
    expect(mcpSettings.state.discoveryEnvironment).toBeUndefined();
  });
  const operations = [
    {
      name: 'load',
      busy: 'loading',
      run: (request: Parameters<typeof loadMcpSettings>[0]) => loadMcpSettings(request, 'repo'),
      value: catalog,
      key: 'catalog',
    },
    {
      name: 'discover',
      busy: 'discovering',
      run: (request: Parameters<typeof loadMcpSettings>[0]) => discoverMcpSettings(request, 'repo'),
      value: catalog,
      key: 'catalog',
    },
    {
      name: 'authorize',
      busy: 'authorizing',
      run: (request: Parameters<typeof loadMcpSettings>[0]) => authorizeMcpServer(request, 'repo', 'example'),
      value: flow,
      key: 'authorization',
    },
    {
      name: 'cancel',
      busy: 'cancelling',
      run: (request: Parameters<typeof loadMcpSettings>[0]) => cancelMcpFlow(request, 'repo', 'flow'),
      value: flow,
      key: 'authorization',
    },
  ];
  it.each(operations)('$name publishes busy state and the response', async ({ run, busy, value, key }) => {
    await loadMcpSettings(async () => Response.json(catalog), 'repo');
    const request = vi.fn(async () => {
      expect(mcpSettings.state.busy).toBe(busy);
      return Response.json(value);
    });
    await run(request);
    expect(mcpSettings.state).toMatchObject({ [key]: value, busy: undefined, error: undefined });
  });
  it.each(operations)('$name preserves server refusals and reports transport failures', async ({ run }) => {
    await loadMcpSettings(async () => Response.json(catalog), 'repo');
    await run(async () => Response.json({ error: 'Refresh settings.' }, { status: 409 }));
    expect(mcpSettings.state).toMatchObject({ busy: undefined, error: 'Refresh settings.' });
    await run(async () => {
      throw new Error('offline');
    });
    expect(mcpSettings.state).toMatchObject({ busy: undefined, error: 'The cockpit hub is unreachable.' });
  });
  it('ignores a late catalog after switching repositories', async () => {
    let resolve!: (response: Response) => void;
    const pending = loadMcpSettings(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
      'old',
    );
    await loadMcpSettings(async () => Response.json(catalog), 'repo');
    resolve(Response.json({ ...catalog, repositoryId: 'old' }));
    await pending;
    expect(mcpSettings.state).toMatchObject({ repositoryId: 'repo', catalog });
  });
  it.each(['completed', 'failed', 'cancelled', 'expired'] as const)('stops polling on %s', async (status) => {
    vi.useFakeTimers();
    await loadMcpSettings(async () => Response.json(catalog), 'repo');
    const request = vi
      .fn()
      .mockResolvedValueOnce(Response.json(flow))
      .mockResolvedValueOnce(Response.json({ ...flow, status }));
    const completed = vi.fn();
    const stop = followMcpAuthorization(request, 'repo', 'flow', completed);
    await vi.advanceTimersByTimeAsync(1000);
    expect(mcpSettings.state.authorization?.status).toBe(status);
    await vi.advanceTimersByTimeAsync(5000);
    expect(request).toHaveBeenCalledTimes(2);
    expect(completed).toHaveBeenCalledTimes(status === 'completed' ? 1 : 0);
    stop();
  });
  it('cancels scheduled polling and ignores an in-flight response after unsubscribe', async () => {
    vi.useFakeTimers();
    await loadMcpSettings(async () => Response.json(catalog), 'repo');
    const request = vi.fn(async () => Response.json(flow));
    const stop = followMcpAuthorization(request, 'repo', 'flow', vi.fn());
    await vi.advanceTimersByTimeAsync(0);
    stop();
    await vi.advanceTimersByTimeAsync(2000);
    expect(request).toHaveBeenCalledTimes(1);
    let resolve!: (response: Response) => void;
    const completed = vi.fn();
    const unsubscribe = followMcpAuthorization(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
      'repo',
      'flow',
      completed,
    );
    unsubscribe();
    resolve(Response.json({ ...flow, status: 'completed' }));
    await vi.advanceTimersByTimeAsync(0);
    expect(completed).not.toHaveBeenCalled();
    expect(mcpSettings.state.authorization?.status).toBe('waiting');
  });
  it.each(['refused', 'offline'] as const)(
    'retries %s polling with backoff and stops after max retries',
    async (failure) => {
      vi.useFakeTimers();
      await loadMcpSettings(async () => Response.json(catalog), 'repo');
      const request = vi.fn(async () => {
        if (failure === 'offline') throw new Error('offline');
        return Response.json({ error: 'Flow unavailable.' }, { status: 404 });
      });
      const stop = followMcpAuthorization(request, 'repo', 'flow', vi.fn());
      await vi.advanceTimersByTimeAsync(20_000);
      expect(mcpSettings.state.error).toBe(
        failure === 'offline' ? 'The authorization status could not be refreshed.' : 'Flow unavailable.',
      );
      expect(request).toHaveBeenCalledTimes(5);
      stop();
    },
  );
});

describe('add server validation and submission', () => {
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    // jsdom has no layout, and Radix only needs observer lifecycle for these form tests.
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
  });
  afterEach(() => {
    resetLocaleForTests();
    vi.unstubAllGlobals();
  });
  it.each(['owned', 'override', 'inherited', 'stale', 'denied'])(
    'guards %s sign-in removal separately from server deletion',
    async (scenario) => {
      const root = createRoot(document.createElement('div'));
      const server = {
        name: 'example',
        state: 'connected' as const,
        source: 'cached' as const,
        credentialPresent: true,
        tools: [],
      };
      const environmentId = scenario === 'override' ? 'work' : 'default';
      const grant = {
        environmentId: scenario === 'inherited' ? 'other' : environmentId,
        holder: 'device',
        holderId: 'synthetic',
        generation: 1,
        revision: 2,
      };
      const request = async (url: string) =>
        Response.json(
          url.endsWith('/environment')
            ? { profiles: [{ id: 'work', label: 'Work' }] }
            : {
                repositoryId: 'repo',
                sync: { fresh: scenario !== 'stale' },
                servers: [
                  {
                    ...server,
                    signIn: {
                      environmentId,
                      grant,
                      fallback:
                        scenario === 'override'
                          ? {
                              ...grant,
                              environmentId: 'default',
                              verifiedIdentity: { issuer: 'example.test', subject: 'Personal' },
                            }
                          : undefined,
                      confirmation: 'revision',
                    },
                  },
                ],
              },
        );
      const elevated = vi.fn(async (_url: string, _init?: RequestInit) =>
        scenario === 'denied'
          ? Response.json({ error: 'denied' }, { status: 403 })
          : Response.json({ removed: true, configurationPreserved: true, providerRevoked: false }),
      );
      const onRemoved = vi.fn();
      const button = (name: string) =>
        Array.from(document.querySelectorAll('button')).find((item) => item.textContent === name);
      try {
        await act(async () =>
          root.render(
            createElement(McpSignIn, {
              initialEnvironment: scenario === 'override' ? { id: 'work', label: 'Work' } : undefined,
              server,
              request,
              repositoryId: 'repo',
              requestWithStepUp: elevated,
              onRemoved,
              onCancel: vi.fn(),
              onConfirm: vi.fn(),
            }),
          ),
        );
        if (scenario === 'stale' || scenario === 'inherited') {
          expect(button('Remove sign-in')).toBeUndefined();
          expect(button('Continue')?.disabled).toBe(scenario === 'stale');
          return;
        }
        expect(document.body.textContent).toContain('Account not verified');
        expect(document.body.textContent).toContain('This computer');
        await act(async () => button('Remove sign-in')?.click());
        expect(elevated).not.toHaveBeenCalled();
        expect(document.body.textContent).toContain('provider access will not change');
        if (scenario === 'override') {
          expect(document.body.textContent).toContain('Use Default instead?');
          expect(document.body.textContent).toContain('Personal at example.test');
          expect(button('Keep Work')).toBeDefined();
        }
        await act(async () => button(scenario === 'override' ? 'Remove override' : 'Confirm removal')?.click());
        const [url, init] = elevated.mock.calls[0]!;
        expect(url).toContain('/repository/sign-in');
        expect(init?.method).toBe('DELETE');
        expect(JSON.parse(init?.body as string)).toEqual({
          repositoryId: 'repo',
          serverName: 'example',
          environmentId,
          confirmation: 'revision',
        });
        expect(onRemoved).toHaveBeenCalledTimes(scenario === 'denied' ? 0 : 1);
        if (scenario === 'denied') expect(button('Confirm removal')?.disabled).toBe(true);
      } finally {
        await act(async () => root.unmount());
      }
    },
  );
  it('updates visible copy on a locale switch without changing technical input or submitted credentials', async () => {
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    const onSubmit = vi.fn();
    try {
      registerLocaleCatalog('zh-CN', {
        'mcp.ui.addAnMCPServer': '添加 MCP 服务器',
        'mcp.ui.keepInVault': '保存在凭据库中',
        'mcp.ui.toolNameHint': '工具显示为 {name}_tool_name。',
        'mcp.ui.vaultReferenceHint': '配置中仅保存引用，例如 {reference}。',
      });
      await act(async () =>
        root.render(
          createElement(McpAddServerDialog, {
            open: true,
            onOpenChange: vi.fn(),
            scope: 'host',
            existingNames: [],
            defaultValues: {
              name: 'github',
              url: 'https://mcp.example.com/mcp',
              headers: 'Authorization: Bearer test-token',
            },
            onSubmit,
          }),
        ),
      );
      expect(document.body.textContent).toContain('Add an MCP server');
      await act(async () => setLocale('zh-CN'));
      expect(document.body.textContent).toContain('添加 MCP 服务器');
      expect(document.body.textContent).toContain('保存在凭据库中');
      expect(document.body.textContent).toContain('工具显示为 github_tool_name。');
      expect(document.body.textContent).toContain('${vault:github-Authorization}');
      expect((document.querySelector('#mcp-add-url') as HTMLInputElement).value).toBe('https://mcp.example.com/mcp');
      await act(async () => {
        document.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      });
      expect(onSubmit).toHaveBeenCalledWith({
        name: 'github',
        entry: { type: 'http', url: 'https://mcp.example.com/mcp', headers: { Authorization: 'Bearer test-token' } },
        trusted: false,
        secretFields: ['Authorization'],
      });
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });
  it.each([
    {
      draft: { name: 'bad name', url: 'https://example.test' },
      message: 'Use letters, numbers, dashes or underscores.',
    },
    {
      draft: { name: 'existing', url: 'https://example.test' },
      message: 'A server named existing already exists here.',
    },
    { draft: { name: 'valid', url: 'file:///private' }, message: 'Enter an http or https address.' },
    { draft: { name: 'valid', url: 'not a url' }, message: 'Enter an http or https address.' },
  ])('refuses invalid input: $draft', async ({ draft, message }) => {
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    const onSubmit = vi.fn();
    try {
      await act(async () =>
        root.render(
          createElement(McpAddServerDialog, {
            open: true,
            onOpenChange: vi.fn(),
            scope: 'host',
            existingNames: ['existing'],
            defaultValues: draft,
            onSubmit,
          }),
        ),
      );
      expect(document.body.textContent).toContain(message);
      const form = document.querySelector('form')!;
      await act(async () => {
        form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      });
      expect(onSubmit).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });
  it.each(['remote', 'local'] as const)('submits %s entries with explicit vault choices', async (kind) => {
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    const onSubmit = vi.fn();
    try {
      await act(async () =>
        root.render(
          createElement(McpAddServerDialog, {
            open: true,
            onOpenChange: vi.fn(),
            scope: 'repository',
            existingNames: [],
            onSubmit,
            targets: [{ kind: 'plugin', pluginId: 'design', pluginName: 'design' }],
            defaultValues: {
              kind,
              name: ' example ',
              url: ' https://example.test/mcp ',
              command: ' server ',
              args: ' first\n\n second ',
              trusted: true,
              target: 'plugin:design',
              headers: 'Authorization: secret\nExtra: visible\nEmpty:\nBare',
              env: 'TOKEN=secret\nMODE=visible\nEMPTY=\nBARE',
              vault: { Extra: true, MODE: true, Authorization: false, TOKEN: false },
            },
          }),
        ),
      );
      await act(async () => {
        document.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      });
      expect(onSubmit).toHaveBeenCalledWith({
        name: 'example',
        trusted: kind === 'local',
        target: { kind: 'plugin', pluginId: 'design' },
        entry:
          kind === 'remote'
            ? {
                type: 'http',
                url: 'https://example.test/mcp',
                headers: { Authorization: 'secret', Extra: 'visible', Empty: '', Bare: '' },
              }
            : {
                command: 'server',
                args: ['first', 'second'],
                env: { TOKEN: 'secret', MODE: 'visible', EMPTY: '', BARE: '' },
              },
        secretFields: [kind === 'remote' ? 'Extra' : 'MODE'],
      });
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });
});

describe('host servers empty state', () => {
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
  });
  afterEach(() => vi.unstubAllGlobals());
  it('offers one Add server, in the empty card, that opens the add dialog', async () => {
    const request = vi.fn(async () => Response.json({ servers: [] }));
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          createElement(McpHostServersSection, {
            request,
            requestWithStepUp: request,
          } as unknown as SettingsPanelProps),
        ),
      );
      expect(container.textContent).toContain('No servers yet');
      const add = container.querySelectorAll('[data-testid="mcp-add-server"]');
      expect(add).toHaveLength(1);
      await act(async () => (add[0] as HTMLButtonElement).click());
      expect(document.querySelector('[data-testid="mcp-add-server-dialog"]')).not.toBeNull();
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it('hides Local command tab when allowLocalCommands is false', async () => {
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          createElement(McpAddServerDialog, {
            open: true,
            onOpenChange: () => undefined,
            scope: 'host',
            existingNames: [],
            onSubmit: () => undefined,
            allowLocalCommands: false,
          }),
        ),
      );
      expect(document.body.textContent).not.toContain('Local command');
      expect(document.body.textContent).toContain('Server URL');
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });
});

describe('MCP UX contracts (C3 callbackMode, W-2 checkMcpAuthorization, W-3 supplyRepositorySecret)', () => {
  it('round-trips callbackMode and rejects unknown modes', () => {
    const raw = formatMcpSessionAuthStatus([
      { name: 'linear', state: 'needs-auth', oauthEligible: true, callbackMode: 'hub' },
      { name: 'local', state: 'needs-auth', oauthEligible: true, callbackMode: 'loopback' },
    ]);
    expect(parseMcpSessionAuthStatus(raw)).toEqual([
      { name: 'linear', state: 'needs-auth', oauthEligible: true, callbackMode: 'hub' },
      { name: 'local', state: 'needs-auth', oauthEligible: true, callbackMode: 'loopback' },
    ]);
    expect(
      parseMcpSessionAuthStatus(JSON.stringify([{ name: 'bad', state: 'needs-auth', callbackMode: 'invalid' }])),
    ).toBeUndefined();
  });

  it('checks authorization status explicitly and handles errors', async () => {
    const flow = { id: 'flow-1', repositoryId: 'repo', serverName: 'linear', status: 'completed', expiresAt: 100 };
    await loadMcpSettings(
      async () =>
        Response.json({
          repositoryId: 'repo',
          sync: { fresh: true, reasons: [] },
          servers: [],
          droppedServers: [],
          diagnostics: [],
        }),
      'repo',
    );
    const onCompleted = vi.fn();
    expect(await checkMcpAuthorization(async () => Response.json(flow), 'repo', 'flow-1', onCompleted)).toBe(true);
    expect(onCompleted).toHaveBeenCalledTimes(1);
    expect(
      await checkMcpAuthorization(
        async () => Response.json({ error: 'nope' }, { status: 404 }),
        'repo',
        'flow-1',
        onCompleted,
      ),
    ).toBe(false);
    expect(
      await checkMcpAuthorization(
        async () => {
          throw new Error('offline');
        },
        'repo',
        'flow-1',
        onCompleted,
      ),
    ).toBe(false);
  });

  it('supplies a repository secret and surfaces refusals', async () => {
    const ok = await supplyRepositorySecret(async () => Response.json({ server: 'linear', name: 'API_KEY' }), {
      repositoryId: 'repo',
      serverName: 'linear',
      name: 'API_KEY',
      value: 'secret-123',
    });
    expect(ok).toEqual({ value: { server: 'linear', name: 'API_KEY' } });

    const refused = await supplyRepositorySecret(
      async () => Response.json({ error: 'Vault unavailable' }, { status: 503 }),
      {
        repositoryId: 'repo',
        serverName: 'linear',
        name: 'API_KEY',
        value: 'secret-123',
      },
    );
    expect(refused).toEqual({ error: 'Vault unavailable' });
  });

  it('renders truthful remove copy across liveRemoval modes and host-locked approval row', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    const management = {
      owner: 'host' as const,
      canEdit: true,
      canRemove: true,
      kind: 'remote' as const,
      target: 'https://mcp.example.com',
    };
    try {
      for (const [liveRemoval, expected] of [
        [true, 'asked to drop its tools'],
        [false, 'pick up the change when they reload'],
        [undefined, 'may drop its tools'],
      ] as const) {
        await act(async () =>
          root.render(
            createElement(McpSavedServerDialog, {
              action: 'remove',
              name: 'linear',
              management,
              liveRemoval,
              onClose: () => undefined,
              onSubmit: () => undefined,
            }),
          ),
        );
        expect(document.body.textContent).toContain(expected);
      }

      await act(async () =>
        root.render(
          createElement(McpSessionApprovalRow, {
            status: { host: true, session: false },
          }),
        ),
      );
      expect(container.textContent).toContain('Auto-approve destructive MCP tools');
      expect(container.textContent).toContain('Locked on');
    } finally {
      await act(async () => root.unmount());
      container.remove();
      vi.unstubAllGlobals();
    }
  });
});
