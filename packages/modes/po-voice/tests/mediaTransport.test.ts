import type { SessionPeer } from '@agimon-ai/po-network';
import { afterEach, expect, it, vi } from 'vitest';

import {
  createMediaSession,
  mediaSessionFetch,
  mediaSessionWire,
  parseMediaSession,
  verifyMediaSession,
} from '../src/services/voicePeerRelay/mediaTransport';

const peer: SessionPeer = {
  hostId: 'remote',
  url: 'https://remote.example.test/',
  secret: 'unused',
  allowedSessionIds: [],
  allowedVoiceSessionIds: ['session'],
};
const payload = '{"audio":"🎵"}';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function pair() {
  const receiver = createMediaSession();
  const sender = parseMediaSession(mediaSessionWire(receiver))!;
  const sign = async (seq: number) => {
    let request: Request | undefined;
    vi.stubGlobal('fetch', (url: URL, init: RequestInit) => {
      request = new Request(url, init);
      return Promise.resolve(new Response());
    });
    sender.nextSeq = seq;
    await mediaSessionFetch(peer, sender, payload);
    return request!;
  };
  return { sender, receiver, sign };
}

it('transfers only credentials and uses a local deadline', () => {
  vi.useFakeTimers();
  const wire = mediaSessionWire(createMediaSession());
  expect(Object.keys(wire).sort()).toEqual(['expiresAt', 'id', 'key']);
  expect(wire.key).toMatch(/^[0-9a-f]{64}$/);
  expect(parseMediaSession({ ...wire, key: 'short' })).toBeUndefined();
  vi.advanceTimersByTime(90_000);
  expect(parseMediaSession(wire)?.expiresAt).toBe(Date.now() + 60_000);
});

it('rejects tampering before committing sequence state and admits concurrent duplicates only once', async () => {
  const { receiver, sign } = pair();
  const request = await sign(1);
  expect(request.url).toBe(peer.url + 'api/plugins/voice/peer-media');
  expect(await verifyMediaSession(request, payload + ' ', receiver)).toBe(false);
  for (const [name, value] of Object.entries({
    seq: '99',
    ts: String(Date.now() + 100),
    sig: '0'.repeat(64),
    session: 'other',
  })) {
    const copy = request.clone();
    copy.headers.set('x-po-voice-media-' + name, value);
    expect(await verifyMediaSession(copy, payload, receiver)).toBe(false);
  }
  expect(receiver.highestSeq).toBe(0);
  const results = await Promise.all([1, 2].map(() => verifyMediaSession(request, payload, receiver)));
  expect(results.filter(Boolean)).toHaveLength(1);
});

it('retains exactly 64 positions across gaps and out-of-order delivery', async () => {
  const { receiver, sign } = pair();
  const verify = async (seq: number) => verifyMediaSession(await sign(seq), payload, receiver);
  expect(await verify(65)).toBe(true);
  expect(await verify(2)).toBe(true);
  expect(await verify(1)).toBe(false);
  expect(await verify(66)).toBe(true);
  expect(await verify(65)).toBe(false);
  expect(receiver.seenMask).toBe(3n);
  expect(await verify(Number.MAX_SAFE_INTEGER)).toBe(true);
  expect(receiver.seenMask).toBe(1n);
});

it('rejects stale timestamps and expired sessions', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const { receiver, sign } = pair();
  const now = Date.now();
  vi.setSystemTime(now - 300_001);
  const stale = await sign(1);
  vi.setSystemTime(now);
  expect(await verifyMediaSession(stale, payload, receiver)).toBe(false);
  const fresh = await sign(2);
  vi.setSystemTime(receiver.expiresAt);
  expect(await verifyMediaSession(fresh, payload, receiver)).toBe(false);
});

it('fails closed without retrying on the peer control plane', async () => {
  const fetch = vi.fn(async () => new Response(null, { status: 404 }));
  vi.stubGlobal('fetch', fetch);
  const response = await mediaSessionFetch(peer, createMediaSession(), payload, true);
  expect(response.status).toBe(403);
  expect(await response.json()).toEqual({ error: 'paired_media_transport_unsupported' });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('sustains five minutes of 100ms frames with only session-local replay state', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  let { sender, receiver } = pair();
  let accepted = 0;
  vi.stubGlobal('fetch', async (url: URL, init: RequestInit) => {
    const request = new Request(url, init);
    if (await verifyMediaSession(request, await request.text(), receiver)) accepted++;
    return new Response(null, { status: 204 });
  });
  for (let i = 0; i < 3000; i++) {
    if (i && i % 250 === 0) {
      expect(receiver.seenMask).toBe((1n << 64n) - 1n);
      ({ sender, receiver } = pair());
    }
    await mediaSessionFetch(peer, sender, payload);
    vi.setSystemTime(Date.now() + 100);
  }
  expect(accepted).toBe(3000);
}, 15000);
