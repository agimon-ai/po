import { encodePoClientMetadata, PO_CLIENT_METADATA_HEADER } from '@agimon-ai/po-core/clientMetadata';
import { describe, expect, it, vi } from 'vitest';

import { VoiceMediaBroker } from '../src/services/clientMediaApi';
import {
  VOICE_MEDIA_EVENT_WAIT_NONE,
  VOICE_MEDIA_PROTOCOL_VERSION,
  VOICE_MEDIA_ROUTES,
} from '../src/types/clientMedia';
import { REALTIME_ROUTES } from '../src/types/realtime';

function metadata(clientId = 'browser', deviceId = 'device') {
  return {
    [PO_CLIENT_METADATA_HEADER]: encodePoClientMetadata({
      version: 1,
      deviceId,
      instanceId: clientId,
      clientKind: 'web',
      deviceName: 'Browser',
      nameUpdatedAt: 1,
    }),
  };
}
function post(path: string, value: object, deviceId = 'device'): Request {
  return new Request(`http://voice.test${path}`, {
    method: 'POST',
    headers: metadata((value as { clientId?: string }).clientId, deviceId),
    body: JSON.stringify(value),
  });
}
function fixture() {
  let ready = false;
  const createCall = vi.fn(async () => ({ sdp: 'answer', callId: 'fake-call' }));
  const broker = new VoiceMediaBroker({
    globalLive: { ready: () => ready },
    sessionId: 'global-live-companion',
    realtimeProvider: { createCall },
    clientConnectWaitMs: 0,
  });
  const client = { clientId: 'browser', connectionId: 'connection' };
  const connect = (declaration: object = {}, deviceId = 'device') =>
    broker.fetch(
      post(
        VOICE_MEDIA_ROUTES.clientConnect,
        {
          ...client,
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
          ...declaration,
        },
        deviceId,
      ),
    );
  return {
    broker,
    client,
    connect,
    createCall,
    setReady: () => {
      ready = true;
    },
  };
}

describe('device-bound global live media lease', () => {
  it('allows preactivation lease without granting capture or requesting microphone/provider', async () => {
    const { broker, client, connect, createCall, setReady } = fixture();
    try {
      expect((await connect()).status).toBe(200);
      expect(broker.browserConnected).toBe(true);
      expect(createCall).not.toHaveBeenCalled();
      expect((await broker.fetch(post(VOICE_MEDIA_ROUTES.hostCaptureStart, { captureId: 'capture' }))).status).toBe(
        404,
      );
      expect((await broker.fetch(post(VOICE_MEDIA_ROUTES.clientAudio, client))).status).toBe(404);
      await expect(broker.live.start('activation', 'instruction', new AbortController().signal)).rejects.toThrow();
      setReady();
      await broker.live.start('activation', 'instruction', new AbortController().signal);
      const event = await broker.fetch(
        new Request(
          `http://voice.test${VOICE_MEDIA_ROUTES.clientEvents}?clientId=${client.clientId}&connectionId=${client.connectionId}&after=0&wait=${VOICE_MEDIA_EVENT_WAIT_NONE}`,
          { headers: metadata() },
        ),
      );
      expect(await event.json()).toMatchObject({ type: 'realtime-start', activationId: 'activation' });
      expect(createCall).not.toHaveBeenCalled();
      expect(
        (
          await broker.fetch(
            post(REALTIME_ROUTES.clientNegotiate, {
              ...client,
              activationId: 'activation',
              callGenerationId: (await broker.live.poll('activation', 0, new AbortController().signal))
                .callGenerationId,
              sdp: 'offer',
            }),
          )
        ).status,
      ).toBe(200);
      expect(createCall).toHaveBeenCalledOnce();
      // Provider receives only its offer, instructions and signal, not client metadata.
      expect(JSON.stringify(createCall.mock.calls)).not.toContain('deviceName');
    } finally {
      broker.close();
    }
  });

  it('asks only the current browser activation to open a session', async () => {
    const { broker, client, connect, setReady } = fixture();
    try {
      await connect();
      setReady();
      await broker.live.start('activation', 'instruction', new AbortController().signal);
      await broker.fetch(
        post(REALTIME_ROUTES.clientNegotiate, {
          ...client,
          activationId: 'activation',
          callGenerationId: (await broker.live.poll('activation', 0, new AbortController().signal)).callGenerationId,
          sdp: 'offer',
        }),
      );
      expect(() => broker.openSession('stale', 'work')).toThrow('does not own');
      broker.approvalChanged();
      broker.openSession('activation', 'work');
      const events: object[] = [];
      for (let after = 0; ; after += 1) {
        const response = await broker.fetch(
          new Request(
            `http://voice.test${VOICE_MEDIA_ROUTES.clientEvents}?clientId=${client.clientId}&connectionId=${client.connectionId}&after=${after}&wait=0`,
            { headers: metadata() },
          ),
        );
        if (response.status === 204) break;
        events.push((await response.json()) as object);
      }
      expect(events.at(-2)).toMatchObject({
        type: 'approval-changed',
        activationId: 'activation',
        callGenerationId: expect.any(String),
      });
      expect(events.at(-1)).toMatchObject({ type: 'open-session', activationId: 'activation', sessionId: 'work' });
    } finally {
      broker.close();
    }
  });

  it('automatically hands same-device media to the newer tab and fences stale cleanup', async () => {
    const { broker, client: a, connect } = fixture();
    const b = { clientId: 'new-tab', connectionId: 'new-connection' };
    try {
      await connect();
      expect((await connect(b)).status).toBe(200);
      expect(broker.ownsBrowser(b)).toBe(true);
      expect(broker.ownsBrowser(a)).toBe(false);
      expect((await connect()).status).toBe(409);
      expect((await broker.fetch(post(VOICE_MEDIA_ROUTES.clientDisconnect, a))).status).toBe(409);
      expect(broker.ownsBrowser(b)).toBe(true);
      expect((await connect({ ...a, claimForActivation: true })).status).toBe(200);
      expect(broker.ownsBrowser(a)).toBe(true);
    } finally {
      broker.close();
    }
  });

  it('keeps activation through same-device handoff but requires fresh provider negotiation', async () => {
    const { broker, client: a, connect, setReady, createCall } = fixture();
    const b = { clientId: 'new-tab', connectionId: 'new-connection' };
    try {
      await connect();
      setReady();
      await broker.live.start('activation', 'instruction', new AbortController().signal);
      await broker.fetch(
        post(REALTIME_ROUTES.clientNegotiate, {
          ...a,
          activationId: 'activation',
          callGenerationId: (await broker.live.poll('activation', 0, new AbortController().signal)).callGenerationId,
          sdp: 'offer-a',
        }),
      );
      expect((await connect(b)).status).toBe(200);
      expect(
        (
          await broker.fetch(
            post(REALTIME_ROUTES.clientNegotiate, {
              ...a,
              activationId: 'activation',
              callGenerationId: (await broker.live.poll('activation', 0, new AbortController().signal))
                .callGenerationId,
              sdp: 'stale',
            }),
          )
        ).status,
      ).toBe(409);
      expect(
        (
          await broker.fetch(
            post(REALTIME_ROUTES.clientNegotiate, {
              ...b,
              activationId: 'activation',
              callGenerationId: (await broker.live.poll('activation', 0, new AbortController().signal))
                .callGenerationId,
              sdp: 'offer-b',
            }),
          )
        ).status,
      ).toBe(200);
      expect(createCall).toHaveBeenCalledTimes(2);
      expect(broker.ownsBrowser(b)).toBe(true);
    } finally {
      broker.close();
    }
  });

  it('refuses cross-device stealing and stale takeover generations', async () => {
    const { broker, connect } = fixture();
    const b = { clientId: 'tab-b', connectionId: 'connection-b' };
    try {
      await connect();
      const refusal = await connect({ ...b, claimForActivation: true }, 'other-device');
      expect(refusal.status).toBe(409);
      const conflict = (await refusal.json()) as { owner: { generation: number } };
      expect((await connect({ ...b, takeoverGeneration: conflict.owner.generation - 1 }, 'other-device')).status).toBe(
        409,
      );
      expect((await connect({ ...b, takeoverGeneration: conflict.owner.generation }, 'other-device')).status).toBe(200);
    } finally {
      broker.close();
    }
  });
});
