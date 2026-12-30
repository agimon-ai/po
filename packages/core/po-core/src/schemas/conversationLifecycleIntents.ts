/**
 * Lifecycle context, durable commit intents, side effects and typed refusal reasons for the
 * portable conversation lifecycle transition table (`conversationLifecycle.ts`). Pure intent builders only.
 */
import type { LifecycleReason } from '../dataTypes/conversationLifecycleErrors';
import type {
  Submit,
  Boundary,
  Abort,
  Settled,
  LifecycleState,
  RequestId,
  RunId,
  SwitchId,
  SwitchPhase,
  ToolCallId,
} from './conversationLifecycleSchema';

// ---------------------------------------------------------------------------
// Context, fences and results
// ---------------------------------------------------------------------------

/** Durable fences and read-only facts the reducer needs. Hosts read them before dispatch. */
export interface LifecycleContext {
  readonly stopped: boolean;
  readonly paused: boolean;
  /** An unresolved settings switch holds automatic input. */
  readonly switchGate: boolean;
  readonly inboxHasUsers: boolean;
  readonly steersWaiting: boolean;
  /** The provider bridge is streaming with no Po tool in flight. */
  readonly bridgeStreaming: boolean;
  readonly switchBoundaryPending: boolean;
  readonly checkpointReady: boolean;
  /** `afterFailedRun` policy for the conversation. */
  readonly afterFailedRun: 'continue' | 'keep' | 'withdraw';
}

export const defaultLifecycleContext: LifecycleContext = {
  stopped: false,
  paused: false,
  switchGate: false,
  inboxHasUsers: false,
  steersWaiting: false,
  bridgeStreaming: false,
  switchBoundaryPending: false,
  checkpointReady: false,
  afterFailedRun: 'continue',
};

/** A durable write committed inside the actor permit. Never awaits running work. */
export type CommitIntent =
  | { readonly _tag: 'None' }
  | { readonly _tag: 'PlaceAndStart'; readonly requestId: RequestId }
  | { readonly _tag: 'StageHeld'; readonly requestId: RequestId }
  | { readonly _tag: 'DiscardSynthetic'; readonly requestId: RequestId }
  | {
      readonly _tag: 'AppendInbox';
      readonly requestId: RequestId;
      readonly placement: 'postTools' | 'final';
      readonly expectedRunId?: RunId;
    }
  | { readonly _tag: 'PreemptRun'; readonly runId: RunId }
  | { readonly _tag: 'ParkForSwitch'; readonly runId: RunId }
  | { readonly _tag: 'CommitCompaction' }
  | { readonly _tag: 'ApplyBoundary'; readonly runId: RunId; readonly at: 'postTools' }
  | { readonly _tag: 'ApplyFinalAndStart'; readonly runId: RunId; readonly nextRunId?: RunId }
  | { readonly _tag: 'EndRun'; readonly runId: RunId; readonly status: 'done' | 'aborted' }
  | {
      readonly _tag: 'UpdateToolSlot';
      readonly runId: RunId;
      readonly toolCallId: ToolCallId;
      readonly slot: 'waiting' | 'running';
    }
  | { readonly _tag: 'SettleFailedRun'; readonly runId: RunId; readonly continueAfter: boolean }
  | {
      readonly _tag: 'SaveSwitchReceipt';
      readonly switchId: SwitchId;
      readonly seq: number;
      readonly phase: SwitchPhase | 'complete' | 'unchanged';
    }
  | { readonly _tag: 'ClearSwitchError'; readonly switchId: SwitchId }
  | { readonly _tag: 'AbortScope'; readonly operationId: string; readonly scope: 'owned' | 'all' }
  | { readonly _tag: 'ResumeHeld' }
  | { readonly _tag: 'SetPaused' }
  | { readonly _tag: 'MarkResumeOnStart' }
  | { readonly _tag: 'Revive' };

/** Work that runs after the actor permit is released. */
export type SideEffect =
  | { readonly _tag: 'Publish' }
  | { readonly _tag: 'Dispatch' }
  | { readonly _tag: 'CancelProviderTurn'; readonly runId: RunId }
  | { readonly _tag: 'OpenSwitchLatch' }
  | { readonly _tag: 'CloseSwitchLatch' }
  | { readonly _tag: 'CoalesceSwitch'; readonly switchId: SwitchId }
  | { readonly _tag: 'SupersedeCompaction'; readonly switchId: SwitchId }
  | { readonly _tag: 'CancelCompaction' }
  | { readonly _tag: 'QueueNextSwitch'; readonly switchId: SwitchId }
  | { readonly _tag: 'LaunchQueuedSwitch' }
  | { readonly _tag: 'EmitCompactionEnd' }
  | { readonly _tag: 'RunSettledHooks' }
  | { readonly _tag: 'ArmAutostop' }
  | { readonly _tag: 'StopCascade'; readonly operationId: string; readonly scope: 'owned' | 'all' }
  | { readonly _tag: 'WaitForReached' }
  | { readonly _tag: 'StopAutocompact' }
  | { readonly _tag: 'DisposeBridges' }
  | { readonly _tag: 'UpdateCard' };

export interface TransitionResult {
  readonly nextState: LifecycleState;
  readonly commitIntent: CommitIntent;
  readonly effects: ReadonlyArray<SideEffect>;
}

export type TransitionOutcome =
  | { readonly ok: true; readonly result: TransitionResult }
  | { readonly ok: false; readonly reason: LifecycleReason };

// Outcome builders shared by the transition table and its switch handlers.
export const NONE: CommitIntent = { _tag: 'None' };
export const PUBLISH: SideEffect = { _tag: 'Publish' };
export const idle: LifecycleState = { _tag: 'Idle' };

export const ok = (
  nextState: LifecycleState,
  commitIntent: CommitIntent = NONE,
  effects: ReadonlyArray<SideEffect> = [PUBLISH],
): TransitionOutcome => ({
  ok: true,
  result: { nextState, commitIntent, effects },
});
export const refuse = (reason: LifecycleReason): TransitionOutcome => ({
  ok: false,
  reason,
});
export const activeRunId = (state: LifecycleState): RunId | undefined => {
  switch (state._tag) {
    case 'Running':
    case 'Parked':
      return state.runId;
    case 'Compacting':
    case 'Switching':
    case 'Aborting':
      return state.runId;
    default:
      return undefined;
  }
};

/** True when automatic input must be held rather than start or wake a run (I4). */
export const automaticInputHeld = (ctx: LifecycleContext): boolean => ctx.stopped || ctx.paused || ctx.switchGate;

export const onSubmit = (
  state: LifecycleState,
  event: typeof Submit.Type,
  ctx: LifecycleContext,
): TransitionOutcome => {
  const runId = activeRunId(state);
  if (event.kind === 'steer' || event.kind === 'followUp' || event.kind === 'nextRun') {
    if (runId === undefined || state._tag === 'Aborting') {
      if (event.expectedRunId !== undefined) return refuse('TargetEnded');
      // No run: a steer or follow-up becomes a new turn, subject to the same fences as automatic input.
      return onSubmit(state, { ...event, kind: event.synthetic ? 'auto' : 'person' }, ctx);
    }
    if (event.expectedRunId !== undefined && event.expectedRunId !== runId) return refuse('TargetEnded');
    const placement = event.kind === 'steer' ? 'postTools' : 'final';
    const commit: CommitIntent = {
      _tag: 'AppendInbox',
      requestId: event.requestId,
      placement,
      ...(event.kind === 'steer' && event.expectedRunId !== undefined ? { expectedRunId: event.expectedRunId } : {}),
    };
    const effects: SideEffect[] = [PUBLISH];
    // D8: a steer arriving while the bridge streams with no Po tool may preempt the same run.
    if (event.kind === 'steer' && state._tag === 'Running' && state.phase === 'request' && ctx.bridgeStreaming) {
      effects.push({ _tag: 'CancelProviderTurn', runId: state.runId });
    }
    return ok(state, commit, effects);
  }
  if (runId !== undefined || state._tag === 'Aborting') {
    // A new turn while busy queues for the next final boundary.
    return ok(state, {
      _tag: 'AppendInbox',
      requestId: event.requestId,
      placement: 'final',
    });
  }
  if (event.kind === 'auto') {
    if (automaticInputHeld(ctx)) {
      if (event.synthetic)
        return ok(state, {
          _tag: 'DiscardSynthetic',
          requestId: event.requestId,
        });
      return ok(state, { _tag: 'StageHeld', requestId: event.requestId });
    }
    return ok(
      {
        _tag: 'Running',
        runId: event.requestId as unknown as RunId,
        phase: 'prepare',
      },
      { _tag: 'PlaceAndStart', requestId: event.requestId },
      [PUBLISH],
    );
  }
  // A person's explicit submit clears neither stop nor pause implicitly, but it is admitted while not paused.
  if (ctx.paused || ctx.switchGate) return ok(state, { _tag: 'StageHeld', requestId: event.requestId });
  return ok(
    {
      _tag: 'Running',
      runId: event.requestId as unknown as RunId,
      phase: 'prepare',
    },
    { _tag: 'PlaceAndStart', requestId: event.requestId },
    [PUBLISH],
  );
};

export const onBoundary = (
  state: LifecycleState,
  event: typeof Boundary.Type,
  ctx: LifecycleContext,
): TransitionOutcome => {
  if (state._tag !== 'Running' || state.runId !== event.runId) return refuse('TargetEnded');
  if (event.at === 'postTools') {
    if (ctx.switchBoundaryPending) {
      return ok(
        {
          _tag: 'Switching',
          switchId: '' as SwitchId,
          phase: 'compacting',
          seq: 0,
          queuedNext: false,
          retryable: true,
          runId: state.runId,
        },
        { _tag: 'ParkForSwitch', runId: state.runId },
        [PUBLISH, { _tag: 'OpenSwitchLatch' }],
      );
    }
    if (ctx.checkpointReady) {
      return ok({ _tag: 'Compacting', runId: state.runId }, { _tag: 'CommitCompaction' }, [
        PUBLISH,
        { _tag: 'EmitCompactionEnd' },
      ]);
    }
    if (ctx.steersWaiting) {
      return ok(
        { _tag: 'Running', runId: state.runId, phase: 'prepare' },
        { _tag: 'ApplyBoundary', runId: state.runId, at: 'postTools' },
      );
    }
    return ok({ _tag: 'Running', runId: state.runId, phase: 'prepare' }, NONE, []);
  }
  if (ctx.inboxHasUsers) {
    const nextRunId = event.nextRunId ?? state.runId;
    return ok(
      { _tag: 'Running', runId: nextRunId, phase: 'prepare' },
      {
        _tag: 'ApplyFinalAndStart',
        runId: state.runId,
        ...(event.nextRunId !== undefined ? { nextRunId: event.nextRunId } : {}),
      },
      [PUBLISH, { _tag: 'RunSettledHooks' }],
    );
  }
  return ok(idle, { _tag: 'EndRun', runId: state.runId, status: 'done' }, [
    PUBLISH,
    { _tag: 'RunSettledHooks' },
    { _tag: 'ArmAutostop' },
  ]);
};

export const onSettled = (
  state: LifecycleState,
  event: typeof Settled.Type,
  ctx: LifecycleContext,
): TransitionOutcome => {
  const runId = activeRunId(state);
  if (runId !== event.runId) return refuse('TargetEnded');
  if (state._tag === 'Aborting' || event.status === 'aborted') {
    return ok({ _tag: 'Paused', reason: 'stopped' }, { _tag: 'EndRun', runId: event.runId, status: 'aborted' });
  }
  if (event.status === 'done') {
    return ok(idle, { _tag: 'EndRun', runId: event.runId, status: 'done' }, [
      PUBLISH,
      { _tag: 'RunSettledHooks' },
      { _tag: 'ArmAutostop' },
    ]);
  }
  // Faulted or orphaned: Phase A settles; Phase B continues only for policy 'continue' with queued users.
  const continueAfter = ctx.afterFailedRun === 'continue' && ctx.inboxHasUsers && !automaticInputHeld(ctx);
  return ok(
    continueAfter ? { _tag: 'Running', runId: event.runId, phase: 'prepare' } : idle,
    { _tag: 'SettleFailedRun', runId: event.runId, continueAfter },
    [PUBLISH, { _tag: 'RunSettledHooks' }],
  );
};

export const onAbort = (state: LifecycleState, event: typeof Abort.Type): TransitionOutcome => {
  const commit: CommitIntent = {
    _tag: 'AbortScope',
    operationId: event.operationId,
    scope: event.scope,
  };
  const effects: SideEffect[] = [
    PUBLISH,
    { _tag: 'StopCascade', operationId: event.operationId, scope: event.scope },
    { _tag: 'WaitForReached' },
  ];
  if (state._tag === 'Aborting')
    return ok(
      event.scope === 'all' ? { ...state, scope: 'all' } : state,
      event.scope === 'all' ? commit : NONE,
      event.scope === 'all' ? effects : [],
    );
  const runId = activeRunId(state);
  if (runId === undefined && state._tag !== 'Switching' && state._tag !== 'Compacting') {
    // Nothing running: Stop still sets the stopped fence and cascades detached work for Stop all.
    return ok({ _tag: 'Paused', reason: 'stopped' }, commit, effects);
  }
  return ok(
    {
      _tag: 'Aborting',
      operationId: event.operationId,
      scope: event.scope,
      ...(runId !== undefined ? { runId } : {}),
    },
    commit,
    effects,
  );
};
