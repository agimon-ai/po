import type { PoCodemodeRun } from '@agimon-ai/po-core/codemode';
import type { PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';
import { describe, expect, it, vi } from 'vitest';

import { createStepOutcomeSession, type StepOutcomeBinding } from '../../../src/services/StepDecisionService';
import { createWorkflowNamespace, createWorkflowStepTools } from '../../../src/services/workflowNamespace';
import type { WorkflowOperations } from '../../../src/services/workflowOperations/type';
import type { WorkflowAttempt, WorkflowOutcome } from '../../../src/services/workflowStore/type';

/** One attempt bound to `step-session`, recording through the same fenced path the store enforces. */
function outcomeSession() {
  let attempt = {
    attemptId: 'a1',
    runId: 'r1',
    job: 'review',
    step: 'Review',
    retry: 0,
    state: 'running',
    sessionId: 'step-session',
    allowedRestartTargets: ['plan'],
    nudges: 0,
  } as unknown as WorkflowAttempt;
  const record = vi.fn(async (sessionId: string, outcome: WorkflowOutcome) => {
    if (sessionId !== attempt.sessionId) throw new Error('Only the session running this step may record its outcome.');
    attempt = { ...attempt, outcome };
    return attempt;
  });
  const binding: StepOutcomeBinding = {
    attemptId: 'a1',
    run: { runId: 'r1', runKey: 'k1', workspace: 'default' },
    job: 'review',
    step: 'Review',
    attempt: 1,
    restartTargets: ['plan'],
    required: true,
    nudgeCap: 3,
    bind: async () => undefined,
    read: async () => attempt,
    record,
    nudge: async () => true,
    context: async () => ({ brief: 'ship it' }),
  };
  return { session: createStepOutcomeSession(binding, () => attempt.sessionId), record };
}

function members(outcome = outcomeSession().session) {
  const namespace = createWorkflowNamespace({
    sessionId: 'step-session',
    cwd: '/repo',
    operations: {} as WorkflowOperations,
    outcome,
    assertAvailable: () => undefined,
  });
  const run: PoCodemodeRun = {
    sessionId: 'step-session',
    caller: 'main',
    signal: new AbortController().signal,
    onDispose: () => {},
  };
  return { namespace, members: namespace.bind(run) as Record<string, (input?: unknown) => Promise<unknown>> };
}

function tools(outcome = outcomeSession().session) {
  return Object.fromEntries(
    createWorkflowStepTools({ sessionId: 'step-session', outcome, assertAvailable: () => undefined }).map((tool) => [
      tool.name,
      (input: unknown, sessionId = 'step-session') =>
        tool.execute('call', input as never, undefined, undefined, { sessionId } as PoHeadlessExecutionContext),
    ]),
  );
}

describe('native workflow step outcomes', () => {
  it('offers no outcome members or tools to a session that is not a step', () => {
    const namespace = createWorkflowNamespace({
      sessionId: 's',
      cwd: '/repo',
      operations: {} as WorkflowOperations,
      assertAvailable: () => undefined,
    });
    expect(namespace.declarations).not.toContain('complete(');
    expect(createWorkflowStepTools({ sessionId: 's', assertAvailable: () => undefined })).toEqual([]);
  });

  it('declares and binds context, complete, fail and fix for a step session', () => {
    const { namespace, members: bound } = members();
    for (const name of ['context', 'complete', 'fail', 'fix']) expect(typeof bound[name]).toBe('function');
    expect(namespace.declarations).toContain('complete(');
    expect(Object.keys(tools()).sort()).toEqual([
      'workflow_context',
      'workflow_step_complete',
      'workflow_step_fail',
      'workflow_step_fix',
    ]);
  });

  it('records the same outcome through a member and through its direct tool', async () => {
    const viaMember = outcomeSession();
    const viaTool = outcomeSession();
    const memberView = await members(viaMember.session).members.fix({ restartFrom: 'plan', reason: 'missing step' });
    const toolResult = await tools(viaTool.session).workflow_step_fix!({ restartFrom: 'plan', reason: 'missing step' });
    expect(viaMember.record).toHaveBeenCalledWith('step-session', {
      kind: 'fix',
      restartFrom: 'plan',
      reason: 'missing step',
    });
    expect(viaTool.record.mock.calls).toEqual(viaMember.record.mock.calls);
    expect(toolResult.details).toEqual(memberView);
    expect(memberView).toMatchObject({ context: { brief: 'ship it' }, outcome: { kind: 'fix', restartFrom: 'plan' } });
  });

  it('refuses identity in input, invalid targets and calls from another session', async () => {
    const { session, record } = outcomeSession();
    const bound = members(session).members;
    await expect(bound.complete({ sessionId: 'forged' })).rejects.toThrow();
    await expect(bound.fix({ restartFrom: 'deploy', reason: 'x' })).rejects.toThrow('Valid targets: plan');
    await expect(tools(session).workflow_step_fail!({ reason: 'x' }, 'other-session')).rejects.toThrow(
      'belong to another session',
    );
    expect(record).not.toHaveBeenCalled();
  });

  it('reads the step view without recording anything', async () => {
    const { session, record } = outcomeSession();
    await expect(members(session).members.context()).resolves.toMatchObject({
      run: { runKey: 'k1' },
      job: 'review',
      step: 'Review',
      restartTargets: ['plan'],
      required: true,
    });
    expect(record).not.toHaveBeenCalled();
  });
});
