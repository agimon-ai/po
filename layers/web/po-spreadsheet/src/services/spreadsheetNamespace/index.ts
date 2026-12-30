import type { PoCodemodeNamespace } from '@agimon-ai/po-core/codemode';
import { Check } from 'typebox/value';

import {
  SPREADSHEET_NAMESPACE_INPUTS as INPUTS,
  type SpreadsheetNamespaceInputs as Inputs,
} from '../../schemas/spreadsheetNamespace';
import type { SpreadsheetEdit, SpreadsheetView } from '../../types/spreadsheetApi';
import type { SpreadsheetNamespaceOptions } from './type';

const SUMMARY = 'Read and edit .xlsx workbooks in the session workspace: cells, rows, columns, sheets, sizes and undo.';

const DECLARATIONS = `interface SpreadsheetCell { text: string; input: string; numeric?: boolean; bold?: boolean }
interface SpreadsheetView {
  sheets: { name: string; protected: boolean }[];
  /** The first 500 rows and 52 columns of the sheet, row-major; missing cells are empty. */
  sheet: { name: string; protected: boolean; rows: (SpreadsheetCell | null)[][]; widths: number[]; heights: number[] };
  /** Counts applied edits; pass it back to setCells to refuse an edit made on a stale read. */
  revision: number;
  /** 'saved': edits write the file. 'consent': edits stay in memory until the person agrees in the canvas. 'readOnly': an artifact, never written. */
  file: { state: 'saved' | 'consent' | 'readOnly'; lossyParts: string[] };
}
/** Paths are relative to the session workspace, or 'artifact:<relative>' for the session's artifacts. Rows and columns are 1-based. */
declare const spreadsheet: {
  /** The workbook's sheets and one sheet's cells; the first sheet when sheet is omitted. */
  read(input: { path: string; sheet?: string }): Promise<SpreadsheetView>;
  /** Cells such as 'B5'; an input starting with '=' is a formula. Up to 500 cells, applied in order. */
  setCells(input: { path: string; sheet: string; cells: { cell: string; input: string }[]; revision?: number }): Promise<SpreadsheetView>;
  /** Insert rows at the specified position. */
  insertRows(input: { path: string; sheet: string; at: number; count?: number }): Promise<SpreadsheetView>;
  /** Delete rows starting at the specified position. */
  deleteRows(input: { path: string; sheet: string; at: number; count?: number }): Promise<SpreadsheetView>;
  /** Insert columns at the specified position. */
  insertColumns(input: { path: string; sheet: string; at: number; count?: number }): Promise<SpreadsheetView>;
  /** Delete columns starting at the specified position. */
  deleteColumns(input: { path: string; sheet: string; at: number; count?: number }): Promise<SpreadsheetView>;
  /** Add a named sheet to the workbook. */
  addSheet(input: { path: string; name: string }): Promise<SpreadsheetView>;
  /** Pixels: columns up to 1800, rows up to 546. */
  setSize(input: { path: string; sheet: string; kind: 'columnWidth' | 'rowHeight'; at: number; count?: number; size: number }): Promise<SpreadsheetView>;
  /** Undo the last workbook edit. */
  undo(input: { path: string; sheet: string }): Promise<SpreadsheetView>;
};`;

/**
 * `spreadsheet` in code mode, over the session's spreadsheet API: the same workbooks, queue, save
 * fence, protection and consent as the canvas. It has no consent member; the person agrees in the canvas.
 *
 * Bound per run: it refuses another session, honours the run's signal and
 * disposal, validates input at the boundary, and returns detached JSON.
 */
export function createSpreadsheetNamespace(options: SpreadsheetNamespaceOptions): PoCodemodeNamespace {
  return {
    name: 'spreadsheet',
    // Every edit rewrites the workbook at path, which may be a session temp file in Plan mode.
    access: {
      caller: 'main',
      effect: 'write',
      outputs: [{ key: 'path' }],
      members: { read: { effect: 'read', outputs: [] } },
    },
    summary: SUMMARY,
    portable: true,
    declarations: DECLARATIONS,
    bind(run) {
      if (run.sessionId !== options.sessionId) throw new Error('spreadsheet belongs to another session.');
      let disposed = false;
      run.onDispose(() => {
        disposed = true;
      });

      async function call(path: string, init?: RequestInit): Promise<SpreadsheetView> {
        const response = await options.request(path, { ...init, signal: run.signal });
        const body = (await response.json()) as SpreadsheetView | { error?: string };
        if (!response.ok)
          throw new Error((body as { error?: string }).error ?? `spreadsheet failed (${response.status}).`);
        return body as SpreadsheetView;
      }
      const edit = (path: string, sheet: string, edits: SpreadsheetEdit[], revision?: number) =>
        call('/workbook/edit', {
          method: 'POST',
          body: JSON.stringify({ path, sheet, edits, ...(revision === undefined ? {} : { revision }) }),
        });

      const handlers: { [K in keyof Inputs]: (input: Inputs[K]) => Promise<SpreadsheetView> } = {
        read: ({ path, sheet = '' }) =>
          call(`/workbook?path=${encodeURIComponent(path)}&sheet=${encodeURIComponent(sheet)}`),
        setCells: ({ path, sheet, cells, revision }) =>
          edit(
            path,
            sheet,
            cells.map(({ cell, input }) => ({ kind: 'setCell', cell, input })),
            revision,
          ),
        insertRows: ({ path, sheet, at, count }) => edit(path, sheet, [{ kind: 'insertRows', at, count }]),
        deleteRows: ({ path, sheet, at, count }) => edit(path, sheet, [{ kind: 'deleteRows', at, count }]),
        insertColumns: ({ path, sheet, at, count }) => edit(path, sheet, [{ kind: 'insertColumns', at, count }]),
        deleteColumns: ({ path, sheet, at, count }) => edit(path, sheet, [{ kind: 'deleteColumns', at, count }]),
        addSheet: ({ path, name }) => edit(path, '', [{ kind: 'addSheet', name }]),
        setSize: ({ path, sheet, kind, at, count, size }) => edit(path, sheet, [{ kind, at, count, size }]),
        undo: ({ path, sheet }) => edit(path, sheet, [{ kind: 'undo' }]),
      };

      const members: Record<string, unknown> = Object.create(null);
      for (const name of Object.keys(handlers) as (keyof Inputs)[])
        members[name] = async (input: unknown) => {
          run.signal.throwIfAborted();
          if (disposed) throw new Error('spreadsheet run is disposed.');
          options.assertAvailable();
          if (!Check(INPUTS[name], input)) throw new TypeError(`spreadsheet.${name} got input it does not accept.`);
          return (handlers[name] as (value: unknown) => Promise<SpreadsheetView>)(input);
        };
      return members;
    },
  };
}
