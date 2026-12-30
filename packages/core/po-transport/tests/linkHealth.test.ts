import { createLiveValue, definePoContract, memoryLinkPair, type ProtocolLink } from '@agimon-ai/po-contract';
import { Type } from 'typebox';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  createPoProtocolClient as createProtocolClient,
  createPoProtocolServer as createProtocolServer,
} from '../src/services/poTransport';
import { MAX_FRAME_BYTES } from '../src/services/poTransport/wire';

const Text = definePoContract('po.test.text', {
  version: 1,
  params: { id: Type.String() },
  state: { text: Type.String() },
  methods: {},
});

const HEARTBEAT = { intervalMs: 15_000, timeoutMs: 45_000 };
const encoder = new TextEncoder();
const decoder = new TextDecoder();

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe('server heartbeat', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** A raw peer that holds one object and, like a hidden page, sends nothing of its own. */
  function viewer(heartbeat?: typeof HEARTBEAT, answersPings = false) {
    const released = vi.fn();
    const onError = vi.fn();
    const server = createProtocolServer<{ user: string }>({ name: 'heartbeat', heartbeat, onError });
    server.serve(Text, (_params, _principal, context) => {
      context.subscribe(() => released);
      return { text: createLiveValue('') };
    });
    let deliver!: (message: Uint8Array) => void;
    const sent: string[] = [];
    const close = vi.fn();
    const link: ProtocolLink = {
      send(message) {
        const text = decoder.decode(message);
        sent.push(text);
        if (answersPings && text === '["p"]') deliver(encoder.encode('["P"]'));
      },
      onMessage(listener) {
        deliver = listener;
      },
      // A half-open socket never reports its close.
      onClose() {},
      close,
    };
    server.accept(link, { user: 'ada' });
    cleanups.push(() => server.close());
    return { server, link, sent, close, released, onError, deliver: (text: string) => deliver(encoder.encode(text)) };
  }

  async function hold(peer: ReturnType<typeof viewer>) {
    const [serverEnd, clientEnd] = memoryLinkPair();
    const frames: string[] = [];
    // Let the real client write the hello and hold, so the raw peer speaks the current fingerprint.
    serverEnd.onMessage((message) => frames.push(decoder.decode(message)));
    const client = createProtocolClient({ openLink: async () => clientEnd });
    client.hold(Text, { id: 'a' });
    await client.connect();
    await Promise.resolve();
    client.dispose();
    for (const frame of frames) if (/^\["[hH]"/u.test(frame)) peer.deliver(frame);
    await vi.waitFor(() => expect(peer.sent.some((frame) => frame.startsWith('["b"'))).toBe(true));
  }

  it('releases the hold of a half-open socket within the timeout', async () => {
    const peer = viewer(HEARTBEAT);
    await hold(peer);
    const { timeoutMs } = HEARTBEAT;
    await vi.advanceTimersByTimeAsync(timeoutMs - 1_000);
    expect(peer.sent).toContain('["p"]');
    expect(peer.released).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(peer.released).toHaveBeenCalledOnce();
    expect(peer.close).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps an idle peer that only answers pings', async () => {
    const peer = viewer(HEARTBEAT, true);
    await hold(peer);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(peer.close).not.toHaveBeenCalled();
    expect(peer.released).not.toHaveBeenCalled();
    expect(peer.onError).not.toHaveBeenCalled();
  });

  it('gives peers a fresh timeout after the host slept', async () => {
    const peer = viewer(HEARTBEAT);
    await hold(peer);
    vi.setSystemTime(Date.now() + 60 * 60_000);
    await vi.advanceTimersByTimeAsync(HEARTBEAT.intervalMs);
    expect(peer.close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(HEARTBEAT.timeoutMs);
    expect(peer.close).toHaveBeenCalledOnce();
  });

  it('drops a link whose ping cannot be sent instead of throwing from the timer', async () => {
    const peer = viewer(HEARTBEAT);
    await hold(peer);
    peer.link.send = () => {
      throw new Error('socket is gone');
    };
    // A text link says goodbye through the same broken socket.
    peer.close.mockImplementation(() => peer.link.send(new Uint8Array()));
    await vi.advanceTimersByTimeAsync(HEARTBEAT.intervalMs);
    expect(peer.onError).toHaveBeenCalledTimes(2);
    expect(peer.released).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('starts no timer when unset, so a host can hibernate', async () => {
    const peer = viewer();
    await hold(peer);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(peer.sent).not.toContain('["p"]');
    expect(peer.close).not.toHaveBeenCalled();
  });
});

describe('oversized state frames', () => {
  async function connect() {
    const texts = new Map<string, ReturnType<typeof createLiveValue<string>>>();
    const onError = vi.fn();
    const server = createProtocolServer<{ user: string }>({ name: 'frames', onError });
    const textOf = (id: string) => {
      const text = texts.get(id) ?? createLiveValue('');
      texts.set(id, text);
      return text;
    };
    server.serve(Text, ({ id }) => ({ text: textOf(id) }));
    const [serverEnd, clientEnd] = memoryLinkPair();
    server.accept(serverEnd, { user: 'ada' });
    const client = createProtocolClient({ openLink: async () => clientEnd });
    cleanups.push(
      () => server.close(),
      () => client.dispose(),
    );
    await client.connect();
    return { client, textOf, onError };
  }

  it('ends only the hold whose bound state is too large', async () => {
    const { client, textOf, onError } = await connect();
    textOf('big').replace('x'.repeat(MAX_FRAME_BYTES));
    const sibling = await client.get(Text, { id: 'small' });
    await expect(client.get(Text, { id: 'big' })).rejects.toMatchObject({ code: 'overloaded' });
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ code: 'overloaded' }), 'po.test.text');
    textOf('small').replace('still live');
    await expect.poll(() => sibling.text.value).toBe('still live');
    expect(client.connected).toBe(true);
  });

  it('ends only the hold whose change is too large, and serves it again once it fits', async () => {
    const { client, textOf } = await connect();
    const sibling = await client.get(Text, { id: 'small' });
    const big = await client.get(Text, { id: 'big' });
    textOf('big').replace('x'.repeat(MAX_FRAME_BYTES));
    await expect.poll(() => big.status).toBe('gone');
    expect(big.error).toMatchObject({ code: 'overloaded' });
    expect(sibling.status).toBe('live');
    expect(client.connected).toBe(true);
    textOf('big').replace('fits');
    expect((await client.get(Text, { id: 'big' })).text.value).toBe('fits');
  });

  it('counts encoded bytes and still sends a frame of exactly the limit', async () => {
    const { client, textOf } = await connect();
    const overhead = encoder.encode(JSON.stringify(['b', 0, { text: '' }])).byteLength;
    // Two bytes each once encoded, so a character count would let the larger one through.
    const fits = 'é'.repeat((MAX_FRAME_BYTES - overhead - (overhead % 2)) / 2) + 'x'.repeat(overhead % 2);
    textOf('fits').replace(fits);
    expect((await client.get(Text, { id: 'fits' })).text.value).toHaveLength(fits.length);
    textOf('over').replace(`${fits}x`);
    await expect(client.get(Text, { id: 'over' })).rejects.toMatchObject({ code: 'overloaded' });
  });
});
