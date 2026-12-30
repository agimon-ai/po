import { PO_WORKER_THREADS_CONTRACT, type PoWorkerThreadsService } from '@agimon-ai/po-core/serverPlugin';
import { Effect, Option, Path } from 'effect';

import { workerEngine } from '.';

/** Resolve from Spreadsheet's own installation, not the host's dependencies. */
export const createSpreadsheetEngine = Effect.fnUntraced(function* (
  read: (path: string) => Promise<Uint8Array>,
  workerThreads?: Pick<PoWorkerThreadsService, 'startSpreadsheetWorker'>,
) {
  const path = yield* Path.Path;
  const resolvedWorkerThreads =
    workerThreads ?? Option.getOrUndefined(yield* Effect.serviceOption(PO_WORKER_THREADS_CONTRACT));
  const glue = import.meta.resolve('@agimon-ai/gridcraft-wasm');
  const binary = yield* path
    .fromFileUrl(new URL(import.meta.resolve('@agimon-ai/gridcraft-wasm/wasm')))
    .pipe(Effect.orDie);
  return workerEngine({
    glue,
    binary: () => read(binary),
    ...(resolvedWorkerThreads === undefined ? {} : { workerThreads: resolvedWorkerThreads }),
  });
});
