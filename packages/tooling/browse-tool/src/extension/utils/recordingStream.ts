import { Effect } from 'effect';

import { browseLog } from '../../utils/logger.js';

/**
 * Shared MV3 extension recording stream controller.
 *
 * Bounds in-flight upload queue count/bytes, total output bytes, and recording
 * duration without retaining a duplicate Blob[] copy of the full recording.
 * Ensures single-flight stop, late-chunk rejection after finalization, and
 * deterministic MediaStream track shutdown.
 *
 * Browser/MV3 helper: no Node imports.
 */

export const RECORDING_TIMESLICE_MS = 1000;
export const RECORDING_FLUSH_TIMEOUT_MS = 500;
export const RECORDING_MAX_QUEUED_CHUNKS = 4;
export const RECORDING_MAX_QUEUED_BYTES = 16 * 1024 * 1024;
export const RECORDING_MAX_DURATION_MS = 30 * 60 * 1000;
export const RECORDING_MAX_TOTAL_BYTES = 512 * 1024 * 1024;

export interface RecordingLimits {
  maxQueuedChunks: number;
  maxQueuedBytes: number;
  maxDurationMs: number;
  maxTotalBytes: number;
}

export const DEFAULT_RECORDING_LIMITS: RecordingLimits = {
  maxQueuedChunks: RECORDING_MAX_QUEUED_CHUNKS,
  maxQueuedBytes: RECORDING_MAX_QUEUED_BYTES,
  maxDurationMs: RECORDING_MAX_DURATION_MS,
  maxTotalBytes: RECORDING_MAX_TOTAL_BYTES,
};

export type RecordingLogLevel = 'debug' | 'info' | 'warn' | 'error';

export type RecordingLogFn = (
  level: RecordingLogLevel,
  message: string,
  attributes?: Record<string, unknown>,
) => Promise<void> | void;

export interface RecordingSessionOptions {
  recorder: MediaRecorder;
  stream: MediaStream;
  mimeType?: string;
  uploadChunk: (blob: Blob, mimeType: string, chunkIndex: number) => Promise<void>;
  log?: RecordingLogFn;
  limits?: Partial<RecordingLimits>;
  flushTimeoutMs?: number;
  onSettled?: () => void;
}

export interface RecordingSessionStats {
  acceptedChunks: number;
  uploadedChunks: number;
  queuedChunks: number;
  queuedBytes: number;
  totalBytes: number;
  state: 'recording' | 'stopping' | 'finalized';
  failure?: Error;
}

export interface RecordingSession {
  start: (timesliceMs?: number) => void;
  stop: () => Promise<string>;
  abort: (reason?: Error) => void;
  isActive: () => boolean;
  getStats: () => RecordingSessionStats;
}

interface QueuedChunk {
  blob: Blob;
  mimeType: string;
  chunkIndex: number;
}

export function formatRecordingError(error: unknown): string {
  if (typeof DOMException !== 'undefined' && error instanceof DOMException) {
    return error.message ? `${error.name}: ${error.message}` : error.name;
  }

  return error instanceof Error ? error.message : String(error);
}

export function toRecordingError(error: unknown): Error {
  return error instanceof Error ? error : new Error(formatRecordingError(error));
}

export function stopStreamTracks(stream: MediaStream | undefined): void {
  if (!stream) {
    return;
  }

  for (const track of stream.getTracks()) {
    try {
      track.stop();
    } catch (error) {
      browseLog.warn('Recording track stop failed', formatRecordingError(error));
    }
  }
}

export async function blobToBase64(blob: Blob): Promise<string> {
  return Effect.runPromise(
    Effect.callback<string, { readonly _tag: 'BlobReadError'; readonly error: Error }>((resume) => {
      const reader = new FileReader();
      reader.onloadend = () => {
        const result = typeof reader.result === 'string' ? reader.result : '';
        const dataSeparatorIndex = result.lastIndexOf(',');
        resume(Effect.succeed(dataSeparatorIndex >= 0 ? result.slice(dataSeparatorIndex + 1) : ''));
      };
      reader.onerror = () =>
        resume(Effect.fail({ _tag: 'BlobReadError', error: new Error('Failed to convert recording blob to base64') }));
      reader.readAsDataURL(blob);
      return Effect.sync(() => {
        if (reader.readyState === FileReader.LOADING) {
          reader.abort();
        }
      });
    }),
  ).catch((failure: unknown) => {
    throw typeof failure === 'object' && failure !== null && '_tag' in failure && 'error' in failure
      ? failure.error
      : failure;
  });
}

export function createBoundedRecordingSession(options: RecordingSessionOptions): RecordingSession {
  const { recorder, stream, uploadChunk, onSettled } = options;
  const log: RecordingLogFn = options.log ?? (() => {});
  const limits: RecordingLimits = { ...DEFAULT_RECORDING_LIMITS, ...options.limits };
  const flushTimeoutMs = options.flushTimeoutMs ?? RECORDING_FLUSH_TIMEOUT_MS;
  const defaultMimeType = options.mimeType || recorder.mimeType || 'video/webm';

  const queue: QueuedChunk[] = [];
  let inFlightChunks = 0;
  let inFlightBytes = 0;
  let acceptedChunks = 0;
  let uploadedChunks = 0;
  let totalBytes = 0;
  let pumping = false;

  let acceptingChunks = true;
  let state: 'recording' | 'stopping' | 'finalized' = 'recording';
  let failureError: Error | undefined;
  let durationTimer: ReturnType<typeof setTimeout> | undefined;
  let drainWaiters: Array<() => void> = [];
  let stopPromise: Promise<string> | undefined;
  let stopResolve: ((data: string) => void) | undefined;
  let stopReject: ((error: Error) => void) | undefined;
  let tracksStopped = false;
  let onStopHandled = false;

  const emitLog = async (level: RecordingLogLevel, message: string, attributes?: Record<string, unknown>) => {
    try {
      await log(level, message, attributes);
    } catch (error) {
      browseLog.debug('Recording log callback failed', formatRecordingError(error));
    }
  };

  const clearDurationTimer = () => {
    if (durationTimer !== undefined) {
      globalThis.clearTimeout(durationTimer);
      durationTimer = undefined;
    }
  };

  const shutdownTracks = () => {
    if (tracksStopped) {
      return;
    }
    tracksStopped = true;
    stopStreamTracks(stream);
  };

  const resolveDrainWaiters = () => {
    if (queue.length > 0 || pumping) {
      return;
    }
    const waiters = drainWaiters;
    drainWaiters = [];
    for (const resolve of waiters) {
      resolve();
    }
  };

  const waitForDrain = (): Promise<void> => {
    if (queue.length === 0 && !pumping) {
      return Promise.resolve();
    }
    return Effect.runPromise(
      Effect.callback<void>((resume) => {
        const onDrain = () => resume(Effect.void);
        drainWaiters.push(onDrain);
        return Effect.sync(() => {
          const index = drainWaiters.indexOf(onDrain);
          if (index !== -1) drainWaiters.splice(index, 1);
        });
      }),
    );
  };

  const clearQueuedChunks = () => {
    while (queue.length > 0) {
      const dropped = queue.shift();
      if (dropped) {
        inFlightChunks = Math.max(0, inFlightChunks - 1);
        inFlightBytes = Math.max(0, inFlightBytes - dropped.blob.size);
      }
    }
  };

  const settleFinal = () => {
    if (state === 'finalized') {
      return;
    }
    state = 'finalized';
    acceptingChunks = false;
    clearDurationTimer();
    shutdownTracks();
    onSettled?.();

    const resolve = stopResolve;
    const reject = stopReject;
    stopResolve = undefined;
    stopReject = undefined;

    if (failureError) {
      void emitLog('error', 'recording session finalized with error', {
        'error.message': failureError.message,
        'browse_tool.recording.chunk_count': uploadedChunks,
        'browse_tool.recording.total_bytes': totalBytes,
      });
      reject?.(failureError);
      return;
    }

    void emitLog('info', 'recording session finalized', {
      'browse_tool.recording.chunk_count': uploadedChunks,
      'browse_tool.recording.total_bytes': totalBytes,
    });
    resolve?.('');
  };

  const triggerFailure = (error: Error, shouldStopRecorder: boolean) => {
    if (!failureError) {
      failureError = error;
    }
    acceptingChunks = false;
    clearDurationTimer();
    clearQueuedChunks();
    void emitLog('error', 'recording session failed', {
      'error.message': error.message,
      'browse_tool.recording.queued_chunks': inFlightChunks,
      'browse_tool.recording.queued_bytes': inFlightBytes,
      'browse_tool.recording.total_bytes': totalBytes,
    });
    shutdownTracks();

    if (shouldStopRecorder && recorder.state !== 'inactive') {
      try {
        recorder.stop();
      } catch (stopError) {
        void emitLog('warn', 'failed to stop recorder after failure', {
          'error.message': formatRecordingError(stopError),
        });
        void waitForDrain().then(settleFinal);
      }
      return;
    }

    if (shouldStopRecorder && !onStopHandled) {
      void waitForDrain().then(settleFinal);
    }
  };

  const pump = () => {
    if (pumping) {
      return;
    }
    const next = queue.shift();
    if (!next) {
      resolveDrainWaiters();
      return;
    }

    pumping = true;
    const chunkSize = next.blob.size;
    void (async () => {
      try {
        await uploadChunk(next.blob, next.mimeType, next.chunkIndex);
        uploadedChunks += 1;
      } catch (error) {
        triggerFailure(toRecordingError(error), true);
      } finally {
        inFlightChunks = Math.max(0, inFlightChunks - 1);
        inFlightBytes = Math.max(0, inFlightBytes - chunkSize);
        pumping = false;
        if (queue.length > 0 && !failureError) {
          pump();
        } else {
          resolveDrainWaiters();
        }
      }
    })();
  };

  const handleDataAvailable = (event: BlobEvent) => {
    const chunkSize = event.data.size;
    if (chunkSize === 0) {
      void emitLog('debug', 'media recorder emitted empty chunk', {
        'browse_tool.recording.state': recorder.state,
      });
      return;
    }

    if (!acceptingChunks || state === 'finalized') {
      void emitLog('warn', 'recording late chunk rejected after finalization', {
        'browse_tool.recording.chunk_size_bytes': chunkSize,
        'browse_tool.recording.state': state,
      });
      return;
    }

    if (inFlightChunks + 1 > limits.maxQueuedChunks) {
      triggerFailure(
        new Error(`Recording upload queue chunk limit exceeded (max ${limits.maxQueuedChunks} chunks)`),
        true,
      );
      return;
    }

    if (inFlightBytes + chunkSize > limits.maxQueuedBytes) {
      triggerFailure(
        new Error(`Recording upload queue byte limit exceeded (max ${limits.maxQueuedBytes} bytes)`),
        true,
      );
      return;
    }

    if (totalBytes + chunkSize > limits.maxTotalBytes) {
      triggerFailure(new Error(`Recording maximum size exceeded (max ${limits.maxTotalBytes} bytes)`), true);
      return;
    }

    const chunkIndex = acceptedChunks;
    acceptedChunks += 1;
    totalBytes += chunkSize;
    inFlightChunks += 1;
    inFlightBytes += chunkSize;

    queue.push({
      blob: event.data,
      mimeType: recorder.mimeType || defaultMimeType,
      chunkIndex,
    });
    pump();
  };

  const handleError = (event: Event) => {
    const recorderError = 'error' in event ? (event as { error?: { message?: string } }).error : undefined;
    const message = recorderError?.message ?? 'unknown media recorder error';
    triggerFailure(new Error(message), true);
  };

  const handleStop = () => {
    if (onStopHandled) {
      return;
    }
    onStopHandled = true;
    acceptingChunks = false;
    clearDurationTimer();
    shutdownTracks();
    void waitForDrain().then(settleFinal);
  };

  recorder.ondataavailable = handleDataAvailable;
  recorder.onerror = handleError;
  recorder.onstop = handleStop;

  const flushPendingData = async (): Promise<void> => {
    if (recorder.state === 'inactive') {
      return;
    }

    await Effect.runPromise(
      Effect.callback<void>((resume) => {
        let settled = false;
        let timeoutId: ReturnType<typeof setTimeout> | undefined;

        const finish = () => {
          if (settled) {
            return;
          }
          settled = true;
          if (timeoutId !== undefined) {
            globalThis.clearTimeout(timeoutId);
          }
          recorder.removeEventListener('dataavailable', finish);
          resume(Effect.void);
        };

        recorder.addEventListener('dataavailable', finish, { once: true });
        timeoutId = globalThis.setTimeout(finish, flushTimeoutMs);

        try {
          recorder.requestData();
        } catch (error) {
          void emitLog('warn', 'Recording flush request failed', { error: formatRecordingError(error) });
          finish();
        }

        return Effect.sync(() => {
          if (timeoutId !== undefined) {
            globalThis.clearTimeout(timeoutId);
          }
          recorder.removeEventListener('dataavailable', finish);
        });
      }),
    );
  };

  const start = (timesliceMs: number = RECORDING_TIMESLICE_MS) => {
    try {
      recorder.start(timesliceMs);
    } catch (error) {
      acceptingChunks = false;
      clearDurationTimer();
      shutdownTracks();
      state = 'finalized';
      failureError = toRecordingError(error);
      onSettled?.();
      throw failureError;
    }

    durationTimer = globalThis.setTimeout(() => {
      triggerFailure(new Error(`Recording maximum duration exceeded (max ${limits.maxDurationMs} ms)`), true);
    }, limits.maxDurationMs);
  };

  const stop = (): Promise<string> => {
    if (stopPromise) {
      return stopPromise;
    }

    if (state === 'finalized') {
      stopPromise = failureError ? Promise.reject(failureError) : Promise.resolve('');
      return stopPromise;
    }

    state = 'stopping';
    stopPromise = Effect.runPromise(
      Effect.callback<string, { readonly _tag: 'RecordingStopError'; readonly error: unknown }>((resume) => {
        stopResolve = (value) => resume(Effect.succeed(value));
        stopReject = (error) => resume(Effect.fail({ _tag: 'RecordingStopError', error }));

        void (async () => {
          try {
            if (recorder.state !== 'inactive') {
              await flushPendingData();
            }

            if (state === 'finalized') {
              return;
            }

            if (recorder.state === 'inactive') {
              acceptingChunks = false;
              clearDurationTimer();
              shutdownTracks();
              await waitForDrain();
              settleFinal();
              return;
            }

            recorder.stop();
          } catch (error) {
            triggerFailure(toRecordingError(error), false);
            await waitForDrain();
            settleFinal();
          }
        })();
      }),
    ).catch((failure: unknown) => {
      throw typeof failure === 'object' && failure !== null && '_tag' in failure && 'error' in failure
        ? failure.error
        : failure;
    });

    return stopPromise;
  };

  const abort = (reason?: Error) => {
    triggerFailure(reason ?? new Error('Recording aborted'), true);
  };

  const isActive = () => state !== 'finalized' && recorder.state !== 'inactive';

  const getStats = (): RecordingSessionStats => ({
    acceptedChunks,
    uploadedChunks,
    queuedChunks: inFlightChunks,
    queuedBytes: inFlightBytes,
    totalBytes,
    state,
    ...(failureError ? { failure: failureError } : {}),
  });

  return {
    start,
    stop,
    abort,
    isActive,
    getStats,
  };
}
