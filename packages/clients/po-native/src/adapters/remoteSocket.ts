import { poClientMetadataPreface } from '@agimon-ai/po-core/clientMetadata';
import { createTextLink, type ProtocolLink as Link } from '@agimon-ai/po-core/protocolTransport';
import { connectRefusal } from '@agimon-ai/po-web-dashboard/core';
import type { SealedTransport } from '@agimon-ai/po-web-security/browser';
import { Data, Deferred, Effect, Exit } from 'effect';

import { currentClientMetadata, initializeClientIdentity } from '../services/clientIdentity';
import type { RemoteHttp, createSealedHttp } from './remoteHttp';

export interface NativeSocket {
  binaryType: string;
  readonly bufferedAmount: number;
  onopen: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: (() => void) | null;
  onerror: ((event?: { message?: string }) => void) | null;
  send(data: ArrayBuffer): void;
  close(): void;
}
export type NativeSocketConstructor = new (
  url: string,
  protocols: string[] | null,
  options: { headers: Record<string, string> },
) => NativeSocket;

const PROBE_TIMEOUT_MS = 15_000;
const SOCKET_OPEN_TIMEOUT_MS = 15_000;

class ProtocolSocketFailure extends Data.TaggedError('ProtocolSocketFailure')<{
  readonly error: Error;
}> {}

const runSocketEffect = <T>(effect: Effect.Effect<T, ProtocolSocketFailure>): Promise<T> =>
  Effect.runPromise(effect).catch((error: unknown) => {
    if (error instanceof ProtocolSocketFailure) throw error.error;
    throw error;
  });

async function preparePreface(
  channel: SealedTransport,
  request: ReturnType<typeof createSealedHttp>,
  signal: AbortSignal,
  knownSupport: 'unknown' | 'supported' | 'unsupported',
): Promise<{ preface: Uint8Array | undefined; support: 'supported' | 'unsupported' }> {
  if (knownSupport === 'unsupported') return { preface: undefined, support: 'unsupported' };
  if (knownSupport === 'unknown') {
    const response = await request({
      method: 'GET',
      target: '/api/client-devices',
      signal,
      priority: 'high',
      timeoutMs: PROBE_TIMEOUT_MS,
    });
    signal.throwIfAborted();
    if (response.status === 404) return { preface: undefined, support: 'unsupported' };
    // A team host keeps its device list from a teammate (403) and still takes the preface.
    if (!response.ok && connectRefusal('paired/client-devices', response.status) !== 'compatible')
      throw new Error(`Client device probe failed (${response.status}).`);
    const body: unknown = response.ok ? await response.json() : undefined;
    signal.throwIfAborted();
    if (typeof body === 'object' && body !== null && 'devices' in body && Array.isArray(body.devices)) {
      const devices: readonly unknown[] = body.devices;
      const own = devices.find(
        (device): device is { deviceId: string; deviceName: string; nameUpdatedAt: number } =>
          typeof device === 'object' &&
          device !== null &&
          'deviceId' in device &&
          device.deviceId === currentClientMetadata().deviceId &&
          'deviceName' in device &&
          typeof device.deviceName === 'string' &&
          'nameUpdatedAt' in device &&
          typeof device.nameUpdatedAt === 'number',
      );
      if (own) await (await initializeClientIdentity()).updateName(own.deviceName, own.nameUpdatedAt);
    }
    signal.throwIfAborted();
  }
  const text = JSON.stringify(poClientMetadataPreface(currentClientMetadata()));
  return { preface: new TextEncoder().encode(await channel.sealText(text)), support: 'supported' };
}
/** RN supplies explicit upgrade headers. Browser WebSocket cannot implement this boundary. */
export function createNativeProtocolLink(
  http: RemoteHttp,
  channel: SealedTransport,
  Socket: NativeSocketConstructor,
  limit = 64 * 1024 * 1024,
  request: ReturnType<typeof createSealedHttp>,
  lifetime?: AbortSignal,
): () => Promise<Link> {
  const openSocket = async (
    cookie: string,
    preface: Uint8Array | undefined,
    deadline: Deferred.Deferred<never, ProtocolSocketFailure>,
  ): Promise<Link> => {
    const socket = new Socket(`${http.origin.replace('https:', 'wss:')}/api/ws`, null, {
      headers: { Origin: http.origin, Cookie: cookie },
    });
    socket.binaryType = 'arraybuffer';
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    let terminal = false;
    let connected = false;
    let incoming = Promise.resolve();
    let outgoing = Promise.resolve();
    let incomingBytes = 0;
    let outgoingBytes = 0;
    const ready = Deferred.makeUnsafe<void, ProtocolSocketFailure>();
    const port = createTextLink({
      send(text) {
        if (terminal) return;
        if (outgoingBytes + socket.bufferedAmount + text.length > limit) {
          stop(new Error('Protocol send queue exhausted.'));
          return;
        }
        outgoingBytes += text.length;
        outgoing = outgoing
          .then(async () => {
            if (terminal) return;
            const sealed = encoder.encode(await channel.sealText(text));
            if (terminal) return;
            if (socket.bufferedAmount + sealed.byteLength > limit) throw new Error('Protocol send queue exhausted.');
            socket.send(sealed.slice().buffer as ArrayBuffer);
          })
          .catch(failure)
          .finally(() => {
            outgoingBytes -= text.length;
          });
      },
      close() {
        stop();
      },
    });
    const stop = (error?: Error) => {
      if (terminal) return;
      terminal = true;
      socket.close();
      if (!connected)
        Deferred.doneUnsafe(
          ready,
          Exit.fail(new ProtocolSocketFailure({ error: error ?? new Error('Protocol socket closed before opening.') })),
        );
      port.ended(error?.message ?? 'socket closed');
    };
    const failure = (error: unknown) => stop(error instanceof Error ? error : new Error('Protocol transport failed.'));
    socket.onopen = () => {
      if (terminal) return;
      connected = true;
      Deferred.doneUnsafe(ready, Exit.void);
    };
    socket.onerror = (event) => stop(new Error(event?.message ?? 'Protocol socket failed.'));
    socket.onclose = () => stop();
    socket.onmessage = ({ data }) => {
      if (terminal) return;
      const bytes =
        data instanceof ArrayBuffer
          ? new Uint8Array(data).slice()
          : ArrayBuffer.isView(data)
            ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice()
            : typeof data === 'string'
              ? encoder.encode(data)
              : undefined;
      if (!bytes || incomingBytes + bytes.byteLength > limit) {
        stop(new Error('Invalid or oversized protocol frame.'));
        return;
      }
      incomingBytes += bytes.byteLength;
      incoming = incoming
        .then(async () => {
          if (terminal) return;
          const opened = await channel.openText(decoder.decode(bytes));
          if (terminal) return;
          if (opened === undefined) throw new Error('Protocol frame verification failed.');
          port.deliver(opened);
        })
        .catch(failure)
        .finally(() => {
          incomingBytes -= bytes.byteLength;
        });
    };
    try {
      await runSocketEffect(Deferred.await(ready).pipe(Effect.raceFirst(Deferred.await(deadline))));
      lifetime?.throwIfAborted();
      if (terminal) throw new Error('Protocol socket closed while opening.');
      if (preface !== undefined) socket.send(preface.slice().buffer as ArrayBuffer);
      return port.link;
    } catch (error) {
      const normalized = error instanceof Error ? error : new Error('Protocol transport failed.', { cause: error });
      failure(normalized);
      throw normalized;
    }
  };

  let prefaceSupport: 'unknown' | 'supported' | 'unsupported' = 'unknown';

  return async () => {
    lifetime?.throwIfAborted();
    const cookie = http.cookie();
    if (!cookie || !channel.active()) throw new Error('A paired sealed protocol channel is required.');
    const probe = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = Deferred.makeUnsafe<never, ProtocolSocketFailure>();
    const cancel = () => {
      Deferred.doneUnsafe(
        deadline,
        Exit.fail(new ProtocolSocketFailure({ error: new Error('Protocol connection was replaced.') })),
      );
      probe.abort();
    };
    lifetime?.addEventListener('abort', cancel, { once: true });
    try {
      timer = setTimeout(() => {
        Deferred.doneUnsafe(
          deadline,
          Exit.fail(new ProtocolSocketFailure({ error: new Error('Protocol preface probe timed out.') })),
        );
        probe.abort();
      }, PROBE_TIMEOUT_MS);
      // Slow HTTP must not consume the host's first-frame window after upgrade.
      const prepared = await runSocketEffect(
        Effect.tryPromise({
          try: () => preparePreface(channel, request, probe.signal, prefaceSupport),
          catch: (error) =>
            new ProtocolSocketFailure({
              error: error instanceof Error ? error : new Error('Protocol transport failed.', { cause: error }),
            }),
        }).pipe(Effect.raceFirst(Deferred.await(deadline))),
      );
      clearTimeout(timer);
      lifetime?.throwIfAborted();
      prefaceSupport = prepared.support;
      timer = setTimeout(() => {
        Deferred.doneUnsafe(
          deadline,
          Exit.fail(new ProtocolSocketFailure({ error: new Error('Protocol socket connection timed out.') })),
        );
      }, SOCKET_OPEN_TIMEOUT_MS);
      return await openSocket(cookie, prepared.preface, deadline);
    } finally {
      clearTimeout(timer);
      lifetime?.removeEventListener('abort', cancel);
    }
  };
}
