import type { PoWorkerThreadsService } from '@agimon-ai/po-core/serverPlugin';

/** A workbook in the `@agimon-ai/gridcraft-wasm` engine. Methods throw an `Error` the engine explains. */
export interface SpreadsheetWorkbook {
  view(sheet: string, pad: number, maxRows: number, maxColumns: number): string;
  set_cell(sheet: string, cell: string, input: string): void;
  insert_rows(sheet: string, lines: string): void;
  delete_rows(sheet: string, lines: string): void;
  insert_columns(sheet: string, lines: string): void;
  delete_columns(sheet: string, lines: string): void;
  add_sheet(name: string): void;
  column_width(sheet: string, cols: string, width: number): void;
  row_height(sheet: string, rows: string, height: number): void;
  undo(): void;
  save(): Uint8Array;
  free(): void;
}

export type WorkbookMethod = Exclude<keyof SpreadsheetWorkbook, 'free'>;

/** One open workbook inside the engine. */
export interface EngineBook {
  call<K extends WorkbookMethod>(
    method: K,
    ...args: Parameters<SpreadsheetWorkbook[K]>
  ): Promise<ReturnType<SpreadsheetWorkbook[K]>>;
  free(): void;
}

export interface SpreadsheetEngine {
  open(bytes: Uint8Array): Promise<EngineBook>;
  close(): Promise<void>;
}

export interface SpreadsheetEngineOptions {
  /** File URL of the wasm-bindgen glue module. */
  glue: string;
  /** Reads the `.wasm` binary; called once per engine. */
  binary: () => Promise<Uint8Array>;
  /** Host-supplied worker threads service for isolating WASM execution off-thread. */
  workerThreads?: Pick<PoWorkerThreadsService, 'startSpreadsheetWorker'>;
  /** How long one call may run before the engine is stopped. */
  deadlineMs?: number;
}
