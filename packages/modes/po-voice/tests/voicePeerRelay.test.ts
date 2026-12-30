import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { PO_CLIENT_METADATA_HEADER, encodePoClientMetadata } from '@agimon-ai/po-core/clientMetadata';
import type { PoApiHandler } from '@agimon-ai/po-core/packageApi';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { peerRequestHeaders, sessionPeerConfigPath, type SessionPeer } from '@agimon-ai/po-network';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  checkColdPairedVoiceTarget,
  warmPairedVoiceTarget,
  discoverPairedVoiceTargets,
  discoverPairedVoiceRound,
  registerVoicePeerBroker,
  registerVoicePeerOwnership,
  sendPairedVoiceOwnershipCommand,
  createVoicePeerRelayApi,
  createVoicePeerRelayState,
} from '../src/services/voicePeerRelay';
import { voiceReceiptDigest } from '../src/services/voiceReceiptDigest';
import {
  VOICE_OWNERSHIP_PROTOCOL_VERSION,
  type VoiceOwnershipAcknowledgement,
  type VoiceOwnershipCommand,
} from '../src/types/voiceOwnership';
import { peerReplay, readTestPeerConfig } from './peerReplay';

const platform = createNodePlatform();
const testPath = platform.path;
const testPeerRuntime = { hostCrypto: platform.hostCrypto, readPeerConfig: readTestPeerConfig(testPath) };

const origin = encodePoClientMetadata({
  version: 1,
  deviceId: 'device-a',
  instanceId: 'tab-a',
  clientKind: 'web',
  deviceName: 'Laptop',
  nameUpdatedAt: 0,
});
const relay = createVoicePeerRelayState(testPath, peerReplay(), testPeerRuntime);
const voicePeerRelayApi = createVoicePeerRelayApi(relay);

const directories: string[] = [];
const peer: SessionPeer = {
  hostId: 'remote-host',
  url: 'https://remote.example.test/',
  secret: 'peer-secret-with-at-least-thirty-two-characters',
  allowedSessionIds: [],
  allowedVoiceSessionIds: ['voice-session'],
};

function home(peers: SessionPeer[] = [peer], hostId = 'local-host'): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-voice-peer-'));
  directories.push(directory);
  const file = sessionPeerConfigPath(testPath, directory);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify({ version: 1, hostId, peers }), { mode: 0o600 });
  return directory;
}

const registration = {
  registrationId: 'registration',
  registrationGeneration: 1,
  verifiedPrincipal: JSON.stringify(['member', 'issuer', 'subject', 'org', 1]),
  originHostId: 'local-host',
  logicalDeviceId: 'device-a',
  instanceId: 'tab-a',
  hubConnectionId: 'hub',
  mediaConnectionId: 'connection',
};

const { verifiedPrincipal } = registration;

function registered(api: PoApiHandler) {
  return {
    fetch: (request: Request) => api.fetch(request, undefined, { resolveMediaRegistration: () => registration }),
    close: () => api.close(),
  };
}

function relayBody(pathname = '/client/connect'): string {
  return JSON.stringify({
    operation: 'open-media-session',
    registration: { ...registration, originHostId: 'remote-host' },
    targetSessionId: 'voice-session',
    method: 'POST',
    path: pathname,
    headers: [
      ['content-type', 'application/json'],
      [PO_CLIENT_METADATA_HEADER, origin],
    ],
    body: Buffer.from(JSON.stringify({ connectionId: 'connection' })).toString('base64'),
  });
}

const target = 'peer/remote-host/voice-session';
const callerHeaders = {
  [PO_CLIENT_METADATA_HEADER]: origin,
  'x-po-api-caller-locality': 'local',
  'x-po-api-caller-step-up': 'not-required',
  'content-type': 'application/json',
};
function bindRequest(connectionId: string, renewBinding?: string) {
  return new Request('http://po.local/relay-binding', {
    method: 'POST',
    headers: callerHeaders,
    body: JSON.stringify({ connectionId, target, renewBinding }),
  });
}
function relayRequest(binding: string, body = relayBody()) {
  return new Request('http://po.local/relay?binding=' + binding, { method: 'POST', headers: callerHeaders, body });
}
function destinationApi(state = createVoicePeerRelayState(testPath, peerReplay(), testPeerRuntime)) {
  const remoteHome = home([{ ...peer, hostId: 'local-host' }], 'remote-host');
  const destination = createVoicePeerRelayApi(state).start({
    scope: 'host',
    homeDirectory: remoteHome,
    onNotice: () => undefined,
  });
  const broker = vi.fn((request: Request, _member?: unknown, access?: Parameters<PoApiHandler['fetch']>[2]) => {
    const metadata = {
      version: 1 as const,
      deviceId: 'device-a',
      instanceId: 'tab-a',
      clientKind: 'web' as const,
      deviceName: 'Laptop',
      nameUpdatedAt: 0,
    };
    const issued = access?.resolveMediaRegistration?.(metadata)?.mediaConnectionId;
    return new URL(request.url).pathname === '/client/connect'
      ? Response.json({ mediaConnectionId: issued })
      : new Response(null, { status: 204 });
  });
  registerVoicePeerBroker(state, 'voice-session', { fetch: broker, close() {} });
  const send = vi.fn((url: URL, init: RequestInit) =>
    destination.fetch(new Request('http://peer/' + url.pathname.split('/').pop(), init)),
  );
  vi.stubGlobal('fetch', send);
  return { state, destination, broker, send, remoteHome };
}

async function openPaired() {
  const sourceHome = home();
  const source = createVoicePeerRelayState(testPath, peerReplay(), testPeerRuntime);
  const api = createVoicePeerRelayApi(source).start({
    scope: 'host',
    homeDirectory: sourceHome,
    onNotice: () => undefined,
  });
  const resolveMediaRegistration = vi.fn((_client: unknown, rotate?: boolean) => {
    if (rotate) throw new Error('Unexpected caller rotation');
    return registration;
  });
  const send = (request: Request) => Promise.resolve(api.fetch(request, undefined, { resolveMediaRegistration }));
  const remote = destinationApi();
  registerVoicePeerOwnership(remote.state, {
    discover: () => [],
    registration: () => ({
      version: VOICE_OWNERSHIP_PROTOCOL_VERSION,
      leaseId: 'lease',
      revision: 1,
      label: 'Remote',
      eligible: true,
      active: false,
    }),
    async command() {
      throw new Error('unexpected command');
    },
  });
  expect(await checkColdPairedVoiceTarget(source, target, verifiedPrincipal)).toBe(true);
  expect(await discoverPairedVoiceRound(source, undefined, verifiedPrincipal)).toMatchObject({
    coldTargets: [target],
    targets: [],
  });
  const { binding } = (await (await send(bindRequest('nonce'))).json()) as { binding: string };
  const open = JSON.stringify({
    ...JSON.parse(relayBody()),
    body: Buffer.from(JSON.stringify({ connectionId: 'nonce' })).toString('base64'),
  });
  const result = (await (await send(relayRequest(binding, open))).json()) as {
    relayBinding: { connectionId: string; id: string };
  };
  expect(result.relayBinding.id).toBe(binding);
  expect(JSON.stringify(result)).not.toMatch(/mediaSession|destinationBinding|warmRegistration/);
  expect(warmPairedVoiceTarget(source, target, registration)?.deviceId).toBe('device-a');
  const connectionId = result.relayBinding.connectionId;
  function media(path: string, method: 'POST' | 'GET' = 'POST', handle = binding) {
    const query = method === 'GET' || path === '/client/audio' ? '?connectionId=' + connectionId : '';
    const body = JSON.stringify({
      ...JSON.parse(relayBody()),
      path: path + query,
      method,
      body: method === 'GET' ? '' : Buffer.from(JSON.stringify({ connectionId })).toString('base64'),
    });
    return send(relayRequest(handle, body));
  }
  return {
    remote,
    source,
    sourceHome,
    send,
    binding,
    connectionId,
    media,
    close() {
      api.close();
      remote.destination.close();
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

describe('paired Voice relay', () => {
  it('fails closed without the host replay service', async () => {
    const api = createVoicePeerRelayApi(createVoicePeerRelayState(testPath, undefined, testPeerRuntime)).start({
      scope: 'host',
      homeDirectory: home(),
      onNotice: () => undefined,
    });
    const body = relayBody();
    try {
      const response = await api.fetch(
        new Request('http://po.local/peer', {
          method: 'POST',
          body,
          headers: peerRequestHeaders('remote-host', peer, 'POST', '/peer', body, undefined, platform.hostCrypto),
        }),
      );
      expect(response.status).toBe(401);
    } finally {
      api.close();
    }
  });

  it('rejects bootstrap crossing withdrawal and restoration during replay admission', async () => {
    const directory = home();
    const file = sessionPeerConfigPath(testPath, directory);
    const previous = fs.readFileSync(file, 'utf8');
    const replay = peerReplay()();
    const state = createVoicePeerRelayState(testPath, () => replay, testPeerRuntime);
    const broker = vi.fn(async () => Response.json({}));
    registerVoicePeerBroker(state, 'voice-session', { fetch: broker, close() {} });
    const api = createVoicePeerRelayApi(state).start({ scope: 'host', homeDirectory: directory, onNotice() {} });
    vi.spyOn(replay, 'admitResult').mockImplementationOnce(async () => {
      fs.writeFileSync(file, JSON.stringify({ version: 1, hostId: 'local-host', peers: [] }));
      state.authority.observePeerConfig();
      fs.writeFileSync(file, previous);
      state.authority.observePeerConfig();
      return 'accepted';
    });
    const body = relayBody();
    try {
      const response = await api.fetch(
        new Request('http://po.local/peer', {
          method: 'POST',
          body,
          headers: peerRequestHeaders('remote-host', peer, 'POST', '/peer', body, undefined, platform.hostCrypto),
        }),
      );
      expect(response.status).toBe(403);
      expect(broker).not.toHaveBeenCalled();
      expect(state.authority.grants.size).toBe(0);
    } finally {
      api.close();
    }
  });

  it('fences a connection revoked before its bootstrap response is returned', async () => {
    const remote = destinationApi();
    remote.broker.mockImplementationOnce(() => {
      remote.state.authority.retire('voice-session');
      return Response.json({ mediaConnectionId: 'stale' });
    });
    const body = JSON.stringify({ ...JSON.parse(relayBody()), registration });
    try {
      const response = await remote.destination.fetch(
        new Request('http://po.local/peer', {
          method: 'POST',
          body,
          headers: peerRequestHeaders('local-host', peer, 'POST', '/peer', body, undefined, platform.hostCrypto),
        }),
      );
      expect(response.status).toBe(403);
      expect(remote.state.authority.sessions.size).toBe(0);
      expect(remote.broker.mock.calls.map(([request]) => new URL(request.url).pathname)).toEqual([
        '/client/connect',
        '/client/disconnect',
      ]);
    } finally {
      remote.destination.close();
    }
  });

  it('preserves retryable replay capacity errors', async () => {
    const api = createVoicePeerRelayApi(
      createVoicePeerRelayState(
        testPath,
        () => ({
          async admit() {
            return false;
          },
          async admitResult() {
            return 'capacity_exceeded';
          },
        }),
        testPeerRuntime,
      ),
    ).start({
      scope: 'host',
      homeDirectory: home(),
      onNotice: () => undefined,
    });
    const body = relayBody();
    try {
      const response = await api.fetch(
        new Request('http://po.local/peer', {
          method: 'POST',
          body,
          headers: peerRequestHeaders('remote-host', peer, 'POST', '/peer', body, undefined, platform.hostCrypto),
        }),
      );
      expect(response.status).toBe(503);
      expect(response.headers.get('Retry-After')).toBe('1');
    } finally {
      api.close();
    }
  });

  it.each([true, false])(
    'cancels an oversized relay read without waiting on the sender, declared=%s',
    async (declared) => {
      const api = createVoicePeerRelayApi(createVoicePeerRelayState(testPath, undefined, testPeerRuntime)).start({
        scope: 'host',
        homeDirectory: home(),
        onNotice: () => undefined,
      });
      const cancel = vi.fn(() => new Promise<void>(() => {}));
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          if (!declared) controller.enqueue(new Uint8Array(128 * 1024 + 1));
        },
        cancel,
      });
      const init = { method: 'POST', body, duplex: 'half' as const, headers: new Headers() };
      if (declared) init.headers.set('content-length', String(128 * 1024 + 1));
      try {
        const response = await api.fetch(new Request('http://po.local/peer', init));
        expect(response.status).toBe(413);
        expect(cancel).toHaveBeenCalledOnce();
        expect(body.locked).toBe(false);
      } finally {
        api.close();
      }
    },
  );

  it('isolates duplicate session ids and bindings between hub-owned relay states', async () => {
    const left = createVoicePeerRelayState(testPath, undefined, testPeerRuntime);
    const right = createVoicePeerRelayState(testPath, peerReplay(), testPeerRuntime);
    const leftHome = home();
    const rightHome = home();
    const leftBroker = { fetch: vi.fn(async () => Response.json({ hub: 'left' })), close: () => undefined };
    const rightBroker = { fetch: vi.fn(async () => Response.json({ hub: 'right' })), close: () => undefined };
    const releaseLeft = registerVoicePeerBroker(left, 'voice-session', leftBroker);
    const releaseRight = registerVoicePeerBroker(right, 'voice-session', rightBroker);
    const leftApi = createVoicePeerRelayApi(left).start({
      scope: 'host',
      homeDirectory: leftHome,
      onNotice: () => undefined,
    });
    const rightApi = registered(
      createVoicePeerRelayApi(right).start({
        scope: 'host',
        homeDirectory: rightHome,
        onNotice: () => undefined,
      }),
    );
    const headers = {
      [PO_CLIENT_METADATA_HEADER]: origin,
      'x-po-api-caller-locality': 'local',
      'x-po-api-caller-step-up': 'not-required',
      'content-type': 'application/json',
    };
    const bindingResponse = await rightApi.fetch(
      new Request('http://po.local/relay-binding', {
        method: 'POST',
        headers,
        body: JSON.stringify({ target: 'peer/remote-host/voice-session', connectionId: 'connection' }),
      }),
    );
    expect(bindingResponse.status).toBe(200);
    const { binding } = (await bindingResponse.json()) as { binding: string };
    leftApi.close();
    releaseLeft();
    expect(right.bindings.has(binding)).toBe(true);
    const body = relayBody();
    const response = await rightApi.fetch(
      new Request('http://po.local/peer', {
        method: 'POST',
        body,
        headers: peerRequestHeaders('remote-host', peer, 'POST', '/peer', body, undefined, platform.hostCrypto),
      }),
    );
    expect(response.status).toBe(200);
    expect(rightBroker.fetch).toHaveBeenCalledOnce();
    expect(leftBroker.fetch).not.toHaveBeenCalled();
    expect(left.brokers.size).toBe(0);
    releaseRight();
    rightApi.close();
  });

  it('admits only HMAC-authenticated, explicitly granted client media routes', async () => {
    const directory = home();
    const fetch = vi.fn(async (request: Request) =>
      Response.json(
        { path: new URL(request.url).pathname },
        {
          headers: {
            'x-po-playback-state': 'sealed',
            'x-po-voice-event': '1',
            'x-private': 'discarded',
          },
        },
      ),
    );
    const broker = { fetch, close: () => undefined };
    const unregister = registerVoicePeerBroker(relay, 'voice-session', broker);
    expect(() => registerVoicePeerBroker(relay, 'voice-session', broker)).toThrow('already registered');
    const api = voicePeerRelayApi.start({ scope: 'host', homeDirectory: directory, onNotice: () => undefined });
    const body = relayBody();
    const request = new Request('http://po.local/peer', {
      method: 'POST',
      headers: peerRequestHeaders('remote-host', peer, 'POST', '/peer', body, undefined, platform.hostCrypto),
      body,
    });

    const response = await api.fetch(request);
    expect(response.status).toBe(200);
    const { response: envelope } = (await response.json()) as {
      response: { status: number; headers: Array<[string, string]>; body: string };
    };
    expect(envelope.status).toBe(200);
    expect(envelope.headers).toContainEqual(['x-po-playback-state', 'sealed']);
    expect(envelope.headers).toContainEqual(['x-po-voice-event', '1']);
    expect(envelope.headers.some(([name]) => name === 'x-private')).toBe(false);
    expect(JSON.parse(Buffer.from(envelope.body, 'base64').toString('utf8'))).toEqual({ path: '/client/connect' });
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch.mock.calls[0]![0].headers.get(PO_CLIENT_METADATA_HEADER)).toBe(origin);
    expect(fetch.mock.calls[0]![0].headers.has('x-po-api-caller-locality')).toBe(false);

    const ambiguous = JSON.stringify({
      ...JSON.parse(relayBody()),
      headers: [
        [PO_CLIENT_METADATA_HEADER, origin],
        [PO_CLIENT_METADATA_HEADER.toUpperCase(), origin],
      ],
    });
    expect(
      (
        await api.fetch(
          new Request('http://po.local/peer', {
            method: 'POST',
            headers: peerRequestHeaders(
              'remote-host',
              peer,
              'POST',
              '/peer',
              ambiguous,
              undefined,
              platform.hostCrypto,
            ),
            body: ambiguous,
          }),
        )
      ).status,
    ).toBe(400);
    expect(fetch).toHaveBeenCalledOnce();

    const replay = await api.fetch(
      new Request('http://po.local/peer', {
        method: 'POST',
        headers: request.headers,
        body,
      }),
    );
    expect(replay.status).toBe(401);
    expect(fetch).toHaveBeenCalledOnce();

    const privileged = relayBody('/host/ownership/sync');
    expect(
      (
        await api.fetch(
          new Request('http://po.local/peer', {
            method: 'POST',
            headers: peerRequestHeaders(
              'remote-host',
              peer,
              'POST',
              '/peer',
              privileged,
              undefined,
              platform.hostCrypto,
            ),
            body: privileged,
          }),
        )
      ).status,
    ).toBe(400);
    unregister();
    unregister();
    api.close();
  });

  it('scopes signed broker registrations to the granting peer and rejects cross-host claims', async () => {
    const state = createVoicePeerRelayState(testPath, peerReplay(), testPeerRuntime);
    const other = { ...peer, hostId: 'other-host', secret: peer.secret + '-other' };
    const api = createVoicePeerRelayApi(state).start({
      scope: 'host',
      homeDirectory: home([peer, other]),
      onNotice: () => undefined,
    });
    const identities: string[] = [];
    registerVoicePeerBroker(state, 'voice-session', {
      fetch(request, _member, access) {
        expect(request.headers.has('x-po-voice-actor')).toBe(false);
        const resolved = access?.resolveMediaRegistration?.({
          version: 1,
          deviceId: 'device-a',
          instanceId: 'tab-a',
          clientKind: 'web',
          deviceName: 'Laptop',
          nameUpdatedAt: 0,
        });
        expect(resolved).toBeDefined();
        identities.push(resolved!.verifiedPrincipal);
        return Response.json({});
      },
      close: () => undefined,
    });
    const send = (sender: SessionPeer, originHostId: string) => {
      const envelope = JSON.parse(relayBody());
      envelope.headers.push(['x-po-voice-actor', 'forged']);
      envelope.registration.originHostId = originHostId;
      const body = JSON.stringify(envelope);
      return api.fetch(
        new Request('http://po.local/peer', {
          method: 'POST',
          body,
          headers: peerRequestHeaders(sender.hostId, sender, 'POST', '/peer', body, undefined, platform.hostCrypto),
        }),
      );
    };
    expect((await send(other, peer.hostId)).status).toBe(403);
    expect((await send(peer, peer.hostId)).status).toBe(200);
    expect((await send(other, other.hostId)).status).toBe(200);
    expect(new Set(identities).size).toBe(2);
    expect(identities).not.toContain(verifiedPrincipal);
    api.close();
  });

  it('requires trusted caller identity and binds opaque handles to the controller and granted target', async () => {
    const directory = home();
    const api = registered(
      voicePeerRelayApi.start({ scope: 'host', homeDirectory: directory, onNotice: () => undefined }),
    );
    const body = relayBody();
    expect(
      (
        await api.fetch(
          new Request('http://po.local/relay-binding', {
            method: 'POST',
            body: JSON.stringify({ target: 'peer/remote-host/voice-session', connectionId: 'connection' }),
          }),
        )
      ).status,
    ).toBe(401);

    const headers = new Headers({
      [PO_CLIENT_METADATA_HEADER]: origin,
      'x-po-api-caller-locality': 'local',
      'x-po-api-caller-step-up': 'not-required',
      'content-type': 'application/json',
    });
    expect(
      (
        await api.fetch(
          new Request('http://po.local/relay-binding', {
            method: 'POST',
            headers,
            body: JSON.stringify({ target: 'peer/remote-host/not-granted', connectionId: 'connection' }),
          }),
        )
      ).status,
    ).toBe(403);

    const issued = await api.fetch(
      new Request('http://po.local/relay-binding', {
        method: 'POST',
        headers,
        body: JSON.stringify({ target: 'peer/remote-host/voice-session', connectionId: 'connection' }),
      }),
    );
    expect(issued.status).toBe(200);
    const binding = ((await issued.json()) as { binding: string }).binding;
    const otherDevice = new Headers({
      [PO_CLIENT_METADATA_HEADER]: origin,
      'x-po-api-caller-locality': 'remote',
      'x-po-api-caller-device-id': 'other-device',
      'x-po-api-caller-step-up': 'verified',
    });
    expect(
      (
        await api.fetch(
          new Request(`http://po.local/relay?binding=${binding}`, { method: 'POST', headers: otherDevice, body }),
        )
      ).status,
    ).toBe(403);
    const otherInstance = new Headers(headers);
    otherInstance.set(
      PO_CLIENT_METADATA_HEADER,
      encodePoClientMetadata({
        version: 1,
        deviceId: 'device-a',
        instanceId: 'tab-b',
        clientKind: 'web',
        deviceName: 'Laptop',
        nameUpdatedAt: 0,
      }),
    );
    expect(
      (
        await api.fetch(
          new Request(`http://po.local/relay?binding=${binding}`, { method: 'POST', headers: otherInstance, body }),
        )
      ).status,
    ).toBe(403);
    const mismatched = relayBody().replace(
      Buffer.from(JSON.stringify({ connectionId: 'connection' })).toString('base64'),
      Buffer.from(JSON.stringify({ connectionId: 'other' })).toString('base64'),
    );
    expect(
      (
        await api.fetch(
          new Request(`http://po.local/relay?binding=${binding}`, { method: 'POST', headers, body: mismatched }),
        )
      ).status,
    ).toBe(400);

    const { destination } = destinationApi();
    const promoted = await api.fetch(relayRequest(binding));
    expect(promoted.status).toBe(200);
    const { relayBinding } = (await promoted.json()) as { relayBinding: { connectionId: string; id: string } };
    expect(relayBinding.id).toBe(binding);
    const connectionId = relayBinding.connectionId;
    expect(connectionId).not.toBe('connection');
    const getBody = JSON.stringify({
      targetSessionId: 'voice-session',
      method: 'GET',
      path: '/client/events?connectionId=' + connectionId,
      headers: [[PO_CLIENT_METADATA_HEADER, origin]],
      body: '',
    });
    expect(
      (
        await api.fetch(
          new Request(`http://po.local/relay?binding=${binding}`, { method: 'POST', headers, body: getBody }),
        )
      ).status,
    ).toBe(200);
    const realtimeBody = (activationId: string) =>
      JSON.stringify({
        targetSessionId: 'voice-session',
        method: 'POST',
        path: '/client/realtime/state',
        headers: [
          ['content-type', 'application/json'],
          [PO_CLIENT_METADATA_HEADER, origin],
        ],
        body: Buffer.from(JSON.stringify({ connectionId, activationId })).toString('base64'),
      });
    expect(
      (
        await api.fetch(
          new Request(`http://po.local/relay?binding=${binding}`, {
            method: 'POST',
            headers,
            body: realtimeBody('activation-a'),
          }),
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await api.fetch(
          new Request(`http://po.local/relay?binding=${binding}`, {
            method: 'POST',
            headers,
            body: realtimeBody('activation-b'),
          }),
        )
      ).status,
    ).toBe(403);

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('peer offline');
      }),
    );
    expect(
      (
        await api.fetch(
          new Request(`http://po.local/relay?binding=${binding}`, { method: 'POST', headers, body: getBody }),
        )
      ).status,
    ).toBe(503);

    expect(
      (await api.fetch(new Request('http://po.local/relay-binding', { method: 'POST', headers, body: '{invalid' })))
        .status,
    ).toBe(400);

    const clock = vi.spyOn(Date, 'now').mockReturnValue(Number.MAX_SAFE_INTEGER);
    expect(
      (
        await api.fetch(
          new Request(`http://po.local/relay?binding=${binding}`, { method: 'POST', headers, body: getBody }),
        )
      ).status,
    ).toBe(403);
    clock.mockRestore();
    destination.close();
    api.close();
  });

  it('rejects unstamped, cross-principal and rejoined callers and fences an outstanding peer response', async () => {
    const api = voicePeerRelayApi.start({ scope: 'host', homeDirectory: home(), onNotice: () => undefined });
    const headers = {
      [PO_CLIENT_METADATA_HEADER]: origin,
      'x-po-api-caller-locality': 'local',
      'x-po-api-caller-step-up': 'not-required',
      'x-po-hub-media-registration': encodeURIComponent(JSON.stringify(registration)),
    };
    const issue = () =>
      new Request('http://po.local/relay-binding', {
        method: 'POST',
        headers,
        body: JSON.stringify({ target: 'peer/remote-host/voice-session', connectionId: 'connection' }),
      });
    expect((await api.fetch(issue())).status).toBe(401);
    let active = registration;
    const access = { resolveMediaRegistration: () => active };
    const issued = await api.fetch(issue(), undefined, access);
    const { binding } = (await issued.json()) as { binding: string };
    const send = () =>
      api.fetch(
        new Request('http://po.local/relay?binding=' + binding, { method: 'POST', headers, body: relayBody() }),
        undefined,
        access,
      );
    const remote = vi.fn(async (_url: URL, _init: { body: string }) => {
      active = { ...registration, registrationGeneration: 2 };
      return Response.json({ status: 200, body: 'private', headers: [] });
    });
    vi.stubGlobal('fetch', remote);
    for (const principal of [
      ['member', 'issuer', 'other', 'org', 1],
      ['member', 'issuer', 'subject', 'org', 2],
    ]) {
      active = { ...registration, verifiedPrincipal: JSON.stringify(principal) };
      expect((await send()).status).toBe(403);
    }
    active = { ...registration, originHostId: 'other-host' };
    expect((await send()).status).toBe(403);
    expect(remote).not.toHaveBeenCalled();
    active = registration;
    const result = await send();
    expect(result.status).toBe(403);
    expect(await result.text()).not.toContain('private');
    expect(remote).toHaveBeenCalledOnce();
    const sent = JSON.parse(String(remote.mock.calls[0][1].body));
    expect(sent.registration.originHostId).toBe('local-host');
    expect(sent.registration.verifiedPrincipal).not.toBe(registration.verifiedPrincipal);
    api.close();
  });

  it('bounds opaque media bindings and prunes the oldest handle', async () => {
    const directory = home();
    const api = registered(
      voicePeerRelayApi.start({ scope: 'host', homeDirectory: directory, onNotice: () => undefined }),
    );
    const headers = new Headers({
      [PO_CLIENT_METADATA_HEADER]: origin,
      'x-po-api-caller-locality': 'local',
      'x-po-api-caller-step-up': 'not-required',
      'content-type': 'application/json',
    });
    const issued: string[] = [];
    for (let index = 0; index < 513; index += 1) {
      const response = await api.fetch(
        new Request('http://po.local/relay-binding', {
          method: 'POST',
          headers,
          body: JSON.stringify({
            target: 'peer/remote-host/voice-session',
            connectionId: `connection-${String(index)}`,
          }),
        }),
      );
      issued.push(((await response.json()) as { binding: string }).binding);
    }
    expect(
      (
        await api.fetch(
          new Request(`http://po.local/relay?binding=${issued[0]!}`, {
            method: 'POST',
            headers,
            body: relayBody(),
          }),
        )
      ).status,
    ).toBe(403);
    api.close();
  });

  it.each(['/client/device-released', '/client/dictation-ack'])(
    'binds strict %s proofs to the promoted connection',
    async (route) => {
      const h = await openPaired();
      try {
        const send = (query: string) =>
          h.send(
            relayRequest(
              h.binding,
              JSON.stringify({
                ...JSON.parse(relayBody()),
                path: route + query,
                method: 'POST',
                body: Buffer.from('{}').toString('base64'),
              }),
            ),
          );
        const id = encodeURIComponent(h.connectionId);
        expect((await send('')).status).toBe(400);
        expect((await send('?connectionId=nonce')).status).toBe(400);
        expect((await send(`?connectionId=${id}&connectionId=${id}`)).status).toBe(400);
        expect((await send(`?connectionId=${id}`)).status).toBe(200);
      } finally {
        h.close();
      }
    },
  );

  it('keeps five minutes of combined paired traffic under 200 replay admissions', async () => {
    let now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const h = await openPaired();
      try {
        // Bootstrap already completed over signed control requests. Count subsequent admissions directly.
        const bootstrap = h.remote.send.mock.calls.length;
        const guard = h.remote.state.replay()!;
        const replay = vi.spyOn(guard, 'admitResult');
        vi.spyOn(h.remote.state, 'replay').mockReturnValue(guard);
        for (let elapsed = 0; elapsed < 300_000; elapsed += 100) {
          if (elapsed % 15_000 === 0) {
            expect(await discoverPairedVoiceRound(h.source, undefined, verifiedPrincipal)).toMatchObject({
              skipped: new Set(),
            });
          }
          if (elapsed % 30_000 === 0) {
            expect((await h.media('/client/connect?refreshCapabilities=true')).status).toBe(200);
          }
          expect((await h.media('/client/audio')).status).toBe(200);
          now += 100;
        }
        const media = h.remote.send.mock.calls.filter(([url]) => url.pathname.endsWith('/peer-media'));
        expect(media).toHaveLength(3_000);
        const operations = h.remote.send.mock.calls
          .filter(([url]) => !url.pathname.endsWith('/peer-media'))
          .map(([, init]) => {
            if (typeof init.body !== 'string') throw new Error('Expected a JSON request body.');
            return JSON.parse(init.body).operation;
          });
        expect(operations.filter((op) => op === 'discover')).toHaveLength(21);
        expect(operations.filter((op) => op === 'renew-media-session')).toHaveLength(11);
        const admissions = bootstrap + replay.mock.calls.length;
        expect(admissions).toBe(h.remote.send.mock.calls.length - media.length);
        expect(admissions).toBeLessThan(200);
      } finally {
        h.close();
      }
    } finally {
      clock.mockRestore();
    }
  }, 30_000);

  it('renews a promoted handle after five minutes without reconnecting, rotating or spending replay rows on media', async () => {
    let now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const h = await openPaired();
      for (let i = 0; i < 12; i++) {
        now += 24_900;
        const pair = await Promise.all([h.media('/client/audio'), h.media('/client/events', 'GET')]);
        expect(pair.map((row) => row.status)).toEqual([200, 200]);
      }
      const renewed = await h.send(bindRequest(h.connectionId, h.binding));
      const { binding } = (await renewed.json()) as { binding: string };
      expect(binding).not.toBe(h.binding);
      expect((await h.media('/client/events', 'GET', h.binding)).status).toBe(200);
      now += 10_001;
      expect((await h.media('/client/events', 'GET', h.binding)).status).toBe(403);
      expect((await h.media('/client/events', 'GET', binding)).status).toBe(200);
      expect(h.remote.broker.mock.calls.filter(([request]) => request.url.endsWith('/client/connect'))).toHaveLength(1);
      const controls = h.remote.send.mock.calls.filter(([url]) => !url.pathname.endsWith('/peer-media'));
      expect(controls.length).toBeLessThan(20);
      expect(h.remote.state.authority.sessions.size).toBe(1);
      h.close();
    } finally {
      clock.mockRestore();
    }
  });

  it('uses exact state-bearing response checks even without elapsed delay and discards revoked payloads', async () => {
    const h = await openPaired();
    const checks = () =>
      h.remote.send.mock.calls.filter(
        ([, init]) => typeof init.body === 'string' && JSON.parse(init.body).operation === 'verify-session',
      ).length;
    const playback = (state: string) => new Response(null, { status: 204, headers: { 'x-po-playback-state': state } });
    h.remote.broker.mockReturnValueOnce(playback('active'));
    await h.media('/client/playback-audio', 'GET');
    await h.media('/client/events', 'GET');
    await h.media('/client/audio');
    expect(checks()).toBe(0);
    h.remote.broker
      .mockReturnValueOnce(playback('sealed'))
      .mockReturnValueOnce(new Response('pcm'))
      .mockReturnValueOnce(Response.json({ type: 'event' }))
      .mockReturnValueOnce(Response.json({ ok: true }));
    await h.media('/client/playback-audio', 'GET');
    await h.media('/client/playback-audio', 'GET');
    await h.media('/client/events', 'GET');
    await h.media('/client/heartbeat');
    expect(checks()).toBe(4);
    h.remote.broker.mockReturnValueOnce(Response.json({ type: 'private' }));
    vi.stubGlobal('fetch', async (url: URL, init: RequestInit) => {
      const result = await h.remote.send(url, init);
      if (typeof init.body === 'string' && JSON.parse(init.body).path?.startsWith('/client/events'))
        h.remote.state.authority.retire('voice-session');
      return result;
    });
    const denied = await h.media('/client/events', 'GET');
    expect(denied.status).toBe(403);
    expect(await denied.json()).toEqual({ error: 'Voice binding expired.' });
    expect(h.source.bindings.size).toBe(0);
    expect(h.remote.state.authority.grants.size).toBe(0);
    h.close();
  });

  it.each(['withdrawal', 'secret', 'linkGeneration'])(
    'revokes paired media immediately after %s and refuses stale grants after restoration',
    async (change) => {
      const h = await openPaired();
      const file = sessionPeerConfigPath(testPath, h.remote.remoteHome);
      const previous = fs.readFileSync(file, 'utf8');
      const updated = JSON.parse(previous);
      if (change === 'withdrawal') updated.peers[0].allowedVoiceSessionIds = [];
      else updated.peers[0][change] = 'rotated-authorization-at-least-thirty-two-bytes';
      fs.writeFileSync(file, JSON.stringify(updated));
      h.remote.state.authority.observePeerConfig();
      fs.writeFileSync(file, previous);
      expect((await h.media('/client/audio')).status).toBe(403);
      expect(h.remote.state.authority.sessions.size).toBe(0);
      expect(h.source.bindings.size).toBe(0);
      expect(h.remote.broker.mock.calls.some(([request]) => request.url.endsWith('/client/disconnect'))).toBe(true);
      h.close();
    },
  );

  it('enforces shared destination session limits and releases capacity on expiration and teardown', async () => {
    const peers = Array.from({ length: 5 }, (_, i) => ({ ...peer, hostId: 'host-' + i }));
    const { authority } = createVoicePeerRelayState(testPath, undefined, testPeerRuntime);
    authority.observePeerConfig(home(peers));
    for (const host of peers.slice(0, 4)) {
      for (let i = 0; i < 32; i++)
        expect(await authority.issue(host, 'voice-session', i % 2 ? 'agent' : 'media')).toBeDefined();
      expect(await authority.issue(host, 'voice-session', 'agent')).toBeUndefined();
    }
    expect(authority.sessions.size).toBe(128);
    expect(await authority.issue(peers[4]!, 'voice-session', 'agent')).toBeUndefined();
    const expired = authority.sessions.values().next().value!;
    expired.session.expiresAt = Date.now() - 1;
    authority.observePeerConfig();
    expect(expired.lifetime.signal.aborted).toBe(true);
    expect(await authority.issue(peers[4]!, 'voice-session', 'agent')).toBeDefined();
    authority.retire('voice-session');
    expect(authority.sessions.size).toBe(0);
    expect(authority.grants.size).toBe(0);
  });

  it('never downgrades unsupported high-rate media to the control plane', async () => {
    const h = await openPaired();
    const sent: string[] = [];
    vi.stubGlobal('fetch', (url: URL, init: RequestInit) => {
      sent.push(url.pathname);
      if (url.pathname.endsWith('/peer-media')) return new Response(null, { status: 404 });
      return h.remote.send(url, init);
    });
    const result = await h.media('/client/audio');
    expect(result.status).toBe(403);
    expect(await result.json()).toEqual({ error: 'paired_media_transport_unsupported' });
    expect(sent).toEqual(['/api/plugins/voice/peer-media', '/api/plugins/voice/peer']);
    expect(h.remote.state.authority.grants.size).toBe(0);
    expect((await h.media('/client/audio')).status).toBe(403);
    expect(sent).toHaveLength(2);
    h.close();
  });

  it('signs shrinking commit and renewal budgets, retries with the same identity and fences stale replies', async () => {
    const directory = home();
    const api = voicePeerRelayApi.start({ scope: 'host', homeDirectory: directory, onNotice: () => undefined });
    const receiver = createVoicePeerRelayState(testPath, peerReplay(), testPeerRuntime);
    const { destination } = destinationApi(receiver);
    const caller = registered(api);
    const { binding } = (await (await caller.fetch(bindRequest('connection'))).json()) as { binding: string };
    expect((await caller.fetch(relayRequest(binding))).status).toBe(200);
    const received: VoiceOwnershipCommand[] = [];
    registerVoicePeerOwnership(receiver, {
      discover: () => [],
      async command(_session, command) {
        received.push(command);
        return {
          version: command.version,
          commandId: command.commandId,
          action: command.action,
          ok: true,
          active: true,
        };
      },
    });
    const clock = vi.spyOn(performance, 'now').mockReturnValue(100);
    const transaction = {
      version: VOICE_OWNERSHIP_PROTOCOL_VERSION,
      commandId: 'commit-a',
      action: 'commit-activation',
      controllerId: 'origin',
      leaseId: 'lease',
      revision: 1,
      handoffId: 'handoff-a',
      activationRequestId: 'request-a',
      commitMode: 'origin_commit',
      commitToken: 'token-a',
      transactionDeadlineMono: 2000.5,
    } satisfies VoiceOwnershipCommand;
    const send = (command: VoiceOwnershipCommand) =>
      sendPairedVoiceOwnershipCommand(
        relay,
        'peer/remote-host/voice-session',
        command,
        verifiedPrincipal,
        registration,
      );
    const bodies: Array<{ remainingBudgetMs: number; command: VoiceOwnershipCommand; attempt: string }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: URL, init: RequestInit) => {
        if (typeof init.body !== 'string') throw new Error('Expected signed JSON');
        const body = JSON.parse(init.body);
        bodies.push(body);
        const url = 'http://po.local/peer-ownership';
        if (bodies.length === 1) {
          const tampered = JSON.stringify({ ...body, remainingBudgetMs: 90000 });
          expect((await destination.fetch(new Request(url, { ...init, body: tampered }))).status).toBe(401);
        }
        const response = await destination.fetch(new Request(url, init));
        if (bodies.length === 1) throw new Error('ambiguous');
        if (bodies.length === 4)
          return Response.json({ ...((await response.json()) as VoiceOwnershipAcknowledgement), commandId: 'old' });
        if (bodies.length === 5) clock.mockReturnValue(2001);
        return response;
      }),
    );
    try {
      await expect(send(transaction)).rejects.toThrow();
      clock.mockReturnValue(800);
      await expect(send(transaction)).resolves.toMatchObject({ ok: true });
      await expect(send({ ...transaction, action: 'renew-activation', commandId: 'renew-a' })).resolves.toMatchObject({
        ok: true,
      });
      expect(bodies.map((row) => row.remainingBudgetMs)).toEqual([1900, 1200, 1200]);
      expect(received.map((row) => row.action)).toEqual(['commit-activation', 'commit-activation', 'renew-activation']);
      expect(bodies[0]!.attempt).not.toBe(bodies[1]!.attempt);
      expect(bodies[0]!.command).toEqual(bodies[1]!.command);
      expect(bodies[0]!.command).not.toHaveProperty('transactionDeadlineMono');
      await expect(send(transaction)).rejects.toThrow();
      await expect(send(transaction)).rejects.toThrow('expired');
      clock.mockReturnValue(2000);
      await expect(send(transaction)).rejects.toThrow('expired');
      expect(bodies).toHaveLength(5);
    } finally {
      clock.mockRestore();
      destination.close();
      api.close();
    }
  });

  it('discovers granted remote targets and stages commands without forwarding context or caller stamps', async () => {
    const directory = home();
    const delivered: VoiceOwnershipCommand[] = [];
    const unregister = registerVoicePeerOwnership(relay, {
      discover: () => [
        {
          sessionId: 'voice-session',
          verifiedPrincipal,
          registration: {
            version: VOICE_OWNERSHIP_PROTOCOL_VERSION,
            leaseId: 'lease-remote',
            revision: 4,
            label: 'Remote target',
            eligible: true,
            active: false,
          },
        },
        {
          sessionId: 'not-granted',
          registration: {
            version: VOICE_OWNERSHIP_PROTOCOL_VERSION,
            leaseId: 'lease-hidden',
            revision: 1,
            label: 'Hidden target',
            eligible: true,
            active: false,
          },
        },
      ],
      async command(_sessionId, command) {
        delivered.push(command);
        return {
          version: VOICE_OWNERSHIP_PROTOCOL_VERSION,
          commandId: command.commandId,
          action: command.action,
          ok: true,
          active: false,
        };
      },
    });
    const api = voicePeerRelayApi.start({ scope: 'host', homeDirectory: directory, onNotice: () => undefined });
    const signed = (body: string) =>
      new Request('http://po.local/peer-ownership', {
        method: 'POST',
        headers: peerRequestHeaders(
          'remote-host',
          peer,
          'POST',
          '/peer-ownership',
          body,
          undefined,
          platform.hostCrypto,
        ),
        body,
      });
    expect((await api.fetch(signed(JSON.stringify({ operation: 'discover' })))).status).toBe(403);
    const release = registerVoicePeerBroker(relay, 'voice-session', { fetch: () => Response.json({}), close() {} });
    const discoverBody = JSON.stringify({ operation: 'discover', verifiedPrincipal });
    const discovered = await api.fetch(signed(discoverBody));
    expect(discovered.status).toBe(200);
    const foreign = await api.fetch(
      signed(
        JSON.stringify({
          operation: 'discover',
          verifiedPrincipal: JSON.stringify(['member', 'issuer', 'other', 'org', 1]),
        }),
      ),
    );
    await expect(foreign.json()).resolves.toEqual({ targets: [], coldTargets: ['voice-session'] });
    await expect(discovered.json()).resolves.toMatchObject({
      targets: [],
      coldTargets: ['voice-session'],
    });

    const staged: VoiceOwnershipCommand = {
      version: VOICE_OWNERSHIP_PROTOCOL_VERSION,
      commandId: 'prepare-remote',
      commitMode: 'origin_commit',
      activationRequestId: 'activation-a',
      commitToken: 'token-a',
      action: 'prepare',
      handoffId: 'handoff-remote',
      controllerId: 'forged-controller',
      leaseId: 'lease-remote',
      revision: 4,
    };
    const grant = await relay.authority.issue(peer, 'voice-session', 'media', {
      ...registration,
      originHostId: peer.hostId,
    });
    const commandBody = JSON.stringify({
      destinationBinding: grant!.destinationBinding,
      remainingBudgetMs: 9000,
      operation: 'command',
      verifiedPrincipal,
      sessionId: 'voice-session',
      command: staged,
    });
    expect(
      (await api.fetch(signed(JSON.stringify({ ...JSON.parse(commandBody), destinationBinding: undefined })))).status,
    ).toBe(403);
    expect(delivered).toHaveLength(0);
    expect((await api.fetch(signed(commandBody))).status).toBe(200);
    expect(delivered).toEqual([
      { ...staged, transactionDeadlineMono: expect.any(Number), controllerId: 'peer:remote-host:forged-controller' },
    ]);
    const envelope = JSON.parse(commandBody);
    for (const remainingBudgetMs of [undefined, -1, 0, 1.5, '3000', 90_001]) {
      const bad = JSON.stringify({ ...envelope, remainingBudgetMs });
      expect((await api.fetch(signed(bad))).status).toBe(400);
    }
    for (const command of [
      { ...staged, transactionDeadlineMono: 500 },
      { ...staged, action: 'activate', commitMode: undefined, commitToken: undefined, activationRequestId: undefined },
    ]) {
      expect((await api.fetch(signed(JSON.stringify({ ...envelope, command })))).status).toBe(400);
    }
    const clock = vi.spyOn(performance, 'now').mockReturnValue(200);
    try {
      for (const skew of [-299_000, 299_000, -301_000, 301_000]) {
        const headers = peerRequestHeaders(
          'remote-host',
          peer,
          'POST',
          '/peer-ownership',
          commandBody,
          Date.now() + skew,
          platform.hostCrypto,
        );
        const request = new Request('http://po.local/peer-ownership', { method: 'POST', headers, body: commandBody });
        const replay = request.clone();
        expect((await api.fetch(request)).status).toBe(Math.abs(skew) < 300_000 ? 200 : 401);
        expect((await api.fetch(replay)).status).toBe(401);
      }
      expect(delivered.slice(1).map((row) => row.transactionDeadlineMono)).toEqual([9200, 9200]);
    } finally {
      clock.mockRestore();
    }
    expect(JSON.stringify(delivered)).not.toContain('context');
    const forbiddenBody = JSON.stringify({
      operation: 'command',
      verifiedPrincipal,
      sessionId: 'not-granted',
      command: staged,
    });
    expect((await api.fetch(signed(forbiddenBody))).status).toBe(403);
    const unstagedBody = JSON.stringify({
      operation: 'command',
      sessionId: 'voice-session',
      verifiedPrincipal,
      command: {
        version: VOICE_OWNERSHIP_PROTOCOL_VERSION,
        commandId: 'unstaged-activate',
        action: 'activate',
      },
    });
    expect((await api.fetch(signed(unstagedBody))).status).toBe(400);

    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
        if (typeof init?.body !== 'string') throw new Error('Expected a JSON ownership body.');
        const body = JSON.parse(init.body) as { operation: string; command?: VoiceOwnershipCommand };
        if (body.operation === 'discover')
          return Response.json({
            targets: [
              {
                sessionId: 'voice-session',
                verifiedPrincipal,
                registration: {
                  version: VOICE_OWNERSHIP_PROTOCOL_VERSION,
                  leaseId: 'lease-remote',
                  revision: 4,
                  label: 'Remote target',
                  eligible: true,
                  active: false,
                },
              },
            ],
          });
        const command = body.command!;
        return Response.json({
          version: VOICE_OWNERSHIP_PROTOCOL_VERSION,
          commandId: command.commandId,
          action: command.action,
          ok: true,
          active: false,
        } satisfies VoiceOwnershipAcknowledgement);
      }),
    );
    await expect(discoverPairedVoiceRound(relay, undefined, verifiedPrincipal)).resolves.toEqual({
      skipped: new Set(),
      targets: [
        {
          sessionId: 'peer/remote-host/voice-session',
          verifiedPrincipal,
          registration: expect.objectContaining({ leaseId: 'lease-remote' }),
        },
      ],
    });
    await expect(
      sendPairedVoiceOwnershipCommand(
        relay,
        'peer/remote-host/voice-session',
        { ...staged, transactionDeadlineMono: performance.now() + 9000 },
        verifiedPrincipal,
      ),
    ).rejects.toThrow('unbound');
    release();
    await expect(sendPairedVoiceOwnershipCommand(relay, 'invalid-target', staged, verifiedPrincipal)).rejects.toThrow(
      'Paired Voice target is invalid.',
    );

    unregister();
    api.close();
  });

  it('fails closed when the home host has no peer configuration context', async () => {
    const api = registered(voicePeerRelayApi.start({ scope: 'host', onNotice: () => undefined }));
    const headers = new Headers({
      [PO_CLIENT_METADATA_HEADER]: origin,
      'x-po-api-caller-locality': 'local',
      'x-po-api-caller-step-up': 'not-required',
    });
    expect(
      (await api.fetch(new Request('http://po.local/relay-binding', { method: 'POST', headers, body: '{}' }))).status,
    ).toBe(503);
    expect(
      (await api.fetch(new Request('http://po.local/relay?binding=missing', { method: 'POST', headers, body: '{}' })))
        .status,
    ).toBe(503);
    expect((await api.fetch(new Request('http://po.local/unknown'))).status).toBe(404);
    api.close();
  });
});

it('retains the UTF-8 SHA-256 paired admission receipt', async () => {
  expect(await voiceReceiptDigest(['host', 'session', 'instance', '你好 🗣️', 3, 'immediate'])).toBe(
    'ab2ac87280de4c7e2a13f7a4d4ebc8be4272033a61a00010e941a5d3c78b5e2a',
  );
});

const peers = Array.from({ length: 12 }, (_, index) => ({
  ...peer,
  hostId: 'host-' + index,
  url: 'https://host-' + index + '.example.test/',
}));

it('bounds peak discovery requests across overlapping rounds', async () => {
  const state = createVoicePeerRelayState(testPath, undefined, testPeerRuntime);
  const api = createVoicePeerRelayApi(state).start({
    scope: 'host',
    homeDirectory: home(peers),
    onNotice: () => undefined,
  });
  let active = 0;
  let peak = 0;
  let calls = 0;
  vi.stubGlobal('fetch', async () => {
    calls++;
    peak = Math.max(peak, ++active);
    await new Promise((resolve) => setTimeout(resolve, 5));
    active--;
    return Response.json({ targets: [] });
  });
  await Promise.all([
    discoverPairedVoiceTargets(state, verifiedPrincipal),
    discoverPairedVoiceTargets(state, verifiedPrincipal),
  ]);
  api.close();
  expect(calls).toBe(24);
  expect(peak).toBe(4);
}, 3000);

function reference(peer: SessionPeer) {
  return 'peer/' + peer.hostId + '/voice-session';
}

it('times out decoding, rotates starts, and returns only still-granted results in configured order', async () => {
  const state = createVoicePeerRelayState(testPath, undefined, testPeerRuntime);
  const directory = home(peers);
  const api = createVoicePeerRelayApi(state).start({
    scope: 'host',
    homeDirectory: directory,
    onNotice: () => undefined,
  });
  const starts: string[] = [];
  const signals: AbortSignal[] = [];
  let slow = true;
  vi.stubGlobal('fetch', async (url: URL, init: RequestInit) => {
    starts.push(url.hostname);
    if (slow) {
      if (starts.length === 1) return Response.json({ targets: [] });
      signals.push(init.signal!);
      return { json: () => new Promise(() => undefined) };
    }
    if (url.hostname === 'host-5.example.test') throw new Error('offline');
    return Response.json({
      targets: [
        {
          sessionId: 'voice-session',
          verifiedPrincipal,
          registration: {
            version: VOICE_OWNERSHIP_PROTOCOL_VERSION,
            leaseId: 'lease-remote',
            revision: 4,
            label: 'Remote target',
            eligible: true,
            active: false,
          },
        },
      ],
    });
  });
  const pending = discoverPairedVoiceRound(state, undefined, verifiedPrincipal);
  await vi.waitFor(() => expect(signals).toHaveLength(4));
  fs.writeFileSync(
    sessionPeerConfigPath(testPath, directory),
    JSON.stringify({ version: 1, hostId: 'local-host', peers: peers.slice(0, -1) }),
  );
  const partial = await pending;
  expect(partial).toEqual({ targets: [], skipped: new Set(peers.slice(1, -1).map(reference)) });
  expect(signals.every((signal) => signal.aborted)).toBe(true);
  expect(starts).toHaveLength(5);
  slow = false;
  const fresh = await discoverPairedVoiceRound(state, undefined, verifiedPrincipal);
  expect(starts[5]).toBe('host-4.example.test');
  expect(fresh?.targets.map((target) => target.sessionId)).toEqual(
    peers
      .slice(0, -1)
      .filter((_, i) => i !== 5)
      .map(reference),
  );
  expect(fresh?.skipped.size).toBe(0);
  api.close();
}, 10_000);

it('aborts active and queued rounds on close without clearing a replacement client or leaking permits', async () => {
  const state = createVoicePeerRelayState(testPath, undefined, testPeerRuntime);
  const context = { scope: 'host' as const, homeDirectory: home(peers), onNotice: () => undefined };
  const api = createVoicePeerRelayApi(state).start(context);
  const signals: AbortSignal[] = [];
  vi.stubGlobal('fetch', (_url: URL, init: RequestInit) => {
    signals.push(init.signal!);
    return new Promise(() => undefined);
  });
  const pending = Promise.all([
    discoverPairedVoiceRound(state, undefined, verifiedPrincipal),
    discoverPairedVoiceRound(state, undefined, verifiedPrincipal),
  ]);
  await vi.waitFor(() => expect(signals).toHaveLength(4));
  const replacement = createVoicePeerRelayApi(state).start(context);
  api.close();
  await expect(pending).resolves.toEqual([undefined, undefined]);
  expect(signals).toHaveLength(4);
  expect(signals.every((signal) => signal.aborted)).toBe(true);
  const controller = new AbortController();
  const next = discoverPairedVoiceRound(state, controller.signal, verifiedPrincipal);
  await vi.waitFor(() => expect(signals).toHaveLength(8));
  controller.abort();
  await expect(next).resolves.toBeUndefined();
  expect(signals.every((signal) => signal.aborted)).toBe(true);
  replacement.close();
}, 3000);
