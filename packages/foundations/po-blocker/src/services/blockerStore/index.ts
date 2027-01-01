import type {
  PoBlockerLink,
  PoBlockerOrigin,
  PoBlockerReport,
  PoOperationalBlocker,
} from '@agimon-ai/po-core/hubChannel';
import { operationalGraphKey } from '@agimon-ai/po-core/intelligence';
import type { ScopedPoDbTransaction } from '@agimon-ai/po-db';
import { and, asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm';

import { blockerPolicy } from '../blockerPolicy';
import { queries } from './queries';
import type { BlockerSchema } from './storage';

export type Item = BlockerSchema['items'];
export const openCondition: import('drizzle-orm').SQL = sql`state NOT IN ('resolved','cancelled')`;

export async function readBlocker(tx: ScopedPoDbTransaction, row: Item): Promise<PoOperationalBlocker> {
  const links = await queries(tx).selectLinks(
    sql`blocker_id=${row.blocker_id} AND retired_at IS NULL`,
    sql`entity_key,relation`,
  );
  return projectBlocker(row, links);
}
function projectBlocker(row: Item, links: BlockerSchema['links'][]): PoOperationalBlocker {
  return {
    id: row.blocker_id,
    revision: row.revision,
    requestId: row.request_id,
    origin: {
      authorityPartition: row.authority_partition,
      workspaceId: row.workspace_id,
      sessionId: row.origin_session_id,
      ...(row.position_id === null ? {} : { seat: { positionId: row.position_id, tenureId: row.tenure_id! } }),
    },
    category: row.category as PoBlockerReport['category'],
    action: row.action,
    impact: row.impact ?? undefined,
    decision: row.decision ?? undefined,
    state: row.state as PoOperationalBlocker['state'],
    policyId: row.policy_id,
    createdAt: row.created_at,
    escalatedAt: row.escalated_at ?? undefined,
    nextRetryAt: row.next_retry_at ?? undefined,
    nextEscalationAt: row.next_escalation_at ?? undefined,
    links: links.map((link) => ({ entity: JSON.parse(link.entity_json), relation: link.relation })),
  };
}

export async function changeLink(tx: ScopedPoDbTransaction, id: string, link: PoBlockerLink, retireAt?: number) {
  const { entity, relation } = link;
  const key = operationalGraphKey(entity);
  if (retireAt !== undefined) {
    await queries(tx)
      .updateLinks({ retired_at: retireAt })
      .where(sql`blocker_id=${id} AND entity_key=${key} AND relation=${relation} AND retired_at IS NULL`);
    return;
  }
  const session =
    entity.kind === 'task'
      ? entity.sessionId
      : entity.kind === 'session'
        ? entity.id
        : entity.ownerType === 'session'
          ? entity.ownerId
          : null;
  await queries(tx).insertLinks({
    blocker_id: id,
    entity_kind: entity.kind,
    entity_key: key,
    relation: relation,
    entity_json: JSON.stringify(entity),
    session_id: session,
  });
}

async function advance(tx: ScopedPoDbTransaction) {
  await queries(tx).insertSource({ id: 1, revision: 1 });
}

export async function recordEvent(
  tx: ScopedPoDbTransaction,
  id: string,
  revision: number,
  type: string,
  actor: string,
  at: number,
) {
  await queries(tx).insertEvents({
    event_id: id + ':' + revision,
    blocker_id: id,
    revision: revision,
    event_type: type,
    actor: actor,
    timestamp: at,
  });
  await advance(tx);
}

export async function insertBlocker(
  tx: ScopedPoDbTransaction,
  id: string,
  origin: PoBlockerOrigin,
  report: PoBlockerReport,
  at: number,
) {
  const p = blockerPolicy(report.category);
  await queries(tx).insertPolicies({
    policy_id: p.id,
    category: report.category,
    version: p.version,
    first_retry_ms: p.firstRetryMs,
    escalation_ms: p.escalationMs,
    attempt_cap: p.attemptCap,
    backoff_factor: p.backoffFactor,
    max_retry_ms: p.maxRetryMs,
    jitter_percent: p.jitterPercent,
  });
  const inserted = await queries(tx)
    .insertItems({
      blocker_id: id,
      revision: 1,
      authority_partition: origin.authorityPartition,
      workspace_id: origin.workspaceId,
      origin_session_id: origin.sessionId,
      position_id: origin.seat?.positionId ?? null,
      tenure_id: origin.seat?.tenureId ?? null,
      request_id: report.requestId,
      category: report.category,
      action: report.action,
      impact: report.impact ?? null,
      decision: report.decision ?? null,
      state: 'open',
      policy_id: p.id,
      created_at: at,
      next_retry_at: at + p.firstRetryMs,
      next_escalation_at: at + p.escalationMs,
    })
    .returning()
    .then((rows) => rows.length);
  if (inserted) {
    for (const link of report.links) await changeLink(tx, id, link);
    await recordEvent(tx, id, 1, 'report', origin.sessionId, at);
  }
  return queries(tx)
    .selectItems(sql`origin_session_id=${origin.sessionId} AND request_id=${report.requestId}`, undefined)
    .then((rows) => rows[0]);
}

export function resumptionKey(b: PoOperationalBlocker, workspaceId: string, sessionId: string) {
  return JSON.stringify([b.id, b.revision, workspaceId, sessionId]);
}

export function resumptionTargets(b: PoOperationalBlocker) {
  return [
    b.origin,
    ...b.links
      .filter((link) => link.relation === 'blocks')
      .flatMap(({ entity }) =>
        entity.kind === 'task'
          ? [entity]
          : entity.kind === 'session' && entity.ownerType === 'workspace'
            ? [{ workspaceId: entity.ownerId, sessionId: entity.id }]
            : [],
      ),
  ];
}

export async function scheduleResumptions(tx: ScopedPoDbTransaction, b: PoOperationalBlocker) {
  for (const { workspaceId, sessionId } of resumptionTargets(b)) {
    const key = resumptionKey(b, workspaceId, sessionId);
    await queries(tx).insertResumptions({
      delivery_key: key,
      blocker_id: b.id,
      resolution_gen: b.revision,
      workspace_id: workspaceId,
      session_id: sessionId,
      state: 'pending',
      retry_count: 0,
    });
  }
}

/** Runs inside po/db's replayable purge transaction. Fence survivors until the current holder is revalidated. */
export async function purgeBlockerSession(sessionId: string, tx: ScopedPoDbTransaction, at = Date.now()) {
  const removed = await queries(tx)
    .deleteItems()
    .where(sql`origin_session_id=${sessionId} AND position_id IS NULL`)
    .returning()
    .then((rows) => rows.length);
  if (removed) await advance(tx);
  const survivors = await queries(tx).selectItems(
    sql`(origin_session_id=${sessionId} AND purged_at IS NULL) OR blocker_id IN (SELECT blocker_id FROM ${queries(tx).tables.links} WHERE session_id=${sessionId})`,
    undefined,
  );
  for (const row of survivors) {
    const owned = row.origin_session_id === sessionId;
    const changed = await queries(tx)
      .updateItems({
        revision: sql`revision+1`,
        purged_at: owned ? at : row.purged_at,
        next_retry_at: owned ? null : row.next_retry_at,
        next_escalation_at: owned ? null : row.next_escalation_at,
      })
      .where(sql`blocker_id=${row.blocker_id} AND revision=${row.revision}`)
      .returning()
      .then((rows) => rows.length);
    if (!changed) throw new Error('Blocker changed during purge');
    await recordEvent(tx, row.blocker_id, row.revision + 1, 'purge', 'host', at);
  }
  await queries(tx)
    .deleteLinks()
    .where(sql`session_id=${sessionId}`);
  await queries(tx)
    .deleteResumptions()
    .where(
      sql`session_id=${sessionId} OR blocker_id IN (SELECT blocker_id FROM ${queries(tx).tables.items} WHERE origin_session_id=${sessionId})`,
    );
}

// Three bounded reads per snapshot regardless of assistant or blocker count.
export async function readHomeBatch(tx: ScopedPoDbTransaction, partitions: string[]) {
  const q = queries(tx);
  const { items, links, events } = q.tables;
  const limit = 500;
  const relatedLimit = 5000;
  const rows = await q
    .selectItems(
      and(openCondition, isNull(items.purged_at), inArray(items.authority_partition, partitions.slice(0, limit))),
      asc(items.blocker_id),
    )
    .limit(limit + 1);
  const selected = rows.slice(0, limit);
  const ids = selected.map((row) => row.blocker_id);
  const attached = await q
    .selectLinks(and(inArray(links.blocker_id, ids), isNull(links.retired_at)), asc(links.blocker_id))
    .limit(relatedLimit + 1);
  // Never authorize a record from a truncated set of linked sessions.
  const cutoff = attached[relatedLimit]?.blocker_id;
  const byBlocker = new Map<string, BlockerSchema['links'][]>();
  for (const link of attached) {
    const group = byBlocker.get(link.blocker_id) ?? [];
    group.push(link);
    byBlocker.set(link.blocker_id, group);
  }
  const attempts = await q
    .selectEvents(
      and(
        inArray(events.blocker_id, ids),
        eq(events.actor, 'host'),
        inArray(events.event_type, ['retry', 'uncertain', 'ineligible', 'escalated']),
      ),
      desc(events.revision),
    )
    .limit(relatedLimit + 1);
  const latest = new Map<string, number>();
  const revisions = new Map(selected.map((row) => [row.blocker_id, row.revision]));
  for (const event of attempts) {
    if (!latest.has(event.blocker_id) && event.revision <= revisions.get(event.blocker_id)!)
      latest.set(event.blocker_id, event.timestamp);
  }
  const records = [];
  for (const row of selected) {
    if (row.blocker_id === cutoff) break;
    records.push({
      b: projectBlocker(row, byBlocker.get(row.blocker_id) ?? []),
      lastAttemptAt: latest.get(row.blocker_id),
    });
  }
  return {
    partial: partitions.length > limit || rows.length > limit || !!cutoff || attempts.length > relatedLimit,
    records,
  };
}
