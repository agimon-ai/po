import { Effect } from 'effect';
import { Base64Url } from 'effect/encoding';

import { cliHost } from '../../bin/hostBootstrap';
import type { PendingTerminal, RelayGrantAccess } from './privateRelayGrant';

/** The tag the broker verifies against the roster key. It never signs anything else. */
export const PRIVATE_RELAY_HOST_TAG = 'po/private-relay-host/v1';

const ROUTE_PREFIX = '/api/private-relay';
const TOKEN = /^[A-Za-z0-9_-]{43}$/u;
const ID_BYTES = 4;
const MAX_ID = 0xffff_ffff;
const MAX_MESSAGE_BYTES = 128 * 1024;
const MAX_CLIENTS = 16;
const MAX_BUFFERED_BYTES = 1024 * 1024;
const MAX_CHALLENGE_MS = 30_000;
const ADMISSION_TIMEOUT_MS = 30_000;
const HANDSHAKE_TIMEOUT_MS = 10_000;
const HEARTBEAT_MS = 25_000;
const MIN_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 60_000;
const utf8Decoder = new TextDecoder('utf-8', { ignoreBOM: true });

/** One remote person's stream through the broker. The carrier never reads what it carries. */
export interface PrivateRelayClient {
  readonly id: number;
  /**
   * `cloud` only when the broker tagged this stream's control message, which it does after authenticating a Cloud
   * account. A normal client has none. It is fixed for the life of the stream and never read from its bytes.
   */
  readonly source?: 'cloud';
  /** Throws when the carrier is closed, the stream is gone, the frame is too large, or the queue is full. */
  send(bytes: Uint8Array): void;
  /** Ends this stream only. */
  close(): void;
}

/** What the owner of a stream does with the bytes it is handed. */
export interface PrivateRelayPeer {
  receive(bytes: Uint8Array): void;
  dispose(): void;
}

/** The part of `ws` this carrier uses, so a test can stand in for the network. */
export interface PrivateRelaySocket {
  readonly readyState: number;
  readonly bufferedAmount: number;
  on(event: 'open', listener: () => void): unknown;
  on(event: 'message', listener: (data: unknown, isBinary: boolean) => void): unknown;
  on(event: 'pong', listener: () => void): unknown;
  on(event: 'close' | 'error' | 'unexpected-response', listener: () => void): unknown;
  send(data: string | Uint8Array): void;
  ping(): void;
  terminate(): void;
  close(code?: number): void;
}

export interface PrivateRelayCarrierDiagnosticEvent {
  readonly attemptId: string;
  readonly phase: 'connecting' | 'admitted' | 'disconnected' | 'closed';
  readonly alive: boolean;
  readonly ready: boolean;
  readonly elapsedMs: number;
  readonly reason: 'attempt_started' | 'broker_ready' | 'socket_closed' | 'time_limit' | 'closed';
  readonly build?: string;
}

export interface PrivateRelayCarrierPorts {
  /** Absent for the independently configured direct pairing relay. */
  grant?: RelayGrantAccess;
  onIncompatible?(message: string): void;
  /** The Cloud origin, https and nothing else. The signed proof names it. */
  origin: string;
  /** The team this computer is enrolled in. */
  org: string;
  /** This computer's roster host id. */
  host: string;
  /** Random 32 bytes as base64url. Only its hash leaves this computer here; the QR carries the value. */
  capability: string;
  /** Signs with the persistent bundle signer. Undefined while no shell is published. */
  attest(tag: typeof PRIVATE_RELAY_HOST_TAG, fields: readonly string[]): string | undefined;
  /** Called for each admitted stream. A throw refuses that stream only. */
  serve(client: PrivateRelayClient): PrivateRelayPeer;
  now?(): number;
  /** Test seam. The default is a verified, non-redirecting `wss:` socket. */
  socket?(url: URL): PrivateRelaySocket;
  onNotice?(message: string): void;
  /** Transition-only redacted diagnostic callback distinguishing alive() vs admitted ready(). */
  onDiagnostic?(event: PrivateRelayCarrierDiagnosticEvent): void | Promise<void>;
  /** Optional build identifier attached to diagnostic events. */
  build?: string;
}

export interface PrivateRelayCarrier {
  /** A socket exists and has not closed. */
  alive(): boolean;
  /** The broker admitted this computer. Streams can arrive only while this is true. */
  ready(): boolean;
  /** Stops reconnecting and ends every stream. `time-limit` first tells the broker why, so a phone can say so. */
  close(reason?: 'time-limit'): void;
}

const ORG_NAME = /^[A-Za-z0-9_-]{1,128}$/u;
const HOST_NAME = /^[A-Za-z0-9_.:-]{1,128}$/u;

/**
 * The broker route, spelled exactly as the broker, the QR and the phone read it: nothing is percent-encoded,
 * so a colon stays a colon, and a name that could be read as a dot segment is refused rather than normalized.
 */
export function privateRelayRoute(org: string, host: string): string {
  if (!ORG_NAME.test(org) || !HOST_NAME.test(host) || host === '.' || host === '..')
    throw new Error('The private relay team or host name cannot be used in a broker route.');
  return `${ROUTE_PREFIX}/${org}/${host}`;
}

export function privateRelayUrl(origin: string, org: string, host: string): URL {
  const base = new URL(origin);
  if (base.protocol !== 'https:' || base.username || base.password || base.pathname !== '/' || base.search || base.hash)
    throw new Error('The private relay origin must be a bare https origin.');
  const route = privateRelayRoute(org, host);
  const url = new URL(route, base.origin);
  // Anything the URL parser would rewrite is not the route that was named.
  if (url.pathname !== route) throw new Error('The private relay route was rewritten.');
  url.protocol = 'wss:';
  url.searchParams.set('role', 'host');
  return url;
}

export function privateRelayCapabilityHash(capability: string): string {
  if (!TOKEN.test(capability)) throw new Error('The private relay capability must be 32 random bytes as base64url.');
  const digest = cliHost.hostCrypto.sha256Sync?.(new TextEncoder().encode(capability));
  if (!digest) throw new Error('SHA-256 is unavailable.');
  return Base64Url.encode(digest);
}

/** A verified socket that never follows a redirect, so the signed proof only reaches the named origin. */
export function openPrivateRelaySocket(url: URL): PrivateRelaySocket {
  return new cliHost.drivers.WebSocket(url, {
    followRedirects: false,
    maxRedirects: 0,
    maxPayload: MAX_MESSAGE_BYTES,
    handshakeTimeout: HANDSHAKE_TIMEOUT_MS,
    perMessageDeflate: false,
  });
}

function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const part of parts) total += part.byteLength;
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    combined.set(part, offset);
    offset += part.byteLength;
  }
  return combined;
}

function readUint32BE(bytes: Uint8Array): number {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0, false);
}

function bytesOf(data: unknown): Uint8Array | undefined {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (Array.isArray(data) && data.every((part): part is Uint8Array => part instanceof Uint8Array)) {
    return concatBytes(data);
  }
  return undefined;
}

function control(text: string): { type?: unknown; [key: string]: unknown } | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as { [key: string]: unknown })
      : undefined;
  } catch {
    return undefined;
  }
}

/** A separate challenge transcript. This socket cannot join, replace a carrier or serve clients. */
export function deliverRelayTerminal(
  {
    origin,
    org,
    host,
    notificationId,
    reason,
    linkBinding,
    grantEpoch,
    enrollmentGeneration,
    deviceAdmissionId,
  }: PendingTerminal,
  attest: (fields: readonly string[]) => string | undefined,
  open = openPrivateRelaySocket,
): Promise<boolean> {
  return cliHost.run(
    Effect.callback<boolean>((resume) => {
      const socket = open(privateRelayUrl(origin, org, host));
      let sent = false;
      let done = false;
      const finish = (ok = false) => {
        if (done) return;
        done = true;
        clearTimeout(deadline);
        resume(Effect.succeed(ok));
        socket.terminate();
      };
      const deadline = setTimeout(() => finish(), HANDSHAKE_TIMEOUT_MS);
      deadline.unref?.();
      socket.on('close', () => finish());
      socket.on('error', () => finish());
      socket.on('unexpected-response', () => finish());
      socket.on('message', (data, binary) => {
        if (done) return;
        const bytes = bytesOf(data);
        if (binary || !bytes || bytes.byteLength > MAX_MESSAGE_BYTES) return finish();
        const message = control(utf8Decoder.decode(bytes));
        if (sent) return finish(message?.type === 'terminalAck' && message.notificationId === notificationId);
        const { nonce, expiresAt } = message ?? {};
        const now = Date.now();
        if (
          message?.type !== 'challenge' ||
          typeof nonce !== 'string' ||
          !TOKEN.test(nonce) ||
          typeof expiresAt !== 'number' ||
          !Number.isSafeInteger(expiresAt) ||
          expiresAt <= now ||
          expiresAt > now + MAX_CHALLENGE_MS
        )
          return finish();
        try {
          const signature = attest([
            origin,
            org,
            host,
            nonce,
            String(expiresAt),
            'terminal',
            notificationId,
            reason,
            linkBinding,
            grantEpoch,
            enrollmentGeneration,
            deviceAdmissionId ?? '',
          ]);
          if (!signature) return finish();
          sent = true;
          socket.send(
            JSON.stringify({
              type: 'terminalProof',
              signature,
              notificationId,
              reason,
              linkBinding,
              grantEpoch,
              enrollmentGeneration,
              deviceAdmissionId,
            }),
          );
        } catch {
          finish();
        }
      });
      return Effect.sync(() => {
        if (done) return;
        done = true;
        clearTimeout(deadline);
        socket.terminate();
      });
    }),
  );
}

function streamId(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= MAX_ID ? value : undefined;
}

/** One connection. It ends for good on any close, and nothing buffered survives it. */
function connectOnce(
  ports: PrivateRelayCarrierPorts,
  url: URL,
  capabilityHash: string,
  settled: (admitted: boolean) => void,
): { alive(): boolean; ready(): boolean; close(reason?: 'time-limit'): void } {
  const now = (): number => (ports.now ? ports.now() : Date.now());
  const socket = ports.socket?.(url) ?? openPrivateRelaySocket(url);
  const clients = new Map<number, PrivateRelayPeer>();
  let challenged = false;
  let negotiating = false;
  let admitted = false;
  let closed = false;
  let pong = true;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;

  const open = (): boolean => !closed && socket.readyState === cliHost.drivers.WebSocket.OPEN;
  const end = (): void => {
    if (closed) return;
    closed = true;
    ports.grant?.detach(tell);
    admitted = false;
    clearTimeout(deadline);
    clearInterval(heartbeat);
    const peers = [...clients.values()];
    clients.clear();
    for (const peer of peers) {
      try {
        peer.dispose();
      } catch (error) {
        ports.onNotice?.(
          `private relay stream cleanup failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    settled(false);
  };
  const refuse = (): void => {
    const wasOpen = !closed;
    end();
    if (wasOpen) {
      try {
        socket.close(1008);
      } catch {
        socket.terminate();
        ports.onNotice?.('Private relay socket close failed.');
      }
    }
  };
  const tell = (value: object): boolean => {
    if (!open()) return false;
    try {
      const text = JSON.stringify(value);
      if (socket.bufferedAmount + new TextEncoder().encode(text).byteLength > MAX_BUFFERED_BYTES) {
        refuse();
        return false;
      }
      socket.send(text);
      return true;
    } catch {
      ports.onNotice?.('Private relay control send failed.');
      return false;
    }
  };
  const drop = (id: number, notify: boolean): void => {
    const peer = clients.get(id);
    if (!peer) return;
    clients.delete(id);
    if (notify) tell({ type: 'close', id });
    try {
      peer.dispose();
    } catch (error) {
      ports.onNotice?.(
        `private relay stream cleanup failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };
  const client = (id: number, source: 'cloud' | undefined): PrivateRelayClient => ({
    id,
    ...(source === undefined ? {} : { source }),
    send(bytes) {
      if (!open() || !admitted || !clients.has(id)) throw new Error('The private relay stream is closed.');
      if (bytes.byteLength === 0 || bytes.byteLength + ID_BYTES > MAX_MESSAGE_BYTES)
        throw new Error('The private relay frame size is not allowed.');
      if (socket.bufferedAmount + ID_BYTES + bytes.byteLength > MAX_BUFFERED_BYTES)
        throw new Error('The private relay is backed up.');
      const frame = new Uint8Array(ID_BYTES + bytes.byteLength);
      new DataView(frame.buffer, frame.byteOffset, frame.byteLength).setUint32(0, id, false);
      frame.set(bytes, ID_BYTES);
      socket.send(frame);
    },
    close() {
      drop(id, true);
    },
  });
  const admit = (id: number, source: 'cloud' | undefined): void => {
    if (clients.has(id)) return refuse();
    if (clients.size >= MAX_CLIENTS) {
      tell({ type: 'close', id });
      return;
    }
    try {
      clients.set(id, { receive: () => undefined, dispose: () => undefined });
      const peer = ports.serve(client(id, source));
      // The stream may have ended while it was being served.
      if (clients.has(id)) clients.set(id, peer);
      else peer.dispose();
    } catch {
      clients.delete(id);
      tell({ type: 'close', id });
      ports.onNotice?.('Private relay stream admission failed.');
    }
  };
  const challenge = (message: { [key: string]: unknown }): void => {
    const { nonce, expiresAt } = message;
    const current = now();
    if (
      challenged ||
      typeof nonce !== 'string' ||
      !TOKEN.test(nonce) ||
      typeof expiresAt !== 'number' ||
      !Number.isSafeInteger(expiresAt) ||
      expiresAt <= current ||
      expiresAt > current + MAX_CHALLENGE_MS
    )
      return refuse();
    challenged = true;
    let signature: string | undefined;
    try {
      signature = ports.attest(PRIVATE_RELAY_HOST_TAG, [
        new URL(ports.origin).origin,
        ports.org,
        ports.host,
        nonce,
        String(expiresAt),
        capabilityHash,
      ]);
    } catch {
      refuse();
      ports.onNotice?.('Private relay attestation failed.');
      return;
    }
    if (!signature || !tell({ type: 'hostProof', signature, capabilityHash })) refuse();
  };

  socket.on('open', () => {
    pong = true;
    heartbeat = setInterval(() => {
      if (!pong) {
        socket.terminate();
        return;
      }
      pong = false;
      try {
        socket.ping();
      } catch {
        socket.terminate();
        ports.onNotice?.('Private relay heartbeat failed.');
      }
    }, HEARTBEAT_MS);
    heartbeat.unref?.();
  });
  socket.on('pong', () => {
    pong = true;
  });
  socket.on('message', (data, isBinary) => {
    if (closed) return;
    const bytes = bytesOf(data);
    if (!bytes || bytes.byteLength > MAX_MESSAGE_BYTES) return refuse();
    if (!isBinary) {
      const message = control(utf8Decoder.decode(bytes));
      if (!message) return refuse();
      if (message.type === 'challenge') return challenge(message);
      if (!challenged) return refuse();
      if (message.type === 'ready') {
        if (admitted || negotiating) return refuse();
        const ready = () => {
          if (closed) return;
          admitted = true;
          clearTimeout(deadline);
          settled(true);
        };
        if (!ports.grant) return ready();
        if (message.protocolVersion !== 1 || typeof message.enrollmentGeneration !== 'string') {
          const message = 'Upgrade Po Cloud to support scoped remote access.';
          ports.onIncompatible?.(message);
          ports.onNotice?.(message);
          return refuse();
        }
        negotiating = true;
        void ports.grant.attach(message.enrollmentGeneration, tell).then((ok) => {
          if (ok) ready();
          else refuse();
        }, refuse);
        return;
      }
      if (!admitted) return refuse();
      if (ports.grant && message.type === 'terminalAck' && typeof message.notificationId === 'string') {
        ports.grant.acknowledge(message.notificationId);
        return;
      }
      const id = streamId(message.id);
      if (id === undefined) return refuse();
      if (message.type === 'client') {
        if (message.source !== undefined && message.source !== 'cloud') return refuse();
        return admit(id, message.source);
      }
      if (message.type === 'close') return drop(id, false);
      return refuse();
    }
    if (!admitted || bytes.byteLength <= ID_BYTES) return refuse();
    const id = readUint32BE(bytes);
    const peer = clients.get(id);
    // A frame for a stream that just ended is dropped, never replayed to another.
    if (!peer) return;
    try {
      peer.receive(bytes.subarray(ID_BYTES));
    } catch {
      drop(id, true);
      ports.onNotice?.('Private relay stream receive failed.');
    }
  });
  socket.on('error', refuse);
  socket.on('unexpected-response', refuse);
  socket.on('close', end);
  deadline = setTimeout(refuse, ADMISSION_TIMEOUT_MS);
  deadline.unref?.();

  return {
    alive: () => !closed,
    ready: () => admitted && !closed,
    close: (reason) => {
      // Sent ahead of the close frame on the same socket, so the broker reads it from this admitted host only.
      if (reason && admitted) tell({ type: 'closing', reason });
      refuse();
    },
  };
}

/**
 * Holds this computer's one outbound connection to the broker, reconnecting with a capped backoff.
 * A new connection starts empty: every earlier stream is ended and nothing is carried over or replayed.
 */
export function connectPrivateRelayHost(ports: PrivateRelayCarrierPorts): PrivateRelayCarrier {
  const url = privateRelayUrl(ports.origin, ports.org, ports.host);
  const capabilityHash = privateRelayCapabilityHash(ports.capability);
  const now = (): number => (ports.now ? ports.now() : Date.now());
  let current: ReturnType<typeof connectOnce> | undefined;
  let stopped = false;
  let attempts = 0;
  let attemptId = '';
  let startedAt = 0;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let lastDiagnosticKey: string | undefined;

  const emitDiagnostic = async (
    phase: PrivateRelayCarrierDiagnosticEvent['phase'],
    alive: boolean,
    ready: boolean,
    reason: PrivateRelayCarrierDiagnosticEvent['reason'],
  ): Promise<void> => {
    if (!ports.onDiagnostic) return;
    const key = `${phase}:${alive}:${ready}:${reason}`;
    if (lastDiagnosticKey === key) return;
    lastDiagnosticKey = key;
    try {
      await ports.onDiagnostic({
        attemptId,
        phase,
        alive,
        ready,
        elapsedMs: Math.max(0, now() - startedAt),
        reason,
        ...(ports.build && /^\d+\.\d+\.\d+(?:-[a-z]+\.\d+)?$/.test(ports.build) ? { build: ports.build } : {}),
      });
    } catch {
      ports.onNotice?.('Relay diagnostics unavailable.');
    }
  };

  const start = (): void => {
    retry = undefined;
    if (stopped) return;
    attemptId = crypto.randomUUID();
    startedAt = now();
    const holder: { attempt?: ReturnType<typeof connectOnce> } = {};
    const attempt = connectOnce(ports, url, capabilityHash, (admitted) => {
      if (admitted) {
        attempts = 0;
        void emitDiagnostic('admitted', true, true, 'broker_ready');
        return;
      }
      // A connection that ended before it was stored is cleaned up below, never retried twice.
      if (holder.attempt !== undefined && current !== holder.attempt) return;
      current = undefined;
      if (stopped) return;
      void emitDiagnostic('disconnected', false, false, 'socket_closed');
      const backoff = Math.min(MAX_BACKOFF_MS, MIN_BACKOFF_MS * 2 ** Math.min(attempts++, 6));
      retry = setTimeout(start, Math.round(backoff * (0.75 + Math.random() * 0.5)));
      retry.unref?.();
    });
    holder.attempt = attempt;
    if (attempt.alive()) {
      current = attempt;
      void emitDiagnostic('connecting', true, false, 'attempt_started');
    }
  };
  start();

  return {
    alive: () => current?.alive() ?? false,
    ready: () => current?.ready() ?? false,
    close(reason) {
      stopped = true;
      clearTimeout(retry);
      current?.close(reason);
      current = undefined;
      void emitDiagnostic('closed', false, false, reason === 'time-limit' ? 'time_limit' : 'closed');
    },
  };
}
