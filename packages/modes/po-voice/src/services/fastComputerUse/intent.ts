const LEAD = '(?:(?:hey|ok|okay|please|no|mate)[ ,]+)*';
const STOP = new RegExp(
  '^' + LEAD + '(?:pause|stop|cancel|halt|enough)(?: (?:it|that|this|now|everything|please|mate|the demo))*[.! ]*$',
  'iu',
);

/** The person wants everything on the screen to end, not a new task. */
export const asksToStop = (text: string): boolean => STOP.test(text.trim());

/** After a stop, agents may act again only when the person says so. */
export const asksToContinue = (text: string): boolean => RESUME.test(text.trim());
const RESUME = new RegExp(
  '^' + LEAD + '(?:continue|carry on|go on|keep going|resume|go ahead|start again)(?: please)?[.! ]*$',
  'iu',
);

/** Only immutable data belongs here. An admission object is held separately, never journalled. */
export interface Goal {
  readonly id: string;
  readonly revision: number;
  readonly origin: 'person' | 'typed' | 'agent';
  readonly objective: string;
  readonly criteria: string;
  /** Private comparison only. Never an authorization or a model input. */
  readonly originalTarget?: string;
  readonly restrictions: readonly string[];
  readonly startedAt: number;
}
export interface Turn {
  readonly sequence: number;
  readonly words: string;
  readonly source: 'typed' | 'person';
  readonly requestId: string;
  readonly disposition: 'open' | 'answered' | 'confirmed' | 'stopped';
}

/** Only an explicit, whole-label check has a literal success criterion.
 * Keep every word of compound requests. Never infer a criterion from a screen or a proposal. */
export function successCriterion(objective: string) {
  return objective.trim().replace(/^(?:check|verify)\s+/iu, '');
}

/** Only the words, so that signs and spaces make no difference. */
export const plain = (text: string): string =>
  text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

/** The person often pauses in the middle of a request. New words that repeat the goal and go on, or that come before
 * anything was done, belong to it. Later words are a correction or a question, and the goal stays. */
export function continuedGoal(goal: Goal, words: string, untouched: boolean): Goal {
  if (goal.origin === 'agent' || plain(words) === plain(goal.objective)) return goal;
  const repeats = plain(words).startsWith(plain(goal.objective));
  if (!repeats && !untouched) return goal;
  const objective = repeats ? words : goal.objective.trim() + '\n' + words.trim();
  return Object.freeze({
    ...goal,
    revision: goal.revision + 1,
    objective,
    criteria: successCriterion(objective),
    restrictions: Object.freeze(repeats ? [words] : [...goal.restrictions, words]),
  });
}

export function admittedGoal(id: string, objective: string, origin: Goal['origin']): Goal {
  return Object.freeze({
    id,
    revision: 1,
    origin,
    objective,
    criteria: successCriterion(objective),
    restrictions: Object.freeze([objective]),
    startedAt: Date.now(),
  });
}
