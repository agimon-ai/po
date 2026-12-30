import type { ScopedPoDbTransaction } from '@agimon-ai/po-db';

import { ObjectiveBookError } from '../../dataTypes/objectiveBookErrors';
import { currentRevisions } from '../storage';
import type { BookObjective, ObjectiveKey, ObjectiveOwnerType, ObjectiveProof, ObjectiveReading } from './type';

export interface ObjectiveRow {
  owner_type: ObjectiveOwnerType;
  owner_id: string;
  objective_id: string;
  revision: number;
  measure: string;
  unit: string;
  kind: 'count' | 'level';
  start_value: number;
  target: number;
  done_condition: string;
  required_evidence: string;
  period: 'daily' | 'weekly' | 'monthly' | null;
  time_zone: string | null;
  deadline: string | null;
  number_source: 'own' | 'children';
  parent_owner_type: ObjectiveOwnerType | null;
  parent_owner_id: string | null;
  parent_objective_id: string | null;
  reason: string;
  approved_by: string;
  decision_id: string | null;
  created_at: number;
  retired_at: number | null;
}

export interface ReadingRow {
  reading_id: string;
  owner_type: ObjectiveOwnerType;
  owner_id: string;
  objective_id: string;
  revision: number;
  period_start: number;
  period_end: number;
  amount: number;
  proof: ObjectiveProof;
  evidence_key: string;
  source_id: string;
  position_id: string | null;
  tenure: number | null;
  replaced_by: string | null;
  recorded_at: number;
}

export const keyValues = ({ ownerType, ownerId, objectiveId }: ObjectiveKey) =>
  [ownerType, ownerId, objectiveId] as const;
export const keyText = (key: ObjectiveKey): string => JSON.stringify(keyValues(key));

export function toObjective(row: ObjectiveRow): BookObjective {
  const timing =
    row.period === null ? { deadline: row.deadline! } : { window: { period: row.period, timeZone: row.time_zone! } };
  return {
    ...timing,
    key: { ownerType: row.owner_type, ownerId: row.owner_id, objectiveId: row.objective_id },
    revision: Number(row.revision),
    measure: row.measure,
    unit: row.unit,
    kind: row.kind,
    startValue: Number(row.start_value),
    target: Number(row.target),
    doneCondition: row.done_condition,
    requiredEvidence: row.required_evidence,
    numberSource: row.number_source,
    ...(row.parent_owner_type === null
      ? {}
      : {
          parent: {
            ownerType: row.parent_owner_type,
            ownerId: row.parent_owner_id!,
            objectiveId: row.parent_objective_id!,
          },
        }),
    reason: row.reason,
    approvedBy: row.approved_by,
    ...(row.decision_id === null ? {} : { decisionId: row.decision_id }),
    createdAt: Number(row.created_at),
    retired: row.retired_at !== null,
  };
}

export function toReading(row: ReadingRow): ObjectiveReading {
  return {
    readingId: row.reading_id,
    key: { ownerType: row.owner_type, ownerId: row.owner_id, objectiveId: row.objective_id },
    revision: Number(row.revision),
    period: { start: Number(row.period_start), end: Number(row.period_end) },
    amount: Number(row.amount),
    proof: row.proof,
    evidenceKey: row.evidence_key,
    sourceId: row.source_id,
    ...(row.position_id === null ? {} : { positionId: row.position_id, tenure: Number(row.tenure) }),
    recordedAt: Number(row.recorded_at),
    late: Number(row.recorded_at) >= Number(row.period_end),
  };
}

export async function readObjective(db: ScopedPoDbTransaction, key: ObjectiveKey): Promise<BookObjective | undefined> {
  const row = await currentRevisions(db, key).then((rows) => rows.at(0));
  return row && toObjective(row);
}

export async function listObjectives(
  db: ScopedPoDbTransaction,
  owner?: Pick<ObjectiveKey, 'ownerType' | 'ownerId'>,
): Promise<readonly BookObjective[]> {
  const rows = await currentRevisions(db, owner);
  return rows.map(toObjective);
}

/** Walks to the top of the tree. A repeat stops the walk, so damaged data can never hang the host. */
export async function rootOf(
  db: ScopedPoDbTransaction,
  key: ObjectiveKey,
  avoid?: ObjectiveKey,
): Promise<ObjectiveKey> {
  const seen = new Set<string>(avoid === undefined ? [] : [keyText(avoid)]);
  let current = key;
  for (;;) {
    if (seen.has(keyText(current))) throw new ObjectiveBookError({ fault: 'cycle' });
    seen.add(keyText(current));
    const parent = (await readObjective(db, current))?.parent;
    if (parent === undefined) return current;
    current = parent;
  }
}
