import { loopbackFor, type LoopbackProbe, type LoopbackRunEffect } from '../loopbackAddress';
import { decoder, frameBytes } from '../remoteBytes';
import { type RemoteTimer, standaloneTimer } from '../remoteJobs';

/**
 * A WebSocket carried between a paired device and a local dev server.
 *
 * This is what carries hot module reload. Vite negotiates the `vite-hmr` subprotocol, so the
 * handshake's protocol list is forwarded rather than dropped; without it the dev client connects
 * and then gives up. The tunnel listener has already authorized the handshake, so this only
 * relays frames.
 */

/** Sent when the upstream never came up, or died in a way with no code to relay. */
const INTERNAL_ERROR = 1011;
/** Sent when established relay backpressure exceeds configured limits. */
const TRY_AGAIN_LATER = 1013;
const NORMAL_CLOSURE = 1000;
const MAX_CLOSE_REASON = 120;
const SOCKET_CONNECTING = 0;
const SOCKET_OPEN = 1;

export type DevProxySocketData = Uint8Array | Uint8Array[] | ArrayBuffer;

export interface DevProxySocket {
  readonly readyState: number;
  readonly bufferedAmount: number;
  send(data: Uint8Array, options: { binary: boolean }, callback: (error?: Error) => void): void;
  close(code?: number, reason?: string): void;
  terminate(): void;
  on(event: 'message', listener: (data: DevProxySocketData, binary: boolean) => void): unknown;
  on(event: 'close', listener: (code: number, reason: Uint8Array) => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
}

export interface DevProxyUpstreamSocket extends DevProxySocket {
  on(event: 'open', listener: () => void): unknown;
  on(event: 'message', listener: (data: DevProxySocketData, binary: boolean) => void): unknown;
  on(event: 'close', listener: (code: number, reason: Uint8Array) => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
}

export interface DevProxySocketConnectOptions {
  readonly headers?: Record<string, string>;
}

export type DevProxySocketFactory = (
  target: string,
  protocols?: readonly string[],
  options?: DevProxySocketConnectOptions,
) => DevProxyUpstreamSocket;

export interface DevProxySocketLimits {
  /** Maximum total bytes buffered while waiting for the upstream socket to open. */
  maxPendingBytes: number;
  /** Maximum number of frames buffered while waiting for the upstream socket to open. */
  maxPendingFrames: number;
  /** Maximum time to wait for loopback resolution and upstream WebSocket handshake. */
  handshakeTimeoutMs: number;
  /** Maximum buffered bytes permitted per relay direction once open. */
  maxBufferedBytesPerDirection: number;
  /** Maximum aggregate buffered bytes across relays sharing a budget ledger. */
  maxAggregateBufferedBytes: number;
}

/** Proposed Phase 1B defaults; callers may override any field via input.limits. */
export const DEFAULT_DEV_PROXY_SOCKET_LIMITS: DevProxySocketLimits = {
  maxPendingBytes: 1024 * 1024,
  maxPendingFrames: 128,
  handshakeTimeoutMs: 10_000,
  maxBufferedBytesPerDirection: 8 * 1024 * 1024,
  maxAggregateBufferedBytes: 64 * 1024 * 1024,
};

export interface RelayBudgetLedger {
  readonly maxBytes: number;
  readonly usedBytes: number;
  tryReserve: (bytes: number) => boolean;
  release: (bytes: number) => void;
}

/** Tracks aggregate in-flight relay bytes across sockets on one presentation listener. */
export function createRelayBudgetLedger(
  maxBytes: number = DEFAULT_DEV_PROXY_SOCKET_LIMITS.maxAggregateBufferedBytes,
): RelayBudgetLedger {
  let used = 0;
  return {
    get maxBytes() {
      return maxBytes;
    },
    get usedBytes() {
      return used;
    },
    tryReserve(bytes: number): boolean {
      if (bytes <= 0) return true;
      if (used + bytes > maxBytes) return false;
      used += bytes;
      return true;
    },
    release(bytes: number): void {
      if (bytes <= 0) return;
      used = Math.max(0, used - bytes);
    },
  };
}

export interface DevProxySocketInput {
  timer?: RemoteTimer;
  loopbackProbe?: LoopbackProbe;
  runEffect?: LoopbackRunEffect;
  /** Host-provided WebSocket client constructor used to dial the upstream dev server. */
  createWebSocket?: DevProxySocketFactory;
  port: number;
  /** Full upstream WebSocket URL; when set, `port` and `upstreamPath` only label notices. */
  target?: string;
  /** Extra handshake headers for the upstream, such as a forwarded credential. */
  headers?: Record<string, string>;
  /**
   * Close code sent to the browser when the upstream drops without a sendable code or fails.
   * A supervised upstream passes 1012 (service restart) so the browser reconnects.
   */
  upstreamLostCode?: number;
  /** Called once with the code sent to the browser when the relay closes. */
  onClose?: (code: number) => void;
  /** Path and query exactly as the browser sent them, prefix included. */
  upstreamPath: string;
  /** The browser's requested subprotocols, forwarded so HMR can negotiate. */
  protocols: string | undefined;
  onNotice?: (message: string) => void;
  /** Optional overrides for pre-open, handshake, and backpressure ceilings. */
  limits?: Partial<DevProxySocketLimits>;
  /** Optional shared aggregate byte ledger for all sockets on the same presentation server. */
  budget?: RelayBudgetLedger;
}

/** A code the upstream reported that this endpoint is actually allowed to send on (1005, 1006, 1015 are reserved). */
function sendableCode(code: number, lostCode = NORMAL_CLOSURE): number {
  return code === 0 || code === 1005 || code === 1006 || code === 1015 ? lostCode : code;
}

function resolveLimits(overrides?: Partial<DevProxySocketLimits>): DevProxySocketLimits {
  return {
    maxPendingBytes: overrides?.maxPendingBytes ?? DEFAULT_DEV_PROXY_SOCKET_LIMITS.maxPendingBytes,
    maxPendingFrames: overrides?.maxPendingFrames ?? DEFAULT_DEV_PROXY_SOCKET_LIMITS.maxPendingFrames,
    handshakeTimeoutMs: overrides?.handshakeTimeoutMs ?? DEFAULT_DEV_PROXY_SOCKET_LIMITS.handshakeTimeoutMs,
    maxBufferedBytesPerDirection:
      overrides?.maxBufferedBytesPerDirection ?? DEFAULT_DEV_PROXY_SOCKET_LIMITS.maxBufferedBytesPerDirection,
    maxAggregateBufferedBytes:
      overrides?.maxAggregateBufferedBytes ?? DEFAULT_DEV_PROXY_SOCKET_LIMITS.maxAggregateBufferedBytes,
  };
}

function closeSocket(socket: DevProxySocket | undefined, code: number, reason: string): void {
  if (!socket) return;
  if (socket.readyState === SOCKET_OPEN) {
    socket.close(code, reason.slice(0, MAX_CLOSE_REASON));
  } else if (socket.readyState === SOCKET_CONNECTING) {
    socket.terminate();
  }
}

/** Relays one accepted browser socket to the dev server on the target's port until either side closes. */
export function relayDevProxySocket(client: DevProxySocket, input: DevProxySocketInput): void {
  const limits = resolveLimits(input.limits);
  const ledger = input.budget ?? createRelayBudgetLedger(limits.maxAggregateBufferedBytes);

  let upstream: DevProxySocket | undefined;
  let pending: { data: Uint8Array; binary: boolean }[] = [];
  let pendingBytes = 0;
  let closed = false;
  let relayReserved = 0;
  let handshakeTimer: (() => void) | undefined;
  const directionState = {
    'client-to-upstream': { inFlightBytes: 0 },
    'upstream-to-client': { inFlightBytes: 0 },
  };

  const clearHandshakeTimer = (): void => {
    if (handshakeTimer !== undefined) {
      handshakeTimer();
      handshakeTimer = undefined;
    }
  };

  const closeBoth = (code: number, reason: string): void => {
    if (closed) return;
    closed = true;
    clearHandshakeTimer();
    pending = [];
    pendingBytes = 0;
    if (relayReserved > 0) {
      ledger.release(relayReserved);
      relayReserved = 0;
    }
    directionState['client-to-upstream'].inFlightBytes = 0;
    directionState['upstream-to-client'].inFlightBytes = 0;
    closeSocket(client, code, reason);
    closeSocket(upstream, code, reason);
    input.onClose?.(code);
  };

  const forwardFrame = (
    target: DevProxySocket,
    bytes: Uint8Array,
    binary: boolean,
    direction: 'client-to-upstream' | 'upstream-to-client',
  ): boolean => {
    if (closed || target.readyState !== SOCKET_OPEN) return false;
    const byteLength = bytes.byteLength;
    const state = directionState[direction];
    const observedBuffered = Math.max(state.inFlightBytes, target.bufferedAmount);
    if (observedBuffered + byteLength > limits.maxBufferedBytesPerDirection) {
      input.onNotice?.(
        `dev proxy socket ${direction} buffer limit exceeded (${String(observedBuffered + byteLength)} > ${String(limits.maxBufferedBytesPerDirection)})`,
      );
      closeBoth(TRY_AGAIN_LATER, 'relay backpressure limit exceeded');
      return false;
    }
    if (!ledger.tryReserve(byteLength)) {
      input.onNotice?.(
        `dev proxy socket aggregate buffer limit exceeded (${String(ledger.usedBytes + byteLength)} > ${String(ledger.maxBytes)})`,
      );
      closeBoth(TRY_AGAIN_LATER, 'relay aggregate backpressure limit exceeded');
      return false;
    }
    relayReserved += byteLength;
    state.inFlightBytes += byteLength;

    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      state.inFlightBytes = Math.max(0, state.inFlightBytes - byteLength);
      if (relayReserved > 0) {
        const amount = Math.min(byteLength, relayReserved);
        relayReserved -= amount;
        ledger.release(amount);
      }
    };

    try {
      target.send(bytes, { binary }, (error) => {
        release();
        if (error && !closed) {
          input.onNotice?.(`dev proxy socket ${direction} send failed: ${error.message}`);
          closeBoth(input.upstreamLostCode ?? INTERNAL_ERROR, 'dev server socket send failed');
        }
      });
      return true;
    } catch (error) {
      release();
      input.onNotice?.(
        `dev proxy socket ${direction} send threw: ${error instanceof Error ? error.message : String(error)}`,
      );
      closeBoth(input.upstreamLostCode ?? INTERNAL_ERROR, 'dev server socket send failed');
      return false;
    }
  };

  const createWebSocket = input.createWebSocket;
  if (createWebSocket === undefined) {
    input.onNotice?.('dev proxy socket relay requires an injected createWebSocket capability');
    closeBoth(input.upstreamLostCode ?? INTERNAL_ERROR, 'dev server socket unavailable');
    return;
  }

  handshakeTimer = (input.timer ?? standaloneTimer)(() => {
    if (closed) return;
    input.onNotice?.(
      `dev proxy socket to port ${String(input.port)} timed out after ${String(limits.handshakeTimeoutMs)}ms`,
    );
    closeBoth(INTERNAL_ERROR, 'dev server socket handshake timed out');
  }, limits.handshakeTimeoutMs);

  client.on('message', (data: DevProxySocketData, binary: boolean) => {
    if (closed) return;
    const bytes = frameBytes(data);
    if (upstream?.readyState === SOCKET_OPEN) {
      forwardFrame(upstream, bytes, binary, 'client-to-upstream');
      return;
    }
    pendingBytes += bytes.byteLength;
    if (pendingBytes > limits.maxPendingBytes || pending.length + 1 > limits.maxPendingFrames) {
      closeBoth(INTERNAL_ERROR, 'dev server socket did not open');
    } else {
      pending.push({ data: bytes, binary });
    }
  });
  client.on('close', () => closeBoth(NORMAL_CLOSURE, ''));
  client.on('error', () => closeBoth(INTERNAL_ERROR, 'browser socket failed'));

  const protocols = input.protocols
    ?.split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '');
  // Resolving the loopback family is a round trip, so the browser socket is already open by the
  // time the upstream is dialled. That is the window `pending` covers.
  const resolveTarget = async (): Promise<string> => {
    if (input.target !== undefined) return input.target;
    const host = await loopbackFor(input.port, input.loopbackProbe, input.timer, input.runEffect);
    const authority = host.includes(':') ? `[${host}]` : host;
    return `ws://${authority}:${String(input.port)}${input.upstreamPath}`;
  };
  const options = input.headers === undefined ? undefined : { headers: input.headers };
  void resolveTarget()
    .then((target) => {
      if (closed) return;
      const socket = createWebSocket(
        target,
        protocols === undefined || protocols.length === 0 ? undefined : protocols,
        options,
      );
      upstream = socket;
      socket.on('open', () => {
        if (closed) return;
        clearHandshakeTimer();
        const queued = pending;
        pending = [];
        pendingBytes = 0;
        for (const frame of queued) {
          if (!forwardFrame(socket, frame.data, frame.binary, 'client-to-upstream')) break;
        }
      });
      socket.on('message', (data: DevProxySocketData, binary: boolean) => {
        if (closed || client.readyState !== SOCKET_OPEN) return;
        const bytes = frameBytes(data);
        forwardFrame(client, bytes, binary, 'upstream-to-client');
      });
      socket.on('close', (code: number, reason: Uint8Array) =>
        closeBoth(sendableCode(code, input.upstreamLostCode), decoder.decode(reason)),
      );
      socket.on('error', (error: Error) => {
        if (closed) return;
        input.onNotice?.(`dev proxy socket to port ${String(input.port)} failed: ${error.message}`);
        closeBoth(input.upstreamLostCode ?? INTERNAL_ERROR, 'dev server socket failed');
      });
    })
    .catch((error: unknown) => {
      if (closed) return;
      input.onNotice?.(
        `dev proxy socket target resolution failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      closeBoth(input.upstreamLostCode ?? INTERNAL_ERROR, 'dev server socket failed');
    });
}
