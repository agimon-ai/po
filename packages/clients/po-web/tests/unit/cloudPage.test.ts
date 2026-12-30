import { PO_CLOUD_HOST_ID } from '@agimon-ai/po-core/web';
import type { CloudHub, CloudHubSnapshot } from '@agimon-ai/po-web-dashboard';
import {
  accountRelayPartition,
  bindComposerActor,
  enqueueOfflinePrompt,
  offlineOutboxStore,
  purgeAllOutbox,
  resetSessions,
  sessionsStore,
  sessionStoreFor,
  subscribeThread,
  threadStoreKey,
  heldThreads,
  dropThreads,
  watchHubThread,
  workspacesStore,
} from '@agimon-ai/po-web-dashboard';
import { browserTransport, browserTransportForHost } from '@agimon-ai/po-web-security/browser';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { CLOUD_HOST_ID, type CloudAccountStatus, type PoDesktopCloud } from '../../src/types/cloud';
import {
  bindCloudBrowserTransport,
  cloudHostRuntime,
  cloudSessionSocketUrl,
  cloudSessionKey,
  isCloudId,
  passThroughTransport,
  readCloudPluginIds,
  watchCloudHostEvents,
  watchCloudSessionChannels,
} from '../../src/web/app/cloudRuntime';
import { startProtocolRuntime } from '../../src/web/app/protocolRuntime';
import { CloudPage } from '../../src/web/components/CloudPage';
import { CloudSignInCard } from '../../src/web/components/CloudSignInCard';
import * as identity from '../../src/web/lib/clientIdentity';
import {
  type CloudPageState,
  cloudRequest,
  setCloudOrg,
  publishToCockpit,
  createCloudPageStore,
  createProxiedCloudHub,
  cloudAuthClose,
  currentCloudListEpoch,
  signInErrorOf,
} from '../../src/web/lib/cloudPageStore';

const ws = `${CLOUD_HOST_ID}/personal`;
const snapshot: CloudHubSnapshot = {
  workspaces: [{ id: ws, root: '/personal', name: 'Personal' }],
  sessions: [
    {
      id: `${CLOUD_HOST_ID}/s1`,
      workspaceId: ws,
      name: 'Plan',
      cwd: '/',
      createdAt: '1',
      updatedAt: '1',
      phase: 'idle',
      phaseSince: '1',
      attach: 'attached',
      pendingMessageCount: 0,
      everPrompted: false,
      awaitingInput: false,
    },
  ],
};

async function flush(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

function fakeBridge(status: CloudAccountStatus = { signedIn: false }) {
  return {
    signIn: vi.fn<PoDesktopCloud['signIn']>(async () => ({ code: 'WDJB-MJHT', url: 'https://po.test/device' })),
    openSignIn: vi.fn<PoDesktopCloud['openSignIn']>(async () => undefined),
    waitForSignIn: vi.fn<PoDesktopCloud['waitForSignIn']>(async () => ({
      signedIn: true,
      email: 'mai@example.com',
      org: 'org_1',
    })),
    cancelSignIn: vi.fn<PoDesktopCloud['cancelSignIn']>(async () => undefined),
    signOut: vi.fn<PoDesktopCloud['signOut']>(async () => ({ signedIn: false })),
    status: vi.fn<PoDesktopCloud['status']>(async () => status),
  };
}

function fakeHub() {
  const handlers: Array<{
    onSnapshot: (snapshot: CloudHubSnapshot) => void;
    onError?: (error: Error) => void;
  }> = [];
  const stop = vi.fn();
  const hub = {
    list: vi.fn(async () => snapshot),
    previewSession: vi.fn(async (workspaceId: string) => ({
      workspaceId,
      profiles: [],
      choice: undefined,
      expectedAudience: 'org',
      expectedProfile: null,
    })),
    createSession: vi.fn(async (workspaceId: string) => `${CLOUD_HOST_ID}/new-in-${workspaceId.split('/').at(-1)}`),
    deleteSession: vi.fn(async (_workspaceId: string, _sessionId: string) => undefined),
    poll: vi.fn((handler: (typeof handlers)[number]) => {
      handlers.push(handler);
      return stop;
    }),
  };
  return { hub: hub as unknown as CloudHub, raw: hub, handlers, stop };
}

afterEach(() => {
  setCloudOrg(undefined);
  resetSessions();
  vi.unstubAllGlobals();
});

describe('Cloud page data flow', () => {
  it('names Po Cloud with the same host id plugins read from the web contract', () => {
    expect(CLOUD_HOST_ID).toBe(PO_CLOUD_HOST_ID);
  });
  it('signs in with Po through the browser, then lists through the hub into the cockpit stores', async () => {
    const bridge = fakeBridge();
    const { hub, raw, handlers } = fakeHub();
    const announce = vi.fn();
    const controller = createCloudPageStore({ bridge, hub, announce });
    const disconnect = controller.connect();
    const stop = controller.start(vi.fn());
    await flush();
    expect(controller.store.state.phase).toBe('signedOut');
    expect(raw.poll).not.toHaveBeenCalled();

    let allow!: (status: CloudAccountStatus) => void;
    bridge.waitForSignIn.mockReturnValueOnce(new Promise((resolve) => (allow = resolve)));
    const signingIn = controller.signIn();
    await flush();
    expect(controller.store.state).toMatchObject({ phase: 'waiting', pending: { code: 'WDJB-MJHT' }, busy: false });
    expect(bridge.waitForSignIn).toHaveBeenCalledWith('WDJB-MJHT');
    await controller.reopen();
    expect(bridge.openSignIn).toHaveBeenCalledWith('WDJB-MJHT');

    allow({ signedIn: true, email: 'mai@example.com', org: 'org_1' });
    await signingIn;
    expect(controller.store.state).toMatchObject({ phase: 'signedIn', pending: undefined });
    expect(announce).toHaveBeenCalledWith('Signed in to Po Cloud', 'mai@example.com');
    expect(raw.poll).toHaveBeenCalledTimes(1);

    handlers[0]!.onSnapshot(snapshot);
    expect(controller.store.state).toMatchObject({ listed: true, snapshot, reachability: 'ready' });
    expect(sessionsStore.state.byId[CLOUD_HOST_ID + '/s1']?.summary.workspaceId).toBe(ws);
    expect(workspacesStore.state.byId[ws]).toBeDefined();

    handlers[0]!.onError?.(new Error('Po Cloud is unreachable.'));
    expect(controller.store.state).toMatchObject({ listFailed: true, listed: true, reachability: 'unavailable' });
    stop();
    disconnect();
  });

  it('keeps one wait and one code across visits, and a held change notice is read once the wait settles', async () => {
    let notify!: () => void;
    const bridge = { ...fakeBridge(), onChange: (listener: () => void) => ((notify = listener), () => undefined) };
    const controller = createCloudPageStore({ bridge, hub: fakeHub().hub, announce: vi.fn() });
    controller.connect();
    controller.start(vi.fn())();
    await flush();
    let allow!: (status: CloudAccountStatus) => void;
    bridge.waitForSignIn.mockReturnValueOnce(new Promise((resolve) => (allow = resolve)));
    const signingIn = controller.signIn();
    await flush();
    const reads = bridge.status.mock.calls.length;
    const leave = controller.start(vi.fn());
    leave();
    controller.start(vi.fn());
    notify();
    await flush();
    expect(bridge.status).toHaveBeenCalledTimes(reads);
    expect(controller.store.state).toMatchObject({ phase: 'waiting', pending: { code: 'WDJB-MJHT' } });
    expect(bridge.signIn).toHaveBeenCalledTimes(1);
    allow({ signedIn: true, email: 'mai@example.com' });
    await signingIn;
    await flush();
    expect(bridge.status).toHaveBeenCalledTimes(reads + 1);
  });

  it('pushes every account result to the shared store as its only reader', async () => {
    const syncAccount = vi.fn();
    const controller = createCloudPageStore({
      bridge: fakeBridge({ signedIn: true, email: 'mai@example.com', team: 'Ngo family' }),
      hub: fakeHub().hub,
      publish: vi.fn(),
      syncAccount,
    });
    controller.connect();
    await flush();
    expect(syncAccount).toHaveBeenLastCalledWith({
      checked: true,
      status: { signedIn: true, email: 'mai@example.com' },
      account: { signedIn: true, email: 'mai@example.com', team: 'Ngo family' },
    });
  });

  it('starts listing at once when Desktop is already signed in', async () => {
    const bridge = fakeBridge({ signedIn: true, email: 'mai@example.com' });
    const { hub, raw, stop: stopPoll } = fakeHub();
    const controller = createCloudPageStore({ bridge, hub, publish: vi.fn() });
    controller.connect();
    const stop = controller.start(vi.fn());
    await flush();
    expect(controller.store.state.phase).toBe('signedIn');
    expect(raw.poll).toHaveBeenCalledTimes(1);
    stop();
    expect(stopPoll).toHaveBeenCalled();
  });

  it('keeps an account-only sign-in signed in without listing or changing a cloud it does not offer', async () => {
    const status = { signedIn: true, email: 'mai@example.com', cloud: false };
    const { hub, raw } = fakeHub();
    const controller = createCloudPageStore({ bridge: fakeBridge(status), hub, publish: vi.fn() });
    controller.connect();
    controller.start(vi.fn());
    await flush();
    expect(controller.store.state).toMatchObject({ phase: 'signedIn', account: status, listed: true });
    expect(raw.poll).not.toHaveBeenCalled();
    await controller.previewSession(ws);
    await controller.createSession(ws);
    await controller.deleteSession(ws, CLOUD_HOST_ID + '/s1');
    expect(raw.createSession).not.toHaveBeenCalled();
    expect(raw.deleteSession).not.toHaveBeenCalled();
  });

  it('names each sign-in failure, and a cancel goes back quietly', async () => {
    expect(signInErrorOf(new Error('Error invoking remote method: Error: Sign-in was denied in the browser.'))).toBe(
      'denied',
    );
    expect(signInErrorOf(new Error('The sign-in code expired.'))).toBe('expired');
    expect(signInErrorOf(new Error('This account has no team.'))).toBe('noTeam');
    expect(signInErrorOf(new Error('Set PO_DESKTOP_CLOUD_ISSUER first.'))).toBe('notConfigured');
    expect(signInErrorOf('boom')).toBe('failed');
    expect(signInErrorOf(new Error('Sign-in was replaced.'))).toBeUndefined();

    const bridge = fakeBridge();
    const controller = createCloudPageStore({ bridge, hub: fakeHub().hub });
    controller.connect();
    await flush();
    bridge.waitForSignIn.mockRejectedValueOnce(new Error('Sign-in was denied in the browser.'));
    await controller.signIn();
    expect(controller.store.state).toMatchObject({ phase: 'signedOut', pending: undefined, signInError: 'denied' });

    let reject!: (error: Error) => void;
    bridge.waitForSignIn.mockReturnValueOnce(new Promise((_resolve, fail) => (reject = fail)));
    const signingIn = controller.signIn();
    await flush();
    await controller.cancel();
    expect(bridge.cancelSignIn).toHaveBeenCalledWith('WDJB-MJHT');
    reject(new Error('Sign-in was cancelled.'));
    await signingIn;
    expect(controller.store.state).toMatchObject({ phase: 'signedOut', pending: undefined, signInError: undefined });
  });

  it('keeps the code when cancelling fails, and a stale cancel never ends a newer attempt', async () => {
    const bridge = fakeBridge();
    const controller = createCloudPageStore({ bridge, hub: fakeHub().hub });
    controller.connect();
    await flush();
    bridge.waitForSignIn.mockReturnValue(new Promise(() => undefined));
    void controller.signIn();
    await flush();
    bridge.cancelSignIn.mockRejectedValueOnce(new Error('offline'));
    await controller.cancel();
    expect(controller.store.state).toMatchObject({ phase: 'waiting', cardError: 'cancel', cancelling: false });

    let release!: () => void;
    bridge.cancelSignIn.mockReturnValueOnce(new Promise<void>((resolve) => (release = resolve)));
    const cancelling = controller.cancel();
    bridge.signIn.mockResolvedValueOnce({ code: 'NEWC-ODE1', url: 'https://po.test/device' });
    void controller.signIn();
    await flush();
    release();
    await cancelling;
    expect(controller.store.state).toMatchObject({ phase: 'waiting', pending: { code: 'NEWC-ODE1' } });
  });

  it('shows the code with a browser alert when the browser did not open', async () => {
    const bridge = fakeBridge();
    bridge.signIn.mockResolvedValueOnce({ code: 'WDJB-MJHT', url: 'https://po.test/device', browserFailed: true });
    bridge.waitForSignIn.mockReturnValueOnce(new Promise(() => undefined));
    const controller = createCloudPageStore({ bridge, hub: fakeHub().hub });
    void controller.signIn();
    await flush();
    expect(controller.store.state).toMatchObject({
      phase: 'waiting',
      cardError: 'browser',
      pending: { code: 'WDJB-MJHT' },
    });
  });

  it('creates a session and opens it once a list names it, while the visit is still on the page', async () => {
    const { hub, raw, handlers } = fakeHub();
    const openSession = vi.fn();
    const controller = createCloudPageStore({ bridge: fakeBridge({ signedIn: true }), hub, publish: vi.fn() });
    controller.connect();
    controller.start(openSession);
    await flush();
    await controller.previewSession(ws);
    await controller.createSession(ws);
    expect(raw.createSession).toHaveBeenCalledWith(ws, undefined, expect.objectContaining({ expectedProfile: null }));
    expect(controller.store.state.openWhenListed?.sessionId).toBe(CLOUD_HOST_ID + '/new-in-personal');
    handlers.at(-1)!.onSnapshot(snapshot);
    expect(openSession).not.toHaveBeenCalled();
    const created = { ...snapshot.sessions[0]!, id: CLOUD_HOST_ID + '/new-in-personal' };
    handlers.at(-1)!.onSnapshot({ ...snapshot, sessions: [...snapshot.sessions, created] });
    expect(openSession).toHaveBeenCalledWith(CLOUD_HOST_ID + '/new-in-personal');

    raw.createSession.mockRejectedValueOnce(new Error('Po Cloud has no provider key yet.'));
    await controller.previewSession(ws);
    await controller.createSession(ws);
    expect(controller.store.state.actionError).toEqual({
      scope: 'list',
      message: "Po couldn't start a session in Personal.",
    });
    expect(controller.store.state.busy).toBe(false);
  });

  it('requires a fresh review after an audience shift and never retries creation automatically', async () => {
    const { hub, raw } = fakeHub();
    const controller = createCloudPageStore({
      bridge: fakeBridge({ signedIn: true, email: 'mai@example.com' }),
      hub,
      publish: vi.fn(),
    });
    controller.connect();
    controller.start(vi.fn());
    await flush();
    await controller.createSession(ws);
    expect(raw.createSession).not.toHaveBeenCalled();
    await controller.previewSession(ws);
    raw.createSession.mockRejectedValueOnce(new Error('cloud_preview_changed'));
    await controller.createSession(ws);
    expect(raw.previewSession).toHaveBeenCalledTimes(2);
    expect(controller.store.state.shifted).toBe(true);
    await controller.createSession(ws);
    expect(raw.createSession).toHaveBeenCalledTimes(1);
    controller.acceptPreview();
    await controller.createSession(ws);
    expect(raw.createSession).toHaveBeenCalledTimes(2);
  });

  it('deletes a session at once and drops a list that started before the delete', async () => {
    const { hub, raw, handlers } = fakeHub();
    const publish = vi.fn();
    const controller = createCloudPageStore({ bridge: fakeBridge({ signedIn: true }), hub, publish });
    controller.connect();
    controller.start(vi.fn());
    await flush();
    handlers[0]!.onSnapshot(snapshot);
    const before = handlers[0]!;
    await controller.deleteSession(ws, CLOUD_HOST_ID + '/s1');
    expect(raw.deleteSession).toHaveBeenCalledWith(ws, CLOUD_HOST_ID + '/s1');
    expect(controller.store.state.snapshot.sessions).toEqual([]);
    before.onSnapshot(snapshot);
    expect(controller.store.state.snapshot.sessions).toEqual([]);
    expect(currentCloudListEpoch()).toBeGreaterThan(0);

    raw.deleteSession.mockRejectedValueOnce(new Error('not found'));
    await controller.deleteSession(ws, CLOUD_HOST_ID + '/gone');
    expect(controller.store.state.actionError?.scope).toBe('list');
  });

  it('drops a mutation result when the account changed while it ran', async () => {
    const { hub, raw } = fakeHub();
    let notify!: () => void;
    const bridge = {
      ...fakeBridge({ signedIn: true, email: 'mai@example.com' }),
      onChange: (listener: () => void) => ((notify = listener), () => undefined),
    };
    const controller = createCloudPageStore({ bridge, hub, publish: vi.fn() });
    controller.connect();
    controller.start(vi.fn());
    await flush();
    let finish!: (id: string) => void;
    raw.createSession.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    await controller.previewSession(ws);
    const creating = controller.createSession(ws);
    // Another window signs out while the create runs.
    bridge.status.mockResolvedValue({ signedIn: false });
    notify();
    await flush();
    finish(CLOUD_HOST_ID + '/late');
    await creating;
    expect(controller.store.state).toMatchObject({ phase: 'signedOut', openWhenListed: undefined });
  });

  it('signs out, stops listing and clears the cloud sessions from the cockpit', async () => {
    const bridge = fakeBridge({ signedIn: true });
    const { hub, stop: stopPoll } = fakeHub();
    const publish = vi.fn();
    const dropSessions = vi.fn();
    const controller = createCloudPageStore({ bridge, hub, publish, dropSessions });
    controller.connect();
    controller.start(vi.fn());
    await flush();
    await controller.signOut();
    expect(bridge.signOut).toHaveBeenCalled();
    expect(stopPoll).toHaveBeenCalled();
    expect(dropSessions).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenLastCalledWith({ workspaces: [], sessions: [] });
    expect(controller.store.state).toMatchObject({ phase: 'signedOut', listed: false, account: undefined });
  });

  it('never signs out on a failed read: signed out it offers a retry, signed in it marks the page unverified', async () => {
    const bridge = fakeBridge();
    bridge.status.mockRejectedValueOnce(new Error('No bridge.'));
    const controller = createCloudPageStore({ bridge, hub: fakeHub().hub });
    controller.connect();
    await flush();
    expect(controller.store.state).toMatchObject({ phase: 'signedOut', statusFailed: true });

    const signed = fakeBridge({ signedIn: true, email: 'mai@example.com' });
    const { hub, raw } = fakeHub();
    const kept = createCloudPageStore({ bridge: signed, hub, publish: vi.fn() });
    kept.connect();
    kept.start(vi.fn());
    await flush();
    signed.status.mockRejectedValueOnce(new Error('offline'));
    await kept.retryStatus();
    expect(kept.store.state).toMatchObject({ phase: 'signedIn', unverified: true, rechecking: false });
    await kept.createSession(ws);
    expect(raw.createSession).not.toHaveBeenCalled();
  });
});

it("reads Po Cloud's plugin ids from its published composition and drops anything that is not an id", async () => {
  const request = vi.fn(async () =>
    Response.json({
      session: { plugins: ['approval.7b808f53', 'workflows.c322c1ad', 'approval.0000aaaa', 'builtin', '../x.1', 7] },
    }),
  );
  expect(await readCloudPluginIds(request as typeof fetch)).toEqual(['approval', 'workflows', 'builtin']);
  expect(request).toHaveBeenCalledWith('/hosts/cloud/plugins/compositions.json');
  await expect(readCloudPluginIds((async () => Response.json({})) as typeof fetch)).rejects.toThrow(
    'invalid plugin list',
  );
  await expect(readCloudPluginIds((async () => new Response('', { status: 404 })) as typeof fetch)).rejects.toThrow(
    '404',
  );
});
describe('Cloud runtime addressing', () => {
  it('routes coordinator mutations to Cloud and refreshes qualified rail roles without a local fallback', async () => {
    const request = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (init?.method === 'POST') return Response.json({ sessionId: 's1', created: true });
      if (url.endsWith('/api/directory')) {
        return Response.json({
          version: 1,
          workspaces: [{ id: 'personal', root: '/personal', kind: 'session' }],
          sessions: [{ ...snapshot.sessions[0], id: 's1', workspaceId: 'personal', sessionProvenance: 'coordinator' }],
        });
      }
      return url.endsWith('/api/workspaces')
        ? Response.json({ workspaces: [{ id: 'personal', root: '/personal', kind: 'session' }] })
        : Response.json({ sessions: [{ ...snapshot.sessions[0], id: 's1', sessionProvenance: 'coordinator' }] });
    });
    const fallback = vi.fn();
    vi.stubGlobal('fetch', fallback);
    const stop = bindCloudBrowserTransport({ origin: 'http://127.0.0.1:7000' }, request);
    try {
      const init = { method: 'POST', body: '{}' };
      await browserTransportForHost(CLOUD_HOST_ID).fetch('/api/coordinators', init);
      expect(request).toHaveBeenCalledWith('/hosts/cloud/api/coordinators', init);
      expect(sessionsStore.state.byId[`${CLOUD_HOST_ID}/s1`]?.summary.sessionProvenance).toBe('coordinator');
      expect(workspacesStore.state.byId[ws]?.kind).toBe('session');
      const role = { method: 'POST', body: '{"coordinator":false}' };
      await browserTransport.fetch(
        `/api/workspaces/${encodeURIComponent(ws)}/sessions/${encodeURIComponent(`${CLOUD_HOST_ID}/s1`)}/role`,
        role,
      );
      expect(request).toHaveBeenCalledWith('/hosts/cloud/api/workspaces/personal/sessions/s1/role', role);
      expect(fallback).not.toHaveBeenCalled();
    } finally {
      stop();
    }
    await expect(browserTransportForHost(CLOUD_HOST_ID).fetch('/api/coordinators')).rejects.toThrow('not connected');
    expect(fallback).not.toHaveBeenCalled();
  });

  it('returns Cloud refusal without listing or retrying on the local host', async () => {
    const request = vi.fn<typeof fetch>(async () => Response.json({ error: 'Session is busy.' }, { status: 409 }));
    const stop = bindCloudBrowserTransport({ origin: 'http://127.0.0.1:7000' }, request);
    try {
      const response = await browserTransportForHost(CLOUD_HOST_ID).fetch('/api/coordinators', { method: 'POST' });
      expect(response.status).toBe(409);
      expect(request).toHaveBeenCalledTimes(1);
    } finally {
      stop();
    }
  });

  it('pins requests and socket addresses and separates reused session IDs', async () => {
    const location = new URL('https://po.test');
    vi.stubGlobal('location', location);
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({}));
    vi.stubGlobal('fetch', fetch);
    setCloudOrg('org-a');
    const key = cloudSessionKey(ws, 's');
    expect(key).not.toBe(cloudSessionKey('another', 's'));
    expect(cloudSessionSocketUrl(location, ws, 's')).toBe(
      'wss://po.test/hosts/cloud/api/orgs/org-a/workspaces/personal/sessions/s/ws',
    );
    await cloudRequest('/hosts/cloud/api/workspaces');
    expect(new Headers(fetch.mock.calls[0]?.[1]?.headers).get('x-po-org')).toBe('org-a');
    setCloudOrg('org-b');
    expect(key).not.toBe(cloudSessionKey(ws, 's'));
  });

  it('addresses the proxied session socket with local ids and passes frames through unchanged', async () => {
    expect(cloudSessionSocketUrl({ protocol: 'http:', host: '127.0.0.1:7000' }, ws, `${CLOUD_HOST_ID}/s 1`)).toBe(
      'ws://127.0.0.1:7000/hosts/cloud/api/workspaces/personal/sessions/s%201/ws',
    );
    expect(cloudSessionSocketUrl({ protocol: 'https:', host: 'po.test' }, 'w', 's')).toBe(
      'wss://po.test/hosts/cloud/api/workspaces/w/sessions/s/ws',
    );
    await expect(passThroughTransport.sealText('{"a":1}')).resolves.toBe('{"a":1}');
    await expect(passThroughTransport.openText('{"a":1}')).resolves.toBe('{"a":1}');
    const host = cloudHostRuntime({ protocol: 'http:', host: 'h' }, ws, `${CLOUD_HOST_ID}/s1`);
    expect(host.hostId).toBe(CLOUD_HOST_ID);
    await expect(host.restore()).resolves.toBe(true);
    host.onSignInRequired(() => undefined)();
    expect(isCloudId(`${CLOUD_HOST_ID}/s1`)).toBe(true);
    expect(isCloudId('s1')).toBe(false);
  });

  it.each([
    [422, { error: 'No model', code: 'model_unavailable' }, true],
    [422, { error: 'Other setup problem' }, false],
    [500, { error: 'Internal server error.' }, false],
    [200, {}, false],
  ])('reads a missing model from the refusal code (HTTP %i, %o)', async (status, body, missing) => {
    const request = vi.fn(async (_input: unknown, _init?: unknown) => Response.json(body, { status }));
    const unbind = bindCloudBrowserTransport({ origin: 'https://po.test' }, request);
    try {
      const host = cloudHostRuntime({ protocol: 'https:', host: 'po.test' }, ws, CLOUD_HOST_ID + '/s1');
      await expect(host.modelMissing?.()).resolves.toBe(missing);
      expect(String(request.mock.calls[0]?.[0])).toContain('/sessions/s1/mcp/activity');
    } finally {
      unbind();
    }
  });

  it.each([
    [4401, 403, 2],
    [4401, 401, 1],
    [4403, 403, 1],
    [1006, 403, 1],
    [1006, 404, 1],
    [1006, 401, 2],
    [1006, 200, 2],
  ])('retry policy after %i without notice (HTTP %i)', async (code, status, count) => {
    vi.useFakeTimers();
    const sockets: FakeSocket[] = [];
    class FakeSocket extends EventTarget {
      readyState = 0;
      constructor() {
        super();
        sockets.push(this);
      }
      send() {}
      close() {
        this.readyState = 3;
      }
    }
    vi.stubGlobal('WebSocket', FakeSocket);
    const metadata = vi.spyOn(identity, 'currentClientMetadata').mockReturnValue({
      version: 1,
      deviceId: 'cloud-device',
      instanceId: 'cloud-app',
      clientKind: 'web',
      deviceName: 'Browser',
      nameUpdatedAt: 1,
    });
    vi.stubGlobal('fetch', async () => new Response(null, { status: 404 }));
    const request = vi.fn(async () => new Response(null, { status }));
    const unbind = bindCloudBrowserTransport({ origin: 'https://po.test' }, request);
    const show = vi.fn();
    const recover = code === 4401 && status === 401;
    const disconnect = recover
      ? createCloudPageStore({
          bridge: fakeBridge({
            signedIn: true,
            verification: 'live',
            subject: 'alice',
            issuer: 'https://po.test',
            org: 'personal',
          }),
          hub: fakeHub().hub,
          publish: vi.fn(),
        }).connect(show)
      : undefined;
    await vi.advanceTimersByTimeAsync(0);
    const host = cloudHostRuntime({ protocol: 'https:', host: 'po.test' }, ws, CLOUD_HOST_ID + '/s1');
    const runtime = startProtocolRuntime({} as Location, undefined, undefined, host);
    const sessionId = CLOUD_HOST_ID + '/s1';
    try {
      bindComposerActor(sessionId, 'person');
      await enqueueOfflinePrompt({ authority: CLOUD_HOST_ID, sessionId, message: 'Pending' });
      runtime.focus(sessionId);
      await vi.advanceTimersByTimeAsync(0);
      expect(sockets).toHaveLength(1);
      const socket = sockets[0]!;
      socket.readyState = 1;
      socket.dispatchEvent(new Event('open'));
      await vi.advanceTimersByTimeAsync(0);
      socket.close();
      socket.dispatchEvent(Object.assign(new Event('close'), { code }));
      await vi.advanceTimersByTimeAsync(1400);
      if (code === 1006)
        expect(request).toHaveBeenCalledWith('/hosts/cloud/api/workspaces/personal/sessions/s1', {
          method: 'GET',
          cache: 'no-store',
        });
      else expect(request).not.toHaveBeenCalled();
      expect(show).toHaveBeenCalledTimes(recover ? 1 : 0);
      expect(sockets).toHaveLength(count);
      expect(offlineOutboxStore.state[0]?.status).toBe(count === 1 ? 'paused' : 'queued');
      if (count === 2) {
        // A late event from the first dial cannot dispose its replacement.
        socket.dispatchEvent(Object.assign(new Event('close'), { code: 4403 }));
        sockets[1]!.readyState = 1;
        sockets[1]!.dispatchEvent(new Event('open'));
        await vi.advanceTimersByTimeAsync(0);
        expect(runtime.client.connected).toBe(true);
      } else {
        runtime.focus(null);
        runtime.focus(sessionId);
        await expect(runtime.client.connect()).rejects.toThrow('disposed');
        await vi.advanceTimersByTimeAsync(5000);
        expect(sockets).toHaveLength(1);
      }
    } finally {
      disconnect?.();
      runtime.stop();
      await purgeAllOutbox();
      metadata.mockRestore();
      unbind();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it('refreshes on a host event and after a reconnect, never on a pong, and stops retrying when stopped', () => {
    vi.useFakeTimers();
    const sockets: FakeSocket[] = [];
    class FakeSocket extends EventTarget {
      sent: string[] = [];
      closed = false;
      constructor(readonly url: string) {
        super();
        sockets.push(this);
      }
      send(text: string) {
        this.sent.push(text);
      }
      close() {
        this.closed = true;
      }
    }
    vi.stubGlobal('WebSocket', FakeSocket);
    try {
      const onEvent = vi.fn();
      setCloudOrg('org-a');
      const stop = watchCloudHostEvents({ protocol: 'https:', host: 'po.test' }, onEvent);
      expect(sockets[0].url).toBe('wss://po.test/hosts/cloud/api/orgs/org-a/ws');
      sockets[0].dispatchEvent(new Event('open'));
      sockets[0].dispatchEvent(new MessageEvent('message', { data: 'pong' }));
      expect(onEvent).not.toHaveBeenCalled();
      sockets[0].dispatchEvent(new MessageEvent('message', { data: '{"type":"directory"}' }));
      expect(onEvent).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(30_000);
      expect(sockets[0].sent).toEqual(['ping']);
      sockets[0].dispatchEvent(new Event('close'));
      vi.advanceTimersByTime(5_000);
      expect(sockets).toHaveLength(2);
      sockets[1].dispatchEvent(new Event('open'));
      expect(onEvent).toHaveBeenCalledTimes(2);
      stop();
      expect(sockets[1].closed).toBe(true);
      sockets[1].dispatchEvent(new Event('open'));
      sockets[1].dispatchEvent(new MessageEvent('message', { data: 'late' }));
      expect(onEvent).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(0);
      sockets[1].dispatchEvent(new Event('close'));
      vi.advanceTimersByTime(120_000);
      expect(sockets).toHaveLength(2);
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it('closes and reconnects the cloud host event socket when pong misses its deadline', () => {
    vi.useFakeTimers();
    const sockets: FakeEventSocket[] = [];
    class FakeEventSocket extends EventTarget {
      sent: string[] = [];
      closed = false;
      closeCode?: number;
      constructor(readonly url: string) {
        super();
        sockets.push(this);
      }
      send(text: string) {
        this.sent.push(text);
      }
      close(code?: number) {
        this.closed = true;
        this.closeCode = code;
      }
    }
    vi.stubGlobal('WebSocket', FakeEventSocket);
    try {
      const onEvent = vi.fn();
      const stop = watchCloudHostEvents({ protocol: 'https:', host: 'po.test' }, onEvent, {
        pingMs: 1_000,
        pongTimeoutMs: 500,
        retry: { baseMs: 200, maxMs: 1_000, jitterRatio: 0 },
      });
      sockets[0].dispatchEvent(new Event('open'));

      // Timely pong cancels the deadline and keeps the socket alive.
      vi.advanceTimersByTime(1_000);
      expect(sockets[0].sent).toEqual(['ping']);
      vi.advanceTimersByTime(300);
      sockets[0].dispatchEvent(new MessageEvent('message', { data: 'pong' }));
      vi.advanceTimersByTime(300);
      expect(sockets[0].closed).toBe(false);
      expect(sockets).toHaveLength(1);

      // Missing pong closes the stale socket and schedules one reconnect even if close fires afterwards.
      vi.advanceTimersByTime(400);
      expect(sockets[0].sent).toEqual(['ping', 'ping']);
      vi.advanceTimersByTime(500);
      expect(sockets[0].closed).toBe(true);
      expect(sockets[0].closeCode).toBe(4000);
      sockets[0].dispatchEvent(new Event('close'));
      vi.advanceTimersByTime(199);
      expect(sockets).toHaveLength(1);
      vi.advanceTimersByTime(1);
      expect(sockets).toHaveLength(2);
      stop();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it('retries failed initial cloud host event upgrades within the configured budget then stops', () => {
    vi.useFakeTimers();
    const sockets: FakeEventSocket[] = [];
    class FakeEventSocket extends EventTarget {
      closed = false;
      constructor(readonly url: string) {
        super();
        sockets.push(this);
      }
      send() {}
      close() {
        this.closed = true;
      }
    }
    vi.stubGlobal('WebSocket', FakeEventSocket);
    try {
      const stop = watchCloudHostEvents({ protocol: 'https:', host: 'po.test' }, vi.fn(), {
        initialConnectRetries: 2,
        retry: { baseMs: 100, maxMs: 500, jitterRatio: 0 },
      });
      expect(sockets).toHaveLength(1);

      sockets[0].dispatchEvent(new Event('close'));
      vi.advanceTimersByTime(99);
      expect(sockets).toHaveLength(1);
      vi.advanceTimersByTime(1);
      expect(sockets).toHaveLength(2);

      sockets[1].dispatchEvent(new Event('close'));
      vi.advanceTimersByTime(199);
      expect(sockets).toHaveLength(2);
      vi.advanceTimersByTime(1);
      expect(sockets).toHaveLength(3);

      // Budget exhausted after 2 retries: no further upgrades are attempted.
      sockets[2].dispatchEvent(new Event('close'));
      vi.advanceTimersByTime(60_000);
      expect(sockets).toHaveLength(3);
      stop();
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it('restores without waiting for the device-name refresh', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => new Promise<Response>(() => undefined)),
    );
    const host = cloudHostRuntime({ protocol: 'http:', host: 'h' }, ws, `${CLOUD_HOST_ID}/s1`);
    await expect(host.restore()).resolves.toBe(true);
  });

  it('lists through the same-origin proxy', async () => {
    const request = vi.fn(async (url: string) =>
      url.endsWith('/api/directory')
        ? Response.json({
            version: 1,
            workspaces: [{ id: 'personal', root: '/personal' }],
            sessions: [{ id: 's1', name: 'Plan', workspaceId: 'personal' }],
          })
        : url.endsWith('/api/workspaces')
          ? Response.json({ workspaces: [{ id: 'personal', root: '/personal' }] })
          : Response.json({ sessions: [{ id: 's1', name: 'Plan' }] }),
    );
    const hub = createProxiedCloudHub({ origin: 'http://127.0.0.1:7000' }, request as unknown as typeof fetch);
    const listed = await hub.list();
    expect(request.mock.calls.map(([url]) => url)).toEqual(['http://127.0.0.1:7000/hosts/cloud/api/directory']);
    expect(listed.sessions[0]?.id).toBe(`${CLOUD_HOST_ID}/s1`);
  });

  function channelClient() {
    const live = { subscribe: () => () => undefined };
    const held: Array<{ contract: string; params: unknown; release: ReturnType<typeof vi.fn> }> = [];
    const frames: Array<(value: object) => void> = [];
    const client = {
      connected: true,
      updateRequired: false,
      onConnectionStateChange: () => () => undefined,
      reportError: vi.fn(),
      hold: (contract: { name: string }, params: unknown) => {
        const release = vi.fn();
        held.push({ contract: contract.name, params, release });
        return {
          error: undefined,
          onStatus: (notify: (status: string) => void) => {
            notify('live');
            return () => undefined;
          },
          release,
          sessions: {
            ...live,
            value: contract.name.includes('lifecycle')
              ? {
                  s1: { sessionId: 's1', state: 'opening', since: 'now', attemptId: 1 },
                }
              : undefined,
          },
          workspaces: live,
          pending: live,
          compositions: live,
          revisions: live,
          interact: { ...live, value: { s1: true, other: true } },
          settings: live,
          latest: live,
          frame: {
            subscribe: (publish: (value: object) => void) => {
              if (contract.name === 'po.thread') frames.push(publish);
              return () => undefined;
            },
          },
        };
      },
    };
    return { client, held, frames };
  }

  it.each(['org', 'workspace', 'disconnected'])('retires colliding Cloud channel state on %s change', (change) => {
    setCloudOrg('org-a');
    publishToCockpit(snapshot);
    const id = CLOUD_HOST_ID + '/s1';
    const { client, frames } = channelClient();
    const stop = watchCloudSessionChannels(client as never, id);
    expect(sessionsStore.state.byId[id]?.canInteract).toBe(true);
    expect(sessionsStore.state.interactions?.[CLOUD_HOST_ID + '/other']).toBeUndefined();
    expect(sessionsStore.state.lifecycle?.[id]?.state).toBe('opening');
    subscribeThread(id, 'run');
    subscribeThread('local', 'run');
    const key = threadStoreKey(id, 'run');
    const previous = sessionStoreFor(key);
    expect(frames).toHaveLength(1);
    publishToCockpit(snapshot);
    expect(sessionStoreFor(key)).toBe(previous);
    if (change === 'disconnected') stop();
    if (change === 'org') setCloudOrg('org-b');
    publishToCockpit(
      change === 'org'
        ? snapshot
        : {
            ...snapshot,
            sessions: snapshot.sessions.map((row) => ({ ...row, workspaceId: CLOUD_HOST_ID + '/next' })),
          },
    );
    expect(sessionsStore.state.byId[id]?.canInteract).toBe(false);
    expect(sessionsStore.state.lifecycle?.[id]).toBeUndefined();
    expect(heldThreads().map((row) => row.sessionId)).toEqual(['local']);
    const next = sessionStoreFor(key);
    expect(next).not.toBe(previous);
    const before = next.state;
    frames[0]!({ type: 'error', message: 'retired' });
    expect(next.state).toBe(before);
    stop();
    dropThreads('local');
  });

  it('opens a cloud run thread over the focused session socket, and stops when the focus ends', () => {
    const { client, held, frames } = channelClient();
    const sessionId = `${CLOUD_HOST_ID}/s1`;
    expect(watchHubThread(sessionId, 'run-1')).toBeUndefined();
    const stop = watchCloudSessionChannels(client as never, sessionId);
    const unwatch = watchHubThread(sessionId, 'run-1');
    const thread = held.find((entry) => entry.contract === 'po.thread');
    expect(thread?.params).toEqual({ sessionId: 's1', threadId: 'run-1' });
    unwatch?.();
    expect(thread?.release).toHaveBeenCalled();
    const fold = sessionStoreFor(threadStoreKey(sessionId, 'run-1'));
    const before = fold.state;
    frames[0]!({ type: 'error', message: 'released' });
    expect(fold.state).toBe(before);
    stop();
    expect(watchHubThread(sessionId, 'run-1')).toBeUndefined();
  });
});

const noop = () => undefined;
const pageActions = {
  onRecover: noop,
  onBack: noop,
  onSignIn: noop,
  onReopen: noop,
  onCancelSignIn: noop,
  onRetryStatus: noop,
  onRetryList: noop,
  onSignOut: noop,
  onCreateSession: noop,
  onOpenSession: noop,
  onDeleteSession: noop,
};
const signedInState: CloudPageState = {
  phase: 'signedIn',
  busy: false,
  statusFailed: false,
  unverified: false,
  rechecking: false,
  cancelling: false,
  reopening: false,
  listFailed: false,
  recheckAfterWait: false,
  listed: true,
  snapshot,
};

it('offers New session once, on the card of a workspace with no sessions', () => {
  const markup = renderToStaticMarkup(
    createElement(CloudPage, { ...pageActions, state: { ...signedInState, snapshot: { ...snapshot, sessions: [] } } }),
  );
  expect(markup).toContain('No sessions in this workspace yet');
  expect(markup.split('New session</button>')).toHaveLength(2);
});

it('says an account-only sign-in has no cloud sessions, and an unverified page keeps its last list', () => {
  const accountOnly = renderToStaticMarkup(
    createElement(CloudPage, {
      ...pageActions,
      state: { ...signedInState, account: { signedIn: true, email: 'mai@example.com', cloud: false } },
    }),
  );
  expect(accountOnly).toContain('signed in with Po');
  expect(accountOnly).not.toContain('cloud-workspace');
  const unverified = renderToStaticMarkup(
    createElement(CloudPage, { ...pageActions, state: { ...signedInState, unverified: true } }),
  );
  expect(unverified).toContain('cloud-workspace');
  expect(unverified).toContain('Your last list is read-only');
});

it('offers retry after a failed sign-in but keeps reopen and cancel if the code is still pending', () => {
  const props = { starting: false, onSignIn: noop, onReopen: noop, onCancel: noop, onRetryStatus: noop };
  const failed = renderToStaticMarkup(createElement(CloudSignInCard, { ...props, signInError: 'denied' }));
  expect(failed).toContain('cloud-sign-in-error');
  expect(failed).toContain('cloud-sign-in-submit');
  const waiting = renderToStaticMarkup(
    createElement(CloudSignInCard, {
      ...props,
      cardError: 'browser',
      pending: { code: 'WDJB-MJHT', url: 'https://po.test/device' },
    }),
  );
  expect(waiting).not.toContain('Po opened');
  expect(waiting).toContain('Copy the link');
  const opened = renderToStaticMarkup(
    createElement(CloudSignInCard, {
      ...props,
      now: 1000,
      artwork: false,
      pending: { code: 'WDJB-MJHT', url: 'https://po.test/device', expiresAt: 273000 },
    }),
  );
  expect(opened).toContain('Po opened po.test');
  expect(opened).toContain('Code expires in 4:32');
  expect(opened).not.toContain('<img');
  expect(waiting).not.toContain('cloud-sign-in-submit');
  expect(waiting).toContain('WDJB-MJHT');
  expect(waiting).toContain('cloud-sign-in-reopen');
  expect(waiting).toContain('cloud-sign-in-cancel');
});

describe('Desktop Cloud verification', () => {
  const live: CloudAccountStatus = { signedIn: true, verification: 'live', email: 'mai@example.com', org: 'personal' };
  const recovery = { email: 'next@example.com', orgs: [{ org: 'next', name: 'Next' }] };
  it.each(['same', 'teammate', 'revoked', 'moved', 'forbidden', 'missing subject'])(
    'binds a Cloud session return to an exact authorized principal and session: %s',
    async (scenario) => {
      const account = { ...live, issuer: 'https://po.test', subject: 'alice' };
      const bridge = fakeBridge(account);
      const { hub, handlers } = fakeHub();
      const page = createCloudPageStore({ bridge, hub, publish: vi.fn(), announce: vi.fn() });
      const show = vi.fn();
      const disconnect = page.connect(show);
      await flush();
      const id = snapshot.sessions[0]!.id;
      const close = cloudAuthClose(ws, id);
      if (scenario === 'forbidden') {
        close(4403);
        expect(show).not.toHaveBeenCalled();
        disconnect();
        return;
      }
      expect(close(4401)).toBe(true);
      expect(show).toHaveBeenCalledOnce();
      expect(page.store.state.account).toEqual({ signedIn: false, verification: 'session_expired' });
      expect(close(4401)).toBe(false);
      const open = vi.fn();
      page.start(open);
      bridge.waitForSignIn.mockResolvedValue(
        scenario === 'missing subject' ? live : { ...account, subject: scenario === 'teammate' ? 'bob' : 'alice' },
      );
      await page.signIn();
      const sessions = snapshot.sessions.map((row) => ({
        ...row,
        id: scenario === 'revoked' ? 'other' : id,
        workspaceId: scenario === 'moved' ? 'other' : ws,
      }));
      handlers[0]!.onSnapshot({ ...snapshot, sessions });
      handlers[0]!.onSnapshot(snapshot);
      expect(open.mock.calls).toEqual(scenario === 'same' ? [[id]] : []);
      disconnect();
    },
  );
  it.each(['offline', 'service_unavailable'] as const)(
    'keeps only a read-only same-account snapshot on %s',
    async (verification) => {
      const bridge = fakeBridge(live);
      const { hub, raw, handlers, stop } = fakeHub();
      const page = createCloudPageStore({ bridge, hub, publish: vi.fn() });
      page.connect();
      page.start(vi.fn());
      await flush();
      expect(bridge.status).toHaveBeenCalledTimes(1);
      handlers[0]!.onSnapshot(snapshot);
      bridge.status.mockResolvedValue({ ...live, verification });
      await page.retryStatus();
      expect(stop).toHaveBeenCalledOnce();
      await page.previewSession(ws);
      await page.deleteSession(ws, 's1');
      page.retry();
      expect(raw.previewSession).not.toHaveBeenCalled();
      expect(raw.deleteSession).not.toHaveBeenCalled();
      expect(raw.poll).toHaveBeenCalledOnce();
      expect(page.store.state).toMatchObject({ unverified: true, snapshot });
      bridge.status.mockResolvedValue(live);
      await page.retryStatus();
      expect(page.store.state.unverified).toBe(false);
      expect(raw.poll).toHaveBeenCalledTimes(2);
      handlers[0]!.onSnapshot({ sessions: [], workspaces: [] });
      expect(page.store.state.snapshot).toEqual(snapshot);
    },
  );
  it.each(['signed_out', 'session_expired', 'access_revoked', 'identity_changed'] as const)(
    'purges before publishing %s',
    async (verification) => {
      const bridge = fakeBridge(live);
      const { hub, handlers } = fakeHub();
      const publish = vi.fn();
      const dropSessions = vi.fn();
      const page = createCloudPageStore({ bridge, hub, publish, dropSessions });
      page.start(vi.fn());
      await flush();
      handlers[0]!.onSnapshot(snapshot);
      await page.previewSession(ws);
      const visible: CloudPageState[] = [];
      page.store.subscribe(() => visible.push(page.store.state));
      bridge.status.mockResolvedValue({ signedIn: false, verification });
      await page.retryStatus();
      handlers[0]!.onSnapshot(snapshot);
      expect(visible.slice(1)).toHaveLength(1);
      expect(page.store.state).toMatchObject({
        phase: 'signedOut',
        account: { verification },
        preview: undefined,
        snapshot: { sessions: [], workspaces: [] },
      });
      expect(dropSessions).toHaveBeenCalledOnce();
      expect(publish).toHaveBeenLastCalledWith({ sessions: [], workspaces: [] });
    },
  );
  it.each(['access_revoked', 'identity_changed'] as const)(
    'uses only authorized recovery teams after %s and waits for confirmation',
    async (verification) => {
      const switchTeam = vi.fn<NonNullable<PoDesktopCloud['switchTeam']>>();
      const acceptIdentityChange = vi.fn<NonNullable<PoDesktopCloud['acceptIdentityChange']>>();
      const bridge = { ...fakeBridge({ signedIn: false, verification, recovery }), switchTeam, acceptIdentityChange };
      const { hub, raw } = fakeHub();
      const page = createCloudPageStore({ bridge, hub, publish: vi.fn() });
      page.start(vi.fn());
      await flush();
      await page.recover('not-authorized');
      expect(switchTeam).not.toHaveBeenCalled();
      expect(acceptIdentityChange).not.toHaveBeenCalled();
      const action = verification === 'access_revoked' ? switchTeam : acceptIdentityChange;
      action.mockRejectedValueOnce(new Error('Declined'));
      await page.recover('next');
      expect(page.store.state.phase).toBe('signedOut');
      expect(raw.poll).not.toHaveBeenCalled();
      action.mockResolvedValueOnce({ ...live, org: 'next' });
      await page.recover('next');
      expect(action).toHaveBeenCalledWith('next');
      expect(page.store.state.account?.org).toBe('next');
      expect(raw.poll).toHaveBeenCalledOnce();
    },
  );
  it.each([
    ['session_expired', 'Sign in again'],
    ['identity_changed', 'Continue as new account'],
    ['access_revoked', 'Switch team'],
  ] as const)('renders only the authorized action for %s', (verification, label) => {
    const render = (orgs: typeof recovery.orgs) =>
      renderToStaticMarkup(
        createElement(CloudPage, {
          ...pageActions,
          state: {
            ...signedInState,
            phase: 'signedOut',
            account: { signedIn: false, verification, recovery: { ...recovery, orgs } },
          },
        }),
      );
    const markup = render(recovery.orgs);
    expect(markup).toContain(label);
    expect(markup).not.toContain('cloud-workspace');
    expect(markup.includes('next@example.com')).toBe(verification !== 'session_expired');
    expect(render([])).toContain('Sign in again');
  });
  it('keeps legacy records private until Desktop confirms backfill', async () => {
    const bridge = fakeBridge({ signedIn: false, verified: false, verification: 'offline' });
    const { hub, raw } = fakeHub();
    const page = createCloudPageStore({ bridge, hub, publish: vi.fn() });
    page.start(vi.fn());
    await flush();
    expect(page.store.state).toMatchObject({
      phase: 'signedOut',
      listed: false,
      snapshot: { sessions: [], workspaces: [] },
    });
    await page.previewSession(ws);
    expect(raw.previewSession).not.toHaveBeenCalled();
    expect(raw.poll).not.toHaveBeenCalled();
    bridge.status.mockResolvedValue(live);
    await page.retryStatus();
    expect(raw.poll).toHaveBeenCalledOnce();
  });
  it('ignores a late confirmation after sign-out', async () => {
    let approve!: (account: CloudAccountStatus) => void;
    const bridge = {
      ...fakeBridge({ signedIn: false, verification: 'identity_changed', recovery }),
      acceptIdentityChange: () =>
        new Promise<CloudAccountStatus>((resolve) => {
          approve = resolve;
        }),
    };
    const { hub, raw } = fakeHub();
    const page = createCloudPageStore({ bridge, hub, publish: vi.fn() });
    page.start(vi.fn());
    await flush();
    const confirmation = page.recover();
    bridge.status.mockResolvedValue({ signedIn: false, verification: 'signed_out' });
    await page.retryStatus();
    approve(live);
    await confirmation;
    expect(page.store.state).toMatchObject({ phase: 'signedOut', busy: false });
    expect(raw.poll).not.toHaveBeenCalled();
  });
  it('does not recover an empty roster', async () => {
    const bridge = {
      ...fakeBridge({ signedIn: false, verification: 'identity_changed', recovery: { ...recovery, orgs: [] } }),
      acceptIdentityChange: vi.fn(),
    };
    const page = createCloudPageStore({ bridge, hub: fakeHub().hub });
    await page.retryStatus();
    await page.recover();
    expect(bridge.acceptIdentityChange).not.toHaveBeenCalled();
    expect(page.store.state.phase).toBe('signedOut');
  });
});

it('withdraws account relay authority synchronously before a desktop account change resolves', async () => {
  vi.stubGlobal('location', new URL('http://127.0.0.1:4000'));
  const status = { signedIn: true, issuer: 'https://cloud.test', subject: 'person', org: 'team' };
  const bridge = fakeBridge(status);
  let changed!: () => void;
  const page = createCloudPageStore({
    bridge: {
      ...bridge,
      onChange(listener) {
        changed = listener;
        return () => undefined;
      },
    },
    hub: fakeHub().hub,
    accountRelay: 'desktop',
    publish: vi.fn(),
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (path: string) => {
      if (path === '/hosts/cloud/api/auth/bootstrap')
        return Response.json({
          version: 1,
          kind: 'hosted',
          issuer: status.issuer,
          session: { userId: status.subject, org: status.org },
        });
      if (path === '/hosts/cloud/api/owner/relay-computers')
        return Response.json({
          computers: [
            {
              hostId: 'relay-' + 'c'.repeat(43),
              state: 'online',
              online: true,
              protocolVersion: 1,
              generation: 1,
              grantEpoch: '7',
            },
          ],
        });
      throw new Error('unexpected path');
    }),
  );
  const disconnect = page.connect();
  try {
    await vi.waitFor(() => expect(page.relayConnections?.size).toBe(1));
    const [hostId] = page.relayConnections!.keys();
    bridge.status.mockResolvedValueOnce({ ...status, org: 'other' });
    changed();
    expect(accountRelayPartition(hostId)).toBeNull();
    expect(page.relayConnections?.size).toBe(0);
    await flush();
    expect(page.relayConnections?.size).toBe(0);
  } finally {
    disconnect();
  }
});
