import { Effect } from 'effect';

import {
  createPrivateRelayExchange,
  PRIVATE_RELAY_CHANNEL_TAG,
  PRIVATE_RELAY_HANDSHAKE_MS,
  relayAddress,
  relayEncoder,
  relayObject,
} from '.';
import { PrivateRelayFailure } from '../../dataTypes/PrivateRelayFailure';
import { verifyAttestation } from '../browserBundleVerifier';
import { prepareSealedChannel } from '../browserSealedChannel';
import type {
  AdmittedPrivateRelaySocket,
  PrivateRelayClient,
  PrivateRelayClientOptions,
  PrivateRelayPeerIdentity,
} from './type';

const MAX_BUFFERED_BYTES = 1024 * 1024;
const trustError = (message: string) => Object.assign(new Error(message), { code: 'ERR_PO_RELAY_TRUST' });

/** Cloud admits the socket, but only possession of the pinned host key unlocks application traffic. */
export function connectPrivateRelay(options: PrivateRelayClientOptions): Promise<PrivateRelayClient> {
  return connect(options, options);
}

/** Runs the same host proof on a socket already admitted and opened by the broker. */
export function connectAdmittedPrivateRelay(
  options: PrivateRelayPeerIdentity,
  socket: AdmittedPrivateRelaySocket,
): Promise<PrivateRelayClient> {
  return connect(options, undefined, socket);
}

async function connect(
  options: PrivateRelayPeerIdentity,
  dial?: PrivateRelayClientOptions,
  admitted?: AdmittedPrivateRelaySocket,
): Promise<PrivateRelayClient> {
  options.signal?.throwIfAborted();
  const endpoint = relayAddress(options);
  if (dial && !/^[\w-]{43}$/u.test(dial.capability)) throw trustError('Invalid private relay capability.');
  endpoint.protocol = 'wss:';
  endpoint.search = '?role=client';
  const client = await prepareSealedChannel();
  const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '');
  options.signal?.throwIfAborted();

  return await Effect.runPromise(
    Effect.callback<PrivateRelayClient, PrivateRelayFailure>((resume) => {
      const browserSocket = admitted ? undefined : new (dial?.Socket ?? WebSocket)(endpoint.href);
      const socket = admitted ?? browserSocket!;
      if (browserSocket) browserSocket.binaryType = 'arraybuffer';
      let phase: 'join' | 'channel' | 'verifying' = dial ? 'join' : 'channel';
      let exchange: ReturnType<typeof createPrivateRelayExchange> | undefined;
      let closed = false;
      const timer = setTimeout(
        () => close(new Error('Private relay connection timed out.')),
        PRIVATE_RELAY_HANDSHAKE_MS,
      );
      const abort = () => close(new Error('Private relay connection cancelled.'));
      options.signal?.addEventListener('abort', abort, { once: true });

      function clearHandshake() {
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', abort);
      }

      function close(
        error = new Error('Private relay disconnected. The outcome of an in-flight write may be unknown.'),
      ) {
        if (closed) return;
        closed = true;
        clearHandshake();
        exchange?.dispose(error);
        resume(
          Effect.fail(
            new PrivateRelayFailure({
              message: error.message,
              cause: error,
              ...('code' in error && typeof error.code === 'string' ? { code: error.code } : {}),
            }),
          ),
        );
        socket.close();
      }

      function send(data: Uint8Array) {
        if (closed || socket.readyState !== 1 || (socket.bufferedAmount ?? 0) > MAX_BUFFERED_BYTES)
          throw new Error('Private relay socket unavailable.');
        socket.send(Uint8Array.from(data).buffer);
      }

      const hello = () =>
        send(relayEncoder.encode(JSON.stringify({ type: 'hello', clientKey: client.publicKey, nonce })));
      async function receive(data: unknown) {
        if (closed) return;
        if (phase === 'join') {
          if (typeof data !== 'string' || relayObject(data, 128).type !== 'ready')
            throw trustError('Private relay join refused.');
          phase = 'channel';
          hello();
          return;
        }
        if (!(data instanceof ArrayBuffer)) throw new Error('Private relay refused a non-binary message.');
        const bytes = new Uint8Array(data);
        if (exchange) return exchange.receive(bytes);
        if (phase !== 'channel') throw new Error('Unexpected private relay handshake message.');
        phase = 'verifying';
        const { type, hostKey, signature } = relayObject(bytes, 512);
        if (
          type !== 'channel' ||
          typeof hostKey !== 'string' ||
          !/^[\w-]{87}$/u.test(hostKey) ||
          typeof signature !== 'string' ||
          !(await verifyAttestation(
            options.signer,
            PRIVATE_RELAY_CHANNEL_TAG,
            [options.origin, options.route, nonce, client.publicKey, hostKey],
            signature,
          ))
        ) {
          throw trustError('Private relay host identity did not match the paired signer.');
        }
        const channel = await client.accept(hostKey);
        if (!channel) throw new Error('Private relay could not establish encryption.');
        if (closed) return;
        clearHandshake();
        const connected = createPrivateRelayExchange(options.origin, channel, { send, fail: close });
        exchange = connected;
        resume(
          Effect.succeed({
            async fetch(input, init) {
              if (typeof input === 'string' && input.startsWith('//'))
                throw new Error('Invalid private relay request target.');
              const target =
                typeof input === 'string' && input.startsWith('/') ? new URL(input, options.origin) : input;
              const stream =
                init?.body instanceof ReadableStream ? (init.body as ReadableStream<Uint8Array>) : undefined;
              const requestInit: RequestInit & { duplex: 'half' } = {
                ...init,
                ...(stream ? { body: null } : {}),
                duplex: 'half',
                // Workerd does not support 'error'. The sealed exchange never follows redirects.
                redirect: admitted ? 'manual' : 'error',
              };
              const request = new Request(target, requestInit);
              if (stream) return await connected.fetch(request, stream);
              if (request.body === undefined && request.method !== 'GET' && request.method !== 'HEAD') {
                // The React Native Request polyfill exposes bytes through Body, not a stream.
                const body = new ReadableStream<Uint8Array>({
                  async start(controller) {
                    const bytes = new Uint8Array(await request.arrayBuffer());
                    if (bytes.byteLength) controller.enqueue(bytes);
                    controller.close();
                  },
                });
                return await connected.fetch(request, body);
              }
              return await connected.fetch(request);
            },
            alive: () => !closed && socket.readyState === 1,
            close: () => close(),
          }),
        );
      }

      const onMessage = ({ data }: { data: unknown }) =>
        void receive(data).catch((error: unknown) => close(error instanceof Error ? error : undefined));
      const onClose = (event: { code: number }) =>
        close(event?.code === 1008 && !exchange ? trustError('Private relay join refused.') : undefined);
      const onError = (code?: unknown) =>
        close(
          code === 'ERR_PO_RELAY_TRUST'
            ? trustError('Private relay TLS or redirect refused.')
            : new Error('Private relay connection failed.'),
        );
      if (admitted) {
        admitted.addEventListener('message', onMessage);
        admitted.addEventListener('close', onClose);
        admitted.addEventListener('error', () => onError());
        try {
          hello();
        } catch (error) {
          close(error instanceof Error ? error : undefined);
        }
      } else if (browserSocket && dial) {
        browserSocket.onmessage = onMessage;
        browserSocket.onclose = onClose;
        browserSocket.onerror = (event) => onError('code' in event ? event.code : undefined);
        browserSocket.onopen = () => {
          if (closed) return;
          try {
            // The capability must not enter a URL, Referer, or redirect target.
            if (browserSocket.url !== endpoint.href) throw trustError('Private relay socket redirected.');
            browserSocket.send(JSON.stringify({ type: 'join', capability: dial.capability }));
          } catch (error) {
            close(error instanceof Error ? error : undefined);
          }
        };
      }
      return Effect.sync(() => {
        if (exchange) return;
        close(new Error('Private relay connection cancelled.'));
      });
    }),
  );
}
