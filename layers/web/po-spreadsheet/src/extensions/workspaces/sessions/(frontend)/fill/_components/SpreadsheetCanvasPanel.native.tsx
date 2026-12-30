import { useT } from '@agimon-ai/po-core/native';
import { useCallback, useEffect, useState } from 'react';
import { DeviceEventEmitter } from 'react-native';

import { api } from '../../../../../../../generated/client.native';
import { SPREADSHEET_CHANGED_EVENT } from '../../../../../../constants/spreadsheet';
import type { AuthorCanvasPanelProps } from '../../../../../../types/authorCanvas';
import type { SpreadsheetEdit, SpreadsheetView } from '../../../../../../types/spreadsheetApi';
import { cellName } from '../_lib/spreadsheetRange';
import { type SpreadsheetPhoneAction, SpreadsheetCanvasViewNative } from './SpreadsheetCanvasView.native';

type Message = { tone: 'dim' | 'red'; text: string };

/** The phone's `.xlsx` canvas: the same session API and save rules as the web canvas, a cell at a time. */
export function SpreadsheetCanvasPanelNative({ sessionId, source }: AuthorCanvasPanelProps) {
  const t = useT();
  const { path } = source;
  const [view, setView] = useState<SpreadsheetView>();
  const [failed, setFailed] = useState<string>();
  const [message, setMessage] = useState<Message>();
  const [busy, setBusy] = useState(false);
  const [selection, setSelection] = useState<{ row: number; column: number }>();
  const [draft, setDraft] = useState<string>();
  const sheet = view?.sheet.name ?? '';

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
    const subscription = DeviceEventEmitter.addListener(
      SPREADSHEET_CHANGED_EVENT,
      (detail: { sessionId?: string; path?: string }) => {
        if (detail.sessionId === sessionId && detail.path === path) void load(sheet);
      },
    );
    return () => subscription.remove();
  }, [load, path, sessionId, sheet]);

  async function change(edits: SpreadsheetEdit[], doing: string): Promise<boolean> {
    if (sessionId === null || view === undefined) return false;
    setBusy(true);
    setMessage({ tone: 'dim', text: doing });
    try {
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
                ? t('spreadsheet.disconnected', 'Po lost the connection to the server. Your change was not made.')
                : result.error || t('spreadsheet.cannotChange', 'Po could not make that change.'),
        });
        return false;
      }
      setView(result.data);
      setMessage(undefined);
      return true;
    } finally {
      setBusy(false);
    }
  }

  async function act(action: SpreadsheetPhoneAction) {
    if (view === undefined || sessionId === null) return;
    if (action === 'consent') {
      setBusy(true);
      try {
        const result = await api.session(sessionId).consent({ body: { path, sheet } });
        if (result.ok) {
          setView(result.data);
          setMessage(undefined);
        } else
          setMessage({
            tone: 'red',
            text: result.error || t('spreadsheet.cannotSave', 'Po could not save the workbook.'),
          });
      } finally {
        setBusy(false);
      }
      return;
    }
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
      [{ kind, at: (rows ? selection.row : selection.column) + 1 }],
      t('spreadsheet.updating', 'Updating the sheet…'),
    );
  }

  return (
    <SpreadsheetCanvasViewNative
      view={view}
      state={failed !== undefined ? 'error' : view === undefined ? 'loading' : 'ready'}
      message={failed !== undefined ? { tone: 'red', text: failed } : message}
      selection={selection}
      draft={draft}
      busy={busy}
      onSelectSheet={(name) => {
        setSelection(undefined);
        setDraft(undefined);
        void load(name);
      }}
      onSelect={(cell) => {
        setDraft(undefined);
        setSelection(cell);
      }}
      onDraft={setDraft}
      onCommit={() => {
        if (selection === undefined || draft === undefined) return;
        const cell = cellName(selection.row, selection.column);
        void change(
          [{ kind: 'setCell', cell, input: draft }],
          t('spreadsheet.savingCell', 'Saving {cell}…', { cell }),
        ).then((saved) => {
          if (saved) setDraft(undefined);
        });
      }}
      onAction={(action) => void act(action)}
    />
  );
}
