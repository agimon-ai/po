import type { ScopedPoDbTransaction } from '@agimon-ai/po-db';
import { and, eq, isNull } from 'drizzle-orm';

import { ObjectiveBookError } from '../../dataTypes/objectiveBookErrors';
import { objectivePeriod, type ObjectivePeriod } from '../objectivePeriod';
import { store, matches } from '../storage';
import { bookStatus, counts } from './numbers';
import { readObjective, toObjective, toReading } from './rows';
import type { BookObjective, ObjectiveChange, ObjectiveDraft, ObjectiveKey } from './type';

/** Why a change proves nothing. Anything that is not a like-for-like comparison ends here. */
export type UnprovenReason =
  | 'first-version'
  | 'one-deadline'
  | 'from-children'
  | 'definition-changed'
  | 'too-early'
  | 'changed-before'
  | 'changed-again'
  | 'no-number'
  | 'source-changed';

export interface ChangeOutcome {
  readonly key: ObjectiveKey;
  /** The exact applied change: this revision against the one before it. */
  readonly revision: number;
  readonly decisionId?: string;
  readonly appliedAt: number;
  readonly verdict: 'improved' | 'same' | 'dropped' | 'unproven';
  readonly reason?: UnprovenReason;
  readonly before?: { readonly period: ObjectivePeriod; readonly value: number };
  readonly after?: { readonly period: ObjectivePeriod; readonly value: number };
  /** Prepared for a person to inspect after a drop. Nothing applies it. */
  readonly rollback?: Extract<ObjectiveChange, { kind: 'change' }>;
}

const meaning = (objective: BookObjective) =>
  JSON.stringify([
    objective.measure,
    objective.unit,
    objective.kind,
    objective.startValue,
    objective.doneCondition,
    objective.requiredEvidence,
    objective.numberSource,
    objective.window?.period,
    objective.window?.timeZone,
  ]);

async function readRevision(
  db: ScopedPoDbTransaction,
  key: ObjectiveKey,
  revision: number,
): Promise<BookObjective | undefined> {
  const row = await store(db).first('revisions', (t) => ({ where: and(matches(t, key), eq(t.revision, revision)) }));
  return row && toObjective({ ...row, retired_at: null });
}

/** Where the counted results of one period came from. */
async function sourcesIn(db: ScopedPoDbTransaction, key: ObjectiveKey, period: ObjectivePeriod): Promise<string> {
  const rows = await store(db).list('readings', (t) => ({
    where: and(matches(t, key), isNull(t.replaced_by), eq(t.period_start, period.start)),
  }));
  const sources = rows
    .map(toReading)
    .filter(counts)
    .map(({ sourceId }) => sourceId);
  return JSON.stringify([...new Set(sources)].sort());
}

const draftOf = ({
  key: _key,
  revision: _revision,
  reason: _reason,
  approvedBy: _approvedBy,
  decisionId: _decisionId,
  createdAt: _createdAt,
  retired: _retired,
  ...draft
}: BookObjective): ObjectiveDraft => draft;

/** Compares the last full period before a change with the first full period after it. Uses no model. */
export async function changeOutcome(
  db: ScopedPoDbTransaction,
  key: ObjectiveKey,
  asked: number | undefined,
  now: number,
): Promise<ChangeOutcome> {
  const current = await readObjective(db, key);
  const revision = asked ?? current?.revision;
  const changed = revision === undefined ? undefined : await readRevision(db, key, revision);
  if (!current || !changed) throw new ObjectiveBookError({ fault: 'missing' });
  const facts = {
    key,
    revision: changed.revision,
    ...(changed.decisionId === undefined ? {} : { decisionId: changed.decisionId }),
    appliedAt: changed.createdAt,
  };
  const unproven = (reason: UnprovenReason): ChangeOutcome => ({ ...facts, verdict: 'unproven', reason });

  const old = await readRevision(db, key, changed.revision - 1);
  if (!old) return unproven('first-version');
  if (meaning(old) !== meaning(changed)) return unproven('definition-changed');
  if (changed.window === undefined) return unproven('one-deadline');
  if (changed.numberSource === 'children') return unproven('from-children');

  const during = objectivePeriod(changed, changed.createdAt);
  const before = objectivePeriod(changed, during.start - 1);
  const after = objectivePeriod(changed, during.end);
  if (old.createdAt > before.start) return unproven('changed-before');
  const next = await readRevision(db, key, changed.revision + 1);
  if (next && next.createdAt < after.end) return unproven('changed-again');
  if (after.end > now) return unproven('too-early');

  const was = (await bookStatus(db, old, before.end - 1)).value;
  const is = (await bookStatus(db, changed, after.end - 1)).value;
  if (was === undefined || is === undefined) return unproven('no-number');
  if ((await sourcesIn(db, key, before)) !== (await sourcesIn(db, key, after))) return unproven('source-changed');
  return {
    ...facts,
    verdict: is > was ? 'improved' : is < was ? 'dropped' : 'same',
    before: { period: before, value: was },
    after: { period: after, value: is },
    ...(is < was && !current.retired
      ? { rollback: { kind: 'change' as const, key, expectedRevision: current.revision, draft: draftOf(old) } }
      : {}),
  };
}
