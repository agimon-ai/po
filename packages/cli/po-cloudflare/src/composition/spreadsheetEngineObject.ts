// The spreadsheet engine Worker's one object: GridCraft's 19 MB WASM loads here, never in a session isolate.
import { DurableObject } from 'cloudflare:workers';
import { Cause, Effect, Exit, Option } from 'effect';
import workerEngine, { SpreadsheetEngineStopped } from 'virtual:po-worker-spreadsheet';

import type { EngineBook, SpreadsheetEngine, WorkbookMethod } from '../../workerBindings';
import { WorkbookCallFailure } from '../dataTypes/spreadsheetEngineObjectErrors';
import type { EdgeTelemetryBindings } from './eventTelemetry';
import { SPREADSHEET_BOOK_GONE } from './spreadsheetProtocol';
/** What workbook calls take and give back: text, numbers, saved bytes, or nothing. */
export type WorkbookArgument = string | number;
export type WorkbookResult = string | Uint8Array | undefined;

/**
 * Twice the session API's own four open workbooks, so its count can drift without refusals. Past it the oldest goes,
 * and its next call answers SPREADSHEET_BOOK_GONE: objects in one isolate share its memory, so none may hoard it.
 */
const MAX_BOOKS = 8;
const METHODS = new Set<string>([
  'view',
  'set_cell',
  'insert_rows',
  'delete_rows',
  'insert_columns',
  'delete_columns',
  'add_sheet',
  'column_width',
  'row_height',
  'undo',
  'save',
] satisfies WorkbookMethod[]);

/**
 * One object per session, named by the session object, reached only through its binding. Workbooks live in memory:
 * eviction drops them and the next call answers SPREADSHEET_BOOK_GONE, so the session reopens from disk.
 */
export class SpreadsheetEngineObject extends DurableObject<EdgeTelemetryBindings> {
  // The edge build resolves the in-isolate engine, which takes no options; the types follow the Node build.
  #engine = (workerEngine as unknown as () => SpreadsheetEngine)();
  #books = new Map<string, EngineBook>();

  async open(bytes: Uint8Array): Promise<string> {
    const book = await this.#engine.open(bytes);
    const id = crypto.randomUUID();
    this.#books.set(id, book);
    // Map order is insertion order, so the first key is the oldest workbook.
    if (this.#books.size > MAX_BOOKS) this.free(this.#books.keys().next().value!);
    return id;
  }

  async call(id: string, method: string, args: WorkbookArgument[]): Promise<WorkbookResult> {
    // Load the telemetry exporter on the first instrumented RPC, not on isolate startup.
    const { edgeEvent } = await import('./eventTelemetry');
    return edgeEvent(this.env, this.ctx, 'spreadsheet', 'rpc', () => this.#call(id, method, args));
  }

  async #call(id: string, method: string, args: WorkbookArgument[]): Promise<WorkbookResult> {
    if (!METHODS.has(method)) throw new Error(`Unknown workbook call: ${method}`);
    const book = this.#books.get(id);
    if (book === undefined) throw new Error(SPREADSHEET_BOOK_GONE);
    const exit = await Effect.runPromiseExit(
      Effect.tryPromise({
        try: () =>
          (book.call as (name: string, ...values: WorkbookArgument[]) => Promise<WorkbookResult>)(method, ...args),
        catch: (cause) => new WorkbookCallFailure({ cause }),
      }),
    );
    if (Exit.isSuccess(exit)) return exit.value;
    if (!Cause.hasDies(exit.cause) && !Cause.hasInterrupts(exit.cause)) {
      const failure = Cause.findErrorOption(exit.cause);
      if (Option.isSome(failure)) {
        // RPC does not preserve error classes. Keep the existing missing-book sentinel and foreign failure ABI.
        if (failure.value.cause instanceof SpreadsheetEngineStopped) throw new Error(SPREADSHEET_BOOK_GONE);
        throw failure.value.cause;
      }
    }
    throw new Error('Workbook call failed');
  }

  free(id: string): void {
    this.#books.get(id)?.free();
    this.#books.delete(id);
  }

  async close(): Promise<void> {
    this.#books.clear();
    await this.#engine.close();
  }
}
