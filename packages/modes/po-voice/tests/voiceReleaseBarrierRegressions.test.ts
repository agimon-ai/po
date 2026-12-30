import { encodePoClientMetadata, PO_CLIENT_METADATA_HEADER } from '@agimon-ai/po-core/clientMetadata';
import type { PoHostMediaArbitration } from '@agimon-ai/po-core/packageApi';
import type { HostMediaObligation, HostMediaReleaseStore, HostMediaProvenance } from '@agimon-ai/po-core/serverPlugin';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { VoiceMediaBroker } from '../src/services/clientMediaApi';
import {
  VOICE_MEDIA_PROTOCOL_VERSION,
  VOICE_MEDIA_ROUTES,
  type VoiceMediaConnectResult,
  type VoiceMediaClientEvent,
} from '../src/types/clientMedia';

interface ReleaseBarrier {
  readonly promise: Promise<void>;
  readonly settled: () => boolean;
  readonly release: () => void;
}

function createReleaseBarrier(): ReleaseBarrier {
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
    release: resolve,
  };
}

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

describe('voice release barrier regressions', () => {
  it('keeps a controllable release barrier unsettled until explicitly released and ignores duplicate releases', async () => {
    const barrier = createReleaseBarrier();
    let resolved = false;
    const waited = barrier.promise.then(() => {
      resolved = true;
    });

    await Promise.resolve();
    expect(barrier.settled()).toBe(false);
    expect(resolved).toBe(false);

    barrier.release();
    barrier.release();
    await waited;

    expect(barrier.settled()).toBe(true);
    expect(resolved).toBe(true);
  });

  it('tracks arbitration unregister separately per device when closing one broker', async () => {
    const owners = new Map<() => boolean, () => string | undefined>();
    const releaseBarriers = {
      deviceA: createReleaseBarrier(),
      deviceB: createReleaseBarrier(),
    };
    const releaseList = [releaseBarriers.deviceA, releaseBarriers.deviceB];
    const barrierByBusy = new Map<() => boolean, ReleaseBarrier>();
    const mediaArbitration: PoHostMediaArbitration = {
      register(busy, deviceId) {
        owners.set(busy, deviceId);
        const barrier = releaseList[barrierByBusy.size];
        if (barrier) barrierByBusy.set(busy, barrier);
        return () => {
          owners.delete(busy);
          barrier?.release();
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
        const deviceId = index === 0 ? 'device-a' : 'device-b';
        const response = await broker.fetch(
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
            deviceId,
          ),
        );
        expect(response.status).toBe(200);
        await broker.beginCapture('capture');
      }

      expect(owners.size).toBe(2);
      expect(releaseBarriers.deviceA.settled()).toBe(false);
      expect(releaseBarriers.deviceB.settled()).toBe(false);

      brokers[0]!.close();
      await releaseBarriers.deviceA.promise;
      expect(releaseBarriers.deviceA.settled()).toBe(true);
      expect(releaseBarriers.deviceB.settled()).toBe(false);
      expect(brokers[1]!.readiness().capture).toBe(true);
    } finally {
      for (const broker of brokers) broker.close();
    }
  });

  const brokers: VoiceMediaBroker[] = [];
  afterEach(() => {
    for (const broker of brokers.splice(0)) broker.close();
  });

  // Stateful host port shared by replacement brokers; proof policy itself is tested by core.
  function host(): HostMediaReleaseStore {
    const entries = new Map<
      number,
      {
        sessionId: string;
        provenance?: HostMediaProvenance;
        acquisitionToken?: string;
        pending: Map<HostMediaObligation, (() => Promise<boolean>) | undefined>;
      }
    >();
    return {
      begin(input) {
        const id = entries.size + 1;
        entries.set(id, { ...input, pending: new Map() });
        return id;
      },
      require(input) {
        entries.get(input.retirementGeneration)!.pending.set(input.obligation, input.cleanup);
      },
      updateAcquisition(input) {
        entries.get(input.retirementGeneration)!.acquisitionToken = input.acquisitionToken;
      },
      blocked(input) {
        return [...entries].some(
          ([id, row]) =>
            id !== input.excludeRetirementGeneration &&
            row.pending.size &&
            (row.sessionId === input.sessionId ||
              row.provenance?.logicalDeviceId === input.provenance?.logicalDeviceId),
        );
      },
      status(sessionId) {
        return [...entries]
          .filter(([, row]) => row.sessionId === sessionId && row.pending.size)
          .map(([retirementGeneration, row]) => ({
            retirementGeneration,
            sessionId,
            obligations: [...row.pending.keys()],
          }));
      },
      async recover(input) {
        const row = entries.get(input.retirementGeneration);
        if (
          !row ||
          input.sessionId !== row.sessionId ||
          input.provenance?.registrationId !== row.provenance?.registrationId
        )
          return false;
        const proof =
          input.hardwareReleased && input.acquisitionToken && input.acquisitionToken === row.acquisitionToken;
        if (
          !(proof && (input.obligation === 'device' || (input.peerClosed && input.obligation === 'provider'))) &&
          !(await row.pending.get(input.obligation)?.())
        )
          return false;
        return row.pending.delete(input.obligation);
      },
      end: vi.fn(),
    };
  }

  async function connect(
    mediaRelease: HostMediaReleaseStore,
    sessionId = 'daily',
    device = 'device-a',
    negotiated = true,
    live = false,
  ) {
    const registration = {
      registrationId: crypto.randomUUID(),
      registrationGeneration: 1,
      logicalDeviceId: device,
      instanceId: 'browser',
      originHostId: 'host',
      verifiedPrincipal: 'owner',
      hubConnectionId: 'hub',
      mediaConnectionId: 'connection',
    };
    const transport = { resolveMediaRegistration: () => registration };
    const broker = new VoiceMediaBroker({
      sessionId,
      mediaRelease,
      clientConnectWaitMs: 0,
      requireRegistration: true,
      directEvents: { publish: vi.fn() } as never,
      ...(live
        ? {
            globalLive: { ready: () => true },
            realtimeProvider: { createCall: async () => ({ sdp: 'answer', callId: 'rtc_test' }) },
          }
        : {}),
    });
    brokers.push(broker);
    const send = async (path: string, body: object) =>
      broker.fetch(
        post(path, { clientId: 'browser', connectionId: 'connection', ...body }, device),
        undefined,
        transport,
      );
    const response = await send(VOICE_MEDIA_ROUTES.clientConnect, {
      version: 7,
      clientKind: 'browser',
      controlLocation: 'remote',
      capabilities: {
        capture: true,
        playback: true,
        captureActivity: false,
        autonomousOrchestration: true,
        terminalDeviceRelease: negotiated,
        realtime: live,
      },
    });
    expect(response.status).toBe(200);
    const result = (await response.json()) as VoiceMediaConnectResult;
    const event = async (after = 0) => {
      const request = new Request(
        'http://voice.test/client/events?clientId=browser&connectionId=connection&wait=0&after=' + after,
        { headers: post('/', {}, device).headers },
      );
      const response = await broker.fetch(request, undefined, transport);
      return (await response.json()) as VoiceMediaClientEvent;
    };
    const start = async (captureId = 'one', after = 0) => {
      await broker.beginCapture(captureId, { mode: 'autonomous', activityControl: 'host' });
      const started = await event(after);
      if (started.type !== 'capture-start') throw new Error('Missing capture-start');
      return started;
    };
    const release = (token: string | undefined, generation: number | undefined, extra = {}) =>
      send(VOICE_MEDIA_ROUTES.clientDeviceReleased, {
        hardwareReleased: true,
        acquisitionToken: token,
        retirementGeneration: generation,
        ...extra,
      });
    return { broker, result, send, start, event, release, transport };
  }

  it('rejects a waiting poll when registration is revoked and records only the reason', async () => {
    const f = await connect(host());
    const recordEvent = vi.fn();
    f.broker.setTelemetry({ recordEvent });
    const pending = f.broker.fetch(
      new Request('http://voice.test/client/events?clientId=browser&connectionId=connection', {
        headers: post('/', {}).headers,
      }),
      undefined,
      f.transport,
    );
    const previous = f.transport.resolveMediaRegistration();
    f.transport.resolveMediaRegistration = () => ({ ...previous, registrationGeneration: 2 });
    expect((await f.send('/client/heartbeat', {})).status).toBe(409);
    expect((await pending).status).toBe(409);
    expect(recordEvent).toHaveBeenCalledExactlyOnceWith('voice.live.poll.conflict', {
      poll_conflict: 'registration_changed',
    });
  });

  it('blocks new capture and cross-session rebinding until exact terminal hardware release', async () => {
    const store = host();
    const f = await connect(store);
    expect(f.result.registrationGeneration).toBe(1);
    expect(f.result.terminalDeviceRelease).toBe(true);
    expect(f.result.acquisitionToken).toMatch(/^[a-f0-9]{64}$/);
    const start = await f.start();
    expect(start.acquisitionToken).not.toBe(f.result.acquisitionToken);
    const stopping = f.broker.releaseDevice();
    expect(await f.event(start.sequence)).toMatchObject({ type: 'capture-abort', terminalDeviceRelease: true });
    const destination = await connect(store, 'next');
    await expect(destination.start()).rejects.toThrow('release');
    await expect(f.start()).rejects.toThrow('release');
    expect(
      (await f.release(start.acquisitionToken, start.retirementGeneration, { teardownError: 'failed' })).status,
    ).toBe(409);
    expect((await f.release(f.result.acquisitionToken, start.retirementGeneration)).status).toBe(409);
    expect((await f.release(start.acquisitionToken, start.retirementGeneration)).status).toBe(204);
    await stopping;
    expect(f.broker.deviceReleased()).toBe(true);
    expect((await destination.start()).acquisitionToken).not.toBe(start.acquisitionToken);
  });

  it('rotates each negotiated turn and rejects stale proofs for the successor', async () => {
    const f = await connect(host());
    const first = await f.start();
    await f.send(VOICE_MEDIA_ROUTES.clientCaptureStopped, { captureId: first.captureId });
    const second = await f.start('two', first.sequence);
    expect(second.acquisitionToken).not.toBe(first.acquisitionToken);
    const stopping = f.broker.releaseDevice();
    expect((await f.release(first.acquisitionToken, first.retirementGeneration)).status).toBe(409);
    expect((await f.release(second.acquisitionToken, second.retirementGeneration)).status).toBe(204);
    await stopping;
  });

  it('keeps physical release outstanding through failed legacy retirement, disposal and replacement', async () => {
    const store = host();
    const f = await connect(store, 'daily', 'device-a', false);
    expect(f.result.acquisitionToken).toBeUndefined();
    const first = await f.start();
    expect(first.acquisitionToken).toBeUndefined();
    await f.send(VOICE_MEDIA_ROUTES.clientCaptureStopped, { captureId: first.captureId });
    await expect(f.start()).rejects.toThrow('release');
    const recordEvent = vi.fn();
    f.broker.setTelemetry({ recordEvent });
    await expect(f.broker.releaseDevice()).rejects.toThrow('release');
    expect(recordEvent).toHaveBeenCalledWith('voice.live.release.unconfirmed', {
      release_negotiated: false,
      device_pending: true,
      provider_pending: false,
    });
    f.broker.close();
    const replacement = await connect(store);
    await expect(replacement.start()).rejects.toThrow('release');
    expect(store.status('daily')[0]?.obligations).toEqual(['device']);
  });

  it('isolates unrelated sessions while a delayed release is outstanding', async () => {
    const store = host();
    const f = await connect(store);
    const first = await f.start();
    const stopping = f.broker.releaseDevice();
    const other = await connect(store, 'other', 'device-b');
    await other.start();
    expect((await other.release(first.acquisitionToken, first.retirementGeneration)).status).toBe(409);
    expect((await f.release(first.acquisitionToken, first.retirementGeneration)).status).toBe(204);
    await stopping;
    expect(other.broker.deviceReleased()).toBe(false);
  });

  it('keeps the peer obligation after legacy closed and accepts only exact retiring Live proof', async () => {
    const store = host();
    const f = await connect(store, 'live', 'device-a', true, true);
    await f.broker.live.start('activation', 'instructions', new AbortController().signal);
    const start = await f.event();
    if (start.type !== 'realtime-start') throw new Error('Missing realtime-start');
    expect(start.acquisitionToken).toMatch(/^[a-f0-9]{64}$/);
    expect(start.acquisitionToken).not.toBe(f.result.acquisitionToken);
    const binding = { activationId: start.activationId, callGenerationId: start.callGenerationId };
    expect((await f.send('/client/realtime/negotiate', { ...binding, sdp: 'offer' })).status).toBe(200);
    const report = f.broker.retiringRealtimeReport()!;
    const state = { connection: 'closed', listening: false, speaking: false, muted: false };
    expect((await f.send('/client/realtime/state', { ...binding, state })).status).toBe(204);
    expect(f.broker.realtimeActive).toBe(false);
    expect(store.status('live')[0]?.obligations).toEqual(expect.arrayContaining(['device', 'provider']));
    const body = {
      ...binding,
      clientId: 'browser',
      connectionId: 'connection',
      state: {
        ...state,
        acquisitionToken: start.acquisitionToken,
        retirementGeneration: start.retirementGeneration,
        peerClosed: true,
        hardwareReleased: true,
      },
    };
    expect((await report.confirm({ ...body, connectionId: 'replacement' })).status).toBe(409);
    expect((await report.confirm({ ...body, state: { ...body.state, connection: 'connected' } })).status).toBe(409);
    expect(
      (await report.confirm({ ...body, state: { ...body.state, acquisitionToken: f.result.acquisitionToken } })).status,
    ).toBe(409);
    expect((await report.confirm({ ...body, state: { ...body.state, peerClosed: false } })).status).toBe(204);
    expect(store.status('live')[0]?.obligations).toEqual(['provider']);
    expect((await report.confirm(body)).status).toBe(204);
    expect(store.status('live')).toEqual([]);
  });

  it('clears a pre-SDP peer abort independently of terminal device release', async () => {
    const store = host();
    const f = await connect(store, 'live', 'device-a', true, true);
    await f.broker.live.start('activation', 'instructions', new AbortController().signal);
    const start = await f.event();
    if (start.type !== 'realtime-start') throw new Error('Missing realtime-start');
    const stopping = f.broker.live.stop('activation');
    await vi.waitFor(() => expect(store.status('live')[0]?.obligations).toEqual(['device']));
    const state = {
      connection: 'closed',
      listening: false,
      speaking: false,
      muted: false,
      hardwareReleased: true,
      retirementGeneration: start.retirementGeneration,
      acquisitionToken: start.acquisitionToken,
    };
    expect(
      (
        await f.send('/client/realtime/state', {
          activationId: 'activation',
          callGenerationId: start.callGenerationId,
          state,
        })
      ).status,
    ).toBe(204);
    await stopping;
    expect(store.status('live')).toEqual([]);
  });

  it('keeps the Live cursor during handoff and reacquires for the destination only after terminal proof', async () => {
    const store = host();
    const f = await connect(store, 'live', 'device-a', true, true);
    const signal = new AbortController().signal;
    await f.broker.live.start('activation', 'instructions', signal);
    const first = await f.event();
    if (first.type !== 'realtime-start') throw new Error('Missing realtime-start');
    const binding = { activationId: 'activation', callGenerationId: first.callGenerationId };
    await f.send('/client/realtime/negotiate', { ...binding, sdp: 'offer' });
    const moving = f.broker.handoffRealtime('activation', 'new instructions', 'destination');
    const stop = await f.event(first.sequence);
    // A plain stop makes the page retire its client before the replacement call starts.
    expect(stop).toMatchObject({ type: 'realtime-stop', moving: true });
    expect((await f.broker.live.poll('activation', 0, signal)).state).toBe('connecting');
    expect(store.status('destination')).toEqual([]);
    const state = {
      connection: 'closed',
      listening: false,
      speaking: false,
      muted: false,
      hardwareReleased: true,
      peerClosed: true,
      retirementGeneration: first.retirementGeneration,
      acquisitionToken: first.acquisitionToken,
    };
    expect((await f.send('/client/realtime/state', { ...binding, state })).status).toBe(204);
    await moving;
    const second = await f.event(stop.sequence);
    if (second.type !== 'realtime-start') throw new Error('Missing successor');
    expect(second.acquisitionToken).not.toBe(first.acquisitionToken);
    expect(second.callGenerationId).not.toBe(first.callGenerationId);
    expect(store.status('live')).toEqual([]);
    expect(store.status('destination')[0]?.retirementGeneration).toBe(second.retirementGeneration);
    expect((await f.send('/client/realtime/state', { ...binding, state })).status).toBe(409);
  });

  it('tells the page the call ended when a move is abandoned before its replacement starts', async () => {
    const store = host();
    const f = await connect(store, 'live', 'device-a', true, true);
    const signal = new AbortController().signal;
    await f.broker.live.start('activation', 'instructions', signal);
    const first = await f.event();
    if (first.type !== 'realtime-start') throw new Error('Missing realtime-start');
    const binding = { activationId: 'activation', callGenerationId: first.callGenerationId };
    await f.send('/client/realtime/negotiate', { ...binding, sdp: 'offer' });
    const moving = f.broker.handoffRealtime('activation', 'new instructions', 'destination');
    const refused = expect(moving).rejects.toThrow();
    const stop = await f.event(first.sequence);
    expect(stop).toMatchObject({ type: 'realtime-stop', moving: true });
    const stopping = f.broker.live.stop('activation').catch(() => undefined);
    const ended = await f.event(stop.sequence);
    expect(ended).toMatchObject({ type: 'realtime-stop', activationId: 'activation' });
    expect(ended).not.toHaveProperty('moving');
    const state = {
      connection: 'closed',
      listening: false,
      speaking: false,
      muted: false,
      hardwareReleased: true,
      peerClosed: true,
      retirementGeneration: first.retirementGeneration,
      acquisitionToken: first.acquisitionToken,
    };
    await f.send('/client/realtime/state', { ...binding, state });
    await Promise.all([refused, stopping]);
    expect(store.status('live')).toEqual([]);
    expect(store.status('destination')).toEqual([]);
  });
});
