import type { PoRecoveryAttemptReceipt, PoRecoveryClaim } from '@agimon-ai/po-core/intelligence';
import type { RecoveryOwner, RecoveryAdmission } from '@agimon-ai/po-wake';
import { sql } from 'drizzle-orm';

import { retryDelay } from '../blockerEscalation';
import { eligibility } from '../blockerResumption';
import { readBlocker, recordEvent, scheduleResumptions } from '../blockerStore';
import { queries } from '../blockerStore/queries';
import type { RecoveryOptions } from './type';

const leaseMs = 120000;
async function claimDue({ database, now }: RecoveryOptions, owner: RecoveryOwner) {
  const at = now(),
    token = crypto.randomUUID();
  return database.transaction(async (tx) => {
    const item = await queries(tx)
      .selectItems(
        sql`workspace_id=${owner.workspaceId} AND origin_session_id=${owner.sessionId} AND state='open' AND purged_at IS NULL AND (next_retry_at<=${at} OR next_escalation_at<=${at})`,
        sql`next_escalation_at,blocker_id`,
      )
      .limit(1)
      .then((rows) => rows[0]);
    if (!item) return;
    const id = item.blocker_id;
    const last = await queries(tx)
      .selectAttempts(sql`blocker_id=${id}`, sql`attempt_no DESC`)
      .limit(1)
      .then((rows) => rows[0]);
    if (last && last.outcome === null && last.lease_deadline > at) return;
    const policy = await queries(tx)
      .selectPolicies()
      .where(sql`policy_id=${item.policy_id}`)
      .then((rows) => rows[0]);
    if (!policy) throw new Error('Missing recovery policy');
    const attemptNo = last ? last.attempt_no + (last.outcome === 'ineligible' ? 0 : 1) : 1;
    const generation = (last?.claim_generation ?? 0) + 1;
    const expired = last?.outcome === null;
    const stop =
      expired ||
      attemptNo > policy.attempt_cap ||
      item.category === 'decision' ||
      (item.next_escalation_at !== null && item.next_escalation_at <= at);
    const deadline = Math.min(at + leaseMs, item.next_escalation_at ?? Infinity);
    if (
      !(await queries(tx)
        .updateItems({
          next_retry_at: stop ? null : deadline,
          next_escalation_at: stop ? null : item.next_escalation_at,
          state: stop ? 'escalated' : 'open',
          escalated_at: stop ? (item.escalated_at ?? at) : item.escalated_at,
          revision: item.revision + Number(stop),
        })
        .where(
          sql`blocker_id=${id} AND revision=${item.revision} AND state='open' AND (next_retry_at<=${at} OR next_escalation_at<=${at})`,
        )
        .returning()
        .then((rows) => rows.length))
    )
      return;
    if (stop) {
      if (expired)
        await queries(tx)
          .updateAttempts({ outcome: 'uncertain' })
          .where(sql`blocker_id=${id} AND attempt_no=${last.attempt_no} AND outcome IS NULL`);
      await recordEvent(tx, id, item.revision + 1, expired ? 'uncertain' : 'escalated', 'host', at);
      return { stopped: true as const };
    }
    const claim: PoRecoveryClaim = {
      authorityPartition: item.authority_partition,
      blockerId: id,
      expectedRevision: item.revision,
      attemptNo,
      claimGeneration: generation,
      requestKey: 'recovery:' + id + ':' + attemptNo,
      leaseToken: token,
      leaseDeadline: deadline,
    };
    await queries(tx).insertAttempts({
      blocker_id: id,
      attempt_no: attemptNo,
      claim_generation: generation,
      request_key: claim.requestKey,
      lease_token: token,
      lease_deadline: deadline,
    });
    return { stopped: false as const, claim, blocker: await readBlocker(tx, item) };
  });
}

export async function completeRecovery(
  options: RecoveryOptions,
  c: PoRecoveryClaim,
  outcome: PoRecoveryAttemptReceipt['outcome'],
  refs: readonly string[] = [],
) {
  const at = options.now(),
    random = (options.random ?? Math.random)();
  const evidenceRefs = refs.slice(0, 8).map((ref) => ref.slice(0, 64));
  const receipt = await options.database.transaction(async (tx) => {
    const row = await queries(tx)
      .selectItems(
        sql`blocker_id=${c.blockerId} AND revision=${c.expectedRevision} AND authority_partition=${c.authorityPartition} AND state='open' AND purged_at IS NULL`,
        undefined,
      )
      .then((rows) => rows[0]);
    if (!row || row.category === 'decision') return;
    const policy = await queries(tx)
      .selectPolicies()
      .where(sql`policy_id=${row.policy_id}`)
      .then((rows) => rows[0]);
    if (!policy) return;
    const result: PoRecoveryAttemptReceipt = {
      blockerId: c.blockerId,
      authorityPartition: c.authorityPartition,
      expectedRevision: c.expectedRevision,
      claimGeneration: c.claimGeneration,
      attemptNo: c.attemptNo,
      requestKey: c.requestKey,
      completedAt: at,
      evidenceRefs,
      outcome,
    };
    const changed = await queries(tx)
      .updateAttempts({ outcome: outcome, evidence_refs: JSON.stringify(evidenceRefs) })
      .where(
        sql`blocker_id=${c.blockerId} AND attempt_no=${c.attemptNo} AND claim_generation=${c.claimGeneration} AND lease_token=${c.leaseToken} AND request_key=${c.requestKey} AND lease_deadline>${at} AND outcome IS NULL`,
      )
      .returning()
      .then((rows) => rows.length);
    if (!changed) return;
    const escalation =
      outcome === 'escalated' || outcome === 'uncertain' || (outcome === 'retry' && c.attemptNo >= policy.attempt_cap);
    const state = outcome === 'resolved' ? 'resolved' : escalation ? 'escalated' : 'open';
    const next =
      state === 'open' ? at + (outcome === 'ineligible' ? 60000 : retryDelay(policy, c.attemptNo, random)) : null;
    if (
      !(await queries(tx)
        .updateItems({
          revision: sql`revision+1`,
          state: state,
          next_retry_at: next,
          next_escalation_at: state === 'open' ? row.next_escalation_at : null,
          escalated_at: escalation ? (row.escalated_at ?? at) : row.escalated_at,
        })
        .where(sql`blocker_id=${c.blockerId} AND revision=${c.expectedRevision}`)
        .returning()
        .then((rows) => rows.length))
    )
      throw new Error('Stale recovery revision');
    const revision = row.revision + 1;
    await recordEvent(tx, c.blockerId, revision, outcome, 'host', at);
    await queries(tx)
      .updateEvents({ payload: JSON.stringify(result) })
      .where(sql`blocker_id=${c.blockerId} AND revision=${revision}`);
    if (state === 'resolved') await scheduleResumptions(tx, { ...(await readBlocker(tx, row)), revision, state });
    return result;
  });
  if (receipt) options.changed();
  return receipt;
}

export async function recover(options: RecoveryOptions, owner: RecoveryOwner, admit: RecoveryAdmission) {
  const work = await claimDue(options, owner);
  if (!work) return;
  if (work.stopped) return options.changed();
  const { claim, blocker } = work;
  const eligible = eligibility(options)(blocker, owner);
  const verify = async () =>
    (await eligible()) &&
    !!(await queries(options.database)
      .selectAttempts(
        sql`request_key=${claim.requestKey} AND lease_token=${claim.leaseToken} AND claim_generation=${claim.claimGeneration} AND outcome IS NULL AND lease_deadline>${options.now()}`,
        undefined,
      )
      .then((rows) => rows[0]));
  let outcome: PoRecoveryAttemptReceipt['outcome'] = 'ineligible';
  try {
    if ((await verify()) && (await admit('assessment', claim.requestKey, verify))) outcome = 'retry';
  } catch {
    outcome = 'uncertain';
  }
  await completeRecovery(options, claim, outcome, outcome === 'retry' ? [claim.requestKey] : []);
}
