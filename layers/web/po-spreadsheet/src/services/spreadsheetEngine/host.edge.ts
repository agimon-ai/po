import type { PoWorkerThreadsService } from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';

import type { SpreadsheetEngine } from './type';

/**
 * The edge session never loads the 19 MB engine itself: the host binds `po/spreadsheet-engine` to a separate
 * engine Worker. Without that binding, opening a workbook explains why it cannot.
 */
export function createSpreadsheetEngine(
  _read: (path: string) => Promise<Uint8Array>,
  _workerThreads?: Pick<PoWorkerThreadsService, 'startSpreadsheetWorker'>,
) {
  return Effect.succeed<SpreadsheetEngine>({
    async open() {
      throw new Error('This host has no spreadsheet engine.');
    },
    async close() {},
  });
}
