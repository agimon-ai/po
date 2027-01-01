import { computeReviewDigest, validateReviewBinding, type ReviewBindingV1 } from '@agimon-ai/po-core/review';
import type { ScopedPoDbTransaction, ScopedPoDbSessionHook } from '@agimon-ai/po-db';
import { sql, eq, and, inArray, desc, type SQL } from 'drizzle-orm';

import type { ApprovalModel } from './model';
import type {
  ApprovalInsertProvenance,
  ApprovalRecord,
  ApprovalStore,
  ApprovalStoreOptions,
  HookGrantInput,
  HookGrantLookupKey,
  HookGrantState,
} from './type';
const INTERRUPTED_REASON = 'Po stopped while this was running. It may have partly run, and it was not retried.';
const HOOK_GRANTS_MAX_PER_SESSION = 64;
type Database = ApprovalStoreOptions['database'];
type Tables = ApprovalModel['sqlite'];
type Row = Tables['requests']['$inferSelect'];
type Changes<T> = { [K in keyof T]?: T[K] | SQL };
function queries(tx: ScopedPoDbTransaction) {
  const { db, tables } = tx.query<ApprovalModel>('approval');
  return {
    tables,
    selectRequests: (order: SQL = sql`rowid`) => db.select().from(tables.requests).orderBy(order),
    insertRequest: (values: Tables['requests']['$inferInsert']) => db.insert(tables.requests).values(values),
    updateRequest: (values: Changes<Tables['requests']['$inferInsert']>) => db.update(tables.requests).set(values),
    deleteRequests: () => db.delete(tables.requests),
    selectReceipts: (order: SQL = sql`rowid`) => db.select().from(tables.review_receipts).orderBy(order),
    insertReceipt: (values: Tables['review_receipts']['$inferInsert']) =>
      db.insert(tables.review_receipts).values(values),
    updateReceipt: (values: Changes<Tables['review_receipts']['$inferInsert']>) =>
      db.update(tables.review_receipts).set(values),
    deleteReceipts: () => db.delete(tables.review_receipts),
    selectGrants: (order: SQL = sql`rowid`) => db.select().from(tables.hook_grants).orderBy(order),
    insertGrant: (values: Tables['hook_grants']['$inferInsert']) => db.insert(tables.hook_grants).values(values),
    updateGrant: (values: Changes<Tables['hook_grants']['$inferInsert']>) => db.update(tables.hook_grants).set(values),
    deleteGrants: () => db.delete(tables.hook_grants),
  };
}
export const removeApprovalSession: ScopedPoDbSessionHook = async (sessionId, tx) => {
  const q = queries(tx);
  await q.deleteReceipts().where(eq(q.tables.review_receipts.session_id, sessionId));
  await q.deleteGrants().where(eq(q.tables.hook_grants.session_id, sessionId));
  await q.deleteRequests().where(eq(q.tables.requests.session_id, sessionId));
};
async function byId(tx: ScopedPoDbTransaction, id: string) {
  const q = queries(tx);
  return (await q.selectRequests().where(eq(q.tables.requests.id, id)).limit(1))[0];
}

export function reviewConflictKey(binding: ReviewBindingV1) {
  return 'review:' + computeReviewDigest({ binding });
}
export function reviewCardDigest(
  record: Pick<ApprovalRecord, 'operation' | 'description' | 'artifactPins' | 'review' | 'sessionId'>,
) {
  const { artifactFolder: _folder, ...description } = record.description;
  return computeReviewDigest(
    JSON.parse(
      JSON.stringify({
        sessionId: record.sessionId,
        operation: record.operation,
        description,
        pins: record.artifactPins ?? [],
        review: record.review,
      }),
    ),
  );
}
function readReview(json: string | null): ApprovalRecord['review'] {
  if (!json) return undefined;
  try {
    const value = JSON.parse(json);
    if (validateReviewBinding(value?.binding) && Number.isSafeInteger(value.ttlMs) && value.ttlMs > 0)
      return { binding: value.binding, ttlMs: value.ttlMs };
  } catch {
    /* Leave corrupt cards undecidable without breaking the rest of the queue. */
  }
  return undefined;
}
function validReview(
  record: ApprovalRecord | undefined,
  key: string,
): record is ApprovalRecord & { review: NonNullable<ApprovalRecord['review']> } {
  return (
    record?.operation.kind === 'review' &&
    record.requirement === 'human' &&
    record.input === null &&
    record.review !== undefined &&
    record.conflictKey === key &&
    reviewConflictKey(record.review.binding) === key &&
    reviewCardDigest(record) === record.contentDigest
  );
}
function read(row: Row | undefined): ApprovalRecord | undefined {
  if (row === undefined) return undefined;
  // Legacy positional receipts are arrays. Only their server-owned envelope carries a binding.
  const saved = row.input_json === null ? undefined : JSON.parse(row.input_json);
  const bound = row.argument_format === 'positional' && saved?.format === 'bound-positional-v1';
  return {
    id: row.id,
    ...(row.kind === 'review' ? { review: readReview(row.review_binding_json) } : {}),
    sessionId: row.session_id,
    toolCallId: row.tool_call_id,
    operation: { kind: row.kind === 'member' ? 'codemode' : row.kind, name: row.name },
    requirement: row.requirement,
    description: JSON.parse(row.description_json),
    input: bound ? saved.args : saved,
    ...(bound ? { environmentBinding: saved.environmentBinding } : {}),
    ...(row.argument_format === null ? {} : { argumentFormat: row.argument_format }),
    state: row.state,
    ...(row.correlation_id == null ? {} : { correlationId: row.correlation_id }),
    ...(row.conflict_key === null ? {} : { conflictKey: row.conflict_key }),
    revision: row.revision,
    createdAt: row.created_at,
    ...(row.reason === null ? {} : { reason: row.reason }),
    ...(row.result_json === null ? {} : { result: JSON.parse(row.result_json) }),
    ...(row.decided_at === null ? {} : { decidedAt: row.decided_at }),
    ...(row.finished_at === null ? {} : { finishedAt: row.finished_at }),
    ...(row.delivered_at === null ? {} : { deliveredAt: row.delivered_at }),
    ...(row.feedback === null || row.feedback === undefined ? {} : { feedback: row.feedback }),
    decidedChannel: row.decided_channel ?? undefined,
    ...(row.decided_by === null || row.decided_by === undefined ? {} : { decidedBy: row.decided_by }),
    ...(row.content_digest === null || row.content_digest === undefined ? {} : { contentDigest: row.content_digest }),
    ...(row.artifact_pins_json === null || row.artifact_pins_json === undefined
      ? {}
      : { artifactPins: JSON.parse(row.artifact_pins_json) }),
    ...(row.idempotency_key === null || row.idempotency_key === undefined
      ? {}
      : { idempotencyKey: row.idempotency_key }),
    ...(row.origin_workspace_id === null || row.origin_workspace_id === undefined
      ? {}
      : { originWorkspaceId: row.origin_workspace_id }),
    ...(row.coordinator_workspace_id === null || row.coordinator_workspace_id === undefined
      ? {}
      : { coordinatorWorkspaceId: row.coordinator_workspace_id }),
    ...(row.delegation_authority_epoch === null || row.delegation_authority_epoch === undefined
      ? {}
      : { delegationAuthorityEpoch: row.delegation_authority_epoch }),
    ...(row.coordination_revision === null || row.coordination_revision === undefined
      ? {}
      : { coordinationRevision: row.coordination_revision }),
    ...(row.quarantined === 1 ? { quarantined: true as const } : {}),
  };
}
async function findGrant(
  tx: ScopedPoDbTransaction,
  key: HookGrantLookupKey,
  at: number,
  requireInteractiveOwner = false,
) {
  const q = queries(tx);
  const { requests: r, hook_grants: g } = q.tables;
  const ownerCheck = requireInteractiveOwner
    ? sql`EXISTS (SELECT 1 FROM ${r} r WHERE r.id=${g.approval_id} AND r.session_id=${g.session_id} AND r.kind='grant' AND r.state='succeeded' AND r.requirement='human' AND r.decided_by='host:owner' AND r.decided_channel IN ('web','phone'))`
    : sql`NOT EXISTS (SELECT 1 FROM ${r} r WHERE r.id=${g.approval_id} AND r.idempotency_key LIKE 'po-live-grant:%')`;
  return (
    await q
      .selectGrants(sql`created_at,rowid`)
      .where(
        and(
          eq(g.session_id, key.sessionId),
          eq(g.owner, key.owner),
          eq(g.operation_name, key.operationName),
          eq(g.pin, key.pin),
          sql`state='minted' AND expires_at > ${at}`,
          key.approvalId === undefined ? undefined : eq(g.approval_id, key.approvalId),
          ownerCheck,
        ),
      )

      .limit(1)
  )[0];
}

export async function createApprovalStore(options: ApprovalStoreOptions): Promise<ApprovalStore> {
  const now = options.now ?? Date.now;
  const id = options.id ?? (() => crypto.randomUUID());
  const db: Database = options.database;
  const q = queries(db);
  // Check on reads and again inside the write transaction, after any device or authority checks.
  const expire = async (tx: ScopedPoDbTransaction, record: ApprovalRecord | undefined) => {
    if (record?.operation.kind !== 'escalation' || record.state !== 'pending') return record;
    const deadline = (record.input as { expiresAt?: number } | undefined)?.expiresAt;
    if (deadline === undefined || deadline > now()) return record;
    const [expired] = await queries(tx)
      .updateRequest({
        state: 'cancelled',
        reason: 'Decision deadline expired.',
        finished_at: now(),
        revision: sql`revision+1`,
      })
      .where(sql`id=${record.id} AND state='pending' AND revision=${record.revision}`)
      .returning();
    return read(expired ?? (await byId(tx, record.id)));
  };
  const insert = (tx: ScopedPoDbTransaction, record: ApprovalRecord) =>
    queries(tx).insertRequest({
      id: record.id,
      session_id: record.sessionId,
      tool_call_id: record.toolCallId,
      kind: record.operation.kind === 'codemode' ? 'member' : record.operation.kind,
      name: record.operation.name,
      requirement: record.requirement,
      description_json: JSON.stringify(record.description),
      input_json:
        JSON.stringify(
          record.argumentFormat === 'positional' && record.environmentBinding
            ? { format: 'bound-positional-v1', args: record.input, environmentBinding: record.environmentBinding }
            : record.input,
        ) ?? null,
      argument_format: record.argumentFormat ?? null,
      state: record.state,
      reason: record.reason ?? null,
      result_json: JSON.stringify(record.result) ?? null,
      revision: record.revision,
      created_at: record.createdAt,
      decided_at: record.decidedAt ?? null,
      finished_at: record.finishedAt ?? null,
      delivered_at: record.deliveredAt ?? null,
      feedback: record.feedback ?? null,
      approver_workspace_id: null,
      approver_incumbent_session_id: null,
      authority_grant_id: null,
      authority_grant_revision: null,
      decision_mode: null,
      decided_by: record.decidedBy ?? null,
      content_digest: record.contentDigest ?? null,
      artifact_pins_json: record.artifactPins === undefined ? null : JSON.stringify(record.artifactPins),
      idempotency_key: record.idempotencyKey ?? null,
      origin_workspace_id: record.originWorkspaceId ?? null,
      coordinator_workspace_id: record.coordinatorWorkspaceId ?? null,
      delegation_authority_epoch: record.delegationAuthorityEpoch ?? null,
      coordination_revision: record.coordinationRevision ?? null,
      quarantined: record.quarantined === true ? 1 : null,
      conflict_key: record.conflictKey ?? null,
      correlation_id: record.correlationId ?? null,
      decided_channel: record.decidedChannel ?? null,
      review_binding_json: JSON.stringify(record.review) ?? null,
    });
  await db.transaction(async (tx) => {
    const t = queries(tx);
    const { requests, hook_grants } = t.tables;
    const finished_at = now();
    const revision = sql`revision+1`;
    await t
      .updateRequest({ state: 'interrupted', reason: INTERRUPTED_REASON, revision, finished_at })
      .where(sql`state='running'`);
    // Spend precedes physical dispatch. A restart leaves undelivered Live effects uncertain.
    await t
      .updateRequest({
        state: 'interrupted',
        reason: 'Live action outcome uncertain. Check its effects before retrying.',
        revision,
        finished_at,
      })
      .where(
        sql`delivered_at IS NULL AND state='succeeded' AND kind='grant' AND idempotency_key LIKE 'po-live-grant:%' AND EXISTS (SELECT 1 FROM ${hook_grants} g WHERE g.approval_id=${requests.id} AND g.state='spent')`,
      );
    await t
      .updateGrant({ state: 'expired' })
      .where(
        sql`state='minted' AND approval_id IN (SELECT id FROM ${requests} WHERE kind='grant' AND idempotency_key LIKE 'po-live-grant:%')`,
      );
    await t
      .updateRequest({ state: 'withdrawn', revision, finished_at })
      .where(sql`state IN ('pending','approved') AND kind='grant' AND idempotency_key LIKE 'po-live-grant:%'`);
  });
  return {
    async lookupReviewReceipt(sessionId, binding, at) {
      const unavailable = { state: 'unavailable', reason: 'Invalid review receipt.' } as const;
      if (!validateReviewBinding(binding)) return unavailable;
      const key = reviewConflictKey(binding);
      const [r] = await q
        .selectReceipts(desc(sql`rowid`))
        .where(
          sql`session_id=${sessionId} AND owner=${binding.owner} AND purpose=${binding.purpose} AND target_hash=${binding.targetHash} AND review_digest=${binding.reviewDigest}`,
        )

        .limit(1);
      if (!r || r.revoked_at !== null || r.expires_at <= at) {
        const pending = read(
          (
            await q
              .selectRequests()
              .where(sql`session_id=${sessionId} AND conflict_key=${key} AND state='pending'`)
              .limit(1)
          )[0],
        );
        if (pending) return validReview(pending, key) ? { state: 'pending', approvalId: pending.id } : unavailable;
        if (!r) return { state: 'missing' };
        return r.revoked_at !== null ? { state: 'revoked' } : { state: 'expired' };
      }
      const record = read(await byId(db, r.approval_id));
      if (
        !validReview(record, key) ||
        record.sessionId !== sessionId ||
        r.content_hash !== binding.contentHash ||
        r.policy_revision !== binding.policyRevision ||
        r.binding_version !== binding.version ||
        !r.decided_by ||
        r.decided_by !== record.decidedBy ||
        !['phone', 'web'].includes(r.decided_channel) ||
        r.decided_channel !== record.decidedChannel ||
        r.decided_at !== record.decidedAt ||
        !Number.isSafeInteger(r.expires_at) ||
        r.expires_at !== r.decided_at + record.review.ttlMs ||
        r.revision !== 1
      )
        return unavailable;
      if (r.decision === 'approved' && record.state === 'succeeded')
        return { state: 'approved', approvalId: record.id, expiresAt: r.expires_at };
      if (r.decision === 'denied' && record.state === 'denied')
        return { state: 'denied', approvalId: record.id, feedback: record.feedback };
      return unavailable;
    },
    async revokeReviewReceipt(sessionId, id, revision, revokedBy, at) {
      return !!(
        await q
          .updateReceipt({ revoked_at: at, revoked_by: revokedBy, revision: sql`revision+1` })
          .where(sql`session_id=${sessionId} AND approval_id=${id} AND revision=${revision} AND revoked_at IS NULL`)
          .returning()
      )[0];
    },
    async settleReviewDecision({ record, revision, decision, channel, decidedBy, feedback, now: at }) {
      return db.transaction(async (tx) => {
        const current = read(await byId(tx, record.id));
        if (
          !record.review ||
          !validReview(current, reviewConflictKey(record.review.binding)) ||
          current.sessionId !== record.sessionId ||
          current.contentDigest !== record.contentDigest ||
          !Number.isSafeInteger(at + current.review.ttlMs)
        )
          throw new Error('Invalid review binding.');
        const { binding: b, ttlMs } = current.review;
        const t = queries(tx);
        const settled = read(
          (
            await t
              .updateRequest({
                state: decision === 'approve' ? 'succeeded' : 'denied',
                revision: sql`revision+1`,
                decided_by: decidedBy,
                decided_channel: channel,
                decided_at: at,
                finished_at: at,
                delivered_at: at,
                feedback: feedback ?? null,
              })
              .where(sql`id=${current.id} AND revision=${revision} AND state='pending' AND kind='review'`)
              .returning()
          )[0],
        );
        if (!settled) return undefined;
        await t
          .updateReceipt({ revoked_at: at, revoked_by: 'expired', revision: sql`revision+1` })
          .where(
            sql`session_id=${current.sessionId} AND owner=${b.owner} AND purpose=${b.purpose} AND target_hash=${b.targetHash} AND review_digest=${b.reviewDigest} AND revoked_at IS NULL AND expires_at<=${at}`,
          );
        await t.insertReceipt({
          approval_id: current.id,
          session_id: current.sessionId,
          owner: b.owner,
          purpose: b.purpose,
          target_hash: b.targetHash,
          content_hash: b.contentHash,
          review_digest: b.reviewDigest,
          policy_revision: b.policyRevision,
          binding_version: b.version,
          decision: decision === 'approve' ? 'approved' : 'denied',
          decided_by: decidedBy,
          decided_channel: channel,
          decided_at: at,
          expires_at: at + ttlMs,
          revision: 1,
        });
        return settled;
      });
    },
    async insert(request, provenance?: ApprovalInsertProvenance) {
      const record: ApprovalRecord = {
        id: id(),
        ...(provenance?.review ? { review: provenance.review } : {}),
        sessionId: request.sessionId,
        toolCallId: request.toolCallId,
        operation: { kind: request.operation.kind, name: request.operation.name },
        requirement: request.requirement,
        description: request.description,
        input: request.input,
        ...(request.argumentFormat === undefined ? {} : { argumentFormat: request.argumentFormat }),
        ...(request.environmentBinding ? { environmentBinding: request.environmentBinding } : {}),
        state: provenance?.state ?? 'pending',
        ...(request.correlationId === undefined ? {} : { correlationId: request.correlationId }),
        ...(request.conflictKey === undefined ? {} : { conflictKey: request.conflictKey }),
        revision: 1,
        createdAt: now(),
        ...(provenance?.decidedAt === undefined ? {} : { decidedAt: provenance.decidedAt }),
        decidedChannel: provenance?.decidedChannel,
        ...(provenance?.decidedBy === undefined ? {} : { decidedBy: provenance.decidedBy }),
        ...(provenance?.contentDigest === undefined ? {} : { contentDigest: provenance.contentDigest }),
        ...(provenance?.artifactPins === undefined ? {} : { artifactPins: provenance.artifactPins }),
        ...(provenance?.idempotencyKey === undefined ? {} : { idempotencyKey: provenance.idempotencyKey }),
        ...(provenance?.originWorkspaceId === undefined ? {} : { originWorkspaceId: provenance.originWorkspaceId }),
        ...(provenance?.coordinatorWorkspaceId === undefined
          ? {}
          : { coordinatorWorkspaceId: provenance.coordinatorWorkspaceId }),
        ...(provenance?.delegationAuthorityEpoch === undefined
          ? {}
          : { delegationAuthorityEpoch: provenance.delegationAuthorityEpoch }),
        ...(provenance?.coordinationRevision === undefined
          ? {}
          : { coordinationRevision: provenance.coordinationRevision }),
      };
      if (record.state !== 'pending' || record.conflictKey === undefined) {
        await insert(db, record);
        return record;
      }
      const conflict = (pendingId?: string) =>
        Object.assign(
          new Error(
            `A matching approval is already pending. Withdraw the prior receipt with approval.withdraw({ id${pendingId === undefined ? '' : `: ${JSON.stringify(pendingId)}`} }) before trying again.`,
          ),
          { code: request.conflictCode ?? 'approval/conflict' },
        );
      try {
        await db.transaction(async (tx) => {
          const [pending] = await queries(tx)
            .selectRequests()
            .where(sql`session_id=${record.sessionId} AND conflict_key=${record.conflictKey} AND state='pending'`)
            .limit(1);
          if (pending !== undefined) throw conflict(pending.id);
          await insert(tx, record);
        });
      } catch (error) {
        if (
          error instanceof Error &&
          (error.message.includes('requests_session_pending_conflict') ||
            error.message.includes(
              `UNIQUE constraint failed: ${db.prefix}_requests.session_id, ${db.prefix}_requests.conflict_key`,
            ))
        )
          throw conflict();
        throw error instanceof Error ? error : new Error(String(error), { cause: error });
      }
      return record;
    },
    get: async (recordId) => expire(db, read(await byId(db, recordId))),
    findByIdempotencyKey: async (sessionId, key) =>
      expire(
        db,
        read(
          (
            await q
              .selectRequests(desc(sql`rowid`))
              .where(sql`session_id=${sessionId} AND idempotency_key=${key}`)

              .limit(1)
          )[0],
        ),
      ),
    findInFlightByIdempotencyKey: async (sessionId, key) =>
      read(
        (
          await q
            .selectRequests(desc(sql`rowid`))
            .where(
              sql`session_id=${sessionId} AND idempotency_key=${key} AND state IN ('pending','approved','running')`,
            )

            .limit(1)
        )[0],
      ),
    async mintHookGrant(grant: HookGrantInput) {
      await db.transaction(async (tx) => {
        const at = now();
        const t = queries(tx);
        if (
          (
            await t
              .selectRequests()
              .where(sql`id=${grant.approvalId} AND kind='review'`)
              .limit(1)
          )[0]
        )
          return;
        // Serialize Live mint with cancellation, including PostgreSQL where a read
        // alone would not lock out the concurrent withdrawal.
        const [liveRequest] = await t
          .updateRequest({ revision: sql`revision` })
          .where(sql`id=${grant.approvalId} AND kind='grant' AND idempotency_key LIKE 'po-live-grant:%'`)
          .returning();
        if (liveRequest && liveRequest.state !== 'running' && liveRequest.state !== 'succeeded') return;
        // Never resurrect an already-spent grant for the same approval_id.
        const [existing] = await t
          .selectGrants()
          .where(eq(t.tables.hook_grants.approval_id, grant.approvalId))
          .limit(1);
        if (existing !== undefined) return;
        await t
          .updateGrant({ state: 'expired' })
          .where(sql`session_id=${grant.sessionId} AND state='minted' AND expires_at<=${at}`);
        const live = await t
          .selectGrants(sql`created_at,rowid`)
          .where(sql`session_id=${grant.sessionId} AND state='minted' AND expires_at>${at}`);
        const overflow = live.length - (HOOK_GRANTS_MAX_PER_SESSION - 1);
        for (let i = 0; i < overflow; i += 1) {
          await t.updateGrant({ state: 'expired' }).where(sql`approval_id=${live[i]!.approval_id} AND state='minted'`);
        }
        await t.insertGrant({
          approval_id: grant.approvalId,
          session_id: grant.sessionId,
          owner: grant.owner,
          operation_kind: grant.operationKind,
          operation_name: grant.operationName,
          pin: grant.pin,
          caller: grant.caller ?? null,
          expires_at: grant.expiresAt,
          state: 'minted',
          created_at: at,
        });
      });
    },
    async expireHookGrantsByApprovalIds(sessionId, approvalIds) {
      await db.transaction(async (tx) => {
        for (const id of approvalIds) {
          const t = queries(tx);
          await t
            .updateRequest({ state: 'withdrawn', revision: sql`revision+1`, finished_at: now() })
            .where(
              sql`session_id=${sessionId} AND id=${id} AND state IN ('pending','approved','running') AND kind='grant' AND idempotency_key LIKE 'po-live-grant:%'`,
            );
          await t
            .updateGrant({ state: 'expired' })
            .where(sql`session_id=${sessionId} AND approval_id=${id} AND state='minted'`);
        }
      });
    },
    async checkHookGrants(keys, options) {
      const at = now();
      const results: boolean[] = [];
      for (const key of keys)
        results.push((await findGrant(db, key, at, options?.requireInteractiveOwner)) !== undefined);
      return results;
    },
    async commitHookGrants(keys, options) {
      if (keys.length === 0) return true;
      // A failed compare-and-swap must roll back earlier spends in the batch.
      const lostRace = new Error('Hook grant no longer available');
      try {
        return await db.transaction(async (tx) => {
          const at = now();
          const chosenIds = new Set<string>();
          for (const key of keys) {
            const row = await findGrant(tx, key, at, options?.requireInteractiveOwner);
            if (row === undefined) return false;
            chosenIds.add(row.approval_id);
          }
          for (const approvalId of chosenIds) {
            const [spent] = await queries(tx)
              .updateGrant({ state: 'spent', spent_at: at })
              .where(sql`approval_id=${approvalId} AND state='minted' AND expires_at>${now()}`)
              .returning();
            if (!spent) throw lostRace;
          }
          return true;
        });
      } catch (error) {
        if (error === lostRace) return false;
        throw error;
      }
    },
    async hookGrantStatus(approvalId: string): Promise<HookGrantState | undefined> {
      const [row] = await q.selectGrants().where(eq(q.tables.hook_grants.approval_id, approvalId)).limit(1);
      if (row === undefined) return undefined;
      if (row.state === 'minted' && row.expires_at <= now()) return 'expired';
      return row.state;
    },
    async list(filter) {
      const t = q.tables.requests;
      const rows = (
        await q
          .selectRequests(sql`rowid`)
          .where(
            and(
              filter?.sessionId === undefined ? undefined : eq(t.session_id, filter.sessionId),
              filter?.correlationId === undefined ? undefined : eq(t.correlation_id, filter.correlationId),
              filter?.states === undefined ? undefined : inArray(t.state, [...filter.states]),
            ),
          )
      )

        .map((row) => read(row)!);
      const records: ApprovalRecord[] = [];
      for (const row of rows) {
        const current = await expire(db, row);
        if (current && (!filter?.states || filter.states.includes(current.state))) records.push(current);
      }
      return records;
    },
    update(recordId, from, patch, revision) {
      return db.transaction(async (tx) => {
        const current = await expire(tx, read(await byId(tx, recordId)));
        if (
          current === undefined ||
          !from.includes(current.state) ||
          (revision !== undefined && current.revision !== revision)
        )
          return undefined;
        const next: ApprovalRecord = { ...current, ...patch, revision: current.revision + 1 };
        return read(
          (
            await queries(tx)
              .updateRequest({
                state: next.state,
                description_json: JSON.stringify(next.description),
                reason: next.reason ?? null,
                result_json: JSON.stringify(next.result) ?? null,
                revision: sql`revision+1`,
                decided_at: next.decidedAt ?? null,
                finished_at: next.finishedAt ?? null,
                delivered_at: next.deliveredAt ?? null,
                feedback: next.feedback ?? null,
                decided_by: next.decidedBy ?? null,
                decided_channel: next.decidedChannel ?? null,
                content_digest: next.contentDigest ?? null,
                artifact_pins_json: next.artifactPins === undefined ? null : JSON.stringify(next.artifactPins),
                quarantined: next.quarantined === true ? 1 : null,
              })
              .where(sql`id=${recordId} AND state=${current.state} AND revision=${current.revision}`)
              .returning()
          )[0],
        );
      });
    },
    setArtifactFolder(recordId, folder) {
      return db.transaction(async (tx) => {
        const current = read(await byId(tx, recordId));
        if (current === undefined) return undefined;
        const description = { ...current.description, artifactFolder: folder };
        return read(
          (
            await queries(tx)
              .updateRequest({ description_json: JSON.stringify(description) })
              .where(sql`id=${recordId}`)
              .returning()
          )[0],
        );
      });
    },
    close: async () => undefined,
  };
}
