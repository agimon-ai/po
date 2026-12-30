/** One non-empty cell as the workbook shows it. `input` is what editing starts from, such as `=SUM(B2:B6)`. */
export interface SpreadsheetCell {
  text: string;
  input: string;
  numeric: boolean;
  bold: boolean;
}

export interface SpreadsheetSheet {
  name: string;
  protected: boolean;
  /** Column widths in pixels, from the workbook. */
  widths: number[];
  /** Row heights in pixels, one per row in `rows`. */
  heights: number[];
  /** Rows from A1; `null` is an empty cell. */
  rows: (SpreadsheetCell | null)[][];
}

/**
 * Whether edits reach the file. `saved`: every edit writes it. `consent`: the workbook holds parts the
 * engine may simplify, so nothing is written until the person agrees. `readOnly`: an artifact, which
 * Author never overwrites, so edits stay in memory and leave only as a downloaded copy.
 */
export interface SpreadsheetFileState {
  state: 'saved' | 'consent' | 'readOnly';
  /** Archive parts outside a plain workbook, such as `xl/charts/chart1.xml`. */
  lossyParts: string[];
}

export interface SpreadsheetView {
  sheets: { name: string; protected: boolean }[];
  sheet: SpreadsheetSheet;
  /** Counts applied edits since the workbook opened. */
  revision: number;
  file: SpreadsheetFileState;
}

/** One edit. `at` is the 1-based first row or column; `count` defaults to 1. */
export type SpreadsheetEdit =
  | { kind: 'setCell'; cell: string; input: string }
  | { kind: 'insertRows' | 'deleteRows' | 'insertColumns' | 'deleteColumns'; at: number; count?: number }
  /** `size` in pixels: up to 1800 for a column, 546 for a row; 0 hides them. */
  | { kind: 'columnWidth' | 'rowHeight'; at: number; count?: number; size: number }
  | { kind: 'addSheet'; name: string }
  | { kind: 'undo' };

export interface SpreadsheetEditRequest {
  path: string;
  sheet: string;
  /** The revision the caller read; a mismatch is refused with `STALE_DOCUMENT`. */
  revision?: number;
  /** Applied in order, at most 500; the answer shows the sheet the last edit left active. */
  edits: SpreadsheetEdit[];
}

export interface SpreadsheetDownload {
  name: string;
  /** Base64 XLSX bytes. */
  xlsx: string;
}

/** What a generated client call answers; `status` 0 means the server never answered. */
export type SpreadsheetCallResult<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly status: number; readonly error: string };

/**
 * The session API as both generated clients (`generated/client` on the web, `generated/client.native`
 * on the phone) present it, so one set of agent tools and edits serves both.
 */
export interface SpreadsheetSessionClient {
  view(init: {
    query: { path: string; sheet: string };
    signal?: AbortSignal;
  }): Promise<SpreadsheetCallResult<SpreadsheetView>>;
  edit(init: { body: SpreadsheetEditRequest; signal?: AbortSignal }): Promise<SpreadsheetCallResult<SpreadsheetView>>;
  consent(init: { body: { path: string; sheet: string } }): Promise<SpreadsheetCallResult<SpreadsheetView>>;
}
