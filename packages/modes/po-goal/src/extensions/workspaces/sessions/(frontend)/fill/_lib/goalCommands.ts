import { MAX_CRITERION_LENGTH, MAX_GOAL_CRITERIA, MAX_OBJECTIVE_LENGTH } from '../../../../../../types/goal';
import {
  type GoalCriteriaStatusView,
  type GoalCriterionState,
  goalCriterionState,
  parseGoalCriteriaView,
  parseGoalStatusView,
} from '../../../../../../types/goalView';

/**
 * The slash commands the goal group sends, built in one place.
 *
 * The cockpit drives the goal through the same `/goal` verbs the terminal does
 * rather than through an API of its own, so an edit made here and an edit typed
 * there are one operation. That makes the shape of the command the contract,
 * and this is where it is kept honest: Pi tokenizes a command on whitespace and
 * rejoins on single spaces, so a multi-line objective typed into a textarea
 * would arrive collapsed. Collapsing it here means what the dialog previews is
 * what the goal ends up holding.
 *
 * One thing this cannot smooth over: Pi's tokenizer also strips quotes, so an
 * objective written with them loses them, exactly as it would if it were typed
 * after /goal in the terminal.
 */

export const CLEAR_GOAL_COMMAND = '/goal clear';
export const PAUSE_GOAL_COMMAND = '/goal pause';
export const RESUME_GOAL_COMMAND = '/goal resume';

/** Whitespace as Pi's tokenizer sees it: any run of it separates two tokens. */
const WHITESPACE = /\s+/gu;

/** The state words `/goal resume` accepts: the session's `isResumableGoalStatus`, as `formatStatus` words it. */
const RESUMABLE = new Set(['paused', 'blocked', 'usage', 'budget']);

/**
 * A state line split into its leading word (`active`, `paused`, `blocked`,
 * `usage`, `budget` or `complete`) and whatever follows it (`12.4k/100k`).
 */
export function goalStateParts(state: string): { status: string; detail: string } {
  const [status = '', ...rest] = state.trim().split(WHITESPACE);
  return { status, detail: rest.join(' ') };
}

/** A state word as a reader sees it; an unknown one passes through as the session wrote it. */
export function goalStatusLabel(t: (key: string, fallback: string) => string, status: string): string {
  switch (status) {
    case 'active':
      return t('goal.ui.statusActive', 'Active');
    case 'paused':
      return t('goal.ui.statusPaused', 'Paused');
    case 'blocked':
      return t('goal.ui.statusBlocked', 'Blocked');
    case 'usage':
      return t('goal.ui.statusUsageLimited', 'Usage limit');
    case 'budget':
      return t('goal.ui.statusBudgetLimited', 'Budget reached');
    case 'complete':
      return t('goal.ui.statusComplete', 'Complete');
    default:
      return status;
  }
}

/** The status chip's tone: green while it runs or once it is done, yellow when something holds it. */
export function goalStatusTone(status: string): 'green' | 'yellow' | 'neutral' {
  if (status === 'active' || status === 'complete') return 'green';
  return status === 'blocked' || status === 'usage' || status === 'budget' ? 'yellow' : 'neutral';
}

// ponytail: a character count stands in for measuring the clamped text; swap
// for measured overflow if short multi-line objectives misreport.
const CLAMP_AFTER = 160;

/** Whether the row clamps the objective and offers to show the rest. */
export function isLongObjective(objective: string): boolean {
  return objective.length > CLAMP_AFTER;
}

/**
 * The pause or resume the menu offers for a status, matching what the session
 * accepts: only an active goal pauses, only a held one resumes, a complete one does neither.
 */
export function lifecycleCommandOf(status: string): typeof PAUSE_GOAL_COMMAND | typeof RESUME_GOAL_COMMAND | undefined {
  if (status === 'active') return PAUSE_GOAL_COMMAND;
  return RESUMABLE.has(status) ? RESUME_GOAL_COMMAND : undefined;
}

/** What the session's parseTokenBudget accepts: a count, optionally in thousands or millions. */
const TOKEN_BUDGET = /^\d+(?:\.\d+)?[km]?$/iu;

/**
 * The objective as the goal will hold it, or undefined when there is nothing
 * sendable. Repeated and surrounding whitespace goes the way Pi would take it
 * anyway, and an over-long one is refused here rather than after a round trip.
 */
export function normalizeObjective(objective: string): string | undefined {
  const collapsed = objective.trim().replaceAll(WHITESPACE, ' ');
  return collapsed === '' || collapsed.length > MAX_OBJECTIVE_LENGTH ? undefined : collapsed;
}

/**
 * The budget out of a state line, for the edit form's placeholder.
 *
 * The session words a budgeted goal as `used/budget` and an unbudgeted one
 * without a slash, and it abbreviates both the way `--tokens` reads them back,
 * so the tail of that line is already a value the command accepts.
 */
export function budgetHintOf(state: string): string {
  const cut = state.indexOf('/');
  return cut === -1 ? '' : state.slice(cut + 1).trim();
}

/** Tokens used against the budget, for a progress bar; undefined for a goal with no readable budget. */
export function goalBudgetProgress(state: string): { value: number; max: number } | undefined {
  const [used, budget, ...rest] = goalStateParts(state).detail.split('/');
  if (used === undefined || budget === undefined || rest.length > 0) return undefined;
  const value = tokenCount(used);
  const max = tokenCount(budget);
  return value === undefined || max === undefined || max <= 0 ? undefined : { value, max };
}

function tokenCount(text: string): number | undefined {
  const value = text.trim().toLowerCase();
  if (!TOKEN_BUDGET.test(value)) return undefined;
  return Number.parseFloat(value) * (value.endsWith('m') ? 1_000_000 : value.endsWith('k') ? 1_000 : 1);
}

/** A list marker the session strips from a criterion: `-`, `*`, `+`, `- [ ]` or `1.`. */
const LIST_MARKER = /^(?:[-*+](?:\s+\[[ xX]?\])?|\d+[.)])(?:\s+|$)/u;

/** The Definition of Done text area, one criterion per line, from the criteria a goal holds. */
export function formatCriteriaLines(criteria: readonly { text: string }[] | undefined): string {
  return (criteria ?? []).map(({ text }) => text).join('\n');
}

/**
 * The criteria a Definition of Done text area holds, as the session will store
 * them: list markers off, whitespace collapsed, blanks and repeats dropped.
 * Undefined when there are more than the goal allows or one is too long, so
 * the form refuses it here rather than after a round trip.
 */
export function parseCriteriaLines(text: string): string[] | undefined {
  const seen = new Set<string>();
  const criteria: string[] = [];
  for (const line of text.split(/\r?\n/u)) {
    const value = line.trim().replace(LIST_MARKER, '').trim().replaceAll(WHITESPACE, ' ');
    if (value === '') continue;
    if (value.length > MAX_CRITERION_LENGTH) return undefined;
    const key = value.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    criteria.push(value);
  }
  return criteria.length > MAX_GOAL_CRITERIA ? undefined : criteria;
}

/** How many criteria the text area holds, counted the way the session will. */
export function criteriaLineCount(text: string): number {
  return new Set(
    text
      .split(/\r?\n/u)
      .map((line) => line.trim().replace(LIST_MARKER, '').trim().replaceAll(WHITESPACE, ' ').toLowerCase())
      .filter((line) => line !== ''),
  ).size;
}

/** Keep quoted paths and literal command options inside one objective token. */
export function goalObjectiveCommand(value: string): string | undefined {
  const text = normalizeObjective(value);
  if (!text || ['--tokens', '--done', '--clear-done'].includes(text)) return undefined;
  return `/goal edit ${quoteArgument(text)}`;
}

/** Update only the checklist. Never let line parsing silently merge or split rows. */
export function goalChecklistCommand(rows: readonly string[]): string | undefined {
  if (!rows.length) return '/goal edit --clear-done';
  if (rows.some((row) => /[\r\n]/u.test(row))) return undefined;
  const parsed = rows.map((row) => row.trim().replaceAll(WHITESPACE, ' '));
  if (
    rows.length > MAX_GOAL_CRITERIA ||
    parsed.some((row) => !row || row.length > MAX_CRITERION_LENGTH) ||
    new Set(parsed.map((row) => row.toLowerCase())).size !== rows.length
  )
    return undefined;
  return ['/goal edit', ...parsed.map((row) => `--done ${quoteArgument(row)}`)].join(' ');
}

/** One change the goal screen is making; `index` names the criterion, and one past the last adds a new one. */
export type GoalDraft =
  | { kind: 'objective'; text: string }
  | { kind: 'criterion'; index: number; text: string }
  | { kind: 'remove'; index: number }
  | { kind: 'clear' }
  | { kind: 'goal' };

/** The command a draft sends, or undefined while it is invalid or changes nothing. */
export function goalDraftCommand(draft: GoalDraft, objective: string, rows: readonly string[]): string | undefined {
  switch (draft.kind) {
    case 'objective':
      return draft.text.trim() === objective ? undefined : goalObjectiveCommand(draft.text);
    case 'criterion': {
      if (draft.text.trim() === rows[draft.index]) return undefined;
      const next = rows.slice();
      next[draft.index] = draft.text;
      return goalChecklistCommand(next);
    }
    case 'remove':
      return goalChecklistCommand(rows.filter((_, index) => index !== draft.index));
    case 'clear':
      return goalChecklistCommand([]);
    case 'goal':
      return CLEAR_GOAL_COMMAND;
  }
}

/** A criterion as one double-quoted token: the session's tokenizer reads \" and \\ back. */
function quoteArgument(text: string): string {
  return `"${text.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
}

/**
 * The `/goal edit` a save sends, or undefined while the form cannot make one.
 *
 * A blank budget omits `--tokens`, which is what leaves the goal's current
 * budget alone: the session writes a budget only when the flag is present.
 * Criteria lines, when given, become repeated `--done` flags; emptying a list
 * the goal had sends `--clear-done`, and leaving it empty when there was none
 * sends neither.
 */
export function editGoalCommand(
  objective: string,
  budget: string,
  criteriaLines?: string,
  hadCriteria = false,
): string | undefined {
  const text = normalizeObjective(objective);
  if (text === undefined) return undefined;
  const tokens = budget.trim();
  if (tokens !== '' && !TOKEN_BUDGET.test(tokens)) return undefined;
  const flags: string[] = tokens === '' ? [] : ['--tokens', tokens];
  if (criteriaLines !== undefined) {
    const criteria = parseCriteriaLines(criteriaLines);
    if (criteria === undefined) return undefined;
    if (criteria.length > 0) for (const criterion of criteria) flags.push('--done', quoteArgument(criterion));
    else if (hadCriteria) flags.push('--clear-done');
  }
  return ['/goal edit', ...flags, text].join(' ');
}

/** The session's tokenizer: quotes group, and inside double quotes \" and \\ escape. */
function tokenizeCommand(input: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | undefined;
  for (let index = 0; index < input.length; index += 1) {
    const char = input[index]!;
    const next = input[index + 1];
    if (quote === '"' && char === '\\' && (next === '"' || next === '\\')) {
      current += next;
      index += 1;
      continue;
    }
    if (quote) {
      if (char === quote) quote = undefined;
      else current += char;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (/\s/u.test(char)) {
      if (current) tokens.push(current);
      current = '';
      continue;
    }
    current += char;
  }
  if (current) tokens.push(current);
  return tokens;
}

/** The budget a `--tokens` value shows as on the status line, which abbreviates to one decimal place. */
function shownBudget(requested: string): string | undefined {
  const value = requested.toLowerCase();
  const amount = Math.floor(
    Number.parseFloat(value) * (value.endsWith('m') ? 1_000_000 : value.endsWith('k') ? 1_000 : 1),
  );
  if (!Number.isSafeInteger(amount) || amount <= 0) return undefined;
  const unit = amount >= 1_000_000 ? 1_000_000 : amount >= 1_000 ? 1_000 : 1;
  const count = amount / unit;
  const shown = Number.isInteger(count) ? String(count) : count.toFixed(1);
  return `${shown}${unit === 1_000_000 ? 'm' : unit === 1_000 ? 'k' : ''}`;
}

/**
 * Match the requested change, not incidental updates such as tokens used. An
 * edit confirms once the objective, the budget it asked for, and the criteria
 * it asked for all read back, so a Definition-of-Done-only edit confirms too.
 */
export function goalActionAcknowledged(command: string, raw: string | undefined, rawCriteria?: string): boolean {
  if (command === CLEAR_GOAL_COMMAND) return raw === undefined;
  const view = parseGoalStatusView(raw);
  if (!view) return false;
  const { status } = goalStateParts(view.state);
  if (command === PAUSE_GOAL_COMMAND) return status === 'paused';
  if (command === RESUME_GOAL_COMMAND) return status === 'active';
  if (!command.startsWith('/goal edit ')) return false;
  const words = tokenizeCommand(command.slice('/goal edit '.length));
  let budget: string | undefined;
  const done: string[] = [];
  let clear = false;
  for (;;) {
    if (words[0] === '--tokens' && words[1] !== undefined) {
      budget = words[1];
      words.splice(0, 2);
    } else if (words[0] === '--done' && words[1] !== undefined) {
      done.push(words[1]);
      words.splice(0, 2);
    } else if (words[0] === '--clear-done') {
      clear = true;
      words.splice(0, 1);
    } else break;
  }
  if (words.length > 0 && words.join(' ') !== view.objective) return false;
  if (budget !== undefined && shownBudget(budget) !== budgetHintOf(view.state)) return false;
  const held = parseGoalCriteriaView(rawCriteria)?.criteria.map(({ text }) => text) ?? [];
  if (clear) return held.length === 0;
  if (done.length > 0) return held.length === done.length && held.every((text, index) => text === done[index]);
  return true;
}

/** A criterion's state as a reader sees it. */
export function criterionStateLabel(t: (key: string, fallback: string) => string, state: GoalCriterionState): string {
  if (state === 'met') return t('goal.ui.criterionMet', 'Met');
  return state === 'unmet' ? t('goal.ui.criterionUnmet', 'Unmet') : t('goal.ui.criterionUnchecked', 'Unchecked');
}

/** A criterion chip's tone: green once met, red when the reviewer named it unmet, quiet before any review. */
export function criterionStateTone(state: GoalCriterionState): 'green' | 'red' | 'neutral' {
  return state === 'met' ? 'green' : state === 'unmet' ? 'red' : 'neutral';
}

/** The checklist opens on its own only when the reviewer named something unmet. */
export function hasUnmetCriteria(view: GoalCriteriaStatusView | undefined): boolean {
  return Boolean(view?.criteria.some(({ id }) => goalCriterionState(view, id) === 'unmet'));
}
