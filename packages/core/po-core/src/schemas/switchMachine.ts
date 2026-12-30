import { setup, transition } from 'xstate';

import type { SwitchPhase } from './conversationLifecycleSchema';

type Pick = 'coalesce' | 'supersede' | 'collapse' | 'queue' | 'start';
type Decision = Pick | 'compacting' | 'applying' | 'complete' | 'failed' | 'stale';
type Input = 'pick' | 'reverse' | 'compact' | 'apply' | 'complete' | 'fail';

type Route = 'join' | 'queue' | 'handoff';
type Admission = {
  type: 'admit';
  queued: boolean;
  collapsed: boolean;
  sealed: boolean;
  isolated: boolean;
  full: boolean;
};
type ModeIntent = { type: 'modeIntent'; enabled: boolean; active: boolean; available: boolean; supported: boolean };
type ModeRoute = 'invoke' | 'inverse' | 'unavailable';
type Event =
  | ModeIntent
  | { type: 'refused'; key: string }
  | { type: 'begin'; changed: boolean; approved: boolean }
  | Admission
  | { type: Input; contextChanged: boolean }
  | {
      type: 'finish';
      success: boolean;
      persistenceFailed: boolean;
      cancelled: boolean;
      committing: boolean;
      restricted: boolean;
      uncertainSummary?: boolean;
    }
  | { type: 'summary'; relevant: boolean; matching: boolean };
type Summary = 'skip' | 'check' | 'plan';
type Finish = 'complete' | 'retryable' | 'failed';
type Result = Decision | Route | Summary | Finish | ModeRoute | 'unchanged' | 'restore' | 'repick';

// Resolve one event against the Effect-owned phase. No actor, delayed transitions or invoked work.
const phases = setup({
  types: {} as { context: { decision: Result }; events: Event },
  guards: {
    reversibleToggle: ({ event }) => event.type === 'refused' && event.key.startsWith('mode:'),
    unchanged: ({ event }) => event.type === 'begin' && !event.changed && !event.approved,
    canInvoke: ({ event }) => event.type === 'modeIntent' && event.supported && event.available,
    canReverse: ({ event }) =>
      event.type === 'modeIntent' && event.supported && !event.available && event.active === event.enabled,
    needsHandoff: ({ event }) => event.type === 'admit' && event.queued && event.isolated,
    needsQueue: ({ event }) =>
      event.type === 'admit' && (event.queued || event.collapsed || event.sealed || event.isolated || event.full),
    changedContext: ({ event }) => event.type === 'pick' && event.contextChanged,
    successful: ({ event }) => event.type === 'finish' && event.success && !event.persistenceFailed,
    retrySafe: ({ event }) =>
      event.type === 'finish' &&
      !event.persistenceFailed &&
      !event.cancelled &&
      !event.committing &&
      !event.uncertainSummary &&
      !event.restricted,
    samplerOnly: ({ event }) => event.type === 'summary' && !event.relevant,
    matchingCheckpoint: ({ event }) => event.type === 'summary' && event.matching,
  },
});
const decide = (decision: Result) => ({ actions: phases.assign({ decision }) });
const admission = [
  { guard: 'needsHandoff' as const, ...decide('handoff') },
  { guard: 'needsQueue' as const, ...decide('queue') },
];
const collecting = {
  admit: [...admission, decide('join')],
  reverse: { target: 'waiting', ...decide('collapse') },
  compact: { target: 'compacting', ...decide('compacting') },
  apply: { target: 'applying', ...decide('applying') },
  complete: { target: 'complete', ...decide('complete') },
};
const machine = phases.createMachine({
  initial: 'waiting',
  context: { decision: 'stale' },
  on: {
    refused: [{ guard: 'reversibleToggle', ...decide('restore') }, decide('repick')],
    begin: [{ guard: 'unchanged', target: '.complete', ...decide('unchanged') }, decide('start')],
    modeIntent: [
      { guard: 'canInvoke', ...decide('invoke') },
      { guard: 'canReverse', ...decide('inverse') },
      decide('unavailable'),
    ],
    fail: { target: '.failed', ...decide('failed') },
    finish: [
      { guard: 'successful', target: '.complete', ...decide('complete') },
      { guard: 'retrySafe', target: '.failed', ...decide('retryable') },
      { target: '.failed', ...decide('failed') },
    ],
    summary: [
      { guard: 'samplerOnly', ...decide('skip') },
      { guard: 'matchingCheckpoint', ...decide('check') },
      decide('plan'),
    ],
  },
  states: {
    waiting: { on: { ...collecting, pick: decide('coalesce') } },
    compacting: {
      on: {
        ...collecting,
        pick: [{ guard: 'changedContext', target: 'waiting', ...decide('supersede') }, decide('coalesce')],
      },
    },
    applying: {
      on: {
        admit: [...admission, decide('queue')],
        pick: decide('queue'),
        reverse: decide('queue'),
        complete: { target: 'complete', ...decide('complete') },
      },
    },
    failed: {
      on: { pick: { target: 'waiting', ...decide('start') }, reverse: { target: 'waiting', ...decide('start') } },
    },
    complete: { type: 'final' },
  },
});

// The live stage and durable phase are separate: a compaction preview is not a committed summary attempt.
// Consumers that advance either one take its destination from the same transition as the decision.
type Step = { phase: SwitchPhase | 'complete'; decision: Result };
export function switchStep(
  phase: 'waiting',
  event: Extract<Event, { type: 'begin' }>,
): { phase: 'waiting'; decision: 'start' } | { phase: 'complete'; decision: 'unchanged' };
export function switchStep(
  phase: SwitchPhase,
  type: 'pick' | 'reverse',
  contextChanged?: boolean,
): { phase: Exclude<SwitchPhase, 'failed'>; decision: Pick };
export function switchStep(
  phase: Exclude<SwitchPhase, 'failed'>,
  event: Extract<Event, { type: 'finish' }>,
): { phase: 'complete' | 'failed'; decision: Finish };
export function switchStep(phase: SwitchPhase, type: Input | Event, contextChanged?: boolean): Step;
export function switchStep(phase: SwitchPhase, type: Input | Event, contextChanged = true): Step {
  const snapshot = machine.resolveState({ value: phase, context: { decision: 'stale' } });
  const event = typeof type === 'string' ? { type, contextChanged } : type;
  const [next] = transition(machine, snapshot, event);
  return { phase: next.value, decision: next.context.decision };
}
export function switchDecision(phase: SwitchPhase, type: 'pick' | 'reverse', contextChanged?: boolean): Pick;
export function switchDecision(phase: SwitchPhase, type: 'compact'): 'compacting' | 'stale';
export function switchDecision(phase: SwitchPhase, type: 'apply'): 'applying' | 'stale';
export function switchDecision(phase: SwitchPhase, type: 'complete'): 'complete' | 'stale';
export function switchDecision(phase: SwitchPhase, type: 'fail'): 'failed';
export function switchDecision(
  phase: SwitchPhase,
  type: 'compact' | 'apply' | 'complete' | 'fail',
): Exclude<Decision, Pick>;
export function switchDecision(phase: 'waiting', event: Extract<Event, { type: 'refused' }>): 'restore' | 'repick';
export function switchDecision(phase: 'waiting', event: Extract<Event, { type: 'begin' }>): 'start' | 'unchanged';
export function switchDecision(phase: SwitchPhase, event: ModeIntent): ModeRoute;
export function switchDecision(phase: Exclude<SwitchPhase, 'failed'>, event: Admission): Route;
export function switchDecision(
  phase: Exclude<SwitchPhase, 'failed'>,
  event: Extract<Event, { type: 'finish' }>,
): Finish;
export function switchDecision(phase: 'compacting', event: Extract<Event, { type: 'summary' }>): Summary;
export function switchDecision(phase: SwitchPhase, type: Input | Event, contextChanged = true): Result {
  return switchStep(phase, type, contextChanged).decision;
}

/** Only definitive refusals. Unconfirmed writes must still be reconciled before dispatch. */
export const refusedSetting = (key: string) => switchDecision('waiting', { type: 'refused', key });
