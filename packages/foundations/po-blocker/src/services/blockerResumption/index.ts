import type { RecoveryOwner, RecoveryAdmission } from '@agimon-ai/po-wake';
import { sql } from 'drizzle-orm';

import { blockerPartition } from '../blockerAuthority';
import type { RecoveryOptions, VerifyTarget } from '../blockerRecovery/type';
import { readBlocker, resumptionKey, resumptionTargets, openCondition } from '../blockerStore';
import { queries } from '../blockerStore/queries';

export const resumptionAttemptCap = 5;

export function eligibility(options: RecoveryOptions): VerifyTarget {
  return (blocker, owner) => {
    const { database } = options;
    let generation: number | undefined;
    return async () => {
      try {
        const { sessionId, workspaceId } = owner;
        if (!options.enabled(owner)) return false;
        const partition = blockerPartition(workspaceId, sessionId);
        const { origin } = blocker;
        if (
          !workspaceId ||
          !sessionId ||
          origin.workspaceId !== workspaceId ||
          origin.authorityPartition !== blockerPartition(origin.workspaceId, origin.sessionId) ||
          blocker.links.some(({ entity }) => entity.authorityPartition !== origin.authorityPartition)
        )
          return false;
        const runtime = await options.runtime(owner);
        if (
          !runtime ||
          runtime.sessionId !== sessionId ||
          runtime.workspaceId !== workspaceId ||
          !Number.isSafeInteger(runtime.runtimeGeneration) ||
          runtime.runtimeGeneration < 1 ||
          runtime.trusted !== true ||
          runtime.participating !== true ||
          runtime.profileReady !== true ||
          runtime.revoked !== false ||
          runtime.removed !== false ||
          runtime.purged !== false ||
          runtime.archived !== false ||
          runtime.paused !== false ||
          runtime.fenced !== false ||
          runtime.authorityPartition !== partition ||
          (sessionId !== origin.sessionId &&
            (blocker.state !== 'resolved' ||
              !Array.isArray(runtime.authorizedResumptions) ||
              !runtime.authorizedResumptions.includes(resumptionKey(blocker, workspaceId, sessionId)) ||
              !resumptionTargets(blocker).some(
                (target) => target.workspaceId === workspaceId && target.sessionId === sessionId,
              )))
        )
          return false;
        generation ??= runtime.runtimeGeneration;
        if (generation !== runtime.runtimeGeneration) return false;
        const positions = options.positions();
        const check = positions?.verifyCaller({ sessionId, main: true });
        if (!check || !positions) return false;
        const seat = blocker.origin.seat;
        if (seat) {
          if (
            sessionId !== blocker.origin.sessionId ||
            !check.ok ||
            check.position.id !== seat.positionId ||
            check.position.workspaceId !== workspaceId ||
            check.position.holderSessionId !== sessionId ||
            !check.position.tenureOpen ||
            String(check.position.tenure) !== seat.tenureId ||
            check.position.lineSuspended
          )
            return false;
          const route = positions.route(seat.positionId);
          if (route.endedBy !== 'top' || route.skipped.length) return false;
        } else if (check.ok || check.reason !== 'not-assigned') return false;
        for (const { entity } of blocker.links) {
          if (
            entity.kind === 'task' &&
            entity.sessionId === sessionId &&
            (entity.workspaceId !== workspaceId ||
              !(await options.tasks()?.prerequisitesMet({ ...entity, authorityPartition: partition })))
          )
            return false;
        }
        const other = await queries(database)
          .selectItems(
            sql`blocker_id<>${blocker.id} AND ${openCondition} AND (origin_session_id=${sessionId} AND workspace_id=${workspaceId} OR blocker_id IN (SELECT blocker_id FROM ${queries(database).tables.links} WHERE retired_at IS NULL AND relation='blocks' AND (session_id=${sessionId} OR entity_key IN (SELECT entity_key FROM ${queries(database).tables.links} WHERE blocker_id=${blocker.id} AND retired_at IS NULL))))`,
          )
          .limit(1)
          .then((rows) => rows[0]);
        return (
          !other &&
          options.enabled(owner) &&
          !!(await queries(database)
            .selectItems(
              sql`blocker_id=${blocker.id} AND revision=${blocker.revision} AND purged_at IS NULL`,
              undefined,
            )
            .then((rows) => rows[0]))
        );
      } catch {
        return false;
      }
    };
  };
}

export async function resume(options: RecoveryOptions, owner: RecoveryOwner, admit: RecoveryAdmission) {
  const { database, now } = options;
  const at = now();
  const intent = await database.transaction(async (tx) => {
    const row = await queries(tx)
      .selectResumptions(
        sql`workspace_id=${owner.workspaceId} AND session_id=${owner.sessionId} AND state='pending' AND retry_count<${resumptionAttemptCap} AND COALESCE(next_retry_at,0)<=${at}`,
        sql`COALESCE(next_retry_at,0),delivery_key`,
      )
      .limit(1)
      .then((rows) => rows[0]);
    if (!row) return;
    const item = await queries(tx)
      .selectItems(sql`blocker_id=${row.blocker_id} AND state='resolved' AND purged_at IS NULL`, undefined)
      .then((rows) => rows[0]);
    if (
      !item ||
      !(await queries(tx)
        .updateResumptions({ state: 'uncertain', next_retry_at: null })
        .where(sql`delivery_key=${row.delivery_key} AND state='pending' AND retry_count=${row.retry_count}`)
        .returning()
        .then((rows) => rows.length))
    )
      return;
    return { row, blocker: await readBlocker(tx, item) };
  });
  if (!intent) return false;
  const { row, blocker } = intent;
  const verify = eligibility(options)(blocker, owner);
  // Fail closed across a crash or lost acknowledgement. Only explicit non-admission can requeue.
  const valid =
    row.resolution_gen === blocker.revision &&
    row.delivery_key === resumptionKey(blocker, owner.workspaceId, owner.sessionId);
  const accepted = valid && (await verify()) && (await admit('resumption', row.delivery_key, verify));
  if (accepted !== true && accepted !== false) return true;
  await queries(database)
    .updateResumptions({
      state: accepted ? 'delivered' : 'pending',
      admission_receipt: accepted ? row.delivery_key : null,
      retry_count: row.retry_count + (accepted ? 0 : 1),
      next_retry_at:
        accepted || row.retry_count + 1 >= resumptionAttemptCap ? null : now() + 60000 * 2 ** row.retry_count,
    })
    .where(sql`delivery_key=${row.delivery_key} AND state='uncertain' AND retry_count=${row.retry_count}`);
  return true;
}
