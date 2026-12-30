import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';

import { MAX_CRITERION_LENGTH, MAX_GOAL_CRITERIA } from '../types/goal';
import type { GoalCriterion } from '../types/goal';

const LIST_MARKER = /^(?:[-*+](?:\s+\[[ xX]?\])?|\d+[.)])(?:\s+|$)/u;

/**
 * Turns person-written done criteria into the bounded, numbered list a goal
 * holds. Markdown list markers are stripped, blanks and case-insensitive
 * duplicates dropped, and each criterion capped, so the same input always
 * yields the same c1..cn IDs. Returns undefined when nothing remains.
 */
export function normalizeCriteria(items: readonly string[]): GoalCriterion[] | undefined {
  const seen = new Set<string>();
  const criteria: GoalCriterion[] = [];
  for (const item of items) {
    if (criteria.length >= MAX_GOAL_CRITERIA) break;
    if (typeof item !== 'string') continue;
    const text = item.trim().replace(LIST_MARKER, '').trim().slice(0, MAX_CRITERION_LENGTH).trim();
    if (!text) continue;
    const key = text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    criteria.push({ id: `c${criteria.length + 1}`, text });
  }
  return criteria.length > 0 ? criteria : undefined;
}

/** Parses newline-delimited Definition of Done text, one criterion per line. */
export function parseDefinitionOfDoneText(raw: string | undefined): GoalCriterion[] | undefined {
  if (typeof raw !== 'string') return undefined;
  return normalizeCriteria(raw.split(/\r?\n/u));
}

/** A deterministic digest of the criteria, so an approval can pin the exact list it showed. */
export function criteriaDigest(criteria?: readonly GoalCriterion[]): string {
  return sha256(JSON.stringify((criteria ?? []).map(({ id, text }) => [id, text])));
}
