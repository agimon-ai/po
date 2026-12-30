import { PO_CONFIG_CONTRACT } from '@agimon-ai/po-config';
import { PoHeadlessHost, type PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import {
  PO_HOST_MEDIA_RELEASE_CONTRACT,
  PO_SERVER_HOST_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
  type PoServerHostService,
  type PoServerScopeService,
  type PoServiceContract,
} from '@agimon-ai/po-core/serverPlugin';
import { Path, Context, Effect, Exit, Layer, Scope } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import globalRoot from '../src/extensions/(backend)/root.server.edge';
import sessionRoot from '../src/extensions/workspaces/sessions/(backend)/root.server.edge';
import { VOICE_SPEECH_CONTRACT, type VoiceSpeech } from '../src/schemas/contracts';
import { AutonomousVoiceSession } from '../src/services/autonomousVoiceSession';
import { VoiceMediaBroker } from '../src/services/clientMediaApi';
import { SessionVoiceOwnership } from '../src/services/sessionVoiceOwnership';
import { testClientMetadataHeaders } from './support';

vi.mock('../src/services/voiceServer/sync', () => import('../src/services/voiceServer/sync.edge'));

function harness(scope: 'host' | 'session') {
  const channels: Array<{ frameType: string }> = [];
  const disposers: Array<ReturnType<typeof vi.fn>> = [];
  const speech: VoiceSpeech = {
    transcription: { transcribe: vi.fn(async () => ({ transcript: 'browser dictation' })) },
    narration: { synthesize: vi.fn(async () => Buffer.alloc(320)) },
  };
  const available = vi.fn(() => false);
  const agent = {
    context: {
      textCompletion: { available, complete: vi.fn() },
      cwd: '/workspace',
      repoRoot: '/workspace',
      sessionId: 'edge',
      environment: {},
      selection: { state: {} },
      client: { notify: vi.fn(), setStatus: vi.fn() },
      session: {},
    },
    registerResource: () => ({ mounted: true, dispose: vi.fn() }),
    assertActive() {},
  } as unknown as PoHeadlessHostService;
  const host = {
    scope,
    context: {
      homeDirectory: '/home',
      sessionId: 'edge',
      environment: {},
      directEvents: { publish() {}, subscribe: () => () => undefined, close() {} },
    },
    registerChannel(channel: { frameType: string }) {
      channels.push(channel);
      const dispose = vi.fn();
      disposers.push(dispose);
      return { mounted: true, dispose };
    },
  } as unknown as PoServerHostService;
  const config = {
    getSnapshot: () => ({
      settings: {
        projectTrust: 'ask',
        voice: {
          autoCapture: { model: 'provider/daily', tts: { engine: 'macos-say' } },
          mode: 'live',
          engine: 'auto',
          language: 'en',
          recorder: { device: 'browser' },
          adapters: {},
        },
      },
    }),
  };
  // The scope service the mount hands a root: only configuration is bound; everything else is absent.
  const stopSettings = vi.fn();
  const serverScope = {
    resolve: () => undefined,
    provide: async () => async () => undefined,
    follow<T>(contract: PoServiceContract<T>, attach: (value: T) => (() => void) | void) {
      if (contract.name !== PO_CONFIG_CONTRACT.name) return () => undefined;
      const cleanup = attach(config as T);
      return () => {
        stopSettings();
        cleanup?.();
      };
    },
  } as unknown as PoServerScopeService;
  const base = Layer.succeedContext(
    Context.make(PO_SERVER_HOST_CONTRACT, host).pipe(
      Context.add(Path.Path, Effect.runSync(Effect.provide(Path.Path, Path.layer))),
      Context.add(PO_SERVER_SCOPE_CONTRACT, serverScope),
      Context.add(PO_HOST_MEDIA_RELEASE_CONTRACT, {
        begin: () => 1,
        updateAcquisition: vi.fn(),
        require: vi.fn(),
        end: vi.fn(),
        status: () => [],
        blocked: () => false,
        recover: async () => false,
      }),
      Context.add(PoHeadlessHost, agent),
      Context.add(VOICE_SPEECH_CONTRACT, speech),
      Context.add(PoInvocation, { runExit: (program) => Effect.runPromiseExit(program) }),
    ),
  );
  return { base, agent, channels, disposers, speech, serverScope, stopSettings, available };
}

/** Builds `layer` over the harness services in a scope the caller closes, as one plugin generation would. */
async function build<ROut>(layer: Layer.Layer<ROut, never, never>) {
  const scope = Scope.makeUnsafe();
  const context = await Effect.runPromise(Layer.buildWithScope(layer, scope));
  return { context, close: () => Effect.runPromise(Scope.close(scope, Exit.void)) };
}

describe('edge voice roots', () => {
  it('releases the broker and settings when construction fails before the server exists', async () => {
    const { base, serverScope, stopSettings } = harness('session');
    const close = vi.spyOn(VoiceMediaBroker.prototype, 'close');
    vi.spyOn(serverScope, 'resolve').mockImplementation(() => {
      throw new Error('resource resolution failed');
    });
    const layer = Layer.provide(sessionRoot.layer, Layer.provideMerge(globalRoot.layer, base));
    try {
      await expect(Effect.runPromise(Effect.scoped(Layer.build(layer)))).rejects.toThrow('resource resolution failed');
      expect(close).toHaveBeenCalledOnce();
      expect(stopSettings).toHaveBeenCalledOnce();
    } finally {
      close.mockRestore();
    }
  });

  it('checks only the exact Daily Work model once on each activation and refuses an unavailable model before capture', async () => {
    const { base, available } = harness('session');
    const registration = vi.spyOn(VoiceMediaBroker.prototype, 'mediaRegistration', 'get').mockReturnValue(
      Object.freeze({
        instanceId: 'browser',
        logicalDeviceId: 'test-device',
        hubConnectionId: 'hub',
        mediaConnectionId: 'media',
        registrationGeneration: 1,
        registrationId: 'registration',
        verifiedPrincipal: 'owner',
        originHostId: 'host',
      }),
    );
    const registered = vi.spyOn(SessionVoiceOwnership.prototype, 'register');
    const start = vi
      .spyOn(AutonomousVoiceSession.prototype, 'start')
      .mockRejectedValue(new Error('capture unavailable'));
    const mounted = await build(Layer.provide(sessionRoot.layer, Layer.provideMerge(globalRoot.layer, base)));
    try {
      const controller = registered.mock.calls[0]![0].controller;
      await controller.activateVoice();
      expect(controller.state).toBe('disabled');
      expect(controller.activationError).toContain('provider/daily');
      expect(available).toHaveBeenCalledExactlyOnceWith('provider/daily');
      expect(start).not.toHaveBeenCalled();
      available.mockReturnValue(true);
      await controller.activateVoice();
      expect(start).toHaveBeenCalledOnce();
      expect(available.mock.calls).toEqual([['provider/daily'], ['provider/daily']]);
    } finally {
      registration.mockRestore();
      registered.mockRestore();
      start.mockRestore();
      await mounted.close();
    }
  });

  it('owns only wake, receipt and ownership channels globally, with no global Voice APIs', async () => {
    const { base, channels, disposers } = harness('host');
    const mounted = await build(Layer.provide(globalRoot.layer, base));
    const value = Context.get(mounted.context, globalRoot.tag);
    expect(value.voiceApi).toBeUndefined();
    expect(value.mediaApi).toBeUndefined();
    expect(value.relay.brokers.size).toBe(0);
    expect(channels.map((channel) => channel.frameType)).toEqual([
      'voice_media_wake',
      'voice_receipt',
      'voice_ownership',
    ]);
    await mounted.close();
    for (const dispose of disposers) expect(dispose).toHaveBeenCalledOnce();
  });

  it('preserves the generated session shape and uses injected dictation without exposing Live', async () => {
    const { base, agent, speech } = harness('session');
    const role = new AbortController();
    speech.roleSignal = () => role.signal;
    const mounted = await build(Layer.provide(sessionRoot.layer, Layer.provideMerge(globalRoot.layer, base)));
    const value = Context.get(mounted.context, sessionRoot.tag);
    // The session registers its media broker with the relay its global root shares.
    expect(value.tools.map(({ name }) => name)).toEqual([
      'describe_voice_tools',
      'use_voice_tools',
      'narrate',
      'transfer_voice',
      'voice_status',
    ]);
    const statusTool = value.tools.find(({ name }) => name === 'voice_status')!;
    expect((await statusTool.execute('status', {}, undefined, undefined, agent.context)).details).toEqual({
      activeMode: null,
      deviceIds: [],
      supportsLive: false,
      recovery: 'help-how-to-voice',
    });
    expect(speech.transcription.transcribe).not.toHaveBeenCalled();
    expect(speech.narration.synthesize).not.toHaveBeenCalled();
    expect(value.hooks.map(({ event }) => event)).toEqual([
      'provider_request_observed',
      'agent_start',
      'person_input',
      'message_update',
      'message_end',
      'turn_end',
      'tool_execution_start',
      'agent_settled',
      'session_shutdown',
    ]);
    const voice = value.voiceApi.start({} as never);
    const status = await voice.fetch(
      new Request('http://voice/status', { headers: testClientMetadataHeaders('edge-browser') }),
    );
    expect(status.status).toBe(200);
    expect(await status.json()).toMatchObject({
      mode: 'legacy',
      media: { realtime: false },
      readiness: { engine: 'workers-ai' },
    });
    expect((await voice.fetch(new Request('http://voice/live/agent'))).status).toBe(404);
    for (const action of ['activate', 'switch']) {
      const refused = await voice.fetch(
        new Request('http://voice/control', {
          method: 'POST',
          headers: testClientMetadataHeaders('edge-browser'),
          body: JSON.stringify({ action, mode: 'live' }),
        }),
      );
      expect(refused.status).toBe(409);
      expect(await refused.json()).toMatchObject({ error: expect.stringContaining('Live Voice is not supported') });
      expect((await statusTool.execute('status', {}, undefined, undefined, agent.context)).details).toMatchObject({
        activeMode: null,
        deviceIds: [],
      });
    }
    const media = value.mediaApi.start({} as never);
    const result = await media.fetch(
      new Request('http://voice/manual/transcribe', {
        method: 'POST',
        headers: { 'content-type': 'audio/webm;codecs=opus', 'x-po-audio-duration-ms': '1000' },
        body: new Uint8Array([1, 2, 3]),
      }),
    );
    expect(await result.json()).toEqual({ transcript: 'browser dictation' });
    expect(speech.transcription.transcribe).toHaveBeenCalledWith(
      new Uint8Array([1, 2, 3]),
      'audio/webm',
      expect.any(AbortSignal),
    );
    role.abort();
    expect((await media.fetch(new Request('http://voice/client/connect'))).status).toBe(503);
    expect((await media.fetch(new Request('http://voice/manual/transcribe', { method: 'POST' }))).status).toBe(503);
    expect(speech.transcription.transcribe).toHaveBeenCalledOnce();
    await mounted.close();
    media.close();
  });
});
