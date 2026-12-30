/**
 * Reads the Definition of Done from a saved plan, so the complete_plan card
 * shows exactly the criteria the Goal it starts will enforce.
 *
 * Pure and edge-safe: the same plan text and task-tracking flag always yield
 * the same list. The bounds match po-goal (12 criteria of 300 characters, list
 * markers stripped, case-insensitive duplicates dropped), so po-goal keeps every
 * criterion as given and the approved card matches `goal.current().criteria`.
 */

import type { Collected, PlanDefinitionOfDone } from './type';

export type { PlanDefinitionOfDone } from './type';

export const PLAN_DOD_MAX_CRITERIA = 12;
export const PLAN_DOD_MAX_LENGTH = 300;
export const PLAN_DOD_TRACKED_TASKS = 'All tracked tasks for this plan are completed and verified.';

const HEADINGS = ['definition of done', 'acceptance criteria', 'proof of done'];
const HEADING = /^##\s+(.+?)\s*#*\s*$/u;
const SECTION_END = /^#{1,2}\s/u;
const ITEM = /^\s*(?:[-*+](?:\s+\[[ xX]?\])?|\d+[.)])\s+(.*)$/u;
const LIST_MARKER = /^(?:[-*+](?:\s+\[[ xX]?\])?|\d+[.)])(?:\s+|$)/u;
const TRACKED = /\btracked tasks?\b/iu;
const NO_SECTION = 'The plan has no ## Definition of Done section.';
const NO_ITEMS = 'The ## Definition of Done section lists no criteria.';

/** Strips every leading list marker, so po-goal's own stripping leaves the text unchanged. */
function clean(text: string): string {
  let value = text.trim();
  for (let previous = ''; previous !== value;) {
    previous = value;
    value = value.replace(LIST_MARKER, '').trim();
  }
  return value;
}

function sectionLines(markdown: string): string[] | undefined {
  const lines = markdown.split(/\r?\n/u);
  for (const wanted of HEADINGS) {
    let start = -1;
    for (const [index, line] of lines.entries())
      if (HEADING.exec(line)?.[1]?.trim().toLowerCase() === wanted) start = index;
    if (start < 0) continue;
    const end = lines.findIndex((line, index) => index > start && SECTION_END.test(line));
    return lines.slice(start + 1, end < 0 ? undefined : end);
  }
  return undefined;
}

function collect(markdown: string): Collected {
  const lines = sectionLines(markdown);
  if (!lines) return { found: [], clamped: 0, warning: NO_SECTION };
  const seen = new Set<string>();
  const found: string[] = [];
  let clamped = 0;
  for (const line of lines) {
    const item = ITEM.exec(line)?.[1];
    if (item === undefined) continue;
    let text = clean(item);
    if (text.length > PLAN_DOD_MAX_LENGTH) {
      text = clean(text.slice(0, PLAN_DOD_MAX_LENGTH));
      clamped++;
    }
    const key = text.toLowerCase();
    if (!text || seen.has(key)) continue;
    seen.add(key);
    found.push(text);
  }
  return { found, clamped, ...(found.length ? {} : { warning: NO_ITEMS }) };
}

function bounded({ found, clamped, warning }: Collected): PlanDefinitionOfDone {
  const criteria = found.slice(0, PLAN_DOD_MAX_CRITERIA);
  const warnings = warning ? [warning] : [];
  if (found.length > criteria.length)
    warnings.push(`Only the first ${PLAN_DOD_MAX_CRITERIA} of ${found.length} criteria are kept.`);
  if (clamped > 0) warnings.push(`${clamped} criteria were shortened to ${PLAN_DOD_MAX_LENGTH} characters.`);
  return { criteria, warnings, truncated: found.length > criteria.length || clamped > 0, totalFound: found.length };
}

/** Criteria under the last `## Definition of Done` (else `## Acceptance Criteria`, then `## Proof of Done`). */
export function extractPlanDefinitionOfDone(markdown: string): PlanDefinitionOfDone {
  return bounded(collect(markdown));
}

/**
 * The exact criteria an approved plan hands to po-goal. complete_plan's card and
 * its apply step share this, adding the tracked-task criterion when po-task is
 * active and no criterion already mentions tracked tasks.
 */
export function finalPlanCriteria(planText: string, taskTracking: boolean): PlanDefinitionOfDone {
  const collected = collect(planText);
  if (taskTracking && !collected.found.some((criterion) => TRACKED.test(criterion)))
    collected.found.push(PLAN_DOD_TRACKED_TASKS);
  return bounded(collected);
}

/** The `## Goal Definition of Done` block for the approval card content, listing every enforced criterion. */
export function formatGoalDefinitionOfDone(result: PlanDefinitionOfDone): string {
  const lines = ['## Goal Definition of Done', ''];
  if (result.truncated)
    lines.push(`Warning: truncated (${result.criteria.length} of ${result.totalFound} criteria kept)`, '');
  for (const [index, criterion] of result.criteria.entries()) lines.push(`- c${index + 1}: ${criterion}`);
  if (result.criteria.length === 0) lines.push('Definition of Done: none');
  return lines.join('\n');
}
