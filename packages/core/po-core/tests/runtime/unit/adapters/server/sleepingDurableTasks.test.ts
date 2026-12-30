import {
  defineExtension,
  defineSignal,
  defineTask,
  MemoryStorage,
  type Registry,
  type TaskId,
  type Wake,
} from '@agimon-ai/po-agent';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type Model,
  type Models,
} from '@earendil-works/pi-ai';
import { Type } from 'typebox';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { PoPlatform } from '../../../../../src/schemas/platform';
import { createDirectHarnessRuntime } from '../../../../../src/server/directHarnessRuntime';
import type { DirectHarnessRuntimeOptions } from '../../../../../src/types/server/directHarnessRuntime';

const registries: Registry[] = [];
const installQueue: Array<(registry: Registry) => void> = [];
vi.mock('@agimon-ai/po-agent', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agimon-ai/po-agent')>();
  return {
    ...actual,
    createRegistry: (...args: Parameters<typeof actual.createRegistry>) => {
      const registry = actual.createRegistry(...args);
      registries.push(registry);
      for (const install of installQueue) install(registry);
      return registry;
    },
  };
});

const model: Model<'test'> = {
  id: 'test',
  name: 'Test',
  api: 'test',
  provider: 'fixture',
  baseUrl: 'http://localhost',
  reasoning: false,
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 65536,
  maxTokens: 256,
};

function makeModels(): Models {
  const streamSimple = vi.fn<Models['streamSimple']>(() => {
    const stream = createAssistantMessageEventStream();
    const message: AssistantMessage = {
      role: 'assistant',
      content: [{ type: 'text', text: 'ok' }],
      api: model.api,
      provider: model.provider,
      model: model.id,
      timestamp: Date.now(),
      usage: {
        input: 1,
        output: 1,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: 'stop',
    };
    stream.push({ type: 'start', partial: message });
    stream.push({ type: 'done', reason: 'stop', message });
    stream.end();
    return stream;
  });
  return {
    getModels: () => [model],
    getAvailable: async () => [model],
    getModel: (provider: string, id: string) => (provider === model.provider && id === model.id ? model : undefined),
    streamSimple,
    complete: vi.fn(),
    getAuth: vi.fn(),
  } as unknown as Models;
}

const WakeSignal = defineSignal({
  name: 'test.sleeping.signal',
  version: 1,
  schema: Type.Object({ ready: Type.Boolean() }),
});

const SleepUntilTask = defineTask<{ delayMs: number }, { phase: 'sleep' | 'done' }, string>({
  name: 'test.sleeping.until',
  version: 1,
  initial: () => ({ phase: 'sleep' }),
  phases: {
    sleep: (task, runtime, context) =>
      runtime.commit(
        () => ({
          status: 'sleeping',
          checkpoint: { phase: 'done' },
          until: Date.now() + task.input.delayMs,
        }),
        context,
      ),
    done: (_task, runtime, context) =>
      runtime.commit(() => ({ status: 'terminal', outcome: { status: 'completed', result: 'woke' } }), context),
  },
  abort: (_task, runtime, context) =>
    runtime.commit(() => ({ status: 'terminal', outcome: { status: 'aborted' } }), context),
});

const SleepSignalTask = defineTask<null, { phase: 'sleep' | 'done' }, string>({
  name: 'test.sleeping.signal_waiter',
  version: 1,
  initial: () => ({ phase: 'sleep' }),
  phases: {
    sleep: (_task, runtime, context) =>
      runtime.commit(
        () => ({
          status: 'sleeping',
          checkpoint: { phase: 'done' },
          signals: [WakeSignal.key('item-1')],
        }),
        context,
      ),
    done: (_task, runtime, context) =>
      runtime.commit(() => ({ status: 'terminal', outcome: { status: 'completed', result: 'signaled' } }), context),
  },
  abort: (_task, runtime, context) =>
    runtime.commit(() => ({ status: 'terminal', outcome: { status: 'aborted' } }), context),
});

const WaitParentTask = defineTask<null, { phase: 'spawn' | 'done' }, string>({
  name: 'test.waiting.parent',
  version: 1,
  initial: () => ({ phase: 'spawn' }),
  phases: {
    spawn: (_task, runtime, context) =>
      runtime.commit(async (tx) => {
        const child = await tx.createTask(
          SleepUntilTask,
          { delayMs: 60_000 },
          { ownership: { kind: 'task', taskId: runtime.taskId } },
        );
        return {
          status: 'waiting',
          checkpoint: { phase: 'done' },
          on: [child],
          policy: 'allSettled',
        };
      }, context),
    done: (_task, runtime, context) =>
      runtime.commit(() => ({ status: 'terminal', outcome: { status: 'completed', result: 'joined' } }), context),
  },
  abort: (_task, runtime, context) =>
    runtime.commit(() => ({ status: 'terminal', outcome: { status: 'aborted' } }), context),
});

const TestSleepingExtension = defineExtension({
  name: 'test.sleeping.tasks',
  tasks: [SleepUntilTask, SleepSignalTask, WaitParentTask],
});
installQueue.push((registry) => registry.install(TestSleepingExtension));

const UnregisteredTask = defineTask<null, { phase: 'sleep' }, null>({
  name: 'test.sleeping.unregistered',
  version: 1,
  initial: () => ({ phase: 'sleep' }),
  phases: {
    sleep: (_task, runtime, context) =>
      runtime.commit(() => ({ status: 'terminal', outcome: { status: 'completed', result: null } }), context),
  },
  abort: (_task, runtime, context) =>
    runtime.commit(() => ({ status: 'terminal', outcome: { status: 'aborted' } }), context),
});

async function setup(options: Partial<DirectHarnessRuntimeOptions> = {}) {
  const storage = new MemoryStorage();
  const runtime = await createDirectHarnessRuntime({
    platform: createNodePlatform(),
    cwd: '/tmp',
    durableStorage: storage,
    models: makeModels(),
    model,
    compaction: { enabled: false },
    ...options,
  });
  runtime.harness.resume();
  const registry = registries.at(-1)!;
  return { runtime, storage, registry };
}

async function waitForTaskState(
  runtime: Awaited<ReturnType<typeof setup>>['runtime'],
  taskId: TaskId,
  expectedKind: string,
) {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    const inspected = await runtime.harness.inspect(BACKGROUND_CONTEXT);
    const match = inspected.tasks.find(({ record }) => record.id === taskId);
    if (match?.state.kind === expectedKind) return match;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const final = await runtime.harness.inspect(BACKGROUND_CONTEXT);
  throw new Error(
    `Timed out waiting for task ${String(taskId)} to reach '${expectedKind}'. Current: ${JSON.stringify(
      final.tasks.map(({ record, state }) => ({ id: record.id, kind: record.kind, state: state.kind })),
    )}`,
  );
}

describe('runIfIdle with sleeping and waiting durable tasks', () => {
  beforeEach(() => {
    registries.length = 0;
  });

  it('blocks runIfIdle when a background durable task is sleeping on a timer without platform.agentWake', async () => {
    const { runtime } = await setup();
    const teardown = vi.fn();
    try {
      const taskId = await runtime.lane.commit(
        (tx) =>
          tx.createTask(SleepUntilTask, { delayMs: 60_000 }, { ownership: { kind: 'conversation' }, background: true }),
        BACKGROUND_CONTEXT,
      );
      await waitForTaskState(runtime, taskId, 'sleeping');

      expect((await runtime.readState()).isIdle).toBe(true);
      expect(await runtime.runIfIdle(teardown)).toBe(false);
      expect(teardown).not.toHaveBeenCalled();

      await runtime.harness.abortTask(taskId, BACKGROUND_CONTEXT);
      await runtime.harness.waitForTask(taskId, BACKGROUND_CONTEXT);

      expect(await runtime.runIfIdle(teardown)).toBe(true);
      expect(teardown).toHaveBeenCalledOnce();
    } finally {
      await runtime.dispose();
    }
  });

  it('allows runIfIdle for a timer-sleeping task when platform.agentWake persists a durable wake alarm', async () => {
    const observedWakes: Wake[] = [];
    const basePlatform = createNodePlatform();
    const platform: PoPlatform = {
      ...basePlatform,
      agentWake: {
        onWake: (wake) => {
          observedWakes.push(wake);
        },
      },
    };
    const { runtime } = await setup({ platform });
    const teardown = vi.fn();
    try {
      const taskId = await runtime.lane.commit(
        (tx) =>
          tx.createTask(SleepUntilTask, { delayMs: 60_000 }, { ownership: { kind: 'conversation' }, background: true }),
        BACKGROUND_CONTEXT,
      );
      await waitForTaskState(runtime, taskId, 'sleeping');

      expect(observedWakes.some((wake) => wake.at !== undefined)).toBe(true);
      expect(await runtime.runIfIdle(teardown)).toBe(true);
      expect(teardown).toHaveBeenCalledOnce();
    } finally {
      await runtime.dispose();
    }
  });

  it('blocks runIfIdle for a signal-sleeping task without until even when platform.agentWake is present', async () => {
    const basePlatform = createNodePlatform();
    const platform: PoPlatform = {
      ...basePlatform,
      agentWake: {
        onWake: () => {},
      },
    };
    const { runtime } = await setup({ platform });
    const teardown = vi.fn();
    try {
      const taskId = await runtime.lane.commit(
        (tx) => tx.createTask(SleepSignalTask, null, { ownership: { kind: 'conversation' }, background: true }),
        BACKGROUND_CONTEXT,
      );
      await waitForTaskState(runtime, taskId, 'sleeping');

      expect(await runtime.runIfIdle(teardown)).toBe(false);
      expect(teardown).not.toHaveBeenCalled();

      await runtime.harness.abortTask(taskId, BACKGROUND_CONTEXT);
      await runtime.harness.waitForTask(taskId, BACKGROUND_CONTEXT);

      expect(await runtime.runIfIdle(teardown)).toBe(true);
      expect(teardown).toHaveBeenCalledOnce();
    } finally {
      await runtime.dispose();
    }
  });

  it('blocks runIfIdle while a background durable task is waiting on a child task', async () => {
    const { runtime } = await setup();
    const teardown = vi.fn();
    try {
      const parentId = await runtime.lane.commit(
        (tx) => tx.createTask(WaitParentTask, null, { ownership: { kind: 'conversation' }, background: true }),
        BACKGROUND_CONTEXT,
      );
      await waitForTaskState(runtime, parentId, 'waiting');

      expect(await runtime.runIfIdle(teardown)).toBe(false);
      expect(teardown).not.toHaveBeenCalled();

      await runtime.harness.abortTask(parentId, BACKGROUND_CONTEXT);
      await runtime.harness.waitForTask(parentId, BACKGROUND_CONTEXT);

      expect(await runtime.runIfIdle(teardown)).toBe(true);
      expect(teardown).toHaveBeenCalledOnce();
    } finally {
      await runtime.dispose();
    }
  });

  it('does not permanently wedge runIfIdle on a blocked unregistered task', async () => {
    const { runtime } = await setup();
    const teardown = vi.fn();
    try {
      const taskId = await runtime.lane.commit(
        (tx) => tx.createTask(UnregisteredTask, null, { ownership: { kind: 'conversation' }, background: true }),
        BACKGROUND_CONTEXT,
      );
      await waitForTaskState(runtime, taskId, 'blocked');

      expect(await runtime.runIfIdle(teardown)).toBe(true);
      expect(teardown).toHaveBeenCalledOnce();
    } finally {
      await runtime.dispose();
    }
  });
});
