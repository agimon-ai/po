import { Effect, Exit } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { WorkflowBoundaryFailure } from '../../../src/dataTypes/workflowBoundaryFailure';
import { WorkflowLifecycleError } from '../../../src/dataTypes/WorkflowLifecycleError';
import { invokeWorkflow, runWorkflowBoundary } from '../../../src/services/workflowInvocation';

describe('workflowInvocation boundary', () => {
  it('succeeds through runWorkflowBoundary, passes options, and closes the tracing span with void', async () => {
    let spanExit: Exit.Exit<unknown, unknown> | undefined;
    const seenOptions: Array<unknown> = [];
    const controller = new AbortController();
    const outcome = await runWorkflowBoundary(
      {
        runExit: async (program, options) => {
          seenOptions.push(options);
          const exit = await Effect.runPromiseExit(program);
          spanExit = exit;
          return exit;
        },
      },
      'custom_operation',
      Effect.succeed({ secret: 'payload', ok: true }),
      { signal: controller.signal, detached: true },
    );
    expect(outcome).toEqual({ secret: 'payload', ok: true });
    expect(spanExit).toBeDefined();
    expect(Exit.isSuccess(spanExit!) && spanExit!.value).toBeUndefined();
    expect(seenOptions).toEqual([{ signal: controller.signal, detached: true }]);
  });

  it('unwraps WorkflowBoundaryFailure from typed failures and defects while keeping the span void', async () => {
    const domainError = new Error('domain boom');
    let failSpanExit: Exit.Exit<unknown, unknown> | undefined;
    await expect(
      runWorkflowBoundary(
        {
          runExit: async (program) => {
            const exit = await Effect.runPromiseExit(program);
            failSpanExit = exit;
            return exit;
          },
        },
        'validate',
        Effect.fail(new WorkflowBoundaryFailure({ cause: domainError })),
      ),
    ).rejects.toBe(domainError);
    expect(Exit.isSuccess(failSpanExit!) && failSpanExit!.value).toBeUndefined();

    const defectError = new Error('defect boom');
    let dieSpanExit: Exit.Exit<unknown, unknown> | undefined;
    await expect(
      runWorkflowBoundary(
        {
          runExit: async (program) => {
            const exit = await Effect.runPromiseExit(program);
            dieSpanExit = exit;
            return exit;
          },
        },
        'execute_step',
        Effect.die(new WorkflowBoundaryFailure({ cause: defectError })),
      ),
    ).rejects.toBe(defectError);
    expect(Exit.isSuccess(dieSpanExit!) && dieSpanExit!.value).toBeUndefined();
  });

  it('fails with WorkflowLifecycleError when interrupted before settlement', async () => {
    await expect(
      runWorkflowBoundary({ runExit: async () => Exit.interrupt() }, 'recover', Effect.succeed('never')),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof WorkflowLifecycleError && error.message === 'Workflow service is no longer available.',
    );

    await expect(
      invokeWorkflow({ runExit: async () => Exit.interrupt() }, 'recover', async () => 'never'),
    ).rejects.toThrow(WorkflowLifecycleError);
  });

  it('prefers a settled operationExit if invocation.runExit fails afterwards', async () => {
    const outcome = await runWorkflowBoundary(
      {
        runExit: async (program) => {
          await Effect.runPromiseExit(program);
          return Exit.fail(new WorkflowLifecycleError({ message: 'telemetry failure' })) as Exit.Exit<never, never>;
        },
      },
      'read_outcome',
      Effect.succeed('settled-value'),
    );
    expect(outcome).toBe('settled-value');
  });

  it('delegates invokeWorkflow through runWorkflowBoundary while preserving original rejections', async () => {
    const rejection = new Error('journal rejected');
    const run = vi.fn(async () => {
      throw rejection;
    });
    let spanExit: Exit.Exit<unknown, unknown> | undefined;
    await expect(
      invokeWorkflow(
        {
          runExit: async (program) => {
            const exit = await Effect.runPromiseExit(program);
            spanExit = exit;
            return exit;
          },
        },
        'launch',
        run,
      ),
    ).rejects.toBe(rejection);
    expect(run).toHaveBeenCalledTimes(1);
    expect(Exit.isSuccess(spanExit!) && spanExit!.value).toBeUndefined();
  });
});
