import type {
  PoBlockerOrigin,
  PoOperationalBlockersService,
  PoPositionBlockersService,
  PoBlockerWriteResult,
  PoOperationalBlocker,
} from '@agimon-ai/po-core/hubChannel';
import { operationalGraphKey } from '@agimon-ai/po-core/intelligence';
import type { ScopedPoDbNamespace, ScopedPoDbTransaction } from '@agimon-ai/po-db';
import { sql } from 'drizzle-orm';

import {
  type Item,
  changeLink,
  insertBlocker,
  openCondition,
  purgeBlockerSession,
  readBlocker,
  readHomeBatch,
  recordEvent,
  scheduleResumptions,
} from '../blockerStore';
import { queries } from '../blockerStore/queries';

function owns(row: Item, actor: PoBlockerOrigin) {
  return (
    row.purged_at === null &&
    row.authority_partition === actor.authorityPartition &&
    row.workspace_id === actor.workspaceId &&
    row.origin_session_id === actor.sessionId &&
    row.position_id === (actor.seat?.positionId ?? null) &&
    row.tenure_id === (actor.seat?.tenureId ?? null)
  );
}
async function coverage(tx: ScopedPoDbTransaction) {
  const source = await queries(tx)
    .selectSource()
    .where(sql`id=1`)
    .then((rows) => rows[0]);
  return { sourceId: 'blocker', state: 'ready' as const, sourceRevision: source?.revision ?? 0 };
}
function checkLimit(limit: number) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new RangeError('Expected a page limit of 1–500');
}
function project(b: PoOperationalBlocker) {
  const byKey = new Map(
    b.links.flatMap(({ entity }) =>
      entity.kind === 'objective'
        ? [
            [
              operationalGraphKey(entity),
              {
                ownerType: entity.ownerType,
                ownerId: entity.ownerId,
                objectiveId: entity.objectiveId,
                revision: entity.revision,
              },
            ] as const,
          ]
        : [],
    ),
  );
  const objectives = [...byKey.values()];
  return {
    id: b.id,
    revision: b.revision,
    positionId: b.origin.seat?.positionId,
    sessionId: b.origin.sessionId,
    action: b.action,
    impact: b.impact,
    decision: b.decision ?? '',
    createdAt: b.createdAt,
    waitingFor: 'nobody' as const,
    ...(objectives.length === 1 ? { objective: objectives[0] } : objectives.length ? { objectives } : {}),
  };
}

export function createBlockerService({
  database,
  now = Date.now,
}: {
  database: ScopedPoDbNamespace;
  now?: () => number;
}): PoOperationalBlockersService &
  PoPositionBlockersService & {
    readHome(partitions: string[]): ReturnType<typeof readHomeBatch>;
    notifyChanged(): void;
    purgeSession(sessionId: string): Promise<void>;
  } {
  const listeners = new Set<() => void>();
  function changed() {
    for (const listener of listeners) listener();
  }
  const unavailable = { status: 'unavailable' } as const;
  return {
    notifyChanged: changed,
    readHome: (partitions) => database.transaction((tx) => readHomeBatch(tx, partitions)),
    onChanged(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async report(origin, report) {
      if (report.links.some((link) => link.entity.authorityPartition !== origin.authorityPartition)) return unavailable;
      const id = crypto.randomUUID(),
        at = now();
      const result = await database.transaction<PoBlockerWriteResult>(async (tx) => {
        const row = await insertBlocker(tx, id, origin, report, at);
        if (!row || !owns(row, origin)) return unavailable;
        return { status: 'accepted', blocker: await readBlocker(tx, row) };
      });
      if (result.status === 'accepted' && result.blocker.id === id) changed();
      return result;
    },
    async mutate(actor, m) {
      if (
        actor.authorityPartition !== m.authorityPartition ||
        ('link' in m && m.link.entity.authorityPartition !== actor.authorityPartition)
      )
        return unavailable;
      const at = now();
      const result = await database.transaction<PoBlockerWriteResult>(async (tx) => {
        const get = () =>
          queries(tx)
            .selectItems(sql`blocker_id=${m.blockerId}`, undefined)
            .then((rows) => rows[0]);
        const row = await get();
        if (!row || !owns(row, actor)) return unavailable;
        if (row.revision !== m.expectedRevision) return { status: 'conflict', currentRevision: row.revision };
        if (row.state === 'resolved' || row.state === 'cancelled') return unavailable;
        const terminal = m.kind === 'resolve' || m.kind === 'cancel';
        const state =
          m.kind === 'resolve'
            ? 'resolved'
            : m.kind === 'cancel'
              ? 'cancelled'
              : m.kind === 'retry'
                ? 'open'
                : row.state;
        const fields = m.kind === 'update' ? m.changes : {};
        const count = await queries(tx)
          .updateItems({
            revision: sql`revision+1`,
            state: state,
            action: fields.action ?? row.action,
            impact: fields.impact ?? row.impact,
            decision: fields.decision ?? row.decision,
            next_retry_at: terminal ? null : m.kind === 'retry' ? at : row.next_retry_at,
            next_escalation_at: terminal ? null : row.next_escalation_at,
          })
          .where(sql`blocker_id=${m.blockerId} AND revision=${m.expectedRevision}`)
          .returning()
          .then((rows) => rows.length);
        const current = await get();
        if (!current) return unavailable;
        if (!count) return { status: 'conflict', currentRevision: current.revision };
        if ('link' in m) await changeLink(tx, m.blockerId, m.link, m.kind === 'detach' ? at : undefined);
        const blocker = await readBlocker(tx, current);
        if (m.kind === 'resolve') await scheduleResumptions(tx, blocker);
        await recordEvent(tx, m.blockerId, current.revision, m.kind, actor.sessionId, at);
        return { status: 'accepted', blocker };
      });
      if (result.status === 'accepted') changed();
      return result;
    },
    async list({ authorityPartition, cursor, limit, entity, blockerId }) {
      checkLimit(limit);
      return database.transaction(async (tx) => {
        const rows = await queries(tx)
          .selectItems(
            sql`authority_partition=${authorityPartition} AND blocker_id>${cursor ?? ''} ${entity ? sql`AND blocker_id IN (SELECT blocker_id FROM ${queries(tx).tables.links} WHERE entity_key=${operationalGraphKey(entity)} AND retired_at IS NULL)` : sql``} ${blockerId !== undefined ? sql`AND blocker_id=${blockerId}` : sql``}`,
            sql`blocker_id`,
          )
          .limit(limit + 1);
        const records = [];
        for (const row of rows.slice(0, limit)) records.push(await readBlocker(tx, row));
        return {
          coverage: await coverage(tx),
          records,
          nextCursor: rows.length > limit ? rows[limit - 1].blocker_id : undefined,
        };
      });
    },
    async history({ authorityPartition, blockerId, cursor, limit }) {
      checkLimit(limit);
      const after = Number(cursor ?? 0);
      if (!Number.isSafeInteger(after) || after < 0) throw new RangeError('Invalid revision');
      return database.transaction(async (tx) => {
        const rows = await queries(tx)
          .selectEvents(
            sql`blocker_id=${blockerId} AND revision>${after} AND blocker_id IN (SELECT blocker_id FROM ${queries(tx).tables.items} WHERE authority_partition=${authorityPartition})`,
            sql`revision`,
          )
          .limit(limit + 1);
        return {
          coverage: await coverage(tx),
          records: rows.slice(0, limit).map((r) => ({
            eventId: r.event_id,
            revision: r.revision,
            type: r.event_type,
            actor: r.actor,
            timestamp: r.timestamp,
          })),
          nextCursor: rows.length > limit ? String(rows[limit - 1].revision) : undefined,
        };
      });
    },
    async open() {
      return database.transaction(async (tx) => {
        const rows = await queries(tx).selectItems(sql`${openCondition}`, sql`blocker_id`);
        const records = [];
        for (const row of rows) records.push(project(await readBlocker(tx, row)));
        return records;
      });
    },
    async closeObjective(key) {
      const at = now();
      const count = await database.transaction(async (tx) => {
        const rows = await queries(tx).selectItems(
          sql`blocker_id IN (SELECT blocker_id FROM ${queries(tx).tables.links} WHERE entity_kind='objective' AND retired_at IS NULL) AND ${openCondition}`,
          undefined,
        );
        let count = 0;
        for (const row of rows) {
          const entityKey = operationalGraphKey({
            ...key,
            kind: 'objective',
            revision: 0,
            authorityPartition: row.authority_partition,
          });
          if (
            !(await queries(tx)
              .updateLinks({ retired_at: at })
              .where(sql`blocker_id=${row.blocker_id} AND entity_key=${entityKey} AND retired_at IS NULL`)
              .returning()
              .then((rows) => rows.length))
          )
            continue;
          if (
            !(await queries(tx)
              .updateItems({ revision: sql`revision+1` })
              .where(sql`blocker_id=${row.blocker_id} AND revision=${row.revision}`)
              .returning()
              .then((rows) => rows.length))
          )
            throw new Error('Blocker changed during objective detach');
          await recordEvent(tx, row.blocker_id, row.revision + 1, 'detach', 'host', at);
          count++;
        }
        return count;
      });
      if (count) changed();
      return count;
    },
    async purgeSession(sessionId) {
      const at = now();
      await database.transaction((tx) => purgeBlockerSession(sessionId, tx, at));
      changed();
    },
  };
}
