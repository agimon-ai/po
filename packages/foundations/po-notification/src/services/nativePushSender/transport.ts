import { Context, Deferred, Effect, Exit, References } from 'effect';

import { NotificationOperationError } from '../../dataTypes/notificationErrors';
import type {
  NativePushCrypto,
  NativePushHttp2Session,
  NativePushNetwork,
  NativePushRequest,
  NativePushResponse,
  NativePushRunEffect,
} from './type';

const MAX_RESPONSE_BYTES = 65_536;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function concatBytes(chunks: readonly Uint8Array[], total: number): Uint8Array {
  const result = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

const standaloneRunEffect: NativePushRunEffect = Effect.runPromiseWith(
  Context.make(References.MinimumLogLevel, 'Info'),
);

function toError(error: unknown): NotificationOperationError {
  return new NotificationOperationError({
    cause: error instanceof Error ? error : new Error('Push request failed'),
  });
}

function transportError(message: string): NotificationOperationError {
  return new NotificationOperationError({ cause: new Error(message) });
}

function readBoundedText(
  response: Response,
  pushChunk: (chunk: Uint8Array) => boolean,
): Effect.Effect<boolean, NotificationOperationError> {
  const reader = response.body?.getReader();
  if (!reader) return Effect.succeed(true);
  return Effect.acquireUseRelease(
    Effect.succeed(reader),
    (activeReader) =>
      Effect.tryPromise({
        try: async () => {
          for (;;) {
            const { done, value } = await activeReader.read();
            if (done) return true;
            if (value && !pushChunk(value)) {
              await activeReader.cancel('Push response too large');
              return false;
            }
          }
        },
        catch: toError,
      }),
    (activeReader) => Effect.sync(() => activeReader.releaseLock()),
  );
}

export function signPushJwt(
  header: object,
  claims: object,
  key: string,
  algorithm: 'ES256' | 'RS256',
  crypto?: NativePushCrypto,
): string {
  if (!crypto?.signSync) throw new Error('Host crypto signing unavailable');
  const input = [header, claims].map((part) => toBase64Url(encoder.encode(JSON.stringify(part)))).join('.');
  const signature = crypto.signSync('sha256', encoder.encode(input), key, 'ieee-p1363');
  // APNs requires the raw P1363 ECDSA signature, not ASN.1 DER.
  if (algorithm === 'ES256' && signature.length !== 64) throw new Error('Invalid signing key');
  return `${input}.${toBase64Url(signature)}`;
}

export function createPushTransport(network?: NativePushNetwork, runEffect: NativePushRunEffect = standaloneRunEffect) {
  const pending = new Set<() => void>();
  return {
    request(this: void, input: NativePushRequest): Promise<NativePushResponse> {
      const controller = new AbortController();
      const cancelDeferred = Deferred.makeUnsafe<never, NotificationOperationError>();
      let size = 0;
      const chunks: Uint8Array[] = [];
      let finished = false;
      let session: NativePushHttp2Session | undefined;
      let sessionClosed = false;
      let closePromise: Promise<void> | undefined;
      const closeSession = (): Promise<void> | undefined => {
        if (!session || sessionClosed) return closePromise;
        sessionClosed = true;
        closePromise = session.close();
        return closePromise;
      };
      const abortWith = (error: NotificationOperationError) => {
        const closing = closeSession();
        finished = true;
        controller.abort();
        if (closing) void closing.catch(() => undefined);
        Deferred.doneUnsafe(cancelDeferred, Exit.fail(error));
      };
      const cancel = () => {
        if (finished) return;
        abortWith(transportError('Push request cancelled'));
      };
      const pushChunk = (chunk: Uint8Array): boolean => {
        size += chunk.byteLength;
        if (size > MAX_RESPONSE_BYTES) return false;
        chunks.push(chunk.slice());
        return true;
      };
      const closeSessionChecked = Effect.tryPromise({
        try: () => closeSession() ?? Promise.resolve(),
        catch: toError,
      });

      const work: Effect.Effect<NativePushResponse, NotificationOperationError> = Effect.gen(function* () {
        const url = yield* Effect.try({ try: () => new URL(input.url), catch: toError });
        if (input.http2) {
          if (!network?.connectHttp2) {
            return yield* Effect.fail(transportError('Host HTTP/2 transport unavailable'));
          }
          const hostNetwork = network;
          return yield* Effect.gen(function* () {
            const connected = yield* Effect.tryPromise({
              try: () => hostNetwork.connectHttp2!(url.origin, controller.signal),
              catch: toError,
            });
            session = connected;
            if (finished) {
              yield* closeSessionChecked;
              return yield* Effect.interrupt;
            }
            const response = yield* Effect.tryPromise({
              try: () =>
                connected.request(
                  new Request(input.url, {
                    method: 'POST',
                    headers: input.headers,
                    body: input.body,
                    signal: controller.signal,
                  }),
                ),
              catch: toError,
            });
            if (finished) {
              yield* closeSessionChecked;
              return yield* Effect.interrupt;
            }
            const withinLimit = yield* readBoundedText(response, pushChunk);
            yield* closeSessionChecked;
            if (!withinLimit) return yield* Effect.fail(transportError('Push response too large'));
            return { status: response.status, body: decoder.decode(concatBytes(chunks, size)) };
          }).pipe(Effect.catch((error) => closeSessionChecked.pipe(Effect.andThen(Effect.fail(error)))));
        }

        if (!network?.fetch) {
          return yield* Effect.fail(transportError('Host HTTP transport unavailable'));
        }
        const hostNetwork = network;
        const response = yield* Effect.tryPromise({
          try: () =>
            hostNetwork.fetch!(input.url, {
              method: 'POST',
              headers: input.headers,
              body: input.body,
              signal: controller.signal,
            }),
          catch: toError,
        });
        if (finished) return yield* Effect.interrupt;
        const withinLimit = yield* readBoundedText(response, pushChunk);
        if (!withinLimit) return yield* Effect.fail(transportError('Push response too large'));
        return { status: response.status, body: decoder.decode(concatBytes(chunks, size)) };
      });

      const deadline: Effect.Effect<never, NotificationOperationError> = Effect.sleep(input.timeoutMs).pipe(
        Effect.andThen(
          Effect.suspend(() => {
            if (!finished) {
              const closing = closeSession();
              finished = true;
              controller.abort();
              if (closing) void closing.catch(() => undefined);
            }
            return Effect.fail(transportError('Push request timed out'));
          }),
        ),
      );

      pending.add(cancel);
      return runEffect(
        Effect.raceFirst(work, Effect.raceFirst(deadline, Deferred.await(cancelDeferred))).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              finished = true;
              pending.delete(cancel);
              controller.abort();
            }),
          ),
        ),
      ).catch((error: unknown) => {
        if (error instanceof NotificationOperationError && error.cause instanceof Error) {
          return Promise.reject(error.cause);
        }
        return Promise.reject(error instanceof Error ? error : new Error('Push request failed'));
      });
    },
    close() {
      for (const cancel of pending) cancel();
    },
  };
}
