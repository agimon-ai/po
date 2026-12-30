import type { ComputerPlanStep } from '@agimon-ai/po-core/liveDesktop';

/** Room for a long walkthrough with its lines written out. */
export const MAX_PLAN_STEPS = 40;
const MAX_STEP_TEXT = 1_000;
/** Live only needs to know what each step is about. */
const BRIEF_TEXT = 160;
const OWNERS: readonly string[] = ['fast', 'voice', 'main', 'person'];

/** One plan as it stands in the conversation history. */
export interface PlanState {
  /** Only the main agent plans. */
  readonly by: 'main';
  /** The number of the current step, from 1. */
  readonly at: number;
  readonly steps: readonly ComputerPlanStep[];
}

/** The conversation history keeps every plan, every move to a next step and every end. */
export interface PlanLog {
  latest(): PlanState | undefined;
  add(plan: PlanState | undefined): void;
}

const short = (text: unknown): string =>
  typeof text === 'string' ? text.replace(/\s+/gu, ' ').trim().slice(0, MAX_STEP_TEXT) : '';

/** An unusable step is left out, and nothing is made up for it. */
function usable(raw: unknown): ComputerPlanStep[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .flatMap((entry: unknown) => {
      const step = (entry ?? {}) as Record<string, unknown>;
      const [what, done] = [short(step.do), short(step.done)];
      if (!what || !done || !OWNERS.includes(step.owner as string)) return [];
      return [Object.freeze({ do: what, done, owner: step.owner as ComputerPlanStep['owner'] })];
    })
    .slice(0, MAX_PLAN_STEPS);
}

/** A plan out of the saved history. One that is damaged is no plan, because its step numbers no longer fit. Neither is
 * one that Fast made for itself in an older version. */
export function savedPlan(value: unknown): PlanState | undefined {
  const { by, at, steps: raw } = (value ?? {}) as Record<string, unknown>;
  const steps = usable(raw);
  if (by !== 'main' || !steps.length || steps.length !== (raw as unknown[]).length) return undefined;
  if (!Number.isSafeInteger(at) || Number(at) < 1 || Number(at) > steps.length) return undefined;
  return Object.freeze({ by, at: Number(at), steps: Object.freeze(steps) });
}

const stateOf = (plan: PlanState, number: number): string =>
  number < plan.at ? 'passed' : number === plan.at ? 'now' : 'open';

/** Every step with what proves it, for those who work on the screen or judge the work. */
export const planText = (plan: PlanState): string =>
  plan.steps
    .map(
      (step, index) =>
        stateOf(plan, index + 1) + ' ' + (index + 1) + '. [' + step.owner + '] ' + step.do + ' Done when: ' + step.done,
    )
    .join('\n');

/** The same plan in few words, for the one who talks about it. The tags say which step the work is at, so this text only
 * changes with the plan. */
export const planBrief = (plan: PlanState): string =>
  [
    'Plan by the main agent:',
    ...plan.steps.map((step, index) => index + 1 + '. [' + step.owner + '] ' + step.do.slice(0, BRIEF_TEXT)),
  ].join('\n');

/** The steps of the work and the one it is at, as the history has them. Only the main agent plans. New words of the
 * person end the plan. */
export class WorkPlan {
  constructor(private readonly log: PlanLog) {}

  /** The plan of the main agent. It says what is still to do, so it starts at its first step. */
  replace(steps: readonly ComputerPlanStep[]): void {
    this.log.add(Object.freeze({ by: 'main', at: 1, steps: Object.freeze(steps.slice(0, MAX_PLAN_STEPS)) }));
  }

  clear(): void {
    if (this.log.latest()) this.log.add(undefined);
  }

  /** An Actor names the step it works on, by its number. That only ever moves the work forward. */
  reach(step: number): boolean {
    const plan = this.log.latest();
    if (!plan || !Number.isSafeInteger(step) || step <= plan.at || step > plan.steps.length) return false;
    this.log.add(Object.freeze({ ...plan, at: step }));
    return true;
  }

  /** The screen part of a step is done, by default of the current one. True when the plan went on to another step for the
   * screen. What only the person can do is never done by looking at the screen. */
  pass(step = this.task?.at ?? 0): boolean {
    const steps = this.log.latest()?.steps ?? [];
    if (!steps[step - 1] || this.asksPerson(step)) return false;
    const next = steps.findIndex(({ owner }, index) => index >= step && (owner === 'fast' || owner === 'person'));
    return next >= 0 && this.reach(next + 1);
  }

  /** A step by its number, from 1. */
  step(number: number): ComputerPlanStep | undefined {
    return this.log.latest()?.steps[number - 1];
  }

  /** Whether a step, by default the current one, waits for words of the person. */
  asksPerson(step = this.task?.at ?? 0): boolean {
    return this.step(step)?.owner === 'person';
  }

  /** What the voice says once this step is on the screen: every line up to the next step for the screen or the person.
   * 0 gives the lines before the first of those. */
  lines(after: number): readonly { readonly at: number; readonly say: string }[] {
    const steps = this.steps.map((step, index) => ({ ...step, at: index + 1 })).slice(after);
    const end = steps.findIndex(({ owner }) => owner === 'fast' || owner === 'person');
    return steps
      .slice(0, end < 0 ? undefined : end)
      .flatMap((step) => (step.owner === 'voice' ? [{ at: step.at, say: step.do }] : []));
  }

  get steps(): readonly ComputerPlanStep[] {
    return this.log.latest()?.steps ?? [];
  }

  /** Whether the plan says what the voice says. */
  get scripted(): boolean {
    return this.steps.some(({ owner }) => owner === 'voice');
  }

  /** The number of the current step, from 1. 0 without a plan. */
  get at(): number {
    return this.log.latest()?.at ?? 0;
  }

  get current(): ComputerPlanStep | undefined {
    return this.open[0];
  }

  /** The next step that is done on the screen or with the person, with its number. What the voice says and what the main
   * agent decides goes on beside it, so the Actors neither take it over nor wait for it. */
  get task(): { readonly at: number; readonly step: ComputerPlanStep } | undefined {
    const index = this.open.findIndex(({ owner }) => owner === 'fast' || owner === 'person');
    return index < 0 ? undefined : { at: this.at + index, step: this.open[index]! };
  }

  /** The current step and everything after it. */
  get open(): readonly ComputerPlanStep[] {
    const plan = this.log.latest();
    return plan ? plan.steps.slice(plan.at - 1) : [];
  }

  text(): string {
    const plan = this.log.latest();
    return plan ? planText(plan) : '';
  }

  brief(): string {
    const plan = this.log.latest();
    return plan ? planBrief(plan) : '';
  }
}
