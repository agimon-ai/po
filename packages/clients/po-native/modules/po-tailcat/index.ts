import { TAILCAT_ORIGIN } from '@agimon-ai/po-remote/remoteContract';
import { Data, Effect } from 'effect';
import { requireNativeModule } from 'expo-modules-core';
import { fromByteArray, toByteArray } from 'react-native-quick-base64';

import { readTransportProgress } from '../../src/adapters/remoteHttp';
import type { NativeSocket, NativeSocketConstructor } from '../../src/adapters/remoteSocket';
import { nativeLogger } from '../../src/services/nativeLogger';

/** The secret `tc...` address, in the shape the host's redaction matches. */
export const TAILCAT_ADDRESS = /^tc[A-Za-z0-9_-]{20,512}$/u;
const NODE_KEY = /^nodekey:[0-9a-f]{64}$/u;
const PRIVATE_KEY = /^privkey:[0-9a-f]{64}$/u;
const MAX_BODY_BYTES = 8 * 1024 * 1024;
const MAX_QUEUED_BYTES = 2 * MAX_BODY_BYTES;
const MAX_HEAD_BYTES = 16 * 1024;
const MAX_HEADERS = 128;
const REQUEST_DEADLINE_MS = 120_000;
const SOCKET_PATH = '/api/ws';
const WEBSOCKET_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']);
/** This client writes these itself. A caller naming one is refused rather than silently dropped. */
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
// oxlint-disable-next-line no-control-regex -- Header values must not smuggle a line break into the request.
const UNSAFE_HEADER_VALUE = /[\r\n\u0000]/u;
const CRLF = new Uint8Array([13, 10]);
const HEAD_END = new Uint8Array([13, 10, 13, 10]);
const OPCODE = { continuation: 0, text: 1, binary: 2, close: 8, ping: 9, pong: 10 } as const;
const CLOSE_NORMAL = 1000;

class TailcatEffectError extends Data.TaggedError('TailcatEffectError')<{
  readonly cause: unknown;
}> {}

const runTailcatEffect = <T>(effect: Effect.Effect<T, TailcatEffectError>): Promise<T> =>
  Effect.runPromise(effect).catch((error: unknown) => {
    if (error instanceof TailcatEffectError) throw error.cause;
    throw error;
  });

/** One TCP stream to the host's single Tailcat port. `read` resolves null once the host stops sending. */
export interface TailcatStream {
  read(): Promise<Uint8Array | null>;
  write(bytes: Uint8Array): Promise<void>;
  close(): void;
}

export interface TailcatDialer {
  dial(): Promise<TailcatStream>;
  close(): void;
}

export interface TailcatTransport {
  fetch: typeof fetch;
  Socket: NativeSocketConstructor;
  /** Closes every stream and the native client. The transport is unusable afterwards. */
  close(): void;
}

interface NativeTailcat {
  generateIdentity(): Promise<string>;
  openClient(clientId: string, address: string, identity: string): Promise<void>;
  closeClient(clientId: string): Promise<void>;
  dial(clientId: string, connectionId: string): Promise<void>;
  read(connectionId: string): Promise<string | null>;
  write(connectionId: string, base64: string): Promise<void>;
  closeConnection(connectionId: string): Promise<void>;
}

let loaded: NativeTailcat | undefined;
/** Resolved on first use, so hosts without the native module (story renderers, Android) can import screens. */
const native = (): NativeTailcat => (loaded ??= requireNativeModule<NativeTailcat>('PoTailcat'));

function randomId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** The `nodekey:` a Tailcat key bundle presents, which the host allowlists. Throws on anything else. */
export function tailcatNodeKey(identity: string): string {
  const parsed: unknown = JSON.parse(identity);
  const key = typeof parsed === 'object' && parsed !== null && 'public_key' in parsed ? parsed.public_key : undefined;
  if (typeof key !== 'string' || !NODE_KEY.test(key)) throw new Error('Expected a Tailcat key bundle.');
  return key;
}

/** A key bundle in the C API shape. TailcatKit still checks that the halves match when it loads one. */
export function validTailcatIdentity(identity: string): boolean {
  try {
    const parsed: unknown = JSON.parse(identity);
    return (
      typeof parsed === 'object' &&
      parsed !== null &&
      'private_key' in parsed &&
      typeof parsed.private_key === 'string' &&
      PRIVATE_KEY.test(parsed.private_key) &&
      tailcatNodeKey(identity) !== ''
    );
  } catch {
    // Not JSON, or no node key: either way not a key bundle.
    return false;
  }
}

/** A fresh device key bundle. Its private half never leaves the phone's keychain. */
export async function generateTailcatIdentity(): Promise<{ identity: string; nodeKey: string }> {
  const identity = await native().generateIdentity();
  return { identity, nodeKey: tailcatNodeKey(identity) };
}

/** The native client: opened on the first dial, closed with every connection it owns. */
export function nativeTailcatDialer(address: string, identity: string): TailcatDialer {
  const clientId = randomId();
  let opened: Promise<void> | undefined;
  return {
    async dial() {
      opened ??= native().openClient(clientId, address, identity);
      await opened;
      const id = randomId();
      await native().dial(clientId, id);
      return {
        read: async () => {
          const chunk = await native().read(id);
          return chunk === null ? null : toByteArray(chunk);
        },
        write: (bytes) => native().write(id, fromByteArray(bytes)),
        close: () =>
          void native()
            .closeConnection(id)
            // The error name only: a native message may name the secret address.
            .catch((error: unknown) => nativeLogger.warn('Tailcat connection close failed:', errorName(error))),
      };
    },
    close() {
      void opened
        ?.then(() => native().closeClient(clientId))
        .catch((error: unknown) => nativeLogger.warn('Tailcat client close failed:', errorName(error)));
    },
  };
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'unknown';
}

/** Bytes read from one stream, kept in one growing buffer so large bodies are not copied per chunk. */
class StreamReader {
  private bytes = new Uint8Array(4096);
  private start = 0;
  private end = 0;
  private ended = false;
  onChunk?: () => void;

  constructor(private readonly stream: TailcatStream) {}

  get buffered(): number {
    return this.end - this.start;
  }

  private async fill(): Promise<boolean> {
    if (this.ended) return false;
    const chunk = await this.stream.read();
    if (chunk === null) {
      this.ended = true;
      return false;
    }
    if (this.end + chunk.byteLength > this.bytes.byteLength) {
      const grown = new Uint8Array(Math.max(this.bytes.byteLength * 2, this.buffered + chunk.byteLength));
      grown.set(this.bytes.subarray(this.start, this.end));
      this.end -= this.start;
      this.start = 0;
      this.bytes = grown;
    }
    this.bytes.set(chunk, this.end);
    this.end += chunk.byteLength;
    if (chunk.byteLength > 0) this.onChunk?.();
    return true;
  }

  private take(count: number): Uint8Array {
    const taken = this.bytes.slice(this.start, this.start + count);
    this.start += count;
    return taken;
  }

  private indexOf(marker: Uint8Array): number {
    outer: for (let index = this.start; index + marker.byteLength <= this.end; index++) {
      for (let offset = 0; offset < marker.byteLength; offset++)
        if (this.bytes[index + offset] !== marker[offset]) continue outer;
      return index - this.start;
    }
    return -1;
  }

  /** Bytes up to `marker`, which is consumed and not returned. */
  async until(marker: Uint8Array, limit: number): Promise<Uint8Array> {
    for (;;) {
      const found = this.indexOf(marker);
      if (found >= 0) {
        const taken = this.take(found);
        this.start += marker.byteLength;
        return taken;
      }
      if (this.buffered > limit) throw new Error('The Tailcat host sent an oversized header.');
      if (!(await this.fill())) throw new Error('The Tailcat host closed the connection early.');
    }
  }

  async exactly(count: number): Promise<Uint8Array> {
    while (this.buffered < count)
      if (!(await this.fill())) throw new Error('The Tailcat host closed the connection early.');
    return this.take(count);
  }

  async rest(limit: number): Promise<Uint8Array> {
    while (await this.fill()) if (this.buffered > limit) throw new Error('The Tailcat response is too large.');
    return this.take(this.buffered);
  }

  /** True once the host has ended the stream and nothing is left to read. */
  async atEnd(): Promise<boolean> {
    return this.buffered === 0 && !(await this.fill());
  }
}

function latin1(bytes: Uint8Array): string {
  let text = '';
  for (const byte of bytes) text += String.fromCharCode(byte);
  return text;
}

function ascii(text: string): Uint8Array {
  const bytes = new Uint8Array(text.length);
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code > 0x7f) throw new Error('Request headers must be ASCII.');
    bytes[index] = code;
  }
  return bytes;
}

/** The caller's abort reason as an Error; a non-Error reason rides along as the cause. */
function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new Error('The request was aborted.', { cause: signal.reason });
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const joined = new Uint8Array(parts.reduce((total, part) => total + part.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    joined.set(part, offset);
    offset += part.byteLength;
  }
  return joined;
}

/** A status line and headers, each checked before anything reaches a caller. */
async function readHead(reader: StreamReader): Promise<{ status: number; headers: Headers }> {
  const lines = latin1(await reader.until(HEAD_END, MAX_HEAD_BYTES)).split('\r\n');
  const status = /^HTTP\/1\.[01] ([1-5]\d\d)(?: [^\r\n]*)?$/u.exec(lines.shift() ?? '');
  if (!status) throw new Error('The Tailcat host sent an invalid response.');
  if (lines.length > MAX_HEADERS) throw new Error('The Tailcat host sent too many headers.');
  const headers = new Headers();
  for (const line of lines) {
    // oxlint-disable-next-line no-control-regex -- A header value must not carry a NUL through to the caller.
    const field = /^([!#$%&'*+.^_`|~0-9A-Za-z-]+):[ \t]*([^\r\n\u0000]*?)[ \t]*$/u.exec(line);
    if (!field) throw new Error('The Tailcat host sent an invalid header.');
    headers.append(field[1]!, field[2]!);
  }
  return { status: Number(status[1]), headers };
}

async function readChunked(reader: StreamReader): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const size = /^([0-9A-Fa-f]{1,8})(?:;[^\r\n]*)?$/u.exec(latin1(await reader.until(CRLF, MAX_HEAD_BYTES)));
    if (!size) throw new Error('The Tailcat host sent an invalid chunk.');
    const length = Number.parseInt(size[1]!, 16);
    if (length === 0) break;
    total += length;
    if (total > MAX_BODY_BYTES) throw new Error('The Tailcat response is too large.');
    parts.push(await reader.exactly(length));
    if ((await reader.exactly(2)).some((byte, index) => byte !== CRLF[index]))
      throw new Error('The Tailcat host sent an invalid chunk.');
  }
  // Trailers are read and dropped.
  while ((await reader.until(CRLF, MAX_HEAD_BYTES)).byteLength > 0);
  return concat(...parts);
}

async function readBody(reader: StreamReader, headers: Headers): Promise<Uint8Array> {
  const encoding = headers.get('transfer-encoding');
  if (encoding !== null) {
    if (encoding.trim().toLowerCase() !== 'chunked') throw new Error('Unsupported Tailcat transfer encoding.');
    return readChunked(reader);
  }
  const length = headers.get('content-length');
  if (length === null) return reader.rest(MAX_BODY_BYTES);
  if (!/^\d{1,10}$/u.test(length)) throw new Error('The Tailcat host sent an invalid content length.');
  if (Number(length) > MAX_BODY_BYTES) throw new Error('The Tailcat response is too large.');
  return reader.exactly(Number(length));
}

function bodyBytes(body: unknown): Uint8Array | undefined {
  if (body === undefined || body === null) return undefined;
  if (typeof body === 'string') return new TextEncoder().encode(body);
  if (body instanceof Uint8Array) return body;
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  throw new Error('Unsupported request body.');
}

/** `connection` is `close` for one request per stream, `Upgrade` for the socket handshake Node only upgrades on. */
function requestHead(
  method: string,
  target: string,
  headers: string[][],
  connection: 'close' | 'Upgrade' = 'close',
): Uint8Array {
  const host = new URL(TAILCAT_ORIGIN).host;
  const lines = [`${method} ${target} HTTP/1.1`, `Host: ${host}`, `Connection: ${connection}`];
  for (const [name, value] of headers) {
    if (UNSAFE_HEADER_VALUE.test(value!)) throw new Error(`The ${name} header has an invalid value.`);
    lines.push(`${name}: ${value}`);
  }
  return ascii(`${lines.join('\r\n')}\r\n\r\n`);
}

/**
 * HTTP and WebSocket to one paired computer over Tailcat. The stream is WireGuard-encrypted to the host's
 * Tailcat key, and the host admits only allowlisted device keys, so the requests are plain HTTP/1.1 on it.
 * Every request names the reserved `https://tailcat.invalid` origin the device signs; the secret address
 * only picks the host. Redirects are never followed. Nothing is stored: no cookie jar, cache or credentials.
 */
export function createTailcatTransport(dialer: TailcatDialer): TailcatTransport {
  const root = new URL(TAILCAT_ORIGIN);
  const streams = new Set<TailcatStream>();
  const sockets = new Set<TailcatSocket>();
  let closed = false;

  const open = async (): Promise<TailcatStream> => {
    if (closed) throw new Error('The Tailcat transport is closed.');
    const stream = await dialer.dial();
    if (closed) {
      stream.close();
      throw new Error('The Tailcat transport is closed.');
    }
    streams.add(stream);
    return stream;
  };
  const release = (stream: TailcatStream | undefined): void => {
    if (!stream) return;
    streams.delete(stream);
    stream.close();
  };

  const tailcatFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const target = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (target.origin !== root.origin || target.username || target.password || target.hash)
      throw new Error('This Tailcat transport only reaches its paired host.');
    if (init?.redirect !== undefined && init.redirect !== 'error' && init.redirect !== 'manual')
      throw new Error('This Tailcat transport refuses redirects.');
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
    if (bytes || (method !== 'GET' && method !== 'HEAD'))
      headers.push(['Content-Length', String(bytes?.byteLength ?? 0)]);
    const head = requestHead(method, `${target.pathname}${target.search}`, headers);
    const signal = init?.signal ?? undefined;
    const progress = readTransportProgress(init);
    if (signal?.aborted) throw abortError(signal);
    let stream: TailcatStream | undefined;
    const stopped = Effect.callback<never, TailcatEffectError>((resume) => {
      const timer = setTimeout(() => {
        release(stream);
        resume(Effect.fail(new TailcatEffectError({ cause: new Error('The Tailcat request timed out.') })));
      }, REQUEST_DEADLINE_MS);
      if (!signal) {
        return Effect.sync(() => {
          clearTimeout(timer);
        });
      }
      const onAbort = () => {
        release(stream);
        resume(Effect.fail(new TailcatEffectError({ cause: abortError(signal) })));
      };
      if (signal.aborted) {
        onAbort();
        return Effect.sync(() => {
          clearTimeout(timer);
        });
      }
      signal.addEventListener('abort', onAbort, { once: true });
      return Effect.sync(() => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
      });
    });
    const exchange = async (): Promise<Response> => {
      stream = await open();
      if (signal?.aborted) throw abortError(signal);
      await stream.write(bytes ? concat(head, bytes) : head);
      const reader = new StreamReader(stream);
      const response = await readHead(reader);
      if (response.status < 200) throw new Error('The Tailcat host sent an invalid response.');
      progress?.onHeaders?.();
      if (reader.buffered > 0) progress?.onBodyProgress?.();
      reader.onChunk = progress?.onBodyProgress;
      const empty = NO_BODY_STATUSES.has(response.status) || method === 'HEAD';
      const body = empty ? null : await readBody(reader, response.headers);
      response.headers.delete('transfer-encoding');
      response.headers.delete('connection');
      // Copied into its own ArrayBuffer, which is what a Response body is typed to take.
      return new Response(body === null ? null : new Uint8Array(body), {
        status: response.status,
        headers: response.headers,
      });
    };
    try {
      return await runTailcatEffect(
        Effect.tryPromise({
          try: exchange,
          catch: (cause) => new TailcatEffectError({ cause }),
        }).pipe(Effect.raceFirst(stopped)),
      );
    } catch (error) {
      // A caller's own abort is theirs to see.
      if (signal?.aborted) throw abortError(signal);
      throw error instanceof Error ? error : new Error('The Tailcat request failed.', { cause: error });
    } finally {
      release(stream);
    }
  };

  class TailcatSocket implements NativeSocket {
    binaryType = 'arraybuffer';
    bufferedAmount = 0;
    onopen: (() => void) | null = null;
    onmessage: ((event: { data: unknown }) => void) | null = null;
    onclose: (() => void) | null = null;
    onerror: ((event?: { message?: string }) => void) | null = null;
    private state: 'connecting' | 'open' | 'closed' = 'connecting';
    private stream: TailcatStream | undefined;
    private writes: Promise<void> = Promise.resolve();

    constructor(url: string, protocols: string[] | null, options: { headers: Record<string, string> }) {
      const target = new URL(url);
      if (target.protocol !== 'wss:' || target.origin.replace('wss:', 'https:') !== root.origin)
        throw new Error('This Tailcat transport only reaches its paired host.');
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
      sockets.add(this);
      void this.run(headers).catch((error: unknown) =>
        this.fail(error instanceof Error ? error.message : 'The Tailcat socket failed.'),
      );
    }

    private async run(headers: string[][]): Promise<void> {
      const key = fromByteArray(crypto.getRandomValues(new Uint8Array(16)));
      const expected = fromByteArray(
        new Uint8Array(await crypto.subtle.digest('SHA-1', new TextEncoder().encode(`${key}${WEBSOCKET_GUID}`))),
      );
      const stream = await open();
      if (this.state === 'closed') return release(stream);
      this.stream = stream;
      await stream.write(
        requestHead(
          'GET',
          SOCKET_PATH,
          [['Upgrade', 'websocket'], ['Sec-WebSocket-Key', key], ['Sec-WebSocket-Version', '13'], ...headers],
          'Upgrade',
        ),
      );
      const reader = new StreamReader(stream);
      const { status, headers: response } = await readHead(reader);
      if (
        status !== 101 ||
        response.get('upgrade')?.toLowerCase() !== 'websocket' ||
        !(response.get('connection') ?? '')
          .toLowerCase()
          .split(/\s*,\s*/u)
          .includes('upgrade') ||
        response.get('sec-websocket-accept') !== expected
      )
        throw new Error(`The Tailcat host refused the socket (${status}).`);
      // close() may have run during the handshake; only a still-connecting socket opens.
      if (this.state !== 'connecting') return;
      this.state = 'open';
      this.onopen?.();
      await this.receive(reader);
    }

    private async receive(reader: StreamReader): Promise<void> {
      let message: { opcode: number; parts: Uint8Array[]; size: number } | undefined;
      while (this.state === 'open') {
        if (await reader.atEnd()) return this.finish();
        const [first, second] = await reader.exactly(2);
        const fin = (first! & 0x80) !== 0;
        const opcode = first! & 0x0f;
        if ((first! & 0x70) !== 0 || (second! & 0x80) !== 0)
          throw new Error('The Tailcat host sent an invalid socket frame.');
        let length = second! & 0x7f;
        if (length === 126) {
          const bytes = await reader.exactly(2);
          length = (bytes[0]! << 8) | bytes[1]!;
        } else if (length === 127) {
          const bytes = await reader.exactly(8);
          if (bytes.subarray(0, 4).some((byte) => byte !== 0))
            throw new Error('The Tailcat socket frame is too large.');
          length = new DataView(bytes.buffer, bytes.byteOffset + 4, 4).getUint32(0);
        }
        if (length > MAX_BODY_BYTES) throw new Error('The Tailcat socket frame is too large.');
        const payload = await reader.exactly(length);
        if (opcode >= OPCODE.close) {
          if (!fin || length > 125) throw new Error('The Tailcat host sent an invalid control frame.');
          if (opcode === OPCODE.close) {
            this.queue(OPCODE.close, payload.subarray(0, 2));
            await this.writes;
            return this.finish();
          }
          if (opcode === OPCODE.ping) this.queue(OPCODE.pong, payload);
          else if (opcode !== OPCODE.pong) throw new Error('The Tailcat host sent an unknown control frame.');
          continue;
        }
        if (opcode === OPCODE.continuation ? !message : message || (opcode !== OPCODE.text && opcode !== OPCODE.binary))
          throw new Error('The Tailcat host sent an invalid socket frame.');
        message ??= { opcode, parts: [], size: 0 };
        message.size += length;
        if (message.size > MAX_BODY_BYTES) throw new Error('The Tailcat socket message is too large.');
        message.parts.push(payload);
        if (!fin) continue;
        const data = concat(...message.parts);
        const text = message.opcode === OPCODE.text;
        message = undefined;
        this.onmessage?.({ data: text ? new TextDecoder('utf-8', { fatal: true }).decode(data) : data.buffer });
      }
    }

    /** One write at a time, so frames reach the host in the order they were sealed. */
    private queue(opcode: number, payload: Uint8Array): void {
      const mask = crypto.getRandomValues(new Uint8Array(4));
      const length = payload.byteLength;
      const head =
        length < 126
          ? new Uint8Array([0x80 | opcode, 0x80 | length])
          : length < 0x10000
            ? new Uint8Array([0x80 | opcode, 0x80 | 126, length >> 8, length & 0xff])
            : new Uint8Array([
                0x80 | opcode,
                0x80 | 127,
                0,
                0,
                0,
                0,
                length >>> 24,
                (length >> 16) & 0xff,
                (length >> 8) & 0xff,
                length & 0xff,
              ]);
      const masked = payload.map((byte, index) => byte ^ mask[index % 4]!);
      const frame = concat(head, mask, masked);
      this.bufferedAmount += length;
      this.writes = this.writes.then(async () => {
        try {
          // A frame still queued when the socket ends is dropped, never sent late.
          if (this.stream && (this.state === 'open' || opcode === OPCODE.close)) await this.stream.write(frame);
        } catch (error) {
          this.fail(error instanceof Error ? error.message : 'The Tailcat socket failed.');
        } finally {
          this.bufferedAmount -= length;
        }
      });
    }

    send(data: ArrayBuffer): void {
      if (this.state !== 'open') throw new Error('The Tailcat socket is not open.');
      const bytes = new Uint8Array(data);
      if (bytes.byteLength > MAX_BODY_BYTES || this.bufferedAmount + bytes.byteLength > MAX_QUEUED_BYTES) {
        this.fail('The Tailcat socket send queue is full.');
        return;
      }
      this.queue(OPCODE.binary, bytes);
    }

    close(): void {
      if (this.state === 'closed') return;
      if (this.state === 'open') {
        const code = new Uint8Array([CLOSE_NORMAL >> 8, CLOSE_NORMAL & 0xff]);
        this.queue(OPCODE.close, code);
      }
      const stream = this.stream;
      this.state = 'closed';
      sockets.delete(this);
      void this.writes.then(() => release(stream));
      this.onclose?.();
    }

    private fail(message: string): void {
      if (this.state === 'closed') return;
      this.state = 'closed';
      sockets.delete(this);
      release(this.stream);
      this.onerror?.({ message });
      this.onclose?.();
    }

    private finish(): void {
      if (this.state === 'closed') return;
      this.state = 'closed';
      sockets.delete(this);
      release(this.stream);
      this.onclose?.();
    }
  }

  return {
    fetch: tailcatFetch as typeof fetch,
    Socket: TailcatSocket as unknown as NativeSocketConstructor,
    close() {
      if (closed) return;
      closed = true;
      // A closing socket removes itself from the set, which a live iteration allows.
      for (const socket of sockets) socket.close();
      for (const stream of streams) release(stream);
      dialer.close();
    },
  };
}
