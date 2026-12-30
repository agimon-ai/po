import { createServer as createNetServer, type Server as NetServer, type Socket } from 'node:net';
import { performance } from 'node:perf_hooks';

import { relayDevProxySocket } from '@agimon-ai/po-remote';
import WebSocket, { WebSocketServer } from 'ws';

/** Zero-content binary frame size used to reproduce unbackpressured forwarding. */
export const DEFAULT_RELAY_FRAME_BYTES = 64 * 1024;
/** Total frames sent per burst (256 * 64 KiB = 16 MiB). */
export const DEFAULT_RELAY_FRAME_COUNT = 256;
/** Reference bound matching MAX_PENDING_BYTES in devProxySocket (1 MiB). */
export const RELAY_MAX_PENDING_BYTES = 1024 * 1024;

export type RelaySlowReaderDirection = 'upstream-to-client' | 'client-to-upstream';

export interface RelayMemorySnapshot {
  readonly rssBytes: number;
  readonly heapUsedBytes: number;
  readonly externalBytes: number;
  readonly arrayBuffersBytes: number;
}

/**
 * Low-cardinality, PII-free baseline record for one slow-reader WS relay run.
 * Never includes URLs, headers, cookies, credentials, or payload bytes.
 */
export interface RelaySlowReaderMetric {
  readonly scenario: RelaySlowReaderDirection;
  readonly owner: 'relay';
  readonly attribution: 'direct-socket-buffer' | 'relay-process-memory';
  readonly framesSent: number;
  readonly frameBytes: number;
  readonly bytesSent: number;
  readonly framesReceivedWhilePaused: number;
  readonly bytesReceivedWhilePaused: number;
  readonly peakRelayBufferedAmountBytes: number | null;
  readonly peakSenderBufferedAmountBytes: number;
  readonly senderBufferedAmountAfterDrainBytes: number;
  readonly relayMemoryBefore: RelayMemorySnapshot;
  readonly relayMemoryAtPeak: RelayMemorySnapshot;
  readonly relayMemoryDeltaBytes: RelayMemorySnapshot;
  readonly closedByRelay: boolean;
  readonly closeCode: number | null;
  readonly highWaterReferenceBytes: number;
  readonly durationMs: number;
}

export interface RelayPreOpenBoundMetric {
  readonly scenario: 'pre-open-pending-bound';
  readonly owner: 'relay';
  readonly maxPendingReferenceBytes: number;
  readonly bytesSentBeforeClose: number;
  readonly closedByRelay: boolean;
  readonly closeCode: number | null;
  readonly durationMs: number;
}

export interface MeasureRelaySlowReaderOptions {
  readonly direction: RelaySlowReaderDirection;
  readonly frameBytes?: number;
  readonly frameCount?: number;
  readonly highWaterReferenceBytes?: number;
  readonly settleMs?: number;
  readonly pauseBeforeBurstMs?: number;
}

interface InternalSocketCarrier {
  _socket?: Socket;
}

function rawSocket(ws: WebSocket): Socket | undefined {
  return (ws as unknown as InternalSocketCarrier)._socket;
}

function pauseSocket(ws: WebSocket): void {
  rawSocket(ws)?.pause();
}

function resumeSocket(ws: WebSocket): void {
  rawSocket(ws)?.resume();
}

export function snapshotMemory(): RelayMemorySnapshot {
  const usage = process.memoryUsage();
  return {
    rssBytes: usage.rss,
    heapUsedBytes: usage.heapUsed,
    externalBytes: usage.external,
    arrayBuffersBytes: usage.arrayBuffers,
  };
}

export function diffMemory(before: RelayMemorySnapshot, after: RelayMemorySnapshot): RelayMemorySnapshot {
  return {
    rssBytes: after.rssBytes - before.rssBytes,
    heapUsedBytes: after.heapUsedBytes - before.heapUsedBytes,
    externalBytes: after.externalBytes - before.externalBytes,
    arrayBuffersBytes: after.arrayBuffersBytes - before.arrayBuffersBytes,
  };
}

function listenWss(): Promise<{ server: WebSocketServer; port: number }> {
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

function closeWss(server: WebSocketServer): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}

function listenNetServer(server: NetServer): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        reject(new Error('TCP server did not bind a port.'));
        return;
      }
      resolve(address.port);
    });
  });
}

function closeNetServer(server: NetServer): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function waitForOpen(ws: WebSocket): Promise<void> {
  if (ws.readyState === WebSocket.OPEN) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onOpen = (): void => {
      ws.off('error', onError);
      resolve();
    };
    const onError = (error: Error): void => {
      ws.off('open', onOpen);
      reject(error);
    };
    ws.once('open', onOpen);
    ws.once('error', onError);
  });
}

function waitForClose(ws: WebSocket, timeoutMs = 3_000): Promise<number | null> {
  if (ws.readyState === WebSocket.CLOSED) return Promise.resolve(null);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      ws.off('close', onClose);
      resolve(null);
    }, timeoutMs);
    const onClose = (code: number): void => {
      clearTimeout(timer);
      resolve(code);
    };
    ws.once('close', onClose);
  });
}

function closeSocketGracefully(ws: WebSocket | undefined): void {
  if (ws === undefined) return;
  resumeSocket(ws);
  if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
    ws.terminate();
  }
}

function byteLengthOf(data: WebSocket.RawData): number {
  if (Array.isArray(data)) {
    return data.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  }
  return data.byteLength;
}

/**
 * Reproduces unbackpressured open-state forwarding in relayDevProxySocket
 * for a slow reader in either direction and records attributable metrics.
 */
export async function measureRelaySlowReader(options: MeasureRelaySlowReaderOptions): Promise<RelaySlowReaderMetric> {
  const frameBytes = options.frameBytes ?? DEFAULT_RELAY_FRAME_BYTES;
  const frameCount = options.frameCount ?? DEFAULT_RELAY_FRAME_COUNT;
  const highWaterReferenceBytes = options.highWaterReferenceBytes ?? RELAY_MAX_PENDING_BYTES;
  const settleMs = options.settleMs ?? 150;
  const payload = Buffer.alloc(frameBytes);

  const startedAt = performance.now();
  const upstream = await listenWss();
  const relay = await listenWss();

  let upstreamSocket: WebSocket | undefined;
  let relayClientSocket: WebSocket | undefined;
  let clientSocket: WebSocket | undefined;
  let relayClosed = false;
  let closeCode: number | null = null;

  let markUpstreamConnected: (() => void) | undefined;
  const upstreamConnected = new Promise<void>((resolve) => {
    markUpstreamConnected = resolve;
  });

  upstream.server.on('connection', (socket) => {
    upstreamSocket = socket;
    markUpstreamConnected?.();
  });

  relay.server.on('connection', (socket) => {
    relayClientSocket = socket;
    relayDevProxySocket(socket, {
      createWebSocket: (target, protocols, connectOptions) =>
        protocols === undefined || protocols.length === 0
          ? new WebSocket(target, connectOptions)
          : new WebSocket(target, [...protocols], connectOptions),
      port: upstream.port,
      target: `ws://127.0.0.1:${String(upstream.port)}/api/ws`,
      upstreamPath: '/api/ws',
      protocols: undefined,
      onClose: (code) => {
        relayClosed = true;
        closeCode = code;
      },
    });
  });

  try {
    clientSocket = new WebSocket(`ws://127.0.0.1:${String(relay.port)}/api/ws`);
    await Promise.all([waitForOpen(clientSocket), upstreamConnected]);
    if (upstreamSocket === undefined || relayClientSocket === undefined) {
      throw new Error('Relay sockets did not initialize before slow-reader burst.');
    }

    const sender = options.direction === 'upstream-to-client' ? upstreamSocket : clientSocket;
    const reader = options.direction === 'upstream-to-client' ? clientSocket : upstreamSocket;

    let framesReceivedWhilePaused = 0;
    let bytesReceivedWhilePaused = 0;
    reader.on('message', (data) => {
      framesReceivedWhilePaused += 1;
      bytesReceivedWhilePaused += byteLengthOf(data);
    });

    const relayMemoryBefore = snapshotMemory();
    let relayMemoryAtPeak = relayMemoryBefore;
    let peakRelayBufferedAmountBytes = options.direction === 'upstream-to-client' ? 0 : null;
    let peakSenderBufferedAmountBytes = 0;

    const sample = (): void => {
      if (sender.bufferedAmount > peakSenderBufferedAmountBytes) {
        peakSenderBufferedAmountBytes = sender.bufferedAmount;
      }
      const currentMem = snapshotMemory();
      if (options.direction === 'upstream-to-client' && relayClientSocket !== undefined) {
        const currentBuffered = relayClientSocket.bufferedAmount;
        if (currentBuffered >= (peakRelayBufferedAmountBytes ?? 0)) {
          peakRelayBufferedAmountBytes = currentBuffered;
          relayMemoryAtPeak = currentMem;
        }
      } else if (currentMem.rssBytes >= relayMemoryAtPeak.rssBytes) {
        relayMemoryAtPeak = currentMem;
      }
    };

    pauseSocket(reader);
    // Keep low-rate traffic flowing before the burst so the pause tests a live connection.
    const until = performance.now() + (options.pauseBeforeBurstMs ?? 0);
    const initialListeners = relayClientSocket.listenerCount('message');
    while (performance.now() < until) {
      if (!rawSocket(reader)?.isPaused() || relayClosed || sender.readyState !== WebSocket.OPEN) {
        throw new Error('Paused reader disconnected or resumed before congestion test');
      }
      if (relayClientSocket.listenerCount('message') !== initialListeners) {
        throw new Error('Relay message listener count changed during pause');
      }
      sender.send('tick');
      sample();
      await delay(Math.min(5_000, Math.max(1, until - performance.now())));
    }

    const sampler = setInterval(sample, 10);
    let framesSent = 0;
    try {
      for (let i = 0; i < frameCount; i += 1) {
        if (relayClosed || sender.readyState !== WebSocket.OPEN) break;
        sender.send(payload);
        framesSent += 1;
        if (i % 16 === 0) sample();
      }
      await delay(settleMs);
      sample();
    } finally {
      clearInterval(sampler);
    }

    const senderBufferedAmountAfterDrainBytes = sender.bufferedAmount;
    const durationMs = Math.round((performance.now() - startedAt) * 100) / 100;

    return {
      scenario: options.direction,
      owner: 'relay',
      attribution: options.direction === 'upstream-to-client' ? 'direct-socket-buffer' : 'relay-process-memory',
      framesSent,
      frameBytes,
      bytesSent: framesSent * frameBytes,
      framesReceivedWhilePaused,
      bytesReceivedWhilePaused,
      peakRelayBufferedAmountBytes,
      peakSenderBufferedAmountBytes,
      senderBufferedAmountAfterDrainBytes,
      relayMemoryBefore,
      relayMemoryAtPeak,
      relayMemoryDeltaBytes: diffMemory(relayMemoryBefore, relayMemoryAtPeak),
      closedByRelay: relayClosed,
      closeCode,
      highWaterReferenceBytes,
      durationMs,
    };
  } finally {
    closeSocketGracefully(clientSocket);
    closeSocketGracefully(relayClientSocket);
    closeSocketGracefully(upstreamSocket);
    await Promise.all([closeWss(relay.server), closeWss(upstream.server)]);
  }
}

/**
 * Control baseline confirming that pre-open buffering in relayDevProxySocket
 * IS bounded at MAX_PENDING_BYTES (1 MiB) and closes with 1011.
 */
export async function measureRelayPreOpenBound(options?: {
  readonly frameBytes?: number;
  readonly maxFrames?: number;
}): Promise<RelayPreOpenBoundMetric> {
  const frameBytes = options?.frameBytes ?? DEFAULT_RELAY_FRAME_BYTES;
  const maxFrames = options?.maxFrames ?? 64;
  const payload = Buffer.alloc(frameBytes);

  const startedAt = performance.now();
  const heldSockets = new Set<Socket>();
  const stalledUpstream = createNetServer((socket) => {
    heldSockets.add(socket);
    socket.on('close', () => heldSockets.delete(socket));
  });
  const stalledPort = await listenNetServer(stalledUpstream);
  const relay = await listenWss();

  let relayClientSocket: WebSocket | undefined;
  let clientSocket: WebSocket | undefined;
  let closedByRelay = false;
  let closeCode: number | null = null;

  relay.server.on('connection', (socket) => {
    relayClientSocket = socket;
    relayDevProxySocket(socket, {
      createWebSocket: (target, protocols, connectOptions) =>
        protocols === undefined || protocols.length === 0
          ? new WebSocket(target, connectOptions)
          : new WebSocket(target, [...protocols], connectOptions),
      port: stalledPort,
      target: `ws://127.0.0.1:${String(stalledPort)}/api/ws`,
      upstreamPath: '/api/ws',
      protocols: undefined,
      onClose: (code) => {
        closedByRelay = true;
        closeCode = code;
      },
    });
  });

  try {
    clientSocket = new WebSocket(`ws://127.0.0.1:${String(relay.port)}/api/ws`);
    await waitForOpen(clientSocket);

    const closedPromise = waitForClose(clientSocket, 3_000);
    let bytesSentBeforeClose = 0;
    for (let i = 0; i < maxFrames; i += 1) {
      if (closedByRelay || clientSocket.readyState !== WebSocket.OPEN) break;
      clientSocket.send(payload);
      bytesSentBeforeClose += frameBytes;
      await delay(2);
    }
    const observedCloseCode = await closedPromise;
    const durationMs = Math.round((performance.now() - startedAt) * 100) / 100;

    return {
      scenario: 'pre-open-pending-bound',
      owner: 'relay',
      maxPendingReferenceBytes: RELAY_MAX_PENDING_BYTES,
      bytesSentBeforeClose,
      closedByRelay,
      closeCode: closeCode ?? observedCloseCode,
      durationMs,
    };
  } finally {
    closeSocketGracefully(clientSocket);
    closeSocketGracefully(relayClientSocket);
    for (const socket of heldSockets) {
      socket.destroy();
    }
    await Promise.all([closeWss(relay.server), closeNetServer(stalledUpstream)]);
  }
}
