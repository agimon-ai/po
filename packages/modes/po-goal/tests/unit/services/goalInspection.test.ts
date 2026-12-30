import { assertCodemodeContract } from '@agimon-ai/po-codemode/testing';
import { describe, expect, it, vi } from 'vitest';

import {
  bindGoalInspectionNamespace,
  createGoalInspectionNamespace,
  GOAL_INSPECTION_MEMBER_NAME,
  GOAL_INSPECTION_NAMESPACE_NAME,
  projectGoalInspection,
} from '../../../src/services/goalInspection';
import type { ActiveGoal } from '../../../src/types/goal';

function makeGoal(overrides: Partial<ActiveGoal> = {}): ActiveGoal {
  return {
    id: 'goal-1',
    text: 'Ship the read-only goal inspection projection safely',
    status: 'active',
    startedAt: 1_000,
    updatedAt: 2_000,
    iteration: 3,
    tokenBudget: 100_000,
    tokensUsed: 25_000,
    timeUsedSeconds: 120,
    baselineTokens: 5_000,
    automaticModelTurns: 2,
    toolFreeRepeatCount: 0,
    criteria: [
      { id: 'c1', text: 'Projection returns detached objects' },
      { id: 'c2', text: 'Excludes mutating actions' },
    ],
    ...overrides,
  };
}

describe('projectGoalInspection', () => {
  it('returns empty snapshot when no goal exists or goal is complete', () => {
    expect(projectGoalInspection({ goal: undefined })).toEqual({ present: false, goal: null });
    expect(projectGoalInspection({ goal: makeGoal({ status: 'complete' }) })).toEqual({
      present: false,
      goal: null,
    });
  });

  it('projects active goal with unreviewed criteria as unmet and no continuation', () => {
    const goal = makeGoal();
    const snapshot = projectGoalInspection({ goal });
    expect(snapshot.present).toBe(true);
    expect(snapshot.goal).not.toBeNull();
    expect(snapshot.goal?.goalId).toBe('goal-1');
    expect(snapshot.goal?.status).toBe('active');
    expect(snapshot.goal?.criteriaTotal).toBe(2);
    expect(snapshot.goal?.unmetCriteria).toEqual([
      { id: 'c1', text: 'Projection returns detached objects' },
      { id: 'c2', text: 'Excludes mutating actions' },
    ]);
    expect(snapshot.goal?.criteriaVerification).toBe('none');
    expect(snapshot.goal?.continuation).toEqual({
      active: false,
      idleConsumed: false,
      pendingCheck: false,
      completionInProgress: false,
      completionDeferred: false,
    });
    expect(snapshot.goal?.budget).toEqual({
      tokensUsed: 25_000,
      tokenBudget: 100_000,
      timeUsedSeconds: 120,
    });
  });

  it('projects failed criteria from lastReview and marks accepted reviews with zero unmet', () => {
    const failed = projectGoalInspection({
      goal: makeGoal({
        lastReview: {
          action: 'complete',
          accepted: false,
          score: 6,
          verdict: 'missing proof for c2',
          failedCriteria: ['c2'],
          at: 3_000,
        },
      }),
    });
    expect(failed.goal?.criteriaVerification).toBe('failed');
    expect(failed.goal?.unmetCriteria).toEqual([{ id: 'c2', text: 'Excludes mutating actions' }]);

    const accepted = projectGoalInspection({
      goal: makeGoal({
        lastReview: {
          action: 'complete',
          accepted: true,
          score: 9,
          verdict: 'verified',
          at: 4_000,
        },
      }),
    });
    expect(accepted.goal?.criteriaVerification).toBe('accepted');
    expect(accepted.goal?.unmetCriteria).toEqual([]);
  });

  it('marks continuation active when idleConsumed, pendingCheck, or completionInProgress on active goal', () => {
    expect(projectGoalInspection({ goal: makeGoal({ idleConsumed: true }) }).goal?.continuation.active).toBe(true);
    expect(projectGoalInspection({ goal: makeGoal(), pendingCheck: true }).goal?.continuation.active).toBe(true);
    expect(projectGoalInspection({ goal: makeGoal(), completionInProgress: true }).goal?.continuation.active).toBe(
      true,
    );
    expect(
      projectGoalInspection({ goal: makeGoal({ status: 'paused', idleConsumed: true }) }).goal?.continuation.active,
    ).toBe(false);
  });

  it('projects bounded blocker summary without raw evidence blob', () => {
    const snapshot = projectGoalInspection({
      goal: makeGoal({
        status: 'blocked',
        blocker: {
          reason: 'Waiting for upstream CI fix',
          evidence: 'very long raw evidence should not be copied into summary',
          references: ['ref-1', 'ref-2'],
        },
      }),
    });
    expect(snapshot.goal?.blockerSummary).toEqual({
      reason: 'Waiting for upstream CI fix',
      references: ['ref-1', 'ref-2'],
    });
    expect('evidence' in (snapshot.goal?.blockerSummary ?? {})).toBe(false);
  });

  it('returns detached objects so caller mutation does not affect source goal', () => {
    const goal = makeGoal();
    const snapshot = projectGoalInspection({ goal });
    expect(snapshot.goal).not.toBeNull();
    (snapshot.goal!.unmetCriteria as Array<{ id: string; text: string }>)[0]!.text = 'mutated';
    expect(goal.criteria![0]!.text).toBe('Projection returns detached objects');
  });
});

describe('createGoalInspectionNamespace', () => {
  it('passes codemode contract and exposes only read-only inspect member', () => {
    const run = {
      store: {},
      assertAvailable() {},
      sessionId: 's1',
      caller: 'main',
      signal: new AbortController().signal,
      onDispose() {},
    } as const;
    const namespace = createGoalInspectionNamespace({
      sessionId: 's1',
      isLive: () => true,
      inspect: () => projectGoalInspection({ goal: makeGoal() }),
    });

    expect(namespace.name).toBe(GOAL_INSPECTION_NAMESPACE_NAME);
    expect(namespace.portable).toBe(true);
    expect(namespace.approval).toBeUndefined();
    expect(namespace.access).toEqual({
      caller: 'main',
      childScope: 'session-only',
      effect: 'read',
      members: {
        [GOAL_INSPECTION_MEMBER_NAME]: { effect: 'read', forkReadonly: 'steering' },
      },
    });
    assertCodemodeContract({ namespace, run });

    const bound = namespace.bind(run as never) as Record<string, unknown>;
    expect(Object.keys(bound)).toEqual(['inspect']);
    expect(bound.resume).toBeUndefined();
    expect(bound.complete).toBeUndefined();
    expect(bound.block).toBeUndefined();
    expect(bound.admin).toBeUndefined();
  });

  it('rejects wrong session, background calls, aborted signal, and inactive bindings', async () => {
    const namespace = createGoalInspectionNamespace({
      sessionId: 's1',
      isLive: () => true,
      inspect: () => projectGoalInspection({ goal: makeGoal() }),
    });
    expect(() =>
      namespace.bind({
        store: {},
        assertAvailable() {},
        sessionId: 'other',
        caller: 'main',
        signal: new AbortController().signal,
        onDispose() {},
      } as never),
    ).toThrow(/another session/i);

    const bgBound = namespace.bind({
      store: {},
      assertAvailable() {},
      sessionId: 's1',
      caller: 'main',
      background: true,
      signal: new AbortController().signal,
      onDispose() {},
    } as never) as { inspect: () => Promise<unknown> };
    await expect(bgBound.inspect()).rejects.toThrow(/foreground/i);

    const controller = new AbortController();
    const abortBound = namespace.bind({
      store: {},
      assertAvailable() {},
      sessionId: 's1',
      caller: 'main',
      signal: controller.signal,
      onDispose() {},
    } as never) as { inspect: () => Promise<unknown> };
    controller.abort();
    await expect(abortBound.inspect()).rejects.toThrow();

    let live = true;
    const liveNamespace = createGoalInspectionNamespace({
      sessionId: 's1',
      isLive: () => live,
      inspect: () => projectGoalInspection({ goal: makeGoal() }),
    });
    const liveBound = liveNamespace.bind({
      store: {},
      assertAvailable() {},
      sessionId: 's1',
      caller: 'main',
      signal: new AbortController().signal,
      onDispose() {},
    } as never) as { inspect: () => Promise<unknown> };
    live = false;
    await expect(liveBound.inspect()).rejects.toThrow(/no longer active/i);
  });

  it('allows only main and fork-readonly callers and denies child, unmarked, and disposed callers', async () => {
    const namespace = createGoalInspectionNamespace({
      sessionId: 's1',
      isLive: () => true,
      inspect: () => projectGoalInspection({ goal: makeGoal() }),
    });

    const mainBound = namespace.bind({
      store: {},
      assertAvailable() {},
      sessionId: 's1',
      caller: 'main',
      signal: new AbortController().signal,
      onDispose() {},
    } as never) as { inspect: () => Promise<{ present: boolean; goal: { goalId: string } | null }> };
    await expect(mainBound.inspect()).resolves.toMatchObject({ present: true, goal: { goalId: 'goal-1' } });

    let onRunDispose: (() => void) | undefined;
    const forkBound = namespace.bind({
      store: {},
      assertAvailable() {},
      sessionId: 's1',
      caller: 'fork-readonly',
      signal: new AbortController().signal,
      onDispose(fn: () => void) {
        onRunDispose = fn;
      },
    } as never) as { inspect: () => Promise<{ present: boolean; goal: { goalId: string } | null }> };
    await expect(forkBound.inspect()).resolves.toMatchObject({ present: true, goal: { goalId: 'goal-1' } });

    onRunDispose?.();
    await expect(forkBound.inspect()).rejects.toThrow(/no longer active/i);

    expect(() =>
      namespace.bind({
        store: {},
        assertAvailable() {},
        sessionId: 's1',
        caller: 'child',
        signal: new AbortController().signal,
        onDispose() {},
      } as never),
    ).toThrow(/main and fork-readonly/i);

    expect(() =>
      namespace.bind({
        store: {},
        assertAvailable() {},
        sessionId: 's1',
        signal: new AbortController().signal,
        onDispose() {},
      } as never),
    ).toThrow(/main and fork-readonly/i);

    const mutableRun: {
      store: object;
      assertAvailable: () => void;
      sessionId: string;
      caller?: 'main' | 'child' | 'fork-readonly';
      signal: AbortSignal;
      onDispose: () => void;
    } = {
      store: {},
      assertAvailable() {},
      sessionId: 's1',
      caller: 'fork-readonly',
      signal: new AbortController().signal,
      onDispose() {},
    };
    const mutableBound = namespace.bind(mutableRun as never) as { inspect: () => Promise<unknown> };
    mutableRun.caller = 'child';
    await expect(mutableBound.inspect()).rejects.toThrow(/main and fork-readonly/i);
    mutableRun.caller = undefined;
    await expect(mutableBound.inspect()).rejects.toThrow(/main and fork-readonly/i);
  });

  it('registers via scope.follow, denies captured callers after dispose, and disposes cleanly', async () => {
    const dispose = vi.fn();
    let registeredNamespace: ReturnType<typeof createGoalInspectionNamespace> | undefined;
    let teardown: (() => void) | undefined;
    const scope = {
      follow: vi.fn((_contract: unknown, onReady: (service: unknown) => () => void) => {
        teardown = onReady({
          register: vi.fn((_source: string, namespace: ReturnType<typeof createGoalInspectionNamespace>) => {
            registeredNamespace = namespace;
            return { dispose };
          }),
        });
        return () => teardown?.();
      }),
    };
    const stop = bindGoalInspectionNamespace(scope as never, {
      sessionId: 's1',
      isLive: () => true,
      inspect: () => projectGoalInspection({ goal: makeGoal() }),
    });
    expect(scope.follow).toHaveBeenCalledTimes(1);
    const captured = registeredNamespace!.bind({
      store: {},
      assertAvailable() {},
      sessionId: 's1',
      caller: 'fork-readonly',
      signal: new AbortController().signal,
      onDispose() {},
    } as never) as { inspect: () => Promise<{ present: boolean }> };
    await expect(captured.inspect()).resolves.toMatchObject({ present: true });
    stop();
    expect(dispose).toHaveBeenCalledTimes(1);
    await expect(captured.inspect()).rejects.toThrow(/no longer active/i);
  });
});
