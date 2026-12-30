import { decodeBase64, encodeBase64, t } from '@agimon-ai/po-core/native';
import { clientMetadata, type SealedTransport } from '@agimon-ai/po-web-security/browser';
import { Data, Deferred, Effect, Exit } from 'effect';

import { SealedChannelRetiredError, UnterminatedExchangeAbortError } from '../dataTypes/remoteHttpErrors';
import '../services/byteCodec';
import { nativeLogger } from '../services/nativeLogger';

/** Expo installs a WHATWG URL implementation. Do not use the older RN URL shim. */
export function remoteOrigin(input: string): string {
  const url = new URL(input);
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('Expected an HTTPS tunnel origin without credentials or a path.');
  }
  return url.origin;
}

function rootPath(path: string): string {
  // oxlint-disable-next-line no-control-regex -- Reject control bytes at the URL trust boundary.
  if (!path.startsWith('/') || path.startsWith('//') || /[\\#\u0000-\u0020]/u.test(path)) {
    throw new Error('Expected a root-relative remote path.');
  }
  return path;
}

/** Read when it is thrown, so it follows the language. */
const unreachable = () =>
  t(
    'native.remoteHttp.unreachable',
    'Po on your computer is not reachable. Check that Po is running with remote access on, then try again.',
  );

export interface TransportProgress {
  onHeaders?: () => void;
  onBodyProgress?: () => void;
}

export const TRANSPORT_PROGRESS = Symbol.for('po.transportProgress');

export function attachTransportProgress(init: RequestInit, progress?: TransportProgress): RequestInit {
  if (progress) {
    Object.defineProperty(init, TRANSPORT_PROGRESS, {
      value: progress,
      enumerable: false,
      configurable: true,
    });
  }
  return init;
}

export function readTransportProgress(init?: RequestInit): TransportProgress | undefined {
  if (!init || typeof init !== 'object') return undefined;
  return (init as unknown as Record<symbol, TransportProgress | undefined>)[TRANSPORT_PROGRESS];
}

const SEALED_MAX_BYTES = 8 * 1024 * 1024;
const DEFAULT_SEALED_QUEUE_WAIT_MS = 15_000;
const DEFAULT_SEALED_EXCHANGE_TIMEOUT_MS = 30_000;
const DEFAULT_SEALED_MAX_CONCURRENT = 8;

export interface SealedHttpOptions {
  defaultQueueWaitMs?: number;
  defaultTimeoutMs?: number;
  maxConcurrent?: number;
  onChannelRetired?: (reason: Error) => void;
}

function abortError(reason: unknown): Error {
  if (reason instanceof Error) return reason;
  return new Error(typeof reason === 'string' ? reason : 'The request was aborted.', { cause: reason });
}

class SealedHttpEffectError extends Data.TaggedError('SealedHttpEffectError')<{
  readonly cause: unknown;
}> {}

const runSealedHttpEffect = <T>(effect: Effect.Effect<T, SealedHttpEffectError>): Promise<T> =>
  Effect.runPromise(effect).catch((error: unknown) => {
    if (error instanceof SealedHttpEffectError) throw error.cause;
    throw error;
  });

async function readOuterResponseText(
  response: Response,
  signal: AbortSignal | undefined,
  onBodyProgress?: () => void,
): Promise<string> {
  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const aborted = Deferred.makeUnsafe<never, SealedHttpEffectError>();
    let onAbort: (() => void) | undefined;
    if (signal) {
      if (signal.aborted) {
        Deferred.doneUnsafe(aborted, Exit.fail(new SealedHttpEffectError({ cause: abortError(signal.reason) })));
      } else {
        onAbort = () => {
          const reason = abortError(signal.reason);
          void reader.cancel(reason).catch((error: unknown) => {
            if (
              error === reason ||
              error === signal.reason ||
              (error instanceof Error && error.name === 'AbortError')
            ) {
              return;
            }
            nativeLogger.debug('Sealed HTTP reader cancel failed:', error);
          });
          Deferred.doneUnsafe(aborted, Exit.fail(new SealedHttpEffectError({ cause: reason })));
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }
    }
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const step = await runSealedHttpEffect(
          Effect.tryPromise({
            try: () => reader.read(),
            catch: (cause) => new SealedHttpEffectError({ cause }),
          }).pipe(Effect.raceFirst(Deferred.await(aborted))),
        );
        if (step.done) break;
        const chunk = step.value;
        if (chunk && chunk.byteLength > 0) {
          total += chunk.byteLength;
          if (total > SEALED_MAX_BYTES) {
            const overflow = new Error('Sealed HTTP response exceeds the size limit.');
            void reader
              .cancel(overflow)
              .catch((error: unknown) => nativeLogger.debug('Sealed HTTP reader overflow cancel failed:', error));
            throw overflow;
          }
          chunks.push(chunk);
          onBodyProgress?.();
        }
      }
    } finally {
      if (onAbort) signal?.removeEventListener('abort', onAbort);
      reader.releaseLock();
    }
    const joined = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      joined.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return new TextDecoder().decode(joined);
  }
  const waitForAbort = Effect.callback<never, SealedHttpEffectError>((resume) => {
    if (!signal) return;
    if (signal.aborted) {
      resume(Effect.fail(new SealedHttpEffectError({ cause: abortError(signal.reason) })));
      return;
    }
    const onAbort = () => resume(Effect.fail(new SealedHttpEffectError({ cause: abortError(signal.reason) })));
    signal.addEventListener('abort', onAbort, { once: true });
    return Effect.sync(() => {
      signal.removeEventListener('abort', onAbort);
    });
  });
  const text = await runSealedHttpEffect(
    Effect.tryPromise({
      try: () => response.text(),
      catch: (cause) => new SealedHttpEffectError({ cause }),
    }).pipe(Effect.raceFirst(waitForAbort)),
  );
  if (text.length > SEALED_MAX_BYTES) throw new Error('Sealed HTTP response exceeds the size limit.');
  return text;
}

/** Pass expo/fetch, whose native implementation refuses redirects before following them. */
export function createRemoteHttp(originInput: string, fetcher: typeof fetch, relay = false) {
  const origin = remoteOrigin(originInput);
  let deviceCookie: string | undefined;
  async function direct(
    path: string,
    body?: unknown,
    signal?: AbortSignal,
    progress?: TransportProgress,
  ): Promise<Response> {
    rootPath(path);
    if (
      !/^\/api\/remote\/(?:pair(?:\/status\?request=[\w%-]+)?|channel|request|device-auth\/(?:challenge|authenticate))$/u.test(
        path,
      )
    ) {
      throw new Error(
        'Only pairing, device authentication, channel establishment and the sealed gateway may be unsealed.',
      );
    }
    const url = `${origin}${path}`;
    // The tunnel listener's CSRF guard requires Origin to equal the public tunnel origin on every POST.
    const headers = new Headers({ Origin: origin });
    const metadata = path === '/api/remote/request' ? undefined : clientMetadata();
    if (metadata) headers.set('x-po-client-metadata', metadata);
    if (deviceCookie) headers.set('Cookie', deviceCookie);
    if (body !== undefined) headers.set('Content-Type', 'application/json');
    const response = await fetcher(
      url,
      attachTransportProgress(
        {
          method: body === undefined ? 'GET' : 'POST',
          headers,
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          credentials: 'omit',
          redirect: 'error',
          signal,
        },
        progress,
      ),
    );
    if (
      response.redirected ||
      (response.url && response.url !== url) ||
      (response.status >= 300 && response.status < 400)
    ) {
      throw new Error('The tunnel redirected the request.');
    }
    // Po's own routes answer JSON even when they refuse. A failed reply that is not JSON came from
    // something else on the path, such as the tunnel's error page while Po or its tunnel is down.
    if (!response.ok && !(response.headers.get('content-type') ?? '').includes('application/json')) {
      throw new Error(unreachable());
    }
    const cookie = response.headers.get('set-cookie')?.match(/(?:^|,\s*)__Host-po_device=([A-Za-z0-9_-]*)(?:;|$)/u);
    if (cookie) deviceCookie = cookie[1] ? `__Host-po_device=${cookie[1]}` : undefined;
    return response;
  }
  return {
    origin,
    direct,
    cookie: () => deviceCookie,
    stream: relay
      ? async (proof: string, body?: string | Uint8Array, signal?: AbortSignal) => {
          if (!deviceCookie) throw new Error('A paired device is required.');
          const url = `${origin}/api/remote/request`;
          const response = await fetcher(url, {
            method: 'POST',
            headers: { Origin: origin, Cookie: deviceCookie, 'x-po-relay-request': proof },
            credentials: 'omit',
            redirect: 'error',
            signal,
            body: typeof body === 'string' ? body : body ? Uint8Array.from(body).buffer : undefined,
          });
          if (
            response.redirected ||
            (response.url && response.url !== url) ||
            response.headers.get('x-po-relay-response') !== '1'
          ) {
            await response.body?.cancel();
            throw Object.assign(new Error(`Sealed relay HTTP failed (${response.status}).`), {
              status: response.status,
            });
          }
          return response;
        }
      : undefined,
    clear: () => {
      deviceCookie = undefined;
    },
  };
}

export type RemoteHttp = ReturnType<typeof createRemoteHttp>;

export interface SealedHttpRequest {
  method: string;
  target: string;
  headers?: readonly (readonly [string, string])[];
  /** UTF-8 text or raw bytes; sent base64-encoded inside the sealed envelope. */
  body?: string | Uint8Array;
  signal?: AbortSignal;
  /** Pre-upgrade probes skip ahead of undispatched background waiters without reordering sealed exchanges. */
  priority?: 'high' | 'normal';
  /** Maximum time to wait in queue before dispatch. */
  queueWaitMs?: number;
  /** End-to-end deadline covering headers and buffered body read (or headers for relay streams). */
  timeoutMs?: number;
  onQueued?: () => void;
  onDispatch?: () => void;
  onHeaders?: () => void;
  onBodyProgress?: () => void;
}

export type SealedHttpClient = ((request: SealedHttpRequest) => Promise<Response>) & {
  onRetired?: (listener: (reason: Error) => void) => () => void;
  isRetired?: () => boolean;
};

interface QueuedWaiter {
  request: SealedHttpRequest;
  priority: 'high' | 'normal';
  resolve: (response: Response) => void;
  reject: (error: Error) => void;
  cancelWait: () => void;
}

function combineSignals(signals: readonly (AbortSignal | undefined)[]): {
  signal: AbortSignal;
  cleanup: () => void;
} {
  const active = signals.filter((s): s is AbortSignal => s !== undefined);
  const controller = new AbortController();
  const cleanups: Array<() => void> = [];
  for (const s of active) {
    if (s.aborted) {
      controller.abort(s.reason);
      return { signal: controller.signal, cleanup: () => {} };
    }
    const onAbort = () => controller.abort(s.reason);
    s.addEventListener('abort', onAbort, { once: true });
    cleanups.push(() => s.removeEventListener('abort', onAbort));
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      for (const fn of cleanups) fn();
    },
  };
}

const ABORT_SETTLE_GRACE_MS = 100;

function raceWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return Effect.runPromise(
    Effect.callback<T, unknown>((resume) => {
      let settled = false;
      let graceTimer: ReturnType<typeof setTimeout> | undefined;
      const cleanup = () => {
        if (graceTimer !== undefined) {
          clearTimeout(graceTimer);
          graceTimer = undefined;
        }
        signal.removeEventListener('abort', onAbort);
      };
      const onAbort = () => {
        if (settled || graceTimer !== undefined) return;
        // Allow abort-honoring fetches to reject cleanly before treating the exchange as hung.
        graceTimer = setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanup();
          resume(Effect.fail(new UnterminatedExchangeAbortError({ cause: abortError(signal.reason) })));
        }, ABORT_SETTLE_GRACE_MS);
      };
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener('abort', onAbort, { once: true });
      }
      promise.then(
        (value) => {
          if (settled) return;
          settled = true;
          cleanup();
          resume(Effect.succeed(value));
        },
        (error: unknown) => {
          if (settled) return;
          settled = true;
          cleanup();
          resume(Effect.fail(error));
        },
      );
      return Effect.sync(() => {
        settled = true;
        cleanup();
      });
    }),
  );
}

/** Dispatch sealed HTTP exchanges with bounded concurrency matching the channel's replay window. */
export function createSealedHttp(
  http: RemoteHttp,
  channel: SealedTransport,
  options: SealedHttpOptions = {},
): SealedHttpClient {
  const defaultQueueWaitMs = options.defaultQueueWaitMs ?? DEFAULT_SEALED_QUEUE_WAIT_MS;
  const defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_SEALED_EXCHANGE_TIMEOUT_MS;
  const replayWindow = channel.replayWindow?.() ?? 1;
  const defaultConcurrency = replayWindow > 1 ? Math.min(DEFAULT_SEALED_MAX_CONCURRENT, replayWindow) : 1;
  const maxConcurrent = Math.max(1, Math.floor(options.maxConcurrent ?? defaultConcurrency));
  const retiredListeners = new Set<(reason: Error) => void>();
  if (options.onChannelRetired) retiredListeners.add(options.onChannelRetired);

  let retiredError: SealedChannelRetiredError | undefined;
  let inFlight = 0;
  const highQueue: QueuedWaiter[] = [];
  const normalQueue: QueuedWaiter[] = [];

  const retireChannel = (cause: unknown): SealedChannelRetiredError => {
    if (retiredError) return retiredError;
    const error = new SealedChannelRetiredError({
      message: cause instanceof Error ? cause.message : 'Sealed HTTP channel retired after an incomplete exchange.',
      cause,
    });
    retiredError = error;
    if ('reset' in channel && typeof (channel as { reset?: () => void }).reset === 'function') {
      (channel as { reset: () => void }).reset();
    }
    const pending = [...highQueue.splice(0), ...normalQueue.splice(0)];
    for (const waiter of pending) {
      waiter.cancelWait();
      waiter.reject(error);
    }
    for (const listener of retiredListeners) listener(error);
    return error;
  };

  const exchange = async ({
    method,
    target,
    headers = [],
    body,
    signal,
    timeoutMs,
    onDispatch,
    onHeaders,
    onBodyProgress,
  }: SealedHttpRequest): Promise<Response> => {
    if (retiredError) throw retiredError;
    if (signal?.aborted) throw abortError(signal.reason);
    onDispatch?.();
    if (!channel.active() || !http.cookie()) throw new Error('A paired sealed HTTP channel is required.');
    rootPath(target);
    const innerHeaders = headers
      .filter(([name]) => name.toLowerCase() !== 'x-po-client-metadata')
      .map(([name, value]) => [name, value]);
    const pathname = new URL(target, http.origin).pathname;
    const metadata =
      /^\/api(?:\/|$)/u.test(pathname) && !pathname.startsWith('/api/web-plugins/') ? clientMetadata() : undefined;
    if (metadata) innerHeaders.push(['x-po-client-metadata', metadata]);
    const request: Record<string, unknown> = {
      v: 1,
      method: method.toUpperCase(),
      target,
      headers: innerHeaders,
    };
    const needsBufferedProof =
      pathname.startsWith('/api/network/') ||
      innerHeaders.some(([name]) =>
        ['x-po-identity-token', 'x-po-federation-envelope', 'x-po-federation-grant'].includes(name!.toLowerCase()),
      );

    const deadlineController = new AbortController();
    const effectiveTimeoutMs = timeoutMs ?? defaultTimeoutMs;
    const deadlineTimer = setTimeout(() => {
      deadlineController.abort(new Error('Sealed HTTP exchange timed out.'));
    }, effectiveTimeoutMs);
    const { signal: exchangeSignal, cleanup: cleanupSignals } = combineSignals([signal, deadlineController.signal]);

    let sealed = false;
    try {
      if (exchangeSignal.aborted) throw abortError(exchangeSignal.reason);
      // Select the representation before sending. A refusal never triggers a retry of a write.
      if (http.stream && (body === undefined || !needsBufferedProof)) {
        sealed = true;
        const proof = await raceWithSignal(channel.sealText(JSON.stringify(request)), exchangeSignal);
        if (retiredError) throw retiredError;
        // Stream body keeps its own lifetime once headers arrive; exchangeSignal bounds header arrival.
        const response = await raceWithSignal(http.stream(proof, body, exchangeSignal), exchangeSignal);
        if (retiredError) {
          void response.body
            ?.cancel()
            .catch((error: unknown) => nativeLogger.debug('Retired relay stream cancel failed:', error));
          throw retiredError;
        }
        onHeaders?.();
        return response;
      }
      if (body !== undefined)
        request.body = encodeBase64(typeof body === 'string' ? new TextEncoder().encode(body) : body);
      if (exchangeSignal.aborted) throw abortError(exchangeSignal.reason);
      sealed = true;
      const envelope = await raceWithSignal(channel.sealText(JSON.stringify(request)), exchangeSignal);
      if (retiredError) throw retiredError;
      let headersNotified = false;
      const notifyHeaders = () => {
        if (!headersNotified) {
          headersNotified = true;
          onHeaders?.();
        }
      };
      const response = await raceWithSignal(
        http.direct('/api/remote/request', JSON.parse(envelope), exchangeSignal, {
          onHeaders: notifyHeaders,
          onBodyProgress,
        }),
        exchangeSignal,
      );
      if (retiredError) throw retiredError;
      if (!response.ok)
        throw Object.assign(new Error(`Sealed HTTP failed (${response.status}).`), { status: response.status });
      notifyHeaders();
      const text = await raceWithSignal(
        readOuterResponseText(response, exchangeSignal, onBodyProgress),
        exchangeSignal,
      );
      if (retiredError) throw retiredError;
      const plaintext = await raceWithSignal(channel.openText(text), exchangeSignal);
      if (retiredError) throw retiredError;
      if (plaintext === undefined) throw new Error('Sealed HTTP verification failed.');
      const decoded: unknown = JSON.parse(plaintext);
      if (typeof decoded !== 'object' || decoded === null) throw new Error('Invalid sealed HTTP response.');
      const value = decoded as Record<string, unknown>;
      if (
        value.v !== 1 ||
        !Number.isInteger(value.status) ||
        typeof value.status !== 'number' ||
        value.status < 200 ||
        value.status > 599 ||
        typeof value.body !== 'string' ||
        !Array.isArray(value.headers) ||
        !value.headers.every(
          (header: unknown) =>
            Array.isArray(header) && header.length === 2 && header.every((part: unknown) => typeof part === 'string'),
        )
      ) {
        throw new Error('Invalid sealed HTTP response.');
      }
      const bytes = decodeBase64(value.body);
      const empty = [204, 205, 304].includes(value.status);
      const result = new Response(empty ? null : bytes, {
        status: value.status,
        headers: value.headers as [string, string][],
      });
      // React Native's Response polyfill reads a byte body as one character per
      // byte, so text and json (which reads through text) decode UTF-8 here.
      // arrayBuffer keeps the raw bytes.
      return Object.assign(result, { text: async () => (empty ? '' : new TextDecoder().decode(bytes)) });
    } catch (error) {
      if (sealed && error instanceof UnterminatedExchangeAbortError) {
        throw retireChannel(error.cause ?? error);
      }
      throw error instanceof Error ? error : new Error(String(error), { cause: error });
    } finally {
      clearTimeout(deadlineTimer);
      cleanupSignals();
    }
  };

  const pump = () => {
    while (inFlight < maxConcurrent) {
      const next = highQueue.shift() ?? normalQueue.shift();
      if (!next) return;
      next.cancelWait();
      inFlight += 1;
      void exchange(next.request).then(
        (response) => {
          inFlight -= 1;
          next.resolve(response);
          pump();
        },
        (error: unknown) => {
          inFlight -= 1;
          next.reject(error instanceof Error ? error : new Error(String(error)));
          pump();
        },
      );
    }
  };

  const client: SealedHttpClient = (request: SealedHttpRequest): Promise<Response> => {
    request.onQueued?.();
    if (retiredError) return Promise.reject(retiredError);
    if (request.signal?.aborted) return Promise.reject(abortError(request.signal.reason));

    const priority = request.priority ?? 'normal';
    const queueList = priority === 'high' ? highQueue : normalQueue;
    const waitMs = request.queueWaitMs ?? defaultQueueWaitMs;

    return runSealedHttpEffect(
      Effect.callback<Response, SealedHttpEffectError>((resume) => {
        let settled = false;
        let onAbort: (() => void) | undefined;
        let waitTimer: ReturnType<typeof setTimeout> | undefined;

        const cancelWait = () => {
          if (waitTimer !== undefined) {
            clearTimeout(waitTimer);
            waitTimer = undefined;
          }
          if (onAbort) {
            request.signal?.removeEventListener('abort', onAbort);
            onAbort = undefined;
          }
        };

        const removeFromQueue = () => {
          const idx = queueList.indexOf(waiter);
          if (idx !== -1) queueList.splice(idx, 1);
        };

        const failBeforeDispatch = (error: Error) => {
          if (settled) return;
          settled = true;
          cancelWait();
          removeFromQueue();
          resume(Effect.fail(new SealedHttpEffectError({ cause: error })));
        };

        const waiter: QueuedWaiter = {
          request,
          priority,
          resolve: (response) => {
            if (settled) return;
            settled = true;
            resume(Effect.succeed(response));
          },
          reject: (error) => {
            if (settled) return;
            settled = true;
            resume(Effect.fail(new SealedHttpEffectError({ cause: error })));
          },
          cancelWait,
        };

        if (request.signal) {
          onAbort = () => failBeforeDispatch(abortError(request.signal!.reason));
          request.signal.addEventListener('abort', onAbort, { once: true });
        }
        waitTimer = setTimeout(() => {
          failBeforeDispatch(new Error('Sealed HTTP queue wait timed out.'));
        }, waitMs);

        queueList.push(waiter);
        pump();

        return Effect.sync(() => {
          if (!settled) {
            settled = true;
            cancelWait();
            removeFromQueue();
          }
        });
      }),
    );
  };

  client.onRetired = (listener) => {
    retiredListeners.add(listener);
    return () => {
      retiredListeners.delete(listener);
    };
  };
  client.isRetired = () => retiredError !== undefined;

  return client;
}
