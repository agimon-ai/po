import type { ScopedPoDbTransaction } from '@agimon-ai/po-db';
import { and, gte, isNull } from 'drizzle-orm';

import { objectivePeriod, type ObjectivePeriod } from '../objectivePeriod';
import { store, matches, childRevisions } from '../storage';
import { isMetric, metricSource, sharedMetric } from './measurements';
import { keyText, toObjective, toReading } from './rows';
import type { BookObjective, ObjectiveBookStatus, ObjectiveKey, ObjectiveMovement, ObjectiveReading } from './type';

const HISTORY = 8;

/** A late claim stays on record without counting. A source may report a closed period, because it measured it. */
export const counts = (reading: ObjectiveReading): boolean =>
  reading.proof === 'measured' || ((reading.proof === 'checked' || reading.proof === 'confirmed') && !reading.late);

interface OwnResults {
  readonly readings: readonly ObjectiveReading[];
  /** Periods whose number came from a source the owner no longer shares. */
  readonly hidden: ReadonlySet<number>;
}

/** Leaves out what the owner stopped sharing, and anything a source already counted in the same period. */
async function ownReadings(
  db: ScopedPoDbTransaction,
  key: ObjectiveKey,
  since: number,
  revision?: number,
): Promise<OwnResults> {
  const rows = await store(db).list('readings', (t) => ({
    where: and(matches(t, key), isNull(t.replaced_by), gte(t.period_start, since)),
    order: [t.recorded_at, t.reading_id],
  }));
  const all = rows.map(toReading);
  const hidden = new Set<number>();
  const pick = (from: readonly ObjectiveReading[]) => ({
    readings: revision === undefined ? from : from.filter((reading) => reading.revision === revision),
    hidden,
  });
  if (!all.some(({ sourceId }) => isMetric(sourceId))) return pick(all);
  const metric = await sharedMetric(db, key);
  const shared = metric && metricSource(metric);
  const measured = new Set<number>();
  for (const reading of all) if (reading.sourceId === shared && counts(reading)) measured.add(reading.period.start);
  for (const { sourceId, period } of all)
    if (isMetric(sourceId) && sourceId !== shared && !measured.has(period.start)) hidden.add(period.start);
  return pick(
    all.filter(({ sourceId, period }) =>
      isMetric(sourceId) ? sourceId === shared : !measured.has(period.start) && !hidden.has(period.start),
    ),
  );
}

/** Only counts of the same thing over the same time add up. */
export const sameMeaning = (parent: BookObjective, child: BookObjective): boolean =>
  child.kind === 'count' &&
  child.measure === parent.measure &&
  child.unit === parent.unit &&
  child.window?.period === parent.window?.period &&
  child.window?.timeZone === parent.window?.timeZone &&
  child.deadline === parent.deadline;

interface ChildResults {
  readonly readings: readonly ObjectiveReading[];
  /** Current children whose numbers add up, and those shown beside the parent only. */
  readonly added: ReadonlySet<string>;
  readonly notAdded: number;
  /** Which current child each reading came through. */
  readonly through: ReadonlyMap<string, string>;
  readonly hidden: ReadonlySet<number>;
  /** Current children, whether or not their numbers add up. */
  readonly current: readonly string[];
}

/**
 * Results that reached a parent through its children. Each stays with the parent its objective had when it was
 * recorded, so moving a child never moves its past.
 */
async function childReadings(
  db: ScopedPoDbTransaction,
  parent: BookObjective,
  since: number,
  from = 0,
  to = Number.POSITIVE_INFINITY,
  path: ReadonlySet<string> = new Set(),
): Promise<ChildResults> {
  const rows = await childRevisions(db, parent.key);
  const readings: ObjectiveReading[] = [];
  const through = new Map<string, string>();
  const added = new Set<string>();
  const shown = new Set<string>();
  const hidden = new Set<number>();
  const nextPath = new Set([...path, keyText(parent.key)]);
  for (const row of rows) {
    const child = toObjective(row);
    const id = keyText(child.key);
    if (nextPath.has(id)) continue;
    const start = Math.max(from, child.createdAt);
    const end = Math.min(to, row.next_at === null ? Number.POSITIVE_INFINITY : Number(row.next_at));
    const adds = sameMeaning(parent, child);
    if (row.next_at === null && !child.retired) (adds ? added : shown).add(id);
    if (!adds) continue;
    const found =
      child.numberSource === 'own'
        ? await ownReadings(db, child.key, since, child.revision)
        : await childReadings(db, child, since, start, end, nextPath);
    for (const period of found.hidden) hidden.add(period);
    for (const reading of found.readings) {
      // A child's own readings are pinned to this exact revision. Only a nested walk needs the time bounds.
      if (child.numberSource === 'own' && (reading.recordedAt < from || reading.recordedAt >= to)) continue;
      if (through.has(reading.readingId)) continue;
      through.set(reading.readingId, id);
      readings.push(reading);
    }
  }
  return { readings, added, notAdded: shown.size, through, hidden, current: [...added, ...shown] };
}

/** Undefined while nothing proven is recorded. One piece of evidence counts once. */
function valueOf(objective: BookObjective, readings: readonly ObjectiveReading[]): number | undefined {
  const proven = readings.filter(counts);
  if (proven.length === 0) return undefined;
  if (objective.kind === 'level') return proven.at(-1)!.amount;
  const evidence = new Map(proven.map((reading) => [reading.evidenceKey, reading.amount]));
  return [...evidence.values()].reduce((sum, amount) => sum + amount, objective.startValue);
}

function compare(now: number | undefined, before: number | undefined): ObjectiveMovement {
  if (now === undefined || before === undefined) return 'unknown';
  return now > before ? 'rising' : now < before ? 'falling' : 'flat';
}

/** A count is compared with the same point of the previous period, so Monday never looks like a fall from Friday. */
function movement(
  objective: BookObjective,
  readings: readonly ObjectiveReading[],
  current: ObjectivePeriod,
  previous: ObjectivePeriod | undefined,
  now: number,
): ObjectiveMovement {
  if (objective.kind === 'level') {
    const proven = readings.filter(counts);
    return compare(proven.at(-1)?.amount, proven.at(-2)?.amount);
  }
  if (previous === undefined) return 'unknown';
  const elapsed = now - current.start;
  const inPeriod = (period: ObjectivePeriod) =>
    readings.filter((reading) => reading.period.start === period.start && reading.recordedAt - period.start <= elapsed);
  return compare(valueOf(objective, inPeriod(current)), valueOf(objective, inPeriod(previous)));
}

export async function bookStatus(
  db: ScopedPoDbTransaction,
  objective: BookObjective,
  now: number,
  unreadable: (key: string) => boolean = () => false,
): Promise<ObjectiveBookStatus> {
  const period = objectivePeriod(objective, now);
  const periods = [period];
  while (objective.window !== undefined && periods.length < HISTORY)
    periods.unshift(objectivePeriod(objective, periods[0]!.start - 1));
  const since = periods[0]!.start;
  const children = objective.numberSource === 'children' ? await childReadings(db, objective, since) : undefined;
  const own = children === undefined ? await ownReadings(db, objective.key, since) : undefined;
  const readings = own?.readings ?? children!.readings.toSorted((a, b) => a.recordedAt - b.recordedAt);
  const missing =
    (own ?? children)!.hidden.has(period.start) ||
    [keyText(objective.key), ...(children?.current ?? [])].some(unreadable);
  const inPeriod = (at: ObjectivePeriod) => readings.filter((reading) => reading.period.start === at.start);
  const current = inPeriod(period);
  const value = valueOf(objective, current);
  const reporting = new Set(
    current.filter(counts).flatMap((reading) => children?.through.get(reading.readingId) ?? []),
  );
  const provenAt = current.filter(counts).map(({ recordedAt }) => recordedAt);
  return {
    objective,
    period,
    ...(provenAt.length === 0 ? {} : { lastProvenAt: Math.max(...provenAt) }),
    ...(value === undefined ? {} : { value }),
    state: value !== undefined ? 'known' : missing ? 'unavailable' : 'unknown',
    met: value !== undefined && value >= objective.target,
    movement: movement(objective, readings, period, periods.at(-2), now),
    unproven: current
      .filter((reading) => reading.proof === 'claimed' || reading.proof === 'entered')
      .reduce((sum, reading) => sum + (objective.kind === 'level' ? 1 : reading.amount), 0),
    ...(children === undefined
      ? {}
      : {
          children: {
            reporting: [...children.added].filter((id) => reporting.has(id)).length,
            total: children.added.size,
            notAdded: children.notAdded,
          },
        }),
    history: periods.map((at) => {
      const past = valueOf(objective, inPeriod(at));
      return { period: at, ...(past === undefined ? {} : { value: past }) };
    }),
  };
}
