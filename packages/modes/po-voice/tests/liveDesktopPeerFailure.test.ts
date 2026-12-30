import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import { LIVE_COMPUTER_USE_CONTRACT } from '@agimon-ai/po-core/liveDesktop';
import type { PoPeerAgentRegistry } from '@agimon-ai/po-core/packageApi';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { peerRequestHeaders, sessionPeerConfigPath, type SessionPeer } from '@agimon-ai/po-network';
import { Effect, Scope, Exit } from 'effect';
import { expect, it, vi } from 'vitest';

import { VOICE_LIVE_CONTRACT } from '../src/schemas/contracts';
import { VoiceMediaBroker } from '../src/services/clientMediaApi';
import type { GlobalLiveAgentEndpoint } from '../src/services/globalLiveCompanion/type';
import { createVoicePeerRelayApi, createVoicePeerRelayState } from '../src/services/voicePeerRelay';
import { createVoiceServer } from '../src/services/voiceServer';
import { peerReplay, readTestPeerConfig } from './peerReplay';
import { testDirectEvents } from './support';

const platform = createNodePlatform();
const testPath = platform.path;
const testPeerRuntime = { hostCrypto: platform.hostCrypto, readPeerConfig: readTestPeerConfig(testPath) };

it('a signed paired session reaches the mounted voice server but cannot plan, approve or dispatch desktop work', async () => {
  const sessionId = 'work';
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-peer-'));
  const peer: SessionPeer = {
    hostId: 'source',
    url: 'https://source.example.test/',
    secret: 'fixture-only-secret-with-thirty-two-characters',
    allowedSessionIds: [],
    allowedVoiceSessionIds: [sessionId],
  };
  const file = sessionPeerConfigPath(testPath, directory);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify({ version: 1, hostId: 'destination', peers: [peer] }), { mode: 0o600 });
  let registered: ReturnType<PoPeerAgentRegistry['get']>;
  const peerAgents: PoPeerAgentRegistry = {
    register(id, agent, hubToken) {
      expect(id).toBe(sessionId);
      registered = { fetch: (request) => agent.fetch(request), hubToken };
      return () => {
        registered = undefined;
      };
    },
    get: (id) => (id === sessionId ? registered : undefined),
  };
  const host = {
    context: {
      cwd: directory,
      repoRoot: directory,
      sessionId,
      environment: {},
      selection: { preset: 'copilot', activeLayers: [], domains: [] },
      client: { notify: vi.fn(), setStatus: vi.fn() },
      session: {},
    },
    assertActive: vi.fn(),
    registerResource: vi.fn(() => ({ dispose: vi.fn() })),
  } as unknown as PoHeadlessHostService;
  const broker = new VoiceMediaBroker({ directEvents: testDirectEvents, sessionId, clientConnectWaitMs: 0 });
  const voice = createVoiceServer(host, broker, directory, 'hub', peerAgents, undefined, () => ({
    projectTrust: 'ask',
  }));
  const scope = await Effect.runPromise(Scope.make());
  const api = createVoicePeerRelayApi(createVoicePeerRelayState(testPath, peerReplay(), testPeerRuntime)).start({
    scope: 'host',
    homeDirectory: directory,
    peerAgents,
    onNotice: vi.fn(),
  });
  const desktop = { status: vi.fn(), context: vi.fn(), readScreen: vi.fn(), proposeAct: vi.fn() };
  let local!: GlobalLiveAgentEndpoint;
  const attach = vi.fn((_id: string, endpoint: GlobalLiveAgentEndpoint) => {
    local = endpoint;
    return () => {};
  });
  try {
    await Effect.runPromise(
      voice
        .mount({
          resolve: (token: unknown) => (token === LIVE_COMPUTER_USE_CONTRACT ? desktop : undefined),
          follow: (token: unknown, listener: (value: unknown) => () => void) =>
            token === VOICE_LIVE_CONTRACT ? listener({ attach }) : () => {},
          provide: async () => async () => {},
        } as never)
        .pipe(Effect.provideService(Scope.Scope, scope)),
    );
    expect(local.desktop).toBe(desktop);
    const plan = vi.spyOn(local, 'planLive');
    const propose = vi.spyOn(local, 'proposeLive');
    const send = (route: string, input: object) => {
      const body = JSON.stringify({ ...input, sessionId, nonce: crypto.randomUUID() });
      return api.fetch(
        new Request('http://peer' + route, {
          method: 'POST',
          body,
          headers: peerRequestHeaders('source', peer, 'POST', route, body, undefined, platform.hostCrypto),
        }),
      );
    };
    const auth = await send('/peer', { operation: 'authorize-binding', scopeKind: 'agent' });
    expect(auth.status).toBe(200);
    const { destinationBinding } = (await auth.json()) as { destinationBinding: string };
    const request = (path: string, input?: object) =>
      send('/peer-agent', {
        destinationBinding,
        path,
        method: input ? 'POST' : 'GET',
        body: input ? JSON.stringify(input) : '',
      });
    expect((await request('/live/agent')).status).toBe(200);
    const forged = {
      activationId: 'live',
      routeGeneration: 1,
      transactionId: 'tx',
      transcript: 'Open Notifications',
      grantId: 'g',
      epoch: 1,
      requestId: 'peer',
      action: { kind: 'computer', action: { kind: 'press' } },
      approved: true,
    };
    expect((await request('/live/agent/prepare', forged)).status).toBe(200);
    for (const path of ['/live/agent/plan', '/live/agent/propose', '/live/agent/approve'])
      expect((await request(path, forged)).status).toBe(400);
    expect(plan).not.toHaveBeenCalled();
    expect(propose).not.toHaveBeenCalled();
    for (const spy of Object.values(desktop)) expect(spy).not.toHaveBeenCalled();
  } finally {
    api.close();
    await Effect.runPromise(Scope.close(scope, Exit.void));
    await voice.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
