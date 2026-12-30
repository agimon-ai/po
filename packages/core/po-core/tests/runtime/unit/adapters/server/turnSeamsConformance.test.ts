import { MemoryStorage } from '@agimon-ai/po-agent';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import type { Message } from '@earendil-works/pi-ai';
import { Cause, Effect, Exit } from 'effect';
import { describe, expect, it } from 'vitest';

import type { ToolExecutionError } from '../../../../../src/dataTypes/turnSeamErrors';
import { createDirectHarnessRuntime } from '../../../../../src/server/directHarnessRuntime';
import {
  runAtBoundary,
  ToolCatalog,
  ToolExecutor,
  toolExecutor,
  toolSurfaceLayer,
} from '../../../../../src/services/turnSeams';
import type { ToolSurfaceSource } from '../../../../../src/services/turnSeams/type';
import type {
  DirectHarnessRuntime,
  DirectHarnessRuntimeOptions,
} from '../../../../../src/types/server/directHarnessRuntime';
import {
  recordingTool,
  SCENARIO_MODEL,
  scriptedModels,
  SHARED_SCENARIOS,
  type ScenarioStep,
} from '../../../../support/sharedScenarios';

it('preserves an expected refusal but masks a cause that also contains a defect', async () => {
  const refusal = new Error('Approved public refusal');
  const expected = Cause.fail({ cause: refusal });
  await expect(runAtBoundary(Effect.failCause(expected))).rejects.toBe(refusal);

  const mixed = Cause.combine(expected, Cause.die(new Error('Private runtime defect')));
  await expect(runAtBoundary(Effect.failCause(mixed))).rejects.toMatchObject({
    message: 'The turn operation failed.',
    cause: mixed,
  });
});
type Recording = ReturnType<typeof recordingTool>['tool'];
type Body = Parameters<typeof recordingTool>[0];

const seams = (source: ToolSurfaceSource) =>
  Effect.runPromise(
    Effect.gen(function* () {
      return { catalog: yield* ToolCatalog, executor: yield* ToolExecutor };
    }).pipe(Effect.provide(toolSurfaceLayer(source))),
  );

/** The recording tool as a parent serves it: a live surface whose link, admission and revision a test can change. */
function surfaceOver(tool: Recording) {
  const state = { revision: 1, allowed: true, linked: true, runs: 0 };
  const source: ToolSurfaceSource = {
    readSurface: () => {
      if (!state.linked) throw new Error('The parent link is down');
      return { revision: state.revision, tools: state.allowed ? [tool] : [] };
    },
    async invokeTool({ callId, name, arguments: args, signal, onUpdate }) {
      if (!state.allowed) throw new Error(`Tool '${name}' is no longer active`);
      state.runs += 1;
      return tool.execute(callId ?? '', args, onUpdate, undefined, undefined, signal && { abortSignal: signal });
    },
  };
  return { state, source };
}

/** The borrowed adapter: the turn offers a declaration read through the catalog and runs it through the executor. */
async function borrowedTool(tool: Recording, { source } = surfaceOver(tool)) {
  const { catalog, executor } = await seams(source);
  const { revision, tools } = await Effect.runPromise(catalog.read());
  const declaration = tools[0]!;
  return {
    ...declaration,
    execute: (
      toolCallId: string,
      args: Record<string, unknown>,
      onUpdate?: (partial: unknown) => void,
      _toolContext?: unknown,
      _extra?: unknown,
      context?: { abortSignal?: AbortSignal },
    ) =>
      runAtBoundary(
        executor.execute(
          {
            conversationId: 'child',
            callId: toolCallId,
            name: declaration.name,
            revision,
            arguments: JSON.parse(JSON.stringify(args)),
            ...(context?.abortSignal === undefined ? {} : { signal: context.abortSignal }),
          },
          onUpdate,
        ),
      ),
  };
}

const ADAPTERS = {
  local: async (tool: Recording) => tool,
  borrowed: (tool: Recording) => borrowedTool(tool),
} as const;

type Offer = (tool: Recording) => Promise<unknown>;

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve };
};

/** One adapter run, as a case's tool body and driver see it. */
interface Run {
  readonly runtime: () => DirectHarnessRuntime;
  /** Resolved by a tool body once it is running. */
  readonly started: ReturnType<typeof deferred>;
}

interface Case {
  readonly prompt: string;
  readonly script: readonly ScenarioStep[];
  readonly body?: (run: Run) => Body;
  readonly options?: Partial<DirectHarnessRuntimeOptions>;
  /** Runs once the prompt is admitted, before it settles. */
  readonly during?: (run: Run) => Promise<void>;
}

const contentOf = (content: Message['content'] | string) =>
  typeof content === 'string'
    ? content
    : content.map((part) => {
        const { type, text, name, arguments: args, id } = part as unknown as Record<string, unknown>;
        return { type, text, name, arguments: args, id };
      });

/** A message without the clock or provider bookkeeping that differs between any two runs. */
const normalize = (message: Message & { sections?: unknown }) => ({
  role: message.role,
  content: 'content' in message ? contentOf(message.content) : undefined,
  sections: message.sections,
  isError: 'isError' in message ? message.isError : undefined,
});

async function run(scenario: Case, offer: Offer, afterOffer?: () => void) {
  const { models, requests, contexts } = scriptedModels(scenario.script);
  let runtime: DirectHarnessRuntime | undefined;
  const current: Run = { runtime: () => runtime!, started: deferred() };
  const { tool, calls } = recordingTool(scenario.body?.(current));
  runtime = await createDirectHarnessRuntime({
    platform: createNodePlatform(),
    cwd: '/tmp',
    durableStorage: new MemoryStorage(),
    models,
    model: SCENARIO_MODEL,
    ...scenario.options,
  });
  const events: string[] = [];
  runtime.onEvent((event) => {
    events.push(event.type);
  });
  try {
    await runtime.replaceTools([(await offer(tool)) as never]);
    afterOffer?.();
    const { settled } = await runtime.submitPrompt(scenario.prompt);
    await scenario.during?.(current);
    await settled;
    const messages = (await runtime.readEntries()).entries.flatMap((entry) =>
      entry.type === 'message' && entry.message.role !== 'system' ? [entry.message] : [],
    );
    return {
      requests: requests(),
      calls,
      messages: messages.map((message) => normalize(message as never)),
      sent: contexts.map((context) => ({
        messages: context.messages.map((message) => normalize(message as never)),
        tools: context.tools?.map(({ name, description, parameters }) => ({
          name,
          description,
          parameters: JSON.parse(JSON.stringify(parameters)),
        })),
      })),
      events,
    };
  } finally {
    await runtime.dispose();
  }
}

/** Runs one case through every adapter and requires the same transcript, requests, events and tool calls from each. */
async function conforms(scenario: Case) {
  const [local, borrowed] = await Promise.all([run(scenario, ADAPTERS.local), run(scenario, ADAPTERS.borrowed)]);
  expect(borrowed).toEqual(local);
  return local;
}

const ONE_ROUND = SHARED_SCENARIOS.find(({ name }) => name === 'one tool round')!;

describe.each(Object.entries(ADAPTERS))('%s adapter', (_name, adapt) => {
  it.each(SHARED_SCENARIOS)('$name', async (scenario) => {
    const { requests, calls, messages } = await run(scenario, adapt);
    expect(requests).toBe(scenario.script.length);
    expect(calls).toEqual(scenario.expected.calls);
    expect(messages.map(({ role }) => role)).toEqual(scenario.expected.roles);
    expect(messages.at(-1)).toMatchObject({ content: [{ type: 'text', text: scenario.expected.finalText }] });
  });
});

describe('local and borrowed adapters conform', () => {
  it.each(SHARED_SCENARIOS)('$name: same transcript, requests and event order', async (scenario) => {
    await conforms(scenario);
  });

  it('streams tool progress before the tool result, in the same order', async () => {
    const { events } = await conforms({
      ...ONE_ROUND,
      body: () => async (_signal, update) => update?.({ content: [{ type: 'text', text: 'recording' }] }),
    });
    const update = events.indexOf('tool_execution_update');
    expect(update).toBeGreaterThan(events.indexOf('tool_execution_start'));
    expect(update).toBeLessThan(events.indexOf('tool_execution_end'));
  });

  it('attributes committed sections and the request-only tail the same way', async () => {
    const { sent } = await conforms({
      ...ONE_ROUND,
      options: {
        systemPromptSections: ['po'],
        isTailSection: (key) => key === 'po-modes',
        systemPrompt: async () => ({ po: 'base', 'po-modes': 'PLAN MODE ACTIVE' }),
      },
    });
    for (const request of sent) {
      expect(request.messages[0]).toMatchObject({ role: 'system', sections: { po: 'base' } });
      expect(request.messages.at(-1)).toMatchObject({ role: 'system', sections: { 'po-modes': 'PLAN MODE ACTIVE' } });
    }
  });

  it('delivers a steer sent during the tool round before the next request', async () => {
    const { messages, sent } = await conforms({
      ...ONE_ROUND,
      body:
        ({ runtime }) =>
        async () =>
          runtime().steer('also y'),
    });
    expect(messages.map(({ role }) => role)).toEqual(['user', 'assistant', 'toolResult', 'user', 'assistant']);
    expect(sent[1]!.messages.at(-2)).toMatchObject({ role: 'user', content: 'also y' });
    expect(sent[1]!.messages.at(-1)).toMatchObject({
      role: 'system',
      sections: { 'context-entry-ids': expect.stringContaining('also y') },
    });
  });

  it('keeps a call the approval hook blocks from running', async () => {
    const { calls, messages } = await conforms({
      ...ONE_ROUND,
      options: { beforeTool: async () => ({ block: { reason: 'Denied by the person.' } }) },
    });
    expect(calls).toEqual([]);
    expect(messages.find(({ role }) => role === 'toolResult')).toMatchObject({ isError: true });
  });

  it('cancels a running tool and ends the turn without another request', async () => {
    const aborted: boolean[] = [];
    const { requests, calls } = await conforms({
      ...ONE_ROUND,
      body:
        ({ started }) =>
        (signal) => {
          started.resolve();
          return new Promise((_, reject) =>
            signal!.addEventListener(
              'abort',
              () => {
                aborted.push(true);
                reject(new Error('Stopped.'));
              },
              { once: true },
            ),
          );
        },
      during: async ({ runtime, started }) => {
        await started.promise;
        await runtime().abort();
      },
    });
    expect(aborted).toEqual([true, true]);
    expect(requests).toBe(1);
    expect(calls).toEqual([{ value: 'x' }]);
  });
});

it('borrowed adapter: a tool revoked after it was offered fails the call, and never runs', async () => {
  let surface: ReturnType<typeof surfaceOver> | undefined;
  const { calls, messages } = await run(
    ONE_ROUND,
    (tool) => borrowedTool(tool, (surface = surfaceOver(tool))),
    () => {
      surface!.state.allowed = false;
    },
  );
  expect(calls).toEqual([]);
  expect(messages.map(({ role }) => role)).toEqual(ONE_ROUND.expected.roles);
  expect(messages.find(({ role }) => role === 'toolResult')).toMatchObject({ isError: true });
});

describe('tool executor', () => {
  const setup = async (body?: Body) => {
    const recording = recordingTool(body);
    const { state, source } = surfaceOver(recording.tool);
    const { executor } = await seams(source);
    const call = (callId: string, value: string, revision = 1) =>
      executor.execute({ conversationId: 'c', callId, name: 'recording_tool', revision, arguments: { value } });
    const reason = async (effect: ReturnType<typeof call>) => {
      const exit = await Effect.runPromiseExit(effect);
      return Exit.isFailure(exit) ? (exit.cause.reasons[0] as { error: ToolExecutionError }).error.reason : 'ok';
    };
    return { ...recording, state, executor, call, reason };
  };

  it('passes progress and the outcome through unchanged, progress first', async () => {
    const details = new Error('kept as is');
    const { executor } = await setup(async (_signal, update) =>
      update?.({ content: [{ type: 'text', text: 'recording' }], details } as never),
    );
    const seen: { details?: unknown }[] = [];
    const outcome = await Effect.runPromise(
      executor.execute(
        { conversationId: 'c', callId: '1', name: 'recording_tool', revision: 1, arguments: { value: 'x' } },
        (partial) => seen.push(partial),
      ),
    );
    seen.push(outcome);
    expect(seen).toEqual([
      { content: [{ type: 'text', text: 'recording' }], details },
      { content: [{ type: 'text', text: 'recorded x' }] },
    ]);
    expect(seen[0]!.details).toBe(details);
  });

  it('keeps a running receipt past the cap, and runs a call that throws synchronously only once', async () => {
    const release = deferred();
    let runs = 0;
    const executor = toolExecutor(
      {
        readSurface: () => ({ revision: 1, tools: [{ name: 't', description: '', parameters: {} }] }),
        invokeTool: ({ callId }) => {
          runs += 1;
          if (callId === 'throws') throw new Error('sync');
          return callId === 'slow' ? release.promise.then(() => ({ content: [] })) : Promise.resolve({ content: [] });
        },
      },
      1,
    );
    const call = (callId: string) =>
      Effect.runPromiseExit(executor.execute({ conversationId: 'c', callId, name: 't', revision: 1, arguments: {} }));
    const slow = call('slow');
    await call('a');
    await call('b');
    const resent = call('slow');
    release.resolve();
    await Promise.all([slow, resent]);
    expect(runs).toBe(3);
    expect(Exit.isFailure(await call('throws'))).toBe(true);
    expect(Exit.isFailure(await call('throws'))).toBe(true);
    expect(runs).toBe(4);
  });

  it('aborts the running tool when the first caller is interrupted', async () => {
    let aborted = false;
    const running = toolExecutor({
      readSurface: () => ({ revision: 1, tools: [{ name: 't', description: '', parameters: {} }] }),
      invokeTool: ({ signal }) =>
        new Promise((_, reject) =>
          signal!.addEventListener('abort', () => {
            aborted = true;
            reject(new Error('Stopped.'));
          }),
        ),
    });
    const error = await Effect.runPromise(
      running
        .execute({ conversationId: 'c', callId: '1', name: 't', revision: 1, arguments: {} })
        .pipe(Effect.timeout('10 millis'), Effect.flip),
    );
    expect(Cause.isTimeoutError(error)).toBe(true);
    expect(aborted).toBe(true);
  });

  it('starts the tool in the same tick, on the arguments it fingerprinted', async () => {
    const seen: unknown[] = [];
    const executor = toolExecutor({
      readSurface: () => ({ revision: 1, tools: [{ name: 't', description: '', parameters: {} }] }),
      invokeTool: async ({ arguments: args }) => {
        seen.push({ ...args });
        return { content: [] };
      },
    });
    const args = { value: 'x' };
    const done = Effect.runPromise(
      executor.execute({ conversationId: 'c', callId: '1', name: 't', revision: 1, arguments: args }),
    );
    args.value = 'y';
    await done;
    expect(seen).toEqual([{ value: 'x' }]);
  });

  it('lets an aborted duplicate stop waiting while the first run finishes', async () => {
    const release = deferred();
    const { call, executor, state } = await setup(() => release.promise);
    const first = Effect.runPromise(call('1', 'x'));
    const controller = new AbortController();
    const duplicate = Effect.runPromiseExit(
      executor.execute({
        conversationId: 'c',
        callId: '1',
        name: 'recording_tool',
        revision: 1,
        arguments: { value: 'x' },
        signal: controller.signal,
      }),
    );
    controller.abort();
    expect(Exit.isFailure(await duplicate)).toBe(true);
    release.resolve();
    await first;
    expect(state.runs).toBe(1);
  });

  it('settles a duplicate call ID from the first run', async () => {
    const { call, calls, state } = await setup();
    const [first, second] = await Promise.all([Effect.runPromise(call('1', 'x')), Effect.runPromise(call('1', 'x'))]);
    expect(second).toEqual(first);
    expect(await Effect.runPromise(call('1', 'x'))).toEqual(first);
    expect(calls).toEqual([{ value: 'x' }]);
    expect(state.runs).toBe(1);
  });

  it('refuses a conflicting payload on the same call ID without running it', async () => {
    const { call, calls, reason } = await setup();
    await Effect.runPromise(call('1', 'x'));
    expect(await reason(call('1', 'y'))).toBe('conflicting_call');
    expect(calls).toEqual([{ value: 'x' }]);
  });

  it('refuses a stale declaration revision without running it', async () => {
    const { call, calls, reason, state } = await setup();
    state.revision = 2;
    expect(await reason(call('1', 'x', 1))).toBe('stale_declaration');
    expect(calls).toEqual([]);
  });

  it('rechecks admission at execution, so a revoked tool never runs', async () => {
    const { call, calls, reason, state } = await setup();
    state.allowed = false;
    expect(await reason(call('1', 'x'))).toBe('inactive');
    expect(calls).toEqual([]);
  });

  it('runs nothing when the link drops before acceptance, and runs once on the resend', async () => {
    const { call, calls, reason, state } = await setup();
    state.linked = false;
    expect(await reason(call('1', 'x'))).toBe('inactive');
    state.linked = true;
    expect(await reason(call('1', 'x'))).toBe('ok');
    expect(calls).toEqual([{ value: 'x' }]);
  });

  it('settles a resend after the link drops past acceptance from the first run', async () => {
    const release = deferred();
    const { call, calls, state } = await setup(() => release.promise);
    // The first caller's answer is lost with the link; the tool keeps running on the parent.
    const lost = Effect.runPromise(call('1', 'x'));
    const resent = Effect.runPromise(call('1', 'x'));
    release.resolve();
    expect(await resent).toEqual(await lost);
    expect(calls).toEqual([{ value: 'x' }]);
    expect(state.runs).toBe(1);
  });

  it('refuses a call cancelled before it starts', async () => {
    const { executor, calls } = await setup();
    const controller = new AbortController();
    controller.abort();
    const exit = await Effect.runPromiseExit(
      executor.execute({
        conversationId: 'c',
        callId: '1',
        name: 'recording_tool',
        revision: 1,
        arguments: { value: 'x' },
        signal: controller.signal,
      }),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    expect(calls).toEqual([]);
  });

  it('serves declarations with no callback in them', async () => {
    const { tool } = recordingTool();
    const { catalog } = await seams(surfaceOver(tool).source);
    const read = await Effect.runPromise(catalog.read());
    expect(read.revision).toBe(1);
    expect(JSON.parse(JSON.stringify(read))).toEqual(read);
    expect(read.tools.map((declaration) => Object.keys(declaration).sort())).toEqual([
      ['description', 'label', 'name', 'parameters'],
    ]);
  });
});
