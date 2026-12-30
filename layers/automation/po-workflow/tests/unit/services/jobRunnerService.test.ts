import { tmpdir } from 'node:os';

import { Clock, Deferred, Effect, Exit, Fiber, Layer } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it, vi } from 'vitest';

import { WorkflowAuthorizationError } from '../../../src/dataTypes/WorkflowAuthorizationError';
import { WorkflowInterruptedError, WorkflowParkedError } from '../../../src/dataTypes/workflowInterruptedErrors';
import { WorkflowStoreError } from '../../../src/dataTypes/WorkflowStoreError';
import type { Job } from '../../../src/schemas/workflowEngine';
import { JobRunnerLayer, JobRunnerService } from '../../../src/services/JobRunnerService';
import { RunDirectoryService } from '../../../src/services/RunDirectoryService';
import { StepRunnerService } from '../../../src/services/StepRunnerService';
import { WorkflowContentService } from '../../../src/services/workflowContent';
import {
  JobRunner,
  RunDirectory as RunDirectoryTag,
  StepRunner,
  WorkflowParser,
  WorkflowRuntimeEnv,
} from '../../../src/services/workflowLayers';
import { WorkflowParserService } from '../../../src/services/WorkflowParserService';
import { WorkflowProgressService } from '../../../src/services/WorkflowProgressService';
import { makeKeyedSemaphore } from '../../../src/services/workflowRuntime/concurrency';
import type { WorkflowFence } from '../../../src/services/workflowStore/type';
import { createTestWorkflowRuntime } from '../../helpers/workflowRuntime';

function createSilentLogger() {
  const lines: string[] = [];
  return {
    logger: {
      info: (msg: string) => lines.push(msg),
      warn: (msg: string) => lines.push(msg),
      error: (msg: string) => lines.push(msg),
    },
    lines,
  };
}

function createRuntime() {
  const root = tmpdir();
  return createTestWorkflowRuntime({
    cwd: process.cwd(),
    homeDirectory: root,
    temporaryDirectory: root,
    baseEnvironment: { HOME: root, TMPDIR: root },
  });
}

function createJobRunner() {
  const runtime = createRuntime();
  const parser = new WorkflowParserService(runtime);
  const { logger } = createSilentLogger();
  const stepRunner = new StepRunnerService(runtime, parser, logger);
  const jobRunner = new JobRunnerService(runtime, parser, stepRunner, logger);
  return { runtime, parser, stepRunner, jobRunner, logger };
}

function createContext(allJobs: Record<string, Job>, workflowEnv: Record<string, string> = {}) {
  return {
    inputs: new Map<string, string>(),
    secrets: new Map<string, string>(),
    workflowEnv,
    jobOrder: Object.keys(allJobs),
    allJobs,
  };
}

type ParallelGroupAccess = {
  runParallelGroupEffect(
    steps: Job['steps'],
    groupName: string,
    started: () => Promise<void> | void,
    context: Parameters<StepRunnerService['runStep']>[1],
    optionsFor: (step: Job['steps'][number]) => Parameters<StepRunnerService['runStep']>[2],
    onDecision: () => void,
    progress: WorkflowProgressService,
    jobName: string,
    group: { journal: { epoch: string; job: string }; matrixIndex: number; attempt: number; slot: string },
  ): Effect.Effect<boolean, unknown>;
};

describe('JobRunnerService (Step 3.3)', () => {
  it('settles all parallel steps and merges WorkflowParkedError.steps deterministically with TestClock', async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const clock = yield* TestClock.make();
          const { jobRunner, stepRunner } = createJobRunner();
          const fork = stepRunner.fork.bind(stepRunner);
          const released: string[] = [];
          const started: string[] = [];

          const d0 = yield* Deferred.make<void>();
          const d1 = yield* Deferred.make<void>();
          const d2 = yield* Deferred.make<void>();
          const gates = new Map([
            ['alpha', d0],
            ['beta', d1],
            ['gamma', d2],
          ]);
          const run = Effect.runPromiseWith(yield* Effect.context<never>());

          vi.spyOn(stepRunner, 'release').mockImplementation((runner) => {
            released.push(runnerName.get(runner) ?? 'unknown');
          });
          const runnerName = new WeakMap<StepRunnerService, string>();
          vi.spyOn(stepRunner, 'fork').mockImplementation((name) => {
            const runner = fork(name);
            runnerName.set(runner, name);
            vi.spyOn(runner, 'runStep').mockImplementation(async () => {
              started.push(name);
              await run(Deferred.await(gates.get(name)!));
              throw new WorkflowParkedError({
                steps: [{ stepName: name, sessionId: name, approvalIds: [`approval-${name}`], timeoutAttempt: 0 }],
              });
            });
            return runner;
          });

          const steps = [
            { name: 'alpha', run: 'true' },
            { name: 'beta', run: 'true' },
            { name: 'gamma', run: 'true' },
          ];
          const fiber = yield* Effect.forkChild(
            Effect.provideService(
              (jobRunner as unknown as ParallelGroupAccess).runParallelGroupEffect(
                steps,
                'checks',
                () => undefined,
                { inputs: new Map(), matrix: {}, secrets: new Map(), env: {} },
                () => ({ dryRun: false, continueOnError: false, workflowDir: '/tmp', maxRetries: 1 }),
                () => undefined,
                new WorkflowProgressService(undefined),
                'checks',
                { journal: { epoch: 'ep-1', job: 'checks' }, matrixIndex: 0, attempt: 1, slot: 'steps/0' },
              ),
              Clock.Clock,
              clock,
            ),
          );

          yield* clock.adjust(0);
          expect(started).toEqual(['alpha', 'beta', 'gamma']);
          expect(released).toEqual([]);

          // Release first step only; siblings must remain running and group must not fail-fast.
          yield* Deferred.succeed(d0, undefined);
          yield* clock.adjust(10);
          expect(released).toContain('alpha');
          expect(fiber.pollUnsafe()).toBeUndefined();

          yield* Deferred.succeed(d1, undefined);
          yield* clock.adjust(20);
          expect(released).toContain('beta');
          expect(fiber.pollUnsafe()).toBeUndefined();

          yield* Deferred.succeed(d2, undefined);
          const exit = yield* Fiber.await(fiber);
          expect(released.sort()).toEqual(['alpha', 'beta', 'gamma']);
          expect(Exit.isFailure(exit)).toBe(true);
          if (Exit.isFailure(exit)) {
            const failure = exit.cause.reasons[0];
            expect(failure?._tag).toBe('Fail');
            if (failure?._tag === 'Fail') {
              expect(failure.error).toBeInstanceOf(WorkflowParkedError);
              const parked = failure.error as WorkflowParkedError;
              expect(parked.steps).toEqual([
                {
                  stepName: 'alpha',
                  sessionId: 'alpha',
                  approvalIds: ['approval-alpha'],
                  timeoutAttempt: 0,
                  slot: 'steps/0/0',
                },
                {
                  stepName: 'beta',
                  sessionId: 'beta',
                  approvalIds: ['approval-beta'],
                  timeoutAttempt: 0,
                  slot: 'steps/0/1',
                },
                {
                  stepName: 'gamma',
                  sessionId: 'gamma',
                  approvalIds: ['approval-gamma'],
                  timeoutAttempt: 0,
                  slot: 'steps/0/2',
                },
              ]);
            }
          }
        }),
      ),
    );
  });

  it('lets WorkflowInterruptedError and stale WorkflowFence error beat WorkflowParkedError after all siblings settle', async () => {
    const staleFence: WorkflowFence = { authorityId: 'auth-1', owner: 'owner-1', token: 'tok-1', fence: 3 };
    const fenceError = new WorkflowStoreError({
      code: 'WORKFLOW_STORE_STALE_FENCE',
      message: `Stale workflow fence ${staleFence.authorityId}:${staleFence.fence}`,
    });
    const interrupted = new WorkflowInterruptedError({ signal: 'SIGINT' });

    for (const winningError of [interrupted, fenceError]) {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const clock = yield* TestClock.make();
            const { jobRunner, stepRunner } = createJobRunner();
            const fork = stepRunner.fork.bind(stepRunner);
            const released: string[] = [];
            const d0 = yield* Deferred.make<void>();
            const d1 = yield* Deferred.make<void>();
            const d2 = yield* Deferred.make<void>();
            const gates = new Map([
              ['park-first', d0],
              ['winner', d1],
              ['park-last', d2],
            ]);
            const run = Effect.runPromiseWith(yield* Effect.context<never>());
            const runnerName = new WeakMap<StepRunnerService, string>();

            vi.spyOn(stepRunner, 'release').mockImplementation((runner) => {
              released.push(runnerName.get(runner) ?? 'unknown');
            });
            vi.spyOn(stepRunner, 'fork').mockImplementation((name) => {
              const runner = fork(name);
              runnerName.set(runner, name);
              vi.spyOn(runner, 'runStep').mockImplementation(async () => {
                await run(Deferred.await(gates.get(name)!));
                if (name === 'winner') throw winningError;
                throw new WorkflowParkedError({
                  steps: [{ stepName: name, sessionId: name, approvalIds: [name], timeoutAttempt: 0 }],
                });
              });
              return runner;
            });

            const jobs: Record<string, Job> = {
              checks: {
                steps: [
                  {
                    parallel: [
                      { name: 'park-first', run: 'true' },
                      { name: 'winner', run: 'true' },
                      { name: 'park-last', run: 'true' },
                    ],
                  },
                ],
              },
            };

            const promise = jobRunner.runJob('checks', jobs.checks, createContext(jobs), {
              dryRun: false,
              continueOnError: false,
              workflowDir: '/tmp',
              maxRetries: 1,
            });

            yield* clock.adjust(0);
            yield* Deferred.succeed(d0, undefined);
            yield* clock.adjust(10);
            yield* Deferred.succeed(d1, undefined);
            yield* clock.adjust(10);
            // Still settling park-last; release must not finish before all siblings settle.
            expect(released).not.toContain('park-last');

            yield* Deferred.succeed(d2, undefined);
            yield* Effect.promise(() => expect(promise).rejects.toBe(winningError));
            expect(released.sort()).toEqual(['park-first', 'park-last', 'winner']);
          }),
        ),
      );
    }
  });

  it('rejects missing identity provider with typed WorkflowAuthorizationError and records failure reason', async () => {
    const { jobRunner } = createJobRunner();
    const reasons: string[] = [];
    const jobs: Record<string, Job> = {
      guarded: {
        identity: { roles: ['reviewer'] },
        steps: [{ name: 'noop', run: 'true' }],
      },
    };
    const ok = await jobRunner.runJob(
      'guarded',
      jobs.guarded,
      {
        ...createContext(jobs),
        onFailed: (reason) => reasons.push(reason),
      },
      {
        dryRun: false,
        continueOnError: false,
        workflowDir: '/tmp',
        maxRetries: 1,
      },
    );
    expect(ok).toBe(false);
    expect(reasons[0]).toContain('this host binds no identity provider for roles reviewer.');

    const admit = (
      jobRunner as unknown as {
        admitIdentity: (jobName: string, job: Job, matrixIndex: number, fn: undefined) => Promise<unknown>;
      }
    ).admitIdentity.bind(jobRunner);
    await expect(admit('guarded', jobs.guarded, 0, undefined)).rejects.toBeInstanceOf(WorkflowAuthorizationError);
  });

  it('exposes JobRunnerLayer using existing Context.Service tags and attaches wait on park', async () => {
    const runtime = createRuntime();
    const parser = new WorkflowParserService(runtime);
    const { logger } = createSilentLogger();
    const stepRunner = new StepRunnerService(runtime, parser, logger);
    const keyedSemaphore = await Effect.runPromise(makeKeyedSemaphore<string>());
    const runDirectory = new RunDirectoryService(runtime, new WorkflowContentService(runtime, keyedSemaphore));

    const layer = JobRunnerLayer(logger).pipe(
      Layer.provide(Layer.succeed(WorkflowRuntimeEnv, runtime)),
      Layer.provide(Layer.succeed(WorkflowParser, parser)),
      Layer.provide(Layer.succeed(StepRunner, stepRunner)),
      Layer.provide(Layer.succeed(RunDirectoryTag, runDirectory)),
    );

    const runner = await Effect.runPromise(JobRunner.pipe(Effect.provide(layer)));
    expect(runner).toBeInstanceOf(JobRunnerService);

    const fork = stepRunner.fork.bind(stepRunner);
    vi.spyOn(stepRunner, 'fork').mockImplementation((name) => {
      const forked = fork(name);
      vi.spyOn(forked, 'runStep').mockImplementation(async () => {
        throw new WorkflowParkedError({
          steps: [{ stepName: name, sessionId: `sess-${name}`, approvalIds: [`app-${name}`], timeoutAttempt: 0 }],
        });
      });
      return forked;
    });

    const jobs: Record<string, Job> = {
      approve: {
        steps: [
          {
            parallel: [
              { name: 'a', run: 'true' },
              { name: 'b', run: 'true' },
            ],
          },
        ],
      },
    };
    await expect(
      runner.runJob('approve', jobs.approve, createContext(jobs), {
        dryRun: false,
        continueOnError: false,
        workflowDir: '/tmp',
        maxRetries: 1,
      }),
    ).rejects.toMatchObject({
      _tag: 'WorkflowParkedError',
      wait: {
        job: 'approve',
        jobAttempt: 1,
        matrixIndex: 0,
        entries: [
          { stepName: 'a', slot: 'steps/0/0' },
          { stepName: 'b', slot: 'steps/0/1' },
        ],
      },
    });
  });
});
