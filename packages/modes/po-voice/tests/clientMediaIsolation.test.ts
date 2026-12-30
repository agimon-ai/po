import { createHeadlessProtocol } from '@agimon-ai/po-core/headlessProtocol';
import type { PoHubMediaRegistration } from '@agimon-ai/po-core/hubChannel';
import { memoryLinkPair, poProtocol } from '@agimon-ai/po-core/protocolTransport';
import { expect, it, vi } from 'vitest';

import { VoiceMediaBroker } from '../src/services/clientMediaApi';
import { VOICE_MEDIA_PROTOCOL_VERSION } from '../src/types/clientMedia';
import { VOICE_OWNERSHIP_PROTOCOL_VERSION, VOICE_OWNERSHIP_ROUTES } from '../src/types/voiceOwnership';
import { testClientMetadataHeaders, testDirectEvents, testMediaRegistration } from './support';

const alice = testMediaRegistration('alice:1');
const replacement = testMediaRegistration('alice:1', {
  registrationId: 'next',
  registrationGeneration: 2,
  mediaConnectionId: 'next-link',
});
const declaration = {
  version: VOICE_MEDIA_PROTOCOL_VERSION,
  clientId: 'tab',
  connectionId: 'attempt',
  clientKind: 'browser',
  controlLocation: 'remote',
  capabilities: { capture: true, playback: true, captureActivity: false, autonomousOrchestration: false },
};
function request(registration: PoHubMediaRegistration | undefined, route: string, body?: object) {
  const headers = new Headers(testClientMetadataHeaders('tab'));
  headers.set('x-po-hub-media-registration', encodeURIComponent(JSON.stringify(alice)));
  return [
    new Request('http://voice/client/' + route, {
      headers,
      ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
    }),
    undefined,
    { resolveMediaRegistration: () => registration },
  ] as const;
}

it('requires a complete host binding, not a client assertion or a colliding device, principal, incarnation or host', async () => {
  const publish = vi.fn();
  const broker = new VoiceMediaBroker({ directEvents: { ...testDirectEvents, publish }, requireRegistration: true });
  try {
    for (const registration of [
      undefined,
      { ...alice, hubConnectionId: 'link' },
      { ...alice, instanceId: 'other' },
      { ...alice, logicalDeviceId: 'other' },
    ])
      expect((await broker.fetch(...request(registration, 'connect', declaration))).ok).toBe(false);
    expect((await broker.fetch(...request(alice, 'connect', { ...declaration, mediaConnectionId: 'forged' }))).ok).toBe(
      false,
    );
    expect(await (await broker.fetch(...request(alice, 'connect', declaration))).json()).toMatchObject({
      mediaConnectionId: 'link',
    });
    await broker.beginPlayback({ playbackId: 'private', text: 'secret' });
    expect(publish).toHaveBeenCalledWith(
      'voice_media_wake',
      'voice-media',
      expect.objectContaining({ mediaRegistration: alice }),
    );
    const events = 'events?clientId=tab&connectionId=link&after=0&wait=0';
    for (const registration of [
      undefined,
      { ...alice, verifiedPrincipal: 'alice:2' },
      { ...alice, verifiedPrincipal: 'bob:1' },
      { ...alice, originHostId: 'host-b' },
      { ...alice, hubConnectionId: 'other' },
    ]) {
      expect((await broker.fetch(...request(registration, events))).status).toBe(409);
    }
    expect((await broker.fetch(...request(alice, events.replace('link', 'attempt')))).status).toBe(409);
    expect(await (await broker.fetch(...request(alice, events))).json()).toMatchObject({ text: 'secret' });
    expect((await broker.fetch(...request(alice, 'connect?refreshCapabilities=true', declaration))).status).toBe(409);
    expect(
      (
        await broker.fetch(
          ...request(alice, 'connect?refreshCapabilities=true', { ...declaration, connectionId: 'link' }),
        )
      ).ok,
    ).toBe(true);
  } finally {
    broker.close();
  }
});

it('retires replay, PCM, pending long polls and capture work on same-device rotation', async () => {
  const broker = new VoiceMediaBroker({ directEvents: testDirectEvents, requireRegistration: true });
  try {
    await broker.fetch(...request(alice, 'connect', declaration));
    await broker.beginPlayback({ playbackId: 'private', text: 'secret' });
    await broker.beginCapture('old', { mode: 'manual', activityControl: 'host' });
    const read = broker.captureAudio('old');
    const audio = broker.fetch(...request(alice, 'playback-audio?clientId=tab&connectionId=link&playbackId=private'));
    const events = broker.fetch(...request(alice, 'events?clientId=tab&connectionId=link&after=2'));
    const lifetime = broker.clientSignal;
    expect((await broker.fetch(...request(replacement, 'connect', declaration))).ok).toBe(true);
    expect(lifetime.aborted).toBe(true);
    await expect(read).rejects.toThrow();
    expect((await audio).status).toBe(409);
    expect((await events).status).toBe(409);
    expect(
      (await broker.fetch(...request(replacement, 'events?clientId=tab&connectionId=next-link&after=0&wait=0'))).status,
    ).toBe(204);
    expect((await broker.fetch(...request(alice, 'heartbeat', { clientId: 'tab', connectionId: 'link' }))).status).toBe(
      409,
    );
    await expect(broker.media.sendPlaybackAudio!('private', Buffer.from([1, 2]))).rejects.toThrow();
  } finally {
    broker.close();
  }
});

it('rotates only on fresh connects and rechecks the hub after waiting for audio', async () => {
  const broker = new VoiceMediaBroker({ directEvents: testDirectEvents, requireRegistration: true });
  let registration: PoHubMediaRegistration | undefined = alice;
  const resolveMediaRegistration = vi.fn((_client: unknown, rotate?: boolean) => {
    if (rotate) registration = replacement;
    return registration;
  });
  const fetch = (route: string, body?: object) =>
    broker.fetch(request(undefined, route, body)[0], undefined, { resolveMediaRegistration });
  try {
    const response = await fetch('connect', declaration);
    expect(await response.json()).toMatchObject({ mediaConnectionId: 'next-link' });
    expect((await fetch('connect?refreshCapabilities=true', { ...declaration, connectionId: 'next-link' })).ok).toBe(
      true,
    );
    expect(resolveMediaRegistration.mock.calls.filter(([, rotate]) => rotate)).toHaveLength(1);
    await broker.beginPlayback({ playbackId: 'private', text: 'secret' });
    const poll = fetch('playback-audio?clientId=tab&connectionId=next-link&playbackId=private');
    registration = undefined;
    await expect(broker.media.sendPlaybackAudio!('private', Buffer.from([1, 2]))).rejects.toThrow();
    expect((await poll).status).toBe(409);
    expect(broker.mediaRegistration).toBeUndefined();
  } finally {
    broker.close();
  }
});

it('cancels a pending control and discards queued narration on rotation', async () => {
  const broker = new VoiceMediaBroker({ directEvents: testDirectEvents, requireRegistration: true, hubToken: 'hub' });
  const snapshot = {
    targets: [],
    registration: {
      version: VOICE_OWNERSHIP_PROTOCOL_VERSION,
      leaseId: 'lease',
      revision: 1,
      label: 'Voice',
      eligible: true,
      active: true,
    },
  } as const;
  try {
    await broker.fetch(...request(alice, 'connect', declaration));
    await broker.beginPlayback({ playbackId: 'private', text: 'secret' });
    await broker.media.sendPlaybackAudio!('private', Buffer.from([1, 2]));
    const sync = () => broker.syncOwnership({ targets: [], registration: snapshot.registration });
    await sync();
    const pending = broker.fetch(
      new Request('http://voice' + VOICE_OWNERSHIP_ROUTES.command, {
        method: 'POST',
        headers: { authorization: 'Bearer hub' },
        body: JSON.stringify({ version: VOICE_OWNERSHIP_PROTOCOL_VERSION, commandId: 'old', action: 'activate' }),
      }),
    );
    await vi.waitFor(async () => expect((await sync())?.commandId).toBe('old'));
    expect((await broker.fetch(...request(replacement, 'connect', declaration))).ok).toBe(true);
    expect((await pending).ok).toBe(false);
    expect(await sync()).toBeUndefined();
    expect(
      (
        await broker.fetch(
          ...request(replacement, 'playback-audio?clientId=tab&connectionId=next-link&playbackId=private'),
        )
      ).status,
    ).toBe(409);
  } finally {
    broker.close();
  }
});

it('does not rotate a replacement hub registration when an old connect body finishes late', async () => {
  const broker = new VoiceMediaBroker({ directEvents: testDirectEvents, requireRegistration: true });
  let current = alice;
  const resolveMediaRegistration = vi.fn((_client: unknown, _rotate?: boolean) => current);
  try {
    const response = broker.fetch(request(undefined, 'connect', declaration)[0], undefined, {
      resolveMediaRegistration,
    });
    current = replacement;
    expect((await response).status).toBe(409);
    expect(resolveMediaRegistration.mock.calls.some(([, rotate]) => rotate)).toBe(false);
    expect(broker.mediaRegistration).toBeUndefined();
  } finally {
    broker.close();
  }
});

it('keeps simultaneous host and session brokers live across independent rotations on one hub', async () => {
  const hub = {
    session: (id: string) => ({ id, workspaceId: 'w' }),
    disconnectChannels: vi.fn(),
    onEvent: () => () => undefined,
  } as unknown as Parameters<typeof createHeadlessProtocol>[0]['hub'];
  const protocol = createHeadlessProtocol({ protocol: poProtocol, hub });
  const identity = { verifiedPrincipal: 'alice', originHostId: 'host' };
  const client = {
    version: 1 as const,
    deviceId: 'test-device',
    instanceId: 'tab',
    clientKind: 'web' as const,
    deviceName: 'Test device',
    nameUpdatedAt: 0,
  };
  const [, server] = memoryLinkPair();
  protocol.accept(server, { client, mediaIdentity: identity });
  const mounts = [undefined, 'one', 'two'].map((sessionId) => {
    const broker = new VoiceMediaBroker({ directEvents: testDirectEvents, requireRegistration: true });
    const fetch = (route: string, body: object) =>
      broker.fetch(request(undefined, route, body)[0], undefined, {
        resolveMediaRegistration: (metadata, rotate) =>
          protocol.resolveMediaRegistration(identity, metadata, sessionId, rotate),
      });
    return {
      broker,
      connect: async () => {
        const response = await fetch('connect', declaration);
        expect(response.status).toBe(200);
        expect(broker.mediaRegistration).toBe(protocol.resolveMediaRegistration(identity, client, sessionId));
        return broker.mediaRegistration!.mediaConnectionId;
      },
      heartbeat: async (connectionId: string) => (await fetch('heartbeat', { clientId: 'tab', connectionId })).status,
    };
  });
  try {
    const ids = await Promise.all(mounts.map((mount) => mount.connect()));
    expect(new Set(ids).size).toBe(3);
    expect(new Set(mounts.map(({ broker }) => broker.mediaRegistration!.hubConnectionId)).size).toBe(1);
    for (const index of [1, 0, 2]) {
      const old = ids[index]!;
      const mount = mounts[index]!;
      ids[index] = await mount.connect();
      expect(await mount.heartbeat(old)).toBe(409);
      expect(await mount.heartbeat(ids[(index + 1) % ids.length]!)).toBe(409);
      for (const [i, other] of mounts.entries()) expect(await other.heartbeat(ids[i]!)).toBeLessThan(300);
    }
  } finally {
    for (const mount of mounts) mount.broker.close();
    await protocol.close();
  }
});
