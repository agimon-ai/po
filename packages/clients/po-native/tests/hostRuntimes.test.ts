vi.mock('expo-file-system', () => ({
  File: class {
    exists = false;
  },
  Directory: class {
    exists = false;
  },
  Paths: { document: '/documents' },
}));
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  relayApi: vi.fn(async () => new Response(null, { status: 204 })),
  probe: vi.fn(async () => true),
  pinned: vi.fn(),
  pinnedFetch: vi.fn(),
  closePinned: vi.fn(),
  PinnedSocket: class {},
  qr: {
    origin: 'https://a.example.com',
    trust: { publicKey: 'a' },
    tlsCertificateSha256: undefined as string | undefined,
    relay: undefined as { route: string; capability: string } | undefined,
  },
  relayTransport: vi.fn(),
  relayFetch: vi.fn(),
  closeRelay: vi.fn(),
  RelaySocket: class {},
  capability: vi.fn(async (_hostId: string) => 'R'.repeat(43)),
  repair: vi.fn(async (_first: string, _second: string, _signal?: AbortSignal) => false),
  reconnect: vi.fn(),
  rescan: vi.fn(),
  forget: vi.fn(),
  clearCached: vi.fn(),
  clear: vi.fn(),
  purgeUpdates: vi.fn(),
  forgetModules: vi.fn(),
  unregister: vi.fn(async () => undefined),
  session: vi.fn((_hostId: string): unknown => undefined),
  startLive: vi.fn(),
  push: vi.fn(),
  active: vi.fn(),
  sessions: vi.fn(),
  workspaces: vi.fn(),
  removePlugins: vi.fn(),
  rename: vi.fn(),
  startCloud: vi.fn(),
  discover: vi.fn(),
  removeCloud: vi.fn(async () => undefined),
  renameCloud: vi.fn(),
  enroll: vi.fn(),
  cloudPush: vi.fn(),
  cloudUnregister: vi.fn(),
}));
vi.mock('expo/fetch', () => ({ fetch: vi.fn() }));
vi.mock('../modules/po-lan-tls', async (original) => ({
  ...(await original<typeof import('../modules/po-lan-tls')>()),
  createPinnedLanTransport: mocks.pinned,
}));
vi.mock('../src/services/hostLinkBroker', async (original) => ({
  ...(await original<typeof import('../src/services/hostLinkBroker')>()),
  createHostLinkBroker: () => ({ repair: mocks.repair }),
}));
vi.mock('../src/services/relayTransport', () => ({ createRelayTransport: mocks.relayTransport }));
vi.mock('../src/services/deviceTrust', () => ({
  loadRelayCapability: mocks.capability,
  reconnect: mocks.reconnect,
  forgetHost: mocks.forget,
  currentSession: mocks.session,
  rescan: mocks.rescan,
  renameHost: mocks.rename,
}));
vi.mock('../src/services/pairing', () => ({ parsePairingUrl: () => mocks.qr }));
vi.mock('../src/services/bundleCache', () => ({ bundleCacheStorage: () => ({ clear: mocks.clear }) }));
vi.mock('../src/services/bundleUpdates', () => ({ purgeNativeBundleUpdates: mocks.purgeUpdates }));
vi.mock('../src/services/hostModules', () => ({ forgetHostModules: mocks.forgetModules }));
vi.mock('../src/services/requestCache', () => ({ clearCached: mocks.clearCached }));
vi.mock('../src/services/nativePush', () => ({
  startNativePush: mocks.push,
  startPushEnrollment: mocks.enroll,
  unregisterNativePush: mocks.unregister,
}));
vi.mock('../src/app/liveRuntime', () => ({ startLiveRuntime: mocks.startLive }));
vi.mock('../src/app/cloudRuntime', () => ({
  probeCloudComputer: mocks.probe,
  startCloudRuntime: mocks.startCloud,
  cloudPushEnrollment: mocks.cloudPush,
  refreshCloudComputers: mocks.discover,
  cloudApiSend: () => mocks.relayApi,
  cloudComputerLink: () => async () => ({}),
}));
vi.mock('../src/services/cloudHosts', () => ({
  isCloudHost: (host: object) => 'kind' in host && host.kind === 'cloud',
  removeCloudHost: mocks.removeCloud,
  renameCloudHost: mocks.renameCloud,
}));
vi.mock('../src/app/nativeTemplate', () => ({
  activateNativeTemplateHost: vi.fn(),
  resetNativeTemplateChoice: vi.fn(),
}));
vi.mock('@agimon-ai/po-web-dashboard/core', async () => ({
  ...(await import('../../../core/po-web-dashboard/src/web/lib/connectStages')),
  ...(await import('../../../core/po-web-dashboard/src/web/lib/reconnectSupervisor')),
  activateWebPluginSession: vi.fn(),
  activateWebPluginWorkspace: vi.fn(),
  applySessionsSnapshot: mocks.sessions,
  applyWorkspacesSnapshot: mocks.workspaces,
  removeHostWebPlugins: mocks.removePlugins,
  setActiveSession: mocks.active,
  sessionsStore: { state: { byId: {} } },
  splitHostId: (key: string) => {
    const slash = key.indexOf('/');
    return slash < 0 ? undefined : { hostId: key.slice(0, slash), localId: key.slice(slash + 1) };
  },
}));

import { fetch as nativeFetch } from 'expo/fetch';

import { activityLoadsStore, clearHostActivityLoads, setActivityLoad } from '../src/app/activityLoads';
import { createAppLifecycle } from '../src/app/controllers/appLifecycle';
import { canRequest, createHostRuntimes } from '../src/app/hostRuntimes';
import { RelayLinkError } from '../src/dataTypes/relayLinkError';
import type { HostRecord, TrustedSession } from '../src/services/deviceTrust';

const a: HostRecord = {
  id: '11111111-1111-4111-8111-111111111111',
  origin: 'https://a.example.com',
  label: 'A',
  signer: { publicKey: 'a', revision: 1 },
  trustedDeviceId: 'device-a',
};
const b: HostRecord = {
  ...a,
  id: '22222222-2222-4222-8222-222222222222',
  origin: 'https://b.example.com',
  label: 'B',
  signer: { publicKey: 'b', revision: 1 },
};
const trusted = (host: HostRecord) => ({ hostId: host.id, origin: host.origin }) as TrustedSession;
const runtime = () => ({
  open: vi.fn(),
  close: vi.fn(),
  home: {},
  wake: vi.fn(),
  searchFiles: vi.fn(),
  retryActivity: vi.fn(),
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.pinned
    .mockReset()
    .mockReturnValue({ fetch: mocks.pinnedFetch, Socket: mocks.PinnedSocket, close: mocks.closePinned });
  mocks.qr.tlsCertificateSha256 = undefined;
  mocks.qr.relay = undefined;
  mocks.relayTransport
    .mockReset()
    .mockReturnValue({ fetch: mocks.relayFetch, Socket: mocks.RelaySocket, close: mocks.closeRelay });
  mocks.capability.mockReset().mockResolvedValue('R'.repeat(43));
  mocks.reconnect.mockImplementation(async (origin: string) => trusted(origin === a.origin ? a : b));
  mocks.startLive.mockImplementation(runtime);
  mocks.push.mockImplementation(() => ({ stop: vi.fn() }));
  mocks.forget.mockResolvedValue(undefined);
  mocks.session.mockReset();
  mocks.unregister.mockReset().mockResolvedValue(undefined);
  mocks.clear.mockResolvedValue(undefined);
  mocks.enroll.mockImplementation(() => ({ stop: vi.fn() }));
  mocks.cloudUnregister.mockResolvedValue(new Response(null, { status: 204 }));
  mocks.cloudPush.mockImplementation((host: { id: string }) => ({ host: host.id, unregister: mocks.cloudUnregister }));
});

describe('host runtimes', () => {
  it('waits for the first live session list before reporting an authenticated host as connected', async () => {
    const hosts = createHostRuntimes();
    try {
      await hosts.connect(a);
      expect(hosts.snapshot()[0]?.status).toBe('connecting');
      mocks.startLive.mock.calls[0]![4].onSummariesLoaded();
      expect(hosts.snapshot()[0]?.status).toBe('connected');
    } finally {
      hosts.close();
    }
  });
  it('binds LAN HTTP and WebSocket to the same saved certificate, never the global transports', async () => {
    const host = { ...a, tlsCertificateSha256: 'A'.repeat(43) };
    const hosts = createHostRuntimes();
    await hosts.connect(host);
    expect(mocks.pinned).toHaveBeenCalledWith(host.origin, host.tlsCertificateSha256);
    expect(mocks.reconnect).toHaveBeenCalledWith(
      host.origin,
      mocks.pinnedFetch,
      expect.objectContaining({ hostId: host.id }),
    );
    const session = await (mocks.startLive.mock.calls[0]![0] as Promise<TrustedSession>);
    expect(session.lanTransport?.Socket).toBe(mocks.PinnedSocket);
    hosts.close();
    expect(mocks.closePinned).toHaveBeenCalledOnce();
  });

  it('uses a scanned certificate for pairing and retains its pinned socket for the resulting runtime', async () => {
    mocks.qr.tlsCertificateSha256 = 'B'.repeat(43);
    mocks.rescan.mockResolvedValueOnce(trusted(a));
    const hosts = createHostRuntimes();
    const session = await hosts.rescan('qr');
    expect(mocks.pinned).toHaveBeenCalledWith(a.origin, mocks.qr.tlsCertificateSha256);
    expect(mocks.rescan).toHaveBeenCalledWith('qr', mocks.pinnedFetch, expect.any(AbortSignal));
    expect(session.lanTransport?.Socket).toBe(mocks.PinnedSocket);
    await hosts.connect({ ...a, tlsCertificateSha256: mocks.qr.tlsCertificateSha256 }, session);
    expect(mocks.pinned).toHaveBeenCalledOnce();
    expect(mocks.reconnect).not.toHaveBeenCalled();
    hosts.close();
  });

  it('binds a relay host to its own relay for HTTP and sockets and never to the Cloud origin or global fetch', async () => {
    const host = { ...a, relayRoute: '/api/private-relay/team/host-a' };
    const hosts = createHostRuntimes();
    await hosts.connect(host);
    expect(mocks.relayTransport).toHaveBeenCalledWith({
      origin: host.origin,
      route: host.relayRoute,
      capability: 'R'.repeat(43),
      signer: 'a',
    });
    expect(mocks.capability).toHaveBeenCalledWith(host.id);
    expect(mocks.pinned).not.toHaveBeenCalled();
    expect(mocks.reconnect).toHaveBeenCalledWith(
      host.origin,
      mocks.relayFetch,
      expect.objectContaining({ hostId: host.id }),
    );
    expect(mocks.reconnect.mock.calls[0]![1]).not.toBe(nativeFetch);
    const session = await (mocks.startLive.mock.calls[0]![0] as Promise<TrustedSession>);
    expect(session.lanTransport?.Socket).toBe(mocks.RelaySocket);
    hosts.close();
    expect(mocks.closeRelay).toHaveBeenCalledOnce();
  });

  it('gives two relay hosts on one Cloud origin their own routes and capabilities', async () => {
    mocks.capability.mockImplementation(async (hostId: string) => (hostId === a.id ? 'A' : 'B').repeat(43));
    const hosts = createHostRuntimes();
    await hosts.connect({ ...a, relayRoute: '/api/private-relay/team/host-a' });
    await hosts.connect({ ...b, origin: a.origin, relayRoute: '/api/private-relay/team/host-b' });
    expect(mocks.relayTransport).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ route: '/api/private-relay/team/host-a', capability: 'A'.repeat(43), signer: 'a' }),
    );
    expect(mocks.relayTransport).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ route: '/api/private-relay/team/host-b', capability: 'B'.repeat(43), signer: 'b' }),
    );
    hosts.close();
  });

  it('refuses a relay host whose capability is lost and never reconnects directly', async () => {
    mocks.capability.mockRejectedValueOnce(new Error('lost its route capability'));
    const hosts = createHostRuntimes();
    await expect(hosts.connect({ ...a, relayRoute: '/api/private-relay/team/host-a' })).rejects.toThrow('capability');
    expect(mocks.reconnect).not.toHaveBeenCalled();
    expect(mocks.startLive).not.toHaveBeenCalled();
    hosts.close();
  });

  it('closes a relay when device authentication fails and does not retry through another path', async () => {
    const refused = Object.assign(new Error('relay host identity refused'), { code: 'ERR_PO_RELAY_TRUST' });
    mocks.reconnect.mockRejectedValueOnce(refused);
    const hosts = createHostRuntimes();
    await expect(hosts.connect({ ...a, relayRoute: '/api/private-relay/team/host-a' })).rejects.toBe(refused);
    expect(mocks.closeRelay).toHaveBeenCalledOnce();
    expect(mocks.reconnect).toHaveBeenCalledTimes(1);
    hosts.close();
  });

  it('refuses a new relay QR without starting a transport or writing trust', async () => {
    mocks.qr.relay = { route: '/api/private-relay/team/host-a', capability: 'Q'.repeat(43) };
    const hosts = createHostRuntimes();
    const refused = hosts.rescan('qr');
    await expect(refused).rejects.toThrow('Sign in to Po Cloud to use this computer.');
    // Typed, so the connect card offers sign-in from the error code rather than its translated text.
    await expect(refused).rejects.toBeInstanceOf(RelayLinkError);
    await expect(refused).rejects.toMatchObject({ code: 'relay_link' });
    expect(mocks.relayTransport).not.toHaveBeenCalled();
    expect(mocks.rescan).not.toHaveBeenCalled();
    expect(mocks.reconnect).not.toHaveBeenCalled();
    hosts.close();
  });

  it('keeps the current route running when a cross-route rescan is refused', async () => {
    mocks.qr.relay = { route: '/api/private-relay/team/host-a', capability: 'Q'.repeat(43) };
    const hosts = createHostRuntimes();
    await hosts.connect(a, trusted(a));
    const startedBefore = mocks.startLive.mock.calls.length;
    await expect(hosts.rescan('qr')).rejects.toThrow('Relay links no longer pair phones.');
    expect(mocks.closeRelay).not.toHaveBeenCalled();
    expect(mocks.reconnect).not.toHaveBeenCalled();
    expect(mocks.startLive).toHaveBeenCalledTimes(startedBefore);
    hosts.close();
  });

  it('refuses a relay session without its relay transport', async () => {
    const hosts = createHostRuntimes();
    await expect(hosts.connect({ ...a, relayRoute: '/api/private-relay/team/host-a' }, trusted(a))).rejects.toThrow(
      'relay transport',
    );
    expect(mocks.startLive).not.toHaveBeenCalled();
    hosts.close();
  });

  it('refuses a LAN session without a pinned socket instead of opening a global WebSocket', async () => {
    const hosts = createHostRuntimes();
    await expect(hosts.connect({ ...a, tlsCertificateSha256: 'A'.repeat(43) }, trusted(a))).rejects.toThrow(
      'pinned WebSocket',
    );
    expect(mocks.startLive).not.toHaveBeenCalled();
    hosts.close();
  });

  it('does not fall back to global fetch when the pinned transport is refused', async () => {
    const refused = Object.assign(new Error('Certificate pin mismatch'), { code: 'ERR_PO_LAN_TLS_TRUST' });
    mocks.pinned.mockImplementationOnce(() => {
      throw refused;
    });
    const hosts = createHostRuntimes();
    await expect(hosts.connect({ ...a, tlsCertificateSha256: 'A'.repeat(43) })).rejects.toBe(refused);
    expect(hosts.snapshot()[0]).toMatchObject({ status: 'disconnected', admissionLost: true });
    expect(mocks.reconnect).not.toHaveBeenCalled();
    hosts.close();
  });

  it('closes a pinned connection when device authentication fails', async () => {
    const refused = Object.assign(new Error('Certificate pin mismatch'), { code: 'ERR_PO_LAN_TLS_TRUST' });
    mocks.reconnect.mockRejectedValueOnce(refused);
    const hosts = createHostRuntimes();
    await expect(hosts.connect({ ...a, tlsCertificateSha256: 'A'.repeat(43) })).rejects.toBe(refused);
    expect(mocks.closePinned).toHaveBeenCalledOnce();
    hosts.close();
    expect(mocks.closePinned).toHaveBeenCalledOnce();
  });

  it('retires only the previous hosted service when switching workspaces', async () => {
    const cloud = {
      kind: 'cloud' as const,
      id: '33333333-3333-4333-8333-333333333333',
      origin: 'https://cloud.example.com',
      label: 'Po Cloud',
      person: { issuer: 'https://cloud.example.com', subject: 'person' },
      networkId: 'org-1',
      hosted: { apiPrefix: '/hosts/cloud' },
      workspaceId: 'old',
    };
    const computer = {
      ...cloud,
      id: b.id,
      computer: {
        hostId: `relay-${'A'.repeat(43)}`,
        generation: 1,
        protocolVersion: 1 as const,
        state: 'online' as const,
        grantEpoch: '1',
        publicKey: 'computer',
      },
    };
    const other = { ...cloud, id: '44444444-4444-4444-8444-444444444444', networkId: 'org-2' };
    const next = { ...cloud, id: '55555555-5555-4555-8555-555555555555', workspaceId: 'new' };
    mocks.startCloud.mockImplementation(runtime);
    const hosts = createHostRuntimes();
    try {
      await hosts.connect(a);
      const old = await hosts.connect(cloud);
      await hosts.connect(computer);
      await hosts.connect(other);
      expect(old!.close).not.toHaveBeenCalled();
      await hosts.connect(next);
      expect(old!.close).toHaveBeenCalledOnce();
      expect(hosts.snapshot().map(({ host }) => host.id)).toEqual([a.id, computer.id, other.id, next.id]);
      expect(mocks.cloudUnregister).not.toHaveBeenCalled();
    } finally {
      hosts.close();
    }
  });

  it('runs a Po Cloud host without device trust or link repair, enrolls account push, renames and forgets it', async () => {
    const cloud = {
      kind: 'cloud' as const,
      id: '33333333-3333-4333-8333-333333333333',
      origin: 'https://cloud.example.com',
      label: 'Po Cloud',
      person: { issuer: 'https://cloud.example.com', subject: 'person' },
      networkId: 'org-1',
    };
    const live = runtime();
    mocks.startCloud.mockReturnValue(live);
    mocks.renameCloud.mockResolvedValue({ ...cloud, displayName: 'Work cloud' });
    const hosts = createHostRuntimes();
    await hosts.connect(a);
    await expect(hosts.connect(cloud)).resolves.toBe(live);
    expect(mocks.reconnect).toHaveBeenCalledTimes(1);
    expect(mocks.push).toHaveBeenCalledTimes(1);
    expect(mocks.cloudPush).toHaveBeenCalledWith(cloud);
    expect(mocks.enroll).toHaveBeenCalledWith(expect.objectContaining({ host: cloud.id }), false);
    const cloudEnrollment = mocks.enroll.mock.results[0]!.value as { stop: ReturnType<typeof vi.fn> };
    expect(hosts.snapshot()[1]).toMatchObject({
      host: cloud,
      status: 'connecting',
      stages: { host: ['directory'], home: 'skipped' },
    });
    const callbacks = mocks.startCloud.mock.calls[0]![1];
    callbacks.onSummariesLoaded();
    expect(hosts.snapshot()[1]!.status).toBe('connected');
    expect(mocks.repair).not.toHaveBeenCalled();
    callbacks.onError('Po Cloud is down.');
    expect(hosts.snapshot()[1]).toMatchObject({ status: 'connected', error: 'Po Cloud is down.' });
    callbacks.onError('Sign in again to reach Po Cloud.');
    expect(hosts.snapshot()[1]!.sessionExpired).toBeUndefined();
    callbacks.onError('Sign in again to reach Po Cloud.', true);
    expect(hosts.snapshot()[1]!.sessionExpired).toBe(true);
    callbacks.onError(undefined);
    expect(hosts.snapshot()[1]!.sessionExpired).toBeUndefined();
    await hosts.rename(cloud.id, 'Work cloud');
    expect(mocks.renameCloud).toHaveBeenCalledWith(cloud.id, 'Work cloud');
    expect(mocks.rename).not.toHaveBeenCalled();
    expect(hosts.snapshot()[1]!.host.displayName).toBe('Work cloud');
    await hosts.forget(cloud.id);
    expect(live.close).toHaveBeenCalled();
    expect(cloudEnrollment.stop).toHaveBeenCalled();
    expect(mocks.cloudUnregister).toHaveBeenCalledTimes(1);
    expect(mocks.removeCloud).toHaveBeenCalledWith(cloud.id);
    expect(mocks.forget).not.toHaveBeenCalled();
    expect(mocks.unregister).not.toHaveBeenCalled();
    expect(hosts.snapshot().map((state) => state.host.id)).toEqual([a.id]);
    hosts.close();
  });

  it('runs a computer Cloud lists with its bundle signer as a paired computer, with no push', async () => {
    const computer = {
      kind: 'cloud' as const,
      id: a.id,
      origin: 'https://cloud.example.com',
      label: 'Studio Mac',
      person: { issuer: 'https://cloud.example.com', subject: 'person' },
      networkId: 'org-1',
      hosted: { apiPrefix: '/hosts/cloud' },
      computer: {
        hostId: `relay-${'A'.repeat(43)}`,
        generation: 1,
        protocolVersion: 1 as const,
        state: 'online' as const,
        grantEpoch: '1',
        publicKey: 'host-key',
      },
    };
    mocks.startLive.mockImplementation(runtime);
    const hosts = createHostRuntimes();
    try {
      await hosts.connect(computer);
      expect(mocks.startCloud).not.toHaveBeenCalled();
      const [session, host, , , handlers] = mocks.startLive.mock.calls.at(-1)!;
      expect(typeof session.openLink).toBe('function');
      expect(host).toMatchObject({ id: a.id, signer: { publicKey: 'host-key' }, label: 'Studio Mac' });
      expect(mocks.enroll).not.toHaveBeenCalled();
      handlers.onSummariesLoaded();
      expect(hosts.snapshot()[0]?.status).toBe('connected');
    } finally {
      hosts.close();
    }
  });
  const listedA = {
    kind: 'cloud' as const,
    id: '44444444-4444-4444-8444-444444444444',
    origin: 'https://cloud.example.com',
    label: 'A via Cloud',
    person: { issuer: 'https://cloud.example.com', subject: 'person' },
    networkId: 'org-1',
    hosted: { apiPrefix: '/hosts/cloud' },
    computer: {
      hostId: `relay-${'A'.repeat(43)}`,
      generation: 1,
      protocolVersion: 1 as const,
      state: 'online' as const,
      grantEpoch: '1',
      publicKey: a.signer.publicKey,
    },
  };
  const service = { ...listedA, id: '33333333-3333-4333-8333-333333333333', computer: undefined };
  it('does not admit legacy or revoked listings or auto-connect discovered computers', async () => {
    const hosts = createHostRuntimes();
    mocks.startCloud.mockImplementation(runtime);
    try {
      await hosts.connect({ ...listedA, computer: { hostId: listedA.computer.hostId, generation: 1 } });
      await hosts.connect({ ...listedA, computer: { ...listedA.computer, terminal: 'grant_revoked' } });
      await hosts.connect(service);
      mocks.discover.mockResolvedValueOnce([listedA]);
      mocks.startCloud.mock.calls[0]![1].onSummariesLoaded();
      await Promise.resolve();
      expect(mocks.startLive).not.toHaveBeenCalled();
      expect(hosts.snapshot().map((s) => s.host.id)).toEqual([service.id]);
    } finally {
      hosts.close();
    }
  });
  it.each([
    { generation: 2 },
    { grantEpoch: '2' },
    { terminal: 'host_stopped' },
    { terminal: 'grant_revoked' },
    { state: 'incompatible' },
  ])('retires a changed admission without reconnect or fallback: %o', async (change) => {
    const beforeForget = vi.fn(async () => {});
    const hosts = createHostRuntimes({ beforeForget });
    mocks.startCloud.mockImplementation(runtime);
    try {
      await hosts.connect(service);
      const live = await hosts.connect(listedA);
      hosts.open(listedA.id + '/s');
      const retry = mocks.startLive.mock.calls.at(-1)![2];
      mocks.discover.mockResolvedValueOnce([{ ...listedA, computer: { ...listedA.computer, ...change } }]);
      mocks.startCloud.mock.calls[0]![1].onSummariesLoaded();
      await vi.waitFor(() => expect(beforeForget).toHaveBeenCalledWith(listedA.id, 'cloud'));
      expect(live!.close).toHaveBeenCalledOnce();
      expect(mocks.active).toHaveBeenLastCalledWith(null);
      expect(mocks.sessions).toHaveBeenCalledWith({ sessions: [] }, listedA.id);
      expect(mocks.workspaces).toHaveBeenCalledWith({ workspaces: [] }, listedA.id);
      expect(hosts.forSession(listedA.id + '/s')).toBeUndefined();
      retry();
      hosts.retryDisconnectedComputers();
      expect(mocks.startLive).toHaveBeenCalledOnce();
      expect(mocks.reconnect).not.toHaveBeenCalled();
    } finally {
      hosts.close();
    }
  });
  it('ends only this phone admission after confirmation, not on a failed write', async () => {
    const onRelayEnded = vi.fn();
    const hosts = createHostRuntimes({ onRelayEnded });
    try {
      await hosts.connect(listedA);
      mocks.relayApi.mockResolvedValueOnce(new Response(null, { status: 503 }));
      expect(await hosts.disconnectPhone(listedA)).toBe(false);
      expect(onRelayEnded).not.toHaveBeenCalled();
      expect(await hosts.disconnectPhone(listedA)).toBe(true);
      expect(mocks.relayApi).toHaveBeenLastCalledWith({ method: 'POST', target: '/api/relay/disconnect' });
      expect(onRelayEnded).toHaveBeenCalledExactlyOnceWith(listedA.id);
      expect(hosts.snapshot()).toEqual([]);
      expect(await hosts.disconnectPhone(listedA)).toBe(false);
    } finally {
      hosts.close();
    }
  });
  it('purges a closed socket when the immediate probe confirms a lost grant', async () => {
    const beforeForget = vi.fn(async () => {});
    const hosts = createHostRuntimes({ beforeForget });
    mocks.probe.mockResolvedValueOnce(false);
    try {
      const live = await hosts.connect(listedA);
      const lost = mocks.startLive.mock.calls.at(-1)![2];
      lost();
      lost();
      await vi.waitFor(() => expect(beforeForget).toHaveBeenCalledWith(listedA.id, 'cloud'));
      expect(live!.close).toHaveBeenCalledOnce();
      expect(hosts.snapshot()).toEqual([]);
      expect(mocks.startLive).toHaveBeenCalledOnce();
    } finally {
      hosts.close();
    }
  });
  it('only retries the same scoped admission after a fresh online listing', async () => {
    const hosts = createHostRuntimes();
    mocks.startCloud.mockImplementation(runtime);
    try {
      await hosts.connect(service);
      await hosts.connect(listedA);
      mocks.startLive.mock.calls.at(-1)![2]();
      const poll = mocks.startCloud.mock.calls[0]![1];
      mocks.discover.mockResolvedValueOnce([
        { ...listedA, computer: { ...listedA.computer, state: 'offline' }, closedAtLimit: '2026-11-22T00:00:00.000Z' },
      ]);
      poll.onSummariesLoaded();
      await vi.waitFor(() => expect(hosts.snapshot()[1]?.closedAtLimit).toBeDefined());
      expect(mocks.startLive).toHaveBeenCalledOnce();
      mocks.discover.mockResolvedValueOnce([listedA]);
      poll.onSummariesLoaded();
      await vi.waitFor(() => expect(mocks.startLive).toHaveBeenCalledTimes(2));
    } finally {
      hosts.close();
    }
  });
  it('wraps non-Error connection failures with their original cause', async () => {
    const cause = { offline: true };
    mocks.reconnect.mockRejectedValueOnce(cause);
    const hosts = createHostRuntimes();
    try {
      const result = hosts.connect(a);
      await expect(result).rejects.toBeInstanceOf(Error);
      await expect(result).rejects.toHaveProperty('cause', cause);
    } finally {
      hosts.close();
    }
  });

  it('never substitutes a listed Cloud computer for a failed pairing with the same signer', async () => {
    const hosts = createHostRuntimes();
    try {
      const live = await hosts.connect(listedA);
      mocks.reconnect.mockRejectedValueOnce(new Error('Tunnel is off.'));
      await expect(hosts.connect(a)).rejects.toThrow('Tunnel is off.');
      expect(hosts.forSession(listedA.id + '/s')).toBe(live);
      expect(hosts.snapshot().find((s) => s.host.id === a.id)?.status).toBe('disconnected');
      await hosts.forget(listedA.id);
      expect(mocks.reconnect).toHaveBeenCalledOnce();
    } finally {
      hosts.close();
    }
  });
  it('offers a signed update only through the active Cloud admission', async () => {
    const onBundleUpdate = vi.fn();
    const hosts = createHostRuntimes({ onBundleUpdate });
    try {
      await hosts.connect(listedA);
      const callbacks = mocks.startLive.mock.calls.at(-1)![4];
      const choice = {
        installNow: vi.fn(async () => {}),
        installOnNextStart: vi.fn(async () => {}),
        installLater: vi.fn(async () => {}),
      };
      callbacks.onBundleUpdate(choice);
      expect(onBundleUpdate).toHaveBeenCalledExactlyOnceWith(listedA, choice);
      // A new connection takes over without letting the old route show another prompt.
      await hosts.forget(listedA.id);
      callbacks.onBundleUpdate(choice);
      expect(onBundleUpdate).toHaveBeenCalledOnce();
    } finally {
      hosts.close();
    }
  });
  it('keeps retrying a paired computer on its own connection while Cloud does not list it', async () => {
    const hosts = createHostRuntimes();
    try {
      await hosts.connect(a);
      const [, , tried] = mocks.reconnect.mock.calls.find(([, , options]) => options?.hostId === a.id)!;
      expect(tried?.giveUp).toBeUndefined();
    } finally {
      hosts.close();
    }
  });
  it("keeps the person's cloud push while another of their orgs remains, and asks for permission when told to", async () => {
    const cloud = {
      kind: 'cloud' as const,
      id: '33333333-3333-4333-8333-333333333333',
      origin: 'https://cloud.example.com',
      label: 'Po Cloud',
      person: { issuer: 'https://cloud.example.com', subject: 'person' },
      networkId: 'org-1',
    };
    const other = { ...cloud, id: '44444444-4444-4444-8444-444444444444', networkId: 'org-2' };
    mocks.startCloud.mockImplementation(runtime);
    const hosts = createHostRuntimes();
    await hosts.connect(cloud, undefined, true);
    await hosts.connect(other);
    expect(mocks.enroll.mock.calls.map((call) => call[1])).toEqual([true, false]);
    await hosts.forget(cloud.id);
    expect(mocks.cloudUnregister).not.toHaveBeenCalled();
    mocks.cloudUnregister.mockResolvedValue(new Response('refused', { status: 502 }));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await hosts.forget(other.id);
    expect(mocks.cloudUnregister).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Push deregistration deferred'));
    expect(mocks.removeCloud).toHaveBeenCalledWith(other.id);
    warn.mockRestore();
    hosts.close();
  });
  it('keeps compatibility notices on the owning host without changing connectivity and ignores replaced runtimes', async () => {
    const hosts = createHostRuntimes();
    await hosts.connect(a);
    await hosts.connect(b);
    const firstCallbacks = mocks.startLive.mock.calls[0]![4];
    firstCallbacks.onSummariesLoaded();
    const issues = [{ hostId: a.id, pluginId: 'alpha', module: 'native-sdk', export: 'newExport' }];
    firstCallbacks.onPluginCompatibility(issues);
    expect(hosts.snapshot()[0]).toMatchObject({ status: 'connected', pluginCompatibility: issues });
    expect(hosts.snapshot()[1]!.pluginCompatibility).toBeUndefined();
    await hosts.connect(a);
    firstCallbacks.onPluginCompatibility(issues);
    expect(hosts.snapshot()[0]!.pluginCompatibility).toBeUndefined();
    hosts.close();
  });
  it('stops push renewal and deregisters before forgetting, and never waits long on an offline computer', async () => {
    vi.useFakeTimers();
    try {
      const hosts = createHostRuntimes();
      await hosts.connect(a);
      const stopPush = mocks.push.mock.results[0]!.value.stop;
      const session = trusted(a);
      mocks.session.mockImplementation((hostId) => (hostId === a.id ? session : undefined));
      mocks.unregister.mockImplementationOnce(() => new Promise(() => undefined));
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const forgetting = hosts.forget(a.id);
      await vi.advanceTimersByTimeAsync(0);
      expect(stopPush).toHaveBeenCalled();
      expect(mocks.unregister).toHaveBeenCalledWith(session);
      expect(mocks.forget).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(2_000);
      await forgetting;
      expect(mocks.forget).toHaveBeenCalledWith(a.id);
      hosts.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('clears only a forgotten host cache without reloading the shell', async () => {
    const hosts = createHostRuntimes();
    await hosts.connect(a);
    const liveB = await hosts.connect(b);
    await hosts.forget(a.id);
    expect(mocks.clear).toHaveBeenCalledOnce();
    expect(hosts.snapshot().map(({ host }) => host.id)).toEqual([b.id]);
    expect(liveB.close).not.toHaveBeenCalled();
    hosts.close();
  });

  it('reconnects a computer whose rescan failed, so a bad QR never leaves it offline', async () => {
    const hosts = createHostRuntimes();
    const liveA = await hosts.connect(a);
    mocks.rescan.mockRejectedValueOnce(new Error('pairing failed'));
    await expect(hosts.rescan('qr')).rejects.toThrow('pairing failed');
    expect(mocks.rescan).toHaveBeenCalledWith('qr', nativeFetch, expect.any(AbortSignal));
    expect(liveA.close).toHaveBeenCalledOnce();
    for (let tick = 0; tick < 10; tick += 1) await Promise.resolve();
    mocks.startLive.mock.calls[1]![4].onSummariesLoaded();
    expect(hosts.snapshot().map(({ status }) => status)).toEqual(['connected']);
    expect(mocks.reconnect).toHaveBeenLastCalledWith(a.origin, nativeFetch, expect.objectContaining({ hostId: a.id }));
    hosts.close();
  });

  it('renames one of two same-named computers in the live state, and keeps the name on a refused rename', async () => {
    const changed = vi.fn();
    const hosts = createHostRuntimes({ changed });
    await hosts.connect({ ...a, displayName: 'Mac' });
    await hosts.connect({ ...b, displayName: 'Mac' });
    mocks.rename.mockImplementationOnce(async (_id: string, displayName: string) => ({
      ...b,
      displayName,
      displayNameEdited: true,
    }));
    await hosts.rename(b.id, 'Studio Mac');
    expect(mocks.rename).toHaveBeenCalledWith(b.id, 'Studio Mac');
    expect(hosts.snapshot().map(({ host }) => host.displayName)).toEqual(['Mac', 'Studio Mac']);
    expect(changed.mock.lastCall?.[0].map(({ host }: { host: HostRecord }) => host.displayName)).toEqual([
      'Mac',
      'Studio Mac',
    ]);
    mocks.rename.mockRejectedValueOnce(new Error('Use a computer name of 1 to 64 characters'));
    await expect(hosts.rename(a.id, ' ')).rejects.toThrow('1 to 64');
    expect(hosts.snapshot()[0]!.host.displayName).toBe('Mac');
    hosts.close();
  });

  it('keeps A running when B cannot reconnect', async () => {
    const hosts = createHostRuntimes();
    const liveA = await hosts.connect(a);
    mocks.startLive.mock.calls[0]![4].onSummariesLoaded();
    mocks.reconnect.mockRejectedValueOnce(new Error('B is offline'));
    await expect(hosts.connect(b)).rejects.toThrow('B is offline');
    expect(hosts.snapshot().map(({ status }) => status)).toEqual(['connected', 'disconnected']);
    expect(liveA.close).not.toHaveBeenCalled();
    expect(hosts.forSession(`${a.id}/same`)).toBe(liveA);
    hosts.close();
  });

  it('retries disconnected computers on resume without replacing a live or connecting host', async () => {
    const hosts = createHostRuntimes();
    const liveA = await hosts.connect(a);
    mocks.startLive.mock.calls[0]![4].onSummariesLoaded();
    mocks.reconnect.mockRejectedValueOnce(new Error('The request was canceled.'));
    await expect(hosts.connect(b)).rejects.toThrow('canceled');

    hosts.retryDisconnectedComputers();
    hosts.retryDisconnectedComputers();
    expect(mocks.reconnect.mock.calls.map(([origin]) => origin)).toEqual([a.origin, b.origin, b.origin]);
    await vi.waitFor(() => expect(mocks.push).toHaveBeenCalledTimes(2));
    mocks.startLive.mock.calls[2]![4].onSummariesLoaded();
    expect(hosts.snapshot().map(({ status, error }) => ({ status, error }))).toEqual([
      { status: 'connected', error: undefined },
      { status: 'connected', error: undefined },
    ]);
    expect(liveA.close).not.toHaveBeenCalled();
    hosts.close();
  });

  it('focuses identical local IDs only on their owning host and gates updates per host', async () => {
    const hosts = createHostRuntimes();
    const liveA = await hosts.connect(a);
    const liveB = await hosts.connect(b);
    mocks.startLive.mock.calls[0]![4].onSummariesLoaded();
    hosts.open(`${b.id}/same`);
    expect(liveA.open).toHaveBeenLastCalledWith(null);
    expect(liveB.open).toHaveBeenLastCalledWith(`${b.id}/same`);
    expect(mocks.active).toHaveBeenLastCalledWith(`${b.id}/same`);
    mocks.startLive.mock.calls[1][4].onUpdateRequired();
    expect(hosts.snapshot().map(({ status }) => status)).toEqual(['connected', 'update_required']);
    expect(liveA.close).not.toHaveBeenCalled();
    hosts.close();
  });

  it('does not let a late reconnect replace a newer connection', async () => {
    const hosts = createHostRuntimes();
    let finish!: (session: TrustedSession) => void;
    mocks.reconnect.mockImplementationOnce(
      () =>
        new Promise<TrustedSession>((resolve) => {
          finish = resolve;
        }),
    );
    const old = hosts.connect(a);
    const live = await hosts.connect(a, trusted(a));
    finish(trusted(a));
    await expect(old).rejects.toThrow('replaced');
    expect(hosts.forSession(`${a.id}/same`)).toBe(live);
    expect(live.close).not.toHaveBeenCalled();
    hosts.close();
  });

  it('keeps the runtime on failed forget, and removes only B after remote revocation', async () => {
    const hosts = createHostRuntimes();
    const liveA = await hosts.connect(a);
    const liveB = await hosts.connect(b);
    mocks.forget.mockRejectedValueOnce(new Error('revocation failed'));
    await expect(hosts.forget(b.id)).rejects.toThrow('revocation failed');
    expect(liveB.close).not.toHaveBeenCalled();
    await hosts.forget(b.id);
    expect(mocks.forget).toHaveBeenLastCalledWith(b.id);
    expect(liveB.close).toHaveBeenCalledOnce();
    expect(liveA.close).not.toHaveBeenCalled();
    expect(mocks.sessions).toHaveBeenCalledWith({ sessions: [] }, b.id);
    expect(hosts.snapshot().map(({ host }) => host.id)).toEqual([a.id]);
    hosts.close();
  });

  it('refuses another host session before closing any working runtime', async () => {
    const hosts = createHostRuntimes();
    const liveA = await hosts.connect(a);
    await expect(hosts.connect(a, trusted(b))).rejects.toThrow('another host');
    expect(liveA.close).not.toHaveBeenCalled();
    hosts.close();
  });
  it('blocks reconnects during revocation without closing the working sealed runtime', async () => {
    const hosts = createHostRuntimes();
    const live = await hosts.connect(a);
    let finish!: () => void;
    mocks.forget.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const forgetting = hosts.forget(a.id);
    await expect(hosts.connect(a)).rejects.toThrow('being forgotten');
    expect(live.close).not.toHaveBeenCalled();
    finish();
    await forgetting;
    expect(live.close).toHaveBeenCalledOnce();
    expect(hosts.snapshot()).toEqual([]);
    hosts.close();
  });

  it('removes forgotten host projections even when bundle cache deletion fails', async () => {
    const hosts = createHostRuntimes();
    const live = await hosts.connect(a);
    mocks.clear.mockRejectedValueOnce(new Error('cache unavailable'));
    await expect(hosts.forget(a.id)).rejects.toThrow('cache unavailable');
    expect(live.close).toHaveBeenCalledOnce();
    expect(mocks.sessions).toHaveBeenCalledWith({ sessions: [] }, a.id);
    expect(mocks.workspaces).toHaveBeenCalledWith({ workspaces: [] }, a.id);
    expect(mocks.removePlugins).toHaveBeenCalledWith(a.id);
    expect(hosts.snapshot()).toEqual([]);
    hosts.close();
  });
  it('pauses only the scanned host and refuses concurrent same-host work', async () => {
    const hosts = createHostRuntimes();
    const liveA = await hosts.connect(a);
    const liveB = await hosts.connect(b);
    let finish!: (session: TrustedSession) => void;
    mocks.rescan.mockImplementationOnce(
      () =>
        new Promise<TrustedSession>((resolve) => {
          finish = resolve;
        }),
    );
    const scanning = hosts.rescan('qr');
    expect(liveA.close).toHaveBeenCalledOnce();
    expect(liveB.close).not.toHaveBeenCalled();
    await expect(hosts.connect(a)).rejects.toThrow('being rescanned');
    const warn = vi.spyOn(console, 'warn');
    try {
      hosts.retryDisconnectedComputers();
      await vi.waitFor(() =>
        expect(warn).toHaveBeenCalledWith(
          'Native host retry failed:',
          expect.objectContaining({ message: 'This host is being rescanned.' }),
        ),
      );
    } finally {
      warn.mockRestore();
    }
    await expect(hosts.forget(a.id)).rejects.toThrow(
      'Po is pairing with this computer right now. Finish or cancel pairing, then try Forget again.',
    );
    // Refused forget keeps A paired; forgetting B still works and does not abort A's scan.
    expect(hosts.snapshot().some(({ host }) => host.id === a.id)).toBe(true);
    const signal = mocks.rescan.mock.calls[0]![2] as AbortSignal;
    await hosts.forget(b.id);
    expect(mocks.clearCached).toHaveBeenCalledWith(`settings:${b.id}:`);
    expect(signal.aborted).toBe(false);
    await expect(hosts.rescan('qr')).rejects.toThrow('already running');
    finish(trusted(a));
    await expect(scanning).resolves.toEqual(trusted(a));
    await hosts.connect(a, trusted(a));
    hosts.close();
  });

  it('closes the cached runtime and prevents push when pending authentication finishes during forget', async () => {
    const hosts = createHostRuntimes();
    let finishConnect!: (session: TrustedSession) => void;
    let finishForget!: () => void;
    mocks.reconnect.mockImplementationOnce(
      () =>
        new Promise<TrustedSession>((resolve) => {
          finishConnect = resolve;
        }),
    );
    mocks.forget.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishForget = resolve;
        }),
    );
    const connecting = hosts.connect(a);
    const forgetting = hosts.forget(a.id);
    finishConnect(trusted(a));
    await expect(connecting).rejects.toThrow('replaced');
    expect(mocks.startLive).toHaveBeenCalledOnce();
    expect(mocks.startLive.mock.results[0]!.value.close).toHaveBeenCalled();
    expect(mocks.push).not.toHaveBeenCalled();
    finishForget();
    await forgetting;
    expect(hosts.snapshot()).toEqual([]);
    hosts.close();
  });

  it('cancels scans on close even if the trust operation returns late', async () => {
    const hosts = createHostRuntimes();
    let finish!: (session: TrustedSession) => void;
    mocks.rescan.mockImplementationOnce(
      () =>
        new Promise<TrustedSession>((resolve) => {
          finish = resolve;
        }),
    );
    const scanning = hosts.rescan('qr');
    const signal = mocks.rescan.mock.calls[0][2] as AbortSignal;
    hosts.close();
    expect(signal.aborted).toBe(true);
    finish(trusted(a));
    await expect(scanning).rejects.toThrow();
    expect(mocks.startLive).not.toHaveBeenCalled();
  });
});

it('offers safe existing-link repair once per connected generation and cancels when either host closes', async () => {
  const hosts = createHostRuntimes();
  await hosts.connect(a);
  mocks.startLive.mock.calls[0]![4].onSummariesLoaded();
  await hosts.connect(b);
  expect(mocks.repair).not.toHaveBeenCalled();
  mocks.startLive.mock.calls[1]![4].onSummariesLoaded();
  expect(mocks.repair).toHaveBeenCalledExactlyOnceWith(a.id, b.id, expect.any(AbortSignal));
  const oldSignal = mocks.repair.mock.calls[0][2] as AbortSignal;
  hosts.open(`${a.id}/same`);
  expect(mocks.repair).toHaveBeenCalledOnce();
  await hosts.connect(b);
  expect(oldSignal.aborted).toBe(true);
  expect(mocks.repair).toHaveBeenCalledOnce();
  mocks.startLive.mock.calls[2]![4].onSummariesLoaded();
  expect(mocks.repair).toHaveBeenCalledTimes(2);
  const signal = mocks.repair.mock.calls[1][2] as AbortSignal;
  hosts.close();
  expect(signal.aborted).toBe(true);
});

it('reports a host list only when it changed, keeping unchanged host states by identity', async () => {
  const changed = vi.fn();
  const hosts = createHostRuntimes({ changed });
  await hosts.connect(a);
  await hosts.connect(b);
  const before = hosts.snapshot();
  const reports = changed.mock.calls.length;

  // Focusing a session changes no host's state, so nothing re-renders.
  hosts.open(`${a.id}/same`);
  hosts.open(null);
  expect(changed).toHaveBeenCalledTimes(reports);
  expect(hosts.snapshot()).toBe(before);

  await hosts.connect(b);
  const after = hosts.snapshot();
  expect(after).not.toBe(before);
  expect(after[0]).toBe(before[0]);
  hosts.close();
});
it('keeps older hosts connected and attributes link compatibility only to the unsupported host', async () => {
  const { HostLinkApiUnavailable } = await import('../src/dataTypes/hostLinkErrors');
  mocks.repair.mockRejectedValueOnce(new HostLinkApiUnavailable({ phoneUUID: b.id }));
  const hosts = createHostRuntimes();
  const liveA = await hosts.connect(a);
  const liveB = await hosts.connect(b);
  mocks.startLive.mock.calls[0]![4].onSummariesLoaded();
  mocks.startLive.mock.calls[1]![4].onSummariesLoaded();
  await Promise.resolve();
  expect(hosts.snapshot().map((state) => state.status)).toEqual(['connected', 'connected']);
  expect(hosts.snapshot()[0]!.error).toBeUndefined();
  expect(hosts.snapshot()[0]!.linkError).toBeUndefined();
  expect(hosts.snapshot()[1]!.linkError).toContain('Update Po');
  expect(hosts.forSession(`${a.id}/same`)).toBe(liveA);
  expect(hosts.forSession(`${b.id}/same`)).toBe(liveB);
  hosts.close();
});

it('purges account-removed runtime and plugins without remote phone revoke', async () => {
  const hosts = createHostRuntimes();
  const live = await hosts.connect(a);
  await hosts.forget(a.id, false);
  expect(mocks.forget).toHaveBeenCalledExactlyOnceWith(a.id, false);
  expect(live.close).toHaveBeenCalledOnce();
  expect(mocks.removePlugins).toHaveBeenCalledWith(a.id);
  expect(mocks.clear).toHaveBeenCalledOnce();
  expect(mocks.purgeUpdates).toHaveBeenCalledExactlyOnceWith(a.id);
  expect(mocks.purgeUpdates.mock.invocationCallOrder[0]).toBeLessThan(mocks.clear.mock.invocationCallOrder[0]!);
  expect(hosts.snapshot()).toEqual([]);
  hosts.close();
});

it('starts cached plugins before authentication and reuses that runtime after it completes', async () => {
  let finish!: (session: TrustedSession) => void;
  mocks.reconnect.mockImplementationOnce(
    () =>
      new Promise<TrustedSession>((resolve) => {
        finish = resolve;
      }),
  );
  const hosts = createHostRuntimes();
  const connecting = hosts.connect(a);
  const live = mocks.startLive.mock.results[0]!.value;
  expect(mocks.startLive).toHaveBeenCalledOnce();
  expect(mocks.startLive.mock.calls[0]![0]).toBeInstanceOf(Promise);
  expect(hosts.snapshot()[0]!.runtime).toBe(live);
  expect(mocks.push).not.toHaveBeenCalled();
  finish(trusted(a));
  await expect(connecting).resolves.toBe(live);
  expect(mocks.startLive).toHaveBeenCalledOnce();
  expect(mocks.push).toHaveBeenCalledOnce();
  hosts.close();
});

it('offers bundle update choices only for the owning active host', async () => {
  const onBundleUpdate = vi.fn();
  const hosts = createHostRuntimes({ onBundleUpdate });
  await hosts.connect(a);
  const callbacks = mocks.startLive.mock.calls[0]![4];
  const choice = {
    installNow: vi.fn(async () => {}),
    installOnNextStart: vi.fn(async () => {}),
    installLater: vi.fn(async () => {}),
  };
  callbacks.onBundleUpdate(choice);
  expect(onBundleUpdate).toHaveBeenCalledExactlyOnceWith(a, choice);
  await hosts.forget(a.id);
  callbacks.onBundleUpdate(choice);
  expect(onBundleUpdate).toHaveBeenCalledOnce();
  hosts.close();
});

it('retains global providers across reconnects but not across signer changes or forgetting', async () => {
  const hosts = createHostRuntimes();
  const first = await hosts.connect(a);
  const second = await hosts.connect(a);
  expect(first.close).toHaveBeenCalledWith({ preserveHost: true });
  const changedSigner = { ...a, signer: { publicKey: 'new-signer', revision: 2 } };
  await hosts.connect(changedSigner);
  expect(second.close).toHaveBeenCalledWith({ preserveHost: false });
  await hosts.forget(a.id);
  expect(mocks.forgetModules).toHaveBeenCalledExactlyOnceWith(a.id);
  hosts.close();
});

it.each(['reject', 'timeout'] as const)(
  'forgets a paired host even when activity unenrollment fails with %s',
  async (failure) => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const beforeForget = vi.fn(() =>
        failure === 'reject' ? Promise.reject(new Error('unreachable')) : new Promise<void>(() => undefined),
      );
      const hosts = createHostRuntimes({ beforeForget });
      await hosts.connect(a);
      const stopPush = mocks.push.mock.results[0]!.value.stop;
      const session = trusted(a);
      mocks.session.mockImplementation((id) => (id === a.id ? session : undefined));
      const forgetting = hosts.forget(a.id);
      await vi.advanceTimersByTimeAsync(0);
      expect(stopPush).toHaveBeenCalled();
      expect(beforeForget).toHaveBeenCalledExactlyOnceWith(a.id);
      expect(stopPush.mock.invocationCallOrder[0]).toBeLessThan(beforeForget.mock.invocationCallOrder[0]!);
      if (failure === 'timeout') {
        expect(mocks.forget).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(2000);
      }
      await forgetting;
      expect(mocks.unregister).toHaveBeenCalledWith(session);
      expect(mocks.forget).toHaveBeenCalledWith(a.id);
      expect(hosts.snapshot()).toEqual([]);
      hosts.close();
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  },
);

it('clears outgoing host Activity loads on runtime replacement without touching sibling hosts or replacement loads', async () => {
  activityLoadsStore.setState(() => ({}));
  const hosts = createHostRuntimes({
    activity: setActivityLoad,
    clearActivity: clearHostActivityLoads,
  });
  await hosts.connect(a);
  await hosts.connect(b);
  const aFirstActivity = mocks.startLive.mock.calls[0]![3];
  const bActivity = mocks.startLive.mock.calls[1]![3];
  aFirstActivity('session:s1', { loading: true });
  bActivity('session:s2', { loading: true });
  expect(activityLoadsStore.state[`${a.id}:session:s1`]).toEqual({ loading: true });
  expect(activityLoadsStore.state[`${b.id}:session:s2`]).toEqual({ loading: true });

  // Replacing host A clears A's stale loads, leaves B intact, and ignores late callbacks from A's first runtime.
  await hosts.connect(a);
  expect(activityLoadsStore.state[`${a.id}:session:s1`]).toBeUndefined();
  expect(activityLoadsStore.state[`${b.id}:session:s2`]).toEqual({ loading: true });

  aFirstActivity('session:s1', { loading: true });
  expect(activityLoadsStore.state[`${a.id}:session:s1`]).toBeUndefined();

  const aSecondActivity = mocks.startLive.mock.calls[2]![3];
  aSecondActivity('catalog', { loading: true });
  expect(activityLoadsStore.state[`${a.id}:catalog`]).toEqual({ loading: true });

  hosts.close();
  expect(activityLoadsStore.state).toEqual({});
});

it('tracks httpReady, onFeedLost, feedStalled, canRequest truth table, and leaves polling Cloud unchanged', async () => {
  // canRequest truth table.
  expect(canRequest({ status: 'connected' })).toBe(true);
  expect(canRequest({ status: 'connecting', httpReady: true })).toBe(true);
  expect(canRequest({ status: 'connecting' })).toBe(false);
  expect(canRequest({ status: 'disconnected', httpReady: true })).toBe(false);
  expect(canRequest({ status: 'update_required', httpReady: true })).toBe(false);

  // Direct host: httpReady turns true once reconnect resolves, before first summaries; onFeedLost & onFeedStalled update state.
  let resolveReconnect!: (session: TrustedSession) => void;
  mocks.reconnect.mockImplementationOnce(
    () =>
      new Promise<TrustedSession>((resolve) => {
        resolveReconnect = resolve;
      }),
  );
  const hosts = createHostRuntimes();
  try {
    const connecting = hosts.connect(a);
    expect(hosts.snapshot()[0]).toMatchObject({ status: 'connecting' });
    expect(hosts.snapshot()[0]?.httpReady).toBeUndefined();
    expect(canRequest(hosts.snapshot()[0]!)).toBe(false);

    resolveReconnect(trusted(a));
    await connecting;
    expect(hosts.snapshot()[0]).toMatchObject({ status: 'connecting', httpReady: true });
    expect(canRequest(hosts.snapshot()[0]!)).toBe(true);

    const callbacks = mocks.startLive.mock.calls.at(-1)![4];
    callbacks.onFeedStalled();
    expect(hosts.snapshot()[0]).toMatchObject({ status: 'connecting', httpReady: true, feedStalled: true });

    callbacks.onSummariesLoaded();
    expect(hosts.snapshot()[0]).toMatchObject({ status: 'connected', httpReady: true });
    expect(hosts.snapshot()[0]?.feedStalled).toBeUndefined();

    callbacks.onFeedLost();
    expect(hosts.snapshot()[0]).toMatchObject({ status: 'connecting', httpReady: true });
    expect(hosts.snapshot()[0]?.feedStalled).toBeUndefined();

    callbacks.onFeedStalled();
    expect(hosts.snapshot()[0]?.feedStalled).toBe(true);
    callbacks.onUpdateRequired();
    expect(hosts.snapshot()[0]?.status).toBe('update_required');
    expect(hosts.snapshot()[0]?.feedStalled).toBeUndefined();

    // Live Cloud host: httpReady stays unset until onSummariesLoaded.
    const cloudLiveHost = {
      kind: 'cloud' as const,
      id: '44444444-4444-4444-8444-444444444444',
      origin: 'https://cloud.example.com',
      label: 'Cloud Live',
      person: { issuer: 'https://cloud.example.com', subject: 'person' },
      networkId: 'org-1',
      hosted: { apiPrefix: '/hosts/cloud' },
      computer: {
        hostId: `relay-${'C'.repeat(43)}`,
        generation: 1,
        protocolVersion: 1 as const,
        state: 'online' as const,
        grantEpoch: '1',
        publicKey: 'cloud-live',
      },
    };
    await hosts.connect(cloudLiveHost);
    const beforeSummary = hosts.snapshot().find(({ host }) => host.id === cloudLiveHost.id)!;
    expect(beforeSummary.status).toBe('connecting');
    expect(beforeSummary.httpReady).toBeUndefined();
    const cloudCallbacks = mocks.startLive.mock.calls.at(-1)![4];
    cloudCallbacks.onSummariesLoaded();
    expect(hosts.snapshot().find(({ host }) => host.id === cloudLiveHost.id)).toMatchObject({
      status: 'connected',
      httpReady: true,
    });

    // Polling Cloud host is unchanged (uses startCloud, no feedStalled).
    const pollingCloud = {
      kind: 'cloud' as const,
      id: '55555555-5555-4555-8555-555555555555',
      origin: 'https://cloud.example.com',
      label: 'Po Cloud',
      person: { issuer: 'https://cloud.example.com', subject: 'person' },
      networkId: 'org-1',
      hosted: { apiPrefix: '/hosts/cloud' },
    };
    mocks.startCloud.mockImplementationOnce(runtime);
    await hosts.connect(pollingCloud);
    const polled = hosts.snapshot().find(({ host }) => host.id === pollingCloud.id)!;
    expect(polled.status).toBe('connecting');
    expect(polled.feedStalled).toBeUndefined();
    mocks.startCloud.mock.calls.at(-1)![1].onSummariesLoaded();
    expect(hosts.snapshot().find(({ host }) => host.id === pollingCloud.id)?.status).toBe('connected');
  } finally {
    hosts.close();
  }
});

it('bounds a hung handshake to 60 seconds per host while keeping other hosts usable and ignoring stale completions', async () => {
  vi.useFakeTimers();
  const hosts = createHostRuntimes();
  try {
    // Dev connects and stays usable throughout.
    await hosts.connect(b);
    mocks.startLive.mock.calls.at(-1)![4].onSummariesLoaded();
    expect(hosts.snapshot().find(({ host }) => host.id === b.id)?.status).toBe('connected');

    // Staging hangs during reconnect() without honoring AbortSignal.
    let resolveHung: ((session: unknown) => void) | undefined;
    mocks.reconnect.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveHung = resolve;
        }),
    );
    const stagingAttempt = hosts.connect(a);
    stagingAttempt.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(0);

    const stagingRuntime = mocks.startLive.mock.results.at(-1)!.value as { close: ReturnType<typeof vi.fn> };
    expect(hosts.snapshot().find(({ host }) => host.id === a.id)?.status).toBe('connecting');

    await vi.advanceTimersByTimeAsync(59_999);
    expect(hosts.snapshot().find(({ host }) => host.id === a.id)?.status).toBe('connecting');

    await vi.advanceTimersByTimeAsync(1);
    const afterBudget = hosts.snapshot().find(({ host }) => host.id === a.id);
    expect(afterBudget?.status).toBe('disconnected');
    expect(afterBudget?.error).toBeTruthy();
    // Cached sessions survive because close preserves host snapshots.
    expect(stagingRuntime.close).toHaveBeenCalledWith({ preserveHost: true });
    // Dev remains completely isolated and connected.
    expect(hosts.snapshot().find(({ host }) => host.id === b.id)?.status).toBe('connected');

    // A stale completion arriving after the 60s budget must be ignored.
    resolveHung?.(trusted(a));
    await vi.advanceTimersByTimeAsync(0);
    expect(hosts.snapshot().find(({ host }) => host.id === a.id)?.status).toBe('disconnected');
    expect(mocks.push).not.toHaveBeenCalledWith(expect.objectContaining({ hostId: a.id }), expect.anything(), a.id);

    // Explicit Retry starts a fresh budget and reconnects cleanly once Staging recovers.
    const reconnectCallsBeforeRetry = mocks.reconnect.mock.calls.length;
    hosts.retryDisconnectedComputers();
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.reconnect.mock.calls.length).toBe(reconnectCallsBeforeRetry + 1);
    mocks.startLive.mock.calls.at(-1)![4].onSummariesLoaded();
    expect(hosts.snapshot().find(({ host }) => host.id === a.id)?.status).toBe('connected');
  } finally {
    hosts.close();
    vi.useRealTimers();
  }
});

it('expires the 60-second connect timeout after a background resume, counting only foreground time', async () => {
  vi.useFakeTimers();
  const listeners = new Set<(state?: string) => void>();
  const source = {
    currentState: 'active',
    addEventListener: vi.fn((_type: string, listener: (state?: string) => void) => {
      listeners.add(listener);
      return { remove: () => void listeners.delete(listener) };
    }),
  };
  const appState = (state: string) => {
    source.currentState = state;
    for (const listener of Array.from(listeners)) listener(state);
  };
  const lifecycle = createAppLifecycle(source);
  const hosts = createHostRuntimes({ lifecycle });
  const state = (id: string) => hosts.snapshot().find(({ host }) => host.id === id);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  try {
    mocks.reconnect.mockImplementation(() => new Promise(() => undefined));
    hosts.connect(a).catch(() => undefined);
    hosts.connect(b).catch(() => undefined);
    await vi.advanceTimersByTimeAsync(20_000);
    // Both hosts and their runtimes hear one native listener.
    expect(source.addEventListener).toHaveBeenCalledOnce();
    expect(mocks.startLive.mock.calls.every((call) => call[4].lifecycle === lifecycle)).toBe(true);

    appState('background');
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(state(a.id)?.status).toBe('connecting');
    appState('active');
    await vi.advanceTimersByTimeAsync(0);
    expect(state(a.id)).toMatchObject({ status: 'connecting', error: undefined });

    // An internal reconnect continues the same wait rather than starting another.
    await vi.advanceTimersByTimeAsync(10_000);
    (mocks.startLive.mock.calls.find((call) => call[1] === a)![2] as () => void)();
    await vi.advanceTimersByTimeAsync(29_999);
    expect(state(a.id)?.status).toBe('connecting');
    await vi.advanceTimersByTimeAsync(1);
    expect(state(a.id)?.status).toBe('disconnected');
    expect(state(a.id)?.error).toBeTruthy();
    expect(state(b.id)?.status).toBe('disconnected');
    expect(listeners.size).toBe(0);
  } finally {
    warn.mockRestore();
    hosts.close();
    vi.useRealTimers();
  }
});

it('does not reset the 60-second foreground budget across repeated internal reconnects', async () => {
  vi.useFakeTimers();
  const hosts = createHostRuntimes();
  try {
    await hosts.connect(a);
    const firstOnReconnect = mocks.startLive.mock.calls.at(-1)![2] as () => void;

    // Simulate internal liveRuntime reconnects at 15s, 30s, 45s without ever loading summaries.
    await vi.advanceTimersByTimeAsync(15_000);
    firstOnReconnect();
    await vi.advanceTimersByTimeAsync(0);
    expect(hosts.snapshot().find(({ host }) => host.id === a.id)?.status).toBe('connecting');

    const secondOnReconnect = mocks.startLive.mock.calls.at(-1)![2] as () => void;
    await vi.advanceTimersByTimeAsync(15_000);
    secondOnReconnect();
    await vi.advanceTimersByTimeAsync(0);
    expect(hosts.snapshot().find(({ host }) => host.id === a.id)?.status).toBe('connecting');

    const thirdOnReconnect = mocks.startLive.mock.calls.at(-1)![2] as () => void;
    await vi.advanceTimersByTimeAsync(15_000);
    thirdOnReconnect();
    await vi.advanceTimersByTimeAsync(0);
    expect(hosts.snapshot().find(({ host }) => host.id === a.id)?.status).toBe('connecting');

    // At 60s total from the initial connect, the foreground budget expires despite internal retries.
    await vi.advanceTimersByTimeAsync(15_000);
    const timedOut = hosts.snapshot().find(({ host }) => host.id === a.id);
    expect(timedOut?.status).toBe('disconnected');
    expect(timedOut?.error).toBeTruthy();

    // No further internal reconnects fire after budget expiry.
    const callsAfterExpiry = mocks.reconnect.mock.calls.length;
    const fourthOnReconnect = mocks.startLive.mock.calls.at(-1)![2] as () => void;
    fourthOnReconnect();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(mocks.reconnect.mock.calls.length).toBe(callsAfterExpiry);
  } finally {
    hosts.close();
    vi.useRealTimers();
  }
});
it('bounds a hung relay transport setup without adding a second retry loop and preserves admissionLost without borrowing Cloud status', async () => {
  vi.useFakeTimers();
  const hosts = createHostRuntimes();
  try {
    const relayHost = {
      ...a,
      relayRoute: 'route-1',
    };
    const closedAtLimit = '2026-12-14T06:00:00.000Z';
    const listedWithExpiry = {
      kind: 'cloud' as const,
      id: '66666666-6666-4666-8666-666666666666',
      origin: 'https://cloud.example.com',
      label: 'A Cloud',
      person: { issuer: 'https://cloud.example.com', subject: 'person' },
      networkId: 'org-1',
      hosted: { apiPrefix: '/hosts/cloud' },
      computer: {
        hostId: 'relay-a',
        generation: 1,
        protocolVersion: 1 as const,
        state: 'online' as const,
        grantEpoch: '1',
        publicKey: a.signer.publicKey,
      },
      closedAtLimit,
    };
    await hosts.connect(listedWithExpiry);
    mocks.capability.mockImplementationOnce(() => new Promise<string>(() => undefined));
    const hungRelay = hosts.connect(relayHost);
    hungRelay.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(hosts.snapshot().find(({ host }) => host.id === relayHost.id)?.status).toBe('connecting');

    // After 60s, the hung relay transport setup times out to disconnected without borrowing the Cloud time limit and no extra retry loop.
    await vi.advanceTimersByTimeAsync(60_000);
    const timedOut = hosts.snapshot().find(({ host }) => host.id === relayHost.id);
    expect(timedOut?.status).toBe('disconnected');
    expect(timedOut?.closedAtLimit).toBeUndefined();
    expect(mocks.capability).toHaveBeenCalledTimes(1);

    // Advance another 60s to verify no background relay retry loop was started.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mocks.capability).toHaveBeenCalledTimes(1);

    // Authentication failure (device_sign_in) still sets admissionLost and is preserved on subsequent connect timeout.
    const signInError = Object.assign(new Error('Sign in again.'), { code: 'device_sign_in' });
    mocks.reconnect.mockRejectedValueOnce(signInError);
    await expect(hosts.connect(b)).rejects.toThrow('Sign in again.');
    expect(hosts.snapshot().find(({ host }) => host.id === b.id)?.admissionLost).toBe(true);

    mocks.reconnect.mockImplementationOnce(() => new Promise(() => undefined));
    const reattempt = hosts.connect(b);
    reattempt.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(60_000);
    const bAfterTimeout = hosts.snapshot().find(({ host }) => host.id === b.id);
    expect(bAfterTimeout?.status).toBe('disconnected');
    expect(bAfterTimeout?.admissionLost).toBe(true);
  } finally {
    hosts.close();
    vi.useRealTimers();
  }
});
