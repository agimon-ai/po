import { Data, Effect } from 'effect';
import { requireNativeModule } from 'expo-modules-core';
import { fromByteArray, toByteArray } from 'react-native-quick-base64';

import { readTransportProgress, type TransportProgress } from '../../src/adapters/remoteHttp';
import type { NativeSocket, NativeSocketConstructor } from '../../src/adapters/remoteSocket';
import { PRIVATE_RELAY_ROUTE, RELAY_TRUST_ERROR_CODE } from '../../src/services/relayTransport/route';

/** Set on every certificate, pin, host name, validity and redirect refusal. Never set for an abort. */
export const LAN_TLS_TRUST_ERROR_CODE = 'ERR_PO_LAN_TLS_TRUST';

const MAX_BODY_BYTES = 8 * 1024 * 1024;
const MAX_QUEUED_BYTES = 2 * MAX_BODY_BYTES;
const SOCKET_PATH = '/api/ws';
const PIN = /^[A-Za-z0-9_-]{43}$/u;
const METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']);
/** The native stack owns these. A caller naming one is refused rather than silently dropped. */
const FORBIDDEN_HEADERS = new Set([
  'connection',
  'content-length',
  'expect',
  'host',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);
const NO_BODY_STATUSES = new Set([204, 205, 304]);

class LanTlsEffectError extends Data.TaggedError('LanTlsEffectError')<{
  readonly cause: unknown;
}> {}

const runLanTlsEffect = <T>(effect: Effect.Effect<T, LanTlsEffectError>): Promise<T> =>
  Effect.runPromise(effect).catch((error: unknown) => {
    if (error instanceof LanTlsEffectError) throw error.cause;
    throw error;
  });

interface SocketEvent {
  transportId: string;
  socketId: string;
  kind: 'open' | 'message' | 'close' | 'error';
  text?: string;
  base64?: string;
  /** An error's failure code. A relay socket's close event carries the WebSocket close code instead. */
  code?: string | number;
  message?: string;
  /** A relay socket's open event names the address the socket really opened at. */
  url?: string;
}

interface RequestProgressEvent {
  transportId: string;
  requestId: string;
  phase: 'headers' | 'body';
}

interface NativeLanTls {
  openTransport(transportId: string, origin: string, certificateSha256: string): void;
  closeTransport(transportId: string): void;
  request(
    transportId: string,
    requestId: string,
    method: string,
    url: string,
    headers: string[][],
    bodyBase64: string | null,
  ): Promise<{ status: number; headers: string[][]; bodyBase64: string }>;
  cancelRequest(transportId: string, requestId: string): void;
  openSocket(transportId: string, socketId: string, url: string, headers: string[][]): void;
  sendSocket(transportId: string, socketId: string, bodyBase64: string): Promise<void>;
  closeSocket(transportId: string, socketId: string): void;
  /** The three relay calls are absent from a binary built before they existed, which must fail closed. */
  openRelayTransport?(transportId: string, relayUrl: string): void;
  openRelaySocket?(transportId: string, socketId: string, url: string): void;
  sendSocketText?(transportId: string, socketId: string, text: string): Promise<void>;
  addListener(event: 'onSocket', listener: (event: SocketEvent) => void): { remove(): void };
  addListener(event: 'onRequestProgress', listener: (event: RequestProgressEvent) => void): { remove(): void };
}

export interface PinnedLanTransport {
  fetch: typeof fetch;
  Socket: NativeSocketConstructor;
  /** Closes this host's sockets and its native session. The transport is unusable afterwards. */
  close(): void;
}

export class LanTlsError extends Error {
  constructor(
    message: string,
    readonly code?: string,
  ) {
    super(message);
    this.name = 'LanTlsError';
  }
}

let loaded: NativeLanTls | undefined;
/** Resolved on first use, so hosts without the native module (story renderers) can still import screens. */
const native = (): NativeLanTls => (loaded ??= requireNativeModule<NativeLanTls>('PoLanTls'));

const TRUST_PREFIX = `${LAN_TLS_TRUST_ERROR_CODE}: `;

/**
 * A trust refusal: the exact `code`, or the message the native side writes, which always begins with it.
 * A socket error reaches `remoteSocket` as a bare message, so the prefix is its only carrier. Text that
 * merely mentions the code somewhere is not a refusal.
 */
export function isLanTlsTrustError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const { code, message } = error as { code?: unknown; message?: unknown };
  return code === LAN_TLS_TRUST_ERROR_CODE || (typeof message === 'string' && message.startsWith(TRUST_PREFIX));
}

function failure(error: unknown): LanTlsError {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === 'object' && error !== null && 'message' in error
        ? String(error.message)
        : 'The LAN host could not be reached.';
  if (isLanTlsTrustError(error))
    return new LanTlsError(
      message.startsWith(TRUST_PREFIX) ? message : `${TRUST_PREFIX}${message}`,
      LAN_TLS_TRUST_ERROR_CODE,
    );
  const code =
    typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
      ? error.code
      : undefined;
  return new LanTlsError(message, code);
}

function randomId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function lanOrigin(input: string): URL {
  const url = new URL(input);
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash)
    throw new Error('Expected an HTTPS LAN origin without credentials or a path.');
  return url;
}

function bodyBytes(body: unknown): Uint8Array | undefined {
  if (body === undefined || body === null) return undefined;
  if (typeof body === 'string') return new TextEncoder().encode(body);
  if (body instanceof Uint8Array) return body;
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  throw new Error('Unsupported request body.');
}

/**
 * HTTPS and WSS to one paired computer on the LAN. Trust is the exact leaf certificate the pairing QR named
 * (`certificateSha256`, base64url SHA-256 of its DER). That certificate becomes the only trust anchor, so
 * its dates and the host name are still checked, and any other certificate fails. Redirects are refused
 * before they are followed. Nothing is stored: no cookie jar, cache or credentials.
 */
export function createPinnedLanTransport(origin: string, certificateSha256: string): PinnedLanTransport {
  const root = lanOrigin(origin);
  if (!PIN.test(certificateSha256)) throw new Error('Expected a base64url SHA-256 certificate pin.');
  const transportId = randomId();
  const sockets = new Map<string, PinnedSocket>();
  const requestProgress = new Map<string, TransportProgress>();
  let opened = false;
  let closed = false;
  let subscription: { remove(): void } | undefined;
  let progressSubscription: { remove(): void } | undefined;

  const ready = (): void => {
    if (closed) throw new Error('The LAN transport is closed.');
    if (opened) return;
    native().openTransport(transportId, root.origin, certificateSha256);
    opened = true;
  };
  const listen = (): void => {
    subscription ??= native().addListener('onSocket', (event) => {
      if (event.transportId === transportId) sockets.get(event.socketId)?.handle(event);
    });
  };
  const listenProgress = (): void => {
    progressSubscription ??= native().addListener('onRequestProgress', (event) => {
      if (event.transportId !== transportId) return;
      const observer = requestProgress.get(event.requestId);
      if (!observer) return;
      if (event.phase === 'headers') observer.onHeaders?.();
      else if (event.phase === 'body') observer.onBodyProgress?.();
    });
  };

  const pinnedFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const target = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (target.origin !== root.origin || target.username || target.password || target.hash)
      throw new Error('This LAN transport only reaches its paired host.');
    if (init?.redirect !== undefined && init.redirect !== 'error' && init.redirect !== 'manual')
      throw new Error('This LAN transport refuses redirects.');
    const method = (init?.method ?? 'GET').toUpperCase();
    if (!METHODS.has(method)) throw new Error('Unsupported request method.');
    const bytes = bodyBytes(init?.body);
    if (bytes && (method === 'GET' || method === 'HEAD')) throw new Error('This request method cannot carry a body.');
    if (bytes && bytes.byteLength > MAX_BODY_BYTES) throw new Error('The request body is too large.');
    const headers: string[][] = [];
    new Headers(init?.headers).forEach((value, name) => {
      if (FORBIDDEN_HEADERS.has(name.toLowerCase()) || name.toLowerCase().startsWith('proxy-'))
        throw new Error(`The ${name} header cannot be set.`);
      headers.push([name, value]);
    });
    const signal = init?.signal ?? undefined;
    const progress = readTransportProgress(init);
    signal?.throwIfAborted();
    ready();
    const requestId = randomId();
    if (progress) {
      listenProgress();
      requestProgress.set(requestId, progress);
    }
    const stopped = Effect.callback<never, LanTlsEffectError>((resume) => {
      if (!signal) return;
      const onAbort = () => {
        native().cancelRequest(transportId, requestId);
        resume(Effect.fail(new LanTlsEffectError({ cause: signal.reason ?? new Error('The request was aborted.') })));
      };
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
      return Effect.sync(() => {
        signal.removeEventListener('abort', onAbort);
      });
    });
    try {
      const result = await runLanTlsEffect(
        Effect.tryPromise({
          try: () =>
            native().request(transportId, requestId, method, target.href, headers, bytes ? fromByteArray(bytes) : null),
          catch: (cause) => new LanTlsEffectError({ cause }),
        }).pipe(Effect.raceFirst(stopped)),
      );
      if (!Number.isInteger(result.status) || result.status < 200 || result.status > 599)
        throw new Error('The LAN host sent an invalid response.');
      const responseHeaders = new Headers();
      for (const [name, value] of result.headers) responseHeaders.append(name!, value!);
      // Copied into its own ArrayBuffer, which is what a Response body is typed to take.
      const body =
        NO_BODY_STATUSES.has(result.status) || method === 'HEAD'
          ? null
          : new Uint8Array(toByteArray(result.bodyBase64));
      return new Response(body, { status: result.status, headers: responseHeaders });
    } catch (error) {
      // A caller's own abort is theirs to see, never a trust verdict.
      if (signal?.aborted) throw signal.reason ?? error;
      throw failure(error);
    } finally {
      requestProgress.delete(requestId);
    }
  };

  class PinnedSocket implements NativeSocket {
    binaryType = 'arraybuffer';
    bufferedAmount = 0;
    onopen: (() => void) | null = null;
    onmessage: ((event: { data: unknown }) => void) | null = null;
    onclose: (() => void) | null = null;
    onerror: ((event?: { message?: string }) => void) | null = null;
    private readonly id = randomId();
    private state: 'connecting' | 'open' | 'closed' = 'connecting';
    private sends: Promise<void> = Promise.resolve();

    constructor(url: string, protocols: string[] | null, options: { headers: Record<string, string> }) {
      const target = new URL(url);
      if (target.protocol !== 'wss:' || target.origin.replace('wss:', 'https:') !== root.origin)
        throw new Error('This LAN transport only reaches its paired host.');
      if (target.pathname !== SOCKET_PATH || target.search || target.hash || target.username || target.password)
        throw new Error('Expected the Po protocol socket path.');
      if (protocols !== null && protocols.length > 0) throw new Error('Socket sub-protocols are not supported.');
      const headers: string[][] = [];
      for (const [name, value] of Object.entries(options.headers)) {
        const key = name.toLowerCase();
        if (key !== 'origin' && key !== 'cookie') throw new Error(`The ${name} socket header cannot be set.`);
        if (key === 'origin' && value !== root.origin) throw new Error('The socket origin must be the paired host.');
        headers.push([key, value]);
      }
      sockets.set(this.id, this);
      try {
        ready();
        listen();
        native().openSocket(transportId, this.id, target.href, headers);
      } catch (error) {
        queueMicrotask(() => this.fail(failure(error)));
      }
    }

    handle(event: SocketEvent): void {
      if (this.state === 'closed') return;
      if (event.kind === 'open') {
        this.state = 'open';
        this.onopen?.();
      } else if (event.kind === 'message') {
        const data = event.text ?? (event.base64 === undefined ? undefined : toByteArray(event.base64));
        if (data === undefined || (typeof data === 'string' ? data.length : data.byteLength) > MAX_BODY_BYTES) {
          this.fail(new LanTlsError('The LAN socket sent an invalid or oversized frame.'));
          native().closeSocket(transportId, this.id);
          return;
        }
        this.onmessage?.({
          data: typeof data === 'string' ? data : data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength),
        });
      } else if (event.kind === 'error') {
        this.fail(failure({ code: event.code, message: event.message ?? 'The LAN socket failed.' }));
      } else {
        this.finish();
      }
    }

    send(data: ArrayBuffer): void {
      if (this.state !== 'open') throw new Error('The LAN socket is not open.');
      const bytes = new Uint8Array(data);
      if (bytes.byteLength > MAX_BODY_BYTES || this.bufferedAmount + bytes.byteLength > MAX_QUEUED_BYTES) {
        this.fail(new LanTlsError('The LAN socket send queue is full.'));
        native().closeSocket(transportId, this.id);
        return;
      }
      this.bufferedAmount += bytes.byteLength;
      const encoded = fromByteArray(bytes);
      // One native send at a time: sealed frames must reach the host in the order they were sealed.
      // A frame still queued when the socket ends is dropped, never sent late.
      this.sends = this.sends.then(async () => {
        try {
          if (this.state === 'open') await native().sendSocket(transportId, this.id, encoded);
        } catch (error) {
          this.fail(failure(error));
          native().closeSocket(transportId, this.id);
        } finally {
          this.bufferedAmount -= bytes.byteLength;
        }
      });
    }

    close(): void {
      if (this.state === 'closed') return;
      native().closeSocket(transportId, this.id);
      this.finish();
    }

    private fail(error: LanTlsError): void {
      if (this.state === 'closed') return;
      this.state = 'closed';
      sockets.delete(this.id);
      const event: { message?: string; code?: string } = { message: error.message };
      if (error.code !== undefined) event.code = error.code;
      this.onerror?.(event);
      this.onclose?.();
    }

    private finish(): void {
      if (this.state === 'closed') return;
      this.state = 'closed';
      sockets.delete(this.id);
      this.onclose?.();
    }
  }

  return {
    fetch: pinnedFetch as typeof fetch,
    Socket: PinnedSocket as unknown as NativeSocketConstructor,
    close() {
      if (closed) return;
      // A closing socket removes itself from the map, which a live iteration allows.
      for (const socket of sockets.values()) socket.close();
      closed = true;
      subscription?.remove();
      subscription = undefined;
      progressSubscription?.remove();
      progressSubscription = undefined;
      requestProgress.clear();
      if (opened) native().closeTransport(transportId);
    },
  };
}

const RELAY_MAX_FRAME_BYTES = 256 * 1024;
const RELAY_MAX_QUEUED_BYTES = 1024 * 1024;
const RELAY_ROLE_QUERY = '?role=client';
const CLOSE_NORMAL = 1000;
const CLOSE_ABNORMAL = 1006;

/** A refusal of the relay's address or certificate. Retrying or falling back would weaken it. */
function relayRefusal(message: string): Error {
  return Object.assign(new Error(`${RELAY_TRUST_ERROR_CODE}: ${message}`), { code: RELAY_TRUST_ERROR_CODE });
}

function relayFailure(error: unknown): Error {
  const detail = failure(error);
  if (detail.code !== LAN_TLS_TRUST_ERROR_CODE) return detail;
  return relayRefusal(
    detail.message.startsWith(TRUST_PREFIX) ? detail.message.slice(TRUST_PREFIX.length) : detail.message,
  );
}

/** The structural WebSocket the shared relay client needs. It is not React Native's WebSocket. */
export interface RelaySocketLike {
  binaryType: string;
  readonly readyState: number;
  readonly bufferedAmount: number;
  /** The address the socket confirmed it opened at, never merely the one it was asked for. */
  readonly url: string;
  onopen: (() => void) | null;
  onmessage: ((event: { data: string | ArrayBuffer }) => void) | null;
  onclose: ((event: { code: number; reason: string; wasClean: boolean }) => void) | null;
  onerror: ((event: { message?: string; code?: string }) => void) | null;
  send(data: string | ArrayBuffer): void;
  close(code?: number): void;
}
export type RelaySocketConstructor = new (url: string) => RelaySocketLike;

export interface RelaySocketTransport {
  /** Opens only the one address this transport was made for. Any other URL throws before native code runs. */
  Socket: RelaySocketConstructor;
  /** Closes this relay's sockets and its native session. The transport is unusable afterwards. */
  close(): void;
}

/**
 * The relay's client WebSocket, over the platform's own system trust: no pin, no HTTP, no headers, cookies,
 * cache or credentials. The one address is `wss://<origin host><route>?role=client`. Native code refuses
 * every redirect and reports the address the socket really opened at, and `open` is raised only when that
 * is exactly the address asked for, so the first message (which carries the capability) never reaches a
 * redirected or substituted socket. React Native's own WebSocket cannot give that: its `url` is only the
 * address it was asked for, and Android's default client may follow an upgrade redirect.
 */
export function createRelaySocketTransport(origin: string, route: string): RelaySocketTransport {
  const root = new URL(origin);
  if (root.protocol !== 'https:' || root.username || root.password || root.pathname !== '/' || root.search || root.hash)
    throw new Error('Expected an HTTPS relay origin without credentials or a path.');
  if (!PRIVATE_RELAY_ROUTE.test(route)) throw new Error('Expected a private relay route.');
  const address = `wss://${root.host}${route}${RELAY_ROLE_QUERY}`;
  if (new URL(address).href !== address) throw new Error('Expected a canonical private relay address.');
  const transportId = randomId();
  const sockets = new Map<string, RelaySocket>();
  let opened = false;
  let closed = false;
  let subscription: { remove(): void } | undefined;

  const ready = (): NativeLanTls => {
    if (closed) throw new Error('The relay transport is closed.');
    const module = native();
    if (
      typeof module.openRelayTransport !== 'function' ||
      typeof module.openRelaySocket !== 'function' ||
      typeof module.sendSocketText !== 'function'
    )
      throw relayRefusal('This build of Po cannot open a private relay socket.');
    if (!opened) {
      module.openRelayTransport(transportId, address);
      opened = true;
    }
    subscription ??= module.addListener('onSocket', (event) => {
      if (event.transportId === transportId) sockets.get(event.socketId)?.handle(event);
    });
    return module;
  };

  class RelaySocket implements RelaySocketLike {
    binaryType = 'arraybuffer';
    bufferedAmount = 0;
    url: string;
    onopen: (() => void) | null = null;
    onmessage: ((event: { data: string | ArrayBuffer }) => void) | null = null;
    onclose: ((event: { code: number; reason: string; wasClean: boolean }) => void) | null = null;
    onerror: ((event: { message?: string; code?: string }) => void) | null = null;
    private readonly id = randomId();
    private state: 'connecting' | 'open' | 'closed' = 'connecting';
    private sends: Promise<void> = Promise.resolve();

    constructor(url: string) {
      // Checked before anything is opened or sent: only the exact relay address is ever dialed.
      if (url !== address) throw relayRefusal('This relay transport only reaches its exact relay address.');
      this.url = url;
      sockets.set(this.id, this);
      try {
        ready().openRelaySocket!(transportId, this.id, url);
      } catch (error) {
        queueMicrotask(() => this.fail(relayFailure(error)));
      }
    }

    get readyState(): number {
      return this.state === 'connecting' ? 0 : this.state === 'open' ? 1 : 3;
    }

    handle(event: SocketEvent): void {
      if (this.state === 'closed') return;
      if (event.kind === 'open') {
        if (event.url !== address) {
          this.fail(relayRefusal('The relay socket did not open at its exact relay address.'));
          native().closeSocket(transportId, this.id);
          return;
        }
        this.url = event.url;
        this.state = 'open';
        this.onopen?.();
      } else if (event.kind === 'message') {
        const data = event.text ?? (event.base64 === undefined ? undefined : toByteArray(event.base64));
        if (data === undefined || (typeof data === 'string' ? data.length : data.byteLength) > RELAY_MAX_FRAME_BYTES) {
          this.fail(new LanTlsError('The relay socket sent an invalid or oversized frame.'));
          native().closeSocket(transportId, this.id);
          return;
        }
        // Copied into its own ArrayBuffer, never a view of a larger or shared one.
        const frame = typeof data === 'string' ? data : new Uint8Array(data).buffer;
        this.onmessage?.({ data: frame });
      } else if (event.kind === 'error') {
        this.fail(relayFailure({ code: event.code, message: event.message ?? 'The relay socket failed.' }));
      } else {
        this.finish(typeof event.code === 'number' && event.code > 0 ? event.code : CLOSE_ABNORMAL);
      }
    }

    send(data: string | ArrayBuffer): void {
      if (this.state !== 'open') throw new Error('The relay socket is not open.');
      const text = typeof data === 'string';
      if (!text && !(data instanceof ArrayBuffer))
        throw new TypeError('The relay socket sends text or an ArrayBuffer.');
      const size = text ? new TextEncoder().encode(data).byteLength : data.byteLength;
      if (size > RELAY_MAX_FRAME_BYTES || this.bufferedAmount + size > RELAY_MAX_QUEUED_BYTES) {
        this.fail(new LanTlsError('The relay socket send queue is full.'));
        native().closeSocket(transportId, this.id);
        return;
      }
      this.bufferedAmount += size;
      const encoded = text ? data : fromByteArray(new Uint8Array(data));
      // One native send at a time, so frames reach the relay in the order they were sealed. A frame still
      // queued when the socket ends is dropped, never sent late.
      this.sends = this.sends.then(async () => {
        try {
          if (this.state !== 'open') return;
          if (text) await native().sendSocketText!(transportId, this.id, encoded);
          else await native().sendSocket(transportId, this.id, encoded);
        } catch (error) {
          this.fail(relayFailure(error));
          native().closeSocket(transportId, this.id);
        } finally {
          this.bufferedAmount -= size;
        }
      });
    }

    close(code = CLOSE_NORMAL): void {
      if (this.state === 'closed') return;
      native().closeSocket(transportId, this.id);
      this.finish(code);
    }

    private fail(error: Error): void {
      if (this.state === 'closed') return;
      this.state = 'closed';
      sockets.delete(this.id);
      const code = (error as { code?: unknown }).code;
      this.onerror?.({ message: error.message, ...(typeof code === 'string' ? { code } : {}) });
      this.onclose?.({ code: CLOSE_ABNORMAL, reason: '', wasClean: false });
    }

    private finish(code: number): void {
      if (this.state === 'closed') return;
      this.state = 'closed';
      sockets.delete(this.id);
      this.onclose?.({ code, reason: '', wasClean: code === CLOSE_NORMAL });
    }
  }

  return {
    Socket: RelaySocket,
    close() {
      if (closed) return;
      // A closing socket removes itself from the map, which a live iteration allows.
      for (const socket of sockets.values()) socket.close();
      closed = true;
      subscription?.remove();
      subscription = undefined;
      if (opened) native().closeTransport(transportId);
    },
  };
}
