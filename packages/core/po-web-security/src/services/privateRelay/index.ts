import { Effect } from 'effect';

import {
  decodePrivateRelayFrame,
  encodePrivateRelayFrame,
  PRIVATE_RELAY_MAX_PAYLOAD_BYTES,
} from '../privateRelayFrame';
import type { PrivateRelayFrame } from '../privateRelayFrame/type';
import { createSerialQueue } from '../serialQueue';
import type {
  BodyInfo,
  Exchange,
  IncomingBody,
  PrivateRelayAddress,
  PrivateRelayChannel,
  PrivateRelayWire,
} from './type';

const MAX_METADATA = 16 * 1024;
const MAX_BODY = 128 * 1024 * 1024;
const PROTOCOL_ROUTE = '/api/remote/protocol';
const PROTOCOL_HEADER = 'x-po-relay-protocol';
const MAX_EXCHANGES = 8;
const MAX_PENDING_RECORDS = 32;
export const PRIVATE_RELAY_WIRE_BYTES = 128 * 1024 - 4;
export const PRIVATE_RELAY_HANDSHAKE_MS = 10_000;
export const PRIVATE_RELAY_CHANNEL_TAG = 'po/private-relay-channel/v1' as const;
export const relayEncoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

export function relayObject(input: Uint8Array | string, limit: number): Record<string, unknown> {
  if ((typeof input === 'string' ? input.length : input.byteLength) > limit)
    throw new Error('Private relay record too large.');
  const value: unknown = JSON.parse(typeof input === 'string' ? input : decoder.decode(input));
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid private relay record.');
  return value as Record<string, unknown>;
}

export function relayAddress(address: PrivateRelayAddress): URL {
  const url = new URL(address.origin);
  if (
    url.protocol !== 'https:' ||
    url.origin !== address.origin ||
    !/^\/api\/private-relay\/[\w-]{1,128}\/[\w.:-]{1,128}$/u.test(address.route)
  ) {
    throw new Error('Invalid private relay address.');
  }
  const endpoint = new URL(address.route, url);
  if (endpoint.pathname !== address.route) throw new Error('Invalid private relay route.');
  return endpoint;
}

function targetUrl(origin: string, target: unknown): URL {
  if (
    typeof target !== 'string' ||
    !target.startsWith('/') ||
    target.startsWith('//') ||
    // oxlint-disable-next-line no-control-regex -- Refuse URL normalization ambiguities.
    /[\\#\u0000-\u0020]/u.test(target)
  ) {
    throw new Error('Invalid private relay request target.');
  }
  const url = new URL(target, origin);
  if (url.origin !== origin || url.pathname + url.search !== target)
    throw new Error('Invalid private relay request target.');
  return url;
}

function bodyInfo(value: Record<string, unknown>): BodyInfo {
  if (
    typeof value.body !== 'boolean' ||
    !Array.isArray(value.headers) ||
    value.headers.length > 100 ||
    !value.headers.every(
      (entry: unknown) =>
        Array.isArray(entry) && entry.length === 2 && entry.every((part: unknown) => typeof part === 'string'),
    )
  ) {
    throw new Error('Invalid private relay HTTP metadata.');
  }
  const headers: [string, string][] = [];
  new Headers(value.headers).forEach((content, name) => headers.push([name, content]));
  return { headers, body: value.body };
}

function metadata(value: object): Uint8Array {
  const bytes = relayEncoder.encode(JSON.stringify(value));
  if (bytes.byteLength > MAX_METADATA) throw new Error('Private relay HTTP metadata too large.');
  return bytes;
}

const noBodyStatus = (status: number): boolean => status === 204 || status === 205 || status === 304;

/** React Native's fetch polyfill has Body readers but no streaming Response constructor. */
function relayResponse(body: ReadableStream<Uint8Array> | null, init: ResponseInit): Response {
  if (!body) return new Response(null, init);
  const response = new Response(body, init);
  if (response.body === body) return response;
  let used = false;
  const arrayBuffer = async () => {
    if (used || body.locked) throw new TypeError('The response body has already been read.');
    used = true;
    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const part = await reader.read();
        if (part.done) break;
        size += part.value.byteLength;
        chunks.push(part.value);
      }
    } finally {
      reader.releaseLock();
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return bytes.buffer;
  };
  const text = async () => new TextDecoder().decode(await arrayBuffer());
  Object.defineProperties(response, {
    body: { value: body },
    bodyUsed: { get: () => used || body.locked },
    arrayBuffer: { value: arrayBuffer },
    text: { value: text },
    json: { value: async () => JSON.parse(await text()) },
    blob: { value: async () => new Blob([await arrayBuffer()], { type: response.headers.get('content-type') ?? '' }) },
    clone: {
      value: () => {
        throw new TypeError('Cannot clone a streaming relay response on this platform.');
      },
    },
  });
  return response;
}

/** Each receiver grants at most one chunk at a time. No unread body queue exists at the relay endpoint. */
export function createPrivateRelayExchange(
  origin: string,
  channel: PrivateRelayChannel,
  wire: PrivateRelayWire,
  serve?: (request: Request) => Promise<Response>,
) {
  const incoming = createSerialQueue();
  const outgoing = createSerialQueue();
  const exchanges = new Map<number, Exchange>();
  let highestId = 0;
  let receiving = 0;
  let sending = 0;
  let closed = false;

  function finish(exchange: Exchange, error?: Error) {
    if (!exchanges.delete(exchange.id)) return;
    clearTimeout(exchange.timer);
    exchange.cleanup?.();
    if (error) exchange.request?.reject(error);
    if (error || exchange.incoming) {
      const reason = error ?? new Error('The host replied without reading the rest of the body.');
      exchange.incoming?.controller?.error(reason);
      exchange.abort.abort(reason);
    }
    void exchange.outgoing?.reader.cancel(error).catch(() => undefined);
  }

  function dispose(error = new Error('Private relay disconnected. The outcome of an in-flight write may be unknown.')) {
    closed = true;
    for (const exchange of exchanges.values()) finish(exchange, error);
  }

  function fail(error: unknown) {
    if (closed) return;
    const reason = error instanceof Error ? error : new Error('Private relay failed.');
    dispose(reason);
    wire.fail(reason);
  }

  async function send(frame: PrivateRelayFrame) {
    if (closed) return;
    if (++sending > MAX_PENDING_RECORDS) return fail(new Error('Private relay send limit exceeded.'));
    await outgoing
      .run(async () => {
        if (closed) return;
        const sealed = await channel.seal(encodePrivateRelayFrame(frame));
        if (!sealed.ok) throw new Error('Private relay could not encrypt a frame.');
        if (!closed) wire.send(relayEncoder.encode(JSON.stringify(sealed.envelope)));
      })
      .catch(fail)
      .finally(() => {
        sending -= 1;
      });
  }

  function cancel(exchange: Exchange, reason: Error) {
    if (!exchanges.has(exchange.id)) return;
    // A closure is explicit, never a retry of an incomplete request.
    void send({ kind: 'cancel', exchangeId: exchange.id, sequence: 0 });
    finish(exchange, reason);
  }

  function touch(exchange: Exchange) {
    clearTimeout(exchange.timer);
    // An admitted live link is normally idle between turns. Its owner still enforces device expiry.
    if (!exchange.live)
      exchange.timer = setTimeout(() => cancel(exchange, new Error('Private relay request timed out.')), 60_000);
  }

  function receiveBody(exchange: Exchange): ReadableStream<Uint8Array> {
    const body = { expected: 1, granted: false, size: 0 } as IncomingBody;
    body.stream = new ReadableStream<Uint8Array>(
      {
        start(controller) {
          body.controller = controller;
        },
        pull() {
          if (!exchanges.has(exchange.id) || body.granted) return;
          body.granted = true;
          touch(exchange);
          return send({ kind: 'credit', exchangeId: exchange.id, sequence: body.expected });
        },
        cancel() {
          if (!serve) cancel(exchange, new Error('Private relay response cancelled.'));
          // A handler can intentionally leave an upload unread and return a refusal.
          else body.controller = undefined;
        },
      },
      { highWaterMark: 0 },
    );
    exchange.incoming = body;
    return body.stream;
  }

  function offerBody(exchange: Exchange, stream: ReadableStream<Uint8Array> | null) {
    if (stream) exchange.outgoing = { reader: stream.getReader(), sequence: 1, busy: false, size: 0 };
  }

  async function sendChunk(exchange: Exchange, sequence: number) {
    const body = exchange.outgoing;
    if (!body || body.busy || body.sequence !== sequence) return fail(new Error('Unexpected private relay credit.'));
    body.busy = true;
    try {
      while (!body.remaining?.byteLength) {
        const part = await body.reader.read();
        if (!exchanges.has(exchange.id)) return;
        if (part.done) {
          exchange.outgoing = undefined;
          body.reader.releaseLock();
          await send({ kind: 'end', exchangeId: exchange.id, sequence });
          if (serve) finish(exchange);
          return;
        }
        body.size += part.value.byteLength;
        if (body.size > MAX_BODY) throw new Error('Private relay body exceeds its size limit.');
        body.remaining = part.value;
      }
      const payload = body.remaining.subarray(0, PRIVATE_RELAY_MAX_PAYLOAD_BYTES);
      body.remaining = body.remaining.subarray(payload.byteLength);
      body.sequence += 1;
      body.busy = false;
      await send({ kind: 'chunk', exchangeId: exchange.id, sequence, payload });
    } catch {
      cancel(exchange, new Error('Private relay body could not be sent.'));
    }
  }

  async function answer(exchange: Exchange, request: Request) {
    try {
      const response = await serve!(request);
      if (!exchanges.has(exchange.id)) {
        await response.body?.cancel();
        return;
      }
      const body = request.method === 'HEAD' ? null : response.body;
      if (request.method === 'HEAD') void response.body?.cancel().catch(() => undefined);
      const payload = metadata({ status: response.status, body: body !== null, headers: [...response.headers] });
      exchange.live =
        exchange.protocol && !!body && response.status === 200 && response.headers.get(PROTOCOL_HEADER) === '1';
      touch(exchange);
      offerBody(exchange, body);
      await send({ kind: 'reply', exchangeId: exchange.id, sequence: 0, payload });
      if (!body) finish(exchange);
    } catch {
      cancel(exchange, new Error('The host could not complete the relay request.'));
    }
  }

  function dispatch(frame: PrivateRelayFrame) {
    if (frame.kind === 'request') {
      if (!serve || frame.exchangeId <= highestId || exchanges.size >= MAX_EXCHANGES)
        throw new Error('Unexpected private relay request.');
      const value = relayObject(frame.payload, MAX_METADATA);
      const info = bodyInfo(value);
      const method = value.method;
      if (
        typeof method !== 'string' ||
        !/^(?:GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)$/u.test(method) ||
        (info.body && (method === 'GET' || method === 'HEAD'))
      )
        throw new Error('Invalid private relay HTTP method.');
      const target = targetUrl(origin, value.target);
      highestId = frame.exchangeId;
      const exchange: Exchange = {
        id: frame.exchangeId,
        abort: new AbortController(),
        protocol: method === 'POST' && value.target === PROTOCOL_ROUTE,
      };
      exchanges.set(exchange.id, exchange);
      touch(exchange);
      const requestInit: RequestInit & { duplex: 'half' } = {
        method,
        headers: info.headers,
        body: info.body ? receiveBody(exchange) : null,
        duplex: 'half',
        redirect: 'error',
        signal: exchange.abort.signal,
      };
      const request = new Request(target, requestInit);
      void answer(exchange, request);
      return;
    }
    const exchange = exchanges.get(frame.exchangeId);
    if (!exchange) {
      // A cancel can cross a reply or a granted chunk already on the wire. Never recreate that exchange.
      if (frame.exchangeId <= highestId) return;
      throw new Error('Unknown private relay exchange.');
    }
    touch(exchange);
    if (frame.kind === 'cancel') {
      finish(exchange, new Error('Private relay request ended before completion.'));
    } else if (frame.kind === 'credit') {
      void sendChunk(exchange, frame.sequence);
    } else if (frame.kind === 'reply') {
      if (!exchange.request || exchange.replied) throw new Error('Unexpected private relay reply.');
      const value = relayObject(frame.payload, MAX_METADATA);
      const info = bodyInfo(value);
      const status = value.status;
      if (
        typeof status !== 'number' ||
        !Number.isInteger(status) ||
        status < 200 ||
        status > 599 ||
        (info.body && (noBodyStatus(status) || exchange.request.method === 'HEAD'))
      )
        throw new Error('Invalid private relay HTTP status.');
      exchange.replied = true;
      exchange.live =
        exchange.protocol && info.body && status === 200 && new Headers(info.headers).get(PROTOCOL_HEADER) === '1';
      touch(exchange);
      exchange.request.resolve(
        relayResponse(info.body ? receiveBody(exchange) : null, { status, headers: info.headers }),
      );
      if (!info.body) finish(exchange);
    } else {
      const body = exchange.incoming;
      if (!body || !body.granted || frame.sequence !== body.expected) throw new Error('Invalid relay body sequence.');
      body.granted = false;
      body.expected += 1;
      if (frame.kind === 'chunk') {
        body.size += frame.payload.byteLength;
        if (body.size > MAX_BODY) throw new Error('Private relay body exceeds its size limit.');
        body.controller?.enqueue(frame.payload);
      } else {
        body.controller?.close();
        exchange.incoming = undefined;
        if (!serve) finish(exchange);
      }
    }
  }

  return {
    receive(bytes: Uint8Array) {
      if (closed) return;
      if (bytes.byteLength > PRIVATE_RELAY_WIRE_BYTES || ++receiving > MAX_PENDING_RECORDS) {
        fail(new Error('Private relay receive limit exceeded.'));
        return;
      }
      void incoming
        .run(async () => {
          if (closed) return;
          const opened = await channel.open(relayObject(bytes, PRIVATE_RELAY_WIRE_BYTES));
          if (closed) return;
          const frame = opened.ok ? decodePrivateRelayFrame(opened.plaintext) : undefined;
          if (!frame) throw new Error('Private relay frame authentication failed.');
          dispatch(frame);
        })
        .catch(fail)
        .finally(() => {
          receiving -= 1;
        });
    },
    async fetch(request: Request, bodyOverride?: ReadableStream<Uint8Array>): Promise<Response> {
      request.signal?.throwIfAborted();
      if (closed || serve || exchanges.size >= MAX_EXCHANGES || highestId >= 0xffff_ffff) {
        throw new Error('Private relay transport is unavailable or busy.');
      }
      const url = new URL(request.url);
      if (url.origin !== origin || url.hash || url.username || url.password)
        throw new Error('Private relay request is not for this host.');
      const target = url.pathname + url.search;
      targetUrl(origin, target);
      const headers: [string, string][] = [];
      request.headers.forEach((value, name) => headers.push([name, value]));
      const body = bodyOverride ?? request.body ?? null;
      const payload = metadata({ method: request.method, target, headers, body: !!body });
      return await Effect.runPromise(
        Effect.callback<Response, unknown>((resume) => {
          const exchange: Exchange = {
            id: ++highestId,
            abort: new AbortController(),
            protocol: request.method === 'POST' && target === PROTOCOL_ROUTE,
            request: {
              method: request.method,
              resolve: (response) => resume(Effect.succeed(response)),
              reject: (error) => resume(Effect.fail(error)),
            },
          };
          offerBody(exchange, body);
          const abort = () =>
            cancel(
              exchange,
              new Error('Private relay request aborted. The outcome of an in-flight write may be unknown.'),
            );
          request.signal?.addEventListener('abort', abort, { once: true });
          exchange.cleanup = () => request.signal?.removeEventListener('abort', abort);
          exchanges.set(exchange.id, exchange);
          touch(exchange);
          void send({ kind: 'request', exchangeId: exchange.id, sequence: 0, payload });
          return Effect.sync(abort);
        }),
      );
    },
    dispose,
  };
}
