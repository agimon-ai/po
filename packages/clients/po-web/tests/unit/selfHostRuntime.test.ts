import type { CloudHub, CloudHubSnapshot } from '@agimon-ai/po-web-dashboard';
import {
  applyWorkspacesSnapshot,
  defaultHostId,
  resetSessions,
  sessionsStore,
  setActiveSession,
  webPluginCompositionStore,
  webPluginMountState,
  workspacesStore,
} from '@agimon-ai/po-web-dashboard';
import { browserTransport } from '@agimon-ai/po-web-security/browser';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { CLOUD_HOST_ID } from '../../src/types/cloud';
import {
  watchIdentityChanges,
  attentionAlerts,
  createSelfHostBridge,
  createStaticCompositions,
  isSelfHostPage,
  OWNER_SESSION_ROUTE,
  SIGN_IN_ROUTE,
  readHostWebChoice,
  selfHostCompositionSource,
  startSelfHostRuntime,
  STATIC_COMPOSITIONS_ROUTE,
  type StaticCompositions,
} from '../../src/web/app/selfHostRuntime';
import { cloudRequest, publishToCockpit } from '../../src/web/lib/cloudPageStore';

const marked = { querySelector: (selector: string) => (selector === 'meta[name="po-self-host"]' ? {} : null) };
const unmarked = { querySelector: () => null };
const ws = `${CLOUD_HOST_ID}/default`;
const summary = (id: string) => ({
  id: `${CLOUD_HOST_ID}/${id}`,
  workspaceId: ws,
  name: id,
  cwd: '/workspace',
  createdAt: '1',
  updatedAt: '1',
  phase: 'idle' as const,
  phaseSince: '1',
  attach: 'detached' as const,
  pendingMessageCount: 0,
  everPrompted: false,
  awaitingInput: false,
});

afterEach(() => {
  resetSessions();
  vi.unstubAllGlobals();
});

describe('self-host mode detection', () => {
  it('follows the Worker marker on a public host', () => {
    expect(isSelfHostPage(marked as unknown as Document, { hostname: 'po.example.com' })).toBe(true);
    expect(isSelfHostPage(unmarked as unknown as Document, { hostname: 'po.example.com' })).toBe(false);
  });

  it('ignores the marker on loopback hosts, so the local cockpit keeps its sealed hub', () => {
    for (const hostname of ['localhost', '127.0.0.1', '[::1]', '::1'])
      expect(isSelfHostPage(marked as unknown as Document, { hostname }), hostname).toBe(false);
  });
});

describe('self-host requests', () => {
  it('adds the CSRF header only to mutating requests and keeps same-origin credentials', async () => {
    const fetch = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetch);
    await cloudRequest('/api/workspaces');
    await cloudRequest('/api/workspaces/default/sessions', { method: 'POST', body: '{}' });
    await cloudRequest('/api/workspaces/default/sessions/s1', { method: 'delete' });
    const headers = fetch.mock.calls.map(([, init]) => new Headers(init?.headers).get('x-po-csrf'));
    expect(headers).toEqual([null, '1', '1']);
    expect(fetch.mock.calls.every(([, init]) => init?.credentials === 'same-origin')).toBe(true);
  });

  it('bridges the Cloud page: status from the owner route, sign-out returns to the sign-in page', async () => {
    const request = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) =>
      init?.method === 'DELETE' ? new Response(null, { status: 204 }) : Response.json({ signedIn: true }),
    );
    const leave = vi.fn();
    const bridge = createSelfHostBridge(request as typeof fetch, leave);
    await expect(bridge.status()).resolves.toEqual({ signedIn: true });
    await expect(bridge.signIn()).rejects.toThrow('attach token');
    await expect(bridge.waitForSignIn()).rejects.toThrow('attach token');
    await expect(bridge.signOut()).resolves.toEqual({ signedIn: false });
    expect(request).toHaveBeenLastCalledWith(OWNER_SESSION_ROUTE, { method: 'DELETE' });
    // Network-only under /api/, so a paired service worker cannot answer it with this cached shell.
    expect(leave).toHaveBeenCalledWith('/api/owner/sign-in');
    expect(leave).toHaveBeenCalledTimes(1);
  });

  it('sends a signed-out page to the network-only sign-in route', async () => {
    const request = vi.fn(async () => Response.json({ signedIn: false }));
    const leave = vi.fn();
    await expect(createSelfHostBridge(request as typeof fetch, leave).status()).resolves.toEqual({
      signedIn: false,
    });
    expect(leave).toHaveBeenCalledWith(SIGN_IN_ROUTE);
    expect(SIGN_IN_ROUTE).toBe('/api/owner/sign-in');
  });

  it('does not retarget an open shell when another tab changes organization', async () => {
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ issuer: 'https://issuer.example', session: { org: 'one' } }))
      .mockResolvedValueOnce(Response.json({ issuer: 'https://issuer.example', session: { org: 'two' } }));
    const bridge = createSelfHostBridge(request);
    await expect(bridge.status()).resolves.toMatchObject({ org: 'one' });
    await expect(bridge.status()).rejects.toThrow('organization changed');
  });

  it('lets the hosted gateway choose the sign-in URL after expiration and sign-out', async () => {
    vi.stubGlobal('document', {
      querySelector: (selector: string) =>
        selector === 'meta[name="po-team"]' ? { getAttribute: () => '/organization' } : null,
    });
    const request = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) =>
      init?.method === 'DELETE' ? new Response(null, { status: 204 }) : Response.json({ signedIn: false }),
    );
    const leave = vi.fn();
    const bridge = createSelfHostBridge(request as typeof fetch, leave);
    await expect(bridge.status()).resolves.toEqual({ signedIn: false });
    await expect(bridge.signOut()).resolves.toEqual({ signedIn: false });
    expect(leave.mock.calls).toEqual([['/'], ['/']]);
  });
});

describe('self-host plugin composition', () => {
  const composition = (id: string) => ({
    id,
    revision: 1,
    manifestUrl: STATIC_COMPOSITIONS_ROUTE,
    rawAssetBaseUrl: '/plugins',
    verifiedAssetBaseUrl: '/plugins',
    pluginEntries: [['mcp.1', '/slots/mcp.js']] as [string, string][],
    assetPaths: ['/slots/mcp.js'],
    stylePaths: ['/assets/base.css'],
    channels: [],
    plugins: ['mcp.1'],
  });
  const built: StaticCompositions = {
    host: composition('g'),
    workspace: composition('w'),
    session: composition('s'),
  };

  it('reads the Worker composition once per page', async () => {
    const request = vi.fn(async () => Response.json(built));
    const read = createStaticCompositions(request as typeof fetch);
    await expect(read()).resolves.toEqual(built);
    await expect(read()).resolves.toEqual(built);
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith(STATIC_COMPOSITIONS_ROUTE, { credentials: 'same-origin', cache: 'no-store' });
  });

  const ownedComposition = () => {
    const slots = ['foundation', 'team', 'calendar', 'unknown'];
    const owner = (slot: string) => ({
      packageName: slot,
      assetPaths: [`/slots/${slot}.js`, '/chunks/shared.js', `/assets/${slot}.css`],
      stylePaths: [`/assets/${slot}.css`, '/assets/shared.css'],
      channels: [slot, 'shared'],
    });
    const mount = {
      ...composition('owned'),
      plugins: slots,
      pluginEntries: slots.map((slot): [string, string] => [slot, `/slots/${slot}.js`]),
      assetPaths: [
        ...slots.map((slot) => `/slots/${slot}.js`),
        '/chunks/shared.js',
        ...slots.map((slot) => `/assets/${slot}.css`),
      ],
      stylePaths: [...slots.map((slot) => `/assets/${slot}.css`), '/assets/shared.css'],
      channels: [...slots, 'shared'],
      slotOwnership: Object.fromEntries(slots.filter((slot) => slot !== 'unknown').map((slot) => [slot, owner(slot)])),
    };
    return { host: mount, workspace: mount, session: mount };
  };
  const catalog = {
    supportedScopes: ['host'],
    layers: [
      { tier: 'foundation', packages: ['foundation'] },
      { tier: 'plugin', packages: ['team', 'calendar'] },
    ],
  };
  const presets = (packages: string[]) => ({
    defaultPreset: 'default',
    alwaysIncluded: [],
    presets: [
      { name: 'default', layers: [{ packages }] },
      { name: 'other', layers: [{ packages: ['calendar'] }] },
    ],
  });

  it.each([undefined, false, true])(
    'requires native feedback authority (%s) even for active presets',
    async (allowed) => {
      const mounts = ownedComposition();
      const feedback = '@agimon-ai/po-user-feedback';
      mounts.session.slotOwnership.team!.packageName = feedback;
      const request = vi.fn(async (path: RequestInfo | URL) => {
        if (path === STATIC_COMPOSITIONS_ROUTE) return Response.json(mounts);
        if (path === '/hosts/cloud/api/plugins/marketplace/catalog')
          return Response.json({
            ...catalog,
            nativeFeedbackAllowed: allowed,
            ...(allowed ? { reviewedRuntimeWeb: { organization: 'org-a' } } : {}),
          });
        if (path === '/hosts/cloud/api/settings/presets') return Response.json(presets([feedback]));
        throw new Error('Unexpected reviewed provider request');
      });
      const result = await createStaticCompositions(request as typeof fetch)();
      for (const mount of [result.host, result.workspace, result.session])
        expect(mount.plugins?.includes('team')).toBe(allowed === true);
    },
  );

  it('adds only authenticated reviewed assets, binds URLs to the organization and rereads installed state', async () => {
    const release = 'a'.repeat(64);
    let installed = true;
    const request = vi.fn(async (path: RequestInfo | URL) =>
      Response.json(
        path === STATIC_COMPOSITIONS_ROUTE
          ? ownedComposition()
          : path === '/hosts/cloud/api/plugins/marketplace/catalog'
            ? { ...catalog, reviewedRuntimeWeb: { organization: 'org-a' } }
            : path === '/hosts/cloud/api/settings/reviewed-runtime-plugins/web'
              ? {
                  organization: 'org-a',
                  plugins: installed
                    ? [{ release, packageName: '@agimon-ai/po-user-feedback', sha256: 'b'.repeat(64) }]
                    : [],
                }
              : presets(['team']),
      ),
    );
    const read = createStaticCompositions(request as typeof fetch);
    const result = await read();
    const asset = `/hosts/cloud/api/settings/reviewed-runtime-plugins/assets/org-a/${release}.js`;
    expect(result.session.pluginEntries).toContainEqual([`reviewed-feedback:${release}`, asset]);
    expect(result.session.pluginEntries).toContainEqual(['team', '/plugins/slots/team.js']);
    expect(result.session.verifiedAssetBaseUrl).toBe('');
    installed = false;
    expect((await read()).session.pluginEntries).not.toContainEqual([`reviewed-feedback:${release}`, asset]);
  });

  it('refuses a reviewed composition for another organization instead of loading its code', async () => {
    const request = vi.fn(async (path: RequestInfo | URL) =>
      Response.json(
        path === STATIC_COMPOSITIONS_ROUTE
          ? ownedComposition()
          : path === '/hosts/cloud/api/plugins/marketplace/catalog'
            ? { ...catalog, reviewedRuntimeWeb: { organization: 'org-a' } }
            : path === '/hosts/cloud/api/settings/reviewed-runtime-plugins/web'
              ? { organization: 'org-b', plugins: [] }
              : presets(['team']),
      ),
    );
    await expect(createStaticCompositions(request as typeof fetch)()).rejects.toThrow('reviewed plugin composition');
  });

  it('filters all mounts from the host default snapshot, preserving foundation and shared assets', async () => {
    let active = ['team'];
    const request = vi.fn(async (path: RequestInfo | URL) =>
      Response.json(
        path === STATIC_COMPOSITIONS_ROUTE
          ? {
              ...ownedComposition(),
              localePacks: { team: 'vi', calendar: 'zh-CN' },
              packageLocales: {
                foundation: { vi: { 'test.base': 'Mặc định' } },
                team: { vi: { 'test.team': 'Nhóm' } },
                calendar: { vi: { 'test.calendar': 'Lịch' } },
              },
            }
          : path === '/hosts/cloud/api/plugins/marketplace/catalog'
            ? catalog
            : presets(active),
      ),
    );
    const read = createStaticCompositions(request as typeof fetch);
    const first = await read();
    expect(first.host.localeCatalogs).toEqual({ vi: { 'test.base': 'Mặc định', 'test.team': 'Nhóm' } });
    for (const mount of Object.values(first)) {
      expect(mount.plugins).toEqual(['foundation', 'team', 'unknown']);
      expect(mount.pluginEntries).not.toContainEqual(['calendar', '/slots/calendar.js']);
      expect(mount.assetPaths).toContain('/chunks/shared.js');
      expect(mount.assetPaths).not.toContain('/assets/calendar.css');
      expect(mount.stylePaths).toEqual([
        '/assets/foundation.css',
        '/assets/team.css',
        '/assets/unknown.css',
        '/assets/shared.css',
      ]);
      expect(mount.channels).toEqual(['foundation', 'team', 'unknown', 'shared']);
      expect(mount.rawAssetBaseUrl).toBe('/plugins');
      expect(mount.verifiedAssetBaseUrl).toBe('/plugins');
    }
    active = ['calendar'];
    expect(await read()).toBe(first);
    expect(request).toHaveBeenCalledTimes(3);
    const next = await createStaticCompositions(request as typeof fetch)();
    expect(next.host.plugins).toEqual(['foundation', 'calendar', 'unknown']);
    expect(next.host.id).not.toBe(first.host.id);
    expect(request.mock.calls.map(([path]) => path)).toEqual([
      STATIC_COMPOSITIONS_ROUTE,
      '/hosts/cloud/api/plugins/marketplace/catalog',
      '/hosts/cloud/api/settings/presets',
      STATIC_COMPOSITIONS_ROUTE,
      '/hosts/cloud/api/plugins/marketplace/catalog',
      '/hosts/cloud/api/settings/presets',
    ]);
    for (const path of ['/hosts/cloud/api/plugins/marketplace/catalog', '/hosts/cloud/api/settings/presets'])
      expect(request).toHaveBeenCalledWith(path, { credentials: 'same-origin', cache: 'no-store' });
  });

  it('keeps always-included packages and leaves legacy catalogs unchanged', async () => {
    const owned = ownedComposition();
    const request = vi.fn(async (path: RequestInfo | URL) =>
      Response.json(
        path === STATIC_COMPOSITIONS_ROUTE
          ? owned
          : path === '/hosts/cloud/api/plugins/marketplace/catalog'
            ? catalog
            : { ...presets([]), alwaysIncluded: ['team', 'calendar'] },
      ),
    );
    expect(await createStaticCompositions(request as typeof fetch)()).toEqual(owned);
    const legacy = vi.fn(async (path: RequestInfo | URL) =>
      Response.json(path === STATIC_COMPOSITIONS_ROUTE ? owned : { layers: catalog.layers }),
    );
    expect(await createStaticCompositions(legacy as typeof fetch)()).toEqual(owned);
    expect(legacy).toHaveBeenCalledTimes(2);
  });

  it('does not mount an activation-aware build when the preset snapshot fails', async () => {
    const request = vi.fn(async (path: RequestInfo | URL) =>
      path === STATIC_COMPOSITIONS_ROUTE
        ? Response.json(ownedComposition())
        : path === '/hosts/cloud/api/plugins/marketplace/catalog'
          ? Response.json(catalog)
          : new Response('unavailable', { status: 503 }),
    );
    await expect(createStaticCompositions(request as typeof fetch)()).rejects.toThrow('plugin activation');
  });

  it.each([
    ['the single-page fallback', () => new Response('<!doctype html>', { headers: { 'content-type': 'text/html' } })],
    ['a 404', () => new Response('missing', { status: 404 })],
  ])('runs with no plugins when a build has none (%s)', async (_label, answer) => {
    const compositions = await createStaticCompositions(vi.fn(async () => answer()) as typeof fetch)();
    expect(compositions.session).toMatchObject({ pluginEntries: [], assetPaths: [], stylePaths: [] });
    expect(compositions.host.pluginEntries).toEqual([]);
  });

  it('refuses a broken composition and reads again after a failure', async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ error: 'boom' }, { status: 500 }))
      .mockResolvedValueOnce(Response.json({ host: built.host }))
      .mockResolvedValueOnce(Response.json(built));
    const read = createStaticCompositions(request as typeof fetch);
    await expect(read()).rejects.toThrow('Po answered 500');
    await expect(read()).rejects.toThrow('Invalid web plugin composition');
    await expect(read()).resolves.toEqual(built);
  });

  it('takes its first read only once the rail lists the workspaces', async () => {
    workspacesStore.setState((state) => ({ ...state, hydrated: false }));
    const read = selfHostCompositionSource(
      async () => built,
      async () => ({}),
    ).read();
    let settled = false;
    void read.then(() => (settled = true));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(settled).toBe(false);
    applyWorkspacesSnapshot({ workspaces: [{ id: 'default', root: '/workspace' }] }, CLOUD_HOST_ID);
    await expect(read).resolves.toMatchObject({ workspaces: [{ id: ws, webComposition: built.workspace }] });
    applyWorkspacesSnapshot({ workspaces: [] }, CLOUD_HOST_ID);
  });

  it('mounts the host composition and one per listed workspace, from the page origin', async () => {
    applyWorkspacesSnapshot({ workspaces: [{ id: 'default', root: '/workspace' }] }, CLOUD_HOST_ID);
    const source = selfHostCompositionSource(
      async () => built,
      async () => ({}),
    );
    expect(source.sameOrigin).toBe(true);
    await expect(source.read()).resolves.toEqual({
      host: built.host,
      workspaces: [{ id: ws, webComposition: built.workspace }],
      template: { mount: { scope: 'host' } },
    });
    applyWorkspacesSnapshot({ workspaces: [] }, CLOUD_HOST_ID);
  });

  it('applies the saved layout and background, and keeps the default layout when the read fails', async () => {
    const request = vi.fn(async (_input: RequestInfo | URL) =>
      Response.json({
        values: {
          'web.template': { value: 'po-template-desktop', origin: 'host' },
          'web.backdrop': { origin: 'default' },
        },
      }),
    );
    await expect(readHostWebChoice(request as typeof fetch)).resolves.toEqual({ id: 'po-template-desktop' });
    expect(request).toHaveBeenCalledWith('/hosts/cloud/api/settings?repoRoot=&key=web.template&key=web.backdrop');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const failing = vi.fn(async () => new Response('down', { status: 503 }));
    await expect(readHostWebChoice(failing as typeof fetch)).resolves.toEqual({});
    warn.mockRestore();

    applyWorkspacesSnapshot({ workspaces: [] }, CLOUD_HOST_ID);
    const source = selfHostCompositionSource(
      async () => built,
      async () => ({ id: 'po-template-desktop', backdrop: 'none' }),
    );
    await expect(source.read()).resolves.toMatchObject({
      template: { id: 'po-template-desktop', backdrop: 'none', mount: { scope: 'host' } },
    });
  });
});

describe('self-host runtime', () => {
  function fakeHub() {
    let onSnapshot: ((snapshot: CloudHubSnapshot) => void) | undefined;
    const stop = vi.fn();
    const hub = {
      poll: vi.fn((handlers: { onSnapshot: (snapshot: CloudHubSnapshot) => void }) => {
        onSnapshot = handlers.onSnapshot;
        return stop;
      }),
    } as unknown as CloudHub;
    return { hub, stop, emit: (snapshot: CloudHubSnapshot) => onSnapshot?.(snapshot) };
  }

  it('renders the bundled template without plugins and stops polling on dispose', () => {
    const { hub, stop } = fakeHub();
    const dispose = startSelfHostRuntime({ hub, publish: vi.fn(), focusRuntime: vi.fn() });
    expect(webPluginCompositionStore.state).toMatchObject({ phase: 'ready', template: { mount: { scope: 'host' } } });
    dispose();
    expect(stop).toHaveBeenCalled();
  });

  it('sends hub requests to the Worker routes and makes it the default host until disposed', async () => {
    const fetch = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => Response.json({ workspaces: [] }));
    vi.stubGlobal('fetch', fetch);
    const { hub } = fakeHub();
    const dispose = startSelfHostRuntime({ hub, publish: vi.fn(), focusRuntime: vi.fn() });
    expect(defaultHostId()).toBe(CLOUD_HOST_ID);
    await browserTransport.fetch('/api/workspaces', { method: 'POST', body: '{}' });
    await browserTransport.fetch(`/api/workspaces/${encodeURIComponent(ws)}/sessions`);
    expect(fetch.mock.calls.map(([input]) => input)).toEqual([
      '/hosts/cloud/api/workspaces',
      '/hosts/cloud/api/workspaces/default/sessions',
    ]);
    expect(new Headers(fetch.mock.calls[0]![1]?.headers).get('x-po-csrf')).toBe('1');
    dispose();
    expect(defaultHostId()).toBeUndefined();
    await browserTransport.fetch('/api/workspaces');
    expect(fetch).toHaveBeenLastCalledWith('/api/workspaces', undefined);
  });

  it('marks the focused session scope ready, so its activity panel never reports a missing composition', () => {
    const { hub, emit } = fakeHub();
    const focusRuntime = vi.fn(() => ({ focus: vi.fn(), stop: vi.fn(), client: {} }) as never);
    const dispose = startSelfHostRuntime({ hub, publish: publishToCockpit, focusRuntime });
    const mount = { scope: 'session' as const, sessionId: `${CLOUD_HOST_ID}/s1`, workspaceId: ws };
    // Without a focus, a session scope has no composition: the state that showed "Activity failed to load".
    expect(webPluginMountState(mount).phase).toBe('error');
    emit({ workspaces: [{ id: ws, root: '/workspace' }], sessions: [summary('s1')] });
    setActiveSession(`${CLOUD_HOST_ID}/s1`);
    expect(webPluginMountState(mount)).toEqual({ phase: 'ready' });
    dispose();
  });

  it('with a plugin runtime, focuses the session plugins and leaves composition state to that runtime', () => {
    const { hub, emit } = fakeHub();
    const focusRuntime = vi.fn(() => ({ focus: vi.fn(), stop: vi.fn(), client: {} }) as never);
    const focus = vi.fn();
    webPluginCompositionStore.setState(() => ({ phase: 'loading', mounts: {} }));
    const dispose = startSelfHostRuntime({ hub, publish: publishToCockpit, focusRuntime, plugins: { focus } });
    expect(webPluginCompositionStore.state).toEqual({ phase: 'loading', mounts: {} });
    emit({ workspaces: [{ id: ws, root: '/workspace' }], sessions: [summary('s1')] });
    setActiveSession(`${CLOUD_HOST_ID}/s1`);
    expect(focus).toHaveBeenLastCalledWith(`${CLOUD_HOST_ID}/s1`, ws);
    expect(webPluginMountState({ scope: 'session', sessionId: `${CLOUD_HOST_ID}/s1`, workspaceId: ws }).phase).not.toBe(
      'ready',
    );
    setActiveSession(null);
    expect(focus).toHaveBeenLastCalledWith(null);
    dispose();
  });

  it('publishes the list and gives the focused cloud session its own protocol runtime', () => {
    const { hub, emit } = fakeHub();
    const runtimes: Array<{ focus: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn> }> = [];
    const focusRuntime = vi.fn(() => {
      const runtime = { focus: vi.fn(), stop: vi.fn(), client: {} };
      runtimes.push(runtime);
      return runtime as never;
    });
    const dispose = startSelfHostRuntime({ hub, publish: publishToCockpit, focusRuntime });
    emit({ workspaces: [{ id: ws, root: '/workspace' }], sessions: [summary('s1'), summary('s2')] });
    expect(sessionsStore.state.order).toEqual([`${CLOUD_HOST_ID}/s1`, `${CLOUD_HOST_ID}/s2`]);
    expect(focusRuntime).not.toHaveBeenCalled();

    setActiveSession(`${CLOUD_HOST_ID}/s1`);
    expect(focusRuntime).toHaveBeenLastCalledWith(ws, `${CLOUD_HOST_ID}/s1`);
    expect(runtimes[0]!.focus).toHaveBeenCalledWith(`${CLOUD_HOST_ID}/s1`);
    emit({ workspaces: [{ id: ws, root: '/workspace' }], sessions: [summary('s1'), summary('s2')] });
    expect(focusRuntime).toHaveBeenCalledTimes(1);

    setActiveSession(`${CLOUD_HOST_ID}/s2`);
    expect(runtimes[0]!.stop).toHaveBeenCalled();
    expect(webPluginMountState({ scope: 'session', sessionId: `${CLOUD_HOST_ID}/s2`, workspaceId: ws }).phase).toBe(
      'ready',
    );
    expect(focusRuntime).toHaveBeenLastCalledWith(ws, `${CLOUD_HOST_ID}/s2`);
    dispose();
    expect(runtimes[1]!.stop).toHaveBeenCalled();
  });
});

it('carries the configured member issuer through the self-host bridge', async () => {
  const status = { signedIn: true, issuer: 'https://issuer.example', org: 'personal' };
  const request = vi.fn(async () => Response.json(status));
  await expect(createSelfHostBridge(request as typeof fetch).status()).resolves.toEqual(status);
  expect(request).toHaveBeenCalledWith('/api/auth/account-status');
});

it('acts in the team the sign-in server names, and falls back to the personal space without one', async () => {
  const bootstrap = (session: unknown) =>
    Response.json({ version: 1, issuer: 'https://issuer.example', authBasePath: '/api/auth', methods: {}, session });
  const onTeam = vi.fn(async () =>
    bootstrap({ userId: 'person', email: 'ann@example.com', org: 'team', orgName: 'Lab' }),
  );
  await expect(createSelfHostBridge(onTeam as typeof fetch).status()).resolves.toEqual({
    signedIn: true,
    issuer: 'https://issuer.example',
    email: 'ann@example.com',
    org: 'team',
    team: 'Lab',
    subject: 'person',
  });
  expect(onTeam).toHaveBeenCalledTimes(1);
  expect(onTeam).toHaveBeenCalledWith('/api/auth/bootstrap');

  const personal = { signedIn: true, issuer: 'https://issuer.example', org: 'personal' };
  const alone = vi.fn(async (path: string) =>
    path === '/api/auth/bootstrap' ? bootstrap({ email: 'ann@example.com', org: null }) : Response.json(personal),
  );
  await expect(createSelfHostBridge(alone as unknown as typeof fetch).status()).resolves.toEqual(personal);
});

it('alerts when a listed session newly waits for approval or input, but not on load or for the session in view', () => {
  const waiting = (id: string, approvals: number, awaitingInput = false) => ({
    ...summary(id),
    awaitingInput,
    ...(approvals > 0 ? { pendingApprovalCount: approvals } : {}),
  });
  const first = attentionAlerts(undefined, [waiting('a', 1), waiting('b', 0)], undefined);
  expect(first.alerts).toEqual([]);
  const second = attentionAlerts(
    first.seen,
    [waiting('a', 1), waiting('b', 2, true), waiting('c', 1)],
    `${CLOUD_HOST_ID}/c`,
  );
  expect(second.alerts).toEqual([
    {
      sessionId: `${CLOUD_HOST_ID}/b`,
      entryId: 'approval:2',
      title: 'Approval needed',
      body: '2 requests are waiting for your approval.',
      name: 'b',
    },
    {
      sessionId: `${CLOUD_HOST_ID}/b`,
      entryId: 'input',
      title: 'Input needed',
      body: 'The agent is waiting for your answer.',
      name: 'b',
    },
  ]);
  // Answering clears the count, so the next request alerts again.
  const cleared = attentionAlerts(second.seen, [waiting('b', 0)], undefined);
  expect(attentionAlerts(cleared.seen, [waiting('b', 1)], undefined).alerts).toHaveLength(1);
});

it('signals successful sign-out opaquely, ignores unrelated messages and reloads only once', async () => {
  const tab = new EventTarget();
  const postMessage = vi.fn();
  const close = vi.fn();
  const localStorage = { setItem: vi.fn(), removeItem: vi.fn() };
  let receive: (event: { data: unknown }) => void = vi.fn();
  class Channel {
    constructor(name: string) {
      expect(name).toBe('po-auth');
    }
    postMessage = postMessage;
    close = close;
    set onmessage(listener: typeof receive) {
      receive = listener;
    }
  }
  vi.stubGlobal('window', Object.assign(tab, { BroadcastChannel: Channel, localStorage }));
  const reload = vi.fn();
  const stop = watchIdentityChanges(reload);
  const leave = vi.fn();
  const bridge = createSelfHostBridge(
    vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 500 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 })),
    leave,
  );
  await expect(bridge.signOut()).rejects.toThrow('500');
  expect(postMessage).not.toHaveBeenCalled();
  expect(localStorage.setItem).not.toHaveBeenCalled();
  await bridge.signOut();
  expect(postMessage).toHaveBeenCalledWith(1);
  expect(localStorage.setItem).toHaveBeenCalledWith('po-auth', '1');
  expect(localStorage.removeItem).toHaveBeenCalledWith('po-auth');
  receive({ data: { org: 'other' } });
  expect(reload).not.toHaveBeenCalled();
  receive({ data: 1 });
  tab.dispatchEvent(Object.assign(new Event('storage'), { key: 'po-auth', newValue: '1' }));
  expect(reload).toHaveBeenCalledOnce();
  stop();
  expect(close).toHaveBeenCalledOnce();
});

it('listens for storage alone without BroadcastChannel and unsubscribes on teardown', () => {
  const tab = new EventTarget();
  vi.stubGlobal('window', tab);
  const reload = vi.fn();
  const first = watchIdentityChanges(reload);
  first();
  const stop = watchIdentityChanges(reload);
  for (const key of ['unrelated', 'po-auth'])
    tab.dispatchEvent(Object.assign(new Event('storage'), { key, newValue: '1' }));
  expect(reload).toHaveBeenCalledOnce();
  stop();
});
