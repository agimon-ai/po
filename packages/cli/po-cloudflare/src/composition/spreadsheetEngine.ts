// A session's `po/spreadsheet-engine`: its workbooks open in the spreadsheet engine Worker, one object per session.

import { SpreadsheetEngineStopped } from 'virtual:po-worker-bindings';

import type { EngineBook, SpreadsheetEngine } from '../../workerBindings';
import type { SpreadsheetEngineObject, WorkbookArgument } from './spreadsheetEngineObject';
import { SPREADSHEET_BOOK_GONE } from './spreadsheetProtocol';

export function remoteSpreadsheetEngine(
  namespace: DurableObjectNamespace<SpreadsheetEngineObject>,
  name: string,
): SpreadsheetEngine {
  const stub = () => namespace.get(namespace.idFromName(name));
  /**
   * A lost workbook or a retryable failure (an object reset, a dropped connection, overload) ends every workbook: the
   * spreadsheet API forgets its open ones and reopens them from disk. Closing the object first makes that true there
   * too, so no orphaned copy stays in memory, and awaiting it keeps a late close from freeing the reopened ones.
   */
  const stopped = async (error: unknown): Promise<unknown> => {
    if (
      !(error instanceof Error) ||
      (error.message !== SPREADSHEET_BOOK_GONE && (error as { retryable?: unknown }).retryable !== true)
    )
      return error;
    await stub()
      .close()
      .catch(() => undefined);
    return new SpreadsheetEngineStopped({ message: SPREADSHEET_BOOK_GONE });
  };
  return {
    async open(bytes) {
      const id = await stub()
        .open(bytes)
        .catch(async (error: unknown) => {
          throw await stopped(error);
        });
      return {
        async call(method, ...args) {
          try {
            return await stub().call(id, method, args as WorkbookArgument[]);
          } catch (error) {
            throw await stopped(error);
          }
        },
        free() {
          // Best effort: a workbook the object already lost needs no freeing.
          stub()
            .free(id)
            .catch(() => undefined);
        },
      } as EngineBook;
    },
    async close() {
      await stub().close();
    },
  };
}
