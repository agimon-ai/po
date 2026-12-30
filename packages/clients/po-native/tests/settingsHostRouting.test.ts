import { readFileSync } from 'node:fs';

import { beforeEach, expect, it, vi } from 'vitest';

const transports = vi.hoisted(() => ({
  implicit: vi.fn(async () => Response.json({ providers: [], state: {}, servers: [], repositories: [] })),
  byHost: new Map<string, ReturnType<typeof vi.fn>>(),
}));
vi.mock('../src/services/apiTransport', () => ({
  hostApiTransport: transports.implicit,
  settingsTransportForHost: (hostId: string) => {
    if (!transports.byHost.has(hostId))
      transports.byHost.set(
        hostId,
        vi.fn(async () => Response.json({ ok: true, providers: [], state: {}, servers: [], repositories: [] })),
      );
    return transports.byHost.get(hostId)!;
  },
}));

import {
  addMcpServer,
  disableRemote,
  endRemoteSession,
  listMcpServers,
  listProviders,
  listRepositories,
  logoutProvider,
  NO_REMOTE_ACCESS,
  readRemote,
  readProviderSharing,
  revokeTrustedDevice,
  startLogin,
} from '../src/services/settingsApi';

beforeEach(() => {
  transports.implicit.mockClear();
  transports.byHost.clear();
});

it('sends every Settings call for a named computer to that computer only, never the implicit session', async () => {
  await listProviders('b');
  await readProviderSharing('b');
  await readRemote('b');
  await listMcpServers('b');
  await listRepositories('b');
  await startLogin('anthropic', 'oauth', 'b');
  await logoutProvider('anthropic', 'b');
  await addMcpServer('docs', { type: 'http', url: 'https://docs.example' }, false, 'b');
  // The writes the Remote control screen guards with Face ID: they must reach B and nothing else.
  await disableRemote('b');
  await revokeTrustedDevice('phone', 'b');
  await endRemoteSession('session/1', 'b');
  expect(
    JSON.parse(
      String(
        transports.byHost
          .get('b')!
          .mock.calls.find(([path, init]) => path === '/api/plugins/mcp/servers' && init?.method === 'POST')![1]!.body,
      ),
    ).scope,
  ).toBe('host');
  expect(transports.implicit).not.toHaveBeenCalled();
  expect([...transports.byHost.keys()]).toEqual(['b']);
  expect(transports.byHost.get('b')!.mock.calls.map(([target, init]) => `${init?.method ?? 'GET'} ${target}`)).toEqual([
    'GET /api/plugins/po/providers',
    'GET /api/plugins/gateway/settings',
    'GET /api/remote',
    'GET /api/plugins/mcp/servers/host',
    'GET /api/settings/repositories',
    'POST /api/plugins/po/logins',
    'DELETE /api/plugins/po/providers/anthropic',
    'POST /api/plugins/mcp/servers',
    'POST /api/remote/disable',
    'DELETE /api/remote/trusted-devices/phone',
    'DELETE /api/remote/devices/session%2F1',
  ]);
});

it('hides absent gateway settings and preserves sharing facts for a named host', async () => {
  await readProviderSharing('b');
  const send = transports.byHost.get('b')!;
  send.mockResolvedValueOnce(new Response(null, { status: 404 }));
  await expect(readProviderSharing('b')).resolves.toEqual({ error: 'not-installed', status: 404 });
  send.mockResolvedValueOnce(new Response('<html>shell</html>'));
  await expect(readProviderSharing('b')).resolves.toEqual({ error: 'not-installed', status: 200 });
  const settings = { providers: [{ id: 'anthropic', shared: true }], peers: [{ hostId: 'a', status: 'unreachable' }] };
  send.mockResolvedValueOnce(Response.json(settings));
  await expect(readProviderSharing('b')).resolves.toEqual({ settings });
  expect(transports.implicit).not.toHaveBeenCalled();
});

it('keeps the implicit route only when no computer is named', async () => {
  await listProviders();
  expect(transports.implicit).toHaveBeenCalledOnce();
  expect(transports.byHost.size).toBe(0);
});

it('reads a computer that keeps remote access from this caller as having none, not as a failure', async () => {
  transports.byHost.set(
    'linked',
    vi.fn(async () => Response.json({ error: 'A Cloud account cannot do that on this computer.' }, { status: 403 })),
  );
  await expect(readRemote('linked')).resolves.toEqual({ error: NO_REMOTE_ACCESS, status: 403 });
  transports.byHost.set(
    'paired',
    vi.fn(async () => Response.json({ error: 'Busy.' }, { status: 503 })),
  );
  await expect(readRemote('paired')).resolves.toEqual({ error: 'Busy.', status: 503 });
});

const provider = {
  id: 'anthropic',
  name: 'Anthropic',
  methods: [
    { type: 'api_key', label: 'API key' },
    { type: 'oauth', label: 'OAuth' },
  ],
  authenticated: { type: 'oauth', source: 'stored' },
};

it('accepts valid provider summaries, including optional fields', async () => {
  const providers = [provider, { id: 'openai', name: 'OpenAI', methods: [], kind: 'po-feature' }];
  transports.byHost.set(
    'b',
    vi.fn(async () => Response.json({ providers })),
  );
  await expect(listProviders('b')).resolves.toEqual({ providers });
});

it.each([
  null,
  { ...provider, id: 4 },
  { ...provider, name: false },
  { ...provider, methods: {} },
  { ...provider, methods: [{ type: 'token', label: 'Token' }] },
  { ...provider, methods: [{ type: 'oauth' }] },
  { ...provider, authenticated: null },
  { ...provider, authenticated: { type: 'token' } },
  { ...provider, authenticated: { type: 'oauth', source: 4 } },
  { ...provider, kind: 'model' },
])('rejects malformed provider items even with status 200: %j', async (invalid) => {
  transports.byHost.set(
    'b',
    vi.fn(async () => Response.json({ providers: [provider, invalid] })),
  );
  await expect(listProviders('b')).resolves.toEqual({ error: expect.any(String), status: 200 });
});

it.each([
  { providers: null, peers: [] },
  { providers: [{ id: 'anthropic', shared: 'yes' }], peers: [] },
  { providers: [{ id: 1, shared: false }], peers: [] },
  { providers: [], peers: null },
  { providers: [], peers: [{ hostId: 1, status: 'ok' }] },
  { providers: [], peers: [{ hostId: 'peer', machineName: null, status: 'ok' }] },
  { providers: [], peers: [{ hostId: 'peer', status: 'offline' }], error: 'not-installed' },
])('rejects malformed sharing records without treating the plugin as missing: %j', async (body) => {
  transports.byHost.set(
    'b',
    vi.fn(async () => Response.json(body)),
  );
  await expect(readProviderSharing('b')).resolves.toEqual({
    error: expect.not.stringMatching(/^not-installed$/),
    status: 200,
  });
});

/** The navigators and the route bodies they compose, read as one source. */
function readAppSource() {
  return [
    'boundaries/NavigationRoot',
    'routes/shared',
    'routes/HomeRoute',
    'routes/HomeAttentionRoute',
    'routes/HostDrawerRoute',
    'routes/PluginPageRoute',
    'routes/SettingsSectionRoutes',
    'routes/TabPages',
    'routes/WorkspaceRoute',
    'routes/SessionRoute',
  ]
    .map((file) => readFileSync(new URL(`../src/app/${file}.tsx`, import.meta.url), 'utf8'))
    .join('\n');
}

it('forwards provider settings options at all four App routing sites and on both session surfaces', () => {
  const app = readAppSource();
  expect(app.match(/openSettings\s*[:=]\s*\{?\(section: string, options\?: OpenSettingsOptions\)/gu)).toHaveLength(4);
  for (const host of ['owner', 'owner.hostId', 'hostId']) {
    expect(app).toContain(`navigation.navigate('SettingsProviders', providerSettingsParams(${host}, options))`);
  }
  expect(app).toContain("const anchor = options?.anchor === 'po-features' ? 'openai-codex' : options?.anchor");
  expect(app).toContain('...(anchor ? { anchor } : {})');
  expect(app).toContain('...(options?.providerId ? { providerId: providerTarget(options.providerId) } : {})');
  expect(app).toContain('anchor={route.params?.anchor}');
  expect(app).toContain('providerId={route.params?.providerId}');
  expect(app).toMatch(/const hostId = splitHostId\(sessionId\)\?\.hostId;\s+const onOpenProviders =/u);
  expect(app).toMatch(/<LiveSessionScreen\s+onOpenProviders=\{onOpenProviders\}/u);
  expect(app).toMatch(/<SessionOptionsSheet\s+onOpenProviders=\{onOpenProviders\}/u);
  expect(app).toMatch(/const screenProps: SessionScreenProps = \{\s+\.\.\.props,/u);
  expect(app).toContain('<SessionScreen {...screenProps} />');
});

it('keeps the session header right button to Activity only and puts session actions in SessionOptionsSheet', () => {
  const app = readAppSource();
  expect(app).not.toContain('HOST_SLOTS.sessionHeaderActions');
  expect(app).toMatch(/<SessionOptionsSheet[\s\S]*?sessionActions=\{[\s\S]*?HOST_SLOTS\.sessionMenu/u);
});
