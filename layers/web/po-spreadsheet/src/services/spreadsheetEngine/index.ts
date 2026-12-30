import { runAtBoundary } from '@agimon-ai/po-core/childRuntime';
import type { PoWorkerThreadsService } from '@agimon-ai/po-core/serverPlugin';
import { Deferred, Effect, Exit } from 'effect';

import {
  SpreadsheetEngineCallError,
  type SpreadsheetEngineFailure,
  SpreadsheetEngineStopped,
} from '../../dataTypes/spreadsheetEngineErrors';
import type { EngineBook, SpreadsheetEngine, SpreadsheetEngineOptions } from './type';

export type { EngineBook, SpreadsheetEngine, SpreadsheetWorkbook } from './type';

const DEADLINE_MS = 10_000;

type SpreadsheetWorkerHandle = NonNullable<ReturnType<NonNullable<PoWorkerThreadsService['startSpreadsheetWorker']>>>;

interface Running {
  worker: SpreadsheetWorkerHandle;
  pending: Map<number, Deferred.Deferred<unknown, SpreadsheetEngineFailure>>;
}

/**
 * GridCraft in one worker thread, so a runaway recalculation or a WASM trap stops only the worker.
 * A call past the deadline terminates it; the next `open` starts a fresh one.
 *
 * ponytail: the worker bounds time, not memory; WASM memory is outside V8's heap limits. The
 * wrapper's link-time memory maximum is the ceiling.
 */
export function workerEngine({
  glue,
  binary,
  workerThreads,
  deadlineMs = DEADLINE_MS,
}: SpreadsheetEngineOptions): SpreadsheetEngine {
  let current: Running | undefined;
  let bytes: Promise<Uint8Array> | undefined;
  let nextId = 1;

  function stop(running: Running, reason: string) {
    if (current !== running) return;
    current = undefined;
    void running.worker.terminate();
    for (const call of running.pending.values()) {
      Deferred.doneUnsafe(call, Exit.fail(new SpreadsheetEngineStopped({ message: reason })));
    }
    running.pending.clear();
  }

  function start(): Running {
    const startSpreadsheetWorker = workerThreads?.startSpreadsheetWorker;
    if (startSpreadsheetWorker === undefined) {
      throw new SpreadsheetEngineStopped({
        message: 'ENGINE_STOPPED: WorkerThreads host service is required to start the spreadsheet engine.',
      });
    }
    const pending = new Map<number, Deferred.Deferred<unknown, SpreadsheetEngineFailure>>();
    let running: Running | undefined;
    const failed = (error: unknown) => {
      if (running === undefined) return;
      stop(
        running,
        `ENGINE_STOPPED: the spreadsheet engine failed (${error instanceof Error ? error.message : String(error)}). Edits from this request were not saved; read the workbook again.`,
      );
    };
    const worker = startSpreadsheetWorker({
      glue,
      onMessage: (raw) => {
        const message = raw as { id: number; ok: boolean; value?: unknown; error?: string; fatal?: boolean };
        const call = pending.get(message.id);
        if (call === undefined) return;
        pending.delete(message.id);
        if (message.ok) Deferred.doneUnsafe(call, Exit.succeed(message.value));
        else {
          Deferred.doneUnsafe(call, Exit.fail(new SpreadsheetEngineCallError({ message: message.error ?? '' })));
          if (message.fatal) failed(message.error);
        }
      },
      onError: failed,
      onExit: (code) => failed(`exit ${code}`),
    });
    running = { worker, pending };
    // The binary loader is a host Promise. A timeout may already have replaced this worker.
    (bytes ??= binary()).then(
      (value) => {
        if (current === running) worker.postMessage({ op: 'init', bytes: value });
      },
      (error) => {
        bytes = undefined;
        failed(error);
      },
    );
    return running;
  }

  // Public SpreadsheetEngine methods are Promise boundaries, also used outside a plugin mount.
  function send(running: Running, message: object): Promise<unknown> {
    return runAtBoundary(
      Effect.gen(function* () {
        if (current !== running)
          return yield* Effect.fail(
            new SpreadsheetEngineStopped({
              message: 'ENGINE_STOPPED: the spreadsheet engine restarted. Read the workbook again.',
            }),
          );
        const id = nextId++;
        const reply = Deferred.makeUnsafe<unknown, SpreadsheetEngineFailure>();
        running.pending.set(id, reply);
        try {
          running.worker.postMessage({ id, ...message });
        } catch (error) {
          running.pending.delete(id);
          return yield* Effect.fail(
            new SpreadsheetEngineCallError({
              message: error instanceof Error ? error.message : String(error),
              cause: error,
            }),
          );
        }
        return yield* Deferred.await(reply).pipe(
          Effect.timeoutOrElse({
            duration: deadlineMs,
            orElse: () => {
              if (running.pending.has(id))
                stop(
                  running,
                  `TIMEOUT: the workbook took longer than ${deadlineMs / 1000} seconds, so Po stopped the spreadsheet engine. Edits from this request were not saved; read the workbook again.`,
                );
              return Deferred.await(reply);
            },
          }),
        );
      }),
    );
  }

  return {
    async open(workbook) {
      const running = (current ??= start());
      const handle = await send(running, { op: 'open', bytes: workbook });
      return {
        call: (method, ...args) => send(running, { op: 'call', handle, method, args }),
        free: () => {
          if (current === running) running.worker.postMessage({ op: 'free', handle });
        },
      } as EngineBook;
    },
    async close() {
      if (current === undefined) return;
      const running = current;
      stop(running, 'ENGINE_STOPPED: the spreadsheet engine closed.');
    },
  };
}
