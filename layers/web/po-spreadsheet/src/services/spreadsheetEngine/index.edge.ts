import { initSync, Workbook } from '@agimon-ai/gridcraft-wasm';
import module from '@agimon-ai/gridcraft-wasm/wasm';

import { SpreadsheetEngineStopped } from '../../dataTypes/spreadsheetEngineErrors';
import type { EngineBook, SpreadsheetEngine, SpreadsheetEngineOptions } from './type';

export type { EngineBook, SpreadsheetEngine, SpreadsheetWorkbook } from './type';

/**
 * The engine Worker instantiates the build's compiled module inside the request. Calls are synchronous WASM:
 * no timer can interrupt them. The host's CPU and isolate memory limits are the only hard bounds,
 * unlike the desktop worker's per-call deadline. This does not support runtime-downloaded WASM.
 */
export function workerEngine(_options?: SpreadsheetEngineOptions): SpreadsheetEngine {
  const books = new Set<Workbook>();
  return {
    async open(bytes) {
      initSync({ module });
      const book = new Workbook(bytes);
      books.add(book);
      return {
        async call(method, ...args) {
          if (!books.has(book)) throw new SpreadsheetEngineStopped({ message: 'The workbook is no longer open.' });
          // EngineBook's generic method preserves the argument and result pairing at the boundary.
          return (book[method] as (...values: unknown[]) => unknown).apply(book, args);
        },
        free() {
          if (books.delete(book)) book.free();
        },
      } as EngineBook;
    },
    async close() {
      for (const book of books) book.free();
      books.clear();
    },
  };
}
