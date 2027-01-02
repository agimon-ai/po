import type { ScopedPoDbTransaction } from '@agimon-ai/po-db';
import type { ScopedPoDbNamespace, ScopedPoDbSessionHook } from '@agimon-ai/po-db';
import { sql } from 'drizzle-orm';

import { queries } from '../auditStore/queries';

export const DEFAULT_AUDIT_RETENTION_DAYS = 90;
export const DEFAULT_AUDIT_RETENTION_BATCH_SIZE = 200;
export const DEFAULT_AUDIT_RETENTION_MAX_BATCHES = 50;
const DAY_MS = 86_400_000;

export interface AuditRetentionOptions {
  readonly now?: number;
  readonly retentionDays?: number;
  readonly batchSize?: number;
  readonly maxBatches?: number;
}

export interface AuditRetentionResult {
  readonly deletedEntries: number;
  readonly deletedResources: number;
  readonly deletedActors: number;
  readonly hasMore: boolean;
}

async function pruneUnreferencedRows(tx: ScopedPoDbTransaction): Promise<{ resources: number; actors: number }> {
  const resourcesResult = await queries(tx)
    .deleteResources()
    .where(
      // One subquery per column: an OR here stops SQLite using either resource index and scans every entry per resource.
      sql`NOT EXISTS ( SELECT 1 FROM ${queries(tx).tables.entries} e WHERE e.partition = ${queries(tx).tables.resources}.partition AND e.resource_id = ${queries(tx).tables.resources}.resource_id ) AND NOT EXISTS ( SELECT 1 FROM ${queries(tx).tables.entries} e WHERE e.partition = ${queries(tx).tables.resources}.partition AND e.previous_resource_id = ${queries(tx).tables.resources}.resource_id )`,
    )
    .returning();
  const actorsResult = await queries(tx)
    .deleteActors()
    .where(
      sql`NOT EXISTS ( SELECT 1 FROM ${queries(tx).tables.entries} e WHERE e.partition = ${queries(tx).tables.actors}.partition AND e.actor_id = ${queries(tx).tables.actors}.actor_id )`,
    )
    .returning();
  return {
    resources: resourcesResult.length,
    actors: actorsResult.length,
  };
}

/**
 * Permanently purges a session's private audit history and anonymizes its
 * identifying links on shared resources. Idempotent and safe to replay.
 */
export async function purgeAuditSession(
  sessionId: string,
  tx: ScopedPoDbTransaction,
  now: number = Date.now(),
): Promise<void> {
  if (!sessionId) return;
  await queries(tx).insertPurgedSessions({ session_id: sessionId, purged_at: now });
  await queries(tx)
    .deleteEntries()
    .where(
      sql`EXISTS ( SELECT 1 FROM ${queries(tx).tables.resources} r WHERE r.partition = ${queries(tx).tables.entries}.partition AND r.resource_id = ${queries(tx).tables.entries}.resource_id AND ((r.kind = 'artifact.file' AND r.scope = ${sessionId}) OR (r.kind = 'calendar.event' AND (r.scope LIKE 'host:%:session:%:%' OR r.scope LIKE 'session:%:%') AND substr(r.scope, length(r.scope) - length(CAST(${encodeURIComponent(sessionId)} AS TEXT))) = ':' || ${encodeURIComponent(sessionId)})) )`,
    );
  await queries(tx)
    .updateEntries({ previous_resource_id: null })
    .where(
      sql`previous_resource_id IS NOT NULL AND EXISTS ( SELECT 1 FROM ${queries(tx).tables.resources} r WHERE r.partition = ${queries(tx).tables.entries}.partition AND r.resource_id = ${queries(tx).tables.entries}.previous_resource_id AND ((r.kind = 'artifact.file' AND r.scope = ${sessionId}) OR (r.kind = 'calendar.event' AND (r.scope LIKE 'host:%:session:%:%' OR r.scope LIKE 'session:%:%') AND substr(r.scope, length(r.scope) - length(CAST(${encodeURIComponent(sessionId)} AS TEXT))) = ':' || ${encodeURIComponent(sessionId)})) )`,
    );
  await queries(tx)
    .updateEntries({ turn_ref: null })
    .where(
      sql`turn_ref IS NOT NULL AND EXISTS ( SELECT 1 FROM ${queries(tx).tables.actors} a WHERE a.partition = ${queries(tx).tables.entries}.partition AND a.actor_id = ${queries(tx).tables.entries}.actor_id AND (a.session_id = ${sessionId} OR a.parent_session_id = ${sessionId}) )`,
    );
  await queries(tx)
    .updateActors({
      actor_kind: 'unknown',
      actor_hash: sql`'purged:' || actor_id`,
      session_id: null,
      parent_session_id: null,
      run_id: null,
      agent_ref: null,
      profile_ref: null,
      trusted: null,
      human_profile_id: null,
      system_service: null,
      anonymized: 1,
    })
    .where(sql`session_id = ${sessionId} OR parent_session_id = ${sessionId}`);
  await pruneUnreferencedRows(tx);
}

/** usePoDb session-removal hook that runs inside the host purge transaction. */
export const removeAuditTrailSession: ScopedPoDbSessionHook = async (sessionId, tx) => {
  await purgeAuditSession(sessionId, tx);
};

/**
 * Deletes expired audit entries in bounded batches and prunes unreferenced
 * resource and actor rows.
 */
export async function pruneExpiredAuditEntries(
  namespace: ScopedPoDbNamespace,
  options: AuditRetentionOptions = {},
): Promise<AuditRetentionResult> {
  const now = options.now ?? Date.now();
  const retentionDays = options.retentionDays ?? DEFAULT_AUDIT_RETENTION_DAYS;
  const batchSize = options.batchSize ?? DEFAULT_AUDIT_RETENTION_BATCH_SIZE;
  const maxBatches = options.maxBatches ?? DEFAULT_AUDIT_RETENTION_MAX_BATCHES;
  if (!Number.isFinite(retentionDays) || retentionDays <= 0) {
    throw new Error('Audit retentionDays must be a positive number.');
  }
  if (!Number.isInteger(batchSize) || batchSize < 1) {
    throw new Error('Audit batchSize must be a positive integer.');
  }
  if (!Number.isInteger(maxBatches) || maxBatches < 1) {
    throw new Error('Audit maxBatches must be a positive integer.');
  }
  const cutoff = Math.floor(now - retentionDays * DAY_MS);
  let deletedEntries = 0;

  for (let batch = 0; batch < maxBatches; batch++) {
    const expired = await namespace.transaction(async (tx) => {
      const rows = await queries(tx)
        .selectEntries(sql`occurred_at < ${cutoff}`, sql`occurred_at ASC, entry_id ASC`)
        .limit(batchSize);
      if (rows.length === 0) return 0;

      await queries(tx)
        .deleteEntries()
        .where(sql`entry_id IN ${rows.map((row) => row.entry_id)}`);
      return rows.length;
    });
    deletedEntries += expired;
    if (expired < batchSize) break;
  }

  const hasMoreRow = await queries(namespace)
    .selectEntries(sql`occurred_at < ${cutoff}`)
    .limit(1)
    .then((rows) => rows[0]);
  const pruned = await namespace.transaction((tx) => pruneUnreferencedRows(tx));

  return {
    deletedEntries,
    deletedResources: pruned.resources,
    deletedActors: pruned.actors,
    hasMore: hasMoreRow !== undefined,
  };
}
