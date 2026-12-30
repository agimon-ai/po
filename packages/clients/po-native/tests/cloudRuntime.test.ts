import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-native', () => ({
  AppState: { currentState: 'active', addEventListener: () => ({ remove: () => undefined }) },
}));

const fake = vi.hoisted(() => ({
  state: {
    byId: {} as Record<string, { summary: { id: string; workspaceId?: string } }>,
    activeId: null as string | null,
  },
  clients: [] as Array<{ openLink: () => Promise<unknown> }>,
  runtimes: [] as Array<{ focus: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn> }>,
  sessions: vi.fn(),
  workspaces: vi.fn(),
  access: vi.fn(),
  pauseRevokedOutbox: vi.fn(async () => undefined),
  lifecycle: vi.fn(),
  lifecycleWatches: [] as Array<{
    client: unknown;
    publish: (snapshots: object) => void;
    stop: ReturnType<typeof vi.fn>;
  }>,
  accessWatches: [] as Array<{
    client: unknown;
    hostId: string;
    publish: (rights: Readonly<Record<string, boolean>>) => void;
    stop: ReturnType<typeof vi.fn>;
  }>,
  link: vi.fn((_socket: unknown, _options: unknown) => ({ link: true })),
}));
vi.mock('@agimon-ai/po-web-dashboard/core', async () => ({
  ...(await import('../../../core/po-web-dashboard/src/web/lib/connectStages')),
  ...(await import('../../../core/po-web-dashboard/src/web/lib/hostIdentity')),
  createCloudHub: (await import('../../../core/po-web-dashboard/src/web/lib/cloudHub')).createCloudHub,
  sessionsStore: { state: fake.state },
  applySessionsSnapshot: (snapshot: { sessions: Array<{ id: string; workspaceId?: string }> }, hostId: string) => {
    fake.sessions(snapshot, hostId);
    for (const id of Object.keys(fake.state.byId)) if (id.startsWith(`${hostId}/`)) delete fake.state.byId[id];
    for (const summary of snapshot.sessions) fake.state.byId[summary.id] = { summary };
  },
  applySessionInteractions: fake.access,
  pauseRevokedOutbox: fake.pauseRevokedOutbox,
  applySessionLifecycleSnapshot: fake.lifecycle,
  watchHubLifecycle: (client: unknown, publish: (snapshots: object) => void) => {
    const stop = vi.fn();
    fake.lifecycleWatches.push({ client, publish, stop });
    return stop;
  },
  watchHubAccess: (client: unknown, publish: (rights: Readonly<Record<string, boolean>>) => void, hostId: string) => {
    const stop = vi.fn();
    fake.accessWatches.push({ client, publish, hostId, stop });
    return stop;
  },
  applyWorkspacesSnapshot: fake.workspaces,
  setActiveSession: (id: string | null) => {
    fake.state.activeId = id;
  },
}));
vi.mock('@agimon-ai/po-core/protocolTransport', () => ({
  webSocketLink: fake.link,
  createProtocolClient: (options: { openLink: () => Promise<unknown> }) => {
    const client = { openLink: options.openLink };
    fake.clients.push(client);
    return client;
  },
}));
vi.mock('expo/fetch', () => ({ fetch: vi.fn() }));
vi.mock('../src/services/cloudHosts', () => ({ syncCloudComputers: vi.fn() }));
vi.mock('../src/services/sessionRuntime', () => ({
  startSessionRuntime: () => {
    const runtime = { focus: vi.fn(), stop: vi.fn() };
    fake.runtimes.push(runtime);
    return runtime;
  },
}));
vi.mock('../src/services/clientIdentity', () => ({
  refreshClientDeviceName: vi.fn(async () => undefined),
  currentClientMetadata: () => ({
    version: 1,
    deviceId: 'cloud-device',
    instanceId: 'cloud-app',
    clientKind: 'ios',
    deviceName: 'Phone',
    nameUpdatedAt: 1,
  }),
}));
vi.mock('../src/services/accountClient', () => ({ cloudCookie: vi.fn(async () => undefined) }));
vi.mock('../src/app/homeState', () => ({ createHomeReader: () => ({ setSupported: vi.fn(), close: vi.fn() }) }));

import {
  CLOUD_REAUTHENTICATE_CLOSE,
  addCloudCoordinator,
  setCloudSessionRole,
  createCloudSession,
  previewCloudSession,
  deleteCloudSession,
  cloudComputerLink,
  cloudApiSend,
  cloudHeaders,
  cloudFetch as admittedFetch,
  cloudPushEnrollment,
  setCloudProviderKey,
  startCloudRuntime,
  type CloudSocket,
} from '../src/app/cloudRuntime';
import type { CloudHostRecord } from '../src/services/cloudHosts';

const host: CloudHostRecord = {
  kind: 'cloud',
  id: '11111111-1111-4111-8111-111111111111',
  origin: 'https://cloud.example.com',
  label: 'Po Cloud',
  person: { issuer: 'https://cloud.example.com', subject: 'person' },
  networkId: 'org-1',
};
const q = (id: string) => `${host.id}/${id}`;

type Listener = (event?: { code?: number; message?: string }) => void;
class FakeSocket implements CloudSocket {
  static all: FakeSocket[] = [];
  binaryType = 'blob';
  readyState = 0;
  closed = false;
  listeners = new Map<string, Listener[]>();
  constructor(
    readonly url: string,
    readonly protocols: string[] | null,
    readonly options: { headers: Record<string, string> },
  ) {
    FakeSocket.all.push(this);
  }
  send() {}
  close() {
    this.closed = true;
  }
  addEventListener(type: string, listener: Listener) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  emit(type: string, event?: { code?: number; message?: string }) {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

function cloudFetch() {
  return vi.fn(async (url: string, _init?: { headers?: Record<string, string> }) => {
    const path = url.slice(host.origin.length).replace(/^\/hosts\/cloud\//u, '/');
    if (path === '/api/directory')
      return Response.json({
        version: 1,
        workspaces: [{ id: 'ws-1', root: '/w' }],
        sessions: [
          { id: 's-1', name: 'One', workspaceId: 'ws-1' },
          { id: 's-2', name: 'Two', workspaceId: 'ws-1' },
        ],
      });
    if (path === '/api/workspaces/ws-1/sessions/s-1') return Response.json({ id: 's-1' });
    if (path === '/api/workspaces') return Response.json({ workspaces: [{ id: 'ws-1', root: '/w' }] });
    if (path === '/api/workspaces/ws-1/sessions')
      return Response.json({
        sessions: [
          { id: 's-1', name: 'One' },
          { id: 's-2', name: 'Two' },
        ],
      });
    return new Response('missing', { status: 404 });
  });
}
const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

beforeEach(() => {
  fake.state.byId = {};
  fake.state.activeId = null;
  fake.clients = [];
  fake.runtimes = [];
  fake.accessWatches = [];
  fake.access.mockClear();
  fake.pauseRevokedOutbox.mockClear();
  fake.link.mockClear();
  FakeSocket.all = [];
});
afterEach(() => {
  vi.useRealTimers();
});

describe('cloud runtime', () => {
  it('skips Home immediately and cancels pending session upgrades on focus loss', async () => {
    vi.useFakeTimers();
    const runtime = startCloudRuntime(host, {
      cookie: async () => 'po.session=abc',
      fetch: cloudFetch() as unknown as typeof fetch,
      Socket: FakeSocket,
    });
    expect(runtime.home.setSupported).toHaveBeenCalledWith(false);
    await flush();
    runtime.open(q('s-1'));
    const opening = fake.clients[0]!.openLink();
    await flush();
    const socket = FakeSocket.all.at(-1)!;
    runtime.open(null);
    await expect(opening).rejects.toThrow('replaced');
    expect(socket.closed).toBe(true);
    runtime.close();
    expect(vi.getTimerCount()).toBe(0);
  });
  it('lists with cookie admission and binds the focused session once its workspace is known', async () => {
    const fetch = cloudFetch();
    const onSummariesLoaded = vi.fn();
    const runtime = startCloudRuntime(host, {
      cookie: async () => 'po.session=abc',
      fetch: fetch as unknown as typeof globalThis.fetch,
      Socket: FakeSocket,
      onSummariesLoaded,
    });
    runtime.open(q('s-1'));
    expect(fake.state.activeId).toBe(q('s-1'));
    expect(fake.clients).toHaveLength(0);
    await flush();
    expect(onSummariesLoaded).toHaveBeenCalled();
    for (const [, init] of fetch.mock.calls)
      expect(init?.headers).toMatchObject({ Cookie: 'po.session=abc', 'x-po-org': 'org-1' });
    expect(fake.workspaces).toHaveBeenCalledWith({ workspaces: [{ id: q('ws-1'), root: '/w' }] }, host.id);
    expect(fake.clients).toHaveLength(1);
    expect(fake.runtimes[0]!.focus).toHaveBeenCalledWith(q('s-1'));
    const access = fake.accessWatches[0]!;
    expect(access).toMatchObject({ client: fake.clients[0], hostId: host.id });
    access.publish({ [q('s-1')]: false });
    expect(fake.access).toHaveBeenLastCalledWith({ [q('s-1')]: false }, host.id);
    access.publish({ [q('s-1')]: true });
    expect(fake.access).toHaveBeenLastCalledWith({ [q('s-1')]: true }, host.id);

    const linking = fake.clients[0]!.openLink();
    await flush();
    const socket = FakeSocket.all.at(-1)!;
    expect(new URL(socket.url).pathname).toBe('/api/workspaces/ws-1/sessions/s-1/ws');
    const encoded = new URL(socket.url).searchParams.get('poClient');
    expect(encoded).toBeTruthy();
    expect(JSON.parse(atob(encoded!))).toMatchObject({ deviceId: 'cloud-device', instanceId: 'cloud-app' });
    expect(socket.options.headers).toEqual({ Cookie: 'po.session=abc', 'x-po-org': 'org-1' });
    expect(socket.binaryType).toBe('arraybuffer');
    expect(fake.link).not.toHaveBeenCalled();
    socket.emit('open');
    await expect(linking).resolves.toEqual({ link: true });
    expect(fake.link).toHaveBeenCalledWith(socket);
    runtime.close();
    expect(fake.runtimes[0]!.stop).toHaveBeenCalled();
    expect(access.stop).toHaveBeenCalledOnce();
    expect(socket.closed).toBe(true);
    expect(fake.state.activeId).toBeNull();
  });

  it('drops the health deadline even when a pending cloud check ignores abort', async () => {
    vi.useFakeTimers();
    const fetch = cloudFetch();
    const runtime = startCloudRuntime(host, {
      cookie: async () => 'po.session=abc',
      fetch: fetch as unknown as typeof globalThis.fetch,
      Socket: FakeSocket,
    });
    await flush();
    runtime.open(q('s-1'));
    const opening = fake.clients[0]!.openLink();
    await flush();
    const socket = FakeSocket.all.at(-1)!;
    socket.emit('open');
    await opening;
    fetch.mockImplementationOnce(() => new Promise(() => undefined));
    socket.emit('close', { code: 1006 });
    await flush();
    runtime.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('replaces the protocol client on a focus switch and closes the previous socket', async () => {
    const runtime = startCloudRuntime(host, {
      cookie: async () => 'po.session=abc',
      fetch: cloudFetch() as unknown as typeof fetch,
      Socket: FakeSocket,
    });
    await flush();
    runtime.open(q('s-1'));
    const linking = fake.clients[0]!.openLink();
    await flush();
    FakeSocket.all.at(-1)!.emit('open');
    await linking;
    runtime.open(q('s-2'));
    expect(fake.clients).toHaveLength(2);
    expect(fake.runtimes[0]!.stop).toHaveBeenCalled();
    expect(fake.accessWatches[0]!.stop).toHaveBeenCalledOnce();
    expect(fake.accessWatches[1]!.client).toBe(fake.clients[1]);
    expect(fake.lifecycleWatches.at(-2)!.stop).toHaveBeenCalledOnce();
    expect(fake.lifecycleWatches.at(-1)!.client).toBe(fake.clients[1]);
    const snapshots = { [q('s-2')]: { sessionId: q('s-2'), state: 'opening' } };
    fake.lifecycleWatches.at(-1)!.publish(snapshots);
    expect(fake.lifecycle).toHaveBeenLastCalledWith(snapshots, host.id);
    expect(FakeSocket.all[1]!.closed).toBe(true);
    expect(fake.pauseRevokedOutbox).not.toHaveBeenCalled();
    expect(fake.runtimes[1]!.focus).toHaveBeenCalledWith(q('s-2'));
    // A session of another host is not this runtime's to focus.
    runtime.open('22222222-2222-4222-8222-222222222222/s-1');
    expect(fake.runtimes[1]!.stop).toHaveBeenCalled();
    expect(fake.accessWatches[1]!.stop).toHaveBeenCalledOnce();
    expect(fake.lifecycleWatches.at(-1)!.stop).toHaveBeenCalledOnce();
    runtime.close();
  });

  it.each(['same', 'blurred', 'teammate', 'revoked', 'discarded', 'redirected'])(
    'gates 4401 on exact session and principal: %s',
    async (scenario) => {
      const request = cloudFetch();
      const onError = vi.fn();
      const runtime = startCloudRuntime(host, {
        onError,
        cookie: async () => 'po.session=abc',
        fetch: request as unknown as typeof fetch,
        Socket: FakeSocket,
      });
      await flush();
      runtime.open(q('s-1'));
      const linking = fake.clients[0]!.openLink();
      await flush();
      FakeSocket.all[1]!.emit('open');
      await linking;
      FakeSocket.all[1]!.emit('close', { code: 1000 });
      expect(fake.clients).toHaveLength(1);
      const second = fake.clients[0]!.openLink();
      await flush();
      FakeSocket.all[2]!.emit('open');
      await second;
      FakeSocket.all[2]!.emit('close', { code: CLOUD_REAUTHENTICATE_CLOSE });
      expect(onError).toHaveBeenLastCalledWith('Sign in again to reach Po Cloud.', true);
      expect(fake.pauseRevokedOutbox).not.toHaveBeenCalled();
      await runtime.wake(q('s-1'));
      expect(fake.clients).toHaveLength(1);
      if (scenario === 'revoked') request.mockResolvedValueOnce(new Response(null, { status: 403 }));
      if (scenario === 'redirected')
        request.mockResolvedValueOnce(Object.defineProperty(new Response(), 'redirected', { value: true }));
      if (scenario === 'blurred') runtime.open(null);
      const checking = runtime.resumeCloudSession?.(
        scenario === 'teammate' ? { ...host, person: { ...host.person, subject: 'other' } } : host,
      );
      if (scenario === 'discarded') runtime.discardCloudReturn?.();
      const restored = await checking;
      if (scenario === 'blurred') {
        expect(restored).toBe(q('s-1'));
        expect(fake.clients).toHaveLength(1);
        runtime.open(restored!);
      } else if (scenario !== 'same') {
        expect(restored).toBeUndefined();
        await runtime.wake(q('s-1'));
        expect(fake.clients).toHaveLength(1);
        runtime.close();
        return;
      }
      expect(request).toHaveBeenCalledWith(
        host.origin + '/api/workspaces/ws-1/sessions/s-1',
        expect.objectContaining({ cache: 'no-store' }),
      );
      expect(fake.clients).toHaveLength(2);
      expect(fake.runtimes[0]!.stop).toHaveBeenCalled();
      expect(fake.runtimes[1]!.focus).toHaveBeenCalledWith(q('s-1'));
      runtime.close();
    },
  );

  it.each([
    [4403, 0],
    [1006, 403],
    [1006, 404],
  ])('blocks wake after %i without notice (HTTP %i)', async (code, status) => {
    const request = cloudFetch();
    const options = {
      cookie: async () => 'po.session=abc',
      fetch: request as unknown as typeof fetch,
      Socket: FakeSocket,
    };
    const runtime = startCloudRuntime(host, options);
    try {
      await flush();
      runtime.open(q('s-1'));
      const linking = fake.clients[0]!.openLink();
      await flush();
      const socket = FakeSocket.all.at(-1)!;
      socket.emit('open');
      await linking;
      if (code === 1006) request.mockResolvedValueOnce(new Response(null, { status }));
      socket.emit('close', { code });
      if (code === 1006) {
        await runtime.wake(q('s-1'));
        await flush();
        expect(request).toHaveBeenCalledWith(
          host.origin + '/api/workspaces/ws-1/sessions/s-1',
          expect.objectContaining({
            cache: 'no-store',
            headers: expect.objectContaining({ Cookie: 'po.session=abc', 'x-po-org': host.networkId }),
          }),
        );
      }
      expect(await runtime.resumeCloudSession?.(host)).toBeUndefined();
      expect(fake.runtimes[0]!.stop).toHaveBeenCalledOnce();
      expect(fake.pauseRevokedOutbox).toHaveBeenCalledExactlyOnceWith(host.id, q('s-1'));
      await runtime.wake(q('s-1'));
      runtime.open(null);
      runtime.open(q('s-1'));
      await runtime.wake(q('s-1'));
      expect(fake.clients).toHaveLength(1);
    } finally {
      runtime.close();
    }
  });

  it('fails a socket attempt that closes before opening, and refuses without a cookie', async () => {
    let cookie: string | undefined = 'po.session=abc';
    const runtime = startCloudRuntime(host, {
      cookie: async () => cookie,
      fetch: cloudFetch() as unknown as typeof fetch,
      Socket: FakeSocket,
    });
    await flush();
    runtime.open(q('s-1'));
    const failing = fake.clients[0]!.openLink();
    await flush();
    FakeSocket.all[1]!.emit('close', { code: 1006 });
    await expect(failing).rejects.toThrow('closed the socket before it opened');
    expect(FakeSocket.all[1]!.closed).toBe(true);
    cookie = undefined;
    await expect(fake.clients[0]!.openLink()).rejects.toThrow('Sign in again');
    expect(FakeSocket.all).toHaveLength(2);
    runtime.close();
  });

  it('reports list failures and clears them on the next good round', async () => {
    vi.useFakeTimers();
    let down = true;
    const fetch = cloudFetch();
    const onError = vi.fn();
    const runtime = startCloudRuntime(host, {
      cookie: async () => 'po.session=abc',
      fetch: (async (url: string, init?: { headers?: Record<string, string> }) =>
        down ? new Response('unavailable', { status: 503 }) : fetch(url, init)) as unknown as typeof globalThis.fetch,
      Socket: FakeSocket,
      pollMs: 1_000,
      onError,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(onError).toHaveBeenLastCalledWith('unavailable');
    down = false;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(onError).toHaveBeenLastCalledWith(undefined);
    runtime.close();
  });
});

const httpMetadata = Buffer.from(
  JSON.stringify({
    version: 1,
    deviceId: 'cloud-device',
    instanceId: 'cloud-app',
    clientKind: 'ios',
    deviceName: 'Phone',
    nameUpdatedAt: 1,
  }),
).toString('base64url');

describe('cloud provider key', () => {
  it('posts and deletes the org key with cookie admission and surfaces refusals', async () => {
    const fetch = vi.fn(async (_url: string, _init?: unknown) => new Response(null, { status: 204 }));
    const options = { cookie: async () => 'po.session=abc', fetch: fetch as unknown as typeof globalThis.fetch };
    await setCloudProviderKey(host, 'sk-test', options);
    expect(fetch).toHaveBeenLastCalledWith('https://cloud.example.com/api/orgs/org-1/provider-key', {
      method: 'POST',
      redirect: 'error',
      headers: {
        'content-type': 'application/json',
        Cookie: 'po.session=abc',
        'x-po-org': 'org-1',
        'x-po-client-metadata': httpMetadata,
      },
      body: JSON.stringify({ apiKey: 'sk-test' }),
    });
    await setCloudProviderKey(host, null, options);
    expect(fetch).toHaveBeenLastCalledWith('https://cloud.example.com/api/orgs/org-1/provider-key', {
      method: 'DELETE',
      redirect: 'error',
      headers: { Cookie: 'po.session=abc', 'x-po-org': 'org-1', 'x-po-client-metadata': httpMetadata },
    });
    fetch.mockResolvedValueOnce(new Response('Only owners and admins can set the key.', { status: 403 }));
    await expect(setCloudProviderKey(host, 'sk-test', options)).rejects.toThrow('Only owners and admins');
    await expect(setCloudProviderKey(host, 'sk', { ...options, cookie: async () => undefined })).rejects.toThrow(
      'Sign in again',
    );
  });
});

describe('cloud push enrollment', () => {
  it("puts and deletes this installation on the person's account with the app origin and CSRF header", async () => {
    const fetch = vi.fn(async (_url: string, _init?: unknown) => new Response(null, { status: 204 }));
    const options = { cookie: async () => 'po.session=abc', fetch: fetch as unknown as typeof globalThis.fetch };
    const enrollment = cloudPushEnrollment(host, options);
    const url = 'https://cloud.example.com/api/owner/push/installations/cloud-device';
    const admitted = {
      origin: 'po://',
      'x-po-csrf': '1',
      Cookie: 'po.session=abc',
      'x-po-org': 'org-1',
      'x-po-client-metadata': httpMetadata,
    };
    await enrollment.register({ platform: 'ios', token: 'apns', environment: 'development' });
    expect(fetch).toHaveBeenLastCalledWith(url, {
      method: 'PUT',
      redirect: 'error',
      headers: { ...admitted, 'content-type': 'application/json' },
      body: JSON.stringify({ platform: 'ios', token: 'apns', apnsEnvironment: 'sandbox' }),
    });
    await enrollment.register({ platform: 'ios', token: 'apns', environment: 'production' });
    expect(JSON.parse((fetch.mock.lastCall![1] as { body: string }).body)).toMatchObject({
      apnsEnvironment: 'production',
    });
    await enrollment.register({ platform: 'android', token: 'fcm' });
    expect(JSON.parse((fetch.mock.lastCall![1] as { body: string }).body)).toEqual({
      platform: 'android',
      token: 'fcm',
      apnsEnvironment: null,
    });
    await enrollment.unregister();
    expect(fetch).toHaveBeenLastCalledWith(url, { method: 'DELETE', redirect: 'error', headers: admitted });
    await expect(cloudPushEnrollment(host, { ...options, cookie: async () => undefined }).unregister()).rejects.toThrow(
      'Sign in again',
    );
  });
});
describe('hosted Po Cloud host', () => {
  const hosted: CloudHostRecord = { ...host, hosted: { apiPrefix: '/hosts/cloud' } };
  it('waits for the new org directory before using a retained session ID, including on wake', async () => {
    const options = {
      cookie: async () => 'po.session=abc',
      fetch: cloudFetch() as unknown as typeof globalThis.fetch,
      Socket: FakeSocket,
    };
    const first = startCloudRuntime(hosted, options);
    await flush();
    first.open(q('s-1'));
    first.close();
    expect(fake.lifecycleWatches.at(-1)!.stop).toHaveBeenCalledOnce();
    expect(fake.state.byId[q('s-1')]?.summary.workspaceId).toBe(q('ws-1'));

    const second = startCloudRuntime({ ...hosted, networkId: 'org-2' }, options);
    try {
      second.open(q('s-1'));
      const waking = second.wake(q('s-1'));
      expect(fake.clients).toHaveLength(1);
      await waking;
      await flush();
      expect(fake.clients).toHaveLength(2);
      const linking = fake.clients[1]!.openLink();
      await flush();
      const socket = FakeSocket.all.at(-1)!;
      expect(new URL(socket.url).pathname).toBe('/hosts/cloud/api/orgs/org-2/workspaces/ws-1/sessions/s-1/ws');
      socket.emit('open');
      await linking;
    } finally {
      second.close();
    }
  });
  it('does not reconnect a lifecycle client under a different workspace', async () => {
    const runtime = startCloudRuntime(hosted, {
      cookie: async () => 'po.session=abc',
      fetch: cloudFetch() as unknown as typeof globalThis.fetch,
      Socket: FakeSocket,
    });
    try {
      await flush();
      runtime.open(q('s-1'));
      fake.state.byId[q('s-1')]!.summary.workspaceId = q('ws-2');
      await expect(fake.clients[0]!.openLink()).rejects.toThrow('replaced');
      expect(FakeSocket.all).toHaveLength(1);
      await runtime.wake(q('s-1'));
      expect(fake.lifecycleWatches.at(-2)!.stop).toHaveBeenCalledOnce();
      const linking = fake.clients[1]!.openLink();
      await flush();
      const socket = FakeSocket.all.at(-1)!;
      expect(new URL(socket.url).pathname).toBe('/hosts/cloud/api/orgs/org-1/workspaces/ws-2/sessions/s-1/ws');
      socket.emit('open');
      await linking;
    } finally {
      runtime.close();
    }
  });
  it('pins the hosted directory and session sockets to the saved organization', async () => {
    const runtime = startCloudRuntime(hosted, {
      cookie: async () => 'po.session=abc',
      fetch: cloudFetch() as unknown as typeof globalThis.fetch,
      Socket: FakeSocket,
    });
    runtime.open(q('s-1'));
    await flush();
    expect(new URL(FakeSocket.all[0]!.url).pathname).toBe('/hosts/cloud/api/orgs/org-1/ws');
    const linking = fake.clients[0]!.openLink();
    await flush();
    const socket = FakeSocket.all.at(-1)!;
    expect(new URL(socket.url).pathname).toBe('/hosts/cloud/api/orgs/org-1/workspaces/ws-1/sessions/s-1/ws');
    socket.emit('open');
    await linking;
    runtime.close();
  });
  it('reaches the cloud API under the hosted prefix and refuses paths outside it', async () => {
    const fetch = vi.fn(async (_url: string, _init?: object) => Response.json({ sessionId: 's-1' }));
    const options = { cookie: async () => 'po.session=abc', fetch: fetch as unknown as typeof globalThis.fetch };
    await createCloudSession({ ...hosted, workspaceId: 'ws-1' }, {}, options);
    expect(fetch.mock.calls[0]?.[0]).toBe('https://cloud.example.com/hosts/cloud/api/workspaces/ws-1/sessions');
    // The hosted gateway refuses a cookie write without the app origin and its CSRF header; a read needs neither.
    expect(fetch.mock.calls[0]?.[1]).toMatchObject({ method: 'POST', headers: { origin: 'po://', 'x-po-csrf': '1' } });
    await admittedFetch(hosted, options)('https://cloud.example.com/hosts/cloud/api/workspaces');
    expect(fetch.mock.lastCall?.[1]).not.toHaveProperty('headers.x-po-csrf');
    await expect(admittedFetch(hosted, options)('https://cloud.example.com/api/workspaces')).rejects.toThrow(
      'configured Po Cloud API',
    );
    await expect(admittedFetch(hosted, options)('https://other.example/hosts/cloud/api/workspaces')).rejects.toThrow(
      'configured Po Cloud API',
    );
    await expect(
      cloudPushEnrollment(hosted, options).register({ platform: 'ios', token: 't', environment: 'production' }),
    ).resolves.toBeInstanceOf(Response);
    expect(fetch).toHaveBeenLastCalledWith(
      expect.stringMatching(/^https:\/\/cloud\.example\.com\/api\/owner\/push\/installations\//u),
      expect.anything(),
    );
  });
});
describe('cloud sessions', () => {
  const admitted = { Cookie: 'po.session=abc', 'x-po-org': 'org-1', 'x-po-client-metadata': httpMetadata };
  /** A cloud with workspaces `ws-1` and `ws-2` that lists each created session. */
  function cloud() {
    const created: Array<{ id: string; workspaceId: string }> = [];
    const fetch = vi.fn(async (url: string, init?: { method?: string; body?: string }) => {
      const path = new URL(url).pathname;
      if (path === '/api/workspaces')
        return Response.json({
          workspaces: [
            { id: 'ws-1', root: '/a' },
            { id: 'ws-2', root: '/b' },
          ],
        });
      const match = /^\/api\/workspaces\/([^/]+)\/sessions(?:\/([^/]+))?$/u.exec(path);
      if (match && init?.method === 'POST') {
        created.push({ id: `s-${created.length + 1}`, workspaceId: match[1]! });
        return Response.json({ sessionId: created.at(-1)!.id });
      }
      if (match && init?.method === 'DELETE')
        return match[2] === 'gone'
          ? new Response('No such session.', { status: 404 })
          : new Response(null, { status: 204 });
      if (match)
        return Response.json({
          sessions: created.filter((s) => s.workspaceId === match[1]).map((s) => ({ id: s.id, name: 'New' })),
        });
      return new Response('missing', { status: 404 });
    });
    return {
      fetch,
      options: { cookie: async () => 'po.session=abc', fetch: fetch as unknown as typeof globalThis.fetch },
    };
  }

  it('posts the reviewed personal selection once and stops on audience shift', async () => {
    const expected = { expectedAudience: 'private', expectedProfile: { scope: 'member', id: 'maya' } };
    const fetch = vi.fn(async (url: string, _init?: RequestInit) => {
      if (url.endsWith('/sessions/preview')) return Response.json(expected);
      if (url.endsWith('/launch-profiles')) return Response.json({ profiles: [{ name: 'maya', private: true }] });
      return new Response('Changed', { status: 409 });
    });
    const options = { cookie: async () => 'po.session=abc', fetch: fetch as unknown as typeof globalThis.fetch };
    const preview = await previewCloudSession(host, q('ws-2'), 'maya', options);
    await expect(createCloudSession(host, { workspaceId: q('ws-2'), preview }, options)).resolves.toEqual({
      error: 'cloud_preview_changed',
    });
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(JSON.parse(fetch.mock.calls[2]?.[1]?.body as string)).toEqual({
      ...expected,
      selection: { profile: 'maya' },
    });
  });

  it('starts in the personal workspace with cookie admission and lists the new session at once', async () => {
    const { fetch, options } = cloud();
    const result = await createCloudSession({ ...host, workspaceId: 'ws-2' }, { name: 'Review' }, options);
    expect(result).toEqual({ sessionId: q('s-1') });
    expect(fetch).toHaveBeenCalledWith('https://cloud.example.com/api/workspaces/ws-2/sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...admitted },
      redirect: 'error',
      body: JSON.stringify({ name: 'Review' }),
    });
    expect(fake.state.byId[q('s-1')]?.summary.workspaceId).toBe(q('ws-2'));
  });

  it('refuses unversioned, missing and revoked grants before opening a connection', () => {
    const computer = { hostId: 'relay', generation: 1 };
    for (const grant of [
      computer,
      { ...computer, protocolVersion: 1 as const, state: 'online' as const },
      {
        ...computer,
        protocolVersion: 1 as const,
        state: 'online' as const,
        grantEpoch: '1',
        terminal: 'grant_revoked' as const,
      },
    ])
      expect(() => cloudHeaders({ ...host, computer: grant }, 'cookie')).toThrow('Scoped remote access');
  });
  const relay: CloudHostRecord = {
    ...host,
    hosted: { apiPrefix: '/hosts/cloud' },
    computer: { hostId: 'relay', generation: 1, protocolVersion: 1, state: 'online', grantEpoch: '1' },
  };
  it('disconnects only the current authenticated phone through the scoped gateway', async () => {
    const fetcher = vi.fn(async () => new Response(null, { status: 204 }));
    const send = cloudApiSend(relay, { cookie: async () => 'cookie', fetch: fetcher as unknown as typeof fetch });
    await send({ method: 'POST', target: '/api/relay/disconnect' });
    expect(fetcher).toHaveBeenCalledExactlyOnceWith(
      host.origin + '/hosts/relay/api/relay/disconnect',
      expect.objectContaining({
        method: 'POST',
        redirect: 'error',
        headers: expect.objectContaining({
          origin: 'po://',
          'x-po-csrf': '1',
          'x-po-relay-generation': '1',
          'x-po-relay-epoch': '1',
          Cookie: 'cookie',
        }),
      }),
    );
  });
  it.each([1000, 1011, 4403, 1006])('requests revalidation on every unexpected bridge close (%i)', async (code) => {
    const onUnexpectedClose = vi.fn();
    const controller = new AbortController();
    const opened = cloudComputerLink(relay, {
      cookie: async () => 'cookie',
      Socket: FakeSocket,
      onUnexpectedClose,
      signal: controller.signal,
    })();
    await Promise.resolve();
    const socket = FakeSocket.all.at(-1)!;
    expect(socket.options.headers).toMatchObject({
      'x-po-relay-version': '1',
      'x-po-relay-generation': '1',
      'x-po-relay-epoch': '1',
    });
    socket.emit('open');
    await opened;
    socket.emit('close', { code });
    controller.abort();
    socket.emit('close', { code });
    expect(onUnexpectedClose).toHaveBeenCalledOnce();
  });
  it.each([403, 409])('probes the directory without retrying a denied write (%i)', async (status) => {
    const onAdmissionLost = vi.fn();
    const fetcher = vi.fn(async () => new Response(null, { status }));
    const send = cloudApiSend(relay, {
      cookie: async () => 'cookie',
      fetch: fetcher as unknown as typeof fetch,
      onAdmissionLost,
    });
    for (const computer of [
      relay.computer,
      { ...relay.computer, state: 'offline' },
      { ...relay.computer, grantEpoch: '2' },
    ]) {
      fetcher
        .mockResolvedValueOnce(new Response(null, { status }))
        .mockResolvedValueOnce(Response.json({ computers: [computer] }));
      await send({ method: 'POST', target: '/api/sessions' });
      await vi.waitFor(() =>
        expect(fetcher).toHaveBeenLastCalledWith(
          host.origin + '/api/owner/relay-computers',
          expect.objectContaining({ redirect: 'error' }),
        ),
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(onAdmissionLost).toHaveBeenCalledTimes(computer?.grantEpoch === '2' ? 1 : 0);
    }
    expect(fetcher).toHaveBeenCalledTimes(6);
  });
  it.each([410, 426, 503])('distinguishes terminal or incompatible admissions from outages (%i)', async (status) => {
    const onAdmissionLost = vi.fn();
    const send = cloudApiSend(relay, {
      cookie: async () => 'cookie',
      fetch: vi.fn(async () => new Response(null, { status })) as unknown as typeof fetch,
      onAdmissionLost,
    });
    await send({ method: 'GET', target: '/api/sessions' });
    expect(onAdmissionLost).toHaveBeenCalledTimes(status === 503 ? 0 : 1);
  });
  it('creates on the selected computer, not the hosted directory, and does not retry a failed write', async () => {
    const hostId = `relay-${'A'.repeat(43)}`;
    const computer: CloudHostRecord = {
      ...host,
      hosted: { apiPrefix: '/hosts/cloud' },
      workspaceId: 'ws-2',
      computer: { hostId, generation: 4, protocolVersion: 1, state: 'online', grantEpoch: 'e1' },
    };
    const fetch = vi.fn(async (_url: string, _init?: RequestInit) => new Response('Unavailable', { status: 503 }));
    const result = await createCloudSession(
      computer,
      { name: 'Review' },
      {
        cookie: async () => 'po.session=abc',
        fetch: fetch as unknown as typeof globalThis.fetch,
      },
    );
    expect(result).toHaveProperty('error');
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      `https://cloud.example.com/hosts/${hostId}/api/workspaces/ws-2/sessions`,
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          'x-po-relay-version': '1',
          'x-po-relay-epoch': 'e1',
          'x-po-relay-generation': '4',
          'x-po-relay-subject': 'person',
          origin: 'po://',
          'x-po-csrf': '1',
        }),
      }),
    );
  });
  it('uses a chosen workspace, else the first listed, and refuses a foreign one', async () => {
    const { fetch, options } = cloud();
    await expect(createCloudSession(host, { workspaceId: q('ws-2') }, options)).resolves.toEqual({
      sessionId: q('s-1'),
    });
    expect(fetch.mock.calls.find(([, init]) => init?.method === 'POST')?.[0]).toBe(
      'https://cloud.example.com/api/workspaces/ws-2/sessions',
    );
    fetch.mockClear();
    await expect(createCloudSession(host, {}, options)).resolves.toEqual({ sessionId: q('s-2') });
    expect(fetch.mock.calls.find(([, init]) => init?.method === 'POST')).toEqual([
      'https://cloud.example.com/api/workspaces/ws-1/sessions',
      { method: 'POST', headers: { 'content-type': 'application/json', ...admitted }, body: '{}', redirect: 'error' },
    ]);
    await expect(
      createCloudSession(host, { workspaceId: '22222222-2222-4222-8222-222222222222/ws-1' }, options),
    ).resolves.toEqual({ error: 'The identifier belongs to another host.' });
    await expect(createCloudSession(host, {}, { ...options, cookie: async () => undefined })).resolves.toEqual({
      error: 'Sign in again to reach Po Cloud.',
    });
  });

  it('deletes a session in its workspace and surfaces refusals', async () => {
    const { fetch, options } = cloud();
    fake.state.byId[q('s-1')] = { summary: { id: q('s-1'), workspaceId: q('ws-1') } };
    fake.state.byId[q('gone')] = { summary: { id: q('gone'), workspaceId: q('ws-1') } };
    await expect(deleteCloudSession(host, q('s-1'), options)).resolves.toBeUndefined();
    expect(fetch).toHaveBeenLastCalledWith('https://cloud.example.com/api/workspaces/ws-1/sessions/s-1', {
      method: 'DELETE',
      headers: admitted,
      redirect: 'error',
    });
    await expect(deleteCloudSession(host, q('gone'), options)).resolves.toEqual({ error: 'No such session.' });
    await expect(deleteCloudSession(host, q('unknown'), options)).resolves.toEqual({
      error: 'This Po Cloud session has no workspace yet.',
    });
  });
});

describe('cloud coordinator actions', () => {
  it.each([undefined, q('ws-1')])(
    'adds coordinator in scope %s with admission and refreshed qualified snapshots',
    async (workspaceId) => {
      const fetch = cloudFetch().mockResolvedValueOnce(Response.json({ sessionId: 's-1', created: true }));
      const options = { cookie: async () => 'po.session=abc', fetch: fetch as unknown as typeof globalThis.fetch };
      await expect(addCloudCoordinator(host, workspaceId, options)).resolves.toEqual({ sessionId: q('s-1') });
      expect(fetch).toHaveBeenNthCalledWith(
        1,
        `${host.origin}/api/coordinators`,
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify(workspaceId ? { workspaceId: 'ws-1' } : {}),
          headers: expect.objectContaining({ Cookie: 'po.session=abc', 'x-po-org': host.networkId }),
          redirect: 'error',
        }),
      );
      expect(fake.state.byId[q('s-1')]?.summary.workspaceId).toBe(q('ws-1'));
      expect(fake.workspaces).toHaveBeenLastCalledWith({ workspaces: [{ id: q('ws-1'), root: '/w' }] }, host.id);
    },
  );
  it('changes an owner-qualified role with admission and refreshes snapshots', async () => {
    fake.state.byId[q('s-1')] = { summary: { id: q('s-1'), workspaceId: q('ws-1') } };
    const fetch = cloudFetch().mockResolvedValueOnce(Response.json({ ok: true }));
    await expect(
      setCloudSessionRole(host, q('s-1'), false, {
        cookie: async () => 'po.session=abc',
        fetch: fetch as unknown as typeof globalThis.fetch,
      }),
    ).resolves.toBeUndefined();
    expect(fetch).toHaveBeenNthCalledWith(
      1,
      `${host.origin}/api/workspaces/ws-1/sessions/s-1/role`,
      expect.objectContaining({
        method: 'POST',
        body: '{"coordinator":false}',
        headers: expect.objectContaining({ Cookie: 'po.session=abc', 'x-po-org': host.networkId }),
      }),
    );
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fake.state.byId[q('s-2')]?.summary.workspaceId).toBe(q('ws-1'));
  });
  it('propagates refusal bodies, malformed coordinator replies, missing auth and transport failures', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ error: 'Busy.' }, { status: 409 }))
      .mockResolvedValueOnce(new Response('Not allowed', { status: 403 }))
      .mockResolvedValueOnce(Response.json({ sessionId: '' }))
      .mockRejectedValueOnce(new Error('Offline'));
    const options = { cookie: async () => 'cookie', fetch };
    await expect(addCloudCoordinator(host, undefined, options)).resolves.toEqual({ error: 'Busy.' });
    fake.state.byId[q('s-1')] = { summary: { id: q('s-1'), workspaceId: q('ws-1') } };
    await expect(setCloudSessionRole(host, q('s-1'), true, options)).resolves.toEqual({ error: 'Not allowed' });
    await expect(addCloudCoordinator(host, undefined, options)).resolves.toEqual({
      error: 'Po Cloud returned an invalid coordinator.',
    });
    await expect(setCloudSessionRole(host, q('s-1'), true, options)).resolves.toEqual({ error: 'Offline' });
    await expect(addCloudCoordinator(host, undefined, { ...options, cookie: async () => undefined })).resolves.toEqual({
      error: 'Sign in again to reach Po Cloud.',
    });
    await expect(addCloudCoordinator(host, '22222222-2222-4222-8222-222222222222/w', options)).resolves.toEqual({
      error: 'The identifier belongs to another host.',
    });
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it('rejects a never-resolving readCookie() when init.signal aborts', async () => {
    const fetcher = vi.fn();
    const request = admittedFetch(host, {
      cookie: () => new Promise<string | undefined>(() => undefined),
      fetch: fetcher as unknown as typeof globalThis.fetch,
    });
    const controller = new AbortController();
    const pending = request(`${host.origin}/api/compositions?client=native`, { signal: controller.signal });
    controller.abort(new Error('cookie-timeout'));
    await expect(pending).rejects.toThrow('cookie-timeout');
    expect(fetcher).not.toHaveBeenCalled();
  });
});
