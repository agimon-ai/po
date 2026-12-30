import { EventEmitter } from 'node:events';

import { Clock, Context, Deferred, Effect, Fiber, Layer } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it, vi } from 'vitest';

import { WorkflowConfigurationError } from '../../../src/dataTypes/WorkflowConfigurationError';
import { WorkflowExecutionError } from '../../../src/dataTypes/WorkflowExecutionError';
import type { WorkflowProcess } from '../../../src/dataTypes/workflowPlatform';
import { outputDrainedEffect, StepRunnerLayer, StepRunnerService } from '../../../src/services/StepRunnerService';
import { StepRunner, WorkflowRuntimeEnv } from '../../../src/services/workflowLayers';
import { WorkflowParserService } from '../../../src/services/WorkflowParserService';
import type { WorkflowRuntimeContext } from '../../../src/services/workflowRuntime/type';

function makeRuntime(signalImpl: (pid: number, signal?: string | number) => boolean = () => true) {
  const signal = vi.fn(signalImpl);
  const runtime = {
    cwd: '/workspace',
    homeDirectory: '/home/test',
    baseEnvironment: {},
    ioContext: {} as WorkflowRuntimeContext['ioContext'],
    fs: {
      readTextFile: vi.fn(),
      writeTextFile: vi.fn(),
      stat: vi.fn(),
      mkdir: vi.fn(),
      readDir: vi.fn(),
      remove: vi.fn(),
    } as unknown as WorkflowRuntimeContext['fs'],
    workflowHost: {
      platform: 'linux',
      shellPath: '/bin/sh',
      spawn: vi.fn(),
      execSync: vi.fn(),
      signal,
      readTerminalState: vi.fn(() => undefined),
      restoreTerminalState: vi.fn(),
      currentProcessId: 100,
    } as unknown as WorkflowRuntimeContext['workflowHost'],
  } as WorkflowRuntimeContext;
  const logger = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
  return { runtime, logger, signal };
}

function makeFakeProcess(): { child: WorkflowProcess; stdout: EventEmitter; stderr: EventEmitter } {
  const stdout = new EventEmitter();
  const stderr = new EventEmitter();
  const child = {
    pid: 1234,
    killed: false,
    stdout,
    stderr,
    once: vi.fn(),
    kill: vi.fn(() => true),
  } as unknown as WorkflowProcess;
  return { child, stdout, stderr };
}

describe('StepRunnerService (Effect + TestClock)', () => {
  it('drains output on stream end and times out deterministically under TestClock', async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const clock = yield* TestClock.make();

          // Stream ends before timeout
          const endedProc = makeFakeProcess();
          const endedFiber = yield* Effect.forkChild(
            Effect.provideService(outputDrainedEffect(endedProc.child), Clock.Clock, clock),
          );
          yield* Effect.yieldNow;
          endedProc.stdout.emit('end');
          endedProc.stderr.emit('close');
          yield* Fiber.join(endedFiber);

          // Streams never end -> times out at 500ms under TestClock
          const stuckProc = makeFakeProcess();
          let completed = false;
          const stuckFiber = yield* Effect.forkChild(
            Effect.provideService(
              outputDrainedEffect(stuckProc.child).pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    completed = true;
                  }),
                ),
              ),
              Clock.Clock,
              clock,
            ),
          );
          yield* clock.adjust(499);
          expect(completed).toBe(false);
          yield* clock.adjust(1);
          yield* Fiber.join(stuckFiber);
          expect(completed).toBe(true);
        }),
      ),
    );
  });

  it('polls process group exit under TestClock and stops when exited or timed out', async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const clock = yield* TestClock.make();
          let probes = 0;
          const { runtime, logger } = makeRuntime(() => {
            probes += 1;
            if (probes < 3) return true;
            const err = Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
            throw err;
          });
          const runner = new StepRunnerService(runtime, new WorkflowParserService(runtime), logger);
          const fiber = yield* Effect.forkChild(
            Effect.provideService(runner.waitForProcessGroupToExitEffect(4242, 500), Clock.Clock, clock),
          );

          yield* clock.adjust(0);
          expect(probes).toBe(1);
          yield* clock.adjust(50);
          expect(probes).toBe(2);
          yield* clock.adjust(50);
          yield* Fiber.join(fiber);
          expect(probes).toBe(3);

          // Timeout case
          let timeoutDone = false;
          const stuck = makeRuntime(() => true);
          const stuckRunner = new StepRunnerService(
            stuck.runtime,
            new WorkflowParserService(stuck.runtime),
            stuck.logger,
          );
          const timeoutFiber = yield* Effect.forkChild(
            Effect.provideService(
              stuckRunner.waitForProcessGroupToExitEffect(9999, 200).pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    timeoutDone = true;
                  }),
                ),
              ),
              Clock.Clock,
              clock,
            ),
          );
          yield* clock.adjust(199);
          expect(timeoutDone).toBe(false);
          yield* clock.adjust(1);
          yield* Fiber.join(timeoutFiber);
          expect(timeoutDone).toBe(true);
        }),
      ),
    );
  });

  it('polls process IDs exit under TestClock and completes once all exit', async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const clock = yield* TestClock.make();
          const alive = new Set([101, 102]);
          const { runtime, logger } = makeRuntime((pid) => {
            if (alive.has(pid)) return true;
            throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
          });
          const runner = new StepRunnerService(runtime, new WorkflowParserService(runtime), logger);
          let done = false;
          const fiber = yield* Effect.forkChild(
            Effect.provideService(
              runner.waitForProcessIdsToExitEffect([101, 102], 500).pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    done = true;
                  }),
                ),
              ),
              Clock.Clock,
              clock,
            ),
          );

          yield* clock.adjust(0);
          expect(done).toBe(false);
          alive.delete(101);
          yield* clock.adjust(50);
          expect(done).toBe(false);
          alive.delete(102);
          yield* clock.adjust(50);
          yield* Fiber.join(fiber);
          expect(done).toBe(true);
        }),
      ),
    );
  });

  it('shares terminalSemaphore across forks without deadlocking', async () => {
    const { runtime, logger } = makeRuntime();
    const parent = new StepRunnerService(runtime, new WorkflowParserService(runtime), logger);
    const child = parent.fork('step-a');

    const order: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const firstEntered = Deferred.makeUnsafe<void>();

    const withTerminal = (runner: StepRunnerService, run: () => Promise<void>) =>
      (runner as unknown as { withTerminal: <T>(fn: () => Promise<T>) => Promise<T> }).withTerminal(run);

    const p1 = withTerminal(parent, async () => {
      order.push('parent:enter');
      Deferred.doneUnsafe(firstEntered, Effect.exit(Effect.void) as never);
      await firstGate;
      order.push('parent:exit');
    });

    await Effect.runPromise(Deferred.await(firstEntered));

    const p2 = withTerminal(child, async () => {
      order.push('child:enter');
      order.push('child:exit');
    });

    // Give p2 a microtask turn to verify it waits behind parent's semaphore permit
    await Promise.resolve();
    expect(order).toEqual(['parent:enter']);

    releaseFirst();
    await Promise.all([p1, p2]);
    expect(order).toEqual(['parent:enter', 'parent:exit', 'child:enter', 'child:exit']);

    parent.release(child);
  });

  it('builds StepRunnerLayer with Layer.effect and throws typed errors', async () => {
    const { runtime, logger } = makeRuntime();
    const parser = new WorkflowParserService(runtime);
    const layer = StepRunnerLayer(parser, logger).pipe(Layer.provide(Layer.succeed(WorkflowRuntimeEnv, runtime)));

    const runner = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const context = yield* Layer.build(layer);
          return Context.get(context, StepRunner);
        }),
      ),
    );
    expect(runner).toBeInstanceOf(StepRunnerService);

    await expect(runner.validateJobAcceptance('build', {}, ['dep'])).rejects.toBeInstanceOf(WorkflowConfigurationError);

    const markPaused = (
      runner as unknown as {
        markPaused: (
          run: unknown,
          stepName: string,
          pausePolicy: 'replay' | 'protected',
          survivors: Array<{ pid: number; command: string }>,
        ) => Promise<void>;
      }
    ).markPaused.bind(runner);
    await expect(
      markPaused(
        {
          handle: { runId: 'r1' },
          registry: { hasStopRequest: async () => false },
        },
        'interactive-step',
        'replay',
        [{ pid: 4321, command: 'sleep 999' }],
      ),
    ).rejects.toBeInstanceOf(WorkflowExecutionError);
  });
});
