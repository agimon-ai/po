import { GoalError } from '../../dataTypes/goalErrors';
import type { GoalCriterion, GoalCriterionEvidence } from '../../types/goal';

// Historical receipts still count toward the token budget.
export const GOAL_CHECK_ENTRY = 'goal-check';
export const GOAL_CHECK_TIMEOUT_MS = 60_000;
export const MAX_CRITERION_EVIDENCE_LENGTH = 1000;

export function parseCompletionEvidence(summary: unknown, evidence: unknown) {
  if (
    typeof summary !== 'string' ||
    !summary.trim() ||
    summary.length > 4000 ||
    typeof evidence !== 'string' ||
    !evidence.trim() ||
    evidence.length > 4000
  )
    throw new GoalError({
      code: 'member/invalid_args',
      message: 'Provide a summary and evidence of 1 to 4000 characters each.',
    });
  return { summary: summary.trim(), evidence: evidence.trim() };
}

/**
 * Checks goal.complete's per-criterion evidence before any review runs, so a
 * missing criterion costs no reviewer call and no completion strike. A goal
 * with a Definition of Done needs every c1..cn exactly once.
 */
export function parseCriteriaEvidence(
  raw: unknown,
  goalCriteria?: readonly GoalCriterion[],
): GoalCriterionEvidence[] | undefined {
  if (!goalCriteria?.length) {
    if (raw === undefined || (Array.isArray(raw) && raw.length === 0)) return undefined;
    throw new GoalError({
      code: 'member/invalid_args',
      message: 'This goal has no Definition of Done. Omit criteria.',
    });
  }
  const ids = goalCriteria.map((criterion) => criterion.id);
  const shape = `Provide criteria: [{ id, status: 'met' | 'not_applicable', evidence }] covering ${ids.join(', ')}.`;
  // Omitted criteria report every missing ID, the same as an empty list.
  const items: unknown = raw === undefined ? [] : raw;
  if (!Array.isArray(items))
    throw new GoalError({ code: 'member/invalid_args', message: 'criteria must be an array. ' + shape });
  const seen = new Set<string>();
  const unknown: string[] = [];
  const duplicate: string[] = [];
  const parsed: GoalCriterionEvidence[] = [];
  for (const item of items) {
    if (typeof item !== 'object' || !item || Array.isArray(item) || typeof item.id !== 'string')
      throw new GoalError({ code: 'member/invalid_args', message: 'Each criteria entry needs an id. ' + shape });
    const { id, status, evidence } = item as { id: string; status?: unknown; evidence?: unknown };
    if (Object.keys(item).some((key) => !['id', 'status', 'evidence'].includes(key)))
      throw new GoalError({ code: 'member/invalid_args', message: `Criterion ${id} has unknown fields. ${shape}` });
    if (!ids.includes(id)) {
      unknown.push(id);
      continue;
    }
    if (seen.has(id)) {
      duplicate.push(id);
      continue;
    }
    seen.add(id);
    if (status !== 'met' && status !== 'not_applicable')
      throw new GoalError({
        code: 'member/invalid_args',
        message: `Criterion ${id} status must be 'met' or 'not_applicable'.`,
      });
    if (typeof evidence !== 'string' || !evidence.trim() || evidence.length > MAX_CRITERION_EVIDENCE_LENGTH)
      throw new GoalError({
        code: 'member/invalid_args',
        message: `Criterion ${id} needs evidence of 1 to ${MAX_CRITERION_EVIDENCE_LENGTH} characters.`,
      });
    parsed.push({ id, status, evidence: evidence.trim() });
  }
  const missing = ids.filter((id) => !seen.has(id));
  if (missing.length || unknown.length || duplicate.length)
    throw new GoalError({
      code: 'member/invalid_args',
      message: [
        missing.length ? 'Missing criteria: ' + missing.join(', ') + '.' : '',
        unknown.length ? 'Unknown criteria: ' + unknown.join(', ') + '.' : '',
        duplicate.length ? 'Repeated criteria: ' + duplicate.join(', ') + '.' : '',
        shape,
      ]
        .filter(Boolean)
        .join(' '),
    });
  return parsed.sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id));
}

/** Validates block/resume criterion references: known IDs, each once. Absent stays absent. */
export function parseCriterionIds(
  raw: unknown,
  field: string,
  goalCriteria?: readonly GoalCriterion[],
): string[] | undefined {
  if (raw === undefined) return undefined;
  const ids = (goalCriteria ?? []).map((criterion) => criterion.id);
  if (
    !Array.isArray(raw) ||
    raw.length === 0 ||
    !raw.every((id) => typeof id === 'string' && ids.includes(id)) ||
    new Set(raw).size !== raw.length
  )
    throw new GoalError({
      code: 'member/invalid_args',
      message: ids.length
        ? `${field} must list distinct Definition of Done IDs from ${ids.join(', ')}.`
        : `This goal has no Definition of Done. Omit ${field}.`,
    });
  return [...(raw as string[])];
}
