import { bindSessionApiWorkspace } from '@agimon-ai/po-core/web';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { VOICE_MEDIA_PROTOCOL_VERSION } from '../src/types/clientMedia';

const request = vi.hoisted(() => vi.fn());
vi.mock('@agimon-ai/po-core/native', async (original) => ({
  ...(await original<object>()),
  nativeApiTransport: request,
}));
import { nativeVoiceMediaWakeChannel } from '../src/extensions/workspaces/sessions/(frontend)/_lib/nativeVoiceWakeStore.native';
import { NativeVoiceMediaDevice } from '../src/extensions/workspaces/sessions/(frontend)/lifecycle/_lib/nativeMediaDevice.native';
import { NativeVoiceMediaTransport } from '../src/extensions/workspaces/sessions/(frontend)/lifecycle/_lib/nativeMediaTransport.native';

const capabilities = { capture: true, playback: true, captureActivity: false, autonomousOrchestration: false };
beforeEach(() => request.mockResolvedValue(Response.json({ ok: true })));
afterEach(() => {
  vi.resetAllMocks();
  nativeVoiceMediaWakeChannel.drop('s');
});

describe('native voice finite transport and hardware device', () => {
  it('negotiates standby without installing a native lease', async () => {
    bindSessionApiWorkspace(() => 'w');
    request.mockResolvedValueOnce(Response.json({ version: VOICE_MEDIA_PROTOCOL_VERSION, standby: true }));
    const transport = new NativeVoiceMediaTransport('s');
    await expect(transport.connect('client', 'connection', capabilities)).rejects.toMatchObject({ status: 409 });
    expect(JSON.parse(request.mock.calls[0][1].body)).toMatchObject({ acceptStandby: true });
    await expect(transport.nextEvent('client', 'connection', 0, new AbortController().signal)).rejects.toThrow(
      'not connected',
    );
  });

  it('declares native remote leases and resolves pushed events with wait=0', async () => {
    bindSessionApiWorkspace(() => 'w');
    request.mockResolvedValueOnce(
      Response.json({ version: VOICE_MEDIA_PROTOCOL_VERSION, cursor: 0, eventEpoch: 'epoch', heartbeatMs: 5000 }),
    );
    const transport = new NativeVoiceMediaTransport('s');
    await transport.connect('client', 'connection', capabilities);
    expect(JSON.parse(request.mock.calls[0][1].body)).toMatchObject({
      clientKind: 'native',
      controlLocation: 'remote',
      connectionId: 'connection',
    });
    nativeVoiceMediaWakeChannel.apply('s', { eventEpoch: 'epoch', sequence: 1 });
    request.mockResolvedValueOnce(Response.json({ sequence: 1, type: 'capture-stop', captureId: 'capture' }));
    expect(await transport.nextEvent('client', 'connection', 0, new AbortController().signal)).toMatchObject({
      sequence: 1,
    });
    expect(request.mock.calls[1][0]).toContain('wait=0');
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('reads bounded playback without a blocking poll', async () => {
    bindSessionApiWorkspace(() => 'w');
    request.mockResolvedValueOnce(
      new Response(new Uint8Array([0, 1]), { headers: { 'content-type': 'application/vnd.po.pcm-s16le' } }),
    );
    request.mockResolvedValueOnce(new Response(null, { status: 204, headers: { 'x-po-playback-state': 'sealed' } }));
    const transport = new NativeVoiceMediaTransport('s');
    expect(
      await transport.receivePlaybackAudio('client', 'connection', 'playback', new AbortController().signal),
    ).toEqual(new Uint8Array([0, 1]));
    expect(request.mock.calls.every(([url]) => url.includes('wait=0'))).toBe(true);
  });

  it('includes the current response in the 32 MiB playback budget', async () => {
    bindSessionApiWorkspace(() => 'w');
    const headers = { 'content-type': 'application/vnd.po.pcm-s16le' };
    const block = new Uint8Array(65536);
    const cancel = vi.fn();
    let count = 0;
    request.mockImplementation(
      async () =>
        new Response(
          ++count <= 512
            ? block
            : new ReadableStream({
                start(controller) {
                  controller.enqueue(new Uint8Array(2));
                },
                cancel,
              }),
          { headers },
        ),
    );
    const transport = new NativeVoiceMediaTransport('s');
    await expect(
      transport.receivePlaybackAudio('client', 'connection', 'playback', new AbortController().signal),
    ).rejects.toThrow('too large');
    expect(count).toBe(513);
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('retains recording results and rejects spontaneous stop for a stopped acknowledgement', async () => {
    const stop = vi.fn().mockResolvedValue({ paths: ['voice.wav'], durationSeconds: 1, sizeMb: 0.01 });
    const startRecording = vi.fn().mockResolvedValue({ stop });
    const onRecording = vi.fn();
    const close = vi.fn();
    const device = new NativeVoiceMediaDevice({ startRecording, playPcm: vi.fn(), close }, onRecording);
    expect(startRecording).not.toHaveBeenCalled();
    const capture = await device.startCapture(vi.fn());
    await capture.stop();
    expect(onRecording).toHaveBeenCalledWith({ paths: ['voice.wav'], durationSeconds: 1, sizeMb: 0.01 });
    const ended = expect(capture.completion).rejects.toThrow('ended');
    startRecording.mock.calls[0][0].onEnded({ paths: ['voice.wav'], durationSeconds: 1, sizeMb: 0.01 });
    await ended;
    await device.close();
    expect(close).not.toHaveBeenCalled();
  });

  it.each(['stopped', 'aborted'] as const)('settles %s before seal as stopped', async (outcome) => {
    let reject!: (error: Error) => void;
    const audio = new Promise<Uint8Array>((_resolve, fail) => {
      reject = fail;
    });
    const playPcm = vi.fn();
    const device = new NativeVoiceMediaDevice({ startRecording: vi.fn(), playPcm, close: vi.fn() }, vi.fn());
    const playback = device.speak(
      { sequence: 1, type: 'playback-start', playbackId: 'p', text: 'private', delivery: 'streamed' },
      audio,
    );
    playback.stop(outcome);
    reject(Object.assign(new Error('cancelled'), { name: 'AbortError' }));
    await expect(playback.completion).resolves.toEqual({ playbackId: 'p', outcome: 'stopped' });
    expect(playPcm).not.toHaveBeenCalled();
  });

  it('propagates genuine download failures even after stop', async () => {
    const device = new NativeVoiceMediaDevice({ startRecording: vi.fn(), playPcm: vi.fn(), close: vi.fn() }, vi.fn());
    let reject!: (error: Error) => void;
    const audio = new Promise<Uint8Array>((_resolve, fail) => {
      reject = fail;
    });
    const playback = device.speak({ sequence: 1, type: 'playback-start', playbackId: 'p', text: 'private' }, audio);
    playback.stop('stopped');
    reject(new Error('download failed'));
    await expect(playback.completion).rejects.toThrow('download failed');
  });

  it('records bounded scalar-only narration diagnostics on the existing telemetry route', async () => {
    const playPcm = vi.fn().mockResolvedValue({ stop: vi.fn(), completion: Promise.resolve('completed') });
    const device = new NativeVoiceMediaDevice({ startRecording: vi.fn(), playPcm, close: vi.fn() }, vi.fn());
    await device.speak(
      { sequence: 7, type: 'playback-start', playbackId: 'private-id', text: 'private text', voice: 'secret voice' },
      Promise.resolve(new Uint8Array([0, 1])),
    ).completion;
    expect(request.mock.calls.map(([url]) => url)).toEqual(Array(4).fill('/api/telemetry/browser'));
    expect(request.mock.calls.map(([, init]) => JSON.parse(init.body))).toEqual(
      ['playback_requested', 'audio_received', 'playback_started', 'result_settled'].map((stage) => ({
        v: 1,
        events: [
          {
            name: `web.browser.narration_${stage}`,
            attributes: { sequence: 7, ...(stage === 'result_settled' ? { outcome: 'completed' } : {}) },
          },
        ],
      })),
    );
  });

  it('opts into streaming only with a native stream handle and never retries buffered playback', async () => {
    const audio = { startRecording: vi.fn(), playPcm: vi.fn(), close: vi.fn() };
    expect(new NativeVoiceMediaDevice(audio, vi.fn()).capabilities.streamedPlayback).toBe(false);
    const playPcmStream = vi.fn().mockRejectedValue(new Error('stream interrupted'));
    const device = new NativeVoiceMediaDevice({ ...audio, playPcmStream }, vi.fn());
    expect(device.capabilities.streamedPlayback).toBe(true);
    async function* chunks() {
      yield new Uint8Array([0, 1]);
    }
    const stream = chunks();
    const playback = device.speakStream(
      { sequence: 1, type: 'playback-start', playbackId: 'p', text: 'private', delivery: 'streamed' },
      stream,
    );
    await expect(playback.completion).rejects.toThrow('stream interrupted');
    expect(playPcmStream).toHaveBeenCalledWith(stream);
    expect(audio.playPcm).not.toHaveBeenCalled();
  });

  it('acknowledges playback completion and does not synthesize unsupported text', async () => {
    const playPcm = vi.fn().mockResolvedValue({ stop: vi.fn(), completion: Promise.resolve('completed') });
    const device = new NativeVoiceMediaDevice({ startRecording: vi.fn(), playPcm, close: vi.fn() }, vi.fn());
    const event = {
      sequence: 1,
      type: 'playback-start' as const,
      playbackId: 'playback',
      text: '',
      delivery: 'streamed' as const,
    };
    expect(await device.speak(event, Promise.resolve(new Uint8Array([0, 1]))).completion).toEqual({
      playbackId: 'playback',
      outcome: 'completed',
    });
    expect(() => device.speak(event)).toThrow('streamed PCM');
    expect(device.capabilities.captureActivity).toBe(false);
  });
});

it('negotiates Live SDP and posts events/state only through the sealed source-session transport', async () => {
  bindSessionApiWorkspace(() => 'source-workspace');
  request.mockResolvedValueOnce(Response.json({ sdp: 'answer' }));
  const binding = { callGenerationId: 'physical', protocol: 'quicksilver', controlTransport: 'client-relay' } as const;
  const transport = new NativeVoiceMediaTransport('source-session');
  const signal = new AbortController().signal;
  expect(await transport.realtimeNegotiate('client', 'lease', 'activation', 'offer', signal, binding)).toBe('answer');
  expect(request.mock.calls[0][0]).toContain(
    '/workspaces/source-workspace/sessions/source-session/plugins/voice-media/client/realtime/negotiate',
  );
  expect(JSON.parse(request.mock.calls[0][1].body)).toEqual({
    clientId: 'client',
    connectionId: 'lease',
    activationId: 'activation',
    ...binding,
    sdp: 'offer',
  });
  request.mockResolvedValue(Response.json({}));
  await transport.realtimeEvent('client', 'lease', 'activation', '{"type":"ready"}', binding);
  await transport.realtimeState(
    'client',
    'lease',
    'activation',
    {
      connection: 'connected',
      listening: true,
      speaking: false,
      muted: false,
    },
    binding,
  );
  for (const [, init] of request.mock.calls) expect(JSON.parse(init.body)).toMatchObject(binding);
  expect(request.mock.calls.every(([url]) => url.includes('/sessions/source-session/'))).toBe(true);
});

describe('native finite lease reports', () => {
  const connected = {
    version: VOICE_MEDIA_PROTOCOL_VERSION,
    cursor: 0,
    eventEpoch: 'epoch',
    heartbeatMs: 5,
    registrationGeneration: 9,
    mediaConnectionId: 'promoted',
  };
  const ack = { id: 'delivery', registrationGeneration: 9, delivered: false };
  const proof = { acquisitionToken: 'token', retirementGeneration: 4, hardwareReleased: true } as const;
  const recovery = { ...proof, action: 'recoverRelease', obligation: 'device' } as const;

  it('reports successful idle heartbeats without resolving an event', async () => {
    bindSessionApiWorkspace(() => 'w');
    const stop = new AbortController();
    const contact = vi.fn(() => stop.abort());
    request
      .mockResolvedValueOnce(Response.json(connected))
      .mockResolvedValueOnce(Response.json({ eventEpoch: 'epoch', sequence: 0 }));
    const transport = new NativeVoiceMediaTransport('s');
    await transport.connect('client', 'nonce', capabilities);
    expect(await transport.nextEvent('client', 'promoted', 0, stop.signal, contact)).toBeUndefined();
    expect(contact).toHaveBeenCalledOnce();
    expect(request.mock.calls[1][0]).toContain('/client/heartbeat');
  });

  it('counts empty global Live polls as host contact', async () => {
    const stop = new AbortController();
    const contact = vi.fn(() => stop.abort());
    request.mockResolvedValueOnce(Response.json(connected)).mockResolvedValueOnce(new Response(null, { status: 204 }));
    const transport = new NativeVoiceMediaTransport(null);
    await transport.connect('client', 'nonce', capabilities);
    await transport.nextEvent('client', 'promoted', 0, stop.signal, contact);
    expect(contact).toHaveBeenCalledOnce();
  });

  it('sends exact local registration and acquisition reports and rejects stale dictation', async () => {
    bindSessionApiWorkspace(() => 'w');
    request.mockResolvedValueOnce(Response.json(connected));
    const transport = new NativeVoiceMediaTransport('s');
    await transport.connect('client', 'nonce', capabilities);
    request.mockResolvedValue(new Response(null, { status: 204 }));
    await expect(transport.dictationAck({ ...ack, registrationGeneration: 8 })).rejects.toThrow('registration');
    await transport.dictationAck(ack);
    await transport.deviceReleased('client', 'promoted', proof);
    expect(request.mock.calls[1][0]).toContain('/client/dictation-ack');
    expect(JSON.parse(request.mock.calls[1][1].body)).toEqual(ack);
    expect(request.mock.calls[2][0]).toContain('/client/device-released');
    expect(JSON.parse(request.mock.calls[2][1].body)).toEqual(proof);
    request.mockResolvedValueOnce(Response.json({}));
    await expect(transport.deviceReleased('client', 'promoted', proof)).rejects.toThrow('unconfirmed');
  });

  it('uses the promoted paired lease outside strict JSON and never recovers on the origin', async () => {
    const relay = vi
      .fn()
      .mockResolvedValueOnce(Response.json(connected))
      .mockResolvedValue(new Response(null, { status: 204 }));
    const transport = new NativeVoiceMediaTransport('peer/h/s', true, undefined, relay);
    await transport.connect('client', 'nonce', capabilities);
    await transport.dictationAck(ack);
    await transport.deviceReleased('client', 'promoted', proof);
    expect(relay.mock.calls.slice(1).map(([path, init, query]) => [path, JSON.parse(init.body), query])).toEqual([
      ['/client/dictation-ack', ack, { connectionId: 'promoted' }],
      ['/client/device-released', proof, { connectionId: 'promoted' }],
    ]);
    await expect(transport.recoverRelease('client', 'promoted', recovery)).rejects.toThrow('unavailable');
    expect(request).not.toHaveBeenCalled();
  });

  it('requires V2 confirmation and the exact obligation to clear', async () => {
    bindSessionApiWorkspace(() => 'w');
    const status = { capabilities: { controlV2: true, releaseRecovery: true }, obligations: [] };
    request
      .mockResolvedValueOnce(Response.json({ ...connected, ...status }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(Response.json({}))
      .mockResolvedValueOnce(
        Response.json({ ...status, obligations: [{ retirementGeneration: 4, obligations: ['device'] }] }),
      )
      .mockResolvedValueOnce(Response.json(status));
    const transport = new NativeVoiceMediaTransport('s');
    await transport.connect('client', 'nonce', capabilities);
    await transport.disconnect('client', 'promoted');
    await expect(transport.recoverRelease('client', 'nonce', recovery)).rejects.toThrow('unavailable');
    const send = () => transport.recoverRelease('client', 'promoted', recovery);
    await expect(send()).rejects.toThrow('unconfirmed');
    await expect(send()).rejects.toThrow('unconfirmed');
    await send();
    const [url, init] = request.mock.calls[4];
    expect(url).toContain('/sessions/s/plugins/voice/control');
    expect(init.headers['x-po-voice-control-version']).toBe('2');
    expect(JSON.parse(init.body)).toEqual(recovery);
  });
});
