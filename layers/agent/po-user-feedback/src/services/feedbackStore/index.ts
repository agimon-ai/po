import { PO_IDLE_FEEDBACK_REQUEST_PREFIX } from '@agimon-ai/po-core/userFeedback';
import { sql } from 'drizzle-orm';

import {
  DEFAULT_EXPIRES_MINUTES,
  MIN_EXPIRES_MINUTES,
  MAX_EXPIRES_MINUTES,
  FEEDBACK_RETENTION_MS,
} from '../../constants/feedback';
import { FeedbackInputError } from '../../dataTypes/feedbackErrors';
import type { FeedbackParams } from '../../schemas/questionnaire';
import { assertQuestions, completeAnswers, decodeQuestions, encodeQuestions } from './input';
import { queries } from './queries';
import type { FeedbackRecord, FeedbackStore, FeedbackStoreOptions } from './type';

type Database = NonNullable<FeedbackStoreOptions['database']>;
type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0];
type Row = {
  id: string;
  session_id: string;
  tool_call_id: string;
  questions_json: string;
  state: FeedbackRecord['state'];
  revision: number;
  created_at: number;
  expires_at: number;
  finished_at: number | null;
  result_json: string | null;
  delivered_at: number | null;
};

function read(row: Row): FeedbackRecord {
  return {
    id: row.id,
    sessionId: row.session_id,
    toolCallId: row.tool_call_id,
    ...decodeQuestions(row.questions_json),
    state: row.state,
    revision: row.revision,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    ...(row.finished_at === null ? {} : { finishedAt: row.finished_at }),
    ...(row.result_json === null ? {} : { result: JSON.parse(row.result_json) }),
    ...(row.delivered_at === null ? {} : { deliveredAt: row.delivered_at }),
  };
}

/** Every operation expires overdue rows in the same transaction as its read or write. */
export async function createFeedbackStore(options: FeedbackStoreOptions): Promise<FeedbackStore> {
  const now = options.now ?? Date.now;
  const id = options.id ?? (() => crypto.randomUUID());
  const db = options.database;
  let closed = false;
  const expire = (tx: Transaction, clock: number) =>
    queries(tx)
      .updateRecords({ state: 'expired', revision: sql`revision + 1`, finished_at: clock })
      .where(sql`state = 'pending' AND expires_at <= ${clock}`);
  const transaction = async <T>(work: (tx: Transaction, clock: number) => Promise<T>): Promise<T> => {
    if (closed) throw new Error('Feedback store is closed.');
    const result = await db.transaction(async (tx) => {
      const clock = now();
      await expire(tx, clock);
      try {
        return { ok: true as const, value: await work(tx, clock) };
      } catch (error) {
        // Refused input must not roll back expiry of other questions in this transaction.
        if (error instanceof FeedbackInputError) return { ok: false as const, error };
        throw error;
      }
    });
    if (!result.ok) throw result.error;
    return result.value;
  };
  await db.transaction(async (tx) => expire(tx, now()));
  const add = async (tx: Transaction, clock: number, sessionId: string, toolCallId: string, params: FeedbackParams) => {
    const minutes = Math.max(
      MIN_EXPIRES_MINUTES,
      Math.min(MAX_EXPIRES_MINUTES, params.expiresInMinutes ?? DEFAULT_EXPIRES_MINUTES),
    );
    if (params.escalation && params.escalation.expiresAt <= clock)
      throw new FeedbackInputError({ message: 'Feedback escalation has expired.' });
    const recordId = id();
    await queries(tx).insertRecords({
      id: recordId,
      session_id: sessionId,
      tool_call_id: toolCallId,
      questions_json: encodeQuestions(params),
      state: 'pending',
      revision: 1,
      created_at: clock,
      expires_at: params.escalation?.expiresAt ?? clock + minutes * 60_000,
    });
    return read(
      (await queries(tx)
        .selectRecords(sql`id = ${recordId}`, undefined)
        .then((rows) => rows[0]))!,
    );
  };
  const withdrawIdle = async (tx: Transaction, clock: number, sessionId: string, exceptId: string | null) => {
    return queries(tx)
      .updateRecords({ state: 'withdrawn', revision: sql`revision + 1`, finished_at: clock, delivered_at: clock })
      .where(
        sql`session_id = ${sessionId} AND state = 'pending' AND id IS DISTINCT FROM ${exceptId} AND substr(tool_call_id, 1, length(${PO_IDLE_FEEDBACK_REQUEST_PREFIX})) = ${PO_IDLE_FEEDBACK_REQUEST_PREFIX}`,
      )
      .returning()
      .then((rows) => rows.length);
  };
  return {
    insert: (sessionId, toolCallId, params, insertOptions) =>
      transaction(async (tx, clock) => {
        assertQuestions(params);
        const record = await add(tx, clock, sessionId, toolCallId, params);
        // Superseded like a manual withdrawal: delivered at once, so no outcome reaches the agent.
        if (insertOptions?.replaceIdle) await withdrawIdle(tx, clock, sessionId, record.id);
        return record;
      }),
    insertIfNoPending: (sessionId, toolCallId, params) =>
      transaction(async (tx, clock) => {
        assertQuestions(params);
        if (
          await queries(tx)
            .selectRecordsId()
            .where(sql`session_id = ${sessionId} AND state = 'pending'`)
            .limit(1)
            .then((rows) => rows[0])
        )
          return undefined;
        return add(tx, clock, sessionId, toolCallId, params);
      }),
    withdrawIdle: (sessionId) => transaction((tx, clock) => withdrawIdle(tx, clock, sessionId, null)),
    get: (recordId) =>
      transaction(async (tx) => {
        const row = await queries(tx)
          .selectRecords(sql`id = ${recordId}`, undefined)
          .then((rows) => rows[0]);
        return row === undefined ? undefined : read(row);
      }),
    list: (sessionId) =>
      transaction(async (tx) =>
        (
          await queries(tx).selectRecords(
            sessionId === undefined ? undefined : sql`session_id=${sessionId}`,
            sql`position`,
          )
        ).map(read),
      ),
    pending: (sessionId, page) =>
      transaction(async (tx) =>
        (
          await queries(tx)
            .selectRecords(
              sql`state = 'pending'${sessionId === undefined ? sql`` : sql` AND session_id=${sessionId}`}`,
              sql`position`,
            )
            .limit(page?.limit ?? Number.MAX_SAFE_INTEGER)
            .offset(page?.offset ?? 0)
        ).map(read),
      ),
    owed: (sessionId) =>
      transaction(async (tx) =>
        (
          await queries(tx).selectRecords(
            sql`session_id = ${sessionId} AND state IN ('answered','declined','expired') AND delivered_at IS NULL`,
            sql`position`,
          )
        ).map(read),
      ),
    active: () =>
      transaction((tx) =>
        queries(tx).rows<{ id: string; sessionId: string; revision: number; deadline: number | null }>(
          sql`SELECT id, session_id AS "sessionId", revision, CASE WHEN state = 'pending' THEN expires_at END AS deadline FROM ${queries(tx).tables.records} WHERE delivered_at IS NULL ORDER BY position`,
        ),
      ),
    transition: (sessionId, recordId, state, revision, answers) =>
      transaction(async (tx, clock) => {
        const row = await queries(tx)
          .selectRecords(sql`id = ${recordId}`, undefined)
          .then((rows) => rows[0]);
        if (
          !row ||
          row.session_id !== sessionId ||
          row.state !== 'pending' ||
          (state !== 'withdrawn' && revision === undefined) ||
          (revision !== undefined && row.revision !== revision)
        )
          return undefined;
        let result: FeedbackRecord['result'];
        if (state === 'answered') {
          result = completeAnswers(read(row).questions, answers);
        }
        const next = await queries(tx)
          .updateRecords({
            state: state,
            revision: sql`revision + 1`,
            finished_at: clock,
            result_json: result === undefined ? null : JSON.stringify(result),
            delivered_at: state === 'withdrawn' ? clock : null,
          })
          .where(
            sql`id = ${recordId} AND session_id = ${sessionId} AND state = 'pending' AND revision = ${row.revision} AND expires_at > ${clock}`,
          )
          .returning()
          .then((rows) => rows[0]);
        return next === undefined ? undefined : read(next);
      }),
    delivered: (recordId) =>
      transaction(async (tx, clock) => {
        await queries(tx)
          .updateRecords({ delivered_at: clock, revision: sql`revision + 1` })
          .where(sql`id = ${recordId} AND state IN ('answered','declined','expired') AND delivered_at IS NULL`);
      }),
    cleanup: () =>
      transaction(async (tx, clock) => {
        await queries(tx)
          .deleteRecords()
          .where(
            sql`state != 'pending' AND delivered_at IS NOT NULL AND finished_at < ${clock - FEEDBACK_RETENTION_MS}`,
          );
      }),
    close: async () => {
      closed = true;
    },
  };
}
