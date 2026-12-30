import type { PoPosition } from '@agimon-ai/po-core/hubChannel';
import type { ScopedPoDbTransaction } from '@agimon-ai/po-db';
import { and, eq, isNull, sql } from 'drizzle-orm';

import { PositionChartError, PositionRevisionError } from '../../dataTypes/positionErrors';
import { networkDrizzle } from '../networkDatabase';
import type { PositionChange, PositionDraft, PositionSnapshot, PositionStore, PositionStoreOptions } from './type';

function bind(connection: ScopedPoDbTransaction) {
  const { db, tables } = networkDrizzle(connection);
  return { db, records: tables.positions, chart: tables.chart, tenures: tables.tenures };
}
type PositionDatabase = ReturnType<typeof bind>;
type PositionRow = PositionDatabase['records']['$inferSelect'];
const update = ({ db, records }: PositionDatabase, id: string, values: Partial<PositionRow>) =>
  db.update(records).set(values).where(eq(records.position_id, id));

type EndReason = 'replaced' | 'untrusted' | 'removed' | 'retired';

const MAX_TITLE = 120;
const MAX_RESPONSIBILITY = 1_000;

const toPosition = (row: PositionRow): PoPosition => ({
  id: row.position_id,
  title: row.title,
  ...(row.responsibility === null ? {} : { responsibility: row.responsibility }),
  workspaceId: row.workspace_id,
  role: row.role,
  ...(row.reports_to === null ? {} : { reportsTo: row.reports_to }),
  ...(Number(row.line_suspended) === 1 ? { lineSuspended: true } : {}),
  ...(row.holder_session_id === null ? {} : { holderSessionId: row.holder_session_id }),
  tenure: Number(row.tenure),
  tenureOpen: Number(row.tenure_open) === 1,
  revision: Number(row.revision),
  createdAt: Number(row.created_at),
});

async function readSnapshot(database: PositionDatabase): Promise<PositionSnapshot> {
  const { db, chart: charts, records } = database;
  const [chart] = await db.select().from(charts).where(eq(charts.chart_id, 1));
  if (!chart) throw new Error('The org chart storage is not ready.');
  const rows = await db.select().from(records).where(isNull(records.retired_at)).orderBy(records.position_id);
  return { revision: Number(chart.revision), positions: rows.map(toPosition) };
}

function checkDraft(draft: PositionDraft): void {
  if (!draft.id.trim() || !draft.workspaceId.trim()) throw new TypeError('A position needs an ID and a workspace.');
  if (!draft.title.trim() || draft.title.length > MAX_TITLE)
    throw new TypeError(`A position title needs 1 to ${MAX_TITLE} characters.`);
  if ((draft.responsibility?.length ?? 0) > MAX_RESPONSIBILITY)
    throw new TypeError(`A responsibility is at most ${MAX_RESPONSIBILITY} characters.`);
}

/** The chart these changes would produce. Checked in full before any row is written. */
export function previewPositions(
  positions: readonly PoPosition[],
  changes: readonly PositionChange[],
): readonly PoPosition[] {
  const next = new Map(positions.map((position) => [position.id, position]));
  // Saves first: an assignment may name a position created in the same batch.
  const ordered = [...changes].sort((a, b) => Number(a.kind !== 'save') - Number(b.kind !== 'save'));
  for (const change of ordered) {
    if (change.kind === 'save') {
      const known = next.get(change.position.id);
      next.set(change.position.id, {
        tenure: 0,
        tenureOpen: false,
        revision: 1,
        ...(known?.holderSessionId === undefined ? {} : { holderSessionId: known.holderSessionId }),
        ...change.position,
      });
      continue;
    }
    const known = next.get(change.positionId);
    if (!known) throw new Error('This position does not exist.');
    if (change.kind === 'retire') next.delete(change.positionId);
    else next.set(change.positionId, { ...known, holderSessionId: change.sessionId ?? undefined });
  }
  return [...next.values()];
}

export function createPositionStore(options: PositionStoreOptions): PositionStore {
  const { connection } = options;
  const now = options.now ?? Date.now;

  const endTenure = async (tx: PositionDatabase, position: PoPosition, reason: EndReason) => {
    if (!position.tenureOpen) return;
    const { tenures } = tx;
    await tx.db
      .update(tenures)
      .set({ ended_at: now(), end_reason: reason })
      .where(and(eq(tenures.position_id, position.id), eq(tenures.tenure, position.tenure)));
    await update(tx, position.id, { tenure_open: 0 });
  };
  const startTenure = async (tx: PositionDatabase, position: PoPosition, sessionId: string) => {
    const tenure = position.tenure + 1;
    await tx.db
      .insert(tx.tenures)
      .values({ position_id: position.id, tenure, session_id: sessionId, started_at: now() });
    await update(tx, position.id, { tenure, tenure_open: 1 });
  };
  const touch = (tx: PositionDatabase, positionId: string) =>
    tx.db
      .update(tx.records)
      .set({ revision: sql`${tx.records.revision} + 1`, updated_at: now() })
      .where(eq(tx.records.position_id, positionId));
  const bump = (tx: PositionDatabase) =>
    tx.db
      .update(tx.chart)
      .set({ revision: sql`${tx.chart.revision} + 1` })
      .where(eq(tx.chart.chart_id, 1));

  const save = async (tx: PositionDatabase, draft: PositionDraft, exists: boolean) => {
    checkDraft(draft);
    const values = {
      title: draft.title.trim(),
      responsibility: draft.responsibility?.trim() || null,
      workspace_id: draft.workspaceId,
      role: draft.role,
      line_suspended: draft.lineSuspended ? 1 : 0,
    };
    if (exists) {
      await update(tx, draft.id, { ...values, reports_to: null });
      await touch(tx, draft.id);
      return;
    }
    // A retired position's history belongs to that position. A new one never inherits it by reusing the ID.
    if (
      (await tx.db.select({ id: tx.records.position_id }).from(tx.records).where(eq(tx.records.position_id, draft.id)))
        .length
    )
      throw new Error('This position was retired. Create it with a new ID.');
    await tx.db.insert(tx.records).values({ ...values, position_id: draft.id, created_at: now(), updated_at: now() });
  };

  const readPosition = async (tx: PositionDatabase, positionId: string): Promise<PoPosition> => {
    const [row] = await tx.db
      .select()
      .from(tx.records)
      .where(and(eq(tx.records.position_id, positionId), isNull(tx.records.retired_at)));
    if (!row) throw new Error('This position does not exist.');
    return toPosition(row);
  };
  const setHolder = (tx: PositionDatabase, positionId: string, sessionId: string | null) =>
    update(tx, positionId, { holder_session_id: sessionId });

  /**
   * Frees seats and lead roles before filling them, and draws lines last. A swap, a new lead or a line to a position
   * created in the same save therefore never meets a constraint halfway.
   */
  const write = async (tx: PositionDatabase, current: PositionSnapshot, changes: readonly PositionChange[]) => {
    const known = new Map(current.positions.map((position) => [position.id, position]));
    const seats = new Map<string, string | null>();
    for (const change of changes) if (change.kind === 'assign') seats.set(change.positionId, change.sessionId);
    for (const [positionId, sessionId] of seats) {
      const position = known.get(positionId);
      if (!position) continue;
      // Saving the same assistant again is not a replacement.
      if (sessionId === (position.holderSessionId ?? null)) {
        seats.delete(positionId);
        continue;
      }
      await endTenure(tx, position, sessionId === null ? 'removed' : 'replaced');
      await setHolder(tx, positionId, null);
    }
    for (const change of changes) {
      if (change.kind !== 'retire') continue;
      seats.delete(change.positionId);
      await endTenure(tx, await readPosition(tx, change.positionId), 'retired');
      await update(tx, change.positionId, { retired_at: now(), holder_session_id: null });
      await touch(tx, change.positionId);
    }
    const drafts = changes.flatMap((change) => (change.kind === 'save' ? [change.position] : []));
    const membersFirst = [...drafts].sort((a, b) => Number(a.role === 'lead') - Number(b.role === 'lead'));
    for (const draft of membersFirst) {
      await save(tx, draft, known.has(draft.id));
      known.set(draft.id, await readPosition(tx, draft.id));
    }
    for (const draft of drafts) await update(tx, draft.id, { reports_to: draft.reportsTo ?? null });
    for (const [positionId, sessionId] of seats) {
      if (sessionId !== null) {
        await setHolder(tx, positionId, sessionId);
        if (options.trusted(sessionId)) await startTenure(tx, await readPosition(tx, positionId), sessionId);
      }
      await touch(tx, positionId);
    }
  };

  return {
    read: () => readSnapshot(bind(connection)),
    apply: (expectedRevision, changes) =>
      connection.transaction(async (transaction) => {
        const tx = bind(transaction);
        const current = await readSnapshot(tx);
        if (current.revision !== expectedRevision) throw new PositionRevisionError({ current: current.revision });
        const fault = options.fault(previewPositions(current.positions, changes));
        if (fault) throw new PositionChartError({ fault });
        await write(tx, current, changes);
        if (changes.length) await bump(tx);
        return readSnapshot(tx);
      }),
    trustChanged: (sessionId, trusted) =>
      connection.transaction(async (transaction) => {
        const tx = bind(transaction);
        const { records } = tx;
        const [row] = await tx.db
          .select()
          .from(records)
          .where(and(eq(records.holder_session_id, sessionId), isNull(records.retired_at)));
        if (row) {
          const position = toPosition(row);
          if (position.tenureOpen !== trusted) {
            if (trusted) await startTenure(tx, position, sessionId);
            else await endTenure(tx, position, 'untrusted');
            await touch(tx, position.id);
            await bump(tx);
          }
        }
        return readSnapshot(tx);
      }),
  };
}
