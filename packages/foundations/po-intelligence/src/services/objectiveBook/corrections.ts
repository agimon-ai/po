import type { PoPosition } from '@agimon-ai/po-core/hubChannel';
import type { ScopedPoDbNamespace, ScopedPoDbTransaction } from '@agimon-ai/po-db';
import { and, desc, eq, isNull } from 'drizzle-orm';

import { ObjectiveBookError } from '../../dataTypes/objectiveBookErrors';
import type { ViewCorrectionAnswerInput, ViewCorrectionInput } from '../../schemas/objectiveViews';
import { store } from '../storage';
import type { BookCaller } from './type';

/** What the owner said is wrong with a page. It stays open until the position's assistant answers. */
export interface ViewCorrection {
  readonly correctionId: string;
  readonly positionId: string;
  readonly viewId: string;
  /** The version the owner was looking at. The page may have changed or gone since. */
  readonly version: number;
  readonly title: string;
  readonly text: string;
  readonly writtenAt: number;
  readonly answer?: { readonly text: string; readonly at: number; readonly tenure: number };
}

export interface ViewCorrections {
  /** Only the owner's route calls this. Sending the same correction again saves nothing. */
  write(positionId: string, viewId: string, input: ViewCorrectionInput): Promise<ViewCorrection>;
  /** Every correction of one page, newest first. */
  list(positionId: string, viewId: string): Promise<readonly ViewCorrection[]>;
  /** Unanswered corrections of a position, oldest first. */
  open(positionId: string): Promise<readonly ViewCorrection[]>;
  /** Only the assistant that fills the position now. An answer changes no number, target or rule. */
  answer(caller: BookCaller, input: ViewCorrectionAnswerInput): Promise<ViewCorrection>;
  /** Called with a correction once it is saved or answered. */
  onChanged(listener: (correction: ViewCorrection) => void): () => void;
}

interface CorrectionRow {
  correction_id: string;
  position_id: string;
  view_id: string;
  view_version: number;
  view_title: string;
  text: string;
  written_at: number;
  answer: string | null;
  answered_at: number | null;
  answered_tenure: number | null;
}

const toCorrection = (row: CorrectionRow): ViewCorrection => ({
  correctionId: row.correction_id,
  positionId: row.position_id,
  viewId: row.view_id,
  version: Number(row.view_version),
  title: row.view_title,
  text: row.text,
  writtenAt: Number(row.written_at),
  ...(row.answer === null
    ? {}
    : { answer: { text: row.answer, at: Number(row.answered_at), tenure: Number(row.answered_tenure) } }),
});

export function createCorrections(options: {
  readonly connection: ScopedPoDbNamespace;
  readonly now: () => number;
  readonly holder: (caller: BookCaller) => PoPosition;
}): ViewCorrections {
  const { connection, now, holder } = options;
  const listeners = new Set<(correction: ViewCorrection) => void>();
  const changed = (correction: ViewCorrection) => {
    for (const listener of listeners) listener(correction);
  };
  const find = async (db: ScopedPoDbTransaction, correctionId: string) => {
    const row = await store(db).first('corrections', (t) => ({ where: eq(t.correction_id, correctionId) }));
    return row && toCorrection(row);
  };
  return {
    async write(positionId, viewId, { correctionId, version, text }) {
      const { saved, added } = await connection.transaction(async (tx) => {
        const before = await find(tx, correctionId);
        if (before) {
          const same =
            before.positionId === positionId &&
            before.viewId === viewId &&
            before.version === version &&
            before.text === text;
          if (!same) throw new ObjectiveBookError({ fault: 'changed' });
          return { saved: before, added: false };
        }
        const view = await store(tx).first('views', (t) => ({
          where: and(eq(t.position_id, positionId), eq(t.view_id, viewId), eq(t.version, version), eq(t.removed, 0)),
        }));
        if (!view) throw new ObjectiveBookError({ fault: 'view-missing' });
        const next = { correctionId, positionId, viewId, version, title: view.title, text, writtenAt: now() };
        await store(tx).insert('corrections', {
          correction_id: correctionId,
          position_id: positionId,
          view_id: viewId,
          view_version: version,
          view_title: view.title,
          text: text,
          written_at: next.writtenAt,
        });
        return { saved: next, added: true };
      });
      if (added) changed(saved);
      return saved;
    },
    async list(positionId, viewId) {
      const rows = await store(connection).list('corrections', (t) => ({
        where: and(eq(t.position_id, positionId), eq(t.view_id, viewId)),
        order: [desc(t.written_at), t.correction_id],
      }));
      return rows.map(toCorrection);
    },
    async open(positionId) {
      const rows = await store(connection).list('corrections', (t) => ({
        where: and(eq(t.position_id, positionId), isNull(t.answer)),
        order: [t.written_at, t.correction_id],
      }));
      return rows.map(toCorrection);
    },
    async answer(caller, { correctionId, text }) {
      const { saved, added } = await connection.transaction(async (tx) => {
        const position = holder(caller);
        const before = await find(tx, correctionId);
        if (!before || before.positionId !== position.id) throw new ObjectiveBookError({ fault: 'correction-missing' });
        if (before.answer) {
          if (before.answer.text !== text) throw new ObjectiveBookError({ fault: 'changed' });
          return { saved: before, added: false };
        }
        const answer = { text, at: now(), tenure: position.tenure };
        await store(tx).update(
          'corrections',
          { answer: text, answered_at: answer.at, answered_tenure: answer.tenure },
          (t) => and(eq(t.correction_id, correctionId), isNull(t.answer)),
        );
        return { saved: { ...before, answer }, added: true };
      });
      if (added) changed(saved);
      return saved;
    },
    onChanged(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
