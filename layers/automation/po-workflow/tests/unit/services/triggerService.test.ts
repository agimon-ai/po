import { EventEmitter } from 'node:events';

import { Clock, Effect, Exit, Fiber, Layer } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it, vi } from 'vitest';

import { WorkflowInterruptedError } from '../../../src/dataTypes/workflowInterruptedErrors';
import type { WorkflowPromptReader } from '../../../src/dataTypes/workflowPlatform';
import type { StepRunnerService } from '../../../src/services/StepRunnerService';
import { TriggerRunnerLayer, TriggerService } from '../../../src/services/TriggerService';
import type { WorkflowInvocation } from '../../../src/services/workflowInvocation';
import { StepRunner, TriggerRunner, WorkflowRuntimeEnv } from '../../../src/services/workflowLayers';
import type { WorkflowRuntimeContext } from '../../../src/services/workflowRuntime/type';

function createFakePrompt(options: { readonly emitCloseOnClose?: boolean } = {}) {
  const emitter = new EventEmitter();
  const emitCloseOnClose = options.emitCloseOnClose ?? true;
  const close = vi.fn(() => {
    if (emitCloseOnClose) {
      emitter.emit('close');
    }
  });
  const reader: WorkflowPromptReader = {
    on(event: 'line' | 'SIGINT' | 'close', listener: ((line: string) => void) | (() => void)) {
      return emitter.on(event, listener);
    },
    close,
  };
  return { emitter, close, reader };
}

function createTriggerHarness(prompt: ReturnType<typeof createFakePrompt>, invocation?: WorkflowInvocation) {
  const logger = {
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
  };
  const runtime = {
    invocation,
    workflowHost: {
      createPrompt: vi.fn(() => prompt.reader),
    },
  } as unknown as WorkflowRuntimeContext;
  const stepRunner = {} as StepRunnerService;
  const trigger = new TriggerService(runtime, stepRunner, logger, invocation);
  return { trigger, runtime, stepRunner, logger };
}

describe('TriggerService (Effect + TestClock)', () => {
  it('closes readline cleanly once and fails with WorkflowInterruptedError on SIGINT', async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const clock = yield* TestClock.make();
          const prompt = createFakePrompt();
          const { trigger } = createTriggerHarness(prompt);

          const fiber = yield* Effect.forkChild(
            Effect.exit(Effect.provideService(trigger.readPromptEffect, Clock.Clock, clock)),
          );

          yield* clock.adjust(0);
          prompt.emitter.emit('SIGINT');
          const exit = yield* Fiber.join(fiber);

          expect(prompt.close).toHaveBeenCalledTimes(1);
          expect(Exit.isFailure(exit)).toBe(true);
          if (Exit.isFailure(exit)) {
            const error = exit.cause.reasons[0];
            expect(error && '_tag' in error && error._tag === 'Fail' ? error.error : undefined).toBeInstanceOf(
              WorkflowInterruptedError,
            );
          }
        }),
      ),
    );
  });

  it('collects multi-line input until double enter and closes readline once', async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const clock = yield* TestClock.make();
          const prompt = createFakePrompt();
          const { trigger } = createTriggerHarness(prompt);

          const fiber = yield* Effect.forkChild(Effect.provideService(trigger.readPromptEffect, Clock.Clock, clock));

          yield* clock.adjust(0);
          prompt.emitter.emit('line', 'first line');
          prompt.emitter.emit('line', 'second line');
          prompt.emitter.emit('line', '');
          prompt.emitter.emit('line', '');

          const result = yield* Fiber.join(fiber);
          expect(result).toBe('first line\nsecond line');
          expect(prompt.close).toHaveBeenCalledTimes(1);
        }),
      ),
    );
  });

  it('closes readline cleanly once when the prompt fiber is interrupted', async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const clock = yield* TestClock.make();
          const prompt = createFakePrompt({ emitCloseOnClose: false });
          const { trigger } = createTriggerHarness(prompt);

          const fiber = yield* Effect.forkChild(Effect.provideService(trigger.readPromptEffect, Clock.Clock, clock));

          yield* clock.adjust(0);
          yield* Fiber.interrupt(fiber);
          const exit = yield* Fiber.await(fiber);

          expect(prompt.close).toHaveBeenCalledTimes(1);
          expect(Exit.isFailure(exit)).toBe(true);
        }),
      ),
    );
  });

  it('routes handleUserPrompt through injected invocation via runWorkflowBoundary', async () => {
    const prompt = createFakePrompt();
    const runExitSpy = vi.fn();
    const invocation: WorkflowInvocation = {
      runExit: (program, options) => {
        runExitSpy(program, options);
        return Effect.runPromiseExit(program, options);
      },
    };
    const { trigger } = createTriggerHarness(prompt, invocation);

    const promise = trigger.handleUserPrompt({ on: { user_prompt: {} }, jobs: {} }, null, {}, false);
    prompt.emitter.emit('line', 'hello');
    prompt.emitter.emit('line', '');
    prompt.emitter.emit('line', '');

    await expect(promise).resolves.toBe(true);
    expect(runExitSpy).toHaveBeenCalledTimes(1);
    expect(prompt.close).toHaveBeenCalledTimes(1);
  });

  it('exposes TriggerRunnerLayer wiring WorkflowRuntimeEnv and StepRunner', async () => {
    const prompt = createFakePrompt();
    const { runtime, stepRunner, logger } = createTriggerHarness(prompt);
    const layer = TriggerRunnerLayer(logger).pipe(
      Layer.provide(Layer.succeed(WorkflowRuntimeEnv, runtime)),
      Layer.provide(Layer.succeed(StepRunner, stepRunner)),
    );

    const service = await Effect.runPromise(TriggerRunner.useSync((runner) => runner).pipe(Effect.provide(layer)));

    expect(service).toBeInstanceOf(TriggerService);
    expect(service.runtime).toBe(runtime);
  });
});
