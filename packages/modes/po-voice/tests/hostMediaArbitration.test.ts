import { encodePoClientMetadata, PO_CLIENT_METADATA_HEADER } from '@agimon-ai/po-core/clientMetadata';
import type { PoHostMediaArbitration } from '@agimon-ai/po-core/packageApi';
import { describe, expect, it, vi } from 'vitest';

import { VoiceMediaBroker } from '../src/services/clientMediaApi';
import { VOICE_MEDIA_PROTOCOL_VERSION, VOICE_MEDIA_ROUTES } from '../src/types/clientMedia';
import { VOICE_OWNERSHIP_PROTOCOL_VERSION } from '../src/types/voiceOwnership';

function post(path: string, body: object, deviceId = 'device-a'): Request {
  return new Request(`http://voice.test${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      [PO_CLIENT_METADATA_HEADER]: encodePoClientMetadata({
        version: 1,
        deviceId,
        instanceId: 'browser',
        clientKind: 'web',
        deviceName: deviceId,
        nameUpdatedAt: 0,
      }),
    },
    body: JSON.stringify(body),
  });
}

interface ControllableReleaseAck {
  readonly promise: Promise<void>;
  readonly settled: () => boolean;
  readonly acknowledge: () => void;
}

function createControllableReleaseAck(): ControllableReleaseAck {
  let isSettled = false;
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = () => {
      if (isSettled) return;
      isSettled = true;
      res();
    };
  });
  return {
    promise,
    settled: () => isSettled,
    acknowledge: resolve,
  };
}

describe('host-owned voice media arbitration', () => {
  it('allows concurrent devices and keeps the other device active after cleanup', async () => {
    const owners = new Map<() => boolean, () => string | undefined>();
    const unregisterCount = new Map<() => boolean, number>();
    const releaseAcks = {
      deviceA: createControllableReleaseAck(),
      deviceB: createControllableReleaseAck(),
    };
    const releaseList = [releaseAcks.deviceA, releaseAcks.deviceB];
    const ackByBusy = new Map<() => boolean, ControllableReleaseAck>();
    const mediaArbitration: PoHostMediaArbitration = {
      register(busy, deviceId) {
        owners.set(busy, deviceId);
        const ack = releaseList[ackByBusy.size];
        if (ack) ackByBusy.set(busy, ack);
        return () => {
          unregisterCount.set(busy, (unregisterCount.get(busy) ?? 0) + 1);
          owners.delete(busy);
          ack?.acknowledge();
        };
      },
      available(busy, deviceId) {
        return [...owners].every(([other, owner]) => other === busy || owner() !== deviceId || !other());
      },
    };
    const brokers = ['device-a', 'device-b'].map(
      (sessionId) =>
        new VoiceMediaBroker({
          sessionId,
          mediaArbitration,
          directEvents: { publish: vi.fn() } as never,
          clientConnectWaitMs: 0,
        }),
    );
    try {
      for (const [index, broker] of brokers.entries()) {
        expect(
          (
            await broker.fetch(
              post(
                VOICE_MEDIA_ROUTES.clientConnect,
                {
                  version: VOICE_MEDIA_PROTOCOL_VERSION,
                  clientId: 'browser',
                  connectionId: 'connection',
                  clientKind: 'browser',
                  controlLocation: 'remote',
                  capabilities: {
                    capture: true,
                    playback: true,
                    captureActivity: false,
                    autonomousOrchestration: false,
                  },
                },
                index === 0 ? 'device-a' : 'device-b',
              ),
            )
          ).status,
        ).toBe(200);
        await broker.beginCapture('capture');
      }
      expect(owners.size).toBe(2);
      brokers[0]!.close();
      await releaseAcks.deviceA.promise;
      expect(releaseAcks.deviceA.settled()).toBe(true);
      expect(releaseAcks.deviceB.settled()).toBe(false);
      expect(brokers[1]!.readiness().capture).toBe(true);
      await brokers[1]!.endCapture('capture', true);
      await expect(brokers[1]!.beginPlayback({ playbackId: 'still-active', text: 'Device B' })).resolves.toBe(
        'streamed',
      );
      expect(unregisterCount.size).toBe(1);
    } finally {
      for (const broker of brokers) broker.close();
    }
  });
  it('excludes session playback and capture from the persistent global WebRTC companion', async () => {
    const owners = new Map<() => boolean, () => string | undefined>();
    const mediaArbitration: PoHostMediaArbitration = {
      register(busy, deviceId) {
        owners.set(busy, deviceId);
        return () => {
          if (owners.get(busy) === deviceId) owners.delete(busy);
        };
      },
      available(busy, deviceId) {
        return [...owners].every(([other, owner]) => other === busy || owner() !== deviceId || !other());
      },
    };
    const session = new VoiceMediaBroker({
      sessionId: 'native-session',
      directEvents: { publish: vi.fn() } as never,
      clientConnectWaitMs: 0,
      mediaArbitration,
    });
    const global = new VoiceMediaBroker({
      sessionId: 'global-live-companion',
      globalLive: { ready: () => true },
      realtimeProvider: { createCall: vi.fn(async () => ({ sdp: 'answer', callId: 'call' })) },
      clientConnectWaitMs: 0,
      mediaArbitration,
    });
    const client = { clientId: 'browser', connectionId: 'connection' };
    const connect = (broker: VoiceMediaBroker, capture: boolean, playback: boolean) =>
      broker.fetch(
        post(VOICE_MEDIA_ROUTES.clientConnect, {
          ...client,
          version: VOICE_MEDIA_PROTOCOL_VERSION,
          clientKind: 'browser',
          controlLocation: 'remote',
          capabilities: { capture, playback, captureActivity: false, autonomousOrchestration: false, realtime: true },
        }),
      );
    try {
      expect((await connect(session, true, true)).status).toBe(200);
      expect((await connect(global, false, false)).status).toBe(200);
      await session.beginPlayback({ playbackId: 'speech-1', text: 'An answer.' });
      await expect(global.live.start('activation', 'instructions', new AbortController().signal)).rejects.toThrow(
        /another|legacy/i,
      );
      expect(
        (
          await session.fetch(
            post(VOICE_MEDIA_ROUTES.clientPlaybackResult, {
              ...client,
              playbackId: 'speech-1',
              outcome: 'completed',
            }),
          )
        ).status,
      ).toBe(204);
      const registration = {
        version: VOICE_OWNERSHIP_PROTOCOL_VERSION,
        leaseId: 'legacy-lease',
        revision: 1,
        label: 'Legacy',
        eligible: true,
        active: true,
      } as const;
      await session.syncOwnership({ registration, targets: [] });
      await expect(global.live.start('activation', 'instructions', new AbortController().signal)).rejects.toThrow(
        /another|legacy/i,
      );
      await session.syncOwnership({
        registration: { ...registration, active: false },
        handoff: {
          version: VOICE_OWNERSHIP_PROTOCOL_VERSION,
          requestId: 'transfer',
          handle: 'target',
          catalogRevision: 'revision',
        },
        targets: [],
      });
      await expect(global.live.start('activation', 'instructions', new AbortController().signal)).rejects.toThrow(
        /another|legacy/i,
      );
      const liveReleaseAck = createControllableReleaseAck();
      const sessionReleaseAck = createControllableReleaseAck();
      await session.syncOwnership({ registration: { ...registration, active: false }, targets: [] });
      await global.live.start('activation', 'instructions', new AbortController().signal);
      await expect(session.beginCapture('capture-1')).rejects.toThrow(/another|live/i);
      const stoppingLive = global.live.stop('activation').then(() => liveReleaseAck.acknowledge());
      await stoppingLive;
      await liveReleaseAck.promise;
      expect(liveReleaseAck.settled()).toBe(true);
      await session.beginCapture('capture-1');
      session.close();
      sessionReleaseAck.acknowledge();
      await sessionReleaseAck.promise;
      expect(sessionReleaseAck.settled()).toBe(true);
      await global.live.start('next-activation', 'instructions', new AbortController().signal);
    } finally {
      session.close();
      global.close();
    }
  });
});
