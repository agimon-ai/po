import { createServer as createNetServer, type Server as NetServer, type Socket } from 'node:net';

import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';

import {
  createRelayBudgetLedger,
  DEFAULT_DEV_PROXY_SOCKET_LIMITS,
  relayDevProxySocket,
  type DevProxySocketFactory,
} from '../../../src/services/devProxySocket';

const createWebSocket: DevProxySocketFactory = (target, protocols, options) =>
  protocols === undefined || protocols.length === 0
    ? new WebSocket(target, options)
    : new WebSocket(target, [...protocols], options);
async function listenWss(): Promise<{ server: WebSocketServer; port: number }> {
  return new Promise((resolve, reject) => {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    server.once('error', reject);
    server.once('listening', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        reject(new Error('WebSocketServer did not bind a TCP port.'));
        return;
      }
      resolve({ server, port: address.port });
    });
  });
}

async function listenBlackhole(): Promise<{ server: NetServer; port: number; sockets: Socket[] }> {
  const sockets: Socket[] = [];
  const server = createNetServer((socket) => {
    sockets.push(socket);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('Blackhole server did not bind.');
  return { server, port: address.port, sockets };
}

function waitForOpen(ws: WebSocket): Promise<void> {
  if (ws.readyState === WebSocket.OPEN) return Promise.resolve();
  return new Promise((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
}

describe('relayDevProxySocket (Phase 1B)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) {
      await cleanup();
    }
  });

  it('closes pre-open relay when pending frame count exceeds limit', async () => {
    const blackhole = await listenBlackhole();
    cleanups.push(() => {
      for (const s of blackhole.sockets) s.destroy();
      return new Promise<void>((resolve) => blackhole.server.close(() => resolve()));
    });
    const proxy = await listenWss();
    cleanups.push(() => new Promise<void>((resolve) => proxy.server.close(() => resolve())));

    const closedCodes: number[] = [];
    proxy.server.on('connection', (client) => {
      relayDevProxySocket(client, {
        createWebSocket,
        port: blackhole.port,
        target: `ws://127.0.0.1:${String(blackhole.port)}/ws`,
        upstreamPath: '/ws',
        protocols: undefined,
        limits: { maxPendingFrames: 4, maxPendingBytes: 1024 * 1024, handshakeTimeoutMs: 5_000 },
        onClose: (code) => closedCodes.push(code),
      });
    });

    const browser = new WebSocket(`ws://127.0.0.1:${String(proxy.port)}/ws`);
    cleanups.push(() => browser.terminate());
    await waitForOpen(browser);

    const browserClosed = new Promise<number>((resolve) => browser.once('close', (code) => resolve(code)));
    for (let i = 0; i < 5; i++) {
      browser.send('small-frame');
    }

    expect(await browserClosed).toBe(1011);
    expect(closedCodes).toEqual([1011]);
  });

  it('closes stalled upstream handshake after handshakeTimeoutMs', async () => {
    const blackhole = await listenBlackhole();
    cleanups.push(() => {
      for (const s of blackhole.sockets) s.destroy();
      return new Promise<void>((resolve) => blackhole.server.close(() => resolve()));
    });
    const proxy = await listenWss();
    cleanups.push(() => new Promise<void>((resolve) => proxy.server.close(() => resolve())));

    const closedCodes: number[] = [];
    proxy.server.on('connection', (client) => {
      relayDevProxySocket(client, {
        createWebSocket,
        port: blackhole.port,
        target: `ws://127.0.0.1:${String(blackhole.port)}/ws`,
        upstreamPath: '/ws',
        protocols: undefined,
        limits: { handshakeTimeoutMs: 120 },
        onClose: (code) => closedCodes.push(code),
      });
    });

    const browser = new WebSocket(`ws://127.0.0.1:${String(proxy.port)}/ws`);
    cleanups.push(() => browser.terminate());
    await waitForOpen(browser);

    const browserClosed = new Promise<number>((resolve) => browser.once('close', (code) => resolve(code)));
    expect(await browserClosed).toBe(1011);
    expect(closedCodes).toEqual([1011]);
  });

  it('enforces shared aggregate relay budget ledger and releases on close', async () => {
    const upstream = await listenWss();
    cleanups.push(() => new Promise<void>((resolve) => upstream.server.close(() => resolve())));
    const proxy = await listenWss();
    cleanups.push(() => new Promise<void>((resolve) => proxy.server.close(() => resolve())));

    const ledger = createRelayBudgetLedger(1024);
    const closedCodes: number[] = [];
    proxy.server.on('connection', (client) => {
      relayDevProxySocket(client, {
        createWebSocket,
        port: upstream.port,
        target: `ws://127.0.0.1:${String(upstream.port)}/ws`,
        upstreamPath: '/ws',
        protocols: undefined,
        budget: ledger,
        limits: {
          ...DEFAULT_DEV_PROXY_SOCKET_LIMITS,
          maxBufferedBytesPerDirection: 64 * 1024,
          maxAggregateBufferedBytes: 1024,
        },
        onClose: (code) => closedCodes.push(code),
      });
    });

    const browser = new WebSocket(`ws://127.0.0.1:${String(proxy.port)}/ws`);
    cleanups.push(() => browser.terminate());
    await waitForOpen(browser);

    const browserClosed = new Promise<number>((resolve) => browser.once('close', (code) => resolve(code)));
    browser.send(Buffer.alloc(2048));

    expect(await browserClosed).toBe(1013);
    expect(closedCodes).toEqual([1013]);
    expect(ledger.usedBytes).toBe(0);
  });

  it('preserves text and fragmented binary frames and cancels the handshake deadline', async () => {
    const upstream = await listenWss();
    cleanups.push(() => new Promise<void>((resolve) => upstream.server.close(() => resolve())));
    upstream.server.on('connection', (socket) => {
      socket.on('message', (data, binary) => socket.send(data, { binary }));
    });
    const proxy = await listenWss();
    cleanups.push(() => new Promise<void>((resolve) => proxy.server.close(() => resolve())));
    let cancellations = 0;
    proxy.server.on('connection', (client) => {
      client.binaryType = 'fragments';
      relayDevProxySocket(client, {
        createWebSocket,
        timer: () => () => {
          cancellations += 1;
        },
        port: upstream.port,
        target: `ws://127.0.0.1:${String(upstream.port)}/ws`,
        upstreamPath: '/ws',
        protocols: undefined,
      });
    });

    const browser = new WebSocket(`ws://127.0.0.1:${String(proxy.port)}/ws`);
    cleanups.push(() => browser.terminate());
    await waitForOpen(browser);

    const echo = () =>
      new Promise<{ bytes: number[]; binary: boolean }>((resolve) => {
        browser.once('message', (data, binary) => {
          const bytes = Array.isArray(data) ? Buffer.concat(data) : new Uint8Array(data);
          resolve({ bytes: [...bytes], binary });
        });
      });
    const message = '\uFEFFhello-relay 🛰';
    const text = echo();
    browser.send(message);
    expect(await text).toEqual({ bytes: [...Buffer.from(message)], binary: false });
    expect(cancellations).toBe(1);

    const binary = echo();
    browser.send(Uint8Array.of(0, 255), { fin: false });
    browser.send(Uint8Array.of(128, 42), { fin: true });
    expect(await binary).toEqual({ bytes: [0, 255, 128, 42], binary: true });
  });

  it('closes both ends with 1013 when upstream reader is paused and client-to-upstream buffer saturates', async () => {
    const upstream = await listenWss();
    cleanups.push(() => new Promise<void>((resolve) => upstream.server.close(() => resolve())));
    let upstreamSocket: WebSocket | undefined;
    const upstreamClosed = new Promise<number>((resolve) => {
      upstream.server.on('connection', (socket, req) => {
        upstreamSocket = socket;
        // Pause the upstream TCP reader so relayed bytes accumulate without being drained.
        req.socket.pause();
        socket.once('close', (code) => resolve(code));
      });
    });
    const proxy = await listenWss();
    cleanups.push(() => new Promise<void>((resolve) => proxy.server.close(() => resolve())));
    const ledger = createRelayBudgetLedger(1024 * 1024);
    const closedCodes: number[] = [];
    const notices: string[] = [];
    proxy.server.on('connection', (client) => {
      relayDevProxySocket(client, {
        createWebSocket,
        port: upstream.port,
        target: `ws://127.0.0.1:${String(upstream.port)}/ws`,
        upstreamPath: '/ws',
        protocols: undefined,
        budget: ledger,
        limits: {
          ...DEFAULT_DEV_PROXY_SOCKET_LIMITS,
          maxBufferedBytesPerDirection: 4096,
          maxAggregateBufferedBytes: 1024 * 1024,
        },
        onNotice: (message) => notices.push(message),
        onClose: (code) => closedCodes.push(code),
      });
    });

    const browser = new WebSocket(`ws://127.0.0.1:${String(proxy.port)}/ws`);
    cleanups.push(() => browser.terminate());
    await waitForOpen(browser);

    const browserClosed = new Promise<number>((resolve) => browser.once('close', (code) => resolve(code)));
    const chunk = Buffer.alloc(2048);
    for (let i = 0; i < 8; i++) {
      if (browser.readyState !== WebSocket.OPEN) break;
      browser.send(chunk);
    }

    expect(await browserClosed).toBe(1013);
    // Resume so the paused upstream socket can process the incoming close frame.
    const socket = upstreamSocket as (WebSocket & { _socket?: Socket }) | undefined;
    socket?._socket?.resume();
    expect(await upstreamClosed).toBe(1013);
    expect(closedCodes).toEqual([1013]);
    expect(notices.some((notice) => notice.includes('client-to-upstream buffer limit exceeded'))).toBe(true);
    expect(ledger.usedBytes).toBe(0);
  });

  it('closes both ends with 1013 when browser reader is paused and upstream-to-client buffer saturates', async () => {
    const upstream = await listenWss();
    cleanups.push(() => new Promise<void>((resolve) => upstream.server.close(() => resolve())));
    let upstreamSocket: WebSocket | undefined;
    const upstreamClosed = new Promise<number>((resolve) => {
      upstream.server.on('connection', (socket) => {
        upstreamSocket = socket;
        socket.once('close', (code) => resolve(code));
      });
    });
    const proxy = await listenWss();
    cleanups.push(() => new Promise<void>((resolve) => proxy.server.close(() => resolve())));
    const ledger = createRelayBudgetLedger(1024 * 1024);
    const closedCodes: number[] = [];
    const notices: string[] = [];
    proxy.server.on('connection', (client) => {
      relayDevProxySocket(client, {
        createWebSocket,
        port: upstream.port,
        target: `ws://127.0.0.1:${String(upstream.port)}/ws`,
        upstreamPath: '/ws',
        protocols: undefined,
        budget: ledger,
        limits: {
          ...DEFAULT_DEV_PROXY_SOCKET_LIMITS,
          maxBufferedBytesPerDirection: 4096,
          maxAggregateBufferedBytes: 1024 * 1024,
        },
        onNotice: (message) => notices.push(message),
        onClose: (code) => closedCodes.push(code),
      });
    });

    const browser = new WebSocket(`ws://127.0.0.1:${String(proxy.port)}/ws`);
    cleanups.push(() => browser.terminate());
    await waitForOpen(browser);
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
    // Pause the browser TCP reader so upstream-to-client frames cannot drain.
    (browser as WebSocket & { _socket?: Socket })._socket?.pause();

    const browserClosed = new Promise<number>((resolve) => browser.once('close', (code) => resolve(code)));
    const chunk = Buffer.alloc(2048);
    for (let i = 0; i < 8; i++) {
      if (!upstreamSocket || upstreamSocket.readyState !== WebSocket.OPEN) break;
      upstreamSocket.send(chunk);
    }

    expect(await upstreamClosed).toBe(1013);
    // Resume so the paused browser socket can process the incoming close frame.
    (browser as WebSocket & { _socket?: Socket })._socket?.resume();
    expect(await browserClosed).toBe(1013);
    expect(closedCodes).toEqual([1013]);
    expect(notices.some((notice) => notice.includes('upstream-to-client buffer limit exceeded'))).toBe(true);
    expect(ledger.usedBytes).toBe(0);
  });

  it('closes cleanly with notice when createWebSocket is not injected', async () => {
    const proxy = await listenWss();
    cleanups.push(() => new Promise<void>((resolve) => proxy.server.close(() => resolve())));
    const closedCodes: number[] = [];
    const notices: string[] = [];
    proxy.server.on('connection', (client) => {
      relayDevProxySocket(client, {
        port: 4173,
        upstreamPath: '/ws',
        protocols: undefined,
        upstreamLostCode: 1012,
        onNotice: (message) => notices.push(message),
        onClose: (code) => closedCodes.push(code),
      });
    });

    const browser = new WebSocket(`ws://127.0.0.1:${String(proxy.port)}/ws`);
    cleanups.push(() => browser.terminate());
    await waitForOpen(browser);
    const browserClosed = new Promise<number>((resolve) => browser.once('close', (code) => resolve(code)));

    expect(await browserClosed).toBe(1012);
    expect(closedCodes).toEqual([1012]);
    expect(notices.some((notice) => notice.includes('createWebSocket'))).toBe(true);
  });
});
