import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { PO_CONFIG_CONTRACT, PO_HOST_CONFIG_CONTRACT } from '@agimon-ai/po-config';
import { PoHeadlessHost, type PoHeadlessActivity, type PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import { PO_HELP_WHEN } from '@agimon-ai/po-core/help';
import { poHubMediaIdentity, type PoHubChannelHost } from '@agimon-ai/po-core/hubChannel';
import { createProviderCapabilities } from '@agimon-ai/po-core/modelGateway';
import type { PoPeerAgentRegistry } from '@agimon-ai/po-core/packageApi';
import {
  loadServerPackages,
  PO_DESKTOP_REVOCATION_CONTRACT,
  PO_HOST_CRYPTO_CONTRACT,
  PO_HOST_MEDIA_RELEASE_CONTRACT,
  PO_HOST_RUNTIME_CONTRACT,
  PO_WORKER_THREADS_CONTRACT,
  PoServerScope,
  type PoServerHostService,
} from '@agimon-ai/po-core/serverPlugin';
import {
  CODEX_PROVIDER_ID,
  PO_CODEX_CONNECTOR_SCOPES,
  PO_PROVIDER_CAPABILITIES_CONTRACT,
} from '@agimon-ai/po-core/sharedModels';
import { createNodePlatform, createNodePlatformBaseLayer } from '@agimon-ai/po-host-node';
import { PO_MODE_CATALOG_CONTRACT, type ModeCatalogService } from '@agimon-ai/po-mode';
import { Context, Effect, Layer, Logger, References, Tracer } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { serverPlugin as voiceServerPlugin } from '../../../generated/server';
import { VoiceMediaBroker } from '../../../src/services/clientMediaApi';
import * as realtimeRuntime from '../../../src/services/realtimeRuntime';
import { TranscriberRegistry } from '../../../src/services/whisper';
import { VOICE_MEDIA_PROTOCOL_VERSION } from '../../../src/types/clientMedia';
import { testClientMetadataHeaders, testMediaRegistration } from '../../support';

type MountedApi = Parameters<PoServerHostService['registerApi']>[0];
type MountedChannel = Parameters<PoServerHostService['registerChannel']>[0];
type TestPlatform = Parameters<PoServerScope['serve']>[0]['platform'];

let cachedWorkerThreads: TestPlatform['workerThreads'];

async function testNodePlatform(): Promise<TestPlatform> {
  if (!cachedWorkerThreads) {
    const nodeContext = await Effect.runPromise(Effect.scoped(Layer.build(createNodePlatformBaseLayer())));
    cachedWorkerThreads = Context.getUnsafe(nodeContext as Context.Context<never>, PO_WORKER_THREADS_CONTRACT);
  }
  return {
    ...createNodePlatform(),
    workerThreads: cachedWorkerThreads,
  };
}

const scopes: PoServerScope[] = [];
afterEach(async () => {
  for (const scope of scopes.splice(0)) await scope.dispose();
});

async function installVoice(scope: PoServerScope) {
  const url = new URL('../../../generated/server.ts', import.meta.url);
  const source = { module: fileURLToPath(url), url: url.href };
  const packageName = '@agimon-ai/po-voice';
  const { packages } = await loadServerPackages(scope.level, {
    entries: [
      {
        ...source,
        packageName,
        entry: './generated/server.ts',
        scopes: ['host', 'workspace', 'session'],
        owners: [{ preset: 'test', layer: 'default' }],
        required: true,
      },
    ],
    preset: 'test',
    activeLayers: [],
    trustedParticipantSources: new Map([[packageName, source]]),
  });
  expect(await scope.install(packages)).toEqual([packageName]);
}

async function hostContext(scope: PoServerHostService['scope']) {
  const registered: MountedApi[] = [];
  const channels: MountedChannel[] = [];
  const state = { disposed: 0 };
  const admitPrompt = vi.fn(async () => undefined);
  const changeSelection = vi.fn(async () => undefined);
  const registerTool = vi.fn(() => ({ dispose() {} }));
  const registerResource = vi.fn((_resource: Parameters<PoHeadlessHostService['registerResource']>[0]) => ({
    dispose() {},
  }));
  const entriesNewestFirst = vi.fn(async function* () {
    yield { type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'Saved answer.' }] } };
  });
  // Idempotent like a real registration: the scope's host and the plugin lifecycle both dispose it.
  const registration = () => {
    let released = false;
    return {
      mounted: true,
      dispose() {
        if (released) return;
        released = true;
        state.disposed += 1;
      },
    };
  };
  const peerAgents = new Map<string, { fetch(request: Request): Promise<Response>; hubToken: string }>();
  const peerRegistry: PoPeerAgentRegistry = {
    register(sessionId, agent, hubToken) {
      if (peerAgents.has(sessionId)) throw new Error('Duplicate Voice agent.');
      const entry = { fetch: (request: Request) => agent.fetch(request), hubToken };
      peerAgents.set(sessionId, entry);
      return () => {
        if (peerAgents.get(sessionId) === entry) peerAgents.delete(sessionId);
      };
    },
    get: (sessionId) => peerAgents.get(sessionId),
  };
  const host: PoServerHostService = {
    scope,
    context: {
      locality: 'local',
      homeDirectory: '/tmp/voice-plugin-test-home',
      sessionId: 'fixture',
      hubToken: 'fixture-hub-token',
      peerAgents: peerRegistry,
      directEvents: { publish() {}, subscribe: () => () => undefined, close() {} },
    } as unknown as PoServerHostService['context'],
    registerApi(api) {
      registered.push(api);
      return registration();
    },
    registerChannel(channel) {
      channels.push(channel);
      return registration();
    },
    registerMethod() {
      return { dispose: () => undefined };
    },
    mounted() {
      return registered.map((mounted) => mounted.basePath);
    },
    mountedChannels() {
      return [];
    },
  };
  const agent = {
    context: {
      cwd: '/tmp',
      repoRoot: '/tmp',
      sessionId: 'fixture',
      environment: {},
      selection: { state: {} },
      client: { setStatus() {}, notify() {} },
      session: { admitPrompt, entriesNewestFirst },
    },
    forOwner: () => agent,
    registerCommand: () => ({ dispose() {} }),
    registerResource,
    registerTool,
    registerToolRestriction: () => ({ dispose() {} }),
    // A running session starts its activities; the core mounts a session API through one.
    registerActivity: (activity: PoHeadlessActivity) => {
      const stop = Promise.resolve(activity.start(agent.context as never));
      return { dispose: () => void stop.then((cleanup) => cleanup?.()) };
    },
    changeSelection,
    subscribeSelection: () => () => undefined,
    registerHook: () => ({ dispose() {} }),
    assertActive() {},
  } as unknown as PoHeadlessHostService;
  /** Opens a session scope serving this host, with the agent and a mode catalog bound, and installs Voice. */
  let withdrawConfig: () => Promise<void>;
  const installSession = async (platform?: TestPlatform) => {
    const resolvedPlatform = platform ?? (await testNodePlatform());
    const session = await PoServerScope.open('session');
    scopes.push(session);
    await session.serve({ host, platform: resolvedPlatform });
    await session.bind(PoHeadlessHost, agent);
    withdrawConfig = await session.bind(PO_CONFIG_CONTRACT, {
      getSnapshot: () => ({ settings: { projectTrust: 'ask' } }),
    } as never);
    await session.bind(PO_MODE_CATALOG_CONTRACT, {
      registerOwner: () => ({ publish() {}, dispose() {} }),
    } as unknown as ModeCatalogService);
    await installVoice(session);
    // Activities start asynchronously; the APIs mount once they have.
    await vi.waitFor(() => expect(registered.length).toBeGreaterThanOrEqual(2));
    return async () => {
      await session.uninstall([voiceServerPlugin.name]);
    };
  };
  return {
    installSession,
    withdrawConfig: () => withdrawConfig(),
    host,
    registered,
    channels,
    state,
    peerAgents,
    admitPrompt,
    entriesNewestFirst,
    changeSelection,
    registerTool,
    registerResource,
  };
}

describe('voiceServerPlugin', () => {
  it('declares protected media dependencies and waits for the agent on the session root', () => {
    expect(voiceServerPlugin.host?.roots[0]?.inject).toEqual([
      PO_HOST_CRYPTO_CONTRACT,
      PO_HOST_RUNTIME_CONTRACT,
      PO_HOST_MEDIA_RELEASE_CONTRACT,
      PO_DESKTOP_REVOCATION_CONTRACT,
    ]);
    expect(voiceServerPlugin.session?.roots[0]?.inject).toEqual([
      PoHeadlessHost,
      PO_HOST_CRYPTO_CONTRACT,
      PO_HOST_RUNTIME_CONTRACT,
      PO_HOST_MEDIA_RELEASE_CONTRACT,
      PO_WORKER_THREADS_CONTRACT,
    ]);
  });

  it('registers the voice session API on the session scope', async () => {
    const harness = await hostContext('session');

    const dispose = await harness.installSession();

    // Mount order follows activity start order, so only the set is asserted.
    expect(harness.registered.map((api) => api.basePath).sort()).toEqual(['voice', 'voice-media']);
    expect(harness.channels.map((channel) => channel.frameType)).toEqual([
      'voice_media_wake',
      'voice_receipt',
      'voice_dictation',
    ]);
    expect(harness.peerAgents.get('fixture')?.hubToken).toBe('fixture-hub-token');
    expect(
      (
        await harness.peerAgents.get('fixture')?.fetch(
          new Request('http://voice.test/live/agent', {
            headers: { authorization: 'Bearer fixture-hub-token' },
          }),
        )
      )?.status,
    ).toBe(200);
    await dispose();
    expect(harness.peerAgents.has('fixture')).toBe(false);
  });

  it('mounts the model guide only in Help alongside the separate Voice skill', async () => {
    const harness = await hostContext('session');
    const dispose = await harness.installSession();
    expect(harness.registerResource).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'help-how-to-voice',
        kind: 'skill',
        when: PO_HELP_WHEN,
        relations: [
          { kind: 'references', skill: 'help-how-to-config' },
          { kind: 'references', skill: 'po-use-voice' },
        ],
      }),
    );
    expect(harness.registerResource).toHaveBeenCalledWith(expect.objectContaining({ name: 'po-use-voice' }));
    await dispose();
  });

  it('reads host-only Live settings across withdrawal and rebinding', async () => {
    const host = await PoServerScope.open('host');
    scopes.push(host);
    const settings = realtimeRuntime.voiceHostSettings(host);
    const path = '/not-on-disk/config.yaml';
    const bind = (model: string) =>
      host.bind(PO_HOST_CONFIG_CONTRACT, {
        path,
        global: async () => {
          throw new Error('Live must not read portable settings');
        },
        read: async () => ({ path, text: undefined, settings: { projectTrust: 'ask', voice: { live: { model } } } }),
      });
    const withdraw = await bind('first');
    expect((await settings()).voice?.live?.model).toBe('first');
    await withdraw();
    await expect(settings()).rejects.toThrow('injected host configuration');
    await bind('second');
    expect((await settings()).voice?.live?.model).toBe('second');
  });

  it('uses the current mounted snapshot for readiness and manual uploads across withdrawal and rebinding', async () => {
    const harness = await hostContext('session');
    const dispose = await harness.installSession();
    const session = scopes[0]!;
    const api = (name: string) =>
      harness.registered
        .find((candidate) => candidate.basePath === name)!
        .start({ scope: 'session', onNotice: () => undefined });
    const voice = api('voice');
    const media = api('voice-media');
    const status = () =>
      voice.fetch(new Request('http://voice/status', { headers: testClientMetadataHeaders('device') }));
    const upload = () =>
      media.fetch(
        new Request('http://voice/manual/transcribe', {
          method: 'POST',
          headers: { 'content-type': 'audio/wav', 'x-po-audio-duration-ms': '1000' },
          body: new Uint8Array([1]),
        }),
      );
    const select = vi.spyOn(TranscriberRegistry.prototype, 'select').mockImplementation(() => {
      throw new Error('no executable');
    });
    let language = 'vi';
    const bind = () =>
      session.bind(PO_CONFIG_CONTRACT, {
        getSnapshot: () => ({
          settings: {
            projectTrust: 'ask',
            voice: {
              language,
              autoCapture: { model: 'provider/test', tts: { engine: 'macos-say', voice: 'configured' } },
            },
          },
          harness: { profileVoice: { voice: 'ignored' } },
        }),
      } as never);
    try {
      await harness.withdrawConfig();
      const withdraw = await bind();
      await status();
      language = 'en';
      await upload();
      expect(select.mock.calls.map(([config]) => config.language)).toEqual(['vi', 'en']);
      expect(select.mock.calls[1]![0].autoCapture?.tts.voice).toBe('configured');
      await withdraw();
      expect((await status()).status).toBe(503);
      expect((await upload()).status).toBe(503);
      expect(select).toHaveBeenCalledTimes(2);
      language = 'zh';
      await bind();
      await upload();
      await status();
      expect(select.mock.calls.map(([config]) => config.language)).toEqual(['vi', 'en', 'zh', 'zh']);
    } finally {
      select.mockRestore();
      voice.close();
      media.close();
      await dispose();
    }
  });

  it('rejects peer admission without host authority and reads outcomes from durable session history', async () => {
    const harness = await hostContext('session');
    const dispose = await harness.installSession();
    const agent = harness.peerAgents.get('fixture')!;
    const headers = { authorization: 'Bearer fixture-hub-token' };
    const call = (path: string, body?: object) =>
      agent.fetch(
        new Request(`http://voice.test/live/agent${path}`, {
          headers,
          ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
        }),
      );
    const ready = (await (await call('')).json()) as { sessionIncarnation: string };
    const route = {
      activationId: 'activation',
      routeGeneration: 1,
      transactionId: 'tx',
      sessionIncarnation: ready.sessionIncarnation,
    };
    await call('/prepare', route);
    expect(
      (
        await call('/select', {
          ...route,
          nativeTransferAllowed: true,
          catalog: { revision: 'catalog', targets: [{ order: 1, label: 'Target' }] },
        })
      ).status,
    ).toBe(200);
    const guidance = harness.registerResource.mock.calls.find(([resource]) => resource.name === 'po-voice-reply')?.[0];
    expect(guidance).toMatchObject({ kind: 'context', requestTail: true });
    const liveGuidance = await guidance?.read({} as never);
    expect(liveGuidance).toContain('Live Voice is active for this session');
    expect(liveGuidance).toContain('speaks your final answer');
    // Live does not enter the legacy mode, which excludes ask_user_question.
    expect(harness.changeSelection).not.toHaveBeenCalled();
    expect(harness.registerTool).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'transfer_voice', when: undefined }),
    );
    expect(harness.registerResource).toHaveBeenCalledWith(expect.objectContaining({ name: 'po-use-live-voice' }));

    expect(
      (
        await call('/admit', {
          ...route,
          requestId: 'voice',
          transcript: 'Continue',
          recentTranscript: 'Please continue',
          intent: 'immediate',
        })
      ).status,
    ).toBe(503);
    expect(harness.admitPrompt).not.toHaveBeenCalled();
    expect(await (await call('/outcome')).json()).toEqual({ text: 'Saved answer.' });
    expect(harness.entriesNewestFirst).toHaveBeenCalledWith({ type: 'message' });
    await dispose();
  });

  it('unregisters the session APIs and channels when the host disposes the plugin', async () => {
    const harness = await hostContext('session');

    await (
      await harness.installSession()
    )();

    expect(harness.state.disposed).toBe(5);
  });

  it('borrows host logging for session recording failures without changing the outcome or flushing the host', async () => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const harness = await hostContext('session');
    const flush = vi.fn(async () => undefined);
    const logged = vi.fn((_message: unknown, _attributes: unknown) => {
      throw new Error('logger unavailable');
    });
    const dispose = await harness.installSession({
      ...(await testNodePlatform()),
      telemetry: {
        tracer: Tracer.nativeTracer,
        logger: Logger.make(({ message, fiber }) => logged(message, fiber.getRef(References.CurrentLogAnnotations))),
        minimumLogLevel: 'debug',
        endpointSource: 'none',
        flush,
      },
    });
    const api = harness.registered
      .find((candidate) => candidate.basePath === 'voice')
      ?.start({
        scope: 'session',
        onNotice: () => undefined,
      });
    if (!api) throw new Error('Session Voice API missing.');
    const media = harness.registered
      .find((candidate) => candidate.basePath === 'voice-media')!
      .start({ scope: 'session', onNotice: () => undefined });
    const registration = testMediaRegistration('principal');
    const transport = { resolveMediaRegistration: () => registration };
    const headers = testClientMetadataHeaders(registration.instanceId);
    try {
      const connected = await media.fetch(
        new Request('http://voice.test/client/connect', {
          method: 'POST',
          headers,
          body: JSON.stringify({
            clientId: registration.instanceId,
            connectionId: registration.mediaConnectionId,
            version: VOICE_MEDIA_PROTOCOL_VERSION,
            clientKind: 'browser',
            controlLocation: 'remote',
            capabilities: {
              capture: false,
              playback: false,
              captureActivity: false,
              autonomousOrchestration: false,
              realtime: true,
            },
          }),
        }),
        undefined,
        transport,
      );
      expect(connected.status, await connected.text()).toBe(200);
      logged.mockClear();
      const response = await api.fetch(
        new Request('http://voice.test/control', {
          method: 'POST',
          headers,
          body: JSON.stringify({ action: 'manual' }),
        }),
        undefined,
        transport,
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ manual: 'idle' });
      expect(logged).toHaveBeenCalledTimes(2);
      expect(logged).toHaveBeenCalledWith(['po_voice.recording_failed'], {});
      expect(logged).toHaveBeenCalledWith(['po_voice.http'], {
        op: 'voice_control',
        'http.operation': 'voice_control',
        status: 200,
        duration_ms: expect.any(Number),
      });
      expect(warning).toHaveBeenCalledExactlyOnceWith('Voice telemetry export failed (Error).');
    } finally {
      warning.mockRestore();
      media.close();
      api.close();
      await dispose();
    }
    expect(flush).not.toHaveBeenCalled();
  });
  it('keeps the native transfer route hub-authenticated on the global mount', async () => {
    const harness = await hostContext('host');
    const scope = await PoServerScope.open('host');
    scopes.push(scope);
    const spans: Tracer.Span[] = [];
    const flush = vi.fn(async () => undefined);
    await scope.serve({
      host: harness.host,
      platform: {
        ...createNodePlatform(),
        telemetry: {
          tracer: Tracer.make({
            span: (options) => {
              const span = Tracer.nativeTracer.span(options);
              spans.push(span);
              return span;
            },
          }),
          logger: Logger.make(() => undefined),
          endpointSource: 'none',
          flush,
        },
      },
    });
    const caps = createProviderCapabilities();
    await scope.bind(PO_PROVIDER_CAPABILITIES_CONTRACT, caps);
    await installVoice(scope);
    expect(caps.requestsFor(CODEX_PROVIDER_ID)).toEqual([
      {
        providerId: CODEX_PROVIDER_ID,
        pluginId: '@agimon-ai/po-voice',
        capability: 'connectors',
        scopes: [...PO_CODEX_CONNECTOR_SCOPES].sort(),
      },
    ]);
    const api = harness.registered
      .find((candidate) => candidate.basePath === 'voice')
      ?.start({
        scope: 'host',
        hubToken: 'fixture-hub-token',
        homeDirectory: '/tmp/voice-plugin-test-home',
        onNotice: () => undefined,
      });
    if (!api) throw new Error('Global Voice API missing.');
    const transport = { resolveMediaRegistration: () => testMediaRegistration('principal') };
    const call = (token?: string, body: unknown = {}) =>
      api.fetch(
        new Request('http://voice.test/live/native-transfer', {
          method: 'POST',
          ...(token ? { headers: { ...testClientMetadataHeaders('tab'), authorization: `Bearer ${token}` } } : {}),
          body: JSON.stringify(body),
        }),
        undefined,
        transport,
      );
    expect((await call()).status).toBe(401);
    expect((await call('wrong')).status).toBe(401);
    expect(spans).toHaveLength(0);
    const malformed = new Request('http://voice.test/live/native-transfer', {
      method: 'POST',
      headers: { ...testClientMetadataHeaders('tab'), authorization: 'Bearer fixture-hub-token' },
      body: '{private-media-sentinel',
    });
    const decode = vi.spyOn(malformed, 'json');
    expect((await api.fetch(malformed.clone())).status).toBe(403);
    const response = await api.fetch(malformed, undefined, transport);
    expect(decode).toHaveBeenCalledOnce();
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Invalid native Voice transfer.' });
    expect((await call('fixture-hub-token')).status).toBe(400);
    expect(
      (
        await call('fixture-hub-token', {
          sourceSessionId: 'fixture',
          activationId: 'activation',
          routeGeneration: 1,
          sessionIncarnation: 'incarnation',
          ordinal: 1,
          catalogRevision: 'catalog-1',
        })
      ).status,
    ).toBe(403);
    api.close();
    await scope.dispose();
    expect(caps.requestsFor(CODEX_PROVIDER_ID)).toEqual([]);
    const decoded = spans.filter((span) => span.name === 'po_voice.native_transfer.decode');
    expect(decoded).toHaveLength(3);
    expect(decoded[0]?.status).toMatchObject({ _tag: 'Ended', exit: { _tag: 'Failure' } });
    expect(decoded.every((span) => span.attributes.size === 0)).toBe(true);
    const exits = decoded.map((span) => (span.status._tag === 'Ended' ? span.status.exit : undefined));
    expect(JSON.stringify(exits)).not.toMatch(/private-media-sentinel|fixture-hub-token/);
    expect(flush).not.toHaveBeenCalled();
  });

  it('resolves Live agents through the hub even when narrower media-wake channels own their sessions', async () => {
    const home = await mkdtemp(join(tmpdir(), 'voice-mapped-plugin-'));
    await mkdir(join(home, '.po', 'voice'), { recursive: true });
    await writeFile(
      join(home, '.po', 'voice', 'device-orchestrators.json'),
      JSON.stringify({ 'test-device': 'voice' }),
    );
    const createRuntime = realtimeRuntime.createRealtimeRuntime;
    const runtime = vi.spyOn(realtimeRuntime, 'createRealtimeRuntime').mockImplementation((options) => ({
      ...createRuntime(options),
      readiness: async () => true,
    }));
    const media = vi.spyOn(VoiceMediaBroker.prototype, 'browserConnected', 'get').mockReturnValue(true);
    const harness = await hostContext('host');
    (harness.host.context as { homeDirectory?: string }).homeDirectory = home;
    const requestSessionApi = vi.fn(async () => Response.json({ available: false }));
    // Live binds to the selected session, whose plugin is reached through the hub; the legacy map is ignored.
    const actor = { kind: 'member', issuer: 'issuer', subject: 'alice', orgIncarnation: 1 } as const;
    const registration = testMediaRegistration(poHubMediaIdentity(actor, 'host-a')!.verifiedPrincipal, {
      instanceId: 'fixture-browser',
      mediaConnectionId: 'fixture-connection:1',
    });
    const transport = { resolveMediaRegistration: () => registration };
    const fixture = { sessionId: 'fixture', cwd: '/tmp' };
    const sources: ReturnType<MountedChannel['start']>[] = [];
    const scope = await PoServerScope.open('host');
    let api: ReturnType<MountedApi['start']> | undefined;
    try {
      (harness.host.context as { requestReceipts?: unknown }).requestReceipts = {
        lookup: vi.fn(),
        reserve: vi.fn(),
        finish: vi.fn(),
      };
      await scope.serve({ host: harness.host, platform: createNodePlatform() });
      await installVoice(scope);
      for (const channel of harness.channels) {
        sources.push(
          channel.start({
            // The global wake channel is shadowed by the workspace/session mount.
            sessions: () => (channel.frameType === 'voice_media_wake' ? [] : [fixture]),
            directEvents: { publish() {}, subscribe: () => () => undefined, close() {} },
            publish() {},
            onNotice() {},
            mediaConnection: () => ({
              connectionId: registration.hubConnectionId,
              humanActor: actor,
              canInteract: (id) => id === fixture.sessionId,
            }),
            requestSessionApi,
          } satisfies PoHubChannelHost),
        );
      }
      api = harness.registered
        .find((candidate) => candidate.basePath === 'voice')
        ?.start({
          scope: 'host',
          homeDirectory: '/tmp/voice-plugin-test-home',
          hubToken: 'fixture-hub-token',
          onNotice() {},
        });
      if (!api) throw new Error('Global Voice API missing.');
      const browser = { clientId: 'fixture-browser', connectionId: 'fixture-connection:1' };
      const media = harness.registered
        .find((candidate) => candidate.basePath === 'voice-media')
        ?.start({
          scope: 'host',
          homeDirectory: '/tmp/voice-plugin-test-home',
          hubToken: 'fixture-hub-token',
          clientDevices: {
            get: async (deviceId) => ({
              deviceId,
              deviceName: 'Test device',
              clientKind: 'web',
              nameUpdatedAt: 0,
              firstSeen: 0,
              lastSeen: 0,
            }),
            list: async () => [],
            observe: async (metadata) => ({ ...metadata, firstSeen: 0, lastSeen: 0 }),
            rename: async () => undefined,
            flush: async () => undefined,
          },
          onNotice() {},
        });
      if (!media) throw new Error('Global media API missing.');
      const connected = await media.fetch(
        new Request('http://voice.test/client/connect', {
          method: 'POST',
          headers: testClientMetadataHeaders(browser.clientId),
          body: JSON.stringify({
            ...browser,
            version: VOICE_MEDIA_PROTOCOL_VERSION,
            clientKind: 'browser',
            controlLocation: 'remote',
            capabilities: {
              capture: false,
              playback: false,
              captureActivity: false,
              autonomousOrchestration: false,
              realtime: true,
            },
          }),
        }),
        undefined,
        transport,
      );
      expect(connected.status).toBe(200);
      const response = await api.fetch(
        new Request('http://voice.test/live/control', {
          method: 'POST',
          headers: testClientMetadataHeaders(browser.clientId),
          body: JSON.stringify({ action: 'activate', sessionId: 'fixture', browser }),
        }),
        undefined,
        transport,
      );
      expect(requestSessionApi, await response.clone().text()).toHaveBeenCalledWith(fixture, {
        basePath: 'voice',
        path: '/live/agent',
        method: 'GET',
        headers: testClientMetadataHeaders(browser.clientId),
      });
      // Agent readiness still gates activation after the session resolves.
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ error: 'The selected Pi agent cannot accept live Voice requests.' });
      const passedTimingSafeEqual = runtime.mock.calls[0]?.[0]?.timingSafeEqual;
      expect(passedTimingSafeEqual).toBeTypeOf('function');
      expect(passedTimingSafeEqual?.(new Uint8Array([1, 2]), new Uint8Array([1, 2]))).toBe(true);
      expect(passedTimingSafeEqual?.(new Uint8Array([1, 2]), new Uint8Array([1, 3]))).toBe(false);
    } finally {
      api?.close();
      await scope.dispose();
      for (const source of sources) source.close();
      media.mockRestore();
      runtime.mockRestore();
      await rm(home, { recursive: true, force: true });
    }
  });

  it('registers voice wake and ownership channels on the hub scope', async () => {
    const harness = await hostContext('host');
    const scope = await PoServerScope.open('host');
    await scope.serve({ host: harness.host, platform: createNodePlatform() });

    await installVoice(scope);

    // Mount order follows activity start order, so only the set is asserted.
    expect(harness.registered.map((api) => api.basePath).sort()).toEqual(['voice', 'voice-media']);
    expect(harness.channels.map((channel) => channel.frameType)).toEqual([
      'voice_media_wake',
      'voice_receipt',
      'voice_ownership',
    ]);
    await scope.dispose();
    expect(harness.state.disposed).toBe(5);
  });
});
