import { encodePoClientMetadata } from '@agimon-ai/po-core/clientMetadata';
import { bindNativeByteCodec } from '@agimon-ai/po-core/native';
import { bindSessionApiWorkspace } from '@agimon-ai/po-core/web';
import { bindClientMetadata } from '@agimon-ai/po-web-security/browser';
import { Platform } from 'react-native';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

import {
  nativeArmedApproval,
  nativeVoiceControlState,
  nativeVoiceOwnershipChannel,
} from '../src/extensions/workspaces/sessions/(frontend)/_lib/nativeVoiceWakeStore.native';
import { voiceDictationChannel } from '../src/extensions/workspaces/sessions/(frontend)/_lib/voiceDictation.native';
import mountNativeVoice from '../src/extensions/workspaces/sessions/(frontend)/lifecycle/start.native';
import { VOICE_MEDIA_PROTOCOL_VERSION } from '../src/types/clientMedia';
import { VOICE_OWNERSHIP_PROTOCOL_VERSION, type VoiceTransferEnvelope } from '../src/types/voiceOwnership';

const mocks = vi.hoisted(() => ({
  appState: vi.fn(),
  negotiation: vi.fn(),
  request: vi.fn(),
  start: vi.fn(),
  stop: vi.fn(),
  captureEnd: vi.fn(),
  capturePlayback: vi.fn(),
  transport: vi.fn(),
  recorded: undefined as undefined | ((recording: object, ended?: boolean) => void),
  realtime: undefined as undefined | ((state: { connection: string; muted: boolean } | undefined) => void),
  connection: undefined as undefined | ((phase: string, error?: unknown) => void),
  approvalChanged: undefined as undefined | (() => void),
  liveConnection: undefined as undefined | ((phase: string, error?: unknown) => void),
}));
vi.mock('react-native', () => ({ Platform: { OS: 'ios' }, AppState: { addEventListener: mocks.appState } }));
vi.mock('../src/extensions/workspaces/sessions/(frontend)/lifecycle/_lib/nativeMediaDevice.native', () => ({
  NativeVoiceMediaDevice: class {
    constructor(_audio: unknown, recorded: (recording: object, ended?: boolean) => void) {
      mocks.recorded = recorded;
    }
  },
}));
vi.mock('@agimon-ai/po-core/native', async (original) => ({
  ...(await original<object>()),
  nativeApiTransport: mocks.request,
}));
vi.mock('../src/dataTypes/voiceMediaClient', () => ({
  VoiceMediaClient: class {
    constructor(
      private readonly id: string,
      connection: string,
      transport: unknown,
      _device: unknown,
      private readonly state: (phase: string, error?: unknown) => void = () => undefined,
      realtime?: (state: { connection: string; muted: boolean } | undefined) => void,
      _factory?: unknown,
      _open?: unknown,
      approvalChanged?: () => void,
    ) {
      mocks.transport(transport);
      if (connection.startsWith('native-live-')) {
        mocks.realtime = realtime;
        mocks.approvalChanged = approvalChanged;
        mocks.liveConnection = state;
      } else mocks.connection = state;
    }
    get negotiation() {
      return mocks.negotiation();
    }
    capturePlayback = mocks.capturePlayback;
    start() {
      mocks.start();
      this.state('connected');
    }
    async waitForConnection() {
      return { clientId: this.id, connectionId: `${this.id}:1` };
    }
    waitForCaptureEnd() {
      return mocks.captureEnd();
    }
    async stop() {
      await mocks.stop();
      this.state('disconnected');
    }
  },
}));
import {
  bindNativePlayback,
  controlNativeVoice,
  dropNativeVoice,
  nativeVoice,
  refreshNativeLiveStatus,
  startNativeVoice,
  stopNativeVoice,
  switchNativeVoice,
  takeOverNativeVoice,
} from '../src/extensions/workspaces/sessions/(frontend)/_lib/nativeVoiceController.native';

let unbindMetadata: () => void;
beforeEach(() => {
  unbindMetadata = bindClientMetadata(() =>
    encodePoClientMetadata({
      version: 1,
      deviceId: 'phone',
      instanceId: 'native-run',
      clientKind: 'ios',
      deviceName: 'Phone',
      nameUpdatedAt: 0,
    }),
  );
});
const audio = { startRecording: vi.fn(), playPcm: vi.fn(), close: vi.fn() };
afterEach(async () => {
  await dropNativeVoice('s');
  await dropNativeVoice('b');
  unbindMetadata();
  vi.resetAllMocks();
});

describe('source-owned native voice controller', () => {
  it('routes paired native media through sealed host bindings, including binary PCM and the assigned lease', async () => {
    bindSessionApiWorkspace(() => 'w');
    const target = 'peer/remote-host/s';
    bindNativeByteCodec({
      encode: (bytes) => Buffer.from(bytes).toString('base64'),
      decode: (text) => new Uint8Array(Buffer.from(text, 'base64')),
    });
    const requests: Array<{ path: string; body: string; headers: string[][] }> = [];
    const bindings: unknown[] = [];
    mocks.request.mockImplementation(async (url: string, init: { body: string }) => {
      if (url.endsWith('/relay-binding')) {
        bindings.push(JSON.parse(init.body));
        return Response.json({ binding: 'lease', expiresAt: Date.now() + 60_000 });
      }
      if (url.endsWith('/relay?binding=lease')) {
        requests.push(JSON.parse(init.body));
        return Response.json({
          ...(requests.length === 1
            ? { relayBinding: { id: 'lease', connectionId: 'issued', expiresAt: Date.now() + 60_000 } }
            : {}),
          status: 200,
          headers: [],
          body: Buffer.from(
            JSON.stringify({
              version: VOICE_MEDIA_PROTOCOL_VERSION,
              cursor: 0,
              eventEpoch: 'epoch',
              heartbeatMs: 5000,
              mediaConnectionId: 'issued',
            }),
          ).toString('base64'),
        });
      }
      return Response.json({ state: 'active', manual: 'recording' });
    });
    try {
      await startNativeVoice(target, audio);
      const transport = mocks.transport.mock.calls[0][0];
      await transport.connect('native-run', 'nonce', {});
      await transport.sendAudio('native-run', 'issued', 'capture', new Uint8Array([0, 255]));
      expect(bindings).toEqual([{ target, connectionId: 'nonce' }]);
      const now = Date.now();
      const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 55_000);
      try {
        await transport.sendAudio('native-run', 'issued', 'capture', new Uint8Array([1]));
      } finally {
        clock.mockRestore();
      }
      expect(bindings).toEqual([
        { target, connectionId: 'nonce' },
        { target, connectionId: 'issued', renewBinding: 'lease' },
      ]);
      expect(requests[0].path).toBe('/client/connect');
      expect(requests[0].headers).toContainEqual(['x-po-client-metadata', expect.any(String)]);
      expect(requests[1].path).toContain('/client/audio?');
      expect(requests[1].path).toContain('connectionId=issued');
      expect(requests[1].body).toBe('AP8=');
      await expect(transport.connect('native-run', 'another-nonce', {})).rejects.toThrow(
        'Missing paired Voice promotion',
      );
      await expect(transport.sendAudio('native-run', 'another-nonce', 'capture', new Uint8Array([1]))).rejects.toThrow(
        'Paired Voice connection changed',
      );
    } finally {
      await dropNativeVoice(target);
      bindNativeByteCodec(undefined);
    }
  });

  it('replays only an explicit takeover, claims legacy generation once and refreshes stale conflict without retrying', async () => {
    bindSessionApiWorkspace(() => 'w');
    let generation = 4;
    mocks.request.mockImplementation(async (url: string) =>
      Response.json(
        url.endsWith('/status')
          ? { mode: 'legacy' }
          : url.endsWith('/control')
            ? {
                ownershipConflict: {
                  code: 'VOICE_OWNERSHIP_CONFLICT',
                  owner: {
                    deviceId: 'other',
                    instanceId: 'other-run',
                    connectionId: 'c',
                    generation: generation++,
                    deviceName: 'Desk Mac',
                  },
                },
              }
            : {},
      ),
    );
    await startNativeVoice('s', audio, 'auto', undefined, 'legacy');
    expect(mocks.start).toHaveBeenCalledTimes(1);
    await takeOverNativeVoice('s');
    expect(mocks.start).toHaveBeenCalledTimes(2);
    expect(mocks.transport.mock.calls[1][0]).toMatchObject({ takeoverGeneration: 4 });
    const controls = mocks.request.mock.calls.filter(([url]) => url.endsWith('/control'));
    expect(controls).toHaveLength(2);
    expect(JSON.parse(controls[1][1].body)).not.toHaveProperty('takeoverGeneration');
    expect(nativeVoice.select(nativeVoice.store.state, 's')).toMatchObject({
      staleConflict: true,
      pending: false,
      ownershipConflict: { owner: { generation: 5 } },
    });
  });

  it('keeps default Live preparation separate from the work-session takeover generation', async () => {
    bindSessionApiWorkspace(() => 'w');
    let generation = 4;
    mocks.request.mockImplementation(async (url: string) =>
      Response.json(
        url.endsWith('/status')
          ? { mode: 'live', signedIn: true }
          : url.endsWith('/control')
            ? {
                ownershipConflict: {
                  code: 'VOICE_OWNERSHIP_CONFLICT',
                  owner: {
                    deviceId: 'other',
                    instanceId: 'other-run',
                    connectionId: 'c',
                    generation: generation++,
                    deviceName: 'Desk Mac',
                  },
                },
              }
            : {},
      ),
    );
    await startNativeVoice('s', audio, 'auto', vi.fn());
    expect(mocks.start).toHaveBeenCalledTimes(1);
    await takeOverNativeVoice('s');
    expect(mocks.start).toHaveBeenCalledTimes(2);
    for (const [transport] of mocks.transport.mock.calls)
      expect(transport).toMatchObject({ sessionId: null, takeoverGeneration: undefined });
    const controls = mocks.request.mock.calls.filter(([url]) => url.endsWith('/control'));
    expect(JSON.parse(controls[1][1].body)).toMatchObject({ takeoverGeneration: 4 });
    expect(nativeVoice.select(nativeVoice.store.state, 's')).toMatchObject({
      staleConflict: true,
      ownershipConflict: { owner: { generation: 5 } },
    });
  });

  it('switches an existing session owner when the native host supplies audio', async () => {
    bindSessionApiWorkspace(() => 'w');
    mocks.request.mockImplementation(async () => Response.json({ state: 'active', manual: 'idle', signedIn: true }));
    await startNativeVoice('s', audio, 'auto', vi.fn(), 'legacy');
    await switchNativeVoice('s', 'live', vi.fn(), { nativeAudio: audio });
    const actions = mocks.request.mock.calls
      .filter(([url]) => url.endsWith('/control'))
      .map(([, init]) => JSON.parse(init.body).action);
    expect(actions).toEqual(['activate', 'switch']);
  });

  it('keeps the native pre-send callback bound to the mounted owner and session', async () => {
    bindSessionApiWorkspace(() => 'w');
    mocks.request.mockImplementation(async () => Response.json({}));
    const stop = vi.fn();
    mocks.capturePlayback.mockReturnValue(stop);
    const unsubscribe = vi.fn();
    const subscribe = vi.fn<NonNullable<Parameters<typeof bindNativePlayback>[2]>>(() => unsubscribe);
    const binding = { actorId: 'person' };
    const unmount = bindNativePlayback('s', () => binding, subscribe);
    try {
      await startNativeVoice('s', audio);
      const [capture] = subscribe.mock.calls[0]!;
      const input = {
        sessionId: 's',
        actorId: 'person',
        clientRequestId: 'request',
        submissionKind: 'ordinary_submit' as const,
      };
      expect(capture({ ...input, sessionId: 'b' })).toBeUndefined();
      const accepted = capture(input);
      expect(stop).not.toHaveBeenCalled();
      accepted?.();
      expect(stop).toHaveBeenCalledOnce();
      const stale = capture({ ...input, clientRequestId: 'next' });
      await dropNativeVoice('s');
      stale?.();
      expect(stop).toHaveBeenCalledOnce();
    } finally {
      unmount();
    }
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it('does not acquire media until an explicit start and keeps one owner across repeated actions', async () => {
    bindSessionApiWorkspace(() => 'w');
    expect(mocks.start).not.toHaveBeenCalled();
    mocks.request.mockImplementation(async () => Response.json({}));
    await startNativeVoice('s', audio);
    await startNativeVoice('s', audio);
    expect(mocks.start).toHaveBeenCalledOnce();
    expect(nativeVoice.select(nativeVoice.store.state, 's')).toMatchObject({ active: true, mode: 'manual' });
    expect(JSON.parse(mocks.request.mock.calls[0][1].body)).toEqual({
      action: 'manual',
      browser: { clientId: 'native-run', connectionId: 'native-run:1' },
    });
    await stopNativeVoice('s');
    expect(mocks.stop).toHaveBeenCalledOnce();
    expect(nativeVoice.select(nativeVoice.store.state, 's').active).toBe(false);
    expect(audio.close).not.toHaveBeenCalled();
  });

  it('uses backed autonomous control actions and source-session routes', async () => {
    bindSessionApiWorkspace(() => 'w');
    mocks.request.mockImplementation(async (url: string) =>
      Response.json(url.endsWith('/status') ? { mode: 'auto' } : {}),
    );
    await startNativeVoice('s', audio, 'auto');
    await controlNativeVoice('s', 'mute');
    await controlNativeVoice('s', 'interrupt');
    await stopNativeVoice('s');
    const actions = mocks.request.mock.calls
      .filter(([url]) => url.endsWith('/control'))
      .map(([, init]) => JSON.parse(init.body).action);
    expect(actions).toEqual(['activate', 'mute', 'interrupt', 'deactivate']);
    expect(
      mocks.request.mock.calls
        .filter(([url]) => url !== '/api/telemetry/browser')
        .every(([url]) => url.includes('/sessions/s/')),
    ).toBe(true);
  });

  it('reports missing realtime hardware explicitly', async () => {
    bindSessionApiWorkspace(() => 'w');
    mocks.request.mockImplementation(async () => Response.json({ mode: 'live', signedIn: true }));
    await startNativeVoice('s', audio, 'auto');
    expect(nativeVoice.select(nativeVoice.store.state, 's')).toMatchObject({
      active: false,
      error: expect.stringContaining('hardware is unavailable'),
    });
    expect(mocks.request).toHaveBeenCalledTimes(2);
    expect(mocks.start).not.toHaveBeenCalled();
    expect(mocks.stop).not.toHaveBeenCalled();
  });

  it('frees the session when the phone ends capture on its own, but not on a stop in flight', async () => {
    bindSessionApiWorkspace(() => 'w');
    mocks.request.mockImplementation(async () => Response.json({}));
    await startNativeVoice('s', audio);
    mocks.recorded?.({ paths: [] }, false);
    expect(nativeVoice.select(nativeVoice.store.state, 's').active).toBe(true);
    mocks.recorded?.({ paths: [], error: 'Microphone taken by a call.' }, true);
    await vi.waitFor(() => expect(mocks.stop).toHaveBeenCalledOnce());
    expect(nativeVoice.select(nativeVoice.store.state, 's')).toMatchObject({
      active: false,
      error: 'Microphone taken by a call.',
    });
    // The mic is offered again: a new start claims the session afresh.
    await startNativeVoice('s', audio);
    expect(mocks.start).toHaveBeenCalledTimes(2);
  });
});

it('activates Live through supplied hardware and the package-owned authority', async () => {
  bindSessionApiWorkspace(() => 'w');
  mocks.request.mockImplementation(async (url: string) =>
    Response.json(url.endsWith('/status') ? { mode: 'live', signedIn: true } : {}),
  );
  const realtime = vi.fn();
  await startNativeVoice('s', audio, 'auto', realtime);
  expect(nativeVoice.select(nativeVoice.store.state, 's')).toMatchObject({ active: true, mode: 'auto' });
  await startNativeVoice('s', audio, 'auto', realtime);
  expect(mocks.start).toHaveBeenCalledTimes(1);
  // The session activation names the global Live lease the app just claimed, as the browser does.
  const activation = JSON.parse(mocks.request.mock.calls.find(([url]) => url.endsWith('/control'))![1].body);
  expect(activation).toEqual({
    action: 'activate',
    mode: 'live',
    browser: { clientId: 'native-run', connectionId: expect.stringMatching(/:1$/) },
  });
  await stopNativeVoice('s');
  // Live owns only the global lease, never a work-session media client.
  expect(mocks.stop).toHaveBeenCalledOnce();
  // The canonical driver starts the factory only after an authenticated realtime-start command.
  expect(realtime).not.toHaveBeenCalled();
});

it('expires native approval without a subsequent event or another request', async () => {
  bindSessionApiWorkspace(() => 'w');
  const card = { hostId: 'h', sessionId: 's', approvalId: 'request', revision: 1 };
  mocks.request.mockImplementation(async () =>
    Response.json({
      version: 1,
      mode: 'live',
      signedIn: true,
      state: 'active',
      activeSessionId: 's',
      media: { client: true, realtime: true },
      armedApproval: { ...card, expiresAt: Date.now() + 30_000 },
    }),
  );
  await startNativeVoice('s', audio, 'auto', vi.fn());
  mocks.realtime?.({ connection: 'connected', muted: false });
  const source = nativeArmedApproval.source;
  expect(source.isActive(card)).toBe(false);
  const changed = vi.fn();
  const unsubscribe = source.subscribe(changed);
  vi.useFakeTimers();
  try {
    const count = mocks.request.mock.calls.length;
    mocks.approvalChanged?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(source.isActive(card)).toBe(true);
    expect(source.isActive({ ...card, revision: 2 })).toBe(false);
    vi.advanceTimersByTime(30_000);
    expect(changed).toHaveBeenCalledTimes(2);
    expect(source.isActive(card)).toBe(false);
    expect(mocks.request).toHaveBeenCalledTimes(count + 1);
  } finally {
    vi.useRealTimers();
    unsubscribe();
  }
});

it('reports the Live peer to the sheet, since the session status line never says Live', async () => {
  bindSessionApiWorkspace(() => 'w');
  mocks.request.mockImplementation(async (url: string) =>
    Response.json(url.endsWith('/status') ? { mode: 'live', signedIn: true } : {}),
  );
  await startNativeVoice('s', audio, 'auto', vi.fn());
  const local = () => nativeVoice.select(nativeVoice.store.state, 's').live;
  expect(local()).toBe('connecting');
  mocks.realtime?.({ connection: 'connected', muted: false });
  expect(local()).toBe('connected');
  mocks.realtime?.(undefined);
  expect(local()).toBe('closed');
  await stopNativeVoice('s');
  expect(local()).toBeUndefined();
});

it('holds B before takeover, waits for A finalization and release, and leaves A stopped when B fails', async () => {
  bindSessionApiWorkspace(() => 'w');
  const order: string[] = [];
  let stopPrevious: (() => Promise<void>) | undefined;
  const host = {
    holdVoiceSession: (id: string) => {
      order.push(`hold ${id}`);
      return () => {
        order.push(`release ${id}`);
      };
    },
    runNativeVoice: async (start: () => Promise<void>, stop: () => Promise<void>) => {
      await stopPrevious?.();
      stopPrevious = stop;
      await start();
    },
  };
  mocks.request.mockImplementation(async (url: string) => {
    if (url.includes('/sessions/b/')) return Response.json({ error: 'B failed' }, { status: 500 });
    return Response.json({ state: 'disabled', manual: 'recording' });
  });
  await startNativeVoice('s', audio, 'manual', undefined, undefined, host);
  let finalize!: () => void;
  mocks.captureEnd.mockImplementation(
    () =>
      new Promise<void>((resolve) => {
        finalize = resolve;
      }),
  );
  const b = startNativeVoice('b', audio, 'manual', undefined, undefined, host);
  await vi.waitFor(() => expect(mocks.captureEnd).toHaveBeenCalled());
  expect(order).toEqual(['hold s', 'hold b']);
  expect(mocks.start).toHaveBeenCalledTimes(1);
  expect(mocks.stop).not.toHaveBeenCalled();
  finalize();
  await b;
  expect(order).toEqual(['hold s', 'hold b', 'release s', 'release b']);
  expect(nativeVoice.select(nativeVoice.store.state, 's').active).toBe(false);
  expect(nativeVoice.select(nativeVoice.store.state, 'b')).toMatchObject({ active: false, error: 'B failed' });
  expect(mocks.stop).toHaveBeenCalledTimes(2);
});

it('switch-to-live holds its composition before checking sign-in and releases a refused activation', async () => {
  bindSessionApiWorkspace(() => 'w');
  const release = vi.fn();
  const held = vi.fn(() => release);
  mocks.request.mockImplementation(async (url: string) =>
    Response.json(
      url.endsWith('/live/status')
        ? { signedIn: true }
        : { state: 'disabled', manual: 'idle', error: 'Activation refused' },
    ),
  );
  await switchNativeVoice('s', 'live', vi.fn(), { holdVoiceSession: held });
  expect(held).toHaveBeenCalledWith('s');
  expect(release).toHaveBeenCalledOnce();
  expect(nativeVoice.select(nativeVoice.store.state, 's')).toMatchObject({
    active: false,
    error: 'Activation refused',
  });
});

const displaced = (generation: number) =>
  Object.assign(new Error('Another device owns voice.'), {
    status: 409,
    conflict: {
      code: 'VOICE_OWNERSHIP_CONFLICT',
      owner: { deviceId: 'other', instanceId: 'other-run', connectionId: 'c', generation, deviceName: 'Desk Mac' },
    },
  });

it('retires a session client displaced after connect, so Take over claims with the generation', async () => {
  bindSessionApiWorkspace(() => 'w');
  mocks.request.mockImplementation(async (url: string) =>
    Response.json(url.endsWith('/status') ? { mode: 'legacy' } : { state: 'active', manual: 'idle' }),
  );
  await startNativeVoice('s', audio, 'auto', undefined, 'legacy');
  expect(nativeVoice.select(nativeVoice.store.state, 's').active).toBe(true);
  mocks.connection?.('conflict', displaced(6));
  await vi.waitFor(() => expect(mocks.stop).toHaveBeenCalledOnce());
  expect(nativeVoice.select(nativeVoice.store.state, 's')).toMatchObject({
    active: false,
    ownershipConflict: { owner: { generation: 6 } },
  });
  await takeOverNativeVoice('s');
  expect(mocks.start).toHaveBeenCalledTimes(2);
  expect(mocks.transport.mock.calls[1][0]).toMatchObject({ takeoverGeneration: 6 });
});

it('releases a Live lease displaced after connect, so Take over sends the generation', async () => {
  bindSessionApiWorkspace(() => 'w');
  mocks.request.mockImplementation(async (url: string) =>
    Response.json(url.endsWith('/status') ? { mode: 'live', signedIn: true } : { state: 'active', manual: 'idle' }),
  );
  await startNativeVoice('s', audio, 'auto', vi.fn());
  expect(nativeVoice.select(nativeVoice.store.state, 's').active).toBe(true);
  let released!: () => void;
  mocks.stop.mockReturnValueOnce(
    new Promise<void>((resolve) => {
      released = resolve;
    }),
  );
  mocks.liveConnection?.('conflict', displaced(9));
  await vi.waitFor(() => expect(mocks.stop).toHaveBeenCalledOnce());
  expect(nativeVoice.select(nativeVoice.store.state, 's')).toMatchObject({
    active: false,
    ownershipConflict: { owner: { generation: 9 } },
  });
  const takeover = takeOverNativeVoice('s');
  await Promise.resolve();
  expect(mocks.start).toHaveBeenCalledOnce();
  released();
  await takeover;
  expect(mocks.start).toHaveBeenCalledTimes(2);
  const controls = mocks.request.mock.calls.filter(([url]) => url.endsWith('/control'));
  expect(JSON.parse(controls.at(-1)![1].body)).toMatchObject({ takeoverGeneration: 9 });
});

it('blocks unknown Live sign-in until two consecutive unknown checks and explicit opt-in', async () => {
  bindSessionApiWorkspace(() => 'w');
  mocks.request.mockImplementation(async (url: string) =>
    Response.json(url.endsWith('/live/status') ? {} : { state: 'active', manual: 'idle' }),
  );
  const start = (allowUnknown = false) =>
    startNativeVoice('s', audio, 'auto', vi.fn(), 'live', {}, undefined, undefined, allowUnknown);
  await start();
  expect(nativeVoice.select(nativeVoice.store.state, 's').liveStatus).toEqual({ kind: 'unknown', unknownCount: 1 });
  expect(mocks.start).not.toHaveBeenCalled();
  await expect(refreshNativeLiveStatus('s')).resolves.toEqual({ kind: 'unknown', unknownCount: 2 });
  expect(mocks.start).not.toHaveBeenCalled();
  await start(true);
  expect(mocks.start).toHaveBeenCalledOnce();
  const [, init] = mocks.request.mock.calls.find(([url]) => url.endsWith('/control'))!;
  expect(JSON.parse(init.body)).toMatchObject({ action: 'activate', mode: 'live' });
});

it('classifies legacy native 404 as unsupported and never opens media', async () => {
  bindSessionApiWorkspace(() => 'w');
  mocks.request.mockImplementation(async () => new Response(null, { status: 404 }));
  await startNativeVoice('s', audio, 'auto', vi.fn(), 'live');
  expect(nativeVoice.select(nativeVoice.store.state, 's').liveStatus).toEqual({ kind: 'unsupported', unknownCount: 0 });
  expect(mocks.start).not.toHaveBeenCalled();
});

function route(transferId: string, overrides: Partial<VoiceTransferEnvelope> = {}) {
  const payload = nativeVoiceOwnershipChannel.parse({
    version: VOICE_OWNERSHIP_PROTOCOL_VERSION,
    type: 'browser-media-session',
    deviceId: 'phone',
    activeSessionId: 'b',
    transfer: {
      transferId,
      sourceSessionId: 's',
      targetSessionId: 'b',
      targetDeviceId: 'phone',
      mode: 'live',
      phase: 'committed',
      terminalOutcome: 'committed',
      deadlineMs: Date.now() + 10000,
      heldCount: 0,
      ...overrides,
    },
  });
  expect(payload).not.toBeNull();
  nativeVoiceOwnershipChannel.apply('s', payload!);
}

it('moves the existing Live lease and marker only on a local commit, including host stop and peer callbacks', async () => {
  bindSessionApiWorkspace(() => 'w');
  mocks.request.mockImplementation(async () => Response.json({ signedIn: true, state: 'active', manual: 'idle' }));
  const order: string[] = [];
  let stop!: () => Promise<void>;
  await startNativeVoice('s', audio, 'auto', vi.fn(), 'live', {
    holdVoiceSession(id) {
      order.push('hold ' + id);
      return () => {
        order.push('release ' + id);
      };
    },
    async runNativeVoice(start, finish) {
      stop = finish;
      await start();
    },
  });
  mocks.realtime?.({ connection: 'connected', muted: true });
  route('held', { phase: 'held', terminalOutcome: null });
  route('failed', { phase: 'failed', terminalOutcome: 'rolledBack' });
  route('remote', { targetDeviceId: 'other' });
  route('daily', { mode: 'dailyWork' });
  expect(nativeVoice.select(nativeVoice.store.state, 's').active).toBe(true);
  route('move');
  expect(nativeVoice.select(nativeVoice.store.state, 's').active).toBe(false);
  expect(nativeVoice.select(nativeVoice.store.state, 'b')).toMatchObject({
    active: true,
    live: 'connected',
    muted: true,
  });
  await dropNativeVoice('s');
  mocks.realtime?.({ connection: 'connected', muted: false });
  expect(nativeVoice.select(nativeVoice.store.state, 'b').muted).toBe(false);
  expect(mocks.start).toHaveBeenCalledOnce();
  expect(mocks.stop).not.toHaveBeenCalled();
  expect(order).toEqual(['hold s', 'hold b', 'release s']);
  await stop();
  expect(mocks.request.mock.calls.at(-1)?.[0]).toContain('/sessions/b/');
  expect(mocks.stop).toHaveBeenCalledOnce();
  expect(order.at(-1)).toBe('release b');
});

it('fences interrupted iOS admission, stale lease events and repeated commits across resume', async () => {
  bindSessionApiWorkspace(() => 'w');
  const remove = vi.fn();
  mocks.appState.mockReturnValue({ remove });
  const cleanup = mountNativeVoice({ mount: { scope: 'session', sessionId: 's' } } as Parameters<
    typeof mountNativeVoice
  >[0]);
  const change = mocks.appState.mock.calls[0][1];
  mocks.request.mockImplementation(async () => Response.json({ signedIn: true, state: 'active', manual: 'idle' }));
  const pending = startNativeVoice('s', audio, 'auto', vi.fn(), 'live');
  change('background');
  change('active');
  await pending;
  expect(mocks.start).not.toHaveBeenCalled();
  await startNativeVoice('s', audio, 'auto', vi.fn(), 'live');
  const oldPeer = mocks.realtime;
  const oldConnection = mocks.liveConnection;
  route('before-background');
  change('background');
  change('active');
  expect(mocks.stop).toHaveBeenCalledOnce();
  expect(mocks.start).toHaveBeenCalledOnce();
  await startNativeVoice('s', audio, 'auto', vi.fn(), 'live');
  route('before-background');
  oldPeer?.({ connection: 'failed', muted: true });
  oldConnection?.('conflict', displaced(7));
  expect(nativeVoice.select(nativeVoice.store.state, 's')).toMatchObject({
    active: true,
    live: 'connecting',
    ownershipConflict: undefined,
  });
  expect(nativeVoice.select(nativeVoice.store.state, 'b').active).toBe(false);
  if (typeof cleanup === 'function') cleanup();
  expect(remove).toHaveBeenCalledOnce();
});

it('ignores a late source control response after a committed route and source disposal', async () => {
  bindSessionApiWorkspace(() => 'w');
  mocks.request.mockImplementation(async () => Response.json({ signedIn: true, state: 'active', manual: 'idle' }));
  await startNativeVoice('s', audio, 'auto', vi.fn(), 'live');
  mocks.realtime?.({ connection: 'connected', muted: false });
  let finish!: (result: Response) => void;
  mocks.request.mockReturnValueOnce(
    new Promise<Response>((resolve) => {
      finish = resolve;
    }),
  );
  const mute = controlNativeVoice('s', 'mute');
  route('pending-mute');
  await dropNativeVoice('s');
  finish(Response.json({ state: 'active', manual: 'idle', muted: true }));
  await mute;
  expect(nativeVoice.select(nativeVoice.store.state, 's')).toEqual({ phase: 'idle', active: false, pending: false });
  expect(nativeVoice.select(nativeVoice.store.state, 'b')).toMatchObject({ active: true, muted: false });
  expect(mocks.stop).not.toHaveBeenCalled();
});

it('serializes in-place switches and polls only matching V2 request and batch after reconnect', async () => {
  bindSessionApiWorkspace(() => 'w');
  const capabilities = {
    controlV2: true,
    switchRequestCorrelation: true,
    outputSuppressionControl: true,
    releaseRecovery: true,
  };
  mocks.negotiation.mockReturnValue({ registrationGeneration: 1, capabilities });
  const actions: string[] = [];
  let switchId: string | undefined;
  let polls = 0;
  mocks.request.mockImplementation(async (url: string, init: { body: string; headers: Record<string, string> }) => {
    if (!url.endsWith('/control')) return Response.json({ signedIn: true });
    expect(init.headers['x-po-voice-control-version']).toBe('2');
    const { action, requestId, mode } = JSON.parse(init.body);
    actions.push(action);
    if (mode === 'live') switchId = requestId;
    if (action === 'outcome') {
      expect(requestId).toBe(switchId);
      polls++;
    }
    return Response.json({
      state: 'active',
      manual: 'idle',
      muted: true,
      capabilities,
      requestId,
      outputSuppressed: action === 'silenceOutput',
      switchOutcome: requestId
        ? {
            id: polls === 1 ? 'stale' : 'batch',
            status: 'accepted',
            terminalPhase: mode === 'live' ? undefined : 'complete',
            failedAxes: [],
            collapsed: false,
          }
        : undefined,
    });
  });
  const host = { nativeAudio: audio, runNativeVoice: vi.fn(async (start: () => Promise<void>) => start()) };
  await startNativeVoice('s', audio, 'auto', vi.fn(), 'legacy', host);
  const first = switchNativeVoice('s', 'live', vi.fn(), host);
  const second = switchNativeVoice('s', 'legacy', vi.fn(), host);
  await vi.waitFor(() => expect(switchId).toBeTruthy());
  mocks.negotiation.mockReturnValue({ registrationGeneration: 2, capabilities });
  mocks.liveConnection?.('connected');
  expect(await first).toBe('switched');
  expect(await second).toBe('switched');
  expect(host.runNativeVoice).toHaveBeenCalledOnce();
  await controlNativeVoice('s', 'silenceOutput');
  expect(actions).toEqual(['activate', 'switch', 'outcome', 'outcome', 'switch', 'silenceOutput']);
  expect(nativeVoiceControlState.select(nativeVoiceControlState.store.state, 's').outputSuppressed).toBe(true);
  expect(nativeVoice.select(nativeVoice.store.state, 's').muted).toBe(true);
});

it('releases a remotely closed Live peer without sending a second deactivate', async () => {
  bindSessionApiWorkspace(() => 'w');
  mocks.request.mockImplementation(async () => Response.json({ signedIn: true, state: 'active', manual: 'idle' }));
  const release = vi.fn();
  await startNativeVoice('s', audio, 'auto', vi.fn(), 'live', { holdVoiceSession: () => release });
  mocks.realtime?.({ connection: 'connected', muted: false });
  mocks.realtime?.(undefined);
  await vi.waitFor(() => expect(release).toHaveBeenCalledOnce());
  expect(mocks.stop).toHaveBeenCalledOnce();
  expect(nativeVoice.select(nativeVoice.store.state, 's').active).toBe(false);
  expect(mocks.request.mock.calls.filter(([url]) => url.endsWith('/control'))).toHaveLength(1);
});

it('keeps healthy Android foreground recording but drops a revoked microphone', async () => {
  bindSessionApiWorkspace(() => 'w');
  const platform = Platform as { OS: string };
  platform.OS = 'android';
  mocks.appState.mockReturnValue({ remove: vi.fn() });
  const cleanup = mountNativeVoice({ mount: { scope: 'session', sessionId: 's' } } as Parameters<
    typeof mountNativeVoice
  >[0]);
  try {
    const change = mocks.appState.mock.calls[0][1];
    const diagnostics = vi
      .fn()
      .mockResolvedValueOnce({ recording: true, foregroundServiceActive: true, microphoneRevoked: false })
      .mockResolvedValueOnce({ recording: true, foregroundServiceActive: true, microphoneRevoked: true });
    mocks.request.mockImplementation(async () => Response.json({ state: 'active', manual: 'idle' }));
    await startNativeVoice('s', { ...audio, getRecordingDiagnostics: diagnostics }, 'auto', undefined, 'legacy');
    change('background');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mocks.stop).not.toHaveBeenCalled();
    change('active');
    change('background');
    await vi.waitFor(() => expect(mocks.stop).toHaveBeenCalledOnce());
    expect(diagnostics).toHaveBeenCalledTimes(2);
  } finally {
    platform.OS = 'ios';
    if (typeof cleanup === 'function') cleanup();
  }
});

it.each(['b', 'peer/remote-host/b'])(
  'awaits Daily release before automatically connecting %s and respects the terminal frame',
  async (target) => {
    bindSessionApiWorkspace(() => 'w');
    mocks.appState.mockReturnValue({ remove: vi.fn() });
    const cleanup = mountNativeVoice({ mount: { scope: 'session', sessionId: 's' } } as Parameters<
      typeof mountNativeVoice
    >[0]);
    mocks.request.mockImplementation(async () => Response.json({ state: 'active', manual: 'idle' }));
    try {
      await startNativeVoice('s', audio, 'auto', undefined, 'legacy');
      let finish!: () => void;
      mocks.stop.mockReturnValueOnce(
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
      );
      const frame = {
        type: 'browser-media-session' as const,
        version: VOICE_OWNERSHIP_PROTOCOL_VERSION,
        deviceId: 'phone',
        activeSessionId: 's',
        handoff: { id: 'rebind' + target, sourceSessionId: 's', targetSessionId: target, phase: 'rebinding' as const },
      } as const;
      nativeVoiceOwnershipChannel.apply('s', frame);
      nativeVoiceOwnershipChannel.apply('s', frame);
      expect(mocks.start).toHaveBeenCalledOnce();
      finish();
      await vi.waitFor(() => expect(mocks.start).toHaveBeenCalledTimes(2));
      expect(mocks.transport.mock.calls[1][0]).toMatchObject({ sessionId: target, claimForActivation: false });
      expect(typeof mocks.transport.mock.calls[1][0].relay).toBe(target === 'b' ? 'undefined' : 'function');
      expect(mocks.request.mock.calls.filter(([url]) => url.endsWith('/control'))).toHaveLength(1);
      expect(nativeVoice.select(nativeVoice.store.state, target)).toMatchObject({ pending: true, active: false });
      if (target === 'b') {
        route(frame.handoff.id, { mode: 'dailyWork' });
        await vi.waitFor(() =>
          expect(nativeVoice.select(nativeVoice.store.state, target)).toMatchObject({ pending: false, active: true }),
        );
        await dropNativeVoice('s');
        expect(mocks.stop).toHaveBeenCalledOnce();
        await dropNativeVoice(target);
      } else nativeVoiceOwnershipChannel.drop(target);
      await vi.waitFor(() => expect(mocks.stop).toHaveBeenCalledTimes(2));
    } finally {
      await dropNativeVoice(target);
      if (typeof cleanup === 'function') cleanup();
    }
  },
);

it('rebinds dictation on reconnect and drops the registration on interruption', async () => {
  bindSessionApiWorkspace(() => 'w');
  mocks.request.mockImplementation(async () => Response.json({ state: 'active', manual: 'recording' }));
  mocks.negotiation.mockReturnValue({ registrationGeneration: 1 });
  let interrupt!: () => void;
  const unsubscribe = vi.fn();
  await startNativeVoice('s', {
    ...audio,
    subscribeInterruptions(listener) {
      interrupt = () => listener('interruption');
      return unsubscribe;
    },
  });
  const ack = vi.spyOn(mocks.transport.mock.calls[0][0], 'dictationAck').mockResolvedValue(undefined);
  const send = (registrationGeneration: number, seq: number) =>
    voiceDictationChannel.apply('s', { id: 'event', seq, registrationGeneration, text: 'test' });
  send(1, 1);
  mocks.negotiation.mockReturnValue({ registrationGeneration: 2 });
  mocks.connection?.('connected');
  send(1, 2);
  send(2, 1);
  expect(ack).toHaveBeenCalledTimes(2);
  expect(ack).toHaveBeenLastCalledWith({ id: 'event', registrationGeneration: 2, delivered: false });
  interrupt();
  send(2, 2);
  expect(ack).toHaveBeenCalledTimes(2);
  expect(unsubscribe).toHaveBeenCalledOnce();
  expect(mocks.stop).toHaveBeenCalledOnce();
});
