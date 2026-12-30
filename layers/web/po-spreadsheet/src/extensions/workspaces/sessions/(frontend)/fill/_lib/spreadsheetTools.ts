import type { AuthorCanvasTypeTarget, AuthorCanvasTypeTool } from '../../../../../../types/authorCanvas';
import type {
  SpreadsheetEdit,
  SpreadsheetSessionClient,
  SpreadsheetView,
} from '../../../../../../types/spreadsheetApi';
import { cellName } from './spreadsheetRange';

/** What the tools need from the web or phone host: its session client, and a way to tell an open canvas to reload. */
export interface SpreadsheetToolHost {
  client(sessionId: string): SpreadsheetSessionClient;
  changed(target: AuthorCanvasTypeTarget): void;
}

const MAX_CELLS = 2000;

/** What the agent reads: the sheet's non-empty cells in A1 terms, and the revision to quote back. */
function summary(view: SpreadsheetView) {
  const cells = view.sheet.rows.flatMap((row, r) =>
    row.flatMap((cell, c) => (cell === null ? [] : [{ cell: cellName(r, c), text: cell.text, input: cell.input }])),
  );
  return {
    revision: view.revision,
    sheets: view.sheets,
    sheet: view.sheet.name,
    protected: view.sheet.protected,
    // saved: edits are in the file. consent: only the person can agree to save. readOnly: an artifact.
    file: view.file,
    cells: cells.slice(0, MAX_CELLS),
    ...(cells.length > MAX_CELLS ? { truncated: true } : {}),
  };
}

function record(input: unknown): Record<string, unknown> {
  if (typeof input !== 'object' || input === null || Array.isArray(input))
    throw new Error('INVALID_INPUT: pass an object.');
  return input as Record<string, unknown>;
}

function text(input: Record<string, unknown>, field: string): string {
  const value = input[field];
  if (typeof value !== 'string' || value === '') throw new Error(`INVALID_INPUT: ${field} must be a non-empty string.`);
  return value;
}

function revision(input: Record<string, unknown>): number {
  const value = input.revision;
  if (!Number.isInteger(value)) throw new Error('INVALID_INPUT: pass the revision spreadsheet_read returned.');
  return value as number;
}

async function edit(
  host: SpreadsheetToolHost,
  target: AuthorCanvasTypeTarget,
  signal: AbortSignal,
  body: { sheet: string; revision: number; edits: SpreadsheetEdit[] },
) {
  const result = await host.client(target.sessionId).edit({ body: { path: target.path, ...body }, signal });
  if (!result.ok) throw new Error(result.error || `Spreadsheet edit failed with status ${result.status}.`);
  host.changed(target);
  return summary(result.data);
}

const REVISION = { type: 'integer', description: 'The revision spreadsheet_read returned.' } as const;
const SHEET = { type: 'string', description: 'Sheet name, as spreadsheet_read lists it.' } as const;
const LINES = {
  type: 'object',
  properties: {
    sheet: SHEET,
    revision: REVISION,
    at: { type: 'integer', minimum: 1, description: '1-based first row or column (A is 1).' },
    count: { type: 'integer', minimum: 1, maximum: 1000 },
  },
  required: ['sheet', 'revision', 'at'],
} as const;

function lineTool(
  host: SpreadsheetToolHost,
  name: string,
  kind: 'insertRows' | 'deleteRows' | 'insertColumns' | 'deleteColumns',
  description: string,
): AuthorCanvasTypeTool {
  return {
    name,
    description,
    inputSchema: LINES,
    async execute(input, signal, target) {
      const value = record(input);
      const at = value.at;
      const count = value.count ?? 1;
      if (!Number.isInteger(at) || !Number.isInteger(count))
        throw new Error('INVALID_INPUT: at and count must be integers.');
      return edit(host, target, signal, {
        sheet: text(value, 'sheet'),
        revision: revision(value),
        edits: [{ kind, at: at as number, count: count as number }],
      });
    },
  };
}

/** The agent's canvas tools, the same on the web and the phone. */
export const createSpreadsheetTools = (host: SpreadsheetToolHost): readonly AuthorCanvasTypeTool[] => [
  {
    name: 'spreadsheet_read',
    label: 'Read sheet',
    description:
      'Read one sheet of the open workbook: its non-empty cells with displayed text and input (formulas start with =), every sheet name, whether the sheet is protected, and the revision to pass to edits.',
    inputSchema: { type: 'object', properties: { sheet: { ...SHEET, description: 'Defaults to the first sheet.' } } },
    async execute(input, signal, { sessionId, path }) {
      const value = record(input ?? {});
      const sheet = value.sheet === undefined ? '' : text(value, 'sheet');
      const result = await host.client(sessionId).view({ query: { path, sheet }, signal });
      if (!result.ok) throw new Error(result.error || `Spreadsheet read failed with status ${result.status}.`);
      return summary(result.data);
    },
  },
  {
    name: 'spreadsheet_set_cells',
    label: 'Set cells',
    description:
      'Enter values or formulas into cells of one unprotected sheet, up to 500 at once, in order. Formulas start with = and recalculate. An empty input clears the cell.',
    inputSchema: {
      type: 'object',
      properties: {
        sheet: SHEET,
        revision: REVISION,
        cells: {
          type: 'array',
          minItems: 1,
          maxItems: 500,
          items: {
            type: 'object',
            properties: { cell: { type: 'string', description: 'A1 address such as B5.' }, input: { type: 'string' } },
            required: ['cell', 'input'],
          },
        },
      },
      required: ['sheet', 'revision', 'cells'],
    },
    async execute(input, signal, target) {
      const value = record(input);
      const cells = value.cells;
      if (!Array.isArray(cells) || cells.length === 0 || cells.length > 500)
        throw new Error('INVALID_INPUT: cells must list 1 to 500 cells.');
      const edits = cells.map((entry): SpreadsheetEdit => {
        const cell = record(entry);
        if (typeof cell.input !== 'string') throw new Error('INVALID_INPUT: every cell needs a string input.');
        return { kind: 'setCell', cell: text(cell, 'cell').toUpperCase(), input: cell.input };
      });
      return edit(host, target, signal, { sheet: text(value, 'sheet'), revision: revision(value), edits });
    },
  },
  lineTool(host, 'spreadsheet_insert_rows', 'insertRows', 'Insert empty rows before row `at` of an unprotected sheet.'),
  lineTool(host, 'spreadsheet_delete_rows', 'deleteRows', 'Delete rows starting at row `at` of an unprotected sheet.'),
  lineTool(
    host,
    'spreadsheet_insert_columns',
    'insertColumns',
    'Insert empty columns before column `at` (A is 1) of an unprotected sheet.',
  ),
  lineTool(
    host,
    'spreadsheet_delete_columns',
    'deleteColumns',
    'Delete columns starting at column `at` (A is 1) of an unprotected sheet.',
  ),
  {
    name: 'spreadsheet_set_size',
    label: 'Resize',
    description:
      'Set the pixel width of columns (up to 1800) or height of rows (up to 546) of an unprotected sheet; 0 hides them.',
    inputSchema: {
      type: 'object',
      properties: {
        ...LINES.properties,
        line: { type: 'string', enum: ['column', 'row'] },
        size: { type: 'number', minimum: 0, maximum: 1800 },
      },
      required: ['sheet', 'revision', 'at', 'line', 'size'],
    },
    async execute(input, signal, target) {
      const value = record(input);
      const { at, size, line } = value;
      const count = value.count ?? 1;
      if (!Number.isInteger(at) || !Number.isInteger(count) || typeof size !== 'number')
        throw new Error('INVALID_INPUT: at and count must be integers and size a number.');
      if (line !== 'column' && line !== 'row') throw new Error('INVALID_INPUT: line must be column or row.');
      return edit(host, target, signal, {
        sheet: text(value, 'sheet'),
        revision: revision(value),
        edits: [
          { kind: line === 'column' ? 'columnWidth' : 'rowHeight', at: at as number, count: count as number, size },
        ],
      });
    },
  },
  {
    name: 'spreadsheet_add_sheet',
    label: 'Add sheet',
    description: 'Add an empty sheet after the last one.',
    inputSchema: {
      type: 'object',
      properties: {
        revision: REVISION,
        name: { type: 'string', description: 'Up to 31 characters, no [ ] : * ? / \\.' },
      },
      required: ['revision', 'name'],
    },
    async execute(input, signal, target) {
      const value = record(input);
      const name = text(value, 'name');
      return edit(host, target, signal, {
        sheet: name,
        revision: revision(value),
        edits: [{ kind: 'addSheet', name }],
      });
    },
  },
  {
    name: 'spreadsheet_undo',
    label: 'Undo',
    description: 'Undo the last change to the workbook, whoever made it.',
    inputSchema: { type: 'object', properties: { revision: REVISION, sheet: SHEET }, required: ['revision'] },
    async execute(input, signal, target) {
      const value = record(input);
      const sheet = value.sheet === undefined ? '' : text(value, 'sheet');
      return edit(host, target, signal, { sheet, revision: revision(value), edits: [{ kind: 'undo' }] });
    },
  },
];
