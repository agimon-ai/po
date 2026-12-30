import { useT } from '@agimon-ai/po-core/web';
import { Button, LockIcon } from '@agimon-ai/po-web-components';
import { type ClipboardEvent, type KeyboardEvent, type PointerEvent, useLayoutEffect, useRef, useState } from 'react';

import type { SpreadsheetView } from '../../../../../../types/spreadsheetApi';
import {
  blockText,
  cellName,
  columnName,
  farCorner,
  pastedCells,
  rangeName,
  type SpreadsheetRange,
  spanning,
} from '../_lib/spreadsheetRange';

export interface SpreadsheetCanvasMark extends SpreadsheetRange {
  /** Absent while the mark is a candidate the person has not commented on yet. */
  ordinal?: number;
}

export type SpreadsheetCanvasAction =
  | 'insertRow'
  | 'deleteRow'
  | 'insertColumn'
  | 'deleteColumn'
  | 'addSheet'
  | 'undo'
  | 'download'
  | 'consent';

export interface SpreadsheetCanvasViewProps {
  view?: SpreadsheetView;
  /** Set while the workbook opens for the first time, or when it could not open. */
  state?: 'ready' | 'loading' | 'error';
  /** Shown below the toolbar: progress, or why the last change was refused. */
  message?: { tone: 'dim' | 'red'; text: string };
  selection?: SpreadsheetRange;
  marks?: readonly SpreadsheetCanvasMark[];
  /** Author's Region or Comment tool is on: drags mark cells and nothing edits. */
  annotating?: 'region' | 'point';
  /** The draft text while the selected cell is being edited. */
  draft?: string;
  busy?: boolean;
  onSelectSheet?: (name: string) => void;
  /** `done` is false while a drag is still extending the block. */
  onSelect?: (range: SpreadsheetRange, done: boolean) => void;
  onDraft?: (text: string | undefined) => void;
  /** `move` is where the selection goes after the commit: down for Enter, right for Tab. */
  onCommit?: (move: 'down' | 'right') => void;
  onClear?: () => void;
  onAction?: (action: SpreadsheetCanvasAction) => void;
  /** A header edge was dragged: the new pixel size for column or row `index` (zero-based). */
  onResize?: (line: 'column' | 'row', index: number, size: number) => void;
  /** Tab-separated text was pasted at the selection. */
  onPaste?: (cells: { cell: string; input: string }[]) => void;
}

const ROW_HEADER = 48;
const COLUMN_HEADER = 24;
/** ponytail: hidden lines (size 0) show at this size instead of being skipped. */
const MIN_LINE = 8;

type Cell = { row: number; column: number };
type Drag =
  | { kind: 'cells'; origin: Cell }
  | { kind: 'columns' | 'rows'; origin: number }
  | { kind: 'resize'; line: 'column' | 'row'; index: number; start: number; size: number };

const offsets = (sizes: readonly number[], start: number) => {
  const result = [start];
  for (const size of sizes) result.push(result.at(-1)! + size);
  return result;
};

function cellAt(target: EventTarget): Cell | undefined {
  const cell = (target as HTMLElement).closest<HTMLElement>('td[data-row]');
  return cell === null ? undefined : { row: Number(cell.dataset.row), column: Number(cell.dataset.column) };
}

/** Which header, resize edge or corner a pointer is on. */
function headerAt(target: EventTarget) {
  const element = (target as HTMLElement).closest<HTMLElement>('[data-header]');
  if (element === null) return undefined;
  return {
    kind: element.dataset.header as 'column' | 'row' | 'corner' | 'resize-column' | 'resize-row',
    index: Number(element.dataset.index ?? 0),
  };
}

export function SpreadsheetCanvasView({
  view,
  state = 'ready',
  message,
  selection,
  marks = [],
  annotating,
  draft,
  busy = false,
  onSelectSheet,
  onSelect,
  onDraft,
  onCommit,
  onClear,
  onAction,
  onResize,
  onPaste,
}: SpreadsheetCanvasViewProps) {
  const t = useT();
  const drag = useRef<Drag | undefined>(undefined);
  // The cell a selection grows from: a click sets it, shift-click and shift-arrows keep it.
  const origin = useRef<Cell | undefined>(undefined);
  // The block a drag last reached; the release reports it as done.
  const reached = useRef<SpreadsheetRange | undefined>(undefined);
  const [resizing, setResizing] = useState<{ line: 'column' | 'row'; index: number; size: number }>();
  const [formulaEditing, setFormulaEditing] = useState(false);
  const grid = useRef<HTMLDivElement>(null);
  const inlineEditor = useRef<HTMLInputElement>(null);
  const formulaBar = useRef<HTMLInputElement>(null);
  const editing = draft !== undefined && selection !== undefined;
  const inlineEditing = editing && !formulaEditing;
  useLayoutEffect(() => {
    if (!editing || busy) return;
    const input = formulaEditing ? formulaBar.current : inlineEditor.current;
    if (input === null || input.ownerDocument.activeElement === input) return;
    input.focus({ preventScroll: true });
    if (!formulaEditing) input.setSelectionRange(input.value.length, input.value.length);
  }, [busy, editing, formulaEditing]);
  const startInline = (text: string) => {
    setFormulaEditing(false);
    onDraft?.(text);
  };
  if (state === 'loading' || view === undefined)
    return state === 'error' ? (
      <p role="alert" className="p-4 text-base text-po-red">
        {message?.text ?? t('spreadsheet.cannotOpen', 'Po could not open this workbook.')}
      </p>
    ) : (
      <p role="status" className="p-4 text-base text-po-dim">
        {t('spreadsheet.opening', 'Opening workbook…')}
      </p>
    );

  const { sheet } = view;
  const editable = !sheet.protected && annotating === undefined && !busy;
  const active = selection === undefined ? undefined : sheet.rows[selection.row]?.[selection.column];
  const canResize = editable && !editing;
  const widths = sheet.widths.map((width, index) =>
    Math.max(MIN_LINE, resizing?.line === 'column' && resizing.index === index ? resizing.size : width),
  );
  const heights = sheet.rows.map((_, index) =>
    Math.max(
      MIN_LINE,
      resizing?.line === 'row' && resizing.index === index ? resizing.size : (sheet.heights[index] ?? 20),
    ),
  );
  const lefts = offsets(widths, ROW_HEADER);
  const tops = offsets(heights, COLUMN_HEADER);
  const lastRow = sheet.rows.length - 1;
  const lastColumn = widths.length - 1;
  const frame = (range: SpreadsheetRange) => ({
    left: lefts[range.column]!,
    top: tops[range.row]!,
    width: lefts[range.column + range.columns]! - lefts[range.column]!,
    height: tops[range.row + range.rows]! - tops[range.row]!,
  });
  // A single cell selected anywhere (a click, Enter after an edit) is where the next block grows from.
  if (selection !== undefined && (origin.current === undefined || (selection.rows === 1 && selection.columns === 1)))
    origin.current = { row: selection.row, column: selection.column };

  const select = (range: SpreadsheetRange, done: boolean) => {
    reached.current = done ? undefined : range;
    onSelect?.(range, done);
  };
  const columnsBetween = (a: number, b: number): SpreadsheetRange => ({
    row: 0,
    rows: lastRow + 1,
    column: Math.min(a, b),
    columns: Math.abs(a - b) + 1,
  });
  const rowsBetween = (a: number, b: number): SpreadsheetRange => ({
    column: 0,
    columns: lastColumn + 1,
    row: Math.min(a, b),
    rows: Math.abs(a - b) + 1,
  });

  const pointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    if (busy) {
      event.preventDefault();
      return;
    }
    const header = headerAt(event.target);
    const cell = cellAt(event.target);
    if (header === undefined && cell === undefined) return;
    // Keep the editor focused until the panel has accepted the edit and moved the selection.
    if (editing) event.preventDefault();
    else event.currentTarget.focus({ preventScroll: true });
    if (header?.kind === 'resize-column' || header?.kind === 'resize-row') {
      if (!canResize) return;
      const line = header.kind === 'resize-column' ? 'column' : 'row';
      const size = line === 'column' ? widths[header.index]! : heights[header.index]!;
      drag.current = {
        kind: 'resize',
        line,
        index: header.index,
        start: line === 'column' ? event.clientX : event.clientY,
        size,
      };
      event.currentTarget.setPointerCapture(event.pointerId);
      setResizing({ line, index: header.index, size });
      return;
    }
    if (header?.kind === 'corner') {
      origin.current = { row: 0, column: 0 };
      select({ row: 0, column: 0, rows: lastRow + 1, columns: lastColumn + 1 }, true);
      return;
    }
    if (header?.kind === 'column') {
      const from = event.shiftKey && selection !== undefined ? selection.column : header.index;
      drag.current = { kind: 'columns', origin: from };
      origin.current = { row: 0, column: from };
      select(columnsBetween(from, header.index), false);
      return;
    }
    if (header?.kind === 'row') {
      const from = event.shiftKey && selection !== undefined ? selection.row : header.index;
      drag.current = { kind: 'rows', origin: from };
      origin.current = { row: from, column: 0 };
      select(rowsBetween(from, header.index), false);
      return;
    }
    if (cell === undefined) return;
    if (annotating === 'point') {
      select(spanning(cell, cell), true);
      return;
    }
    const from = event.shiftKey && origin.current !== undefined ? origin.current : cell;
    origin.current = from;
    drag.current = { kind: 'cells', origin: from };
    select(spanning(from, cell), false);
  };
  const pointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const current = drag.current;
    if (current?.kind === 'resize') {
      const moved = (current.line === 'column' ? event.clientX : event.clientY) - current.start;
      setResizing({ line: current.line, index: current.index, size: Math.max(0, Math.round(current.size + moved)) });
      return;
    }
    if (current === undefined) return;
    if (current.kind === 'cells') {
      const cell = cellAt(event.target);
      if (cell !== undefined) select(spanning(current.origin, cell), false);
      return;
    }
    const header = headerAt(event.target);
    if (current.kind === 'columns' && header?.kind === 'column')
      select(columnsBetween(current.origin, header.index), false);
    if (current.kind === 'rows' && header?.kind === 'row') select(rowsBetween(current.origin, header.index), false);
  };
  const pointerUp = () => {
    const current = drag.current;
    drag.current = undefined;
    if (current?.kind === 'resize') {
      if (resizing !== undefined && resizing.size !== current.size)
        onResize?.(resizing.line, resizing.index, resizing.size);
      setResizing(undefined);
      return;
    }
    if (current !== undefined && reached.current !== undefined) select(reached.current, true);
  };

  const keyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (busy || editing || annotating !== undefined) return;
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'z') {
      event.preventDefault();
      if (!busy && view.revision > 0) onAction?.('undo');
      return;
    }
    if (selection === undefined) return;
    const moves: Record<string, [number, number]> = {
      ArrowUp: [-1, 0],
      ArrowDown: [1, 0],
      ArrowLeft: [0, -1],
      ArrowRight: [0, 1],
    };
    const move = moves[event.key];
    if (move !== undefined) {
      event.preventDefault();
      const from = event.shiftKey
        ? farCorner(origin.current!, selection)
        : { row: selection.row, column: selection.column };
      const to = {
        row: Math.max(0, Math.min(lastRow, from.row + move[0])),
        column: Math.max(0, Math.min(lastColumn, from.column + move[1])),
      };
      if (!event.shiftKey) origin.current = to;
      select(spanning(event.shiftKey ? origin.current! : to, to), true);
    } else if (!editable) return;
    else if (event.key === 'Enter' || event.key === 'F2') {
      event.preventDefault();
      startInline(active?.input ?? '');
    } else if (event.key === 'Delete' || event.key === 'Backspace') {
      event.preventDefault();
      onClear?.();
    } else if (event.key.length === 1 && !event.metaKey && !event.ctrlKey && !event.altKey) {
      event.preventDefault();
      startInline(event.key);
    }
  };
  const copy = (event: ClipboardEvent<HTMLDivElement>) => {
    if (editing || selection === undefined) return;
    event.preventDefault();
    event.clipboardData.setData('text/plain', blockText(sheet.rows, selection));
  };
  const paste = (event: ClipboardEvent<HTMLDivElement>) => {
    if (editing || !editable || selection === undefined) return;
    event.preventDefault();
    const cells = pastedCells(event.clipboardData.getData('text/plain'), selection);
    if (cells.length > 0) onPaste?.(cells);
  };
  const editorKeys = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key !== 'Enter' && event.key !== 'Tab' && event.key !== 'Escape') return;
    if (!editing) return;
    event.preventDefault();
    if (busy) return;
    if (event.key === 'Escape') {
      onDraft?.(undefined);
      grid.current?.focus({ preventScroll: true });
    } else {
      onCommit?.(event.key === 'Tab' ? 'right' : 'down');
    }
  };
  const lineEdits = canResize && selection !== undefined;
  const inColumns = (column: number) =>
    selection !== undefined && column >= selection.column && column < selection.column + selection.columns;
  const inRows = (row: number) =>
    selection !== undefined && row >= selection.row && row < selection.row + selection.rows;

  return (
    <div data-testid="spreadsheet-canvas" className="flex min-h-0 min-w-0 flex-1 flex-col bg-po-panel">
      <div
        role="toolbar"
        aria-label={t('spreadsheet.workbook', 'Workbook')}
        className="flex shrink-0 flex-wrap items-center gap-1 border-b border-po-border bg-po-bg px-2 py-1"
      >
        <Button size="xs" variant="ghost" disabled={!lineEdits} onClick={() => onAction?.('insertRow')}>
          {t('spreadsheet.insertRow', 'Insert row')}
        </Button>
        <Button size="xs" variant="ghost" disabled={!lineEdits} onClick={() => onAction?.('deleteRow')}>
          {t('spreadsheet.deleteRow', 'Delete row')}
        </Button>
        <Button size="xs" variant="ghost" disabled={!lineEdits} onClick={() => onAction?.('insertColumn')}>
          {t('spreadsheet.insertColumn', 'Insert column')}
        </Button>
        <Button size="xs" variant="ghost" disabled={!lineEdits} onClick={() => onAction?.('deleteColumn')}>
          {t('spreadsheet.deleteColumn', 'Delete column')}
        </Button>
        <Button
          size="xs"
          variant="ghost"
          disabled={busy || editing || annotating !== undefined}
          onClick={() => onAction?.('addSheet')}
        >
          {t('spreadsheet.addSheet', 'Add sheet')}
        </Button>
        <Button
          size="xs"
          variant="ghost"
          disabled={busy || editing || annotating !== undefined || view.revision === 0}
          onClick={() => onAction?.('undo')}
        >
          {t('spreadsheet.undo', 'Undo')}
        </Button>
        <span className="flex-1" />
        <span role="status" className="px-2 text-sm text-po-dim">
          {view.file.state === 'saved'
            ? t('spreadsheet.saved', 'Changes save to the file')
            : view.file.state === 'readOnly'
              ? t('spreadsheet.artifactDownload', 'Artifact: download to keep changes')
              : t('spreadsheet.unsaved', 'Not saved yet')}
        </span>
        <Button size="xs" variant="outline" disabled={busy} onClick={() => onAction?.('download')}>
          {t('spreadsheet.download', 'Download copy')}
        </Button>
      </div>
      <div className="flex shrink-0 items-center border-b border-po-border bg-po-bg text-base">
        <span className="w-24 truncate border-r border-po-border px-3 py-2 font-mono text-sm text-po-text">
          {selection === undefined ? '' : rangeName(selection)}
        </span>
        <span aria-hidden="true" className="px-3 font-mono text-sm italic text-po-dim">
          fx
        </span>
        <input
          ref={formulaBar}
          aria-label={t('spreadsheet.cellContents', 'Cell contents')}
          readOnly={!editable || selection === undefined}
          value={editing ? draft : (active?.input ?? '')}
          onFocus={() => setFormulaEditing(true)}
          onChange={(event) => onDraft?.(event.target.value)}
          onKeyDown={editorKeys}
          className={`min-w-0 flex-1 bg-transparent py-2 pr-3 text-po-hi outline-none ${active?.input.startsWith('=') ? 'font-mono text-sm' : ''}`}
        />
      </div>
      {sheet.protected ? (
        <p className="flex shrink-0 items-center gap-2 border-b border-po-border px-3 py-2 text-sm text-po-dim">
          <LockIcon aria-hidden="true" className="size-4 shrink-0" />
          {t(
            'spreadsheet.protectedFeedback',
            '{name} is protected in the workbook, so Po keeps it read-only. You can still mark cells for feedback.',
            { name: sheet.name },
          )}
        </p>
      ) : null}
      {view.file.state === 'consent' ? (
        <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-po-border px-3 py-2 text-sm text-po-magenta">
          <span className="min-w-0 flex-1">
            {t(
              'spreadsheet.lossy',
              "This workbook has parts Po's engine may simplify when it saves ({parts}). Your changes stay here until you choose to save.",
              { parts: view.file.lossyParts.join(', ') },
            )}
          </span>
          <Button size="xs" variant="outline" disabled={busy} onClick={() => onAction?.('consent')}>
            {t('spreadsheet.save', 'Save to the file')}
          </Button>
        </div>
      ) : null}
      {message === undefined ? null : (
        <p
          role={message.tone === 'red' ? 'alert' : 'status'}
          className={`shrink-0 border-b border-po-border px-3 py-1 text-sm ${message.tone === 'red' ? 'text-po-red' : 'text-po-dim'}`}
        >
          {message.text}
        </p>
      )}
      <div
        ref={grid}
        tabIndex={0}
        aria-label={t('spreadsheet.sheetCells', '{sheet} cells', { sheet: sheet.name })}
        onPointerDown={pointerDown}
        onPointerMove={pointerMove}
        onPointerUp={pointerUp}
        onPointerCancel={pointerUp}
        onDoubleClick={(event) => {
          if (editable && !editing && selection !== undefined && cellAt(event.target) !== undefined)
            startInline(active?.input ?? '');
        }}
        onKeyDown={keyDown}
        onCopy={copy}
        onPaste={paste}
        className={`relative min-h-0 flex-1 touch-none select-none overflow-auto outline-none ${annotating === undefined ? 'cursor-cell' : 'cursor-crosshair'}`}
      >
        <table
          style={{ width: lefts.at(-1) }}
          className="table-fixed border-separate border-spacing-0 text-base text-po-text"
        >
          <caption className="sr-only">{sheet.name}</caption>
          <colgroup>
            <col style={{ width: ROW_HEADER }} />
            {widths.map((width, column) => (
              <col key={column} style={{ width }} />
            ))}
          </colgroup>
          <thead>
            <tr style={{ height: COLUMN_HEADER }}>
              <th
                data-header="corner"
                aria-label={t('spreadsheet.selectAll', 'Select all')}
                className="sticky left-0 top-0 z-20 cursor-default border-b border-r border-po-border bg-po-rail"
              />
              {widths.map((_, column) => (
                <th
                  key={column}
                  scope="col"
                  data-header="column"
                  data-index={column}
                  className={`sticky top-0 z-10 cursor-s-resize border-b border-r border-po-border-soft text-sm font-normal ${inColumns(column) ? 'bg-po-selected/20 text-po-hi' : 'bg-po-rail text-po-dim'}`}
                >
                  {columnName(column)}
                  {canResize ? (
                    <span
                      data-header="resize-column"
                      data-index={column}
                      aria-hidden="true"
                      className="absolute -right-1 top-0 z-10 h-full w-2 cursor-col-resize hover:bg-po-selected"
                    />
                  ) : null}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {sheet.rows.map((cells, row) => (
              <tr key={row} style={{ height: heights[row] }}>
                <th
                  scope="row"
                  data-header="row"
                  data-index={row}
                  className={`sticky left-0 z-10 cursor-e-resize border-b border-r border-po-border text-sm font-normal ${inRows(row) ? 'bg-po-selected/20 text-po-hi' : 'bg-po-rail text-po-dim'}`}
                >
                  {row + 1}
                  {canResize ? (
                    <span
                      data-header="resize-row"
                      data-index={row}
                      aria-hidden="true"
                      className="absolute -bottom-1 left-0 z-10 h-2 w-full cursor-row-resize hover:bg-po-selected"
                    />
                  ) : null}
                </th>
                {widths.map((_, column) => {
                  const cell = cells[column];
                  return (
                    <td
                      key={column}
                      data-row={row}
                      data-column={column}
                      aria-label={cell === null || cell === undefined ? cellName(row, column) : undefined}
                      className={`truncate border-b border-r border-po-border-soft px-2 ${cell?.numeric ? 'text-right tabular-nums' : ''} ${cell?.bold ? 'font-semibold text-po-hi' : ''}`}
                    >
                      {cell?.text}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
        {marks.map((mark, position) => (
          <div
            key={position}
            aria-hidden="true"
            style={frame(mark)}
            className={`pointer-events-none absolute border-2 border-po-magenta bg-po-magenta/10 ${mark.ordinal === undefined ? 'border-dashed' : ''}`}
          >
            <span
              className={`absolute -left-3 -top-3 flex h-6 min-w-6 items-center justify-center rounded-full border-2 px-1 text-sm font-semibold ${mark.ordinal === undefined ? 'border-po-magenta bg-po-panel text-po-magenta' : 'border-po-panel bg-po-magenta text-po-rail'}`}
            >
              {mark.ordinal ?? '+'}
            </span>
          </div>
        ))}
        {selection === undefined || annotating !== undefined ? null : (
          <div
            aria-hidden={!inlineEditing}
            style={frame(editing ? { ...selection, rows: 1, columns: 1 } : selection)}
            className={`absolute border-2 border-po-selected ${inlineEditing ? 'z-20 bg-po-panel' : 'pointer-events-none bg-po-selected/10'}`}
          >
            {inlineEditing ? (
              <input
                ref={inlineEditor}
                aria-label={t('spreadsheet.editCell', 'Edit {cell}', {
                  cell: cellName(selection.row, selection.column),
                })}
                readOnly={busy}
                value={draft}
                onChange={(event) => onDraft?.(event.target.value)}
                onKeyDown={editorKeys}
                onPointerDown={(event) => event.stopPropagation()}
                className="size-full bg-transparent px-2 text-base text-po-hi outline-none"
              />
            ) : null}
          </div>
        )}
      </div>
      <nav
        aria-label={t('spreadsheet.sheets', 'Sheets')}
        className="flex shrink-0 gap-1 overflow-x-auto border-t border-po-border bg-po-bg px-2 py-1"
      >
        {view.sheets.map((entry) => (
          <Button
            key={entry.name}
            size="xs"
            variant={entry.name === sheet.name ? 'secondary' : 'ghost'}
            aria-current={entry.name === sheet.name ? 'page' : undefined}
            disabled={busy}
            onClick={() => onSelectSheet?.(entry.name)}
          >
            {entry.protected ? (
              <LockIcon aria-label={t('spreadsheet.protected', 'protected')} className="size-3.5" />
            ) : null}
            {entry.name}
          </Button>
        ))}
      </nav>
    </div>
  );
}
