import { Effect } from 'effect';
import { setup, transition } from 'xstate';

import type { LiveRun } from './live';

export const phases = ['idle', 'preparing', 'requesting', 'tools', 'deciding', 'draining', 'aborting'] as const;
export const events = ['send', 'queue', 'admitSteer', 'steer', 'boundary', 'stop', 'stopBackground'] as const;
type Phase = (typeof phases)[number];
type Event = {
  type: (typeof events)[number];
  targetMatches?: boolean;
  cancelled?: boolean;
  eligible?: boolean;
  whenBusy?: 'steer' | 'followUp' | 'reject';
  whenIdle?: 'reject';
  taskStatus?: string;
};

const start = [{ guard: 'rejectIdle', actions: 'idleError' }, { actions: 'start' }] as const;
const wait = [{ guard: 'rejectBusy', actions: 'busyError' }, { actions: 'wait' }] as const;
const reject = { actions: 'reject' } as const;
const closed = {
  send: wait,
  queue: wait,
  stop: [{ guard: 'matches', actions: 'abort' }, reject],
  stopBackground: reject,
  admitSteer: reject,
  steer: reject,
  boundary: reject,
} as const;
const active = {
  ...closed,
  admitSteer: [{ guard: 'live', actions: 'publishSteer' }, reject],
  steer: [{ guard: 'live', actions: 'wait' }, reject],
  boundary: [{ guard: 'applicable', actions: 'applySteer' }, { guard: 'live', actions: 'wait' }, reject],
} as const;

// Pure transitions select action descriptors. Only the transaction owner executes them.
const decision = () => undefined;
const actions = {
  reject: decision,
  wait: decision,
  start: decision,
  busyError: decision,
  idleError: decision,
  publishSteer: decision,
  signalRequest: decision,
  armRequest: decision,
  applySteer: decision,
  abort: decision,
};
const live = ({ event }: { event: Event }) =>
  event.targetMatches === true &&
  !event.cancelled &&
  event.taskStatus !== 'terminal' &&
  event.taskStatus !== 'completing';
const machine = setup({
  actions,
  types: {} as { events: Event },
  guards: {
    rejectIdle: ({ event }) => event.whenIdle === 'reject',
    rejectBusy: ({ event }) => event.whenBusy === 'reject',
    matches: ({ event }) => event.targetMatches === true,
    live,
    applicable: (args) => live(args) && args.event.eligible === true,
  },
}).createMachine({
  initial: 'idle',
  states: {
    idle: { on: { ...closed, send: start, queue: start, stop: reject, stopBackground: { actions: 'abort' } } },
    preparing: { on: { ...active, steer: [{ guard: 'live', actions: 'armRequest' }, reject] } },
    requesting: { on: { ...active, steer: [{ guard: 'live', actions: 'signalRequest' }, reject] } },
    tools: { on: active },
    deciding: { on: closed },
    draining: { on: closed },
    aborting: { on: closed },
  },
});

/** Only an active provider invocation can be signalled, not a durable request checkpoint alone. */
export function executionPhase(
  run: Pick<LiveRun, 'afterRun' | 'yield'> | undefined,
  checkpointPhase: string | undefined,
  requestActive: boolean,
  cancelled: boolean,
): Phase {
  if (!run) return 'idle';
  if (cancelled) return 'aborting';
  if (run.afterRun || checkpointPhase === 'drain') return 'draining';
  if (run.yield || checkpointPhase === 'yield') return 'deciding';
  if (checkpointPhase === 'tools' || checkpointPhase === 'afterTools') return 'tools';
  return requestActive ? 'requesting' : 'preparing';
}

// Immutable, context-free starting states shared across all calls. Never retain a resulting snapshot.
const origins = new Map(phases.map((phase) => [phase, machine.resolveState({ value: phase })] as const));

// XState builds an inert actor scope on every pure transition. Reuse just the last
// decision per event across lanes. Only scalar facts enter this cache, never IDs,
// requests or snapshots. Callers still recheck identity and authority on the line.
type Decision = keyof typeof actions;
const last = new Map<Event['type'], { phase: Phase; facts: Event; action: Decision }>();

export function executionDecision(phase: Phase, event: Event): Decision {
  const previous = last.get(event.type);
  if (previous?.phase === phase) {
    const { facts } = previous;
    if (
      facts.targetMatches === event.targetMatches &&
      facts.cancelled === event.cancelled &&
      facts.eligible === event.eligible &&
      facts.whenBusy === event.whenBusy &&
      facts.whenIdle === event.whenIdle &&
      facts.taskStatus === event.taskStatus
    )
      return previous.action;
  }
  const [, selected] = transition(machine, origins.get(phase)!, event);
  if (selected.length !== 1) throw new Error('Missing decision: ' + phase + ' ' + event.type);
  const action = selected[0]!.type as Decision;
  last.set(event.type, { phase, facts: { ...event }, action });
  return action;
}

/** The fence must run after publication, in the same synchronous step as the interrupt. */
export function interruptRequest(request: AbortController, stillCurrent: () => boolean) {
  const interrupt = Effect.sync(() => request.abort()).pipe(Effect.when(Effect.sync(stillCurrent)));
  queueMicrotask(() => Effect.runSync(interrupt));
}
