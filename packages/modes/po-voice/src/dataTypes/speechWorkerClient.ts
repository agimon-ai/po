import { Context, Data, Deferred, Effect, Scheduler, Semaphore } from 'effect';

import { rethrowVoiceCause, voiceErrorFailure, voiceFailureError, VoiceRefusal } from './voiceBoundaryFailure';

export interface SpeechWorker {
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event: { message?: string }) => void) | null;
  postMessage(message: unknown, transfer?: ArrayBuffer[]): void;
  terminate(): void;
}

interface WorkerReply {
  id: number;
  result?: unknown;
  error?: string;
}

const runDetection = Effect.runPromiseWith(Context.make(Scheduler.Scheduler, new Scheduler.MixedScheduler('sync')));

const WORKER_RESPONSE_TIMEOUT_MS = 5_000;

export class WorkerResponseTimeoutError extends Data.TaggedError('WorkerResponseTimeoutError')<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

function isWorkerReply(value: unknown): value is WorkerReply {
  return typeof value === 'object' && value !== null && Number.isSafeInteger((value as { id?: unknown }).id);
}

export abstract class SpeechWorkerClient {
  #nextRequestId = 0;
  protected generation = 0;
  private readonly permit = Semaphore.makeUnsafe(1);
  private readonly pending = new Map<number, Deferred.Deferred<unknown, Error>>();
  private closed = false;
  #failure: Error | undefined;

  readonly #responseTimeoutMs: number;
  public constructor(
    private readonly worker: SpeechWorker,
    private readonly onTerminalFailure: () => void = () => undefined,
    responseTimeoutMs = WORKER_RESPONSE_TIMEOUT_MS,
  ) {
    this.#responseTimeoutMs = responseTimeoutMs;
    worker.onmessage = (event) => {
      if (!isWorkerReply(event.data)) {
        this.failTerminal(new Error('Silero worker returned a malformed response.'));
        return;
      }
      const pending = this.pending.get(event.data.id);
      if (pending === undefined) return;
      if (event.data.error !== undefined) this.failTerminal(new Error(event.data.error));
      else {
        Deferred.doneUnsafe(pending, Effect.succeed(event.data.result));
      }
    };
    worker.onerror = (event) => this.failTerminal(new Error(event.message || 'Silero worker failed.'));
  }

  public async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.generation += 1;
    this.worker.onmessage = null;
    this.worker.onerror = null;
    this.worker.terminate();
    this.failAll(new Error('Silero worker closed.'));
  }

  protected request(message: Record<string, unknown>, transfer?: ArrayBuffer[]): Promise<unknown> {
    return runDetection(
      this.permit.withPermit(
        Effect.gen({ self: this }, function* () {
          if (this.closed)
            return yield* Effect.fail(this.#failure ?? new VoiceRefusal({ message: 'Silero worker is closed.' }));
          const id = ++this.#nextRequestId;
          const reply = Deferred.makeUnsafe<unknown, Error>();
          this.pending.set(id, reply);
          return yield* Effect.try({
            try: () => this.worker.postMessage({ id, ...message }, transfer),
            catch: voiceErrorFailure,
          }).pipe(
            Effect.andThen(Deferred.await(reply)),
            Effect.timeoutOrElse({
              duration: this.#responseTimeoutMs,
              orElse: () =>
                Effect.fail(new WorkerResponseTimeoutError({ message: 'Silero worker response timed out.' })),
            }),
            Effect.ensuring(Effect.sync(() => this.pending.delete(id))),
            Effect.tapError((error) => Effect.sync(() => this.failTerminal(voiceFailureError(error)))),
          );
        }),
      ),
    ).catch(rethrowVoiceCause);
  }

  protected failTerminal(error: Error): void {
    if (this.closed) return;
    this.#failure = error;
    this.closed = true;
    this.generation += 1;
    this.worker.onmessage = null;
    this.worker.onerror = null;
    this.worker.terminate();
    this.failAll(error);
    this.onTerminalFailure();
  }
  private failAll(error: Error): void {
    for (const pending of this.pending.values()) Deferred.doneUnsafe(pending, Effect.fail(error));
    this.pending.clear();
  }
}
