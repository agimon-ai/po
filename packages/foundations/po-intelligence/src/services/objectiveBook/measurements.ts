import type { PoMeasurement, PoMeasurementMetric, PoMeasurementSource } from '@agimon-ai/po-core/hubChannel';
import type { ScopedPoDbNamespace, ScopedPoDbTransaction } from '@agimon-ai/po-db';
import { and, eq, isNull, like, sql } from 'drizzle-orm';
import { Check } from 'typebox/value';

import { ObjectiveBookError } from '../../dataTypes/objectiveBookErrors';
import { ObjectiveRulesSchema } from '../../schemas/objectiveRules';
import { type ObjectivePeriod, objectivePeriod } from '../objectivePeriod';
import { store, matches } from '../storage';
import type { ClaimFacts } from './checkedClaim';
import { keyText, readObjective, rootOf, toReading } from './rows';
import { readRules, type RuleScope } from './rules';
import type { BookObjective, ObjectiveKey, ObjectiveReadingInput } from './type';

export interface SharedMetric {
  readonly key: ObjectiveKey;
  readonly sourceId: string;
  readonly metricId: string;
}

export interface OfferedMetric extends PoMeasurementMetric {
  readonly sourceId: string;
  readonly sourceTitle: string;
}

const METRIC = 'metric:';
/** Sums of decimals are never exact. */
const SAME = 1e-9;

export const metricSource = ({ sourceId, metricId }: Pick<SharedMetric, 'sourceId' | 'metricId'>): string =>
  METRIC + JSON.stringify([sourceId, metricId]);
export const isMetric = (sourceId: string): boolean => sourceId.startsWith(METRIC);

/** The one number the owner shares with this exact objective now. */
export async function sharedMetric(db: ScopedPoDbTransaction, key: ObjectiveKey): Promise<SharedMetric | undefined> {
  const { rules } = await readRules(db, { scopeType: key.ownerType, scopeId: key.ownerId });
  const found = rules.metrics?.find(({ objectiveId }) => objectiveId === key.objectiveId);
  return found && { key, sourceId: found.sourceId, metricId: found.metricId };
}

export interface ObjectiveMeasurements {
  /** Every number the owner shares now. */
  shared(): Promise<readonly SharedMetric[]>;
  isShared(metric: SharedMetric): Promise<boolean>;
  /** What installed sources offer. Reading this shows no number. */
  offered(): readonly OfferedMetric[];
  /** Checks sharing again as it saves. Returns false when nothing changed. */
  save(metric: SharedMetric, period: ObjectivePeriod, measured: PoMeasurement & { state: 'known' }): Promise<boolean>;
  /** Keeps why a number is missing apart from nobody having reported one. */
  setReadable(key: ObjectiveKey, readable: boolean): void;
  isUnreadable(key: ObjectiveKey): boolean;
}

interface MeasurementsOptions {
  readonly connection: ScopedPoDbNamespace;
  readonly sources: () => Iterable<PoMeasurementSource>;
  readonly newId: () => string;
  readonly insert: (
    tx: ScopedPoDbTransaction,
    input: ObjectiveReadingInput,
    facts: ClaimFacts & { period: ObjectivePeriod },
  ) => Promise<unknown>;
  readonly changed: () => void;
}

export function createMeasurements(options: MeasurementsOptions) {
  const { connection } = options;
  const unreadable = new Set<string>();
  const metricOf = ({ sourceId, metricId }: Pick<SharedMetric, 'sourceId' | 'metricId'>) =>
    [...options.sources()].find(({ id }) => id === sourceId)?.metrics.find(({ id }) => id === metricId);

  const checkFit = (objective: BookObjective, metric: Pick<SharedMetric, 'sourceId' | 'metricId'>) => {
    if (objective.numberSource === 'children')
      throw new ObjectiveBookError({ fault: 'invalid', detail: 'Its number comes from its children.' });
    if (objective.kind === 'count' && objective.window === undefined)
      throw new ObjectiveBookError({
        fault: 'invalid',
        detail: 'A source counts per day, week or month. Use a level for a deadline.',
      });
    const offered = metricOf(metric);
    // A source that names no unit checks the unit of every read itself.
    const otherUnit = offered?.unit !== undefined && offered.unit !== objective.unit;
    if (offered && (otherUnit || offered.kind !== objective.kind))
      throw new ObjectiveBookError({
        fault: 'invalid',
        detail:
          'The source supplies a ' +
          offered.kind +
          (offered.unit === undefined ? '' : ' in ' + offered.unit) +
          ', which is not what it measures.',
      });
  };

  const saveCount = async (
    tx: ScopedPoDbTransaction,
    metric: SharedMetric,
    period: ObjectivePeriod,
    objective: BookObjective,
    measured: PoMeasurement & { state: 'known' },
  ) => {
    const source = metricSource(metric);
    const rows = await store(tx).list('readings', (t) => ({
      where: and(eq(t.source_id, source), eq(t.period_start, period.start), isNull(t.replaced_by)),
    }));
    const root = keyText(await rootOf(tx, metric.key));
    const mine: number[] = [];
    for (const row of rows) {
      const { key, amount } = toReading(row);
      if (keyText(key) === keyText(metric.key)) mine.push(amount);
      else if (keyText(await rootOf(tx, key)) === root) throw new ObjectiveBookError({ fault: 'evidence-used' });
    }
    // Only the difference is saved, so each part keeps the time and the parent it arrived under.
    const change = measured.amount - mine.reduce((sum, amount) => sum + amount, 0);
    if (mine.length > 0 && Math.abs(change) <= SAME * Math.max(1, Math.abs(measured.amount))) return false;
    await options.insert(
      tx,
      {
        readingId: options.newId(),
        key: metric.key,
        expectedRevision: objective.revision,
        amount: change,
        evidenceKey: source + ':' + String(period.start) + ':' + options.newId(),
      },
      { proof: measured.proof, sourceId: source, period },
    );
    return true;
  };

  const saveLevel = async (
    tx: ScopedPoDbTransaction,
    metric: SharedMetric,
    period: ObjectivePeriod,
    objective: BookObjective,
    measured: PoMeasurement & { state: 'known' },
  ) => {
    const source = metricSource(metric);
    const evidenceKey = source + ':' + keyText(metric.key) + ':' + measured.reference;
    const row = await store(tx).first('readings', (t) => ({
      where: and(eq(t.evidence_key, evidenceKey), isNull(t.replaced_by), matches(t, metric.key)),
    }));
    const known = row && toReading(row);
    // A source that keeps one name across periods still has the value of each period recorded once.
    const same = known?.period.start === period.start ? known : undefined;
    if (same?.amount === measured.amount) return false;
    await options.insert(
      tx,
      {
        readingId: options.newId(),
        key: metric.key,
        expectedRevision: objective.revision,
        amount: measured.amount,
        evidenceKey: known && !same ? evidenceKey + ':' + String(period.start) : evidenceKey,
        ...(same === undefined ? {} : { corrects: same.readingId }),
      },
      { proof: measured.proof, sourceId: source, period },
    );
    return true;
  };

  const isShared = async (db: ScopedPoDbTransaction, metric: SharedMetric) => {
    const now = await sharedMetric(db, metric.key);
    return now !== undefined && metricSource(now) === metricSource(metric);
  };

  const service: ObjectiveMeasurements = {
    async shared() {
      const rows = await store(connection).list('rules', (t) => ({
        where: and(
          like(t.rules_json, '%"metrics"%'),
          eq(
            t.revision,
            sql`(select max(n.revision) from ${t} n where n.scope_type=${t.scope_type} and n.scope_id=${t.scope_id})`,
          ),
        ),
        order: [t.scope_type, t.scope_id],
      }));
      return rows.flatMap((row) => {
        const rules: unknown = JSON.parse(row.rules_json);
        if (!Check(ObjectiveRulesSchema, rules)) return [];
        return (rules.metrics ?? []).map(({ objectiveId, sourceId, metricId }) => ({
          key: { ownerType: row.scope_type, ownerId: row.scope_id, objectiveId },
          sourceId,
          metricId,
        }));
      });
    },
    isShared: (metric) => isShared(connection, metric),
    offered: () =>
      [...options.sources()].flatMap((source) =>
        source.metrics.map((metric) => ({ ...metric, sourceId: source.id, sourceTitle: source.title })),
      ),
    async save(metric, period, measured) {
      const saved = await connection.transaction(async (tx) => {
        // The owner may stop sharing while a source is being read.
        if (!(await isShared(tx, metric))) throw new ObjectiveBookError({ fault: 'not-shared' });
        const { rules } = await readRules(tx, { scopeType: 'organization', scopeId: 'org' });
        if (rules.paused) throw new ObjectiveBookError({ fault: 'paused' });
        const objective = await readObjective(tx, metric.key);
        if (!objective) throw new ObjectiveBookError({ fault: 'missing' });
        checkFit(objective, metric);
        if (objectivePeriod(objective, period.start).start !== period.start)
          throw new ObjectiveBookError({ fault: 'changed' });
        return (objective.kind === 'count' ? saveCount : saveLevel)(tx, metric, period, objective, measured);
      });
      if (saved) options.changed();
      return saved;
    },
    isUnreadable: (key) => unreadable.has(keyText(key)),
    setReadable(key, readable) {
      const id = keyText(key);
      if (unreadable.has(id) !== readable) return;
      if (readable) unreadable.delete(id);
      else unreadable.add(id);
      options.changed();
    },
  };
  return {
    service,
    isUnreadable: (id: string) => unreadable.has(id),
    /** Runs after every change of a setup, so rules and the objectives they feed can be saved together. */
    async check(tx: ScopedPoDbTransaction, scopes: readonly RuleScope[]) {
      for (const scope of scopes)
        for (const metric of (await readRules(tx, scope)).rules.metrics ?? []) {
          const key = { ownerType: scope.scopeType, ownerId: scope.scopeId, objectiveId: metric.objectiveId };
          const objective = await readObjective(tx, key);
          if (!objective || objective.retired)
            throw new ObjectiveBookError({
              fault: 'missing',
              detail: 'Number shared with: ' + metric.objectiveId + '.',
            });
          checkFit(objective, metric);
        }
    },
  };
}
