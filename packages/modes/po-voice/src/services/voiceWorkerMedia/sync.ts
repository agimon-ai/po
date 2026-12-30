import { Context, Deferred, Effect, Fiber, Result } from 'effect';

import { WorkerMediaError } from '../../dataTypes/voiceServiceErrors';
import type { IVoiceMediaHostConnection } from '../../types';
import { copyAudio } from '../voiceBytes';
import { defaultVoiceLogger, type VoiceLogger } from '../voiceLogger';

type CaptureHost = Pick<IVoiceMediaHostConnection, 'startCapture' | 'readCapture' | 'stopCapture' | 'abortCapture'>;
type MediaCall = { id: number; method: keyof CaptureHost; args: unknown[] };

export interface VoiceWorkerMediaPort {
  on(event: 'close', listener: () => void): unknown;
  on(event: 'message', listener: (value: unknown) => void): unknown;
  once(event: 'close', listener: () => void): unknown;
  off(event: 'close', listener: () => void): unknown;
  off(event: 'message', listener: (value: unknown) => void): unknown;
  postMessage(value: unknown): void;
  close(): void;
}

// Both ends of this isolated MessagePort are external callback boundaries.
const runMedia = Effect.runPromiseWith(Context.empty());
const onMedia = Effect.runForkWith(Context.empty());
const mediaError = (cause: unknown) =>
  new WorkerMediaError({ message: cause instanceof Error ? cause.message : String(cause), cause });
const mediaIo = <A>(action: () => Promise<A>) => Effect.tryPromise({ try: action, catch: mediaError });
// Allow the client connection and first-frame grace periods before failing a lost reply.
const MEDIA_DEADLINE_MS = 30_000;

/** A dedicated worker port carries capture data, separate from the audio-free worker control protocol. */
export function serveVoiceWorkerMedia(
  port: VoiceWorkerMediaPort,
  host: IVoiceMediaHostConnection,
  logger: VoiceLogger = defaultVoiceLogger,
): () => Promise<void> {
  const acquisitions = new Set<Fiber.Fiber<void>>();
  let closing: Promise<void> | undefined;
  let releaseFailure: WorkerMediaError | undefined;
  const captures = new Set<string>();
  // A session worker may rearm or recover, but not on a replacement browser's microphone.
  let autonomousLease: AbortSignal | undefined;
  let stoppedCapture: string | undefined;
  const lifetime = new AbortController();
  let closed = false;
  const receive = (message: unknown) => {
    const call = message as MediaCall;
    if (closed || !Number.isSafeInteger(call?.id) || !Array.isArray(call.args)) return;
    const run = Effect.gen(function* () {
      const id = call.args[0];
      if (typeof id !== 'string')
        return yield* Effect.fail(new WorkerMediaError({ message: 'Invalid worker capture id.' }));
      if (call.method === 'startCapture') {
        if (captures.has(id)) return yield* Effect.fail(new WorkerMediaError({ message: 'Duplicate worker capture.' }));
        stoppedCapture = undefined;
        captures.add(id);
        // A provider can grant capture after shutdown. Keep observing acquisition for late cleanup.
        const configuration = call.args[1] as Parameters<CaptureHost['startCapture']>[1];
        const control = yield* mediaIo(() => {
          if (configuration.mode === 'autonomous') {
            autonomousLease ??= host.captureLease?.();
            autonomousLease?.throwIfAborted();
          }
          return host.startCapture(id, configuration);
        }).pipe(
          Effect.onError(() =>
            Effect.sync(() => {
              captures.delete(id);
            }),
          ),
        );
        if (closed || !captures.has(id)) {
          yield* mediaIo(() => host.abortCapture(id)).pipe(
            Effect.tapError((error) =>
              Effect.sync(() => {
                releaseFailure ??= error;
              }),
            ),
          );
        }
        return control;
      }
      // A stopped poll already released the recorder. Recovery still requests an abort
      // before rearming. Acknowledge only this worker's last stop on its original lease.
      if (call.method === 'abortCapture' && stoppedCapture === id && autonomousLease && !autonomousLease.aborted) {
        stoppedCapture = undefined;
        return undefined;
      }
      if (!captures.has(id))
        return yield* Effect.fail(new WorkerMediaError({ message: 'Worker does not own this capture.' }));
      if (call.method === 'readCapture') {
        const result = yield* mediaIo(() => host.readCapture(id));
        if (result.state === 'stopped' && captures.delete(id)) stoppedCapture = id;
        return result;
      }
      if (call.method === 'stopCapture') return yield* mediaIo(() => host.stopCapture(id));
      if (call.method === 'abortCapture') {
        yield* mediaIo(() => host.abortCapture(id));
        captures.delete(id);
        return undefined;
      }
      return yield* Effect.fail(new WorkerMediaError({ message: 'Invalid worker media operation.' }));
    });
    const fiber = onMedia(
      run.pipe(
        Effect.match({
          onSuccess: (value) => {
            if (!closed) port.postMessage({ id: call.id, value });
          },
          onFailure: (error) => {
            if (!closed) port.postMessage({ id: call.id, error: error.message });
          },
        }),
      ),
      // Only a pending acquisition must survive disconnect to dispose a late grant.
      call.method === 'startCapture' ? undefined : { signal: lifetime.signal },
    );
    if (call.method === 'startCapture') {
      acquisitions.add(fiber);
      fiber.addObserver(() => acquisitions.delete(fiber));
    }
  };
  const close = (): Promise<void> => {
    if (closing) return closing;
    closed = true;
    lifetime.abort();
    port.off('message', receive);
    port.off('close', close);
    const owned = [...captures];
    captures.clear();
    port.close();
    closing = runMedia(
      Effect.gen(function* () {
        const releases = yield* Effect.forEach(owned, (id) => Effect.result(mediaIo(() => host.abortCapture(id))), {
          concurrency: 'unbounded',
        });
        yield* Fiber.awaitAll([...acquisitions]);
        if (releaseFailure) return yield* Effect.fail(releaseFailure);
        for (const release of releases) if (Result.isFailure(release)) return yield* Effect.fail(release.failure);
      }),
    );
    // Port and worker exit listeners cannot await. Preserve the rejection for shutdown.
    void closing.catch(() => logger.warn('Voice worker capture release failed.'));
    return closing;
  };
  port.on('message', receive);
  port.once('close', close);
  return close;
}

export function connectVoiceWorkerMedia(port: VoiceWorkerMediaPort, signal?: AbortSignal): IVoiceMediaHostConnection {
  let sequence = 0;
  let closed = false;
  const pending = new Map<number, Deferred.Deferred<unknown, WorkerMediaError>>();
  const receive = (message: unknown) => {
    const response = message as { id: number; value?: unknown; error?: string };
    const request = pending.get(response?.id);
    if (!request) return;
    pending.delete(response.id);
    Deferred.doneUnsafe(
      request,
      typeof response.error === 'string'
        ? Effect.fail(new WorkerMediaError({ message: response.error }))
        : Effect.succeed(response.value),
    );
  };
  const close = () => {
    if (closed) return;
    closed = true;
    port.off('message', receive);
    port.off('close', close);
    signal?.removeEventListener('abort', close);
    for (const request of pending.values())
      Deferred.doneUnsafe(request, Effect.fail(new WorkerMediaError({ message: 'Worker media transport closed.' })));
    pending.clear();
    port.close();
  };
  port.on('message', receive);
  port.once('close', close);
  signal?.addEventListener('abort', close, { once: true });
  if (signal?.aborted) close();
  const call = <T>(method: keyof CaptureHost, ...args: unknown[]) =>
    Effect.gen(function* () {
      if (closed) return yield* Effect.fail(new WorkerMediaError({ message: 'Worker media transport closed.' }));
      const id = ++sequence;
      const reply = yield* Deferred.make<unknown, WorkerMediaError>();
      pending.set(id, reply);
      return (yield* Effect.try({ try: () => port.postMessage({ id, method, args }), catch: mediaError }).pipe(
        Effect.andThen(Deferred.await(reply)),
        Effect.timeoutOrElse({
          duration: MEDIA_DEADLINE_MS,
          orElse: () =>
            Effect.suspend(() => {
              // A lost acquisition reply leaves ownership uncertain. Closing the dedicated
              // channel triggers host cleanup, including a possible late microphone grant.
              if (method === 'startCapture') close();
              return Effect.fail(new WorkerMediaError({ message: 'Worker media request timed out.' }));
            }),
        }),
        Effect.ensuring(
          Effect.sync(() => {
            pending.delete(id);
          }),
        ),
      )) as T;
    });
  const noPlayback = (): Promise<never> =>
    Promise.reject(new WorkerMediaError({ message: 'Playback belongs to the session host.' }));
  return {
    startCapture: (id, config) =>
      runMedia(call<Awaited<ReturnType<CaptureHost['startCapture']>>>('startCapture', id, config)),
    readCapture: (id) =>
      runMedia(
        call<Awaited<ReturnType<CaptureHost['readCapture']>>>('readCapture', id).pipe(
          Effect.map((result) => ({ ...result, pcm: copyAudio(result.pcm) })),
        ),
      ),
    stopCapture: (id) => runMedia(call<void>('stopCapture', id)),
    abortCapture: (id) => runMedia(call<void>('abortCapture', id)),
    startPlayback: noPlayback,
    readPlayback: noPlayback,
    stopPlayback: noPlayback,
    abortPlayback: noPlayback,
  };
}
