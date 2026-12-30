import { normalizeCriteria } from '../../models/definitionOfDone';
import { MAX_CRITERION_LENGTH, MAX_GOAL_CRITERIA, MAX_OBJECTIVE_LENGTH } from '../../types/goal';
import type { GoalCriterion } from '../../types/goal';

export type GoalCommandKind = 'start' | 'pause' | 'resume' | 'clear' | 'show' | 'edit';
export interface GoalCommandResult {
  kind: GoalCommandKind;
  objective?: string;
  tokenBudget?: number;
  /** Criteria from repeatable `--done`. On edit, replaces the goal's criteria. */
  criteria?: GoalCriterion[];
  /** `/goal edit --clear-done`: remove every criterion. Omitting both flags keeps existing criteria. */
  clearCriteria?: boolean;
}
export interface GoalArgumentCompletion {
  value: string;
  label: string;
  description?: string;
}

const COMMON: readonly GoalArgumentCompletion[] = [
  { value: 'pause', label: 'pause', description: 'Pause the active goal' },
  { value: 'resume', label: 'resume', description: 'Resume a stopped goal' },
  { value: 'clear', label: 'clear', description: 'Clear the current goal' },
  { value: 'edit', label: 'edit', description: 'Edit the current goal objective' },
  { value: 'status', label: 'status', description: 'Show the current goal' },
];
const TOKENS: GoalArgumentCompletion = { value: '--tokens ', label: '--tokens', description: 'Set a token budget' };
const DONE: GoalArgumentCompletion = {
  value: '--done ',
  label: '--done',
  description: 'Add a Definition of Done criterion (repeatable)',
};
const CLEAR_DONE: GoalArgumentCompletion = {
  value: '--clear-done ',
  label: '--clear-done',
  description: 'Remove every Definition of Done criterion',
};
export function completeGoalArguments(prefixInput: string): GoalArgumentCompletion[] | null {
  const prefix = prefixInput.trimStart();
  const completions = [...COMMON, TOKENS, DONE];
  if (!prefix) return completions;
  const match = /^edit\s+(\S*)$/u.exec(prefix);
  if (match) {
    const optionPrefix = match[1] ?? '';
    const options = [TOKENS, DONE, CLEAR_DONE]
      .filter((item) => item.label.startsWith(optionPrefix))
      .map((item) => ({ ...item, value: `edit ${item.value}` }));
    return options.length > 0 ? options : null;
  }
  if (/\s/u.test(prefix)) return null;
  const matches = completions.filter((item) => item.value.startsWith(prefix) || item.label.startsWith(prefix));
  return matches.length > 0 ? matches : null;
}

export function parseGoalCommand(args: string): GoalCommandResult | string {
  // `-- <text>` starts a goal with the text as written: quotes and line breaks stay, and a first word such as
  // "status" is not read as a command. A program that passes a brief on uses this form.
  const raw = /^--(?:\s+([\s\S]+))?$/u.exec(args.trim());
  if (raw) return raw[1] ? { kind: 'start', objective: raw[1] } : 'Usage: /goal -- <goal_to_complete>';
  const tokens = tokenize(args.trim());
  if (tokens.length === 0) return { kind: 'show' };
  const [first, ...rest] = tokens;
  if (first === 'pause') return rest.length === 0 ? { kind: 'pause' } : 'Usage: /goal pause';
  if (first === 'resume') return rest.length === 0 ? { kind: 'resume' } : 'Usage: /goal resume';
  if (first === 'clear' || first === 'stop') return rest.length === 0 ? { kind: 'clear' } : 'Usage: /goal clear';
  if (first === 'status') return rest.length === 0 ? { kind: 'show' } : 'Usage: /goal status';
  if (first === 'edit') return parseObjective('edit', rest);
  return parseObjective('start', tokens);
}
export const parseCommand = parseGoalCommand;

/**
 * Leading options come before the objective in any order: `--tokens <n>`,
 * repeatable `--done <criterion>`, and on edit `--clear-done`. Quote a
 * criterion that has spaces; escape quotes inside it with a backslash.
 */
function parseObjective(kind: 'start' | 'edit', tokens: string[]): GoalCommandResult | string {
  const objectiveTokens = [...tokens];
  const prefix = kind === 'start' ? '/goal' : `/goal ${kind}`;
  let tokenBudget: number | undefined;
  const done: string[] = [];
  let clearCriteria = false;
  for (;;) {
    const option = objectiveTokens[0];
    if (option === '--tokens') {
      const rawBudget = objectiveTokens[1];
      if (!rawBudget) return `Usage: ${prefix} --tokens 100k <goal_to_complete>`;
      tokenBudget = parseTokenBudget(rawBudget);
      if (tokenBudget === undefined) return `Invalid token budget: ${rawBudget}`;
      objectiveTokens.splice(0, 2);
    } else if (option === '--done') {
      const criterion = objectiveTokens[1];
      if (!criterion?.trim()) return `Usage: ${prefix} --done "<criterion>" <goal_to_complete>`;
      if (criterion.trim().length > MAX_CRITERION_LENGTH)
        return `Definition of Done criterion is too long (${criterion.trim().length}/${MAX_CRITERION_LENGTH} characters).`;
      done.push(criterion);
      objectiveTokens.splice(0, 2);
    } else if (option === '--clear-done' && kind === 'edit') {
      clearCriteria = true;
      objectiveTokens.splice(0, 1);
    } else break;
  }
  if (clearCriteria && done.length > 0) return 'Use either --done or --clear-done, not both.';
  if (done.length > MAX_GOAL_CRITERIA)
    return `Too many Definition of Done criteria (${done.length}/${MAX_GOAL_CRITERIA}).`;
  const criteria = normalizeCriteria(done);
  const dod = { ...(criteria ? { criteria } : {}), ...(clearCriteria ? { clearCriteria: true } : {}) };
  if (!objectiveTokens.length) {
    // An edit may change only the Definition of Done and keep the objective.
    if (kind === 'edit' && (criteria || clearCriteria)) return { kind, tokenBudget, ...dod };
    return `Usage: ${prefix} <goal_to_complete>`;
  }
  return { kind, objective: objectiveTokens.join(' '), tokenBudget, ...dod };
}

export function parseTokenBudget(value: string): number | undefined {
  const match = /^(\d+(?:\.\d+)?)([km])?$/iu.exec(value.trim());
  if (!match) return undefined;
  const amount = Number(match[1]);
  if (!Number.isFinite(amount) || amount <= 0) return undefined;
  const multiplier = match[2]?.toLowerCase() === 'm' ? 1_000_000 : match[2]?.toLowerCase() === 'k' ? 1_000 : 1;
  const result = Math.floor(amount * multiplier);
  return Number.isSafeInteger(result) && result > 0 ? result : undefined;
}

export function validateObjective(objective: string): string | undefined {
  const trimmed = objective.trim();
  if (!trimmed) return 'Usage: /goal <goal_to_complete>';
  return trimmed.length > MAX_OBJECTIVE_LENGTH
    ? `Goal objective is too long (${trimmed.length}/${MAX_OBJECTIVE_LENGTH} characters). Put long instructions in a file and reference it from /goal instead.`
    : undefined;
}

function tokenize(input: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | undefined;
  // UTF-16 units are fine here: only ASCII quotes, backslashes, and whitespace are special.
  for (let index = 0; index < input.length; index += 1) {
    const char = input[index]!;
    // Inside double quotes, \" and \\ escape; any other backslash stays, so Windows paths survive.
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
