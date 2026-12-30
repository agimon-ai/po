import { Effect } from 'effect';

import {
  DEFAULT_REPLAY_WINDOW,
  describeSealedFailure,
  normalizeReplayWindow,
  type SealedChannelOptions,
  type SealedFailure,
} from '../../types/sealedChannel';
import { connectSealedChannel, type SealedChannel } from '../browserSealedChannel';
import { clientMetadata } from '../clientIdentity';
import { createSerialQueue } from '../serialQueue';

const resolveFetch = (
  input: Parameters<typeof globalThis.fetch>[0],
  init?: RequestInit,
  fetcher: typeof globalThis.fetch = globalThis.fetch,
) => fetcher(input, init);

// This package also typechecks without DOM libraries for its native consumers.
declare const location: { origin: string };

/** Only same-origin Po API calls are eligible. Assets and arbitrary fetch targets stay untouched. */
export function poRequestInit(input: string, init?: RequestInit): RequestInit | undefined {
  // oxlint-disable-next-line no-control-regex -- Reject URL normalization ambiguities at admission.
  if (/[\\\\\u0000-\u0020]/u.test(input) || input.startsWith('//')) return init;
  const pageLocation = typeof location === 'undefined' ? undefined : location;
  const origin = pageLocation?.origin ?? 'https://po.invalid';
  if (!pageLocation && !input.startsWith('/')) return init;
  const url = new URL(input, origin);
  if (url.origin !== origin || url.username || url.password) return init;
  if (!/^\/(?:api(?:\/|$)|hosts\/[^/]+\/api(?:\/|$))/u.test(url.pathname)) return init;
  if (/\/api\/web-plugins(?:\/|$)/u.test(url.pathname) || url.pathname.endsWith('/api/remote/request')) return init;
  const metadata = clientMetadata();
  if (!metadata) return init;
  const headers = new Headers(init?.headers);
  headers.set('x-po-client-metadata', metadata);
  return { ...init, headers, redirect: 'error' };
}

/**
 * The one object the cockpit and every plugin use to talk over a sealed tunnel.
 *
 * Two things make this worth having rather than each caller reaching for the
 * channel directly. First, ordering: sealing advances a nonce counter and
 * opening enforces that it strictly increases, so both directions are pushed
 * through a serial queue and overlapping calls can never reorder into a
 * self-inflicted replay. Second, reach: a plugin that calls `fetch` itself
 * sends plaintext to whoever is relaying the tunnel, and the host cannot stop
 * it. Giving every caller one obvious helper is the only enforcement available.
 *
 * When no channel is established every method is a pass-through, so the same
 * code runs unchanged on the loopback listener where there is nothing to seal.
 */

const JSON_CONTENT_TYPE = 'application/json';
const FETCH_TIMEOUT_MS = 30_000;

export interface SealedTransport {
  /** False on loopback and before the handshake completes, where everything passes through. */
  active(): boolean;
  sealText(text: string): Promise<string>;
  /** Undefined when the message could not be opened; `lastFailure` says why. */
  openText(text: string): Promise<string | undefined>;
  sealBinary(bytes: Uint8Array): Promise<Uint8Array>;
  openBinary(bytes: Uint8Array): Promise<Uint8Array | undefined>;
  /** Drop-in for `fetch`, relaying the complete request through the sealed channel when configured. */
  fetch(input: string, init?: RequestInit): Promise<Response>;
  lastFailure(): string | undefined;
  /** Number of recent counters accepted out of order. Defaults to 1 (strictly monotonic). */
  replayWindow?(): number;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

interface SealedHttpRequest {
  v: 1;
  method: string;
  target: string;
  headers: Array<[string, string]>;
  body?: string;
}

interface SealedHttpResponse {
  v: 1;
  status: number;
  headers: Array<[string, string]>;
  body: string;
}

function encodeBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function decodeBase64(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

async function bodyBytes(body: RequestInit['body']): Promise<Uint8Array | undefined> {
  if (body === undefined || body === null) return undefined;
  if (typeof body === 'string') return encoder.encode(body);
  if (body instanceof URLSearchParams) return encoder.encode(body.toString());
  if (body instanceof Blob) return new Uint8Array(await body.arrayBuffer());
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  if (ArrayBuffer.isView(body)) return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  throw new Error('The sealed HTTP transport does not support this request body type.');
}

function requestTarget(input: string): string {
  if (!input.startsWith('/') || input.startsWith('//') || input.includes('\\'))
    throw new Error('A sealed HTTP request must use a root-relative URL.');
  return input;
}

function isSealedHttpResponse(value: unknown): value is SealedHttpResponse {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Partial<SealedHttpResponse>;
  return (
    candidate.v === 1 &&
    typeof candidate.status === 'number' &&
    Array.isArray(candidate.headers) &&
    candidate.headers.every(
      (header) => Array.isArray(header) && header.length === 2 && header.every((part) => typeof part === 'string'),
    ) &&
    typeof candidate.body === 'string'
  );
}
export function createSealedTransport(options?: SealedChannelOptions): SealedTransport & {
  /** Completes the handshake against the host key from the QR. */
  connect: (hostPublicKey: string) => Promise<string | undefined>;
  /** Drops the channel, so everything falls back to pass-through. */
  reset: () => void;
  /** Selects the same-origin endpoint that carries sealed HTTP exchanges. */
  relayRequestsThrough: (path: string) => void;
  onAuthorizationFailure: (listener: () => void) => void;
  invalidate: () => void;
} {
  const replayWindowSize = normalizeReplayWindow(options?.replayWindow ?? DEFAULT_REPLAY_WINDOW);
  const strictOrdering = replayWindowSize === DEFAULT_REPLAY_WINDOW;
  let channel: SealedChannel | undefined;
  let failure: string | undefined;
  let authorizationFailure: (() => void) | undefined;
  let unauthorized = false;
  const outbound = createSerialQueue();
  const inbound = createSerialQueue();
  const exchange = createSerialQueue();
  let relayPath: string | undefined;
  const note = (reason: SealedFailure): undefined => {
    // A decryption failure otherwise shows up as a blank page with no cause, so
    // every one of them names itself.
    failure = describeSealedFailure(reason);
    return undefined;
  };

  const sealBytes = async (bytes: Uint8Array): Promise<string | undefined> => {
    if (channel === undefined) return undefined;
    const sealed = await channel.seal(bytes);
    if (!sealed.ok) return note(sealed.failure);
    return JSON.stringify(sealed.envelope);
  };

  const openBytes = async (text: string): Promise<Uint8Array | undefined> => {
    if (channel === undefined) return undefined;
    let envelope: unknown;
    try {
      envelope = JSON.parse(text);
    } catch {
      return note('malformed');
    }
    const opened = await channel.open(envelope);
    if (!opened.ok) return note(opened.failure);
    return opened.plaintext;
  };

  return {
    active: () => channel !== undefined,
    invalidate() {
      unauthorized = true;
    },
    onAuthorizationFailure(listener) {
      authorizationFailure = listener;
    },
    lastFailure: () => failure,
    replayWindow: () => replayWindowSize,

    async connect(hostPublicKey) {
      const connected = await connectSealedChannel(hostPublicKey, { replayWindow: replayWindowSize });
      if (connected === undefined) {
        failure = 'This browser could not establish a sealed channel.';
        return undefined;
      }
      channel = connected.channel;
      unauthorized = false;
      failure = undefined;
      return connected.clientPublicKey;
    },

    relayRequestsThrough(path) {
      relayPath = path;
    },

    reset() {
      unauthorized = false;
      channel = undefined;
      failure = undefined;
    },

    async sealText(text) {
      if (unauthorized) throw new Error('Sign in to Po again.');
      if (channel === undefined) return text;
      const run = async () => {
        const sealed = await sealBytes(encoder.encode(text));
        if (sealed === undefined) throw new Error(failure ?? 'The active sealed channel could not encrypt a message.');
        return sealed;
      };
      return strictOrdering ? await outbound.run(run) : await run();
    },

    async openText(text) {
      if (unauthorized) throw new Error('Sign in to Po again.');
      if (channel === undefined) return text;
      const run = async () => {
        const opened = await openBytes(text);
        return opened === undefined ? undefined : decoder.decode(opened);
      };
      return strictOrdering ? await inbound.run(run) : await run();
    },

    async sealBinary(bytes) {
      if (unauthorized) throw new Error('Sign in to Po again.');
      if (channel === undefined) return bytes;
      const run = async () => {
        const sealed = await sealBytes(bytes);
        if (sealed === undefined) throw new Error(failure ?? 'The active sealed channel could not encrypt a message.');
        return encoder.encode(sealed);
      };
      return strictOrdering ? await outbound.run(run) : await run();
    },

    async openBinary(bytes) {
      if (unauthorized) throw new Error('Sign in to Po again.');
      if (channel === undefined) return bytes;
      const run = async () => await openBytes(decoder.decode(bytes));
      return strictOrdering ? await inbound.run(run) : await run();
    },

    async fetch(input, init) {
      init?.signal?.throwIfAborted();
      if (unauthorized) throw new Error('Sign in to Po again.');
      const gateway = relayPath;
      if (channel === undefined || gateway === undefined) return await resolveFetch(input, poRequestInit(input, init));
      const controller = new AbortController();
      const cancel = () => controller.abort(init?.signal?.reason);
      const deadline = setTimeout(
        () => controller.abort(new DOMException('The request timed out.', 'TimeoutError')),
        FETCH_TIMEOUT_MS,
      );
      init?.signal?.addEventListener('abort', cancel, { once: true });
      if (init?.signal?.aborted) cancel();
      let rejectAbort: (() => void) | undefined;
      const aborted = Effect.runPromise(
        Effect.callback<never, unknown>((resume) => {
          rejectAbort = () => resume(Effect.fail(controller.signal.reason));
          controller.signal.addEventListener('abort', rejectAbort, { once: true });
          if (controller.signal.aborted) rejectAbort();
          return Effect.sync(() => {
            if (rejectAbort) controller.signal.removeEventListener('abort', rejectAbort);
          });
        }),
      );
      const expectedChannel = channel;
      const check = () => {
        controller.signal.throwIfAborted();
        if (unauthorized || channel !== expectedChannel) throw new Error('The sealed channel was replaced.');
      };
      try {
        check();
        const runExchange = async () => {
          check();
          const bytes = await bodyBytes(init?.body);
          check();
          const request: SealedHttpRequest = {
            v: 1,
            method: (init?.method ?? 'GET').toUpperCase(),
            target: requestTarget(input),
            headers: Array.from(new Headers(poRequestInit(input, init)?.headers).entries()),
            ...(bytes === undefined ? {} : { body: encodeBase64(bytes) }),
          };
          const sealed = await sealBytes(encoder.encode(JSON.stringify(request)));
          check();
          if (sealed === undefined) {
            return new Response(JSON.stringify({ error: failure }), { status: 502 });
          }
          const relayResponse = await resolveFetch(gateway, {
            method: 'POST',
            signal: controller.signal,
            credentials: 'same-origin',
            headers: { 'content-type': JSON_CONTENT_TYPE },
            body: sealed,
          });
          check();
          // These are unsealed gateway refusals, not the inner application's authorization response.
          if (relayResponse.status === 401 || relayResponse.status === 403) {
            unauthorized = true;
            failure = 'Sign in to Po again.';
            authorizationFailure?.();
            throw new Error(failure);
          }
          const responseText = await relayResponse.text();
          check();
          const opened = await openBytes(responseText);
          check();
          if (opened === undefined) {
            return new Response(JSON.stringify({ error: failure }), { status: 502 });
          }
          let decoded: unknown;
          try {
            decoded = JSON.parse(decoder.decode(opened));
          } catch {
            decoded = undefined;
          }
          if (!isSealedHttpResponse(decoded)) {
            failure = 'The sealed HTTP response was malformed.';
            return new Response(JSON.stringify({ error: failure }), { status: 502 });
          }
          const body = decodeBase64(decoded.body);
          return new Response(
            decoded.status === 204 || decoded.status === 205 || decoded.status === 304 ? null : body,
            {
              status: decoded.status,
              headers: decoded.headers,
            },
          );
        };
        if (strictOrdering) {
          return await Promise.race([exchange.run(() => Promise.race([runExchange(), aborted])), aborted]);
        }
        return await Promise.race([runExchange(), aborted]);
      } finally {
        clearTimeout(deadline);
        init?.signal?.removeEventListener('abort', cancel);
        if (rejectAbort) controller.signal.removeEventListener('abort', rejectAbort);
      }
    },
  };
}

/** Only the request capability is shared. Each host owns its cryptographic transport. */
type BrowserTransport = Pick<SealedTransport, 'fetch' | 'active'>;
const DEFAULT_HOST = '';

function createBrowserTransportRegistry() {
  const bindings = new Map<string, BrowserTransport>();
  return {
    bind(transport: BrowserTransport, hostId = DEFAULT_HOST): () => void {
      bindings.set(hostId, transport);
      return () => {
        if (bindings.get(hostId) === transport) bindings.delete(hostId);
      };
    },
    forHost(hostId: string): BrowserTransport {
      return {
        active: () => bindings.get(hostId)?.active() ?? false,
        async fetch(input, init) {
          init?.signal?.throwIfAborted();
          const binding = bindings.get(hostId);
          if (!binding) throw new Error('The host transport is not connected.');
          const route = browserRequestRoute(input, hostId);
          return binding.fetch(route.input, init);
        },
      };
    },
    get(hostId: string): BrowserTransport | undefined {
      return bindings.get(hostId);
    },
  };
}

const browserTransportRegistry = createBrowserTransportRegistry();

/** An identity-safe disposer cannot unbind a newer connection. */
export function bindBrowserTransport(transport: BrowserTransport, hostId = DEFAULT_HOST): () => void {
  return browserTransportRegistry.bind(transport, hostId);
}

/** Selects a host explicitly for global requests, never by whichever session is focused. */
export function browserTransportForHost(hostId: string): BrowserTransport {
  return browserTransportRegistry.forHost(hostId);
}

/** Encoded session and workspace identities are runtime addresses, not wire values. */
function browserRequestRoute(input: string, expectedHost?: string): { hostId?: string; input: string } {
  let hostId = expectedHost;
  const local = (encoded: string): string => {
    const id = decodeURIComponent(encoded);
    const slash = id.indexOf('/');
    if (slash < 1) return encoded;
    const candidate = id.slice(0, slash);
    // A local ID containing a slash is not a host address.
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(candidate)) return encoded;
    if (hostId !== undefined && candidate !== hostId) throw new Error('The request spans different hosts.');
    hostId = candidate;
    return encodeURIComponent(id.slice(slash + 1));
  };
  const queryAt = input.indexOf('?');
  const path = queryAt === -1 ? input : input.slice(0, queryAt);
  const routed = path.replace(
    /(\/(?:workspaces|sessions)\/)([^/]+)/gu,
    (_match, prefix: string, id: string) => prefix + local(id),
  );
  const query =
    queryAt === -1
      ? ''
      : input
          .slice(queryAt)
          .replace(/([?&]session=)([^&]*)/gu, (_match, prefix: string, id: string) => prefix + local(id));
  return { hostId, input: routed + query };
}

/** Legacy unqualified URLs use only the explicitly bound default host. */
export const browserTransport: BrowserTransport = {
  active: () => browserTransportRegistry.get(DEFAULT_HOST)?.active() ?? false,
  async fetch(input, init) {
    init?.signal?.throwIfAborted();
    const route = browserRequestRoute(input);
    if (route.hostId !== undefined) return browserTransportForHost(route.hostId).fetch(route.input, init);
    const binding = browserTransportRegistry.get(DEFAULT_HOST);
    return binding ? binding.fetch(input, init) : resolveFetch(input, poRequestInit(input, init));
  },
};
