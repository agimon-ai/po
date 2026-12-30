/**
 * Standalone bounded server-side recording sink (Effect 4.2.1).
 *
 * Streams recording chunks directly to owned temporary storage in FIFO arrival
 * order without accumulating a second in-memory Blob/chunk array:
 * - Enforces bounded in-flight queue depth (default 4 chunks) and bytes (default 16 MiB)
 * - Enforces maximum total output size (default 512 MiB)
 * - Single-flight finalization and abort
 * - Rejects late writes once finalizing, finalized, aborted, or failed
 * - Removes only the owned temporary path on write failure, commit failure, or abort
 *   after any active storage operation has settled (preventing late writes)
 *
 * Pure Effect module: no Node built-ins, no ambient env reads, no host contract coupling.
 */

import { Context, Deferred, Effect, Exit, Layer, Scope } from 'effect';

import { RecordingSinkError } from '../dataTypes/RecordingSinkError.js';

export const DEFAULT_MAX_IN_FLIGHT_CHUNKS = 4;
export const DEFAULT_MAX_IN_FLIGHT_BYTES = 16 * 1024 * 1024;
export const DEFAULT_MAX_OUTPUT_BYTES = 512 * 1024 * 1024;

export type RecordingSinkState = 'open' | 'finalizing' | 'finalized' | 'aborted' | 'failed';

export type RecordingSinkErrorReason =
  | 'invalid-path'
  | 'empty-chunk'
  | 'closed'
  | 'in-flight-chunks-exceeded'
  | 'in-flight-bytes-exceeded'
  | 'output-size-exceeded'
  | 'write-failed'
  | 'commit-failed';

export interface RecordingSinkLimits {
  /** Maximum chunks queued or actively being written. Finite integer >= 1. */
  readonly maxInFlightChunks?: number;
  /** Maximum bytes queued or actively being written. Finite integer >= 1. */
  readonly maxInFlightBytes?: number;
  /** Maximum total output bytes accepted for the recording. Finite integer >= 1. */
  readonly maxOutputBytes?: number;
}

/**
 * Storage adapter injected by the host / BrowserService wiring.
 * Implementations must only mutate the path arguments provided.
 */
export interface RecordingSinkStorage<E = RecordingSinkError> {
  /** Append chunk bytes to the owned temporary recording path. */
  readonly append: (tempPath: string, chunk: Uint8Array) => Effect.Effect<void, E>;
  /** Atomically commit the owned temporary file to the target output path. */
  readonly commit: (tempPath: string, outputPath: string) => Effect.Effect<void, E>;
  /** Best-effort removal of the owned temporary recording path. */
  readonly remove: (tempPath: string) => Effect.Effect<void, E>;
}

export interface OpenRecordingSinkOptions<E = RecordingSinkError> extends RecordingSinkLimits {
  /** Owned temporary file path for streaming chunks. Must differ from outputPath. */
  readonly tempPath: string;
  /** Final artifact destination path committed on finalize(). */
  readonly outputPath: string;
  /** Injected storage backend. */
  readonly storage: RecordingSinkStorage<E>;
}

export interface RecordingChunkResult {
  readonly chunkBytes: number;
  readonly totalBytes: number;
  readonly chunkCount: number;
}

export interface RecordingFinalizeResult {
  readonly persisted: boolean;
  readonly outputPath: string;
  readonly totalBytes: number;
  readonly chunkCount: number;
}

export interface RecordingSinkSnapshot {
  readonly state: RecordingSinkState;
  readonly tempPath: string;
  readonly outputPath: string;
  readonly inFlightChunks: number;
  readonly inFlightBytes: number;
  readonly writtenChunks: number;
  readonly writtenBytes: number;
  readonly acceptedBytes: number;
  readonly maxInFlightChunks: number;
  readonly maxInFlightBytes: number;
  readonly maxOutputBytes: number;
}

export interface RecordingSinkHandle {
  readonly tempPath: string;
  readonly outputPath: string;
  readonly write: (chunk: Uint8Array) => Effect.Effect<RecordingChunkResult, RecordingSinkError>;
  readonly finalize: Effect.Effect<RecordingFinalizeResult, RecordingSinkError>;
  readonly abort: (reason?: unknown) => Effect.Effect<boolean>;
  readonly snapshot: Effect.Effect<RecordingSinkSnapshot>;
}

export interface RecordingSinkService {
  readonly open: (
    options: Omit<OpenRecordingSinkOptions, 'storage'>,
  ) => Effect.Effect<RecordingSinkHandle, RecordingSinkError>;
  readonly acquire: (
    options: Omit<OpenRecordingSinkOptions, 'storage'>,
  ) => Effect.Effect<RecordingSinkHandle, RecordingSinkError, Scope.Scope>;
}

export class RecordingSink extends Context.Service<RecordingSink, RecordingSinkService>()('browse/RecordingSink') {}

interface PendingChunk {
  readonly bytes: Uint8Array;
  readonly byteLength: number;
  readonly deferred: Deferred.Deferred<RecordingChunkResult, RecordingSinkError>;
}

function validatePositiveInt(value: number, name: string): number {
  if (!Number.isFinite(value) || !Number.isInteger(value) || value < 1) {
    throw new RangeError(`RecordingSink ${name} must be a finite integer >= 1, received ${value}`);
  }
  return value;
}

function validatePaths(tempPath: string, outputPath: string): Effect.Effect<void, RecordingSinkError> {
  const trimmedTemp = tempPath.trim();
  const trimmedOutput = outputPath.trim();
  if (!trimmedTemp || !trimmedOutput) {
    return Effect.fail(
      new RecordingSinkError({
        reason: 'invalid-path',
        message: 'RecordingSink tempPath and outputPath must be non-empty strings.',
        tempPath,
        outputPath,
      }),
    );
  }
  if (trimmedTemp === trimmedOutput) {
    return Effect.fail(
      new RecordingSinkError({
        reason: 'invalid-path',
        message: 'RecordingSink tempPath must differ from outputPath.',
        tempPath,
        outputPath,
      }),
    );
  }
  return Effect.void;
}

/**
 * Create a standalone bounded recording sink handle.
 * Callers must call either `finalize` or `abort`, or use `acquireRecordingSink`
 * to guarantee owned temp cleanup on scope exit.
 */
export function makeRecordingSink<E = RecordingSinkError>(
  options: OpenRecordingSinkOptions<E>,
): Effect.Effect<RecordingSinkHandle, RecordingSinkError> {
  const maxInFlightChunks = validatePositiveInt(
    options.maxInFlightChunks ?? DEFAULT_MAX_IN_FLIGHT_CHUNKS,
    'maxInFlightChunks',
  );
  const maxInFlightBytes = validatePositiveInt(
    options.maxInFlightBytes ?? DEFAULT_MAX_IN_FLIGHT_BYTES,
    'maxInFlightBytes',
  );
  const maxOutputBytes = validatePositiveInt(options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES, 'maxOutputBytes');

  return Effect.gen(function* () {
    yield* validatePaths(options.tempPath, options.outputPath);

    const { tempPath, outputPath, storage } = options;

    let state: RecordingSinkState = 'open';
    let inFlightChunks = 0;
    let inFlightBytes = 0;
    let writtenChunks = 0;
    let writtenBytes = 0;
    let acceptedBytes = 0;
    let tempTouched = false;
    let tempCleaned = false;
    let draining = false;
    let commitStarted = false;
    let fatalError: RecordingSinkError | undefined;

    const queue: PendingChunk[] = [];
    let drainIdleDeferred: Deferred.Deferred<void> | undefined;
    let finalizeDeferred: Deferred.Deferred<RecordingFinalizeResult, RecordingSinkError> | undefined;
    let finalizedResult: RecordingFinalizeResult | undefined;
    let abortDeferred: Deferred.Deferred<boolean> | undefined;

    const closedError = (action: string): RecordingSinkError =>
      fatalError ??
      new RecordingSinkError({
        reason: 'closed',
        message: `Cannot ${action} recording sink in state "${state}".`,
        tempPath,
        outputPath,
      });

    const rejectQueuedChunks = (error: RecordingSinkError): Effect.Effect<void> =>
      Effect.suspend(() => {
        if (queue.length === 0) {
          return Effect.void;
        }
        const pending = queue.splice(0, queue.length);
        for (const item of pending) {
          inFlightChunks = Math.max(0, inFlightChunks - 1);
          inFlightBytes = Math.max(0, inFlightBytes - item.byteLength);
          acceptedBytes = Math.max(writtenBytes + inFlightBytes, acceptedBytes - item.byteLength);
        }
        return Effect.forEach(pending, (item) => Deferred.fail(item.deferred, error), { discard: true });
      });

    const cleanupTempOnce: Effect.Effect<void> = Effect.suspend(() => {
      if (tempCleaned || !tempTouched) {
        return Effect.void;
      }
      tempCleaned = true;
      return storage.remove(tempPath).pipe(Effect.ignore);
    });

    const waitForDrainIdle: Effect.Effect<void> = Effect.suspend(() => {
      if (!draining || !drainIdleDeferred) {
        return Effect.void;
      }
      return Deferred.await(drainIdleDeferred);
    });

    const runDrainLoop: Effect.Effect<void> = Effect.gen(function* () {
      while (queue.length > 0) {
        if (state === 'aborted' || state === 'failed') {
          yield* rejectQueuedChunks(closedError('write to'));
          break;
        }

        const next = queue.shift()!;
        tempTouched = true;

        const exit = yield* Effect.exit(storage.append(tempPath, next.bytes));
        inFlightChunks = Math.max(0, inFlightChunks - 1);
        inFlightBytes = Math.max(0, inFlightBytes - next.byteLength);

        if (Exit.isSuccess(exit)) {
          writtenChunks += 1;
          writtenBytes += next.byteLength;
          yield* Deferred.succeed(next.deferred, {
            chunkBytes: next.byteLength,
            totalBytes: writtenBytes,
            chunkCount: writtenChunks,
          });
        } else {
          const writeError = new RecordingSinkError({
            reason: 'write-failed',
            message: 'Failed to append recording chunk to owned temporary storage.',
            tempPath,
            outputPath,
            cause: exit.cause,
          });
          if (state === 'open' || state === 'finalizing') {
            state = 'failed';
            fatalError = writeError;
          }
          acceptedBytes = writtenBytes + inFlightBytes;
          yield* Deferred.fail(next.deferred, writeError);
          yield* rejectQueuedChunks(writeError);
          yield* cleanupTempOnce;
          break;
        }
      }
    }).pipe(
      Effect.ensuring(
        Effect.suspend(() => {
          draining = false;
          const done = drainIdleDeferred;
          drainIdleDeferred = undefined;
          return done ? Deferred.succeed(done, undefined).pipe(Effect.asVoid) : Effect.void;
        }),
      ),
    );

    const ensureDraining: Effect.Effect<void> = Effect.suspend(() => {
      if (draining || queue.length === 0) {
        return Effect.void;
      }
      draining = true;
      drainIdleDeferred = Deferred.makeUnsafe<void>();
      return Effect.forkDetach(runDrainLoop).pipe(Effect.asVoid);
    });

    const write = (chunk: Uint8Array): Effect.Effect<RecordingChunkResult, RecordingSinkError> =>
      Effect.suspend(() => {
        if (state !== 'open') {
          return Effect.fail(closedError('write to'));
        }
        if (chunk.byteLength === 0) {
          return Effect.fail(
            new RecordingSinkError({
              reason: 'empty-chunk',
              message: 'Recording chunk must not be empty.',
              tempPath,
              outputPath,
            }),
          );
        }
        if (inFlightChunks + 1 > maxInFlightChunks) {
          return Effect.fail(
            new RecordingSinkError({
              reason: 'in-flight-chunks-exceeded',
              message: `In-flight recording chunk limit exceeded (max ${maxInFlightChunks}).`,
              tempPath,
              outputPath,
            }),
          );
        }
        if (inFlightBytes + chunk.byteLength > maxInFlightBytes) {
          return Effect.fail(
            new RecordingSinkError({
              reason: 'in-flight-bytes-exceeded',
              message: `In-flight recording byte limit exceeded (max ${maxInFlightBytes}).`,
              tempPath,
              outputPath,
            }),
          );
        }
        if (acceptedBytes + chunk.byteLength > maxOutputBytes) {
          return Effect.fail(
            new RecordingSinkError({
              reason: 'output-size-exceeded',
              message: `Recording output size limit exceeded (max ${maxOutputBytes}).`,
              tempPath,
              outputPath,
            }),
          );
        }

        const copy = chunk.slice();
        const deferred = Deferred.makeUnsafe<RecordingChunkResult, RecordingSinkError>();
        inFlightChunks += 1;
        inFlightBytes += copy.byteLength;
        acceptedBytes += copy.byteLength;
        queue.push({
          bytes: copy,
          byteLength: copy.byteLength,
          deferred,
        });

        return ensureDraining.pipe(Effect.flatMap(() => Deferred.await(deferred)));
      });

    const runFinalize = (target: Deferred.Deferred<RecordingFinalizeResult, RecordingSinkError>): Effect.Effect<void> =>
      Effect.gen(function* () {
        yield* waitForDrainIdle;

        if (state === 'failed') {
          yield* cleanupTempOnce;
          yield* Deferred.fail(target, closedError('finalize'));
          return;
        }
        if (state === 'aborted') {
          yield* cleanupTempOnce;
          yield* Deferred.fail(target, closedError('finalize'));
          return;
        }

        if (writtenBytes === 0) {
          yield* cleanupTempOnce;
          const emptyResult: RecordingFinalizeResult = {
            persisted: false,
            outputPath,
            totalBytes: 0,
            chunkCount: 0,
          };
          finalizedResult = emptyResult;
          state = 'finalized';
          yield* Deferred.succeed(target, emptyResult);
          return;
        }

        commitStarted = true;
        const commitExit = yield* Effect.exit(storage.commit(tempPath, outputPath));
        if (Exit.isSuccess(commitExit)) {
          tempCleaned = true;
          const result: RecordingFinalizeResult = {
            persisted: true,
            outputPath,
            totalBytes: writtenBytes,
            chunkCount: writtenChunks,
          };
          finalizedResult = result;
          state = 'finalized';
          yield* Deferred.succeed(target, result);
        } else {
          const commitError = new RecordingSinkError({
            reason: 'commit-failed',
            message: 'Failed to commit recording artifact from owned temporary storage.',
            tempPath,
            outputPath,
            cause: commitExit.cause,
          });
          state = 'failed';
          fatalError = commitError;
          yield* cleanupTempOnce;
          yield* Deferred.fail(target, commitError);
        }
      });

    const finalize: Effect.Effect<RecordingFinalizeResult, RecordingSinkError> = Effect.suspend(() => {
      if (state === 'finalized' && finalizedResult) {
        return Effect.succeed(finalizedResult);
      }
      if (finalizeDeferred) {
        return Deferred.await(finalizeDeferred);
      }
      if (state === 'aborted' || state === 'failed') {
        return Effect.fail(closedError('finalize'));
      }

      state = 'finalizing';
      const target = Deferred.makeUnsafe<RecordingFinalizeResult, RecordingSinkError>();
      finalizeDeferred = target;
      return runFinalize(target).pipe(Effect.flatMap(() => Deferred.await(target)));
    });

    const abort = (_reason?: unknown): Effect.Effect<boolean> =>
      Effect.suspend(() => {
        if (state === 'finalized') {
          return Effect.succeed(false);
        }
        if (abortDeferred) {
          return Deferred.await(abortDeferred);
        }

        const target = Deferred.makeUnsafe<boolean>();
        abortDeferred = target;

        const runAbort = Effect.gen(function* () {
          // If commit is already in flight, wait for finalize to settle before deciding.
          if (commitStarted && finalizeDeferred) {
            yield* Effect.exit(Deferred.await(finalizeDeferred));
            if (state === 'finalized') {
              yield* Deferred.succeed(target, false);
              return;
            }
            yield* cleanupTempOnce;
            yield* Deferred.succeed(target, true);
            return;
          }

          if (state === 'open' || state === 'finalizing') {
            state = 'aborted';
          }
          yield* rejectQueuedChunks(closedError('write to'));
          yield* waitForDrainIdle;
          yield* cleanupTempOnce;
          yield* Deferred.succeed(target, true);
        });

        return runAbort.pipe(Effect.flatMap(() => Deferred.await(target)));
      });

    const snapshot: Effect.Effect<RecordingSinkSnapshot> = Effect.sync(() => ({
      state,
      tempPath,
      outputPath,
      inFlightChunks,
      inFlightBytes,
      writtenChunks,
      writtenBytes,
      acceptedBytes,
      maxInFlightChunks,
      maxInFlightBytes,
      maxOutputBytes,
    }));

    return {
      tempPath,
      outputPath,
      write,
      finalize,
      abort,
      snapshot,
    };
  });
}

/**
 * Acquire a recording sink bound to a `Scope.Scope`.
 * On scope exit, if the recording was not finalized, `abort` runs automatically
 * to reject pending writes and clean up the owned temporary path.
 */
export function acquireRecordingSink<E = RecordingSinkError>(
  options: OpenRecordingSinkOptions<E>,
): Effect.Effect<RecordingSinkHandle, RecordingSinkError, Scope.Scope> {
  return Effect.acquireRelease(makeRecordingSink(options), (handle) =>
    handle.abort('scope-closed').pipe(Effect.asVoid),
  );
}

export function recordingSinkLayer<E = RecordingSinkError>(
  storage: RecordingSinkStorage<E>,
  defaults: RecordingSinkLimits = {},
): Layer.Layer<RecordingSink> {
  return Layer.succeed(RecordingSink, {
    open: (options) =>
      makeRecordingSink({
        ...defaults,
        ...options,
        storage,
      }),
    acquire: (options) =>
      acquireRecordingSink({
        ...defaults,
        ...options,
        storage,
      }),
  });
}
