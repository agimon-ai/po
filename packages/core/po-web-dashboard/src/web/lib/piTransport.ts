import {
  encodePoClientMetadata,
  poClientMetadataPreface,
  type PoClientMetadata,
} from '@agimon-ai/po-core/clientMetadata';
import { createTextLink, type ProtocolLink } from '@agimon-ai/po-core/protocolTransport';
import type { SealedTransport } from '@agimon-ai/po-web-security/browser';
import { Data, Effect } from 'effect';

import { sealedProtocolSession } from './sealedSession';

const PROTOCOL_PATH = '/api/ws';
const MAX_PENDING_BYTES = 64 * 1024 * 1024;
const OPEN = 1;
const OPEN_TIMEOUT_MS = 10_000;

class ProtocolOpenError extends Data.TaggedError('ProtocolOpenError')<{ readonly message: string }> {}

/** The cockpit's protocol endpoint for this page. */
export function protocolSocketUrl(location: Location): string {
  const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${scheme}//${location.host}${PROTOCOL_PATH}`;
}

/** Ordered, bounded protocol messages over the cockpit's purpose-bound sealed channel. */
export function createProtocolLink(
  url: string,
  transport: Pick<SealedTransport, 'sealText' | 'openText'> = sealedProtocolSession,
  metadata?: { current(): PoClientMetadata; probe?: () => Promise<boolean> },
  /** The relay controller owns admission and socket lifetime on every dial. */
  openSocket?: () => WebSocket,
): (onSocketClose?: (code: number) => void) => Promise<ProtocolLink> {
  return async (onSocketClose) => {
    const socketUrl = new URL(url);
    if (metadata && !metadata.probe) socketUrl.searchParams.set('poClient', encodePoClientMetadata(metadata.current()));
    const socket = openSocket ? openSocket() : new WebSocket(socketUrl.toString());
    // Observe close even during upgrade or the metadata probe, before the link loses its code.
    if (onSocketClose) socket.addEventListener('close', (event) => onSocketClose(event.code), { once: true });
    socket.binaryType = 'arraybuffer';
    // Start the sealed capability request only after the clean upgrade has begun.
    const capability = metadata?.probe ? Promise.resolve().then(metadata.probe) : undefined;
    // Observe rejection immediately, even while waiting for the upgrade.
    const supported = capability?.then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    );
    await Effect.runPromise(
      Effect.callback<void, ProtocolOpenError>((resume) => {
        let settled = false;
        const clean = () => {
          clearTimeout(deadline);
          socket.removeEventListener('open', onOpen);
          socket.removeEventListener('error', onError);
          socket.removeEventListener('close', onError);
        };
        const onOpen = (): void => {
          if (settled) return;
          settled = true;
          clean();
          resume(Effect.void);
        };
        const onError = (): void => {
          if (settled) return;
          settled = true;
          clean();
          socket.close();
          resume(Effect.fail(new ProtocolOpenError({ message: 'The cockpit protocol socket failed to open' })));
        };
        const deadline = setTimeout(onError, OPEN_TIMEOUT_MS);
        socket.addEventListener('open', onOpen, { once: true });
        socket.addEventListener('error', onError, { once: true });
        socket.addEventListener('close', onError, { once: true });
        return Effect.sync(clean);
      }),
    );

    let incoming = Promise.resolve();
    let outgoing = Promise.resolve();
    let incomingBytes = 0;
    let outgoingBytes = 0;
    const decoder = new TextDecoder();
    const channel = createTextLink({
      send(text) {
        if (outgoingBytes + socket.bufferedAmount + text.length > MAX_PENDING_BYTES) {
          channel.ended('Protocol send queue exhausted.');
          return;
        }
        outgoingBytes += text.length;
        outgoing = outgoing
          .then(async () => {
            const sealed = await transport.sealText(text);
            if (socket.readyState === OPEN) socket.send(sealed);
          })
          .catch(() => channel.ended('The sealed protocol channel failed.'))
          .finally(() => {
            outgoingBytes -= text.length;
          });
      },
      close() {
        socket.close();
      },
    });
    socket.addEventListener('message', (event: MessageEvent<ArrayBuffer | Blob | string>) => {
      const data = event.data;
      const size = typeof data === 'string' ? data.length : data instanceof ArrayBuffer ? data.byteLength : data.size;
      if (incomingBytes + size > MAX_PENDING_BYTES) {
        channel.ended('Protocol receive queue exhausted.');
        return;
      }
      incomingBytes += size;
      incoming = incoming
        .then(async () => {
          const text =
            typeof data === 'string'
              ? data
              : decoder.decode(data instanceof ArrayBuffer ? data : await data.arrayBuffer());
          const plaintext = await transport.openText(text);
          if (plaintext === undefined) throw new Error('The sealed protocol frame could not be opened.');
          channel.deliver(plaintext);
        })
        .catch(() => channel.ended('The sealed protocol channel failed.'))
        .finally(() => {
          incomingBytes -= size;
        });
    });
    socket.addEventListener('close', () => channel.ended('socket closed'));
    socket.addEventListener('error', () => channel.ended('The cockpit protocol socket failed'));
    try {
      const capability = supported
        ? await Effect.runPromise(
            Effect.raceFirst(
              Effect.promise(() => supported),
              Effect.callback<never, ProtocolOpenError>((resume) => {
                const cancelProbe = () =>
                  resume(
                    Effect.fail(new ProtocolOpenError({ message: 'Protocol socket closed during capability probe.' })),
                  );
                socket.addEventListener('close', cancelProbe, { once: true });
                socket.addEventListener('error', cancelProbe, { once: true });
                const probeDeadline = setTimeout(cancelProbe, OPEN_TIMEOUT_MS);
                return Effect.sync(() => {
                  clearTimeout(probeDeadline);
                  socket.removeEventListener('close', cancelProbe);
                  socket.removeEventListener('error', cancelProbe);
                });
              }),
            ),
          )
        : undefined;
      if (capability && 'error' in capability) throw capability.error;
      if (capability?.value && metadata) {
        const sealed = await transport.sealText(JSON.stringify(poClientMetadataPreface(metadata.current())));
        if (socket.readyState !== OPEN) throw new Error('Protocol socket closed while opening.');
        socket.send(sealed);
      }
      if (socket.readyState !== OPEN) throw new Error('Protocol socket closed while opening.');
      return channel.link;
    } catch (error) {
      channel.ended('The protocol capability probe failed.');
      socket.close();
      throw error;
    }
  };
}
