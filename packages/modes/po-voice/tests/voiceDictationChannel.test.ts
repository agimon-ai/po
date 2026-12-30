import type { PoDirectEventBus, PoHubChannelHost, PoHubSessionScope } from '@agimon-ai/po-core/hubChannel';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { VoiceDictationDelivery, createVoiceDictationChannel } from '../src/services/voiceMediaHubChannel/dictation';
import { createVoiceSessionApi } from '../src/services/voiceSessionApi';
import { VOICE_DICTATION_TYPE, type VoiceDictation } from '../src/types/voiceDictation';
import { testClientMetadataHeaders } from './support';

const registration = {
  hubConnectionId: 'tab',
  registrationId: 'reg',
  registrationGeneration: 1,
  verifiedPrincipal: 'member',
  originHostId: 'host',
  logicalDeviceId: 'device',
  instanceId: 'instance',
  mediaConnectionId: 'media',
};
function setup() {
  let current = registration;
  let listener: ((value: unknown) => void) | undefined;
  const events: PoDirectEventBus = {
    publish: vi.fn((_type, _session, value) => listener?.(value)),
    subscribe(_type, _session, callback, options) {
      expect(options?.replayLatest).toBe(false);
      listener = callback;
      return () => {
        listener = undefined;
      };
    },
    close: vi.fn(),
  };
  const wire: (VoiceDictation | undefined)[] = [];
  const channel = createVoiceDictationChannel();
  const source = channel.start({
    directEvents: events,
    mediaConnection: () => ({ canInteract: () => true }),
    publishToConnection: (connection: string, id: string, frame: VoiceDictation | undefined) => {
      expect([connection, id]).toEqual(['tab', 'session']);
      wire.push(frame);
      return true;
    },
  } as unknown as PoHubChannelHost);
  const scope = { sessionId: 'session' } as PoHubSessionScope;
  source.sessionAdded?.(scope);
  const delivery = new VoiceDictationDelivery('session', events, () => current);
  return {
    delivery,
    wire,
    events,
    channel,
    scope,
    source,
    rotate: (next: typeof registration) => {
      current = next;
    },
  };
}

describe('targeted ephemeral dictation', () => {
  afterEach(() => vi.useRealTimers());
  it('settles on send and cleanup failure without retrying the transcript', async () => {
    const { delivery, events } = setup();
    vi.mocked(events.publish).mockImplementation(() => {
      throw new Error('retired bus');
    });
    expect(await delivery.deliver(registration, 'text')).toEqual({
      delivered: false,
      reason: 'dictation_delivery_failed',
    });
    expect(events.publish).toHaveBeenCalledTimes(2);
    expect(vi.mocked(events.publish).mock.calls[1]?.[2]).toMatchObject({ frame: undefined });
  });
  it('serializes four waiting frames without replay or overwriting the unacked head', async () => {
    const { delivery, wire, events, source, scope, channel } = setup();
    expect(channel.deliveryMode).toBe('targeted_ephemeral');
    const pending = Array.from({ length: 5 }, (_, i) => delivery.deliver(registration, String(i)));
    expect(events.publish).toHaveBeenCalledWith(VOICE_DICTATION_TYPE, 'session', expect.anything(), { retain: false });
    expect(source.payloadFor(scope)).toBeUndefined();
    expect(await delivery.deliver(registration, 'overflow')).toEqual({
      delivered: false,
      reason: 'dictation_delivery_busy',
    });
    expect(wire).toEqual([{ id: expect.any(String), seq: 1, registrationGeneration: 1, text: '0' }]);
    const first = wire[0]!;
    expect(delivery.acknowledge(registration, { ...first, registrationGeneration: 2 })).toBe(false);
    for (const field of ['hubConnectionId', 'registrationId', 'verifiedPrincipal', 'originHostId'])
      expect(delivery.acknowledge({ ...registration, [field]: 'other' }, first)).toBe(false);
    expect(wire).toHaveLength(1);
    for (const [index, promise] of pending.entries()) {
      const frame = wire.at(-1)!;
      expect(frame.text).toBe(String(index));
      expect(delivery.acknowledge(registration, frame)).toBe(true);
      expect(delivery.acknowledge(registration, first)).toBe(false);
      expect(await promise).toEqual({ delivered: true });
      expect(wire[2 * index + 1]).toBeUndefined();
    }
  });
  it('promotes only on authenticated HTTP ack and ignores late expiry of the previous head', async () => {
    vi.useFakeTimers();
    const { delivery, wire, events } = setup();
    const api = createVoiceSessionApi({
      directEvents: events,
      manualTranscription: { transcribe: vi.fn() },
      voice: { dictation: delivery, retire: vi.fn() },
    });
    const post = async ({ id, registrationGeneration }: VoiceDictation, caller = registration) => {
      const response = await api.fetch(
        new Request('http://voice.test/client/dictation-ack', {
          method: 'POST',
          headers: testClientMetadataHeaders(registration.instanceId, registration.logicalDeviceId),
          body: JSON.stringify({ id, registrationGeneration }),
        }),
        undefined,
        { resolveMediaRegistration: () => caller },
      );
      return response.status;
    };
    try {
      const timer = vi.spyOn(globalThis, 'setTimeout');
      const first = delivery.deliver(registration, 'first');
      const expire = timer.mock.calls[0]![0];
      timer.mockRestore();
      const second = delivery.deliver(registration, 'second');
      const head = wire[0]!;
      expect(await post(head, { ...registration, verifiedPrincipal: 'foreign' })).toBe(409);
      expect(await post({ ...head, registrationGeneration: 2 })).toBe(409);
      expect(wire).toEqual([head]);
      expect(await post(head)).toBe(204);
      expect(await first).toEqual({ delivered: true });
      expect(wire).toEqual([head, undefined, expect.objectContaining({ seq: 2, text: 'second' })]);
      const promoted = wire[2]!;
      expect(await post(head)).toBe(409);
      if (typeof expire !== 'function') throw new Error('Expected an expiry callback');
      expire();
      expect(wire).toEqual([head, undefined, promoted]);
      expect(await post(promoted)).toBe(204);
      expect(await second).toEqual({ delivered: true });
      expect(wire).toEqual([head, undefined, promoted, undefined]);
    } finally {
      delivery.close();
      api.close();
    }
  });
  it('times out exactly one head, rejecting its late ack and reporting a missing composer', async () => {
    vi.useFakeTimers();
    const { delivery, wire } = setup();
    const first = delivery.deliver(registration, 'abc');
    const next = delivery.deliver(registration, 'def');
    vi.advanceTimersByTime(5000);
    expect(await first).toEqual({ delivered: false, reason: 'dictation_ack_timeout' });
    expect(delivery.acknowledge(registration, wire[0]!)).toBe(false);
    expect(wire).toHaveLength(3);
    expect(delivery.acknowledge(registration, { ...wire[2]!, delivered: false })).toBe(true);
    expect(await next).toEqual({ delivered: false, reason: 'composer_unmounted' });
  });
  it('rechecks live authority and closes all remaining work even across takeover', async () => {
    const { delivery, wire, rotate } = setup();
    const first = delivery.deliver(registration, 'abc');
    const next = delivery.deliver(registration, 'def');
    rotate({ ...registration, registrationGeneration: 2 });
    expect(delivery.acknowledge(registration, wire[0]!)).toBe(false);
    for (const pending of [first, next])
      expect(await pending).toEqual({ delivered: false, reason: 'registration_rotated' });
    expect(wire).toHaveLength(2);
    rotate({ ...registration, hubConnectionId: 'other' });
    expect(await delivery.deliver(registration, 'abc')).toMatchObject({ reason: 'takeover' });
    rotate(registration);
    const pending = [delivery.deliver(registration, 'abc'), delivery.deliver(registration, 'def')];
    delivery.close();
    for (const result of await Promise.all(pending)) expect(result).toMatchObject({ reason: 'retired' });
  });
});
