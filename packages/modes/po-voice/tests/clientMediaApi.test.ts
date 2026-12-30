import { encodePoClientMetadata, PO_CLIENT_METADATA_HEADER } from '@agimon-ai/po-core/clientMetadata';
import type { PoDirectEventBus } from '@agimon-ai/po-core/hubChannel';
import { describe, expect, it, vi } from 'vitest';

import { readVoicePlaybackStream } from '../src/dataTypes/voicePlaybackAudio';
import { ClientTtsAdapter } from '../src/services/clientMedia';
import { VoiceMediaBroker } from '../src/services/clientMediaApi';
import { VoiceSessionOwners } from '../src/services/voiceSessionOwners';
import type { IVoiceMediaHostConnection } from '../src/types';
import {
  VOICE_MEDIA_ACTIVITY_ECHO_SPEECH_MS_HEADER,
  VOICE_MEDIA_ACTIVITY_ELAPSED_HEADER,
  VOICE_MEDIA_ACTIVITY_EPOCH_HEADER,
  VOICE_MEDIA_ACTIVITY_LEVEL_HEADER,
  VOICE_MEDIA_ACTIVITY_SPEECH_MS_HEADER,
  VOICE_MEDIA_ACTIVITY_STATE_HEADER,
  VOICE_MEDIA_CONTENT_TYPE,
  type VoiceMediaCapabilities,
  type VoiceMediaClientEvent,
  VOICE_MEDIA_HEARTBEAT_MS,
  type VoiceMediaWake,
  VOICE_MEDIA_PROTOCOL_VERSION,
  VOICE_MEDIA_ROUTES,
} from '../src/types/clientMedia';
import { createTestVoiceMediaApi as createVoiceMediaApi } from './support';

it('releases a silent client reservation at lease expiry without another request', async () => {
  vi.useFakeTimers();
  const owners = new VoiceSessionOwners();
  const api = createVoiceMediaApi({ sessionId: 'work', sessionOwners: owners });
  try {
    await connect(api);
    expect(owners.get('work')?.deviceId).toBe('device-browser');
    await vi.advanceTimersByTimeAsync(15_001);
    expect(owners.get('work')).toBeUndefined();
    expect(
      owners.claim('work', { deviceId: 'other', instanceId: 'other-tab', connectionId: 'other-link' }, {}, vi.fn()).ok,
    ).toBe(true);
  } finally {
    api.close?.();
    vi.useRealTimers();
  }
});

it('renews the client expiry timer and cancels it on close', async () => {
  vi.useFakeTimers();
  const owners = new VoiceSessionOwners();
  const api = createVoiceMediaApi({ sessionId: 'work', sessionOwners: owners });
  try {
    await connect(api);
    await vi.advanceTimersByTimeAsync(10_000);
    await connect(api);
    await vi.advanceTimersByTimeAsync(5_001);
    expect(owners.get('work')).toBeDefined();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(owners.get('work')).toBeUndefined();
    await connect(api);
    expect(vi.getTimerCount()).toBe(1);
    api.close?.();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    api.close?.();
    vi.useRealTimers();
  }
});

const INTERNAL_TOKEN = 'internal-test-token';
const CLIENT_ID = 'browser-client';
const CONNECTION_ID = 'browser-connection';
const DEFAULT_CAPABILITIES: VoiceMediaCapabilities = {
  capture: true,
  playback: true,
  captureActivity: true,
  autonomousOrchestration: true,
  playbackDucking: true,
};
function request(route: string, init: RequestInit = {}, host = false): Request {
  const headers = new Headers(init.headers);
  if (host) headers.set('authorization', `Bearer ${INTERNAL_TOKEN}`);
  if (route.startsWith('/client/') && !headers.has(PO_CLIENT_METADATA_HEADER)) {
    const clientId =
      typeof init.body === 'string'
        ? ((JSON.parse(init.body) as { clientId?: string }).clientId ?? CLIENT_ID)
        : (new URL(route, 'http://voice.test').searchParams.get('clientId') ?? CLIENT_ID);
    headers.set(
      PO_CLIENT_METADATA_HEADER,
      encodePoClientMetadata({
        version: 1,
        deviceId: clientId === CLIENT_ID ? 'device-browser' : `device-${clientId}`,
        instanceId: clientId,
        clientKind: 'web',
        deviceName: 'Test browser',
        nameUpdatedAt: 0,
      }),
    );
  }
  return new Request(`http://voice.test${route}`, { ...init, headers });
}

function json(value: object, host = false): RequestInit {
  return {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(host ? { authorization: `Bearer ${INTERNAL_TOKEN}` } : {}),
    },
    body: JSON.stringify(value),
  };
}

function wakeEvents(wakes: VoiceMediaWake[]): PoDirectEventBus {
  return {
    publish: (frameType, _sessionId, payload) => {
      if (frameType === 'voice_media_wake') wakes.push(payload as VoiceMediaWake);
    },
    subscribe: () => () => undefined,
    close: () => undefined,
  };
}

async function connect(
  api: ReturnType<typeof createVoiceMediaApi>,
  connectionId = CONNECTION_ID,
  capabilities: VoiceMediaCapabilities = DEFAULT_CAPABILITIES,
): Promise<Response> {
  const response = await api.fetch(
    request(
      VOICE_MEDIA_ROUTES.clientConnect,
      json({
        version: VOICE_MEDIA_PROTOCOL_VERSION,
        clientId: CLIENT_ID,
        connectionId,
        clientKind: 'browser',
        controlLocation: 'local',
        capabilities,
      }),
    ),
  );
  expect(response.status).toBe(200);
  return response;
}

it('rejects a pending connect across a role fence even after the owner role is restored', async () => {
  const owners = new VoiceSessionOwners();
  let role = new AbortController();
  const api = createVoiceMediaApi({ sessionId: 'work', sessionOwners: owners, roleSignal: () => role.signal });
  try {
    const pending = api.fetch(
      request(
        VOICE_MEDIA_ROUTES.clientConnect,
        json({
          version: VOICE_MEDIA_PROTOCOL_VERSION,
          clientId: CLIENT_ID,
          connectionId: CONNECTION_ID,
          clientKind: 'browser',
          controlLocation: 'local',
          capabilities: DEFAULT_CAPABILITIES,
        }),
      ),
    );
    role.abort();
    role = new AbortController();
    expect((await pending).status).toBe(503);
    expect(owners.get('work')).toBeUndefined();
    await connect(api);
    expect(owners.get('work')?.deviceId).toBe('device-browser');
  } finally {
    api.close?.();
  }
});

async function nextEvent(
  api: ReturnType<typeof createVoiceMediaApi>,
  after: number,
  connectionId = CONNECTION_ID,
): Promise<VoiceMediaClientEvent> {
  const response = await api.fetch(
    request(
      `${VOICE_MEDIA_ROUTES.clientEvents}?clientId=${CLIENT_ID}&connectionId=${connectionId}&after=${String(after)}`,
    ),
  );
  expect(response.status).toBe(200);
  return (await response.json()) as VoiceMediaClientEvent;
}

describe('voice client media session API', () => {
  it('advertises push metadata to browser and native clients and seeds the broker epoch', async () => {
    const wakes: VoiceMediaWake[] = [];
    const api = createVoiceMediaApi({
      internalToken: INTERNAL_TOKEN,
      eventEpoch: 'epoch-browser',
      directEvents: wakeEvents(wakes),
    });

    expect(await (await connect(api)).json()).toEqual({
      version: VOICE_MEDIA_PROTOCOL_VERSION,
      cursor: 0,
      eventEpoch: 'epoch-browser',
      heartbeatMs: VOICE_MEDIA_HEARTBEAT_MS,
    });
    expect(wakes).toEqual([{ eventEpoch: 'epoch-browser', sequence: 0 }]);
    api.close();

    const native = createVoiceMediaApi({ internalToken: INTERNAL_TOKEN, eventEpoch: 'epoch-native' });
    const response = await native.fetch(
      request(
        VOICE_MEDIA_ROUTES.clientConnect,
        json({
          version: VOICE_MEDIA_PROTOCOL_VERSION,
          clientId: 'native-client',
          connectionId: 'native-connection',
          clientKind: 'native',
          controlLocation: 'local',
          capabilities: {
            capture: true,
            playback: true,
            captureActivity: false,
            autonomousOrchestration: false,
          },
        }),
      ),
    );
    expect(await response.json()).toEqual({
      version: VOICE_MEDIA_PROTOCOL_VERSION,
      cursor: 0,
      eventEpoch: 'epoch-native',
      heartbeatMs: VOICE_MEDIA_HEARTBEAT_MS,
    });
    native.close();
  });

  it('keeps ordinary event polling blocking while wait=0 is immediate and explicit', async () => {
    const api = createVoiceMediaApi({ internalToken: INTERNAL_TOKEN, eventEpoch: 'epoch-wait' });
    await connect(api);
    let settled = false;
    const longPoll = Promise.resolve(
      api.fetch(
        request(`${VOICE_MEDIA_ROUTES.clientEvents}?clientId=${CLIENT_ID}&connectionId=${CONNECTION_ID}&after=0`),
      ),
    ).then((response) => {
      settled = true;
      return response;
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(settled).toBe(false);

    const immediate = await api.fetch(
      request(`${VOICE_MEDIA_ROUTES.clientEvents}?clientId=${CLIENT_ID}&connectionId=${CONNECTION_ID}&after=0&wait=0`),
    );
    expect(immediate.status).toBe(204);
    expect(
      (
        await api.fetch(
          request(
            `${VOICE_MEDIA_ROUTES.clientEvents}?clientId=${CLIENT_ID}&connectionId=${CONNECTION_ID}&after=0&wait=forever`,
          ),
        )
      ).status,
    ).toBe(400);

    api.close();
    expect((await longPoll).status).toBe(204);
  });

  // After a session restart the browser still heartbeats the old connection. A 409 there showed as
  // an error in DevTools for what is only a new broker; its epoch already says "reconnect".
  it('answers a heartbeat and disconnect with no client as a fresh broker, not a conflict', async () => {
    const api = createVoiceMediaApi({
      internalToken: INTERNAL_TOKEN,
      eventEpoch: 'epoch-new',
      clientConnectWaitMs: 0,
      directEvents: wakeEvents([]),
    });
    const stale = json({ clientId: CLIENT_ID, connectionId: 'old-connection' });
    const heartbeat = await api.fetch(request(VOICE_MEDIA_ROUTES.clientHeartbeat, stale));
    expect(heartbeat.status).toBe(200);
    expect(await heartbeat.json()).toEqual({ eventEpoch: 'epoch-new', sequence: 0 });
    expect((await api.fetch(request(VOICE_MEDIA_ROUTES.clientDisconnect, stale))).status).toBe(204);

    await connect(api);
    const other = json({ clientId: 'other-client', connectionId: 'other-connection' });
    expect((await api.fetch(request(VOICE_MEDIA_ROUTES.clientHeartbeat, other))).status).toBe(409);
    api.close();
  });

  it('heartbeats refresh the lease while only sequenced control events publish wakes', async () => {
    let now = 0;
    const wakes: VoiceMediaWake[] = [];
    const api = createVoiceMediaApi({
      internalToken: INTERNAL_TOKEN,
      eventEpoch: 'epoch-activity',
      now: () => now,
      clientConnectWaitMs: 0,
      directEvents: wakeEvents(wakes),
    });
    await connect(api);
    now = 10_000;
    const heartbeat = await api.fetch(
      request(VOICE_MEDIA_ROUTES.clientHeartbeat, json({ clientId: CLIENT_ID, connectionId: CONNECTION_ID })),
    );
    expect(await heartbeat.json()).toEqual({ eventEpoch: 'epoch-activity', sequence: 0, deviceId: 'device-browser' });
    now = 20_000;
    expect(
      (await api.fetch(request(VOICE_MEDIA_ROUTES.hostCaptureStart, json({ captureId: 'capture-push' }), true))).status,
    ).toBe(201);
    expect(wakes).toEqual([
      { eventEpoch: 'epoch-activity', sequence: 0 },
      { eventEpoch: 'epoch-activity', sequence: 1, deviceId: 'device-browser' },
    ]);
    expect(
      (
        await api.fetch(
          request(
            `${VOICE_MEDIA_ROUTES.clientAudio}?clientId=${CLIENT_ID}&connectionId=${CONNECTION_ID}&captureId=capture-push`,
            {
              method: 'POST',
              headers: { 'content-type': VOICE_MEDIA_CONTENT_TYPE },
              body: Buffer.from([1, 2]),
            },
          ),
        )
      ).status,
    ).toBe(204);
    expect(
      (
        await api.fetch(
          request(
            VOICE_MEDIA_ROUTES.clientCaptureStopped,
            json({ clientId: CLIENT_ID, connectionId: CONNECTION_ID, captureId: 'capture-push' }),
          ),
        )
      ).status,
    ).toBe(204);
    expect(wakes).toHaveLength(2);
    expect(
      (
        await api.fetch(
          request(VOICE_MEDIA_ROUTES.clientHeartbeat, json({ clientId: CLIENT_ID, connectionId: 'stale-connection' })),
        )
      ).status,
    ).toBe(409);
    api.close();
  });

  it('waits for a browser media client that connects after the old three-second deadline', async () => {
    vi.useFakeTimers();
    const api = createVoiceMediaApi({ internalToken: INTERNAL_TOKEN });
    try {
      const capture = Promise.resolve(
        api.fetch(request(VOICE_MEDIA_ROUTES.hostCaptureStart, json({ captureId: 'capture-waiting' }), true)),
      );
      await vi.advanceTimersByTimeAsync(3_100);
      await connect(api);
      expect((await capture).status).toBe(201);
      expect(await nextEvent(api, 0)).toMatchObject({ type: 'capture-start', captureId: 'capture-waiting' });
    } finally {
      api.close();
      vi.useRealTimers();
    }
  });

  it('refreshes exact-identity capabilities without failing active capture or changing its configuration', async () => {
    const api = createVoiceMediaApi({ internalToken: INTERNAL_TOKEN });
    await connect(api, CONNECTION_ID, {
      ...DEFAULT_CAPABILITIES,
      captureActivity: false,
      autonomousOrchestration: false,
    });
    const firstStarted = await api.fetch(
      request(
        VOICE_MEDIA_ROUTES.hostCaptureStart,
        json({
          captureId: 'capture-before-refresh',
          configuration: { mode: 'autonomous', activityControl: 'client' },
        }),
        true,
      ),
    );
    expect(await firstStarted.json()).toMatchObject({ configuration: { activityControl: 'host' } });
    const firstEvent = await nextEvent(api, 0);

    await connect(api);
    const pcm = new Uint8Array([1, 2, 3, 4]);
    const uploaded = await api.fetch(
      request(
        `${VOICE_MEDIA_ROUTES.clientAudio}?clientId=${CLIENT_ID}&connectionId=${CONNECTION_ID}&captureId=capture-before-refresh`,
        { method: 'POST', headers: { 'content-type': VOICE_MEDIA_CONTENT_TYPE }, body: pcm },
      ),
    );
    expect(uploaded.status).toBe(204);
    const audio = await api.fetch(
      request(`${VOICE_MEDIA_ROUTES.hostCaptureAudio}?captureId=capture-before-refresh`, {}, true),
    );
    expect(new Uint8Array(await audio.arrayBuffer())).toEqual(pcm);

    expect(
      (
        await api.fetch(
          request(VOICE_MEDIA_ROUTES.hostCaptureAbort, json({ captureId: 'capture-before-refresh' }), true),
        )
      ).status,
    ).toBe(204);
    const aborted = await nextEvent(api, firstEvent.sequence);
    const nextStarted = await api.fetch(
      request(
        VOICE_MEDIA_ROUTES.hostCaptureStart,
        json({
          captureId: 'capture-after-refresh',
          configuration: { mode: 'autonomous', activityControl: 'client' },
        }),
        true,
      ),
    );
    expect(await nextStarted.json()).toMatchObject({ configuration: { activityControl: 'client' } });
    expect(await nextEvent(api, aborted.sequence)).toMatchObject({
      type: 'capture-start',
      captureId: 'capture-after-refresh',
      configuration: { activityControl: 'client' },
    });
    api.close();
  });

  it('rejects invalid media operations and publishes stop and abort events', async () => {
    const api = createVoiceMediaApi({ internalToken: INTERNAL_TOKEN, clientConnectWaitMs: 0 });

    const invalidConnect = await api.fetch(
      request(
        VOICE_MEDIA_ROUTES.clientConnect,
        json({
          version: 999,
          clientId: CLIENT_ID,
          connectionId: CONNECTION_ID,
          clientKind: 'browser',
          controlLocation: 'local',
          capabilities: { capture: true, playback: true, captureActivity: true, autonomousOrchestration: true },
        }),
      ),
    );
    expect(invalidConnect.status).toBe(400);
    expect(
      (await api.fetch(request(VOICE_MEDIA_ROUTES.hostCaptureStart, json({ captureId: 'capture-1' }), true))).status,
    ).toBe(503);
    expect(
      (
        await api.fetch(
          request(VOICE_MEDIA_ROUTES.hostPlaybackStart, json({ playbackId: 'playback-1', text: 'Unavailable.' }), true),
        )
      ).status,
    ).toBe(503);

    await connect(api);
    expect(
      (await api.fetch(request(VOICE_MEDIA_ROUTES.hostCaptureStart, json({ captureId: 'capture-1' }), true))).status,
    ).toBe(201);
    const captureStarted = await nextEvent(api, 0);
    expect(
      (await api.fetch(request(VOICE_MEDIA_ROUTES.hostCaptureStart, json({ captureId: 'capture-2' }), true))).status,
    ).toBe(409);

    const audioRoute = `${VOICE_MEDIA_ROUTES.clientAudio}?clientId=${CLIENT_ID}&connectionId=${CONNECTION_ID}&captureId=capture-1`;
    expect(
      (
        await api.fetch(
          request(
            `${VOICE_MEDIA_ROUTES.clientAudio}?clientId=wrong-client&connectionId=${CONNECTION_ID}&captureId=capture-1`,
            {
              method: 'POST',
              headers: { 'content-type': VOICE_MEDIA_CONTENT_TYPE },
              body: Buffer.from([1, 2]),
            },
          ),
        )
      ).status,
    ).toBe(409);
    expect(
      (
        await api.fetch(
          request(
            `${VOICE_MEDIA_ROUTES.clientAudio}?clientId=${CLIENT_ID}&connectionId=${CONNECTION_ID}&captureId=wrong-capture`,
            {
              method: 'POST',
              headers: { 'content-type': VOICE_MEDIA_CONTENT_TYPE },
              body: Buffer.from([1, 2]),
            },
          ),
        )
      ).status,
    ).toBe(409);
    expect((await api.fetch(request(audioRoute, { method: 'POST', body: new Uint8Array([1, 2]) }))).status).toBe(415);
    expect(
      (
        await api.fetch(
          request(audioRoute, {
            method: 'POST',
            headers: { 'content-type': VOICE_MEDIA_CONTENT_TYPE, 'content-length': '65537' },
            body: new Uint8Array([1, 2]),
          }),
        )
      ).status,
    ).toBe(413);
    expect(
      (
        await api.fetch(
          request(audioRoute, {
            method: 'POST',
            headers: { 'content-type': VOICE_MEDIA_CONTENT_TYPE },
            body: Buffer.from([1]),
          }),
        )
      ).status,
    ).toBe(400);

    expect(
      (await api.fetch(request(VOICE_MEDIA_ROUTES.hostCaptureAbort, json({ captureId: 'capture-1' }), true))).status,
    ).toBe(204);
    expect(await nextEvent(api, captureStarted.sequence)).toMatchObject({
      type: 'capture-abort',
      captureId: 'capture-1',
    });
    expect(
      (
        await api.fetch(
          request(
            VOICE_MEDIA_ROUTES.clientCaptureStopped,
            json({ clientId: CLIENT_ID, connectionId: CONNECTION_ID, captureId: 'capture-1' }),
          ),
        )
      ).status,
    ).toBe(204);
    expect(
      (await api.fetch(request(`${VOICE_MEDIA_ROUTES.hostCaptureAudio}?captureId=capture-1`, {}, true))).status,
    ).toBe(410);

    expect(
      (
        await api.fetch(
          request(
            VOICE_MEDIA_ROUTES.hostPlaybackStart,
            json({ playbackId: 'playback-1', text: 'Stop in browser.' }),
            true,
          ),
        )
      ).status,
    ).toBe(201);
    const playbackStarted = await nextEvent(api, captureStarted.sequence + 1);
    expect(
      (
        await api.fetch(
          request(
            VOICE_MEDIA_ROUTES.hostPlaybackStart,
            json({ playbackId: 'playback-2', text: 'Already active.' }),
            true,
          ),
        )
      ).status,
    ).toBe(409);
    expect(
      (
        await api.fetch(
          request(
            VOICE_MEDIA_ROUTES.clientPlaybackResult,
            json({ clientId: CLIENT_ID, connectionId: CONNECTION_ID, playbackId: 'playback-1', outcome: 'invalid' }),
          ),
        )
      ).status,
    ).toBe(409);
    expect(
      (await api.fetch(request(VOICE_MEDIA_ROUTES.hostPlaybackStop, json({ playbackId: 'playback-1' }), true))).status,
    ).toBe(204);
    expect(await nextEvent(api, playbackStarted.sequence)).toMatchObject({
      type: 'playback-stop',
      playbackId: 'playback-1',
    });
    expect(
      (
        await api.fetch(
          request(
            VOICE_MEDIA_ROUTES.clientPlaybackResult,
            json({
              clientId: CLIENT_ID,
              connectionId: CONNECTION_ID,
              playbackId: 'playback-1',
              outcome: 'stopped',
              error: 'user stopped',
            }),
          ),
        )
      ).status,
    ).toBe(204);

    expect(
      (
        await api.fetch(
          request(VOICE_MEDIA_ROUTES.clientDisconnect, json({ clientId: 'wrong-client', connectionId: CONNECTION_ID })),
        )
      ).status,
    ).toBe(409);
    expect(
      (
        await api.fetch(
          request(VOICE_MEDIA_ROUTES.clientDisconnect, json({ clientId: CLIENT_ID, connectionId: CONNECTION_ID })),
        )
      ).status,
    ).toBe(204);
    api.close();
    expect((await api.fetch(request('/unknown'))).status).toBe(503);
  });

  it('returns the browser capture startup error to the host', async () => {
    const api = createVoiceMediaApi({ internalToken: INTERNAL_TOKEN });
    await connect(api);
    expect(
      (await api.fetch(request(VOICE_MEDIA_ROUTES.hostCaptureStart, json({ captureId: 'capture-error' }), true)))
        .status,
    ).toBe(201);

    const stopped = await api.fetch(
      request(
        VOICE_MEDIA_ROUTES.clientCaptureStopped,
        json({
          clientId: CLIENT_ID,
          connectionId: CONNECTION_ID,
          captureId: 'capture-error',
          error: 'NotSupportedError: AudioWorklet could not start',
        }),
      ),
    );
    expect(stopped.status).toBe(204);
    const audio = await api.fetch(request(`${VOICE_MEDIA_ROUTES.hostCaptureAudio}?captureId=capture-error`, {}, true));
    expect(audio.status).toBe(410);
    expect(await audio.json()).toEqual({ error: 'NotSupportedError: AudioWorklet could not start' });
    api.close();
  });
  it('fails active capture and playback when the client lease expires', async () => {
    let now = 0;
    const api = createVoiceMediaApi({ internalToken: INTERNAL_TOKEN, now: () => now });
    await connect(api);
    expect(
      (await api.fetch(request(VOICE_MEDIA_ROUTES.hostCaptureStart, json({ captureId: 'capture-1' }), true))).status,
    ).toBe(201);
    expect(
      (
        await api.fetch(
          request(VOICE_MEDIA_ROUTES.hostPlaybackStart, json({ playbackId: 'playback-1', text: 'Lease test.' }), true),
        )
      ).status,
    ).toBe(201);

    now = 16_000;
    expect(
      (await api.fetch(request(`${VOICE_MEDIA_ROUTES.hostCaptureAudio}?captureId=capture-1`, {}, true))).status,
    ).toBe(410);
    const playback = await api.fetch(
      request(`${VOICE_MEDIA_ROUTES.hostPlaybackResult}?playbackId=playback-1`, {}, true),
    );
    expect(await playback.json()).toEqual({
      playbackId: 'playback-1',
      outcome: 'failed',
      error: 'Voice media client lease expired.',
    });
    api.close();
  });

  it.each([
    { captureActivity: false, autonomousOrchestration: false },
    { captureActivity: true, autonomousOrchestration: false },
    { captureActivity: false, autonomousOrchestration: true },
  ])(
    'falls back to host autonomous activity control for mixed client capabilities %j',
    async ({ captureActivity, autonomousOrchestration }) => {
      const api = createVoiceMediaApi({ internalToken: INTERNAL_TOKEN });
      const connected = await api.fetch(
        request(
          VOICE_MEDIA_ROUTES.clientConnect,
          json({
            version: VOICE_MEDIA_PROTOCOL_VERSION,
            clientId: CLIENT_ID,
            connectionId: CONNECTION_ID,
            clientKind: 'native',
            controlLocation: 'local',
            capabilities: { capture: true, playback: true, captureActivity, autonomousOrchestration },
          }),
        ),
      );
      expect(connected.status).toBe(200);
      const started = await api.fetch(
        request(
          VOICE_MEDIA_ROUTES.hostCaptureStart,
          json({
            captureId: 'fallback-capture',
            configuration: { mode: 'autonomous', activityControl: 'client', endpointSilenceMs: 3_000 },
          }),
          true,
        ),
      );
      expect(started.status).toBe(201);
      expect(await nextEvent(api, 0)).toMatchObject({
        type: 'capture-start',
        configuration: { mode: 'autonomous', activityControl: 'host', endpointSilenceMs: 3_000 },
      });
      api.close();
    },
  );
  it('cancels an undeclared oversized PCM stream without waiting for EOF or cancellation', async () => {
    const api = createVoiceMediaApi({ internalToken: INTERNAL_TOKEN });
    try {
      await connect(api);
      expect(
        (await api.fetch(request(VOICE_MEDIA_ROUTES.hostCaptureStart, json({ captureId: 'capture-1' }), true))).status,
      ).toBe(201);
      const cancel = vi.fn(() => new Promise<void>(() => undefined));
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(65536));
          controller.enqueue(new Uint8Array(2));
        },
        cancel,
      });
      const route =
        VOICE_MEDIA_ROUTES.clientAudio +
        '?clientId=' +
        CLIENT_ID +
        '&connectionId=' +
        CONNECTION_ID +
        '&captureId=capture-1';
      const init = {
        method: 'POST',
        headers: { 'content-type': VOICE_MEDIA_CONTENT_TYPE },
        body,
        duplex: 'half' as const,
      };
      expect((await api.fetch(request(route, init))).status).toBe(413);
      expect(cancel).toHaveBeenCalledOnce();
      expect(body.locked).toBe(false);
    } finally {
      api.close();
    }
  });

  it('streams browser PCM to an authenticated host capture and drains cleanly', async () => {
    const api = createVoiceMediaApi({ internalToken: INTERNAL_TOKEN });
    await connect(api);

    expect(
      (await api.fetch(request(VOICE_MEDIA_ROUTES.hostCaptureStart, json({ captureId: 'capture-1' })))).status,
    ).toBe(404);
    expect(
      (
        await api.fetch(
          request(
            VOICE_MEDIA_ROUTES.hostCaptureStart,
            json({
              captureId: 'capture-1',
              configuration: { mode: 'autonomous', activityControl: 'client', endpointSilenceMs: 3_000 },
            }),
            true,
          ),
        )
      ).status,
    ).toBe(201);

    const started = await nextEvent(api, 0);
    expect(started).toMatchObject({
      type: 'capture-start',
      captureId: 'capture-1',
      sampleRate: 16_000,
      configuration: { mode: 'autonomous', activityControl: 'client', endpointSilenceMs: 3_000 },
    });

    const pcm = new Uint8Array([1, 2, 3, 4, 5, 6]);
    const accepted = await api.fetch(
      request(
        `${VOICE_MEDIA_ROUTES.clientAudio}?clientId=${CLIENT_ID}&connectionId=${CONNECTION_ID}&captureId=capture-1`,
        {
          method: 'POST',
          headers: {
            'content-type': VOICE_MEDIA_CONTENT_TYPE,
            [VOICE_MEDIA_ACTIVITY_STATE_HEADER]: 'speech',
            [VOICE_MEDIA_ACTIVITY_LEVEL_HEADER]: '-41.5',
            [VOICE_MEDIA_ACTIVITY_ELAPSED_HEADER]: '700',
            [VOICE_MEDIA_ACTIVITY_EPOCH_HEADER]: '2',
            [VOICE_MEDIA_ACTIVITY_SPEECH_MS_HEADER]: '640',
            [VOICE_MEDIA_ACTIVITY_ECHO_SPEECH_MS_HEADER]: '320',
          },
          body: pcm,
        },
      ),
    );
    expect(accepted.status).toBe(204);

    const audio = await api.fetch(request(`${VOICE_MEDIA_ROUTES.hostCaptureAudio}?captureId=capture-1`, {}, true));
    expect(audio.status).toBe(200);
    expect(new Uint8Array(await audio.arrayBuffer())).toEqual(pcm);
    expect(audio.headers.get(VOICE_MEDIA_ACTIVITY_STATE_HEADER)).toBe('speech');
    expect(audio.headers.get(VOICE_MEDIA_ACTIVITY_LEVEL_HEADER)).toBe('-41.5');
    expect(audio.headers.get(VOICE_MEDIA_ACTIVITY_ELAPSED_HEADER)).toBe('700');
    expect(audio.headers.get(VOICE_MEDIA_ACTIVITY_EPOCH_HEADER)).toBe('2');
    expect(audio.headers.get(VOICE_MEDIA_ACTIVITY_SPEECH_MS_HEADER)).toBe('640');
    expect(audio.headers.get(VOICE_MEDIA_ACTIVITY_ECHO_SPEECH_MS_HEADER)).toBe('320');

    expect(
      (await api.fetch(request(VOICE_MEDIA_ROUTES.hostCaptureStop, json({ captureId: 'capture-1' }), true))).status,
    ).toBe(204);
    expect(await nextEvent(api, started.sequence)).toMatchObject({ type: 'capture-stop', captureId: 'capture-1' });
    expect(
      (
        await api.fetch(
          request(
            VOICE_MEDIA_ROUTES.clientCaptureStopped,
            json({ clientId: CLIENT_ID, connectionId: CONNECTION_ID, captureId: 'capture-1' }),
          ),
        )
      ).status,
    ).toBe(204);
    const drained = await api.fetch(request(`${VOICE_MEDIA_ROUTES.hostCaptureAudio}?captureId=capture-1`, {}, true));
    expect(drained.status).toBe(204);
    expect(drained.headers.get('x-po-capture-state')).toBe('stopped');
    api.close();
  });

  it('preserves queued speech and endpoint transitions in separate host reads', async () => {
    const api = createVoiceMediaApi({ internalToken: INTERNAL_TOKEN });
    await connect(api);
    expect(
      (
        await api.fetch(
          request(
            VOICE_MEDIA_ROUTES.hostCaptureStart,
            json({
              captureId: 'capture-transitions',
              configuration: { mode: 'autonomous', activityControl: 'client', endpointSilenceMs: 600 },
            }),
            true,
          ),
        )
      ).status,
    ).toBe(201);
    const audioRoute = `${VOICE_MEDIA_ROUTES.clientAudio}?clientId=${CLIENT_ID}&connectionId=${CONNECTION_ID}&captureId=capture-transitions`;
    const upload = (state: 'speech' | 'endpoint', elapsedMs: number, pcm: Uint8Array): Promise<Response> =>
      Promise.resolve(
        api.fetch(
          request(audioRoute, {
            method: 'POST',
            headers: {
              'content-type': VOICE_MEDIA_CONTENT_TYPE,
              [VOICE_MEDIA_ACTIVITY_STATE_HEADER]: state,
              [VOICE_MEDIA_ACTIVITY_LEVEL_HEADER]: state === 'speech' ? '-35' : '-80',
              [VOICE_MEDIA_ACTIVITY_ELAPSED_HEADER]: String(elapsedMs),
            },
            body: pcm,
          }),
        ),
      );
    const speechPcm = new Uint8Array([1, 2]);
    const endpointPcm = new Uint8Array([3, 4]);
    expect((await upload('speech', 500, speechPcm)).status).toBe(204);
    expect((await upload('endpoint', 1_100, endpointPcm)).status).toBe(204);

    const speech = await api.fetch(
      request(`${VOICE_MEDIA_ROUTES.hostCaptureAudio}?captureId=capture-transitions`, {}, true),
    );
    const endpoint = await api.fetch(
      request(`${VOICE_MEDIA_ROUTES.hostCaptureAudio}?captureId=capture-transitions`, {}, true),
    );
    expect(new Uint8Array(await speech.arrayBuffer())).toEqual(speechPcm);
    expect(speech.headers.get(VOICE_MEDIA_ACTIVITY_STATE_HEADER)).toBe('speech');
    expect(new Uint8Array(await endpoint.arrayBuffer())).toEqual(endpointPcm);
    expect(endpoint.headers.get(VOICE_MEDIA_ACTIVITY_STATE_HEADER)).toBe('endpoint');
    api.close();
  });

  it('delivers the first synthesized sample through the broker before the provider finishes', async () => {
    const api = createVoiceMediaApi({ internalToken: INTERNAL_TOKEN });
    const media = (api as typeof api & { media: IVoiceMediaHostConnection }).media;
    const firstPullMs: number[] = [];
    let after = 0;
    try {
      await connect(api);
      // Warm the same connection once, then measure first pull, not hardware output.
      for (let id = 1; id <= 21; id++) {
        let release!: () => void;
        const tail = new Promise<void>((resolve) => {
          release = resolve;
        });
        const synthesize = vi.fn(async () => Buffer.alloc(2));
        try {
          const start = performance.now();
          const playback = new ClientTtsAdapter(
            media,
            {
              now: Date.now,
              setInterval: (callback, ms) => setInterval(callback, ms),
              setTimeout: (callback, ms) => setTimeout(callback, ms),
              clear: (timer) => clearTimeout(timer),
            },
            {
              synthesize,
              async *synthesizeStream() {
                yield Buffer.from([1, 0]);
                await tail;
                yield Buffer.from([2, 0]);
              },
            },
          ).speak({ id, kind: 'final', text: 'Done.', config: { engine: 'macos-say' } });
          const event = await nextEvent(api, after);
          after = event.sequence;
          if (event.type !== 'playback-start') throw new Error('Expected playback');
          const { playbackId } = event;
          const query = new URLSearchParams({ clientId: CLIENT_ID, connectionId: CONNECTION_ID, playbackId });
          const stream = readVoicePlaybackStream(
            new AbortController().signal,
            async () => api.fetch(request(VOICE_MEDIA_ROUTES.clientPlaybackAudio + '?' + query)),
            0,
          );
          const samples: number[] = [];
          for await (const chunk of stream) {
            samples.push(...chunk);
            if (samples.length === 2) {
              if (id > 1) firstPullMs.push(performance.now() - start);
              release();
            }
          }
          expect(samples).toEqual([1, 0, 2, 0]);
          expect(synthesize).not.toHaveBeenCalled();
          const result = await api.fetch(
            request(
              VOICE_MEDIA_ROUTES.clientPlaybackResult,
              json({ clientId: CLIENT_ID, connectionId: CONNECTION_ID, playbackId, outcome: 'completed' }),
            ),
          );
          expect(result.status).toBe(204);
          await expect(playback.completion).resolves.toMatchObject({ outcome: 'completed' });
        } finally {
          release();
        }
      }
      expect(firstPullMs).toHaveLength(20);
      expect(firstPullMs.sort((a, b) => a - b)[18]).toBeLessThan(1000);
    } finally {
      api.close();
    }
  });

  it.each(['completed', 'failed', 'aborted', 'stopped'])(
    'keeps the first %s receipt across retries and teardown',
    async (outcome) => {
      const api = createVoiceMediaApi({ internalToken: INTERNAL_TOKEN });
      const media = (api as typeof api & { media: IVoiceMediaHostConnection }).media;
      await connect(api);
      const playbackId = 'receipt';
      await media.startPlayback({ playbackId, text: 'Check.' });
      const report = async (value: string, error?: string) =>
        (
          await api.fetch(
            request(
              VOICE_MEDIA_ROUTES.clientPlaybackResult,
              json({ clientId: CLIENT_ID, connectionId: CONNECTION_ID, playbackId, outcome: value, error }),
            ),
          )
        ).status;
      const pending = media.readPlayback(playbackId);
      const error = outcome === 'failed' ? 'failure' : undefined;
      expect(await report(outcome, error)).toBe(204);
      expect(await report(outcome, error)).toBe(204);
      expect(await report(outcome, 'different')).toBe(409);
      expect(await report(outcome === 'completed' ? 'failed' : 'completed')).toBe(409);
      api.close();
      await expect(pending).resolves.toMatchObject({ playbackId, outcome });
      await expect(media.readPlayback(playbackId)).resolves.toEqual({ playbackId, outcome, error });
    },
  );

  it.each(['close', 'retire'])('fails pending playback on %s', async (action) => {
    const api = createVoiceMediaApi({ internalToken: INTERNAL_TOKEN });
    const media = (api as typeof api & { media: IVoiceMediaHostConnection }).media;
    await connect(api);
    const playbackId = 'pending';
    await media.startPlayback({ playbackId, text: 'Check.' });
    const pending = media.readPlayback(playbackId);
    if (action === 'retire') await (api as typeof api & { retire(): Promise<void> }).retire();
    else api.close();
    await expect(pending).resolves.toMatchObject({ playbackId, outcome: 'failed' });
    api.close();
  });

  it('requests streamed backend narration for local browser playback', async () => {
    const api = createVoiceMediaApi({ internalToken: INTERNAL_TOKEN });
    await connect(api);

    const startedResponse = await api.fetch(
      request(
        VOICE_MEDIA_ROUTES.hostPlaybackStart,
        json({ playbackId: 'playback-1', text: 'Narrate in the browser.', voice: 'Samantha', rate: 190 }),
        true,
      ),
    );
    expect(startedResponse.status).toBe(201);
    expect(await startedResponse.json()).toEqual({ delivery: 'streamed' });
    expect(await nextEvent(api, 0)).toMatchObject({
      type: 'playback-start',
      playbackId: 'playback-1',
      text: 'Narrate in the browser.',
      delivery: 'streamed',
    });

    const finished = await api.fetch(
      request(
        VOICE_MEDIA_ROUTES.clientPlaybackResult,
        json({ clientId: CLIENT_ID, connectionId: CONNECTION_ID, playbackId: 'playback-1', outcome: 'completed' }),
      ),
    );
    expect(finished.status).toBe(204);
    const result = await api.fetch(request(`${VOICE_MEDIA_ROUTES.hostPlaybackResult}?playbackId=playback-1`, {}, true));
    expect(await result.json()).toEqual({ playbackId: 'playback-1', outcome: 'completed' });
    api.close();
  });

  it('returns an empty playback read immediately when wait=0', async () => {
    const api = createVoiceMediaApi({ internalToken: INTERNAL_TOKEN });
    await connect(api);
    await api.fetch(
      request(VOICE_MEDIA_ROUTES.hostPlaybackStart, json({ playbackId: 'finite-pcm', text: 'Audio.' }), true),
    );
    vi.useFakeTimers();
    const pending = api.fetch(
      request(
        `${VOICE_MEDIA_ROUTES.clientPlaybackAudio}?clientId=${CLIENT_ID}&connectionId=${CONNECTION_ID}&playbackId=finite-pcm&wait=0`,
      ),
    );
    const response = await pending;
    expect(response.status).toBe(204);
    expect(response.headers.get('x-po-playback-state')).toBe('active');
    api.close();
    vi.useRealTimers();
  });

  it('relays sealed backend PCM narration to a remote browser', async () => {
    const api = createVoiceMediaApi({ internalToken: INTERNAL_TOKEN });
    await api.fetch(
      request(
        VOICE_MEDIA_ROUTES.clientConnect,
        json({
          version: VOICE_MEDIA_PROTOCOL_VERSION,
          clientId: CLIENT_ID,
          connectionId: CONNECTION_ID,
          clientKind: 'browser',
          controlLocation: 'remote',
          capabilities: {
            capture: true,
            playback: true,
            captureActivity: true,
            autonomousOrchestration: true,
          },
        }),
      ),
    );
    const started = await api.fetch(
      request(VOICE_MEDIA_ROUTES.hostPlaybackStart, json({ playbackId: 'remote-pcm', text: 'Remote audio.' }), true),
    );
    expect(await started.json()).toEqual({ delivery: 'streamed' });
    expect(await nextEvent(api, 0)).toMatchObject({ playbackId: 'remote-pcm', delivery: 'streamed' });

    const pcm = new Uint8Array([1, 0, 2, 0]);
    expect(
      (
        await api.fetch(
          request(
            `${VOICE_MEDIA_ROUTES.hostPlaybackAudio}?playbackId=remote-pcm`,
            {
              method: 'POST',
              headers: { 'content-type': VOICE_MEDIA_CONTENT_TYPE },
              body: pcm,
            },
            true,
          ),
        )
      ).status,
    ).toBe(204);
    expect(
      (await api.fetch(request(VOICE_MEDIA_ROUTES.hostPlaybackAudioEnd, json({ playbackId: 'remote-pcm' }), true)))
        .status,
    ).toBe(204);
    const audio = await api.fetch(
      request(
        `${VOICE_MEDIA_ROUTES.clientPlaybackAudio}?clientId=${CLIENT_ID}&connectionId=${CONNECTION_ID}&playbackId=remote-pcm`,
      ),
    );
    expect(new Uint8Array(await audio.arrayBuffer())).toEqual(pcm);
    const sealed = await api.fetch(
      request(
        `${VOICE_MEDIA_ROUTES.clientPlaybackAudio}?clientId=${CLIENT_ID}&connectionId=${CONNECTION_ID}&playbackId=remote-pcm`,
      ),
    );
    expect(sealed.status).toBe(204);
    expect(sealed.headers.get('x-po-playback-state')).toBe('sealed');
    api.close();
  });
  it('leases a session to one media client at a time', async () => {
    const api = createVoiceMediaApi({ internalToken: INTERNAL_TOKEN });
    await connect(api);
    const conflict = await api.fetch(
      request(
        VOICE_MEDIA_ROUTES.clientConnect,
        json({
          version: VOICE_MEDIA_PROTOCOL_VERSION,
          clientId: 'another-browser',
          connectionId: 'another-connection',
          clientKind: 'browser',
          controlLocation: 'local',
          capabilities: { capture: true, playback: true, captureActivity: true, autonomousOrchestration: true },
        }),
      ),
    );
    expect(conflict.status).toBe(409);
    api.close();
  });

  it.each(['disconnect', 'expiry'])('keeps a standby client fenced until owner %s', async (release) => {
    let now = 0;
    const api = createVoiceMediaApi({ internalToken: INTERNAL_TOKEN, now: () => now });
    await connect(api);
    const declaration = {
      version: VOICE_MEDIA_PROTOCOL_VERSION,
      clientId: 'standby-browser',
      connectionId: 'standby-connection',
      clientKind: 'browser',
      controlLocation: 'local',
      acceptStandby: true,
      capabilities: { capture: true, playback: true, captureActivity: true, autonomousOrchestration: true },
    };
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        const standby = await api.fetch(request(VOICE_MEDIA_ROUTES.clientConnect, json(declaration)));
        expect(standby.status).toBe(200);
        expect(await standby.json()).toMatchObject({
          version: VOICE_MEDIA_PROTOCOL_VERSION,
          standby: true,
          conflict: { code: 'VOICE_OWNERSHIP_CONFLICT', owner: { deviceId: 'device-browser' } },
        });
      }
      const heartbeat = (clientId: string, connectionId: string) =>
        api.fetch(request(VOICE_MEDIA_ROUTES.clientHeartbeat, json({ clientId, connectionId })));
      expect((await heartbeat(declaration.clientId, declaration.connectionId)).status).toBe(409);
      expect((await heartbeat(CLIENT_ID, CONNECTION_ID)).status).toBe(200);
      if (release === 'expiry') now = 15_001;
      else
        await api.fetch(
          request(VOICE_MEDIA_ROUTES.clientDisconnect, json({ clientId: CLIENT_ID, connectionId: CONNECTION_ID })),
        );
      const connected = await api.fetch(request(VOICE_MEDIA_ROUTES.clientConnect, json(declaration)));
      expect(connected.status).toBe(200);
      expect(await connected.json()).toMatchObject({
        version: VOICE_MEDIA_PROTOCOL_VERSION,
        cursor: expect.any(Number),
      });
      expect((await heartbeat(declaration.clientId, declaration.connectionId)).status).toBe(200);
    } finally {
      api.close();
    }
  });
  it('requires explicit takeover to move media to another device, regardless of locality', async () => {
    const api = createVoiceMediaApi({ internalToken: INTERNAL_TOKEN });
    await connect(api);
    expect(
      (
        await api.fetch(
          request(
            VOICE_MEDIA_ROUTES.hostPlaybackStart,
            json({ playbackId: 'playback-local', text: 'Move this narration to the remote client.' }),
            true,
          ),
        )
      ).status,
    ).toBe(201);

    const remoteConnect = await api.fetch(
      request(
        VOICE_MEDIA_ROUTES.clientConnect,
        json({
          version: VOICE_MEDIA_PROTOCOL_VERSION,
          clientId: 'remote-browser',
          connectionId: 'remote-connection',
          clientKind: 'browser',
          controlLocation: 'remote',
          takeoverGeneration: 1,
          capabilities: { capture: true, playback: true, captureActivity: true, autonomousOrchestration: true },
        }),
      ),
    );
    expect(remoteConnect.status).toBe(200);
    const remoteCursor = (await remoteConnect.json()) as { cursor: number };

    const localReconnect = await api.fetch(
      request(
        VOICE_MEDIA_ROUTES.clientConnect,
        json({
          version: VOICE_MEDIA_PROTOCOL_VERSION,
          clientId: 'local-browser-2',
          connectionId: 'local-connection-2',
          clientKind: 'browser',
          controlLocation: 'local',
          capabilities: { capture: true, playback: true, captureActivity: true, autonomousOrchestration: true },
        }),
      ),
    );
    expect(localReconnect.status).toBe(409);
    const displaced = await api.fetch(
      request(`${VOICE_MEDIA_ROUTES.hostPlaybackResult}?playbackId=playback-local`, {}, true),
    );
    expect(await displaced.json()).toMatchObject({ outcome: 'failed' });

    expect(
      (
        await api.fetch(
          request(
            VOICE_MEDIA_ROUTES.hostPlaybackStart,
            json({ playbackId: 'playback-remote', text: 'Narrate beside the user.' }),
            true,
          ),
        )
      ).status,
    ).toBe(201);
    const remoteEvent = await api.fetch(
      request(
        `${VOICE_MEDIA_ROUTES.clientEvents}?clientId=remote-browser&connectionId=remote-connection&after=${String(remoteCursor.cursor)}`,
      ),
    );
    expect(await remoteEvent.json()).toMatchObject({ type: 'playback-start', playbackId: 'playback-remote' });
    api.close();
  });
  it('lets one browser tab replace its stale runtime without accepting stale cleanup', async () => {
    const api = createVoiceMediaApi({ internalToken: INTERNAL_TOKEN });
    const replacementConnectionId = 'replacement-connection';
    await connect(api);

    await connect(api, replacementConnectionId);
    const staleDisconnect = await api.fetch(
      request(VOICE_MEDIA_ROUTES.clientDisconnect, json({ clientId: CLIENT_ID, connectionId: CONNECTION_ID })),
    );
    expect(staleDisconnect.status).toBe(409);

    expect(
      (await api.fetch(request(VOICE_MEDIA_ROUTES.hostCaptureStart, json({ captureId: 'capture-1' }), true))).status,
    ).toBe(201);
    expect(await nextEvent(api, 0, replacementConnectionId)).toMatchObject({
      type: 'capture-start',
      captureId: 'capture-1',
    });
    const stalePoll = await api.fetch(
      request(`${VOICE_MEDIA_ROUTES.clientEvents}?clientId=${CLIENT_ID}&connectionId=${CONNECTION_ID}&after=0`),
    );
    expect(stalePoll.status).toBe(409);
    api.close();
  });

  it('does not forward reordered client activity while preserving its PCM', async () => {
    const api = createVoiceMediaApi({ internalToken: INTERNAL_TOKEN });
    await connect(api);
    const started = await api.fetch(
      request(
        VOICE_MEDIA_ROUTES.hostCaptureStart,
        json({
          captureId: 'capture-ordered',
          configuration: { mode: 'autonomous', activityControl: 'client', endpointSilenceMs: 600 },
        }),
        true,
      ),
    );
    expect(started.status).toBe(201);

    const audioRoute = `${VOICE_MEDIA_ROUTES.clientAudio}?clientId=${CLIENT_ID}&connectionId=${CONNECTION_ID}&captureId=capture-ordered`;
    const send = (
      state: 'listening' | 'speech' | 'endpoint',
      elapsedMs: number,
      epoch = 0,
      classifiedSpeechMs = 0,
      echoDiscriminatedSpeechMs?: number,
    ): Promise<Response> =>
      Promise.resolve(
        api.fetch(
          request(audioRoute, {
            method: 'POST',
            headers: {
              'content-type': VOICE_MEDIA_CONTENT_TYPE,
              [VOICE_MEDIA_ACTIVITY_STATE_HEADER]: state,
              [VOICE_MEDIA_ACTIVITY_LEVEL_HEADER]: '-41',
              [VOICE_MEDIA_ACTIVITY_ELAPSED_HEADER]: String(elapsedMs),
              [VOICE_MEDIA_ACTIVITY_EPOCH_HEADER]: String(epoch),
              [VOICE_MEDIA_ACTIVITY_SPEECH_MS_HEADER]: String(classifiedSpeechMs),
              ...(echoDiscriminatedSpeechMs === undefined
                ? {}
                : { [VOICE_MEDIA_ACTIVITY_ECHO_SPEECH_MS_HEADER]: String(echoDiscriminatedSpeechMs) }),
            },
            body: new Uint8Array([1, 2]),
          }),
        ),
      );

    expect((await send('speech', 500, 0, 160, Number.NaN)).status).toBe(400);
    expect((await send('speech', 500, 0, 160, 200)).status).toBe(400);
    expect((await send('speech', 500, 0, 160, 120)).status).toBe(204);
    const speech = await api.fetch(
      request(`${VOICE_MEDIA_ROUTES.hostCaptureAudio}?captureId=capture-ordered`, {}, true),
    );
    expect(speech.headers.get(VOICE_MEDIA_ACTIVITY_STATE_HEADER)).toBe('speech');
    expect(speech.headers.get(VOICE_MEDIA_ACTIVITY_EPOCH_HEADER)).toBe('0');
    expect(speech.headers.get(VOICE_MEDIA_ACTIVITY_SPEECH_MS_HEADER)).toBe('160');
    expect(speech.headers.get(VOICE_MEDIA_ACTIVITY_ECHO_SPEECH_MS_HEADER)).toBe('120');

    expect((await send('speech', 550, 0, 180)).status).toBe(204);
    const omitted = await api.fetch(
      request(`${VOICE_MEDIA_ROUTES.hostCaptureAudio}?captureId=capture-ordered`, {}, true),
    );
    expect(omitted.headers.get(VOICE_MEDIA_ACTIVITY_STATE_HEADER)).toBe('speech');
    expect(omitted.headers.get(VOICE_MEDIA_ACTIVITY_ECHO_SPEECH_MS_HEADER)).toBeNull();

    expect((await send('endpoint', 600, 0, 200, 100)).status).toBe(204);
    const nonmonotonic = await api.fetch(
      request(`${VOICE_MEDIA_ROUTES.hostCaptureAudio}?captureId=capture-ordered`, {}, true),
    );
    expect(new Uint8Array(await nonmonotonic.arrayBuffer())).toEqual(new Uint8Array([1, 2]));
    expect(nonmonotonic.headers.get(VOICE_MEDIA_ACTIVITY_STATE_HEADER)).toBeNull();

    expect((await send('listening', 600, 1)).status).toBe(204);
    const reset = await api.fetch(
      request(`${VOICE_MEDIA_ROUTES.hostCaptureAudio}?captureId=capture-ordered`, {}, true),
    );
    expect(reset.headers.get(VOICE_MEDIA_ACTIVITY_STATE_HEADER)).toBe('listening');
    expect(reset.headers.get(VOICE_MEDIA_ACTIVITY_EPOCH_HEADER)).toBe('1');
    expect(reset.headers.get(VOICE_MEDIA_ACTIVITY_SPEECH_MS_HEADER)).toBe('0');
    api.close();
  });

  it('validates direct host capture lifecycle calls at the broker boundary', async () => {
    const api = createVoiceMediaApi({ internalToken: INTERNAL_TOKEN, clientConnectWaitMs: 0 });
    const media = (api as typeof api & { media: IVoiceMediaHostConnection }).media;
    const configuration = { mode: 'manual', activityControl: 'host' } as const;

    await expect(media.startCapture('capture-direct', configuration)).rejects.toMatchObject({ status: 503 });
    await connect(api);
    await expect(media.startCapture('', configuration)).rejects.toMatchObject({ status: 400 });
    await expect(
      media.startCapture('capture-invalid', { mode: 'manual', activityControl: 'client', endpointSilenceMs: 1 }),
    ).rejects.toMatchObject({ status: 400 });

    let releaseAcked = false;
    let resolveReleaseAck!: () => void;
    const releaseAck = new Promise<void>((resolve) => {
      resolveReleaseAck = () => {
        if (releaseAcked) return;
        releaseAcked = true;
        resolve();
      };
    });

    await media.startCapture('capture-direct', configuration);
    await expect(media.startCapture('capture-other', configuration)).rejects.toMatchObject({ status: 409 });
    await expect(media.readCapture('capture-other')).rejects.toMatchObject({ status: 409 });
    await expect(media.stopCapture('capture-other')).rejects.toMatchObject({ status: 409 });
    const stopping = media.stopCapture('capture-direct');
    await stopping;
    const aborting = media.abortCapture('capture-direct').then(() => resolveReleaseAck());
    await aborting;
    await releaseAck;
    expect(releaseAcked).toBe(true);
    await expect(media.readCapture('capture-direct')).rejects.toThrow('unexpectedly');
    api.close();
  });

  it('settles a pending narration read as failed when the 15-second client lease expires', async () => {
    vi.useFakeTimers();
    let now = 0;
    const api = createVoiceMediaApi({ internalToken: INTERNAL_TOKEN, now: () => now, clientConnectWaitMs: 0 });
    try {
      await connect(api);
      const media = (api as typeof api & { media: IVoiceMediaHostConnection }).media;
      const playback = new ClientTtsAdapter(media, {
        now: () => now,
        setInterval: (callback, milliseconds) => setInterval(callback, milliseconds),
        setTimeout: (callback, milliseconds) => setTimeout(callback, milliseconds),
        clear: (timer) => clearTimeout(timer),
      }).speak({ id: 1, kind: 'final', text: 'Narration', config: { engine: 'macos-say' } });
      await vi.advanceTimersByTimeAsync(0);
      now = 15_001;
      await vi.advanceTimersByTimeAsync(500);
      await expect(playback.completion).resolves.toMatchObject({
        outcome: 'failed',
        process: { code: 1, stderr: 'Voice media client lease expired.' },
      });
    } finally {
      api.close();
      vi.useRealTimers();
    }
  });

  it('validates direct streamed playback data and lifecycle calls', async () => {
    const api = createVoiceMediaApi({ internalToken: INTERNAL_TOKEN, clientConnectWaitMs: 0 });
    const media = (api as typeof api & { media: IVoiceMediaHostConnection }).media;
    const sendPlaybackAudio = media.sendPlaybackAudio;
    const sealPlaybackAudio = media.sealPlaybackAudio;
    if (!sendPlaybackAudio || !sealPlaybackAudio) throw new Error('Expected streamed playback support.');

    await expect(media.startPlayback({ playbackId: 'playback-direct', text: 'Status.' })).rejects.toMatchObject({
      status: 503,
    });
    await connect(api);
    await expect(media.startPlayback({ playbackId: '', text: 'Status.' })).rejects.toMatchObject({ status: 400 });
    await expect(media.startPlayback({ playbackId: 'playback-direct', text: '  ' })).rejects.toMatchObject({
      status: 400,
    });
    await expect(sendPlaybackAudio('missing', Buffer.from([1, 2]))).rejects.toMatchObject({ status: 409 });

    await expect(media.startPlayback({ playbackId: 'playback-direct', text: 'Status.' })).resolves.toBe('streamed');
    await expect(media.startPlayback({ playbackId: 'playback-other', text: 'Other.' })).rejects.toMatchObject({
      status: 409,
    });
    await expect(sendPlaybackAudio('playback-direct', Buffer.alloc(0))).rejects.toThrow('Invalid');
    await expect(sendPlaybackAudio('playback-direct', Buffer.from([1]))).rejects.toThrow('Invalid');
    await expect(sendPlaybackAudio('playback-direct', Buffer.alloc(1024 * 1024))).rejects.toThrow('Invalid');
    await sendPlaybackAudio('playback-direct', Buffer.from([1, 2]));
    await expect(sealPlaybackAudio('missing')).rejects.toMatchObject({ status: 409 });
    await sealPlaybackAudio('playback-direct', 'speaker stopped');
    await expect(sendPlaybackAudio('playback-direct', Buffer.from([1, 2]))).rejects.toMatchObject({
      status: 409,
    });
    await expect(media.stopPlayback('missing')).rejects.toMatchObject({ status: 409 });
    await media.abortPlayback('playback-direct');
    api.close();
  });

  it('bounds reconnect recovery to a new capture and rejects stale capture uploads', async () => {
    const api = createVoiceMediaApi({ internalToken: INTERNAL_TOKEN });
    await connect(api);
    expect(
      (await api.fetch(request(VOICE_MEDIA_ROUTES.hostCaptureStart, json({ captureId: 'capture-before' }), true)))
        .status,
    ).toBe(201);

    await connect(api, 'replacement-connection');
    expect(
      (await api.fetch(request(`${VOICE_MEDIA_ROUTES.hostCaptureAudio}?captureId=capture-before`, {}, true))).status,
    ).toBe(410);
    expect(
      (await api.fetch(request(VOICE_MEDIA_ROUTES.hostCaptureStart, json({ captureId: 'capture-after' }), true)))
        .status,
    ).toBe(201);

    const staleUpload = await api.fetch(
      request(
        `${VOICE_MEDIA_ROUTES.clientAudio}?clientId=${CLIENT_ID}&connectionId=replacement-connection&captureId=capture-before`,
        {
          method: 'POST',
          headers: { 'content-type': VOICE_MEDIA_CONTENT_TYPE },
          body: new Uint8Array([1, 2]),
        },
      ),
    );
    expect(staleUpload.status).toBe(409);
    const current = await api.fetch(
      request(`${VOICE_MEDIA_ROUTES.hostCaptureAudio}?captureId=capture-after`, {}, true),
    );
    expect(current.headers.get(VOICE_MEDIA_ACTIVITY_STATE_HEADER)).toBeNull();
    api.close();
  });
  it('hands off newer same-device tabs, fences retries, and compares cross-device takeover generations', async () => {
    let canonicalName = 'Office Mac';
    const broker = new VoiceMediaBroker({
      directEvents: wakeEvents([]),
      resolveDeviceName: async () => canonicalName,
    });
    const declare = (deviceId: string, instanceId: string, takeoverGeneration?: number, claimForActivation?: boolean) =>
      broker.fetch(
        request(VOICE_MEDIA_ROUTES.clientConnect, {
          ...json({
            version: VOICE_MEDIA_PROTOCOL_VERSION,
            clientId: instanceId,
            connectionId: `connection-${instanceId}`,
            clientKind: 'browser',
            controlLocation: 'local',
            capabilities: DEFAULT_CAPABILITIES,
            takeoverGeneration,
            claimForActivation,
          }),
          headers: {
            'content-type': 'application/json',
            [PO_CLIENT_METADATA_HEADER]: encodePoClientMetadata({
              version: 1,
              deviceId,
              instanceId,
              clientKind: 'web',
              deviceName: 'Stale cached name',
              nameUpdatedAt: 0,
            }),
          },
        }),
      );
    try {
      expect((await declare('device-a', 'tab-a1')).status).toBe(200);
      expect((await declare('device-a', 'tab-a2')).status).toBe(200);
      expect(broker.owner).toMatchObject({ deviceId: 'device-a', instanceId: 'tab-a2', generation: 2 });
      expect((await declare('device-a', 'tab-a1')).status).toBe(409);
      const conflict = await declare('device-b', 'tab-b');
      expect(conflict.status).toBe(409);
      expect(await conflict.json()).toMatchObject({
        error: 'Voice is active on Office Mac',
        code: 'VOICE_OWNERSHIP_CONFLICT',
        owner: { deviceName: 'Office Mac', generation: 2 },
      });
      canonicalName = 'Renamed Mac';
      expect(await (await declare('device-b', 'tab-b')).json()).toMatchObject({
        owner: { deviceName: 'Renamed Mac', generation: 2 },
      });
      const takeovers = await Promise.all([declare('device-b', 'tab-b', 2), declare('device-c', 'tab-c', 2)]);
      expect(takeovers.map((response) => response.status).sort((left, right) => left - right)).toEqual([200, 409]);
      expect(broker.owner).toMatchObject({ deviceId: 'device-b', generation: 3 });
      expect((await declare('device-a', 'tab-a2', 2)).status).toBe(409);
      expect((await declare('device-b', 'tab-b2')).status).toBe(200);
      expect((await declare('device-b', 'tab-b')).status).toBe(409);
      expect((await declare('device-b', 'tab-b', undefined, true)).status).toBe(200);
    } finally {
      broker.close();
    }
  });

  it('refuses missing metadata, mismatched instance ids, and v6 before ownership or provider effects', async () => {
    const createCall = vi.fn();
    const broker = new VoiceMediaBroker({ directEvents: wakeEvents([]), realtimeProvider: { createCall } });
    const body = {
      version: VOICE_MEDIA_PROTOCOL_VERSION,
      clientId: CLIENT_ID,
      connectionId: CONNECTION_ID,
      clientKind: 'browser',
      controlLocation: 'local',
      capabilities: DEFAULT_CAPABILITIES,
    };
    try {
      expect(
        (await broker.fetch(new Request(`http://voice.test${VOICE_MEDIA_ROUTES.clientConnect}`, json(body)))).status,
      ).toBe(426);
      expect(
        (await broker.fetch(request(VOICE_MEDIA_ROUTES.clientConnect, json({ ...body, version: 6 })))).status,
      ).toBe(400);
      const mismatched = request(VOICE_MEDIA_ROUTES.clientConnect, json(body));
      const changed = { ...body, clientId: 'another-instance' };
      expect(
        (await broker.fetch(new Request(mismatched, { method: 'POST', body: JSON.stringify(changed) }))).status,
      ).toBe(400);
      expect(
        (await broker.fetch(request(VOICE_MEDIA_ROUTES.clientConnect, json({ ...body, takeoverGeneration: 0 }))))
          .status,
      ).toBe(409);
      expect(broker.owner).toBeUndefined();
      expect(createCall).not.toHaveBeenCalled();
    } finally {
      broker.close();
    }
  });
});

it('does not reclaim ownership when a connect body resolves after close', async () => {
  const owners = new VoiceSessionOwners();
  const broker = new VoiceMediaBroker({ directEvents: wakeEvents([]), sessionId: 'work', sessionOwners: owners });
  const pending = broker.fetch(
    request(
      VOICE_MEDIA_ROUTES.clientConnect,
      json({
        version: VOICE_MEDIA_PROTOCOL_VERSION,
        clientId: CLIENT_ID,
        connectionId: CONNECTION_ID,
        clientKind: 'browser',
        controlLocation: 'local',
        capabilities: DEFAULT_CAPABILITIES,
      }),
    ),
  );
  broker.close();
  expect((await pending).status).toBe(503);
  expect(owners.get('work')).toBeUndefined();
});

it('cannot renew a polling client, start media or append direct playback across close', async () => {
  vi.useFakeTimers();
  const broker = new VoiceMediaBroker({ directEvents: wakeEvents([]) });
  try {
    await connect(broker);
    await broker.beginPlayback({ playbackId: 'p', text: 'test' });
    const poll = broker.fetch(
      request(
        VOICE_MEDIA_ROUTES.clientEvents + '?clientId=' + CLIENT_ID + '&connectionId=' + CONNECTION_ID + '&after=1',
      ),
    );
    const capture = broker.beginCapture('c');
    const playback = broker.beginPlayback({ playbackId: 'other', text: 'test' });
    broker.close();
    await expect(capture).rejects.toMatchObject({ status: 503 });
    await expect(playback).rejects.toMatchObject({ status: 503 });
    await expect(broker.beginPlayback({ playbackId: 'other', text: 'test' })).rejects.toMatchObject({ status: 503 });
    await expect(broker.media.sendPlaybackAudio!('p', Buffer.alloc(2))).rejects.toThrow();
    expect((await poll).status).toBe(204);
    expect(broker.readiness()).toMatchObject({ capture: false, playback: false });
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    broker.close();
    vi.useRealTimers();
  }
});

it.each(['capture', 'playback'])(
  'orders %s uploads, bounds aggregate admissions and cancels stalled readers',
  async (kind) => {
    const broker = new VoiceMediaBroker({ directEvents: wakeEvents([]), internalToken: INTERNAL_TOKEN });
    const playback = kind === 'playback';
    const client = '?clientId=' + CLIENT_ID + '&connectionId=' + CONNECTION_ID;
    const upload = async (body: ReadableStream<Uint8Array> | Uint8Array<ArrayBuffer>, signal?: AbortSignal) => {
      const init = {
        signal,
        method: 'POST',
        headers: { 'content-type': VOICE_MEDIA_CONTENT_TYPE },
        body,
        duplex: 'half' as const,
      };
      return broker.fetch(
        request(
          playback
            ? VOICE_MEDIA_ROUTES.hostPlaybackAudio + '?playbackId=p'
            : VOICE_MEDIA_ROUTES.clientAudio + client + '&captureId=c',
          init,
          playback,
        ),
      );
    };
    try {
      await connect(broker);
      if (playback) await broker.beginPlayback({ playbackId: 'p', text: 'test' });
      else await broker.beginCapture('c');
      let finish!: () => void;
      const first = upload(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array([1, 0]));
            finish = () => controller.close();
          },
        }),
      );
      const abort = new AbortController();
      const cancelWaiting = vi.fn();
      const waiting = upload(new ReadableStream({ cancel: cancelWaiting }), abort.signal);
      const second = upload(new Uint8Array([2, 0]));
      abort.abort();
      expect((await waiting).ok).toBe(false);
      expect(cancelWaiting).toHaveBeenCalledOnce();
      finish();
      expect((await first).status).toBe(204);
      expect((await second).status).toBe(204);
      for (const value of [1, 2]) {
        const bytes = playback
          ? new Uint8Array(
              await (
                await broker.fetch(request(VOICE_MEDIA_ROUTES.clientPlaybackAudio + client + '&playbackId=p'))
              ).arrayBuffer(),
            )
          : (await broker.captureAudio('c')).pcm;
        expect(bytes[0]).toBe(value);
      }
      const cancel = vi.fn();
      expect((await upload(new Uint8Array(64 * 1024))).status).toBe(204);
      const pending = Array.from({ length: playback ? 511 : 31 }, () => upload(new ReadableStream({ cancel })));
      expect((await upload(new Uint8Array(2))).status).toBe(playback ? 413 : 429);
      broker.close();
      expect((await Promise.all(pending)).every((response) => !response.ok)).toBe(true);
      expect(cancel).toHaveBeenCalledTimes(pending.length);
    } finally {
      broker.close();
    }
  },
);
