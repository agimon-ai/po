import { useT } from '@agimon-ai/po-core/web';
import { useCallback, useEffect, useRef, useState } from 'react';

import { api } from '../../../../../../../generated/client';
import { SPREADSHEET_CHANGED_EVENT } from '../../../../../../constants/spreadsheet';
import type { AuthorCanvasPanelProps } from '../../../../../../types/authorCanvas';
import type { SpreadsheetEdit, SpreadsheetView } from '../../../../../../types/spreadsheetApi';
import { cellName, parseRange, rangeName, type SpreadsheetRange } from '../_lib/spreadsheetRange';
import {
  type SpreadsheetCanvasAction,
  type SpreadsheetCanvasMark,
  SpreadsheetCanvasView,
} from './SpreadsheetCanvasView';

type Message = { tone: 'dim' | 'red'; text: string };

/** The edit API's batch limit. */
const MAX_BATCH = 500;

/**
 * Author's canvas for an `.xlsx`: GridCraft on the server holds the workbook and writes each change to
 * the file, except for artifacts and workbooks the person has not agreed to save yet.
 */
export function SpreadsheetCanvasPanel({
  sessionId,
  source,
  activeTool = 'select',
  pendingCandidate = false,
  cellAnnotations,
  displayedCells = [],
  onAnnotationCandidate,
}: AuthorCanvasPanelProps) {
  const t = useT();
  const { path } = source;
  const [view, setView] = useState<SpreadsheetView>();
  const [failed, setFailed] = useState<string>();
  const [message, setMessage] = useState<Message>();
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const [selection, setSelection] = useState<SpreadsheetRange>();
  const [candidate, setCandidate] = useState<SpreadsheetRange>();
  const [draft, setDraft] = useState<string>();
  const grid = useRef<HTMLDivElement>(null);
  const sheet = view?.sheet.name ?? '';
  // Region and Comment come from Author's dock; on an Author build without cell candidates they stay off here.
  const annotating =
    cellAnnotations === true && onAnnotationCandidate !== undefined
      ? activeTool === 'mark'
        ? ('region' as const)
        : activeTool === 'comment'
          ? ('point' as const)
          : undefined
      : undefined;

  const load = useCallback(
    async (name: string) => {
      if (sessionId === null) return;
      const result = await api.session(sessionId).view({ query: { path, sheet: name } });
      if (!result.ok) {
        setFailed(result.error || t('spreadsheet.cannotOpen', 'Po could not open this workbook.'));
        return;
      }
      setFailed(undefined);
      setView(result.data);
    },
    [path, sessionId, t],
  );

  useEffect(() => {
    void load('');
  }, [load]);

  // An agent tool changed this workbook: show its result.
  useEffect(() => {
    const changed = (event: Event) => {
      const detail = (event as CustomEvent<{ sessionId?: string; path?: string }>).detail;
      if (detail?.sessionId === sessionId && detail.path === path) void load(sheet);
    };
    window.addEventListener(SPREADSHEET_CHANGED_EVENT, changed);
    return () => window.removeEventListener(SPREADSHEET_CHANGED_EVENT, changed);
  }, [load, path, sessionId, sheet]);

  // Author kept or discarded the mark, so the dashed candidate goes.
  useEffect(() => {
    if (!pendingCandidate) setCandidate(undefined);
  }, [pendingCandidate]);

  const focusGrid = () => grid.current?.querySelector<HTMLElement>('[tabindex="0"]')?.focus({ preventScroll: true });

  // Keep one lock across a draft commit and the action that depends on it, even before React renders busy.
  async function perform(work: () => Promise<void>) {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    try {
      await work();
    } catch (error) {
      setMessage({ tone: 'red', text: error instanceof Error ? error.message : String(error) });
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  async function change(edits: SpreadsheetEdit[], doing: string): Promise<boolean> {
    if (sessionId === null || view === undefined) return false;
    setMessage({ tone: 'dim', text: doing });
    const result = await api.session(sessionId).edit({ body: { path, sheet, revision: view.revision, edits } });
    if (!result.ok) {
      // Someone else changed the workbook first: show theirs rather than overwrite it.
      if (result.status === 409) await load(sheet);
      setMessage({
        tone: 'red',
        text:
          result.status === 409
            ? t('spreadsheet.conflict', 'The workbook changed while you were editing. Po reloaded it; try again.')
            : result.status === 0
              ? t(
                  'spreadsheet.unconfirmed',
                  'Po lost the connection to the server. Your change could not be confirmed.',
                )
              : result.error || t('spreadsheet.cannotChange', 'Po could not make that change.'),
      });
      return false;
    }
    setView(result.data);
    setMessage(undefined);
    return true;
  }

  async function flushDraft(): Promise<boolean> {
    if (draft === undefined) return true;
    if (selection === undefined) return false;
    const cell = cellName(selection.row, selection.column);
    if (
      !(await change(
        [{ kind: 'setCell', cell, input: draft }],
        t('spreadsheet.savingCell', 'Saving {cell}…', { cell }),
      ))
    )
      return false;
    setDraft(undefined);
    return true;
  }

  async function commit(destination: SpreadsheetRange) {
    if (!(await flushDraft())) return;
    setSelection(destination);
    focusGrid();
  }

  async function act(action: SpreadsheetCanvasAction) {
    if (view === undefined || sessionId === null) return;
    if (action === 'download' || action === 'consent') {
      if (!(await flushDraft())) return;
      if (action === 'download') {
        const result = await api.session(sessionId).download({ query: { path } });
        if (!result.ok) {
          setMessage({
            tone: 'red',
            text: result.error || t('spreadsheet.cannotExport', 'Po could not export the workbook.'),
          });
          return;
        }
        const link = document.createElement('a');
        link.href = `data:application/vnd.openxmlformats-officedocument.spreadsheetml.sheet;base64,${result.data.xlsx}`;
        link.download = result.data.name;
        link.click();
        return;
      }
      const result = await api.session(sessionId).consent({ body: { path, sheet } });
      if (result.ok) {
        setView(result.data);
        setMessage(undefined);
      } else
        setMessage({
          tone: 'red',
          text: result.error || t('spreadsheet.cannotSave', 'Po could not save the workbook.'),
        });
      return;
    }
    if (draft !== undefined) return;
    if (action === 'undo') {
      await change([{ kind: 'undo' }], t('spreadsheet.undoing', 'Undoing…'));
      return;
    }
    if (action === 'addSheet') {
      const names = new Set(view.sheets.map((entry) => entry.name));
      let index = view.sheets.length + 1;
      while (names.has(`Sheet${index}`)) index += 1;
      await change([{ kind: 'addSheet', name: `Sheet${index}` }], t('spreadsheet.addingSheet', 'Adding a sheet…'));
      return;
    }
    if (selection === undefined) return;
    const rows = action === 'insertRow' || action === 'deleteRow';
    const kind = (
      {
        insertRow: 'insertRows',
        deleteRow: 'deleteRows',
        insertColumn: 'insertColumns',
        deleteColumn: 'deleteColumns',
      } as const
    )[action];
    await change(
      [
        {
          kind,
          at: (rows ? selection.row : selection.column) + 1,
          count: rows ? selection.rows : selection.columns,
        },
      ],
      t('spreadsheet.updating', 'Updating the sheet…'),
    );
  }

  function select(range: SpreadsheetRange, done: boolean) {
    if (inFlight.current) return;
    if (draft !== undefined) {
      if (done) void perform(() => commit(range));
      return;
    }
    if (annotating === undefined) {
      setSelection(range);
      return;
    }
    setCandidate(range);
    if (!done || onAnnotationCandidate === undefined || view === undefined) return;
    const quote = view.sheet.rows
      .slice(range.row, range.row + range.rows)
      .flatMap((cells) => cells.slice(range.column, range.column + range.columns))
      .flatMap((cell) => (cell === null || cell === undefined ? [] : [cell.text]))
      .join(' · ')
      .slice(0, 500);
    onAnnotationCandidate({
      mode: annotating,
      cell: { sheet, range: rangeName(range) },
      ...(quote === '' ? {} : { quote }),
      viewport: { width: grid.current?.clientWidth ?? 0, height: grid.current?.clientHeight ?? 0 },
    });
  }

  const marks: SpreadsheetCanvasMark[] = [
    ...displayedCells.flatMap(({ ordinal, sheet: name, range }) => {
      const parsed = name === sheet ? parseRange(range) : undefined;
      return parsed === undefined ? [] : [{ ...parsed, ordinal }];
    }),
    ...(candidate !== undefined && pendingCandidate ? [candidate] : []),
  ];

  return (
    <div ref={grid} className="flex min-h-0 min-w-0 flex-1 flex-col">
      <SpreadsheetCanvasView
        view={view}
        state={failed !== undefined ? 'error' : view === undefined ? 'loading' : 'ready'}
        message={failed !== undefined ? { tone: 'red', text: failed } : message}
        selection={selection}
        marks={marks}
        annotating={draft === undefined ? annotating : undefined}
        draft={draft}
        busy={busy}
        onSelectSheet={(name) => {
          if (name === sheet) return;
          void perform(async () => {
            if (!(await flushDraft())) return;
            setSelection(undefined);
            await load(name);
          });
        }}
        onSelect={select}
        onDraft={(text) => {
          if (!inFlight.current) setDraft(text);
        }}
        onCommit={(move) => {
          if (draft === undefined || selection === undefined || view === undefined) return;
          void perform(() =>
            commit({
              row: Math.min(view.sheet.rows.length - 1, selection.row + (move === 'down' ? 1 : 0)),
              column: Math.min(view.sheet.widths.length - 1, selection.column + (move === 'right' ? 1 : 0)),
              rows: 1,
              columns: 1,
            }),
          );
        }}
        onClear={() => {
          if (selection === undefined || draft !== undefined) return;
          // Only the cells that hold something, so a whole column clears in one batch.
          const cells = view?.sheet.rows.slice(selection.row, selection.row + selection.rows).flatMap((cells, row) =>
            cells.slice(selection.column, selection.column + selection.columns).flatMap((cell, column) =>
              cell === null || cell === undefined
                ? []
                : [
                    {
                      kind: 'setCell' as const,
                      cell: cellName(selection.row + row, selection.column + column),
                      input: '',
                    },
                  ],
            ),
          );
          if (cells === undefined || cells.length === 0) return;
          if (cells.length > MAX_BATCH)
            setMessage({
              tone: 'red',
              text: t('spreadsheet.clearLimit', 'Clear up to {count} cells at a time.', { count: MAX_BATCH }),
            });
          else
            void perform(async () => {
              await change(cells, t('spreadsheet.clearing', 'Clearing…'));
            });
        }}
        onPaste={(cells) => {
          if (draft !== undefined) return;
          if (cells.length > MAX_BATCH)
            setMessage({
              tone: 'red',
              text: t('spreadsheet.pasteLimit', 'Paste up to {count} cells at a time.', { count: MAX_BATCH }),
            });
          else
            void perform(async () => {
              await change(
                cells.map((cell) => ({ kind: 'setCell' as const, ...cell })),
                t('spreadsheet.pasting', 'Pasting…'),
              );
            });
        }}
        onResize={(line, index, size) => {
          if (draft !== undefined) return;
          // Dragging an edge inside whole selected columns or rows sizes all of them, as other spreadsheets do.
          const whole =
            selection !== undefined &&
            (line === 'column'
              ? selection.rows >= (view?.sheet.rows.length ?? 0) &&
                index >= selection.column &&
                index < selection.column + selection.columns
              : selection.columns >= (view?.sheet.widths.length ?? 0) &&
                index >= selection.row &&
                index < selection.row + selection.rows);
          const at = whole ? (line === 'column' ? selection.column : selection.row) : index;
          const count = whole ? (line === 'column' ? selection.columns : selection.rows) : 1;
          void perform(async () => {
            await change(
              [{ kind: line === 'column' ? 'columnWidth' : 'rowHeight', at: at + 1, count, size }],
              t('spreadsheet.resizing', 'Resizing…'),
            );
          });
        }}
        onAction={(action) => void perform(() => act(action))}
      />
    </div>
  );
}
