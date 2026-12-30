import { describe, expect, it } from 'vitest';

import {
  type LifecycleContext,
  type LifecycleEvent,
  type LifecycleState,
  type RequestId,
  type RunId,
  type SwitchId,
  type ToolCallId,
  automaticInputHeld,
  decodeLifecycleEvent,
  defaultLifecycleContext,
  transition,
} from '../../src/schemas/conversationLifecycle';

const run = 'run-1' as RunId;
const req = (id: string) => id as RequestId;
const sw = 'sw-1' as SwitchId;
const ctx = (patch: Partial<LifecycleContext> = {}): LifecycleContext => ({ ...defaultLifecycleContext, ...patch });
const running = (phase: 'prepare' | 'request' | 'tools' = 'tools'): LifecycleState => ({
  _tag: 'Running',
  runId: run,
  phase,
});

const step = (state: LifecycleState, event: LifecycleEvent, c = ctx()) => {
  const out = transition(state, event, c);
  if (!out.ok) throw new Error('refused: ' + out.reason);
  return out.result;
};

describe('conversation lifecycle transition table', () => {
  it('starts a run for a person submit when idle', () => {
    const r = step({ _tag: 'Idle' }, { _tag: 'Submit', kind: 'person', requestId: req('a') });
    expect(r.nextState._tag).toBe('Running');
    expect(r.commitIntent._tag).toBe('PlaceAndStart');
  });

  it('holds automatic input while stopped, paused or switch gated (I4)', () => {
    for (const fence of [{ stopped: true }, { paused: true }, { switchGate: true }]) {
      const r = step({ _tag: 'Idle' }, { _tag: 'Submit', kind: 'auto', requestId: req('a') }, ctx(fence));
      expect(r.nextState._tag).toBe('Idle');
      expect(r.commitIntent._tag).toBe('StageHeld');
      expect(r.effects.some((e) => e._tag === 'Dispatch')).toBe(false);
    }
  });

  it('discards synthetic autocompact resume steers while fenced (D2)', () => {
    const r = step(
      { _tag: 'Idle' },
      { _tag: 'Submit', kind: 'auto', requestId: req('a'), synthetic: true },
      ctx({ stopped: true }),
    );
    expect(r.commitIntent._tag).toBe('DiscardSynthetic');
  });

  it('appends steers to the inbox and never bypasses po-agent (I1)', () => {
    const r = step(running(), { _tag: 'Submit', kind: 'steer', requestId: req('s') });
    expect(r.commitIntent).toEqual({ _tag: 'AppendInbox', requestId: 's', placement: 'postTools' });
    expect(r.nextState).toEqual(running());
  });

  it('requests provider cancel for a steer while the bridge streams (D8)', () => {
    const r = step(
      running('request'),
      { _tag: 'Submit', kind: 'steer', requestId: req('s') },
      ctx({ bridgeStreaming: true }),
    );
    expect(r.effects).toContainEqual({ _tag: 'CancelProviderTurn', runId: run });
  });

  it('refuses a targeted steer for an ended run', () => {
    const out = transition(
      running(),
      { _tag: 'Submit', kind: 'steer', requestId: req('s'), expectedRunId: 'other' as RunId },
      ctx(),
    );
    expect(out).toEqual({ ok: false, reason: 'TargetEnded' });
  });

  it('places follow-ups at final only', () => {
    const r = step(running(), { _tag: 'Submit', kind: 'followUp', requestId: req('f') });
    expect(r.commitIntent).toMatchObject({ _tag: 'AppendInbox', placement: 'final' });
  });

  it('preempts the same run id for a waiting steer', () => {
    const r = step(running('request'), { _tag: 'PreemptForSteer', runId: run }, ctx({ steersWaiting: true }));
    expect(r.nextState).toEqual({ _tag: 'Running', runId: run, phase: 'prepare' });
    expect(r.commitIntent).toEqual({ _tag: 'PreemptRun', runId: run });
  });

  it('parks for a pending switch at postTools before compaction', () => {
    const r = step(
      running(),
      { _tag: 'Boundary', runId: run, at: 'postTools' },
      ctx({ switchBoundaryPending: true, checkpointReady: true }),
    );
    expect(r.nextState._tag).toBe('Switching');
    expect(r.commitIntent._tag).toBe('ParkForSwitch');
  });

  it('commits compaction at postTools when the checkpoint is ready', () => {
    const r = step(running(), { _tag: 'Boundary', runId: run, at: 'postTools' }, ctx({ checkpointReady: true }));
    expect(r.nextState._tag).toBe('Compacting');
  });

  it('continues with a new run at final when the inbox has users, else ends', () => {
    const next = step(
      running(),
      { _tag: 'Boundary', runId: run, at: 'final', nextRunId: 'run-2' as RunId },
      ctx({ inboxHasUsers: true }),
    );
    expect(next.nextState).toEqual({ _tag: 'Running', runId: 'run-2', phase: 'prepare' });
    const done = step(running(), { _tag: 'Boundary', runId: run, at: 'final' });
    expect(done.nextState._tag).toBe('Idle');
    expect(done.effects).toContainEqual({ _tag: 'ArmAutostop' });
  });

  it('parks and unparks tool slots', () => {
    const tc = 't1' as ToolCallId;
    const parked = step(running(), { _tag: 'Park', runId: run, toolCallId: tc, requestId: req('p') });
    expect(parked.nextState._tag).toBe('Parked');
    const back = step(parked.nextState, { _tag: 'Unpark', runId: run, toolCallId: tc });
    expect(back.nextState).toEqual(running('tools'));
  });

  it('stops: abort commits a non-blocking scope mark and cascades outside the permit', () => {
    const r = step(running(), { _tag: 'Abort', operationId: 'op', scope: 'owned' });
    expect(r.nextState._tag).toBe('Aborting');
    expect(r.commitIntent).toEqual({ _tag: 'AbortScope', operationId: 'op', scope: 'owned' });
    expect(r.effects.map((e) => e._tag)).toEqual(['Publish', 'StopCascade', 'WaitForReached']);
    const settled = step(r.nextState, { _tag: 'Settled', runId: run, status: 'aborted' }, ctx({ stopped: true }));
    expect(settled.nextState).toEqual({ _tag: 'Paused', reason: 'stopped' });
    const resumed = step(settled.nextState, { _tag: 'Resume' }, ctx({ stopped: true }));
    expect(resumed.commitIntent._tag).toBe('ResumeHeld');
    expect(resumed.nextState._tag).toBe('Idle');
  });

  it('settles failed runs with continue only under the continue policy', () => {
    const c = step(running(), { _tag: 'Settled', runId: run, status: 'faulted' }, ctx({ inboxHasUsers: true }));
    expect(c.commitIntent).toEqual({ _tag: 'SettleFailedRun', runId: run, continueAfter: true });
    const k = step(
      running(),
      { _tag: 'Settled', runId: run, status: 'faulted' },
      ctx({ inboxHasUsers: true, afterFailedRun: 'keep' }),
    );
    expect(k.commitIntent).toEqual({ _tag: 'SettleFailedRun', runId: run, continueAfter: false });
    expect(k.nextState._tag).toBe('Idle');
  });

  describe('settings switch (I7)', () => {
    const req1: LifecycleEvent = { _tag: 'SwitchRequest', switchId: sw, axes: ['model'], cancelsOut: false };
    it('coalesces during waiting and never refuses as busy', () => {
      let s = step({ _tag: 'Idle' }, req1).nextState;
      for (let i = 0; i < 50; i++) {
        const out = transition(
          s,
          { _tag: 'SwitchRequest', switchId: sw, axes: ['mode', 'fast'], cancelsOut: false },
          ctx(),
        );
        expect(out.ok).toBe(true);
        if (out.ok) s = out.result.nextState;
      }
      expect(s).toMatchObject({ _tag: 'Switching', phase: 'waiting', seq: 51 });
    });
    it('collapses a cancel-out to unchanged and opens the gate', () => {
      const s = step({ _tag: 'Idle' }, req1).nextState;
      const r = step(s, { _tag: 'SwitchRequest', switchId: sw, axes: [], cancelsOut: true });
      expect(r.nextState._tag).toBe('Idle');
      expect(r.commitIntent).toMatchObject({ phase: 'unchanged' });
      expect(r.effects).toContainEqual({ _tag: 'OpenSwitchLatch' });
    });
    it('supersedes compaction and cancels it on a cancel-out', () => {
      const s = step(step({ _tag: 'Idle' }, req1).nextState, {
        _tag: 'SwitchPhase',
        switchId: sw,
        phase: 'compacting',
      }).nextState;
      const superseded = step(s, req1);
      expect(superseded.effects).toContainEqual({ _tag: 'SupersedeCompaction', switchId: sw });
      expect(superseded.nextState).toMatchObject({ phase: 'waiting' });
      const preference = step(s, {
        _tag: 'SwitchRequest',
        switchId: sw,
        axes: ['thinking', 'fast'],
        cancelsOut: false,
      });
      expect(preference.nextState).toMatchObject({ phase: 'compacting' });
      expect(preference.effects).toContainEqual({ _tag: 'CoalesceSwitch', switchId: sw });
      expect(step(s, { ...req1, cancelsOut: true } as LifecycleEvent).effects).toContainEqual({
        _tag: 'CancelCompaction',
      });
    });
    it('queues latest-wins next during applying and launches it after complete', () => {
      let s = step({ _tag: 'Idle' }, req1).nextState;
      s = step(s, { _tag: 'SwitchPhase', switchId: sw, phase: 'applying' }).nextState;
      s = step(s, req1).nextState;
      s = step(s, req1).nextState;
      expect(s).toMatchObject({ queuedNext: true });
      const done = step(s, { _tag: 'SwitchPhase', switchId: sw, phase: 'complete' });
      expect(done.effects).toContainEqual({ _tag: 'LaunchQueuedSwitch' });
    });
    it('releases the gate on non-retryable failure and on dismiss', () => {
      const s = step({ _tag: 'Idle' }, req1).nextState;
      const hard = step(s, { _tag: 'SwitchPhase', switchId: sw, phase: 'failed', retryable: false });
      expect(hard.nextState._tag).toBe('Idle');
      expect(hard.effects).toContainEqual({ _tag: 'OpenSwitchLatch' });
      const soft = step(s, { _tag: 'SwitchPhase', switchId: sw, phase: 'failed', retryable: true });
      expect(soft.nextState).toMatchObject({ phase: 'failed' });
      const dismissed = step(soft.nextState, { _tag: 'SwitchDismiss', switchId: sw });
      expect(dismissed.nextState._tag).toBe('Idle');
      expect(dismissed.effects).toContainEqual({ _tag: 'OpenSwitchLatch' });
    });
    it('rejects late compaction after applying and late completion after failure', () => {
      const waiting = step({ _tag: 'Idle' }, req1).nextState;
      const applying = step(waiting, { _tag: 'SwitchPhase', switchId: sw, phase: 'applying' }).nextState;
      const failed = step(applying, { _tag: 'SwitchPhase', switchId: sw, phase: 'failed', retryable: true }).nextState;
      for (const [state, phase] of [
        [applying, 'compacting'],
        [failed, 'complete'],
      ] as const) {
        expect(transition(state, { _tag: 'SwitchPhase', switchId: sw, phase })).toEqual({
          ok: false,
          reason: 'SwitchStale',
        });
      }
    });

    it('seq is strictly monotonic across phases', () => {
      let s = step({ _tag: 'Idle' }, req1).nextState;
      const seqs: number[] = [];
      for (const e of [
        req1,
        { _tag: 'SwitchPhase', switchId: sw, phase: 'compacting' },
        req1,
        { _tag: 'SwitchPhase', switchId: sw, phase: 'applying' },
      ] as LifecycleEvent[]) {
        s = step(s, e).nextState;
        if (s._tag === 'Switching') seqs.push(s.seq);
      }
      expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
      expect(new Set(seqs).size).toBe(seqs.length);
    });
  });

  it('shutdown marks resumeOnStart and stops autocompact before disposing bridges', () => {
    const r = step({ _tag: 'Idle' }, { _tag: 'Shutdown', onlyIfIdle: true });
    expect(r.commitIntent._tag).toBe('MarkResumeOnStart');
    expect(r.effects.map((e) => e._tag)).toEqual(['Publish', 'StopAutocompact', 'DisposeBridges']);
    expect(transition(running(), { _tag: 'Shutdown', onlyIfIdle: true }, ctx()).ok).toBe(false);
  });

  it('wake and revive hold delivery for a stopped dormant session (D3)', () => {
    const r = step({ _tag: 'Dormant' }, { _tag: 'Revive', reason: 'feedback' }, ctx({ stopped: true }));
    expect(r.nextState).toEqual({ _tag: 'Paused', reason: 'stopped' });
    expect(r.effects.some((e) => e._tag === 'Dispatch')).toBe(false);
    expect(automaticInputHeld(ctx({ stopped: true }))).toBe(true);
  });

  it('at most one active run: random interleavings never produce two runs (I2) or throw', () => {
    let seed = 7;
    const rnd = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % n;
    };
    const events = (s: LifecycleState): LifecycleEvent[] => {
      const id = s._tag === 'Running' || s._tag === 'Parked' ? s.runId : run;
      return [
        { _tag: 'Submit', kind: 'person', requestId: req('r' + rnd(1000)) },
        { _tag: 'Submit', kind: 'auto', requestId: req('a' + rnd(1000)) },
        { _tag: 'Submit', kind: 'steer', requestId: req('s' + rnd(1000)) },
        { _tag: 'Boundary', runId: id, at: rnd(2) ? 'final' : 'postTools' },
        { _tag: 'Abort', operationId: 'op', scope: 'owned' },
        { _tag: 'Settled', runId: id, status: 'aborted' },
        { _tag: 'Resume' },
        { _tag: 'SwitchRequest', switchId: sw, axes: ['model'], cancelsOut: rnd(3) === 0 },
        {
          _tag: 'SwitchPhase',
          switchId: sw,
          phase: (['compacting', 'applying', 'complete', 'failed'] as const)[rnd(4)],
        },
        { _tag: 'SwitchDismiss', switchId: sw },
        { _tag: 'CompactionStart' },
        { _tag: 'CompactionEnd', ok: true },
      ];
    };
    let s: LifecycleState = { _tag: 'Idle' };
    let c = ctx();
    for (let i = 0; i < 1000; i++) {
      const list = events(s);
      const e = list[rnd(list.length)] as LifecycleEvent;
      const out = transition(s, e, c);
      if (out.ok) {
        s = out.result.nextState;
        if (out.result.commitIntent._tag === 'AbortScope') c = { ...c, stopped: true };
        if (out.result.commitIntent._tag === 'ResumeHeld') c = { ...c, stopped: false };
      }
      expect(['Idle', 'Running', 'Parked', 'Compacting', 'Switching', 'Aborting', 'Paused', 'Dormant']).toContain(
        s._tag,
      );
    }
  });

  it('decodes events through the portable schema', () => {
    expect(decodeLifecycleEvent({ _tag: 'Abort', operationId: 'po.stop_all', scope: 'all' })).toEqual({
      _tag: 'Abort',
      operationId: 'po.stop_all',
      scope: 'all',
    });
    expect(() => decodeLifecycleEvent({ _tag: 'Nope' })).toThrow();
  });
});
