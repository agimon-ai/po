import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { PO_CLIENT_METADATA_HEADER, encodePoClientMetadata } from '@agimon-ai/po-core/clientMetadata';
import { poHubMediaIdentity } from '@agimon-ai/po-core/hubChannel';
import type { PoPeerAgentRegistry } from '@agimon-ai/po-core/packageApi';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { createNodeSessionStorage } from '@agimon-ai/po-host-node';
import { peerRequestHeaders, sessionPeerConfigPath, type SessionPeer } from '@agimon-ai/po-network';
import { createRequestReceipts } from '@agimon-ai/po-session/history';
import { Effect } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { VoiceMediaBroker } from '../src/services/clientMediaApi';
import { GlobalLiveCompanion } from '../src/services/globalLiveCompanion';
import type { GlobalLiveAgentHost, LiveAgentRoute } from '../src/services/globalLiveCompanion/type';
import { GlobalLiveManager } from '../src/services/globalLiveManager';
import { LiveAgentSession } from '../src/services/liveAgentSession';
import {
  isPairedVoiceTargetGranted,
  registerVoicePeerAgent,
  requestPairedVoiceAgent,
  createVoicePeerRelayApi,
  createVoicePeerRelayState,
} from '../src/services/voicePeerRelay';
import { createAgentBindings } from '../src/services/voicePeerRelay/agent';
import { VoiceSessionOwners } from '../src/services/voiceSessionOwners';
import { liveAdmission } from './liveAdmission';
import { peerReplay, readTestPeerConfig } from './peerReplay';
import { testDirectEvents, testMediaRegistration } from './support';

const platform = createNodePlatform();
const testPath = platform.path;
const testPeerRuntime = { hostCrypto: platform.hostCrypto, readPeerConfig: readTestPeerConfig(testPath) };

const relay = createVoicePeerRelayState(testPath, peerReplay(), testPeerRuntime);
const voicePeerRelayApi = createVoicePeerRelayApi(relay);

const directories: string[] = [];
function registry(): PoPeerAgentRegistry {
  const agents = new Map<string, { fetch(request: Request): Promise<Response>; hubToken: string }>();
  return {
    register(sessionId, agent, hubToken) {
      if (agents.has(sessionId)) throw new Error(`Voice peer agent '${sessionId}' is already registered.`);
      const entry = { fetch: (request: Request) => agent.fetch(request), hubToken };
      agents.set(sessionId, entry);
      return () => {
        if (agents.get(sessionId) === entry) agents.delete(sessionId);
      };
    },
    get: (sessionId) => agents.get(sessionId),
  };
}
const peer: SessionPeer = {
  hostId: 'remote-host',
  url: 'https://remote.example.test/',
  secret: 'peer-secret-with-at-least-thirty-two-characters',
  allowedSessionIds: [],
  allowedVoiceSessionIds: ['agent-session'],
};
function home(hostId = 'local-host'): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-agent-peer-'));
  directories.push(directory);
  const file = sessionPeerConfigPath(testPath, directory);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      hostId,
      peers: [{ ...peer, hostId: hostId === 'local-host' ? 'remote-host' : 'local-host' }],
    }),
    { mode: 0o600 },
  );
  return directory;
}
type Endpoint = ReturnType<typeof voicePeerRelayApi.start>;
function forward(endpoint: Endpoint, url: URL, init: RequestInit) {
  const route = url.pathname.replace('/api/plugins/voice', '');
  expect(['/peer', '/peer-media', '/peer-agent']).toContain(route);
  return endpoint.fetch(new Request('http://remote.local' + route, init));
}
async function authorize(endpoint: Endpoint) {
  const body = JSON.stringify({
    operation: 'authorize-binding',
    scopeKind: 'agent',
    sessionId: 'agent-session',
    nonce: randomUUID(),
  });
  const response = await endpoint.fetch(
    new Request('http://peer/peer', {
      method: 'POST',
      headers: peerRequestHeaders('local-host', peer, 'POST', '/peer', body, undefined, platform.hostCrypto),
      body,
    }),
  );
  expect(response.status).toBe(200);
  return ((await response.json()) as { destinationBinding: string }).destinationBinding;
}
afterEach(() => {
  vi.unstubAllGlobals();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

describe('paired live agent relay', () => {
  it('bounds result waits, wakes on active runs, abort, release and close', async () => {
    const agent = new LiveAgentSession('agent-session', 'token', liveAdmission('run'));
    const route = {
      activationId: 'a',
      routeGeneration: 1,
      transactionId: 'tx',
      sessionIncarnation: agent.sessionIncarnation,
    };
    const prepare = () =>
      agent.handle(new Request('http://voice/live/agent/prepare', { method: 'POST', body: JSON.stringify(route) }));
    const poll = (waitMs = 5000, signal?: AbortSignal) =>
      agent.handle(
        new Request(
          'http://voice/live/agent/results?activationId=a&routeGeneration=1&sessionIncarnation=' +
            agent.sessionIncarnation +
            '&waitMs=' +
            waitMs,
          { signal },
        ),
      );
    await prepare();
    for (const invalid of [-1, 0.5, 5001]) expect((await poll(invalid)).status).toBe(400);
    expect((await poll(0)).status).toBe(200);
    const pending = poll();
    agent.onRunStart({ runId: 'run' });
    expect(await (await pending).json()).toMatchObject({ activeRuns: [{ runId: 'run' }] });
    const abort = new AbortController();
    const aborted = poll(5000, abort.signal);
    abort.abort();
    expect((await aborted).status).toBe(499);
    const released = poll();
    await agent.release();
    expect((await released).ok).toBe(false);
    await prepare();
    const closed = poll();
    agent.close();
    expect((await closed).ok).toBe(false);
  });
  it('carries normalized origin inside the signed payload and only onto the target agent request', async () => {
    const client = {
      version: 1 as const,
      deviceId: 'phone',
      instanceId: 'app-run',
      clientKind: 'ios' as const,
      deviceName: 'Phone',
      nameUpdatedAt: 0,
    };
    const sourceHome = home();
    const targetHome = home('remote-host');
    const agents = registry();
    const agentFetch = vi.fn(async (_request: Request) => Response.json({ ok: true }));
    const release = registerVoicePeerAgent(agents, 'agent-session', { fetch: agentFetch }, 'target-token');
    const api = createVoicePeerRelayApi(createVoicePeerRelayState(testPath, peerReplay(), testPeerRuntime)).start({
      scope: 'host',
      homeDirectory: targetHome,
      peerAgents: agents,
      onNotice: () => undefined,
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: URL, init: RequestInit) => {
        expect(new Headers(init.headers).has(PO_CLIENT_METADATA_HEADER)).toBe(false);
        return forward(api, _url, init);
      }),
    );
    expect(
      (
        await requestPairedVoiceAgent(
          testPath,
          sourceHome,
          'peer/remote-host/agent-session',
          '/live/agent',
          'GET',
          undefined,
          client,
          undefined,
          testPeerRuntime,
        )
      ).status,
    ).toBe(200);
    expect(agentFetch.mock.calls[0]![0].headers.get(PO_CLIENT_METADATA_HEADER)).toBe(encodePoClientMetadata(client));
    expect(agentFetch.mock.calls[0]![0].headers.get('authorization')).toBe('Bearer target-token');
    const body = JSON.stringify({
      nonce: randomUUID(),
      sessionId: 'agent-session',
      path: '/live/agent',
      method: 'GET',
      body: '',
      destinationBinding: await authorize(api),
      clientMetadata: 'bad metadata',
    });
    expect(
      (
        await api.fetch(
          new Request('http://peer/peer-agent', {
            method: 'POST',
            headers: peerRequestHeaders(
              'local-host',
              peer,
              'POST',
              '/peer-agent',
              body,
              undefined,
              platform.hostCrypto,
            ),
            body,
          }),
        )
      ).status,
    ).toBe(403);
    expect(agentFetch).toHaveBeenCalledOnce();
    release();
    api.close();
  });
  it('requires a live Origin connection and a current peer grant without relaxing local interaction checks', async () => {
    const directory = home();
    const manager = await GlobalLiveManager.create({
      sessionOwners: new VoiceSessionOwners(),
      broker: { requireRegistration: true },
      companion: { hostPath: testPath, peerRuntime: testPeerRuntime, homeDirectory: directory, onNotice: vi.fn() },
    });
    const actor = { kind: 'member', issuer: 'issuer', subject: 'alice', orgIncarnation: 1 } as const;
    const media = testMediaRegistration(poHubMediaIdentity(actor, 'host-a')!.verifiedPrincipal);
    const connection = { connectionId: media.hubConnectionId, humanActor: actor, canInteract: () => false };
    const host = {
      sessions: () => [],
      directEvents: testDirectEvents,
      mediaConnection: () => connection,
    } as unknown as GlobalLiveAgentHost;
    const target = 'peer/remote-host/agent-session';
    const check = (sessionId: string) => manager['authorized'](media, sessionId);
    expect(check(target)).toBeUndefined();
    manager.bind(host);
    try {
      expect(check(target)).toBe(connection);
      expect(check('agent-session')).toBeUndefined();
      expect(check('peer/remote-host/other')).toBeUndefined();
      fs.writeFileSync(
        sessionPeerConfigPath(testPath, directory),
        JSON.stringify({ version: 1, hostId: 'local-host', peers: [] }),
      );
      expect(check(target)).toBeUndefined();
    } finally {
      manager.unbind(host);
      await manager.close();
    }
  });
  it('rechecks the current paired grant before a host resolves a remote Live target', () => {
    const directory = home();
    expect(isPairedVoiceTargetGranted(testPath, directory, 'peer/remote-host/agent-session', testPeerRuntime)).toBe(
      true,
    );
    expect(isPairedVoiceTargetGranted(testPath, directory, 'peer/remote-host/ungranted', testPeerRuntime)).toBe(false);
    const configPath = sessionPeerConfigPath(testPath, directory);
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8')) as { peers: SessionPeer[] };
    config.peers = config.peers.map((entry) => ({ ...entry, allowedVoiceSessionIds: [] }));
    fs.writeFileSync(configPath, JSON.stringify(config));
    expect(isPairedVoiceTargetGranted(testPath, directory, 'peer/remote-host/agent-session', testPeerRuntime)).toBe(
      false,
    );
  });
  it('routes only granted, signed agent requests with a host-local token and rejects replays', async () => {
    const directory = home('remote-host');
    const agent = new LiveAgentSession('agent-session', 'local-hub-token', liveAdmission('run-1'));
    const peerAgents = registry();
    const unregister = registerVoicePeerAgent(peerAgents, 'agent-session', agent, 'local-hub-token');
    expect(() => registerVoicePeerAgent(peerAgents, 'agent-session', agent, 'local-hub-token')).toThrow(
      'already registered',
    );
    const api = voicePeerRelayApi.start({
      scope: 'host',
      homeDirectory: directory,
      peerAgents,
      onNotice: () => undefined,
    });
    const destinationBinding = await authorize(api);
    const signed = (value: object) => {
      const body = JSON.stringify({ destinationBinding, ...value, nonce: randomUUID() });
      return new Request('http://po.local/peer-agent', {
        method: 'POST',
        headers: peerRequestHeaders('local-host', peer, 'POST', '/peer-agent', body, undefined, platform.hostCrypto),
        body,
      });
    };
    const readiness = { sessionId: 'agent-session', method: 'GET', path: '/live/agent', body: '' };
    expect((await api.fetch(signed({ ...readiness, destinationBinding: undefined }))).status).toBe(403);
    const request = signed(readiness);
    const replay = request.clone();
    expect(await (await api.fetch(request)).json()).toMatchObject({
      available: true,
      sourceSessionId: 'agent-session',
    });
    expect((await api.fetch(replay)).status).toBe(401);
    expect(
      (await api.fetch(new Request('http://po.local/peer-agent', { method: 'POST', body: JSON.stringify(readiness) })))
        .status,
    ).toBe(401);
    expect((await api.fetch(signed({ ...readiness, sessionId: 'other' }))).status).toBe(403);
    expect((await api.fetch(signed({ ...readiness, path: '/live/control' }))).status).toBe(400);
    expect((await api.fetch(signed({ ...readiness, path: '/live/agent/admit' }))).status).toBe(400);
    expect((await api.fetch(signed({ ...readiness, path: '/live/agent', body: 'x'.repeat(130 * 1024) }))).status).toBe(
      413,
    );
    const prepared = await api.fetch(
      signed({
        ...readiness,
        method: 'POST',
        path: '/live/agent/prepare',
        body: JSON.stringify({ activationId: 'a', routeGeneration: 1, transactionId: 't' }),
      }),
    );
    expect(await prepared.json()).toMatchObject({ sourceSessionId: 'agent-session', routeGeneration: 1 });
    unregister();
    expect((await api.fetch(signed(readiness))).status).toBe(403);
    agent.close();
    api.close();
  });

  it('isolates identical session IDs across hosts while retaining signed grants and replay fences', async () => {
    const directory = home('remote-host');
    const secondDirectory = home('remote-host');
    const firstAgents = registry();
    const secondAgents = registry();
    const first = new LiveAgentSession('agent-session', 'first-token', liveAdmission('run-1'));
    const second = new LiveAgentSession('agent-session', 'second-token', liveAdmission('run-1'));
    const unregisterFirst = registerVoicePeerAgent(firstAgents, 'agent-session', first, 'first-token');
    const unregisterSecond = registerVoicePeerAgent(secondAgents, 'agent-session', second, 'second-token');
    const firstApi = voicePeerRelayApi.start({
      scope: 'host',
      homeDirectory: directory,
      peerAgents: firstAgents,
      onNotice: () => undefined,
    });
    const secondApi = createVoicePeerRelayApi(createVoicePeerRelayState(testPath, peerReplay(), testPeerRuntime)).start(
      {
        scope: 'host',
        homeDirectory: secondDirectory,
        peerAgents: secondAgents,
        onNotice: () => undefined,
      },
    );
    const firstBinding = await authorize(firstApi);
    const secondBinding = await authorize(secondApi);
    const signed = (sessionId = 'agent-session', destinationBinding = firstBinding) => {
      const body = JSON.stringify({
        destinationBinding,
        nonce: randomUUID(),
        sessionId,
        method: 'GET',
        path: '/live/agent',
        body: '',
      });
      return new Request('http://po.local/peer-agent', {
        method: 'POST',
        headers: peerRequestHeaders('local-host', peer, 'POST', '/peer-agent', body, undefined, platform.hostCrypto),
        body,
      });
    };
    try {
      const firstRequest = signed();
      const replay = firstRequest.clone();
      expect((await firstApi.fetch(firstRequest)).status).toBe(200);
      expect((await firstApi.fetch(replay)).status).toBe(401);
      expect((await secondApi.fetch(signed('other'))).status).toBe(403);
      expect((await secondApi.fetch(signed())).status).toBe(403);
      expect((await secondApi.fetch(signed(undefined, secondBinding))).status).toBe(200);
      unregisterFirst();
      expect((await firstApi.fetch(signed())).status).toBe(403);
      expect(secondAgents.get('agent-session')).toBeDefined();
    } finally {
      unregisterFirst();
      unregisterSecond();
      first.close();
      second.close();
      firstApi.close();
      secondApi.close();
    }
  });

  it('rejects a signed native admission replay after its result was acknowledged', async () => {
    const directory = home('remote-host');
    const receipts = createRequestReceipts({
      storage: createNodeSessionStorage({ sessionsRoot: path.join(directory, 'receipts') }),
    });
    const peerAgents = registry();
    const admit = vi.fn(liveAdmission('run-1'));
    const agent = new LiveAgentSession('agent-session', 'token', admit);
    const unregister = registerVoicePeerAgent(peerAgents, 'agent-session', agent, 'token');
    const api = voicePeerRelayApi.start({
      scope: 'host',
      homeDirectory: directory,
      peerAgents,
      requestReceipts: receipts.receipts,
      onNotice: () => undefined,
    });
    const origin = home();
    const bindings = createAgentBindings();
    const fetchImpl = (url: URL, init: RequestInit) => forward(api, url, init);
    vi.stubGlobal('fetch', fetchImpl);
    const signed = (path: string, body: object) =>
      requestPairedVoiceAgent(
        testPath,
        origin,
        'peer/remote-host/agent-session',
        path,
        'POST',
        JSON.stringify(body),
        undefined,
        bindings,
        { ...testPeerRuntime, fetch: fetchImpl as typeof globalThis.fetch },
      );
    try {
      const route = { activationId: 'activation', routeGeneration: 1, transactionId: 'transaction' };
      const prepared = await signed('/live/agent/prepare', route);
      const { sessionIncarnation } = (await prepared.json()) as { sessionIncarnation: string };
      const admission = {
        ...route,
        sessionIncarnation,
        requestId: 'provider-1',
        transcript: 'hello',
        intent: 'immediate',
      };
      expect((await signed('/live/agent/admit', admission)).status).toBe(200);
      agent.onRunStart({ runId: 'run-1' });
      agent.onSettled({ runId: 'run-1' });
      expect((await signed('/live/agent/results/ack', { ...route, sessionIncarnation, cursor: 1 })).status).toBe(204);
      expect((await signed('/live/agent/admit', admission)).status).toBe(409);
      expect(admit).toHaveBeenCalledOnce();
    } finally {
      unregister();
      agent.close();
      api.close();
      await receipts.close();
    }
  });

  it('renews a Live-only result session for five minutes without replay rows for polling or verification', async () => {
    const origin = home();
    const destination = home('remote-host');
    const peerAgents = registry();
    const replay = peerReplay()();
    const admitted = vi.spyOn(replay, 'admitResult');
    const endpoint = createVoicePeerRelayApi(createVoicePeerRelayState(testPath, () => replay, testPeerRuntime)).start({
      scope: 'host',
      homeDirectory: destination,
      peerAgents,
      onNotice: vi.fn(),
    });
    const bindings = createAgentBindings();
    const value = {
      cursor: 0,
      pendingRequestIds: [] as string[],
      activeRuns: [] as { runId: string }[],
      events: [] as object[],
    };
    const release = registerVoicePeerAgent(
      peerAgents,
      'agent-session',
      {
        fetch: async (request) => {
          const url = new URL(request.url);
          if (url.pathname === '/live/agent/results') {
            expect(url.searchParams.get('waitMs')).toBe('5000');
            return Response.json(value);
          }
          return url.pathname.endsWith('/ack')
            ? new Response(null, { status: 204 })
            : Response.json({ available: true });
        },
      },
      'token',
    );
    const ops: string[] = [];
    let withdraw = false;
    const fetchImpl = async (url: URL, init: RequestInit) => {
      const payload = JSON.parse(init.body as string) as { operation?: string; path?: string };
      ops.push(payload.operation ?? String(payload.path));
      const result = await forward(endpoint, url, init);
      if (withdraw && payload.path?.startsWith('/live/agent/results?')) {
        fs.writeFileSync(
          sessionPeerConfigPath(testPath, destination),
          JSON.stringify({ version: 1, hostId: 'remote-host', peers: [] }),
        );
      }
      return result;
    };
    vi.stubGlobal('fetch', fetchImpl);
    const request = (path: string, body?: string) =>
      requestPairedVoiceAgent(
        testPath,
        origin,
        'peer/remote-host/agent-session',
        path,
        body ? 'POST' : 'GET',
        body,
        undefined,
        bindings,
        { ...testPeerRuntime, fetch: fetchImpl as typeof globalThis.fetch },
      );
    const poll = () => request('/live/agent/results?after=0');
    let now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      expect((await request('/live/agent')).status).toBe(200);
      expect(ops).toEqual(['authorize-binding', '/live/agent', 'verify-binding']);
      for (let tick = 0; tick < 60; tick++) {
        now += 5000;
        expect((await poll()).status).toBe(200);
        expect((await request('/live/agent/results/ack', '{}')).status).toBe(204);
      }
      expect(ops.filter((op) => op === 'renew-agent-session')).toHaveLength(12);
      expect(admitted).toHaveBeenCalledTimes(15);
      expect(ops.filter((op) => op === 'verify-session')).toHaveLength(1);
      value.pendingRequestIds.push('p');
      expect((await poll()).status).toBe(200);
      value.activeRuns.push({ runId: 'r' });
      expect((await poll()).status).toBe(200);
      value.cursor++;
      expect((await poll()).status).toBe(200);
      expect(ops.filter((op) => op === 'verify-session')).toHaveLength(4);
      value.events.push({ sequence: 1 });
      withdraw = true;
      expect((await poll()).status).toBe(403);
      expect(bindings.size).toBe(0);
      expect((await poll()).status).toBe(403);
      expect(ops.filter((op) => op === 'verify-session')).toHaveLength(5);
    } finally {
      clock.mockRestore();
      release();
      endpoint.close();
    }
  });

  it('revokes only the stale agent binding when the origin withdraws and re-grants access', async () => {
    const origin = home();
    const file = sessionPeerConfigPath(testPath, origin);
    const previous = fs.readFileSync(file);
    const peerAgents = registry();
    const release = registerVoicePeerAgent(
      peerAgents,
      'agent-session',
      { fetch: async () => Response.json({}) },
      'token',
    );
    const endpoint = createVoicePeerRelayApi(createVoicePeerRelayState(testPath, peerReplay(), testPeerRuntime)).start({
      scope: 'host',
      homeDirectory: home('remote-host'),
      peerAgents,
      onNotice: vi.fn(),
    });
    const bindings = createAgentBindings();
    const reference = 'peer/remote-host/agent-session';
    const revoked: string[] = [];
    const fetchImpl = async (url: URL, init: RequestInit) => {
      if (typeof init.body !== 'string') throw new Error('Expected a JSON request body.');
      const payload = JSON.parse(init.body);
      if (payload.operation === 'revoke-binding') {
        revoked.push(payload.destinationBinding);
        fs.writeFileSync(file, previous);
        await request();
      }
      return forward(endpoint, url, init);
    };
    vi.stubGlobal('fetch', fetchImpl);
    const request = () =>
      requestPairedVoiceAgent(testPath, origin, reference, '/live/agent', 'GET', undefined, undefined, bindings, {
        ...testPeerRuntime,
        fetch: fetchImpl as typeof globalThis.fetch,
      });
    try {
      expect((await request()).status).toBe(200);
      const stale = await bindings.get(reference)!.binding;
      fs.writeFileSync(file, JSON.stringify({ version: 1, hostId: 'local-host', peers: [] }));
      expect((await request()).status).toBe(403);
      expect(revoked).toEqual([stale.destinationBinding]);
      const successor = bindings.get(reference)!;
      expect((await successor.binding).destinationBinding).not.toBe(stale.destinationBinding);
      expect((await request()).status).toBe(200);
      expect(bindings.get(reference)).toBe(successor);
    } finally {
      endpoint.close();
      release();
    }
  });

  it('discards a buffered prepare on immediate grant withdrawal and fences that destination route', async () => {
    const origin = home();
    const destination = home('remote-host');
    const peerAgents = registry();
    const bindings = createAgentBindings();
    const agent = new LiveAgentSession('agent-session', 'token', liveAdmission('run'));
    const release = registerVoicePeerAgent(peerAgents, 'agent-session', agent, 'token');
    const endpoint = voicePeerRelayApi.start({
      scope: 'host',
      homeDirectory: destination,
      peerAgents,
      onNotice: vi.fn(),
    });
    const file = sessionPeerConfigPath(testPath, destination);
    const previous = fs.readFileSync(file);
    const route = { activationId: 'a', routeGeneration: 1, transactionId: 'tx' };
    let withdraw = true;
    const fetchImpl = async (url: URL, init: RequestInit) => {
      const response = await forward(endpoint, url, init);
      if (withdraw && url.pathname.endsWith('/peer-agent')) {
        expect(response.status).toBe(200);
        fs.writeFileSync(file, JSON.stringify({ version: 1, hostId: 'remote-host', peers: [] }));
        withdraw = false;
      }
      return response;
    };
    vi.stubGlobal('fetch', fetchImpl);
    const prepare = () =>
      requestPairedVoiceAgent(
        testPath,
        origin,
        'peer/remote-host/agent-session',
        '/live/agent/prepare',
        'POST',
        JSON.stringify(route),
        undefined,
        bindings,
        { ...testPeerRuntime, fetch: fetchImpl as typeof globalThis.fetch },
      );
    try {
      const denied = await prepare();
      expect(denied.status).toBe(403);
      expect(await denied.text()).not.toContain(agent.sessionIncarnation);
      expect(bindings.size).toBe(0);
      fs.writeFileSync(file, previous);
      expect((await prepare()).status).toBe(200);
    } finally {
      endpoint.close();
      release();
      agent.close();
    }
  });

  it('checks outbound grants, bounds responses, and forwards no bearer credentials', async () => {
    const directory = home();
    const peerAgents = registry();
    let oversized = false;
    const release = registerVoicePeerAgent(
      peerAgents,
      'agent-session',
      {
        fetch: async () =>
          oversized
            ? new Response('x'.repeat(130 * 1024))
            : Response.json({ available: true, sourceSessionId: 'agent-session' }),
      },
      'hub-token',
    );
    const api = voicePeerRelayApi.start({
      scope: 'host',
      homeDirectory: home('remote-host'),
      peerAgents,
      onNotice: vi.fn(),
    });
    const fetch = vi.fn(async (_url: URL, init: RequestInit) => {
      expect(init.headers).toBeInstanceOf(Headers);
      expect((init.headers as Headers).has('authorization')).toBe(false);
      return forward(api, _url, init);
    });
    vi.stubGlobal('fetch', fetch);
    await expect(
      requestPairedVoiceAgent(
        testPath,
        directory,
        'peer/remote-host/other',
        '/live/agent',
        'GET',
        undefined,
        undefined,
        undefined,
        { ...testPeerRuntime, fetch: fetch as typeof globalThis.fetch },
      ),
    ).rejects.toThrow('not granted');
    await expect(
      requestPairedVoiceAgent(
        testPath,
        directory,
        'peer/remote-host/agent-session',
        '/live/control',
        'GET',
        undefined,
        undefined,
        undefined,
        { ...testPeerRuntime, fetch: fetch as typeof globalThis.fetch },
      ),
    ).rejects.toThrow('Invalid');
    const response = await requestPairedVoiceAgent(
      testPath,
      directory,
      'peer/remote-host/agent-session',
      '/live/agent',
      'GET',
      undefined,
      undefined,
      undefined,
      { ...testPeerRuntime, fetch: fetch as typeof globalThis.fetch },
    );
    expect(await response.json()).toMatchObject({ sourceSessionId: 'agent-session' });
    expect(fetch).toHaveBeenCalledTimes(3);
    oversized = true;
    expect(
      (
        await requestPairedVoiceAgent(
          testPath,
          directory,
          'peer/remote-host/agent-session',
          '/live/agent',
          'GET',
          undefined,
          undefined,
          undefined,
          { ...testPeerRuntime, fetch: fetch as typeof globalThis.fetch },
        )
      ).status,
    ).toBe(502);
    release();
    api.close();
  });
  it('routes local to paired and back through real signed agent adapters without restarting live media', async () => {
    const originHome = home();
    const destinationHome = home('remote-host');
    const originReceipts = createRequestReceipts({
      storage: createNodeSessionStorage({ sessionsRoot: path.join(originHome, 'receipts') }),
    });
    const destinationReceipts = createRequestReceipts({
      storage: createNodeSessionStorage({ sessionsRoot: path.join(destinationHome, 'receipts') }),
    });
    const peerAgents = registry();
    const nativeAdmission = vi.fn(liveAdmission('remote-run'));
    const local = new LiveAgentSession('local-source', 'origin-hub-token', liveAdmission('run-1'));
    const remote = new LiveAgentSession('agent-session', 'destination-hub-token', nativeAdmission);
    const unregister = registerVoicePeerAgent(peerAgents, 'agent-session', remote, 'destination-hub-token');
    const endpoint = voicePeerRelayApi.start({
      scope: 'host',
      homeDirectory: destinationHome,
      peerAgents,
      requestReceipts: destinationReceipts.receipts,
      onNotice: vi.fn(),
    });
    const relay = vi.fn(async (url: URL, init: RequestInit) => {
      return forward(endpoint, url, init);
    });
    vi.stubGlobal('fetch', relay);
    const start = vi.fn(async () => undefined);
    const stop = vi.fn(async () => undefined);
    const broker = {
      handoffRealtime: vi.fn(),
      browserConnected: true,
      ownsBrowser: vi.fn(() => true),
      realtimeActive: true,
      close: vi.fn(),
      live: {
        start,
        stop,
        send: vi.fn(async () => undefined),
        control: vi.fn(async () => undefined),
        poll: vi.fn(async (activationId: string) => ({
          activationId,
          state: 'active' as const,
          cursor: 0,
          events: [],
          browser: { connection: 'connected' as const, listening: true, speaking: false, muted: false },
        })),
      },
    } as unknown as VoiceMediaBroker;
    const companion = new GlobalLiveCompanion({
      broker,
      receipts: originReceipts.receipts,
      hostPath: testPath,
      peerRuntime: { ...testPeerRuntime, fetch: relay as typeof globalThis.fetch },
      homeDirectory: originHome,
      onNotice: vi.fn(),
    });
    companion.bind({
      directEvents: testDirectEvents,
      sessions: () => [{ sessionId: 'local-source', cwd: '/work' }],
      onNotice: vi.fn(),
      requestSessionApi: async (
        scope: { sessionId: string },
        request: { path: string; method: string; body?: string },
      ) => {
        if (scope.sessionId !== 'local-source') return Response.json({ error: 'Not found.' }, { status: 404 });
        return local.fetch(
          new Request(`http://origin.local${request.path}`, {
            method: request.method,
            headers: { authorization: 'Bearer origin-hub-token' },
            ...(request.body === undefined ? {} : { body: request.body }),
          }),
        );
      },
    } as GlobalLiveAgentHost);
    try {
      await companion.activate('local-source');
      await vi.waitFor(() => expect(companion.status.state).toBe('active'));
      expect(await companion.handoff('local-source', 'peer/remote-host/agent-session', 'transfer-1')).toBe(true);
      expect(companion.status.activeSessionId).toBe('peer/remote-host/agent-session');
      expect(remote.selectedRoute).toBeDefined();
      expect(remote.nativeTransferAllowed).toBe(false);
      const internal = companion as unknown as {
        admit(requestId: string, text: string): Promise<string>;
        pollAgentResults(route: LiveAgentRoute): Effect.Effect<boolean, Error>;
        route: LiveAgentRoute;
      };
      expect(await internal.admit('provider-1', 'Talk to the paired Pi agent')).toBe('submitted');
      remote.onRunStart({ runId: 'remote-run' });
      remote.onTurnEnd({
        runId: 'remote-run',
        turnId: 'turn-1',
        message: {
          role: 'assistant',
          stopReason: 'stop',
          content: [{ type: 'text', text: 'Paired answer.' }],
        },
      });
      remote.onSettled({ runId: 'remote-run' });
      expect(await Effect.runPromise(internal.pollAgentResults(internal.route))).toBe(false);
      expect(nativeAdmission).toHaveBeenCalledExactlyOnceWith(
        'Talk to the paired Pi agent',
        undefined,
        expect.objectContaining({ requestId: 'provider-1' }),
      );
      expect(await companion.handoff('peer/remote-host/agent-session', 'local-source', 'transfer-2')).toBe(true);
      expect(companion.status.activeSessionId).toBe('local-source');
      expect(start).toHaveBeenCalledOnce();
      expect(stop).not.toHaveBeenCalled();
      expect(relay).toHaveBeenCalled();
    } finally {
      await companion.close();
      endpoint.close();
      unregister();
      local.close();
      remote.close();
      await originReceipts.close();
      await destinationReceipts.close();
    }
    expect(stop).toHaveBeenCalledOnce();
  });
});
