import type { ProtocolLink as Link } from '@agimon-ai/po-core/sessionProtocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createProtocolLink, protocolSocketUrl } from '../../src/web/lib/piTransport';
import { sealedProtocolSession } from '../../src/web/lib/sealedSession';

type Listener = (event: unknown) => void;

/** A WebSocket the test drives, standing in for the browser's. */
class FakeSocket {
  static last: FakeSocket | undefined;
  binaryType = '';
  bufferedAmount = 0;
  readyState = 0;
  readonly sent: unknown[] = [];
  closed = false;
  private readonly listeners = new Map<string, Listener[]>();

  constructor(readonly url: string) {
    FakeSocket.last = this;
  }

  addEventListener(type: string, listener: Listener): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  removeEventListener(type: string, listener: Listener): void {
    this.listeners.set(
      type,
      (this.listeners.get(type) ?? []).filter((entry) => entry !== listener),
    );
  }

  send(data: unknown): void {
    this.sent.push(data);
  }

  close(): void {
    this.closed = true;
    this.readyState = 3;
  }

  fire(type: string, event: unknown = {}): void {
    if (type === 'open') this.readyState = 1;
    // Copied: a listener may remove itself while being dispatched.
    for (const listener of (this.listeners.get(type) ?? []).slice()) listener(event);
  }
}

type Frame = Record<string, unknown>;
const encode = (frame: Frame): Uint8Array => new TextEncoder().encode(JSON.stringify(frame));

// Not a pre-1.5.1 object `hello`: the text link answers that with an update reply and ends.
const FIRST: Frame = { t: 'ping', n: 0 };

beforeEach(() => {
  FakeSocket.last = undefined;
  vi.stubGlobal('WebSocket', FakeSocket);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function open(): Promise<{ link: Link; socket: FakeSocket; frames: Frame[]; closes: string[] }> {
  const connecting = createProtocolLink('ws://cockpit/api/ws')();
  FakeSocket.last?.fire('open');
  const link = await connecting;
  const frames: Frame[] = [];
  const closes: string[] = [];
  link.onMessage((message) => frames.push(JSON.parse(new TextDecoder().decode(message)) as Frame));
  link.onClose(() => closes.push('closed'));
  return { link, socket: FakeSocket.last as FakeSocket, frames, closes };
}

describe('protocolSocketUrl', () => {
  it('follows the page scheme so a served cockpit is not downgraded', () => {
    expect(protocolSocketUrl({ protocol: 'https:', host: 'box:7533' } as Location)).toBe('wss://box:7533/api/ws');
    expect(protocolSocketUrl({ protocol: 'http:', host: '127.0.0.1:7533' } as Location)).toBe(
      'ws://127.0.0.1:7533/api/ws',
    );
  });
});

const metadata = {
  version: 1 as const,
  deviceId: 'device-1',
  instanceId: 'tab-1',
  clientKind: 'web' as const,
  deviceName: 'My device',
  nameUpdatedAt: 1,
};

describe('protocol link', () => {
  it('asks the relay on every dial and never falls back to a direct socket after refusal', async () => {
    const dial = vi.fn(() => new WebSocket('wss://relay/api/ws'));
    const connect = createProtocolLink('wss://direct/api/ws', undefined, undefined, dial);
    const opening = connect();
    const socket = FakeSocket.last!;
    expect(socket.url).toBe('wss://relay/api/ws');
    socket.fire('open');
    (await opening).close();
    expect(socket.closed).toBe(true);
    dial.mockImplementationOnce(() => {
      throw new Error('revoked');
    });
    await expect(connect()).rejects.toThrow('revoked');
    expect(dial).toHaveBeenCalledTimes(2);
    expect(FakeSocket.last).toBe(socket);
  });
  it('reads fresh query metadata on every unsealed reconnect', async () => {
    let current = metadata;
    const connect = createProtocolLink('ws://cockpit/api/ws?keep=1', undefined, { current: () => current });
    const first = connect();
    FakeSocket.last?.fire('open');
    (await first).close();
    const firstQuery = new URL(FakeSocket.last!.url).searchParams.get('poClient');
    current = { ...metadata, deviceName: 'Renamed', nameUpdatedAt: 2 };
    const second = connect();
    FakeSocket.last?.fire('open');
    (await second).close();
    expect(new URL(FakeSocket.last!.url).searchParams.get('keep')).toBe('1');
    expect(new URL(FakeSocket.last!.url).searchParams.get('poClient')).not.toBe(firstQuery);
  });

  it('holds the protocol until the clean paired socket sends its sealed preface', async () => {
    let release!: (value: boolean) => void;
    const seal = vi.fn(async (text: string) => `sealed:${text}`);
    const connecting = createProtocolLink(
      'wss://paired/api/ws',
      { sealText: seal, openText: async (text) => text },
      {
        current: () => metadata,
        probe: () =>
          new Promise<boolean>((resolve) => {
            release = resolve;
          }),
      },
    )();
    FakeSocket.last?.fire('open');
    await Promise.resolve();
    expect(FakeSocket.last!.url).toBe('wss://paired/api/ws');
    expect(FakeSocket.last!.sent).toEqual([]);
    release(true);
    const link = await connecting;
    link.send(encode({ t: 'ping', n: 1 }));
    await vi.waitFor(() =>
      expect(FakeSocket.last!.sent).toEqual([
        `sealed:${JSON.stringify({ poClient: metadata })}`,
        `sealed:${JSON.stringify({ t: 'ping', n: 1 })}`,
      ]),
    );
    link.close();
  });

  it('sends no preface for an explicit legacy verdict and rejects probe failures', async () => {
    const connecting = createProtocolLink('wss://paired/api/ws', undefined, {
      current: () => metadata,
      probe: async () => false,
    })();
    FakeSocket.last?.fire('open');
    const link = await connecting;
    expect(FakeSocket.last!.sent).toEqual([]);
    link.close();
    const failure = createProtocolLink('wss://paired/api/ws', undefined, {
      current: () => metadata,
      probe: async () => {
        throw new Error('503');
      },
    })();
    FakeSocket.last?.fire('open');
    await expect(failure).rejects.toThrow('503');
    expect(FakeSocket.last!.closed).toBe(true);
  });

  it('cancels an opening link when the socket closes during the probe', async () => {
    const connecting = createProtocolLink('wss://paired/api/ws', undefined, {
      current: () => metadata,
      probe: () => new Promise(() => {}),
    })();
    FakeSocket.last?.fire('open');
    await Promise.resolve();
    await Promise.resolve();
    FakeSocket.last?.fire('close');
    await expect(connecting).rejects.toThrow(/closed/);
    expect(FakeSocket.last!.sent).toEqual([]);
  });
  it('closes a stalled socket after ten seconds and ignores a late open', async () => {
    vi.useFakeTimers();
    try {
      const opening = createProtocolLink('ws://cockpit/api/ws')();
      const rejected = expect(opening).rejects.toThrow(/failed to open/);
      await vi.advanceTimersByTimeAsync(10_000);
      await rejected;
      expect(FakeSocket.last?.closed).toBe(true);
      FakeSocket.last?.fire('open');
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
  it('waits for the socket to open', async () => {
    const { socket, closes } = await open();

    expect(socket.binaryType).toBe('arraybuffer');
    expect(closes).toEqual([]);
  });

  it('rejects when the socket fails or closes before opening', async () => {
    const failing = createProtocolLink('ws://cockpit/api/ws')();
    FakeSocket.last?.fire('error');
    await expect(failing).rejects.toThrow(/failed to open/);

    const closing = createProtocolLink('ws://cockpit/api/ws')();
    FakeSocket.last?.fire('close');
    await expect(closing).rejects.toThrow(/failed to open/);
  });

  it('delivers text and binary JSON frames in order', async () => {
    const { socket, frames } = await open();

    socket.fire('message', { data: JSON.stringify(FIRST) });
    socket.fire('message', { data: new TextEncoder().encode(JSON.stringify({ t: 'ping', n: 1 })).buffer });

    await vi.waitFor(() => expect(frames).toEqual([FIRST, { t: 'ping', n: 1 }]));
  });

  it('reports exactly one close', async () => {
    const { socket, closes } = await open();

    socket.fire('close');
    socket.fire('error');

    expect(closes).toEqual(['closed']);
  });

  it('sends each frame as one JSON text message', async () => {
    const { link, socket } = await open();

    link.send(encode({ t: 'ping', n: 7 }));

    await vi.waitFor(() => expect(socket.sent).toEqual([JSON.stringify({ t: 'ping', n: 7 })]));
  });

  it('closes without sending when an active channel cannot seal', async () => {
    vi.spyOn(sealedProtocolSession, 'sealText').mockRejectedValueOnce(new Error('channel exhausted'));
    const { link, socket, closes } = await open();

    link.send(encode({ t: 'ping', n: 1 }));

    await vi.waitFor(() => expect(closes).toHaveLength(1));
    expect(socket.sent).toEqual([]);
    expect(socket.closed).toBe(true);
  });

  it('closes the socket when the protocol lets go', async () => {
    const { link, socket } = await open();

    link.close();

    expect(socket.closed).toBe(true);
  });

  it('serializes sealing and never sends a queued frame after closure', async () => {
    let release!: (value: string) => void;
    const sealing = vi.spyOn(sealedProtocolSession, 'sealText').mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    const { link, socket } = await open();
    link.send(encode({ t: 'ping', n: 1 }));
    link.send(encode({ t: 'ping', n: 2 }));
    await vi.waitFor(() => expect(sealing).toHaveBeenCalledTimes(1));
    socket.fire('close');
    release('sealed');
    await Promise.resolve();
    await Promise.resolve();
    expect(socket.sent).toEqual([]);
  });

  it('does not decrypt a later frame ahead of a pending frame or deliver after close', async () => {
    let release!: (value: string) => void;
    const decrypt = vi.spyOn(sealedProtocolSession, 'openText').mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    const { socket, frames } = await open();
    socket.fire('message', { data: JSON.stringify(FIRST) });
    socket.fire('message', { data: JSON.stringify(FIRST) });
    await vi.waitFor(() => expect(decrypt).toHaveBeenCalledTimes(1));
    socket.fire('close');
    release(JSON.stringify(FIRST));
    await Promise.resolve();
    await Promise.resolve();
    expect(frames).toEqual([]);
  });

  it('closes once when authentication fails', async () => {
    vi.spyOn(sealedProtocolSession, 'openText').mockResolvedValueOnce(undefined);
    const { socket, closes } = await open();
    socket.fire('message', { data: 'sealed' });
    await vi.waitFor(() => expect(closes).toHaveLength(1));
    socket.fire('close');
    expect(closes).toHaveLength(1);
  });

  it('closes a slow socket before unbounded buffering', async () => {
    const { link, socket, closes } = await open();
    socket.bufferedAmount = 64 * 1024 * 1024;

    link.send(encode({ t: 'ping', n: 1 }));

    expect(closes).toEqual(['closed']);
    expect(socket.sent).toEqual([]);
  });
});
