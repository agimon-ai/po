import { connectPrivateRelay } from '@agimon-ai/po-web-security/browser';
import { Deferred, Effect, Exit } from 'effect';

import { createRelaySocketTransport, type RelaySocketTransport } from '../../../modules/po-lan-tls';
import type { NativeSocketConstructor } from '../../adapters/remoteSocket';
import { RelayTransportError } from '../../dataTypes/relayTransportError';
import { isRelayTrustError } from './route';
export interface RelayTransport {
  fetch: typeof fetch;
  /** Carries the existing sealed protocol, never a direct Cloud socket. */
  Socket: NativeSocketConstructor;
  close(): void;
}

/** `alive` is optional in the shared client: it reports false once the relay connection has ended. */
type RelayClient = Awaited<ReturnType<typeof connectPrivateRelay>> & { alive?(): boolean };

export interface RelayTransportOptions {
  origin: string;
  route: string;
  capability: string;
  /** The host bundle signer saved at pairing. The relay adapter confirms it end to end. */
  signer: string;
  connect?: typeof connectPrivateRelay;
}

/**
 * One host's relay carrier. Every request for that host goes through it. A connection or identity failure
 * rejects the request: nothing here reaches the Cloud origin, the host or another route directly.
 */
export function createRelayTransport(options: RelayTransportOptions): RelayTransport {
  const root = new URL(options.origin);
  if (root.protocol !== 'https:' || root.origin !== options.origin || root.username || root.password) {
    throw new Error('Expected an HTTPS Po Cloud origin without credentials or a path.');
  }
  const connect = options.connect ?? connectPrivateRelay;
  const controller = new AbortController();
  let client: Promise<RelayClient> | undefined;
  /** The settled client, kept only to see whether its connection has ended. */
  let live: RelayClient | undefined;
  let carrier: RelaySocketTransport | undefined;
  let closed = false;

  const ready = (): Promise<RelayClient> => {
    if (closed) return Promise.reject(new RelayTransportError({ message: 'The relay transport is closed.' }));
    // The carrier is the platform's system-trust relay socket for this one address. It is never the global
    // WebSocket, whose `url` stays the requested address even after a redirect.
    carrier ??= createRelaySocketTransport(root.origin, options.route);
    // A connection that has ended is dropped for the next call only. The request it failed is never replayed:
    // an interrupted write may or may not have reached the host.
    if (live?.alive?.() === false) {
      live = undefined;
      client = undefined;
    }
    const pending: Promise<RelayClient> = (client ??= connect({
      origin: root.origin,
      route: options.route,
      capability: options.capability,
      signer: options.signer,
      signal: controller.signal,
      Socket: carrier.Socket as unknown as typeof WebSocket,
    })
      .then((connected: RelayClient) => {
        if (client === pending) live = connected;
        return connected;
      })
      .catch((error: unknown) => {
        // A later request may reconnect. A refused identity is never retried by this transport.
        if (client === pending && !isRelayTrustError(error)) client = undefined;
        throw error;
      }));
    return pending;
  };

  const relayFetch: typeof fetch = async (input, init) => {
    const target = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (new URL(target).origin !== root.origin) {
      throw new RelayTransportError({ message: 'A relay host only reaches its own Po Cloud origin.' });
    }
    // Passed through untouched: React Native's Request has no `.body`, so rebuilding one here would drop an upload.
    return (await ready()).fetch(input as string | URL | Request, init);
  };

  const protocolSockets = new Set<RelaySocket>();
  const maxFrame = 8 * 1024 * 1024;
  const maxQueued = maxFrame + 64 * 1024;
  class RelaySocket {
    binaryType = 'arraybuffer';
    onopen: (() => void) | null = null;
    onmessage: ((event: { data: unknown }) => void) | null = null;
    onclose: (() => void) | null = null;
    onerror: ((event?: { message?: string }) => void) | null = null;
    #abort = new AbortController();
    #queue: Uint8Array[] = [];
    #wake?: Deferred.Deferred<void>;
    #open = false;
    #queued = 0;

    constructor(url: string, protocols: string[] | null, options: { headers: Record<string, string> }) {
      const expected = `${root.origin.replace('https:', 'wss:')}/api/ws`;
      const headers = new Headers(options.headers);
      if (
        closed ||
        url !== expected ||
        protocols?.length ||
        headers.get('origin') !== root.origin ||
        !/^__Host-po_device=[\w-]+$/u.test(headers.get('cookie') ?? '') ||
        protocolSockets.size >= 1
      ) {
        throw new RelayTransportError({ message: 'This relay socket was refused.' });
      }
      headers.set('x-po-relay-protocol', '/api/ws');
      protocolSockets.add(this);
      void this.#connect(headers).catch((error: unknown) => this.#fail(error));
    }

    get bufferedAmount(): number {
      return this.#queued;
    }

    async #connect(headers: Headers) {
      const body = new ReadableStream<Uint8Array>(
        {
          pull: async (sink) => {
            if (!this.#queue.length && !this.#abort.signal.aborted) {
              const wake = Deferred.makeUnsafe<void>();
              this.#wake = wake;
              await wake.pipe(Deferred.await, Effect.runPromise);
            }
            const item = this.#queue.shift();
            if (!item) {
              sink.close();
              return;
            }
            this.#queued -= item.byteLength;
            sink.enqueue(item);
          },
          cancel: () => this.close(),
        },
        { highWaterMark: 0 },
      );
      const response = await relayFetch(`${root.origin}/api/remote/protocol`, {
        method: 'POST',
        headers,
        body,
        signal: this.#abort.signal,
        credentials: 'omit',
        redirect: 'error',
      });
      if (
        this.#abort.signal.aborted ||
        response.status !== 200 ||
        response.headers.get('x-po-relay-protocol') !== '1' ||
        !response.body
      ) {
        await response.body?.cancel();
        throw new RelayTransportError({ message: 'The host refused the relay protocol.' });
      }
      const reader = response.body.getReader();
      this.#open = true;
      this.onopen?.();
      try {
        const header = new Uint8Array(4);
        let value = header;
        let offset = 0;
        for (;;) {
          const part = await reader.read();
          if (part.done) {
            if (offset !== 0 || value !== header)
              throw new RelayTransportError({ message: 'Incomplete relay protocol frame.' });
            break;
          }
          let cursor = 0;
          while (cursor < part.value.byteLength) {
            if (this.#abort.signal.aborted) return;
            const chunk = part.value.subarray(cursor, cursor + value.byteLength - offset);
            value.set(chunk, offset);
            cursor += chunk.byteLength;
            offset += chunk.byteLength;
            if (offset !== value.byteLength) continue;
            offset = 0;
            if (value === header) {
              const length = new DataView(header.buffer).getUint32(0);
              if (!length || length > maxFrame)
                throw new RelayTransportError({ message: 'Invalid relay protocol frame size.' });
              value = new Uint8Array(length);
            } else {
              this.onmessage?.({ data: value.buffer });
              value = header;
            }
          }
        }
      } finally {
        reader.releaseLock();
      }
      this.close();
    }

    send(bytes: ArrayBuffer): void {
      if (
        !this.#open ||
        this.#abort.signal.aborted ||
        !bytes.byteLength ||
        bytes.byteLength > maxFrame ||
        this.#queued + bytes.byteLength + 4 > maxQueued
      ) {
        this.#fail(new RelayTransportError({ message: 'Relay protocol send queue refused the message.' }));
        return;
      }
      const frame = new Uint8Array(bytes.byteLength + 4);
      new DataView(frame.buffer).setUint32(0, bytes.byteLength);
      frame.set(new Uint8Array(bytes), 4);
      this.#queue.push(frame);
      this.#queued += frame.byteLength;
      const wake = this.#wake;
      this.#wake = undefined;
      if (wake) Deferred.doneUnsafe(wake, Exit.void);
    }

    #fail(error: unknown): void {
      if (this.#abort.signal.aborted) return;
      this.onerror?.({ message: error instanceof Error ? error.message : 'Relay protocol disconnected.' });
      this.close();
    }

    close(): void {
      if (this.#abort.signal.aborted) return;
      this.#abort.abort();
      protocolSockets.delete(this);
      this.#queue.length = 0;
      this.#queued = 0;
      const wake = this.#wake;
      this.#wake = undefined;
      if (wake) Deferred.doneUnsafe(wake, Exit.void);
      this.onclose?.();
    }
  }

  return {
    fetch: relayFetch,
    Socket: RelaySocket,
    close() {
      if (closed) return;
      closed = true;
      for (const socket of protocolSockets) socket.close();
      controller.abort();
      void client?.then((connected) => connected.close()).catch(() => undefined);
      client = undefined;
      live = undefined;
      carrier?.close();
      carrier = undefined;
    },
  };
}
