/**
 * Portable conversation lifecycle schema and exhaustive pure transition table.
 *
 * Shared by the Node host, the Cloudflare edge host, the Web dashboard and React Native.
 * Pure TypeScript plus Effect Schema, Brand and XState: no Node APIs, no Effect runtime,
 * no I/O. The reducer returns the next state, the durable write intent that must be committed
 * inside the actor permit, and the side effects that run only after the permit is released.
 */
import { Schema } from 'effect';
import { assign, transition as xstateTransition, setup } from 'xstate';

import {
  LifecycleState,
  LifecycleEvent,
  type Switching,
  type SwitchRequest,
  type SwitchPhaseChanged,
} from './conversationLifecycleSchema';

export {
  SessionId,
  ProviderSessionId,
  ConversationId,
  RunId,
  RequestId,
  SwitchId,
  ToolCallId,
  RunPhase,
  SwitchPhase,
  PauseReason,
  Idle,
  Running,
  Parked,
  Compacting,
  Switching,
  Aborting,
  Paused,
  Dormant,
  LifecycleState,
  SubmitKind,
  SettleStatus,
  SwitchAxis,
  Submit,
  Boundary,
  Park,
  Unpark,
  RunStarted,
  RequestStarted,
  ToolsStarted,
  CompactionStart,
  CompactionEnd,
  SwitchRequest,
  SwitchPhaseChanged,
  SwitchDismiss,
  Abort,
  PreemptForSteer,
  Settled,
  Resume,
  Pause,
  Wake,
  Shutdown,
  Revive,
  LifecycleEvent,
} from './conversationLifecycleSchema';
export type { LifecycleEventTag, LifecycleStateTag } from './conversationLifecycleSchema';

// ---------------------------------------------------------------------------
// Context, intents, effects and refusal reasons (pure data, see conversationLifecycleIntents.ts)
// ---------------------------------------------------------------------------

export { automaticInputHeld, defaultLifecycleContext } from './conversationLifecycleIntents';
export type {
  CommitIntent,
  LifecycleContext,
  SideEffect,
  TransitionOutcome,
  TransitionResult,
} from './conversationLifecycleIntents';
import {
  automaticInputHeld,
  onSubmit,
  onBoundary,
  onSettled,
  onAbort,
  type LifecycleContext,
  type SideEffect,
  type TransitionOutcome,
  defaultLifecycleContext,
  idle,
  NONE,
  ok,
  PUBLISH,
  activeRunId,
  refuse,
} from './conversationLifecycleIntents';
import { switchDecision, switchStep } from './switchMachine';

// ---------------------------------------------------------------------------
// Reducer
// ---------------------------------------------------------------------------

/** True while a run, compaction, switch or abort owns the conversation. */
export const isBusy = (state: LifecycleState): boolean =>
  state._tag === 'Running' ||
  state._tag === 'Parked' ||
  state._tag === 'Compacting' ||
  state._tag === 'Switching' ||
  state._tag === 'Aborting';

const onSwitchRequest = (state: LifecycleState, event: typeof SwitchRequest.Type): TransitionOutcome => {
  const seq = state._tag === 'Switching' ? state.seq + 1 : 1;
  if (state._tag === 'Switching') {
    const { switchId, phase } = state;
    const contextChanged = event.axes.some((axis) => axis !== 'thinking' && axis !== 'fast');
    const { decision, phase: next } = switchStep(phase, event.cancelsOut ? 'reverse' : 'pick', contextChanged);
    if (decision === 'queue')
      return ok({ ...state, seq, queuedNext: true }, NONE, [
        PUBLISH,
        { _tag: 'QueueNextSwitch', switchId: event.switchId },
      ]);
    if (decision === 'collapse') {
      const effects: SideEffect[] = [PUBLISH];
      if (phase === 'compacting') effects.push({ _tag: 'CancelCompaction' });
      effects.push({ _tag: 'OpenSwitchLatch' });
      return ok(
        state.runId !== undefined ? { _tag: 'Running', runId: state.runId, phase: 'prepare' } : idle,
        { _tag: 'SaveSwitchReceipt', switchId, seq, phase: 'unchanged' },
        effects,
      );
    }
    if (decision !== 'start') {
      return ok({ ...state, seq, phase: next }, { _tag: 'SaveSwitchReceipt', switchId, seq, phase: next }, [
        PUBLISH,
        { _tag: decision === 'coalesce' ? 'CoalesceSwitch' : 'SupersedeCompaction', switchId },
      ]);
    }
  } else if (event.cancelsOut) return ok(state, NONE, []);
  const runId = activeRunId(state);
  const { switchId } = event;
  return ok(
    {
      _tag: 'Switching',
      switchId,
      phase: 'waiting',
      seq,
      queuedNext: false,
      retryable: true,
      ...(runId !== undefined ? { runId } : {}),
    },
    { _tag: 'SaveSwitchReceipt', switchId, seq, phase: 'waiting' },
    [PUBLISH, { _tag: 'CloseSwitchLatch' }],
  );
};

const afterSwitch = (state: typeof Switching.Type, ctx: LifecycleContext): LifecycleState => {
  if (state.runId !== undefined) return { _tag: 'Running', runId: state.runId, phase: 'prepare' };
  if (ctx.stopped) return { _tag: 'Paused', reason: 'stopped' };
  if (ctx.paused) return { _tag: 'Paused', reason: 'paused' };
  return idle;
};

const onSwitchPhase = (
  state: LifecycleState,
  event: typeof SwitchPhaseChanged.Type,
  ctx: LifecycleContext,
): TransitionOutcome => {
  if (state._tag !== 'Switching') return refuse('SwitchStale');
  const switchId = state.switchId === '' ? event.switchId : state.switchId;
  const seq = state.seq + 1;
  const phase = switchDecision(
    state.phase,
    ({ compacting: 'compact', applying: 'apply', complete: 'complete', failed: 'fail' } as const)[event.phase],
  );
  switch (phase) {
    case 'stale':
      return refuse('SwitchStale');
    case 'compacting':
    case 'applying':
      return ok({ ...state, switchId, phase, seq }, { _tag: 'SaveSwitchReceipt', switchId, seq, phase });
    case 'complete': {
      if (state.queuedNext) {
        return ok(
          { ...state, switchId, phase: 'waiting', seq, queuedNext: false },
          { _tag: 'SaveSwitchReceipt', switchId, seq, phase: 'complete' },
          [PUBLISH, { _tag: 'LaunchQueuedSwitch' }],
        );
      }
      return ok(afterSwitch(state, ctx), { _tag: 'SaveSwitchReceipt', switchId, seq, phase: 'complete' }, [
        PUBLISH,
        { _tag: 'OpenSwitchLatch' },
        { _tag: 'Dispatch' },
      ]);
    }
    case 'failed': {
      const retryable = event.retryable ?? false;
      if (!retryable) {
        // Non-retryable failures release the gate immediately (I7).
        return ok(afterSwitch(state, ctx), { _tag: 'SaveSwitchReceipt', switchId, seq, phase: 'failed' }, [
          PUBLISH,
          { _tag: 'OpenSwitchLatch' },
        ]);
      }
      return ok(
        {
          ...state,
          switchId,
          phase: 'failed',
          seq,
          retryable,
          queuedNext: false,
        },
        { _tag: 'SaveSwitchReceipt', switchId, seq, phase: 'failed' },
      );
    }
  }
};

type MachineEvent = {
  [K in LifecycleEvent['_tag']]: Extract<LifecycleEvent, { _tag: K }> & { type: K };
}[LifecycleEvent['_tag']];
type Frame = { state: LifecycleState; ctx: LifecycleContext; outcome: TransitionOutcome };
const lifecycle = setup({ types: {} as { context: Frame; events: MachineEvent } });
const reject = (reason: Parameters<typeof refuse>[0]) => ({ actions: lifecycle.assign({ outcome: refuse(reason) }) });
const closed = reject('Closed');
const noop = { actions: lifecycle.assign({ outcome: ({ context }) => ok(context.state, NONE, []) }) };
const revive = {
  actions: lifecycle.assign({
    outcome: ({ context: { ctx } }) =>
      ok(
        ctx.stopped ? { _tag: 'Paused', reason: 'stopped' } : ctx.paused ? { _tag: 'Paused', reason: 'paused' } : idle,
        { _tag: 'Revive' },
        automaticInputHeld(ctx) ? [PUBLISH] : [PUBLISH, { _tag: 'Dispatch' }],
      ),
  }),
};
const startable = {
  RunStarted: {
    target: 'Running',
    actions: lifecycle.assign({
      outcome: ({ event }) =>
        event.type === 'RunStarted'
          ? ok({ _tag: 'Running', runId: event.runId, phase: 'prepare' })
          : refuse('InvalidTransition'),
    }),
  },
  CompactionStart: {
    target: 'Compacting',
    actions: lifecycle.assign({
      outcome: ({ context: { state } }) => {
        const runId = activeRunId(state);
        return ok({ _tag: 'Compacting', ...(runId !== undefined ? { runId } : {}) });
      },
    }),
  },
};
const ended = reject('TargetEnded');
const invalid = reject('InvalidTransition');
const stale = reject('SwitchStale');
type Config = Parameters<typeof lifecycle.createMachine>[0];
const machine = lifecycle.createMachine({
  initial: 'Idle',
  context: { state: idle, ctx: defaultLifecycleContext, outcome: refuse('InvalidTransition') },
  states: {
    Idle: { on: startable },
    Running: {
      on: {
        ...startable,
        Boundary: {
          actions: assign({ outcome: ({ context: { state, ctx }, event }) => onBoundary(state, event, ctx) }),
        },
        Park: {
          target: 'Parked',
          guard: ({ context, event }) => activeRunId(context.state) === event.runId,
          actions: assign({
            outcome: ({ event: { runId, toolCallId } }) =>
              ok(
                { _tag: 'Parked', runId, toolCallId },
                { _tag: 'UpdateToolSlot', runId, toolCallId, slot: 'waiting' },
                [PUBLISH, { _tag: 'UpdateCard' }],
              ),
          }),
        },
        RequestStarted: {
          guard: ({ context, event }) => activeRunId(context.state) === event.runId,
          actions: assign({
            outcome: ({ event }) => ok({ _tag: 'Running', runId: event.runId, phase: 'request' }, NONE, []),
          }),
        },
        ToolsStarted: {
          guard: ({ context, event }) => activeRunId(context.state) === event.runId,
          actions: assign({
            outcome: ({ event }) => ok({ _tag: 'Running', runId: event.runId, phase: 'tools' }, NONE, []),
          }),
        },
        PreemptForSteer: {
          guard: ({ context: { state, ctx }, event }) =>
            state._tag === 'Running' && state.runId === event.runId && state.phase === 'request' && ctx.steersWaiting,
          actions: assign({
            outcome: ({ event: { runId } }) =>
              ok({ _tag: 'Running', runId, phase: 'prepare' }, { _tag: 'PreemptRun', runId }, [
                PUBLISH,
                { _tag: 'CancelProviderTurn', runId },
              ]),
          }),
        },
      },
    },
    Parked: {
      on: {
        Unpark: {
          target: 'Running',
          guard: ({ context: { state }, event }) =>
            state._tag === 'Parked' && state.runId === event.runId && state.toolCallId === event.toolCallId,
          actions: assign({
            outcome: ({ event: { runId, toolCallId } }) =>
              ok(
                { _tag: 'Running', runId, phase: 'tools' },
                { _tag: 'UpdateToolSlot', runId, toolCallId, slot: 'running' },
                [PUBLISH, { _tag: 'UpdateCard' }],
              ),
          }),
        },
      },
    },
    Compacting: {
      on: {
        CompactionEnd: {
          actions: assign({
            outcome: ({ context: { state, ctx } }) => {
              const runId = activeRunId(state);
              return ok(
                runId !== undefined
                  ? { _tag: 'Running', runId, phase: 'prepare' }
                  : ctx.stopped
                    ? { _tag: 'Paused', reason: 'stopped' }
                    : idle,
                NONE,
                [PUBLISH, { _tag: 'EmitCompactionEnd' }],
              );
            },
          }),
        },
      },
    },
    Switching: {
      on: {
        CompactionStart: noop,
        CompactionEnd: noop,
        SwitchPhase: {
          guard: ({ context: { state }, event }) =>
            state._tag === 'Switching' && (state.switchId === '' || event.switchId === state.switchId),
          actions: assign({ outcome: ({ context: { state, ctx }, event }) => onSwitchPhase(state, event, ctx) }),
        },
        SwitchDismiss: {
          guard: ({ context: { state }, event }) =>
            state._tag === 'Switching' && state.switchId === event.switchId && state.phase === 'failed',
          actions: assign({
            outcome: ({ context: { state, ctx }, event }) =>
              state._tag === 'Switching'
                ? ok(afterSwitch(state, ctx), { _tag: 'ClearSwitchError', switchId: event.switchId }, [
                    PUBLISH,
                    { _tag: 'OpenSwitchLatch' },
                  ])
                : refuse('SwitchStale'),
          }),
        },
      },
    },
    Aborting: { on: { SwitchRequest: reject('Stopped') } },
    Paused: {
      on: {
        ...startable,
        Revive: {
          ...revive,
          guard: ({ context: { state } }) => state._tag === 'Paused' && state.reason === 'shutdown',
        },
      },
    },
    Dormant: {
      on: {
        Submit: closed,
        SwitchRequest: closed,
        Abort: closed,
        Pause: closed,
        Resume: closed,
        Wake: revive,
        Revive: revive,
        Shutdown: noop,
      },
    },
  } satisfies Required<Pick<NonNullable<Config['states']>, LifecycleState['_tag']>>,
  on: {
    Boundary: ended,
    Park: ended,
    Unpark: ended,
    RequestStarted: ended,
    ToolsStarted: ended,
    PreemptForSteer: ended,
    RunStarted: invalid,
    CompactionStart: invalid,
    CompactionEnd: invalid,
    SwitchPhase: stale,
    SwitchDismiss: stale,
    Submit: { actions: assign({ outcome: ({ context: { state, ctx }, event }) => onSubmit(state, event, ctx) }) },
    SwitchRequest: { actions: assign({ outcome: ({ context: { state }, event }) => onSwitchRequest(state, event) }) },
    Abort: { actions: assign({ outcome: ({ context: { state }, event }) => onAbort(state, event) }) },
    Settled: { actions: assign({ outcome: ({ context: { state, ctx }, event }) => onSettled(state, event, ctx) }) },
    Resume: {
      actions: assign({
        outcome: ({ context: { state, ctx } }) =>
          state._tag !== 'Paused' && !ctx.stopped && !ctx.paused
            ? ok(state, NONE, [])
            : ok(state._tag === 'Paused' ? idle : state, { _tag: 'ResumeHeld' }, [PUBLISH, { _tag: 'Dispatch' }]),
      }),
    },
    Pause: {
      actions: assign({
        outcome: ({ context: { state } }) =>
          ok(isBusy(state) ? state : { _tag: 'Paused', reason: 'paused' }, { _tag: 'SetPaused' }),
      }),
    },
    Wake: noop,
    Revive: noop,
    Shutdown: {
      actions: assign({
        outcome: ({ context: { state }, event }) =>
          event.onlyIfIdle && isBusy(state)
            ? refuse('InvalidTransition')
            : ok({ _tag: 'Paused', reason: 'shutdown' }, { _tag: 'MarkResumeOnStart' }, [
                PUBLISH,
                { _tag: 'StopAutocompact' },
                { _tag: 'DisposeBridges' },
              ]),
      }),
    },
  } satisfies Required<Pick<NonNullable<Config['on']>, LifecycleEvent['_tag']>>,
});

/** Resolve only one step. The caller persists the intent before running the returned effects. */
export const transition = (
  state: LifecycleState,
  event: LifecycleEvent,
  ctx: LifecycleContext = defaultLifecycleContext,
): TransitionOutcome => {
  const snapshot = machine.resolveState({
    value: state._tag,
    context: { state, ctx, outcome: refuse('InvalidTransition') },
  });
  const [next] = xstateTransition(machine, snapshot, { ...event, type: event._tag } as MachineEvent);
  return next.context.outcome;
};
export const decodeLifecycleEvent = Schema.decodeUnknownSync(LifecycleEvent);
export const decodeLifecycleState = Schema.decodeUnknownSync(LifecycleState);
