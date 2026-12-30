import type { PoImprovementProposal } from '@agimon-ai/po-core/help';
import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';
import type { ScopedPoDbNamespace } from '@agimon-ai/po-db';
import { and, desc, eq, ne, notInArray, sql } from 'drizzle-orm';

import type { SelfImproveOperation } from '../selfImproveNamespace/type';
import { storage } from './storage';
import type { ImprovementRow, ImprovementSnapshot, ImprovementStore } from './type';

/** Proposals kept in po/db; older ones are forgotten first. */
export const IMPROVEMENT_RETENTION = 200;
/** Rows one list call returns at most. */
export const IMPROVEMENT_LIST_LIMIT = 50;
/** Diff bytes one API proposal carries at most. */
export const IMPROVEMENT_API_DIFF_LIMIT = 8 * 1024;

const FINISHED_RETENTION = 20;

/** Private binding, never published: the session's proposal store as it binds and unbinds, so the Brain HTTP route reads what code mode reads. */
export const improvementStoreContract = defineServiceContract<{ read(): ImprovementStore | undefined }>()(
  'help/improvement-store',
  { scope: 'session', description: 'Self-improve proposal store reader for this session.' },
);

/** The proposal store over the migrated `po_help` namespace connection. */
export function createImprovementStore(
  namespace: ScopedPoDbNamespace,
  retention = IMPROVEMENT_RETENTION,
): ImprovementStore {
  const {
    db,
    tables: { operations: o, improvements: p },
  } = storage(namespace);
  const bySave = [desc(o.seq), desc(o.operation_id)];
  const byCreation = [desc(p.created_at), desc(p.proposal_id)];
  return {
    operations: {
      async save(sessionId, operation) {
        const state = operation.state,
          record = JSON.stringify(operation);
        const session = eq(o.session_id, sessionId);
        const seq = sql`(select coalesce(max(seq),0)+1 from ${o} where session_id=${sessionId})`;
        await db
          .insert(o)
          .values({ session_id: sessionId, operation_id: operation.operationId, state, seq, record })
          .onConflictDoUpdate({
            target: [o.session_id, o.operation_id],
            set: { state, record, seq: sql`excluded.seq` },
            setWhere: state === 'queued' ? eq(o.state, 'queued') : undefined,
          });
        if (state === 'queued') return;
        const finished = and(session, ne(o.state, 'queued'));
        await db.delete(o).where(
          and(
            finished,
            notInArray(
              o.operation_id,
              db
                .select({ id: o.operation_id })
                .from(o)
                .where(finished)
                .orderBy(...bySave)
                .limit(FINISHED_RETENTION),
            ),
          ),
        );
      },
      async get(sessionId, operationId) {
        const [row] = await db
          .select()
          .from(o)
          .where(and(eq(o.session_id, sessionId), eq(o.operation_id, operationId)));
        return row ? (JSON.parse(row.record) as SelfImproveOperation) : undefined;
      },
      async list(sessionId) {
        const rows = await db
          .select()
          .from(o)
          .where(eq(o.session_id, sessionId))
          .orderBy(...bySave);
        return rows.map((row) => JSON.parse(row.record) as SelfImproveOperation);
      },
    },
    async save(proposal, snapshot) {
      const createdAt = Date.parse(proposal.createdAt);
      const fields = {
        state: proposal.state,
        record: JSON.stringify(proposal),
        ...(snapshot === undefined ? {} : { snapshot: JSON.stringify(snapshot) }),
      };
      await db
        .insert(p)
        .values({
          ...fields,
          proposal_id: proposal.proposalId,
          session_id: proposal.sessionId,
          created_at: Number.isFinite(createdAt) ? createdAt : 0,
        })
        .onConflictDoUpdate({ target: p.proposal_id, set: fields });
      await db.delete(p).where(
        notInArray(
          p.proposal_id,
          db
            .select({ id: p.proposal_id })
            .from(p)
            .orderBy(...byCreation)
            .limit(retention),
        ),
      );
    },
    async get(proposalId) {
      const [row] = await db.select().from(p).where(eq(p.proposal_id, proposalId));
      if (row === undefined) return undefined;
      const result: ImprovementRow = {
        proposal: JSON.parse(row.record) as PoImprovementProposal,
        ...(row.snapshot === null ? {} : { snapshot: JSON.parse(row.snapshot) as ImprovementSnapshot }),
      };
      return result;
    },
    async list(options = {}) {
      const limit = Math.max(1, Math.min(IMPROVEMENT_LIST_LIMIT, Math.trunc(options.limit ?? 20)));
      const rows = await db
        .select({ record: p.record })
        .from(p)
        .where(options.sessionId === undefined ? undefined : eq(p.session_id, options.sessionId))
        .orderBy(...byCreation)
        .limit(limit);
      return rows.map((row) => JSON.parse(row.record) as PoImprovementProposal);
    },
  };
}

/** One proposal as a client may see it: the stored diff is already redacted; long diffs are cut with a marker. */
export function boundProposal(
  proposal: PoImprovementProposal,
  diffLimit = IMPROVEMENT_API_DIFF_LIMIT,
): PoImprovementProposal {
  const diff =
    proposal.diff.length > diffLimit
      ? `${proposal.diff.slice(0, diffLimit)}\n[diff cut at ${String(diffLimit)} characters]\n`
      : proposal.diff;
  return JSON.parse(JSON.stringify({ ...proposal, diff })) as PoImprovementProposal;
}

/**
 * The read-only proposals list for a future `/proposals` HTTP route: newest first, redacted, bounded, never the
 * prior-bytes snapshot. Throws when po/db is unavailable so the route can answer 503.
 */
export async function readImprovementProposals(
  store: ImprovementStore | undefined,
  options: { readonly limit?: number; readonly sessionId?: string } = {},
): Promise<{ readonly proposals: readonly PoImprovementProposal[] }> {
  if (store === undefined) throw new Error('Self-improve proposals need po/db, which this host does not provide.');
  return { proposals: (await store.list(options)).map((proposal) => boundProposal(proposal)) };
}

export const ImprovementBinding = defineServiceContract<{ read(): ImprovementStore | undefined }>()(
  'help/improvement-binding',
  { scope: 'host', description: 'Live po_help database binding without session capabilities.' },
);
