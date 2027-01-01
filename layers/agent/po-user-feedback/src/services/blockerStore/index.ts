import { sql, type SQL } from 'drizzle-orm';
import { Check } from 'typebox/value';

import { FeedbackInputError } from '../../dataTypes/feedbackErrors';
import { FeedbackBlockerSchema } from '../../schemas/questionnaire';
import { assertQuestions, completeAnswers, decodeQuestions, encodeQuestions } from '../feedbackStore/input';
import { queries } from '../feedbackStore/queries';
import type {
  BlockerInput,
  BlockerObjective,
  BlockerRecord,
  BlockerResult,
  BlockerSend,
  BlockerState,
  BlockerStore,
  BlockerStoreOptions,
} from './type';

type Transaction = Parameters<Parameters<BlockerStoreOptions['database']['transaction']>[0]>[0];
type Row = {
  blocker_id: string;
  revision: number;
  session_id: string;
  request_id: string;
  author_position_id: string | null;
  author_tenure: number | null;
  action: string;
  impact: string | null;
  tried_json: string;
  evidence: string | null;
  decision_needed: string;
  questions_json: string;
  objective_owner_type: BlockerObjective['ownerType'] | null;
  objective_owner_id: string | null;
  objective_id: string | null;
  objective_revision: number | null;
  state: Exclude<BlockerState, 'expired'>;
  outcome_by: string | null;
  outcome_json: string | null;
  finished_at: number | null;
  delivered_at: number | null;
  created_at: number;
  updated_at: number;
};
type SendRow = {
  send_number: number;
  blocker_revision: number;
  asked_position_id: string | null;
  asked_tenure: number | null;
  asked_at: number;
  moves_up_at: number | null;
};

const readSend = (row: SendRow): BlockerSend => ({
  number: row.send_number,
  revision: row.blocker_revision,
  ...(row.asked_position_id === null
    ? {}
    : { asked: { positionId: row.asked_position_id, tenure: row.asked_tenure! } }),
  at: row.asked_at,
  ...(row.moves_up_at === null ? {} : { movesUpAt: row.moves_up_at }),
});

const read = (row: Row, send: SendRow | undefined): BlockerRecord => ({
  id: row.blocker_id,
  revision: row.revision,
  sessionId: row.session_id,
  requestId: row.request_id,
  ...(row.author_position_id === null
    ? {}
    : { author: { positionId: row.author_position_id, tenure: row.author_tenure! } }),
  blocker: {
    action: row.action,
    ...(row.impact === null ? {} : { impact: row.impact }),
    tried: JSON.parse(row.tried_json),
    ...(row.evidence === null ? {} : { evidence: row.evidence }),
    decision: row.decision_needed,
  },
  ...decodeQuestions(row.questions_json),
  ...(row.objective_id === null
    ? {}
    : {
        objective: {
          ownerType: row.objective_owner_type!,
          ownerId: row.objective_owner_id!,
          objectiveId: row.objective_id,
          revision: row.objective_revision!,
        },
      }),
  state: row.state === 'closed' && row.outcome_by === 'expiry' ? 'expired' : row.state,
  ...(row.outcome_by === null ? {} : { outcomeBy: row.outcome_by }),
  ...(row.outcome_json === null ? {} : JSON.parse(row.outcome_json)),
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  ...(row.finished_at === null ? {} : { finishedAt: row.finished_at }),
  ...(row.delivered_at === null ? {} : { deliveredAt: row.delivered_at }),
  ...(send === undefined ? {} : { lastSend: readSend(send) }),
});

/** The columns that make up what a reader decides on. A change to any of them voids earlier answers. */
const contentOf = ({ blocker, questions, escalation, objective }: BlockerInput) => ({
  action: blocker.action,
  impact: blocker.impact ?? null,
  tried_json: JSON.stringify(blocker.tried ?? []),
  evidence: blocker.evidence ?? null,
  decision_needed: blocker.decision,
  questions_json: encodeQuestions({ questions, escalation }),
  objective_owner_type: objective?.ownerType ?? null,
  objective_owner_id: objective?.ownerId ?? null,
  objective_id: objective?.objectiveId ?? null,
  objective_revision: objective?.revision ?? null,
});

const assertInput = (input: BlockerInput) => {
  if (!Check(FeedbackBlockerSchema, input.blocker))
    throw new FeedbackInputError({ message: 'Invalid blocker details.' });
  assertQuestions({ questions: input.questions, escalation: input.escalation });
  if (
    input.escalation &&
    (input.escalation.action !== input.blocker.action || input.escalation.impact !== input.blocker.impact)
  )
    throw new FeedbackInputError({ message: 'Escalation action and impact must match the blocker.' });
};

export function createBlockerStore(options: BlockerStoreOptions): BlockerStore {
  const db = options.database;
  const now = options.now ?? Date.now;
  const newId = options.id ?? (() => crypto.randomUUID());

  // Existing CHECK permits closed, not expired. Distinguish deadline closure by its own outcome source.
  const expire = async (tx: Transaction, row: Row, clock: number) => {
    if (row.state !== 'open' || !row.questions_json.startsWith('{')) return row;
    const deadline = decodeQuestions(row.questions_json).escalation?.expiresAt;
    if (deadline === undefined || deadline > clock) return row;
    const updated = await queries(tx)
      .updateBlockers({
        state: 'closed',
        outcome_by: 'expiry',
        revision: sql`revision + 1`,
        updated_at: clock,
        finished_at: clock,
      })
      .where(sql`blocker_id = ${row.blocker_id} AND revision = ${row.revision} AND state = 'open'`)
      .returning();
    return updated[0];
  };
  const expireDue = async (tx: Transaction, clock: number) => {
    for (const row of await queries(tx).selectBlockers(
      sql`state = 'open' AND questions_json LIKE '{%'`,
      sql`blocker_id`,
    ))
      await expire(tx, row, clock);
  };
  const load = async (tx: Transaction, row: Row) =>
    read(
      row,
      await queries(tx)
        .selectBlockerSends(sql`blocker_id = ${row.blocker_id}`, sql`send_number DESC`)
        .limit(1)
        .then((rows) => rows[0]),
    );
  const loadAll = (where: SQL, order: SQL) =>
    db.transaction(async (tx) => {
      await expireDue(tx, now());
      const records: BlockerRecord[] = [];
      for (const row of await queries(tx).selectBlockers(where, order)) records.push(await load(tx, row));
      return records;
    });
  /** Writes to the row before reading it, so a send, a change and an answer of one blocker take turns on Postgres. */
  const lock = (tx: Transaction, id: string) =>
    queries(tx)
      .updateBlockers({ updated_at: sql`updated_at` })
      .where(sql`blocker_id = ${id}`)
      .returning()
      .then((rows) => rows[0]);
  const onOpen = (
    id: string,
    revision: number | undefined,
    work: (tx: Transaction, row: Row, clock: number) => Promise<BlockerResult>,
  ) =>
    db.transaction(async (tx): Promise<BlockerResult> => {
      const row = await lock(tx, id);
      if (!row) return { ok: false, reason: 'not-found' };
      const clock = now();
      if ((await expire(tx, row, clock))?.state !== 'open') return { ok: false, reason: 'finished' };
      if (revision !== undefined && row.revision !== revision) return { ok: false, reason: 'changed' };
      return work(tx, row, clock);
    });
  const finish = async (
    tx: Transaction,
    row: Row,
    clock: number,
    outcome: { state: Exclude<BlockerState, 'open' | 'expired'>; by: string; details: object; delivered?: boolean },
  ): Promise<BlockerResult> => {
    const next = await queries(tx)
      .updateBlockers({
        state: outcome.state,
        outcome_by: outcome.by,
        outcome_json: JSON.stringify(outcome.details),
        finished_at: clock,
        delivered_at: outcome.delivered ? clock : null,
        updated_at: clock,
      })
      .where(sql`blocker_id = ${row.blocker_id}`)
      .returning()
      .then((rows) => rows[0]);
    return { ok: true, record: await load(tx, next!) };
  };

  return {
    async raise(input) {
      assertInput(input);
      const content = contentOf(input);
      return db.transaction(async (tx) => {
        const clock = now();
        const created = {
          blocker_id: newId(),
          revision: 1,
          session_id: input.sessionId,
          request_id: input.requestId,
          author_position_id: input.author?.positionId ?? null,
          author_tenure: input.author?.tenure ?? null,
          ...content,
          state: 'open' as const,
          created_at: clock,
          updated_at: clock,
        };

        await queries(tx).insertBlockers(created);
        const known = await queries(tx)
          .selectBlockers(sql`session_id = ${input.sessionId} AND request_id = ${input.requestId}`, undefined)
          .then((rows) => rows[0]);
        const row = (await lock(tx, known!.blocker_id))!;
        const current = await expire(tx, row, now());
        if (current.state !== 'open') return load(tx, current);
        if (input.escalation && input.escalation.expiresAt <= now())
          throw new FeedbackInputError({ message: 'Escalation has expired.' });
        if (!input.escalation && decodeQuestions(row.questions_json).escalation)
          throw new FeedbackInputError({ message: 'Cannot remove an escalation deadline.' });
        const names = Object.keys(content) as (keyof typeof content)[];
        if (names.every((name) => row[name] === content[name])) return load(tx, row);
        const next = await queries(tx)
          .updateBlockers({ ...content, revision: sql`revision+1`, updated_at: clock })
          .where(sql`blocker_id=${row.blocker_id}`)
          .returning()
          .then((rows) => rows[0]);
        return load(tx, next!);
      });
    },
    send: (id, revision, to) =>
      onOpen(id, revision, async (tx, row, clock) => {
        const last = await queries(tx)
          .selectBlockerSends(sql`blocker_id = ${id}`, sql`send_number DESC`)
          .limit(1)
          .then((rows) => rows[0]);
        const positionId = to === 'owner' ? null : to.positionId;
        const tenure = to === 'owner' ? null : to.tenure;
        const repeated =
          last?.blocker_revision === revision && last.asked_position_id === positionId && last.asked_tenure === tenure;
        if (!repeated)
          await queries(tx).insertBlockerSends({
            blocker_id: id,
            send_number: (last?.send_number ?? 0) + 1,
            blocker_revision: revision,
            asked_position_id: positionId,
            asked_tenure: tenure,
            asked_at: clock,
            moves_up_at: to === 'owner' ? null : (to.movesUpAt ?? null),
          });
        return { ok: true, record: await load(tx, row) };
      }),
    decide: (id, revision, by, decision) =>
      onOpen(id, revision, async (tx, row, clock) => {
        if (by !== 'owner') {
          const last = await queries(tx)
            .selectBlockerSends(sql`blocker_id = ${id}`, sql`send_number DESC`)
            .limit(1)
            .then((rows) => rows[0]);
          if (
            last?.blocker_revision !== revision ||
            last.asked_position_id !== by.positionId ||
            last.asked_tenure !== by.tenure ||
            !by.stillHolds()
          )
            return { ok: false, reason: 'not-asked' };
        }
        const details =
          decision.state === 'answered'
            ? { answers: completeAnswers(decodeQuestions(row.questions_json).questions, decision.answers) }
            : decision.reason === undefined
              ? {}
              : { reason: decision.reason };
        const outcomeBy = by === 'owner' ? 'owner' : 'position:' + by.positionId;
        return finish(tx, row, clock, { state: decision.state, by: outcomeBy, details });
      }),
    async withdraw(id, by, reason) {
      if (!reason.trim()) throw new FeedbackInputError({ message: 'Say why the blocker no longer applies.' });
      return onOpen(id, undefined, async (tx, row, clock) => {
        const own =
          row.author_position_id === null ? row.session_id === by.sessionId : row.author_position_id === by.positionId;
        if (!own) return { ok: false, reason: 'not-found' };
        return finish(tx, row, clock, { state: 'withdrawn', by: 'author', details: { reason }, delivered: true });
      });
    },
    closeObjective: (objective) =>
      db.transaction(async (tx) => {
        const clock = now();
        await expireDue(tx, clock);
        return queries(tx)
          .updateBlockers({ state: 'closed', outcome_by: 'objective', finished_at: clock, updated_at: clock })
          .where(
            sql`state = 'open' AND objective_owner_type = ${objective.ownerType} AND objective_owner_id = ${objective.ownerId} AND objective_id = ${objective.objectiveId}`,
          )
          .returning()
          .then((rows) => rows.length);
      }),
    get: async (id) => (await loadAll(sql`blocker_id = ${id}`, sql`blocker_id`))[0],
    open: () => loadAll(sql`state='open'`, sql`created_at, blocker_id`),
    asked: (id, revision) =>
      db.transaction(async (tx) => {
        const rows = await queries(tx).selectBlockerSends(
          sql`blocker_id = ${id} AND blocker_revision = ${revision} AND asked_position_id IS NOT NULL`,
          sql`send_number`,
        );
        return rows.map((row) => row.asked_position_id!);
      }),
    owed: ({ sessionId, positionId }) =>
      loadAll(
        sql`finished_at IS NOT NULL AND delivered_at IS NULL AND ((author_position_id IS NULL AND session_id = ${sessionId}) OR author_position_id = ${positionId ?? null})`,
        sql`finished_at,blocker_id`,
      ),
    undelivered: () => loadAll(sql`finished_at IS NOT NULL AND delivered_at IS NULL`, sql`finished_at,blocker_id`),
    delivered: (id) =>
      db.transaction(async (tx) => {
        await queries(tx)
          .updateBlockers({ delivered_at: now() })
          .where(sql`blocker_id = ${id} AND finished_at IS NOT NULL AND delivered_at IS NULL`);
      }),
    cleanup: (before) =>
      db.transaction(async (tx) => {
        await queries(tx)
          .deleteBlockerSends()
          .where(
            sql`blocker_id IN (SELECT blocker_id FROM ${queries(tx).tables.blockers} WHERE delivered_at IS NOT NULL AND finished_at < ${before})`,
          );
        await queries(tx)
          .deleteBlockers()
          .where(sql`delivered_at IS NOT NULL AND finished_at < ${before}`);
      }),
  };
}
