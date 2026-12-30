import type { PoPosition, PoPositionBlocker, PoPositionsService } from '@agimon-ai/po-core/hubChannel';
import type { ScopedPoDbNamespace, ScopedPoDbTransaction } from '@agimon-ai/po-db';
import { and, desc, eq, gte, isNull, ne } from 'drizzle-orm';

import { ObjectiveBookError } from '../../dataTypes/objectiveBookErrors';
import type { ImprovementAnswer, ImprovementRequestInput, ObjectiveReviewInput } from '../../schemas/objectiveReviews';
import { objectivePeriod, type ObjectivePeriod } from '../objectivePeriod';
import { store } from '../storage';
import { changeOutcome, type ChangeOutcome } from './comparison';
import { bookStatus } from './numbers';
import { keyText, listObjectives, readObjective } from './rows';
import { reviewRules } from './rules';
import { placedBelow, teamBelow } from './team';
import type { BookCaller, BookObjective, ObjectiveChange, ObjectiveKey } from './type';

/** A computer that was off this long closes only the newest days. */
const MAX_CLOSED_DAYS = 31;
const MAX_ROWS = 100;

/** A weekly, monthly or one-time objective whose period closed and which nobody reviewed yet. */
export interface ClosedPeriod {
  readonly key: ObjectiveKey;
  readonly revision: number;
  readonly period: ObjectivePeriod;
  readonly target: number;
  readonly unit: string;
  /** Absent when nothing proven was recorded. That is unknown, not zero. */
  readonly value?: number;
  readonly met: boolean;
}

export interface ReviewTask {
  readonly positionId: string;
  readonly tenure: number;
  readonly day: string;
  readonly timeZone: string;
  readonly opensAt: number;
  readonly closesAt: number;
  readonly done: boolean;
  readonly periods: readonly ClosedPeriod[];
}

export interface PeriodReview extends ClosedPeriod {
  readonly next: 'keep' | 'target' | 'method';
  readonly note: string;
  readonly decisionId?: string;
}

type MeasurementDetail = {
  readonly key: ObjectiveKey;
  readonly disposition: 'measured' | 'measurement_unavailable' | 'blocked';
};

/** Waking for a review never counts as doing it. Only a saved answer makes a day reviewed. */
export interface DailyReview {
  readonly positionId: string;
  readonly day: string;
  readonly outcome: 'reviewed' | 'missed';
  readonly tenure?: number;
  readonly recordedAt: number;
  readonly measurementDisposition: MeasurementDetail['disposition'] | 'missed' | 'not_applicable' | 'unknown';
  readonly measurements: readonly MeasurementDetail[];
  readonly lessonId?: string;
  readonly noChange?: string;
  readonly missed?: 'vacant' | 'not-finished';
  readonly periods: readonly PeriodReview[];
}

export interface ObjectiveLesson {
  readonly lessonId: string;
  readonly positionId: string;
  readonly tenure: number;
  readonly objective?: ObjectiveKey;
  readonly text: string;
  readonly evidence: readonly string[];
  readonly createdAt: number;
}

export interface ImprovementRequest {
  readonly requestId: string;
  readonly positionId: string;
  readonly tenure: number;
  readonly request: string;
  readonly lessons: readonly string[];
  readonly createdAt: number;
  readonly answer?: Omit<ImprovementAnswer, 'requestId'> & { readonly at: number };
}

export interface ObjectiveReviews {
  /** Today's review of one position. Undefined when it has nothing to review or the owner turned reviews off. */
  today(position: PoPosition): Promise<ReviewTask | undefined>;
  finish(
    caller: BookCaller,
    input: ObjectiveReviewInput,
    blockers?: readonly PoPositionBlocker[],
  ): Promise<DailyReview>;
  /** Newest first. Check who may see this position before you pass it on. */
  days(positionId: string): Promise<readonly DailyReview[]>;
  lessons(positionIds: readonly string[]): Promise<readonly ObjectiveLesson[]>;
  request(caller: BookCaller, input: ImprovementRequestInput): Promise<ImprovementRequest>;
  /** Requests that wait for the owner. */
  requests(): Promise<readonly ImprovementRequest[]>;
  /** The caller must already have proved that the host owner answered. It changes nothing else. */
  answer(input: ImprovementAnswer): Promise<ImprovementRequest>;
  outcome(key: ObjectiveKey, revision?: number): Promise<ChangeOutcome>;
  /** The newest change of every objective that was changed at least once. */
  outcomes(): Promise<readonly ChangeOutcome[]>;
  /** Records every finished day nobody reviewed as missed. Returns when the next day ends. */
  closeDays(stopped?: () => boolean): Promise<number | undefined>;
  /** Fires when a review opens, is saved or is closed. */
  onChanged(listener: () => void): () => void;
}

export interface ReviewsOptions {
  readonly connection: ScopedPoDbNamespace;
  readonly positions: () => PoPositionsService;
  readonly now: () => number;
  readonly newId: () => string;
  readonly holder: (caller: BookCaller) => PoPosition;
}

interface ReviewRow {
  position_id: string;
  review_day: string;
  outcome: DailyReview['outcome'];
  tenure: number | null;
  measurement_disposition: DailyReview['measurementDisposition'];
  detail_json: string;
  recorded_at: number;
}
type ReviewDetail = Pick<DailyReview, 'lessonId' | 'noChange' | 'missed' | 'periods'> & {
  readonly measurements?: readonly MeasurementDetail[];
  readonly answer?: string;
};

interface LessonRow {
  lesson_id: string;
  position_id: string;
  tenure: number;
  owner_type: ObjectiveKey['ownerType'] | null;
  owner_id: string | null;
  objective_id: string | null;
  lesson: string;
  evidence_json: string;
  created_at: number;
}
/** An improvement request is a lesson built from other lessons, so both share one table. */
type LessonBody =
  | { readonly kind: 'lesson'; readonly evidence: readonly string[] }
  | { readonly kind: 'request'; readonly lessons: readonly string[]; readonly answer?: ImprovementRequest['answer'] };

const bodyOf = (row: LessonRow) => JSON.parse(row.evidence_json) as LessonBody;

function toReview(row: ReviewRow): DailyReview {
  const { answer: _answer, ...detail } = JSON.parse(row.detail_json) as ReviewDetail;
  return {
    positionId: row.position_id,
    day: row.review_day,
    outcome: row.outcome,
    measurementDisposition: row.measurement_disposition,
    measurements: detail.measurements ?? [],
    ...(row.tenure === null ? {} : { tenure: Number(row.tenure) }),
    recordedAt: Number(row.recorded_at),
    ...detail,
  };
}

const toLesson = (row: LessonRow, evidence: readonly string[]): ObjectiveLesson => ({
  lessonId: row.lesson_id,
  positionId: row.position_id,
  tenure: Number(row.tenure),
  ...(row.owner_type === null
    ? {}
    : { objective: { ownerType: row.owner_type, ownerId: row.owner_id!, objectiveId: row.objective_id! } }),
  text: row.lesson,
  evidence,
  createdAt: Number(row.created_at),
});

const toRequest = (row: LessonRow, body: Extract<LessonBody, { kind: 'request' }>): ImprovementRequest => ({
  requestId: row.lesson_id,
  positionId: row.position_id,
  tenure: Number(row.tenure),
  request: row.lesson,
  lessons: body.lessons,
  createdAt: Number(row.created_at),
  ...(body.answer === undefined ? {} : { answer: body.answer }),
});

function localDay(at: number, timeZone: string): ObjectivePeriod & { readonly day: string } {
  const period = objectivePeriod({ window: { period: 'daily', timeZone } }, at);
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(period.start);
  const read = (type: string) => parts.find((part) => part.type === type)!.value;
  return { ...period, day: [read('year'), read('month'), read('day')].join('-') };
}

/** The objectives a position answers for itself. The top position also answers for the organization. */
export function ownsObjective(
  chart: Pick<PoPositionsService, 'route'>,
  position: Pick<PoPosition, 'id' | 'role' | 'workspaceId'>,
  { ownerType, ownerId }: ObjectiveKey,
): boolean {
  if (ownerType === 'position') return ownerId === position.id;
  if (ownerType === 'workspace') return position.role === 'lead' && position.workspaceId === ownerId;
  const route = chart.route(position.id);
  // An empty position above is still above, so losing a director promotes nobody.
  const above = [...route.steps, ...route.skipped].some(({ positionId }) => positionId !== undefined);
  return !above && route.steps.length === 0 && route.endedBy === 'top';
}

export function createReviews(options: ReviewsOptions): ObjectiveReviews {
  const { connection, now, newId, holder, positions } = options;
  const listeners = new Set<() => void>();
  const tell = () => {
    for (const listener of listeners) listener();
  };
  let openReviews: string | undefined;

  /** Whether a position has a daily review, in which time zone, and since when. */
  const duty = async (db: ScopedPoDbTransaction, position: PoPosition) => {
    const rules = await reviewRules(db, position);
    if (!rules.on) return undefined;
    const all = await listObjectives(db);
    const own = all.filter(({ key }) => ownsObjective(positions(), position, key));
    const below = placedBelow(positions(), position.id);
    const team = all.filter(({ key }) => key.ownerType === 'position' && below.has(key.ownerId));
    const reviewed = [...own, ...team];
    if (reviewed.length === 0) return undefined;
    const created = new Map(
      (await store(db).list('objectives')).map((row) => [
        keyText({ ownerType: row.owner_type, ownerId: row.owner_id, objectiveId: row.objective_id }),
        Number(row.created_at),
      ]),
    );
    const createdAt = ({ key }: BookObjective) => created.get(keyText(key))!;
    return {
      own,
      createdAt,
      timeZone: rules.timeZone ?? reviewed.find(({ window }) => window !== undefined)?.window?.timeZone ?? 'UTC',
      since: Math.max(rules.since, position.createdAt ?? 0, Math.min(...reviewed.map(createdAt))),
    };
  };

  const readDay = (db: ScopedPoDbTransaction, positionId: string, day: string) =>
    store(db).first('daily_reviews', (t) => ({ where: and(eq(t.position_id, positionId), eq(t.review_day, day)) }));

  const closedPeriods = async (
    db: ScopedPoDbTransaction,
    positionId: string,
    { own, createdAt }: NonNullable<Awaited<ReturnType<typeof duty>>>,
    at: number,
  ): Promise<readonly ClosedPeriod[]> => {
    const found: ClosedPeriod[] = [];
    for (const objective of own) {
      // The day itself reviews a daily objective.
      if (objective.window?.period === 'daily') continue;
      const current = objectivePeriod(objective, at);
      const period = objective.window === undefined ? current : objectivePeriod(objective, current.start - 1);
      if (period.end > at || createdAt(objective) >= period.end) continue;
      const later = await store(db).list('daily_reviews', (t) => ({
        where: and(eq(t.position_id, positionId), eq(t.outcome, 'reviewed'), gte(t.recorded_at, period.end)),
      }));
      const name = keyText(objective.key);
      if (
        later
          .flatMap((row) => toReview(row).periods)
          .some((entry) => keyText(entry.key) === name && entry.period.start === period.start)
      )
        continue;
      const { value, met } = await bookStatus(db, objective, period.end - 1);
      found.push({
        key: objective.key,
        revision: objective.revision,
        period,
        target: objective.target,
        unit: objective.unit,
        ...(value === undefined ? {} : { value }),
        met,
      });
    }
    return found;
  };

  const taskOf = async (db: ScopedPoDbTransaction, position: PoPosition): Promise<ReviewTask | undefined> => {
    const found = await duty(db, position);
    if (!found) return undefined;
    const at = now();
    const { day, start, end } = localDay(at, found.timeZone);
    const row = await readDay(db, position.id, day);
    return {
      positionId: position.id,
      tenure: position.tenure,
      day,
      timeZone: found.timeZone,
      opensAt: start,
      closesAt: end,
      done: row !== undefined,
      periods: row === undefined ? await closedPeriods(db, position.id, found, at) : [],
    };
  };

  /** A new target or method is only ever a proposal. It must be this position's own, about this objective. */
  const checkProposal = async (
    db: ScopedPoDbTransaction,
    position: PoPosition,
    closed: ClosedPeriod,
    next: 'target' | 'method',
    decisionId: string | undefined,
  ) => {
    const row =
      decisionId === undefined
        ? undefined
        : await store(db).first('decisions', (t) => ({
            where: and(
              eq(t.decision_id, decisionId),
              eq(t.author_position_id, position.id),
              gte(t.asked_at, closed.period.end),
              ne(t.state, 'cancelled'),
            ),
          }));
    const change = row && (JSON.parse(row.change_json) as ObjectiveChange);
    const before = row && (JSON.parse(row.basis_json) as { before?: BookObjective }).before;
    const fits =
      change?.kind === 'change' &&
      before !== undefined &&
      keyText(change.key) === keyText(closed.key) &&
      (next === 'method' || change.draft.target !== before.target);
    if (!fits)
      throw new ObjectiveBookError({
        fault: 'invalid',
        detail:
          'A new target or method for ' +
          closed.key.objectiveId +
          ' needs your own proposal. Call objectives.propose first.',
      });
  };

  const reviewPeriods = async (
    db: ScopedPoDbTransaction,
    position: PoPosition,
    closed: readonly ClosedPeriod[],
    answers: NonNullable<ObjectiveReviewInput['periods']>,
  ): Promise<readonly PeriodReview[]> => {
    const name = (key: ObjectiveKey, start: number) => keyText(key) + ':' + String(start);
    const given = new Map(answers.map((answer) => [name(answer.key, answer.periodStart), answer]));
    const complete =
      given.size === answers.length &&
      given.size === closed.length &&
      closed.every(({ key, period }) => given.has(name(key, period.start)));
    if (!complete)
      throw new ObjectiveBookError({
        fault: 'invalid',
        detail: 'Review each closed period in objectives.review() once, and no other.',
      });
    const saved: PeriodReview[] = [];
    for (const entry of closed) {
      const { next, note, decisionId } = given.get(name(entry.key, entry.period.start))!;
      if (next !== 'keep') await checkProposal(db, position, entry, next, decisionId);
      saved.push({ ...entry, next, note, ...(next === 'keep' || decisionId === undefined ? {} : { decisionId }) });
    }
    return saved;
  };

  const insertLesson = (
    db: ScopedPoDbTransaction,
    position: PoPosition,
    lesson: { id: string; text: string; objective?: ObjectiveKey; body: LessonBody },
  ) =>
    store(db).insert('lessons', {
      lesson_id: lesson.id,
      position_id: position.id,
      tenure: position.tenure,
      owner_type: lesson.objective?.ownerType ?? null,
      owner_id: lesson.objective?.ownerId ?? null,
      objective_id: lesson.objective?.objectiveId ?? null,
      lesson: lesson.text,
      evidence_json: JSON.stringify(lesson.body),
      created_at: now(),
    });
  const readLesson = (db: ScopedPoDbTransaction, id: string) =>
    store(db).first('lessons', (t) => ({ where: eq(t.lesson_id, id) }));
  const openRequests = async (db: ScopedPoDbTransaction) =>
    (
      await store(db).list('lessons', (t) => ({ where: isNull(t.retired_at), order: [t.created_at, t.lesson_id] }))
    ).flatMap((row) => {
      const body = bodyOf(row);
      return body.kind === 'request' ? [toRequest(row, body)] : [];
    });

  const closePosition = async (position: PoPosition, stopped: () => boolean) => {
    const found = await duty(connection, position);
    if (!found) return undefined;
    const today = localDay(now(), found.timeZone);
    const vacant = position.holderSessionId === undefined || !position.tenureOpen;
    let closed = 0;
    let past = today;
    for (let count = 0; count < MAX_CLOSED_DAYS && !stopped(); count += 1) {
      past = localDay(past.start - 1, found.timeZone);
      // A day counts only when the duty applied from its start. An older recorded day was closed before.
      if (past.start < found.since || (await readDay(connection, position.id, past.day))) break;
      const detail: ReviewDetail = { missed: vacant ? 'vacant' : 'not-finished', periods: [] };
      await store(connection).insert(
        'daily_reviews',
        {
          position_id: position.id,
          review_day: past.day,
          outcome: 'missed',
          tenure: vacant ? null : position.tenure,
          detail_json: JSON.stringify(detail),
          recorded_at: now(),
          measurement_disposition: 'missed',
        },
        true,
      );
      closed += 1;
    }
    const done = (await readDay(connection, position.id, today.day)) !== undefined;
    return { closed, endsAt: today.end, state: [position.id, position.tenure, today.day, done] };
  };

  return {
    today: (position) => taskOf(connection, position),
    async finish(caller, input, blockers = []) {
      const saved = await connection.transaction(async (tx) => {
        const position = holder(caller);
        const task = await taskOf(tx, position);
        if (!task) throw new ObjectiveBookError({ fault: 'invalid', detail: 'This position has no daily review now.' });
        if (input.day !== task.day)
          throw new ObjectiveBookError({ fault: 'changed', detail: 'That day is closed. Today is ' + task.day + '.' });
        const answer = JSON.stringify(input);
        const known = await readDay(tx, position.id, task.day);
        if (known) {
          // The reply may have been lost. The same answer again is not a second review.
          if ((JSON.parse(known.detail_json) as ReviewDetail).answer === answer) return toReview(known);
          throw new ObjectiveBookError({
            fault: 'invalid',
            detail: 'This day was already recorded as ' + known.outcome + '.',
          });
        }
        const periods = await reviewPeriods(tx, position, task.periods, input.periods ?? []);
        if ('lesson' in input && input.lesson.objective && !(await readObjective(tx, input.lesson.objective)))
          throw new ObjectiveBookError({ fault: 'invalid', detail: 'The objective of this lesson does not exist.' });
        const lessonId = 'lesson' in input ? newId() : undefined;
        if ('lesson' in input)
          await insertLesson(tx, position, {
            id: lessonId!,
            text: input.lesson.text,
            ...(input.lesson.objective === undefined ? {} : { objective: input.lesson.objective }),
            body: { kind: 'lesson', evidence: input.lesson.evidence },
          });
        const blocked = new Set(
          blockers
            .filter((item) => item.positionId === position.id)
            .flatMap((item) => item.objectives ?? (item.objective ? [item.objective] : []))
            .map(keyText),
        );
        const measurements: MeasurementDetail[] = [];
        const recordedAt = now();
        for (const objective of await listObjectives(tx)) {
          const { key } = objective;
          if (!ownsObjective(positions(), position, key)) continue;
          const status = await bookStatus(tx, objective, recordedAt);
          measurements.push({
            key,
            disposition:
              status.state === 'known' ? 'measured' : blocked.has(keyText(key)) ? 'blocked' : 'measurement_unavailable',
          });
        }
        const disposition = measurements.some((item) => item.disposition === 'measurement_unavailable')
          ? 'measurement_unavailable'
          : measurements.some((item) => item.disposition === 'blocked')
            ? 'blocked'
            : measurements.length
              ? 'measured'
              : 'not_applicable';
        const detail: ReviewDetail = {
          measurements,
          ...('lesson' in input ? { lessonId: lessonId! } : { noChange: input.noChange }),
          periods,
          answer,
        };
        await store(tx).insert('daily_reviews', {
          position_id: position.id,
          review_day: task.day,
          outcome: 'reviewed',
          tenure: position.tenure,
          detail_json: JSON.stringify(detail),
          recorded_at: recordedAt,
          measurement_disposition: disposition,
        });
        return toReview((await readDay(tx, position.id, task.day))!);
      });
      tell();
      return saved;
    },
    async days(positionId) {
      const rows = await store(connection).list('daily_reviews', (t) => ({
        where: eq(t.position_id, positionId),
        order: [desc(t.review_day)],
        limit: MAX_ROWS,
      }));
      return rows.map(toReview);
    },
    async lessons(positionIds) {
      const found: ObjectiveLesson[] = [];
      for (const positionId of positionIds) {
        const rows = await store(connection).list('lessons', (t) => ({
          where: and(eq(t.position_id, positionId), isNull(t.retired_at)),
          order: [desc(t.created_at)],
          limit: MAX_ROWS,
        }));
        for (const row of rows) {
          const body = bodyOf(row);
          if (body.kind === 'lesson') found.push(toLesson(row, body.evidence));
        }
      }
      return found.toSorted((a, b) => b.createdAt - a.createdAt).slice(0, MAX_ROWS);
    },
    async request(caller, input) {
      const saved = await connection.transaction(async (tx) => {
        const position = holder(caller);
        const below = teamBelow(positions(), position.id);
        if (below.size === 0)
          throw new ObjectiveBookError({
            fault: 'not-allowed',
            detail: 'Only a position with a team files improvement requests.',
          });
        const lessons = [...new Set(input.lessons)].sort();
        if (lessons.length < 2)
          throw new ObjectiveBookError({ fault: 'invalid', detail: 'A repeated lesson needs at least two lessons.' });
        for (const id of lessons) {
          const row = await readLesson(tx, id);
          const visible = row && (row.position_id === position.id || below.has(row.position_id));
          if (!visible || bodyOf(row).kind !== 'lesson')
            throw new ObjectiveBookError({
              fault: 'invalid',
              detail: 'Lesson ' + id + ' does not exist in your team.',
            });
        }
        for (const open of await openRequests(tx)) {
          if (JSON.stringify(open.lessons) === JSON.stringify(lessons)) return open;
          if (open.lessons.some((id) => lessons.includes(id)))
            throw new ObjectiveBookError({
              fault: 'invalid',
              detail: 'Request ' + open.requestId + ' already waits for one of these lessons.',
            });
        }
        const id = newId();
        await insertLesson(tx, position, { id, text: input.request, body: { kind: 'request', lessons } });
        return (await openRequests(tx)).find(({ requestId }) => requestId === id)!;
      });
      tell();
      return saved;
    },
    requests: () => openRequests(connection),
    async answer({ requestId, answer, note }) {
      const saved = await connection.transaction(async (tx) => {
        const row = await readLesson(tx, requestId);
        const body = row && bodyOf(row);
        if (body?.kind !== 'request')
          throw new ObjectiveBookError({ fault: 'invalid', detail: 'This request does not exist.' });
        if (body.answer !== undefined) return toRequest(row!, body);
        const at = now();
        const next = { ...body, answer: { answer, note, at } };
        await store(tx).update('lessons', { evidence_json: JSON.stringify(next), retired_at: at }, (t) =>
          eq(t.lesson_id, requestId),
        );
        return toRequest(row!, next);
      });
      tell();
      return saved;
    },
    outcome: (key, revision) => changeOutcome(connection, key, revision, now()),
    async outcomes() {
      const found: ChangeOutcome[] = [];
      for (const { key, revision } of await listObjectives(connection))
        if (revision > 1) found.push(await changeOutcome(connection, key, revision, now()));
      return found;
    },
    async closeDays(stopped = () => false) {
      const states: unknown[] = [];
      let next: number | undefined;
      let closed = 0;
      for (const position of positions().list()) {
        if (stopped()) return undefined;
        const result = await closePosition(position, stopped);
        if (!result) continue;
        closed += result.closed;
        next = Math.min(next ?? result.endsAt, result.endsAt);
        states.push(result.state);
      }
      const state = JSON.stringify(states);
      if (closed > 0 || state !== openReviews) {
        openReviews = state;
        tell();
      }
      return next;
    },
    onChanged(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
