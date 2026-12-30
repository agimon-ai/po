import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import type { Api, Context, Model, SimpleStreamOptions } from '@earendil-works/pi-ai';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { getSessionPath } from 'cc-session-io';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { NOOP_BRIDGE_LOGGER } from '../debug.js';
import type { McpResult } from '../extract-tool-results.js';
import { waitForTool } from '../mcp-bridge.js';
import { poClaudePrompt } from '../prompt.js';
import { HANDOFF_PROMPT, createStreamClaudeAgentSdk } from '../provider.js';
import { QueryState } from '../query-state.js';
import type { BridgeRuntime, QueryFn } from '../runtime.js';
import { SessionStore } from '../session-store.js';
import { finalizeCurrentStream } from '../stream-processing.js';
import { nodeHost } from './node-host.js';

type Messages = Context['messages'];

const MODEL = {
  id: 'claude-opus-4-7',
  name: 'Claude Opus 4.7',
  api: 'anthropic-messages',
  provider: 'claude-bridge',
  reasoning: true,
  input: ['text'],
  cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  contextWindow: 1_000_000,
  maxTokens: 128_000,
} as unknown as Model<Api>;

const user = (text: string) => ({ role: 'user', content: text, timestamp: Date.now() }) as Messages[number];
const toolResult = (toolCallId: string, text: string) =>
  ({
    role: 'toolResult',
    toolCallId,
    content: text,
    timestamp: Date.now(),
  }) as unknown as Extract<Messages[number], { role: 'toolResult' }>;

const makeContext = (messages: Messages): Context =>
  ({
    messages,
    systemPrompt: ['you are a test'],
    tools: [],
  }) as unknown as Context;

// SDK message builders.
const sysInit = (sessionId: string): SDKMessage =>
  ({ type: 'system', subtype: 'init', session_id: sessionId }) as unknown as SDKMessage;
const blockStartText = (index = 0): SDKMessage =>
  ({
    type: 'stream_event',
    event: { type: 'content_block_start', index, content_block: { type: 'text' } },
  }) as unknown as SDKMessage;
const textDelta = (text: string, index = 0): SDKMessage =>
  ({
    type: 'stream_event',
    event: {
      type: 'content_block_delta',
      index,
      delta: { type: 'text_delta', text },
    },
  }) as unknown as SDKMessage;
const blockStop = (index = 0): SDKMessage =>
  ({
    type: 'stream_event',
    event: { type: 'content_block_stop', index },
  }) as unknown as SDKMessage;
const textBlock = (text: string, index = 0): SDKMessage[] => [
  blockStartText(index),
  textDelta(text, index),
  blockStop(index),
];
const resultSuccess = (result: string): SDKMessage =>
  ({
    type: 'result',
    subtype: 'success',
    result,
    usage: { input_tokens: 10, output_tokens: 5 },
    num_turns: 1,
  }) as unknown as SDKMessage;

interface FakeQueryHandle {
  interruptCalls: number;
  closeCalls: number;
  /** Messages the provider streamed into the running query. */
  steered?: SDKUserMessage[];
}

/** Scripted async-iterable Query. `gate`, when provided, blocks the stream after
 *  `pre` messages until resolved — used to hold a query "in flight". */
function makeFakeQuery(messages: SDKMessage[], handle: FakeQueryHandle, gate?: Promise<void>) {
  let interrupted = false;
  const gen = (async function* () {
    for (const m of messages) {
      if (interrupted) return;
      yield m;
    }
    if (gate) await gate;
  })();
  const q = gen as AsyncGenerator<SDKMessage> & {
    interrupt: () => Promise<void>;
    close: () => void;
    streamInput: (input: AsyncIterable<SDKUserMessage>) => Promise<void>;
    setPermissionMode?: () => Promise<void>;
  };
  q.interrupt = async () => {
    interrupted = true;
    handle.interruptCalls++;
  };
  q.close = () => {
    handle.closeCalls++;
  };
  q.streamInput = async (input) => {
    for await (const m of input) (handle.steered ??= []).push(m);
  };
  return q;
}

function recordingQueryFn(
  scripts: SDKMessage[][],
  handles: FakeQueryHandle[],
  calls: Array<Parameters<QueryFn>[0]>,
  gate?: Promise<void>,
): QueryFn {
  let idx = 0;
  return ((args: Parameters<QueryFn>[0]) => {
    calls.push(args);
    const handle: FakeQueryHandle = { interruptCalls: 0, closeCalls: 0 };
    handles.push(handle);
    const script = scripts[idx] ?? [];
    // Only the first query is gated (held in flight); continuations run free.
    const g = idx === 0 ? gate : undefined;
    idx++;
    return makeFakeQuery(script, handle, g);
  }) as unknown as QueryFn;
}

async function collect(
  stream: AsyncIterable<{ type: string; [k: string]: unknown }>,
): Promise<Array<{ type: string; [k: string]: unknown }>> {
  const events: Array<{ type: string; [k: string]: unknown }> = [];
  for await (const e of stream) events.push(e);
  return events;
}

let claudeDir: string;
let notifications: Array<{ message: string; level: string }>;
let runtime: BridgeRuntime;
const ctx = () => runtime.queryState.ctx();
let queryCalls: Array<Parameters<QueryFn>[0]>;
let handles: FakeQueryHandle[];
let prevConfigDir: string | undefined;

function makeRuntime(queryFn: QueryFn): BridgeRuntime {
  const sessions = new SessionStore((message, level) => notifications.push({ message, level }), nodeHost);
  return {
    host: nodeHost,
    logger: { ...NOOP_BRIDGE_LOGGER },
    queryState: new QueryState(),
    providerSettings: {},
    longContextSettings: { plan: 'pro', longContextExtraUsage: false },
    sessions,
    ui: {
      notify: (message: string, level: string) => notifications.push({ message, level }),
    } as unknown as BridgeRuntime['ui'],
    askClaudeToolName: 'AskClaude',
    cachedSystemPrompt: [],
    queryFn,
  };
}

beforeEach(() => {
  claudeDir = mkdtempSync(join(tmpdir(), 'cb-prov-'));
  prevConfigDir = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = claudeDir;
  notifications = [];
  queryCalls = [];
  handles = [];
});

afterEach(() => {
  if (prevConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = prevConfigDir;
  rmSync(claudeDir, { recursive: true, force: true });
});

describe('terminal query ownership', () => {
  test.each(['done', 'error'] as const)('retires routing before publishing %s', async (terminal) => {
    const end =
      terminal === 'done'
        ? resultSuccess('done')
        : ({
            type: 'result',
            subtype: 'error_during_execution',
            errors: ['failed'],
          } as unknown as SDKMessage);
    runtime = makeRuntime(recordingQueryFn([[end], [resultSuccess('continued')]], handles, queryCalls));
    const provider = createStreamClaudeAgentSdk(runtime);
    const first = provider(MODEL, makeContext([user('start')]));
    const old = ctx();
    const owner = old.turnOutput!;
    old.turnToolCallIds = ['late'];
    let next: ReturnType<typeof provider> | undefined;
    const push = first.push.bind(first);
    first.push = (event) => {
      if (event.type === terminal) {
        next = provider(MODEL, makeContext([user('start'), owner, toolResult('late', 'contents')]));
      }
      push(event);
    };
    await collect(first);
    expect(queryCalls).toHaveLength(2);
    expect(ctx()).not.toBe(old);
    expect((await next!.result()).stopReason).toBe('stop');
  });

  test.each(['done', 'error'] as const)(
    'old finally cannot remove or overwrite a query started during %s publication',
    async (terminal) => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      runtime = makeRuntime(((args: Parameters<QueryFn>[0]) => {
        queryCalls.push(args);
        const handle = { interruptCalls: 0, closeCalls: 0 };
        handles.push(handle);
        const messages =
          handles.length === 1 && terminal === 'error'
            ? [
                {
                  type: 'result',
                  subtype: 'error_during_execution',
                  errors: ['failed'],
                } as unknown as SDKMessage,
              ]
            : [];
        return makeFakeQuery(messages, handle, handles.length === 1 ? undefined : gate);
      }) as unknown as QueryFn);
      const provider = createStreamClaudeAgentSdk(runtime);
      const first = provider(MODEL, makeContext([user('first')]));
      const old = ctx();
      let current = old;
      const push = first.push.bind(first);
      first.push = (event) => {
        if (event.type === terminal) {
          provider(MODEL, makeContext([user('second')]));
          current = ctx();
        }
        push(event);
      };
      await collect(first);
      for (let i = 0; handles[0].closeCalls === 0 && i < 100; i++) await Promise.resolve();
      expect(handles[0].closeCalls).toBe(1);
      expect(current).not.toBe(old);
      current.turnToolCallIds = ['next'];
      let delivered = false;
      finalizeCurrentStream(current, 'toolUse');
      current.pendingToolCalls.set('next', {
        toolName: 'read',
        resolve: () => {
          delivered = true;
        },
      });
      const next = provider(MODEL, makeContext([user('second'), current.turnOutput!, toolResult('next', 'contents')]));
      expect(delivered).toBe(true);
      expect(queryCalls).toHaveLength(2);
      release();
      await collect(next);
    },
  );

  test.each([undefined, 'pi-session'])(
    'queues owned early results before handler registration (session=%s)',
    async (sessionId) => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const call = {
        type: 'assistant',
        message: {
          content: [{ type: 'tool_use', id: 'early', name: 'mcp__custom-tools__read', input: { path: 'file' } }],
        },
      } as unknown as SDKMessage;
      runtime = makeRuntime(recordingQueryFn([[call]], handles, queryCalls, gate));
      const provider = createStreamClaudeAgentSdk(runtime);
      const options = { sessionId } as SimpleStreamOptions;
      const first = provider(MODEL, makeContext([user('read')]), options);
      const owner = await first.result();
      const current = ctx();
      expect(owner.stopReason).toBe('toolUse');
      expect(current.pendingToolCalls.size).toBe(0);
      const next = provider(MODEL, makeContext([user('read'), owner, toolResult('early', 'contents')]), options);
      expect(queryCalls).toHaveLength(1);
      expect(current.pendingResults.get('early')?.content).toEqual([{ type: 'text', text: 'contents' }]);
      release();
      expect((await next.result()).stopReason).toBe('stop');
    },
  );

  test.each(['different-session', 'different-model', 'copied-owner'])(
    'does not route colliding IDs from %s',
    async (scenario) => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      runtime = makeRuntime(recordingQueryFn([[], [resultSuccess('handoff')]], handles, queryCalls, gate));
      const provider = createStreamClaudeAgentSdk(runtime);
      const options = { sessionId: scenario === 'copied-owner' ? undefined : 'owner' } as SimpleStreamOptions;
      provider(MODEL, makeContext([user('first')]), options);
      const current = ctx();
      current.turnToolCallIds = ['collision'];
      let delivered = false;
      current.pendingToolCalls.set('collision', {
        toolName: 'read',
        resolve: () => {
          delivered = true;
        },
      });
      const owner = scenario === 'copied-owner' ? { ...current.turnOutput! } : current.turnOutput!;
      const next = provider(
        scenario === 'different-model' ? { ...MODEL, id: 'claude-opus-4-6' } : MODEL,
        makeContext([user('first'), owner, toolResult('collision', 'independent')]),
        { sessionId: scenario === 'different-session' ? 'other' : options.sessionId } as SimpleStreamOptions,
      );
      expect(delivered).toBe(false);
      expect(queryCalls).toHaveLength(2);
      expect((await next.result()).stopReason).toBe('stop');
      release();
      await vi.waitFor(() => expect(handles[0].closeCalls).toBe(1));
    },
  );
});

describe('factory isolation', () => {
  test.each(['A', 'B'] as const)('concurrent runtimes isolate outputs, stores and %s aborts', async (aborted) => {
    let releaseA!: () => void;
    let releaseB!: () => void;
    const gateA = new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    const gateB = new Promise<void>((resolve) => {
      releaseB = resolve;
    });
    const handlesA: FakeQueryHandle[] = [];
    const handlesB: FakeQueryHandle[] = [];
    const callsA: Array<Parameters<QueryFn>[0]> = [];
    const callsB: Array<Parameters<QueryFn>[0]> = [];
    const runtimeA = makeRuntime(
      recordingQueryFn(
        [[sysInit('session-A'), ...textBlock('only A'), resultSuccess('only A')]],
        handlesA,
        callsA,
        gateA,
      ),
    );
    const runtimeB = makeRuntime(
      recordingQueryFn(
        [[sysInit('session-B'), ...textBlock('only B'), resultSuccess('only B')]],
        handlesB,
        callsB,
        gateB,
      ),
    );
    const cwdA = join(claudeDir, 'host-A');
    const cwdB = join(claudeDir, 'host-B');
    const providerA = createStreamClaudeAgentSdk(runtimeA, { cwd: cwdA });
    const providerB = createStreamClaudeAgentSdk(runtimeB, { cwd: cwdB });
    const controllerA = new AbortController();
    const controllerB = new AbortController();
    const streamA = providerA(MODEL, makeContext([user('A')]), {
      sessionId: 'same-session',
      signal: controllerA.signal,
    });
    const contextA = runtimeA.queryState.ctx();
    const streamB = providerB(MODEL, makeContext([user('B')]), {
      sessionId: 'same-session',
      signal: controllerB.signal,
    });
    try {
      expect(contextA.sessionId).toBe('same-session');
      expect(contextA.currentPiStream).toBe(streamA);
      expect(contextA.sessions).toBe(runtimeA.sessions);
      // Let both scripted outputs arrive, but keep their completion callbacks gated.
      for (let i = 0; i < 100; i++) await Promise.resolve();
      (aborted === 'A' ? controllerA : controllerB).abort();
      expect(handlesA[0].interruptCalls).toBe(aborted === 'A' ? 1 : 0);
      expect(handlesB[0].interruptCalls).toBe(aborted === 'B' ? 1 : 0);
      // Complete B first; A's late callbacks must not mutate B's output/store.
      releaseB();
      const outputB = await streamB.result();
      expect(outputB.content).toEqual([{ type: 'text', text: 'only B' }]);
      expect(outputB.stopReason).toBe(aborted === 'B' ? 'aborted' : 'stop');
      expect(runtimeB.sessions.current?.sessionId).toBe(aborted === 'B' ? undefined : 'session-B');
      releaseA();
      const outputA = await streamA.result();
      expect(outputA.content).toEqual([{ type: 'text', text: 'only A' }]);
      expect(outputA.stopReason).toBe(aborted === 'A' ? 'aborted' : 'stop');
      expect(runtimeA.sessions.current?.sessionId).toBe(aborted === 'A' ? undefined : 'session-A');
      expect(runtimeB.sessions.current?.sessionId).toBe(aborted === 'B' ? undefined : 'session-B');
      expect(outputB.content).toEqual([{ type: 'text', text: 'only B' }]);
      expect(callsA).toHaveLength(1);
      expect(callsB).toHaveLength(1);
      expect(callsA[0].options?.cwd).toBe(cwdA);
      expect(callsB[0].options?.cwd).toBe(cwdB);
    } finally {
      releaseA();
      releaseB();
      for (let i = 0; i < 100; i++) await Promise.resolve();
    }
  });
});

describe('fresh query', () => {
  test.each([false, true])('honors scoped cwd and per-call override (override=%s)', async (override) => {
    runtime = makeRuntime(recordingQueryFn([[resultSuccess('ok')]], handles, queryCalls));
    const originalCwd = process.cwd();
    const provider = createStreamClaudeAgentSdk(runtime, { cwd: claudeDir });
    const options = override ? ({ cwd: originalCwd } as SimpleStreamOptions) : undefined;
    await provider(MODEL, makeContext([user('hi')]), options).result();
    expect(queryCalls[0].options?.cwd).toBe(override ? originalCwd : claudeDir);
    expect(process.cwd()).toBe(originalCwd);
  });

  test('streams text and finalizes with a done event', async () => {
    const queryFn = recordingQueryFn(
      [[sysInit('sess-aaaa1111'), ...textBlock('hello world'), resultSuccess('hello world')]],
      handles,
      queryCalls,
    );
    runtime = makeRuntime(queryFn);
    const stream = createStreamClaudeAgentSdk(runtime)(MODEL, makeContext([user('hi')]));

    const events = await collect(stream);

    expect(queryCalls).toHaveLength(1);
    expect(events[0].type).toBe('start');
    expect(events.at(-1)!.type).toBe('done');
    expect(events.at(-1)!.reason).toBe('stop');
    // Delegated event-mapping detail lives in stream-processing tests; here we
    // only assert the streamed text surfaced somewhere in the sequence.
    const text = events
      .filter((e) => e.type === 'text_delta')
      .map((e) => e.delta as string)
      .join('');
    expect(text).toContain('hello world');
  });

  test.each(['error_max_turns', 'error_during_execution', 'success'] as const)(
    'surfaces failed SDK %s results as errors rather than successful stops',
    async (subtype) => {
      const result = {
        type: 'result',
        subtype,
        is_error: true,
        result: 'SDK query failed',
        errors: ['SDK query failed'],
      } as unknown as SDKMessage;
      runtime = makeRuntime(recordingQueryFn([[sysInit('sess-error'), result]], handles, queryCalls));
      const events = await collect(createStreamClaudeAgentSdk(runtime)(MODEL, makeContext([user('hi')])));
      expect(events.at(-1)).toMatchObject({
        type: 'error',
        reason: 'error',
        error: { errorMessage: `Claude query ${subtype}: SDK query failed` },
      });
      expect(events.some((event) => event.type === 'done')).toBe(false);
      expect(runtime.sessions.current).toBeNull();
    },
  );

  test('passes the resolved cli model id to the SDK', async () => {
    const queryFn = recordingQueryFn([[sysInit('sess-bbbb2222'), resultSuccess('ok')]], handles, queryCalls);
    runtime = makeRuntime(queryFn);
    await collect(createStreamClaudeAgentSdk(runtime)(MODEL, makeContext([user('hi')])));

    expect(queryCalls[0].options?.extraArgs?.model).toBe('claude-opus-4-7');
  });

  test('commits the captured session id after a successful query', async () => {
    const queryFn = recordingQueryFn([[sysInit('sess-cccc3333'), resultSuccess('done')]], handles, queryCalls);
    runtime = makeRuntime(queryFn);
    await collect(createStreamClaudeAgentSdk(runtime)(MODEL, makeContext([user('hi')])));

    expect(runtime.sessions.current?.sessionId).toBe('sess-cccc3333');
  });

  test('closes the SDK query and clears the active context when done', async () => {
    const queryFn = recordingQueryFn([[sysInit('sess-dddd4444'), resultSuccess('done')]], handles, queryCalls);
    runtime = makeRuntime(queryFn);
    await collect(createStreamClaudeAgentSdk(runtime)(MODEL, makeContext([user('hi')])));

    expect(handles[0].closeCalls).toBeGreaterThan(0);
    expect(ctx().activeQuery).toBeNull();
  });
});

describe('tool-result delivery', () => {
  test.each([{}, { path: 'missing' }])('continues after a host tool error for %j', async (input) => {
    const delivered: unknown[] = [];
    let queries = 0;
    const queryFn = ((args: Parameters<QueryFn>[0]) => {
      queries++;
      const sdk = (async function* () {
        const config = args.options?.mcpServers?.['custom-tools'];
        if (config?.type !== 'sdk') throw new Error('Missing bridge MCP server');
        const client = new Client({ name: 'provider-test', version: '1.0.0' });
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        try {
          await config.instance.connect(serverTransport);
          await client.connect(clientTransport);
          yield sysInit('sess-tool-error');
          for (const [id, arguments_] of [
            ['bad', input],
            ['fixed', { path: 'exists' }],
          ] as const) {
            const events = [
              { type: 'message_start' },
              {
                type: 'content_block_start',
                index: 0,
                content_block: {
                  type: 'tool_use',
                  id,
                  name: 'mcp__custom-tools__read',
                  input: arguments_,
                },
              },
              { type: 'content_block_stop', index: 0 },
              { type: 'message_stop' },
            ];
            for (const event of events) yield { type: 'stream_event', event } as unknown as SDKMessage;
            delivered.push(await client.callTool({ name: 'read', arguments: arguments_ }));
          }
          yield* textBlock('Recovered after the tool error');
          yield resultSuccess('Recovered after the tool error');
        } finally {
          await client.close();
          await config.instance.close();
        }
      })();
      return Object.assign(sdk, { close() {}, async interrupt() {} });
    }) as unknown as QueryFn;
    runtime = makeRuntime(queryFn);
    const stream = createStreamClaudeAgentSdk(runtime);
    const messages: Messages = [user('read the file')];
    const context = (): Context => ({
      messages,
      tools: [
        {
          name: 'read',
          description: 'Read a file',
          parameters: {
            type: 'object',
            properties: { path: { type: 'string' } },
            required: ['path'],
          },
        } as never,
      ],
    });
    const first = await stream(MODEL, context()).result();
    expect(first.stopReason).toBe('toolUse');
    await new Promise<void>((resolve) => setImmediate(resolve));
    messages.push(first, { ...toolResult('bad', 'Pi tool error'), isError: true });
    const corrected = await stream(MODEL, context()).result();
    expect(corrected.stopReason).toBe('toolUse');
    expect(corrected.content).toContainEqual({
      type: 'toolCall',
      id: 'fixed',
      name: 'read',
      arguments: { path: 'exists' },
    });
    messages.push(corrected, toolResult('fixed', 'file contents'));
    const final = await stream(MODEL, context()).result();
    expect(final.content).toContainEqual({ type: 'text', text: 'Recovered after the tool error' });
    expect(final.stopReason).toBe('stop');
    expect(queries).toBe(1);
    expect(delivered).toEqual([
      expect.objectContaining({ isError: true, content: [{ type: 'text', text: 'Pi tool error' }] }),
      expect.objectContaining({ content: [{ type: 'text', text: 'file contents' }] }),
    ]);
  });

  test.each(['result', 'throw'])(
    'surfaces detached SDK %s failure without retrying or corrupting its completed turn',
    async (kind) => {
      const call = {
        type: 'assistant',
        message: {
          content: [{ type: 'tool_use', id: 'tc-1', name: 'mcp__custom-tools__read', input: { path: 'file' } }],
        },
      } as unknown as SDKMessage;
      const failure = {
        type: 'result',
        subtype: 'error_during_execution',
        errors: ['Tool wait failed'],
      } as unknown as SDKMessage;
      const recorded = recordingQueryFn(
        [
          [sysInit('sess-lost'), call, failure],
          [sysInit('sess-recovered'), resultSuccess('continuing')],
        ],
        handles,
        queryCalls,
      );
      runtime = makeRuntime(
        kind === 'result'
          ? recorded
          : (((args: Parameters<QueryFn>[0]) => {
              queryCalls.push(args);
              const sdk = (async function* () {
                yield sysInit('sess-lost');
                yield call;
                throw new Error('Tool wait failed');
              })();
              return Object.assign(sdk, { close() {}, async interrupt() {} });
            }) as unknown as QueryFn),
      );
      const stream = createStreamClaudeAgentSdk(runtime);
      const first = stream(MODEL, makeContext([user('read the file')]));
      await collect(first);
      const completedTurn = await first.result();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(ctx().activeQuery).toBeNull();
      expect(completedTurn.stopReason).toBe('toolUse');

      const next = stream(
        MODEL,
        makeContext([
          user('read the file'),
          completedTurn,
          { ...toolResult('tc-1', 'Operation aborted'), isError: true },
        ]),
      );
      const events = await collect(next);
      expect(queryCalls).toHaveLength(1);
      expect(events.map((event) => event.type)).toEqual(['error']);
      expect((await next.result()).stopReason).toBe('error');
      expect((await next.result()).errorMessage).toContain('Tool wait failed');
      expect(completedTurn.stopReason).toBe('toolUse');
      if (kind === 'result') {
        const unrelated = stream(
          MODEL,
          makeContext([user('read the file'), completedTurn, toolResult('tc-1', 'contents')]),
          { sessionId: 'another-pi-session' },
        );
        await collect(unrelated);
        expect(queryCalls).toHaveLength(2);
        expect(queryCalls[1].prompt).toBe(HANDOFF_PROMPT);
        expect((await unrelated.result()).stopReason).toBe('stop');
      }
    },
  );

  test.each(['consumed', 'repeat', 'fresh', 'departure', 'shutdown', 'sessionless isolation'])(
    'retires detached failure correctly: %s',
    async (scenario) => {
      const call = {
        type: 'assistant',
        message: {
          content: [{ type: 'tool_use', id: 'tc-1', name: 'mcp__custom-tools__read', input: { path: 'file' } }],
        },
      } as unknown as SDKMessage;
      const failure = {
        type: 'result',
        subtype: 'error_during_execution',
        errors: ['Detached failure'],
      } as unknown as SDKMessage;
      runtime = makeRuntime(
        recordingQueryFn(
          [
            [sysInit('failed'), call, failure],
            [sysInit('recovered'), resultSuccess('ok')],
          ],
          handles,
          queryCalls,
        ),
      );
      const stream = createStreamClaudeAgentSdk(runtime);
      const options = scenario === 'sessionless isolation' ? undefined : { sessionId: 'pi-session' };
      const initialUser = user('read file');
      const first = stream(MODEL, makeContext([initialUser]), options);
      await collect(first);
      const owner = await first.result();
      await new Promise<void>((resolve) => setImmediate(resolve));
      const tail = [initialUser, owner, toolResult('tc-1', 'contents')];

      if (scenario === 'consumed' || scenario === 'repeat') {
        const error = stream(MODEL, makeContext(tail), options);
        expect((await collect(error)).map((event) => event.type)).toEqual(['error']);
        expect((await error.result()).errorMessage).toContain('Detached failure');
      } else if (scenario === 'departure' || scenario === 'shutdown') {
        stream.releaseStaleQueries(scenario === 'shutdown' ? undefined : { provider: 'other', id: 'B' }, 'pi-session');
      }

      const messages =
        scenario === 'sessionless isolation'
          ? [user('independent transcript'), { ...owner }, toolResult('tc-1', 'independent contents')]
          : scenario === 'fresh' || scenario === 'consumed'
            ? [...tail, user('new request')]
            : tail;
      const recovered = stream(MODEL, makeContext(messages), options);
      await collect(recovered);
      expect((await recovered.result()).stopReason).toBe('stop');
      expect(queryCalls).toHaveLength(2);
      expect(queryCalls[1].prompt).toBe(
        scenario === 'fresh' || scenario === 'consumed' ? 'new request' : HANDOFF_PROMPT,
      );

      if (scenario === 'sessionless isolation') {
        // The independent transcript must neither receive nor consume this owner's failure.
        const original = stream(MODEL, makeContext(tail));
        expect((await collect(original)).map((event) => event.type)).toEqual(['error']);
        expect((await original.result()).errorMessage).toContain('Detached failure');
        expect(queryCalls).toHaveLength(2);
      }
    },
  );

  test('routes a matching tool result to a waiting handler and defers no query', async () => {
    let releaseGate!: () => void;
    const gate = new Promise<void>((r) => {
      releaseGate = r;
    });
    const queryFn = recordingQueryFn([[sysInit('sess-eeee5555')]], handles, queryCalls, gate);
    runtime = makeRuntime(queryFn);
    const stream = createStreamClaudeAgentSdk(runtime);

    // Start a query that stays in flight (gated), then register a waiting handler
    // as the MCP server would when Claude invokes a custom tool.
    stream(MODEL, makeContext([user('do a thing')]));
    await Promise.resolve();
    const queryCtx = ctx();
    let delivered: McpResult | undefined;
    queryCtx.pendingToolCalls.set('tc-1', {
      toolName: 'mcp__custom-tools__read',
      resolve: (r) => {
        delivered = r;
      },
    });
    queryCtx.latestCursor = 1;

    const attached = queryCtx.currentPiStream;
    const competing = stream(
      MODEL,
      makeContext([user('do a thing'), queryCtx.turnOutput!, toolResult('tc-1', 'wrong')]),
    );
    expect(await competing.result()).toMatchObject({
      stopReason: 'error',
      errorMessage: expect.stringContaining('attached'),
    });
    expect(queryCtx.currentPiStream).toBe(attached);
    expect(queryCtx.latestCursor).toBe(1);
    expect(delivered).toBeUndefined();
    finalizeCurrentStream(queryCtx, 'toolUse');

    // A second stream call carrying the tool result must route to the handler,
    // not spawn a new query.
    const callsBefore = queryCalls.length;
    const followUp = stream(
      MODEL,
      makeContext([user('do a thing'), queryCtx.turnOutput!, toolResult('tc-1', 'file contents')]),
    );

    expect(queryCalls.length).toBe(callsBefore);
    expect(delivered).toBeDefined();
    const block = delivered?.content[0];
    expect(block?.type === 'text' ? block.text : undefined).toBe('file contents');
    expect(queryCtx.pendingToolCalls.has('tc-1')).toBe(false);

    // The tool-result call claims the shared stream, so the *follow-up* stream is
    // the one finalized once the gated query completes.
    releaseGate();
    await collect(followUp);
  });
});

describe('abort', () => {
  test('interrupts the query, rotates the session, and emits an error event', async () => {
    let releaseGate!: () => void;
    const gate = new Promise<void>((r) => {
      releaseGate = r;
    });
    const controller = new AbortController();
    const queryFn = recordingQueryFn([[sysInit('sess-ffff6666'), textDelta('partial')]], handles, queryCalls, gate);
    runtime = makeRuntime(queryFn);
    runtime.sessions.commit('sess-ffff6666', 0, process.cwd());

    const options = { signal: controller.signal } as unknown as SimpleStreamOptions;
    const stream = createStreamClaudeAgentSdk(runtime)(MODEL, makeContext([user('long task')]), options);

    await Promise.resolve();
    controller.abort();
    releaseGate();

    const events = await collect(stream);

    expect(handles[0].interruptCalls).toBeGreaterThan(0);
    expect(events.at(-1)!.type).toBe('error');
    expect(events.at(-1)!.reason).toBe('aborted');
    expect(runtime.sessions.current).toBeNull();
    expect(ctx().activeQuery).toBeNull();
  });
});

describe('steering', () => {
  test("queues a user message sent during tool-wait as the running query's next turn", async () => {
    let releaseGate!: () => void;
    const gate = new Promise<void>((r) => {
      releaseGate = r;
    });
    runtime = makeRuntime(recordingQueryFn([[sysInit('sess-7777aaaa')]], handles, queryCalls, gate));
    const stream = createStreamClaudeAgentSdk(runtime);

    stream(MODEL, makeContext([user('start')]));
    await Promise.resolve();
    const queryCtx = ctx();
    let delivered: McpResult | undefined;
    finalizeCurrentStream(queryCtx, 'toolUse');
    queryCtx.pendingToolCalls.set('tc-9', {
      toolName: 'mcp__custom-tools__read',
      resolve: (r) => {
        delivered = r;
      },
    });
    const followUp = stream(
      MODEL,
      makeContext([user('start'), queryCtx.turnOutput!, toolResult('tc-9', 'result'), user('also do this next')]),
    );
    await new Promise<void>((resolve) => setImmediate(resolve));

    // A user turn Claude reads as an instruction, not text inside the tool result.
    expect(handles[0].steered).toEqual([
      {
        type: 'user',
        message: { role: 'user', content: 'also do this next' },
        parent_tool_use_id: null,
        priority: 'next',
      },
    ]);
    expect(delivered?.content).toEqual([{ type: 'text', text: 'result' }]);

    releaseGate();
    await collect(followUp);
    // Claude already has the message, so nothing replays it after the run.
    expect(queryCalls).toHaveLength(1);
  });
});

describe('orphaned queries', () => {
  const read = { name: 'read', description: 'Read', parameters: { type: 'object', properties: {} } };
  const withTools = (messages: Messages): Context =>
    ({ ...makeContext(messages), tools: [read] }) as unknown as Context;

  async function startIdleQuery(stream: ReturnType<typeof createStreamClaudeAgentSdk>, start: Messages[number]) {
    stream(MODEL, withTools([start]), { sessionId: 'owner' });
    await Promise.resolve();
    const old = ctx();
    old.currentPiStream = null;
    old.turnToolCallIds = ['tc-1'];
    let delivered: McpResult | undefined;
    old.pendingToolCalls.set('tc-1', {
      toolName: 'read',
      resolve: (r) => {
        delivered = r;
      },
    });
    return { old, delivered: () => delivered };
  }

  test.each([
    ['a new prompt in the same session', true],
    ['another session', false],
    ['an active turn', false],
  ] as const)('a tool-bearing call from %s releases the idle query: %p', async (scenario, releases) => {
    let releaseGate!: () => void;
    const gate = new Promise<void>((r) => (releaseGate = r));
    runtime = makeRuntime(
      recordingQueryFn([[sysInit('sess-orphan')], [resultSuccess('next')]], handles, queryCalls, gate),
    );
    const stream = createStreamClaudeAgentSdk(runtime);
    const start = user('start');
    const { old, delivered } = await startIdleQuery(stream, start);
    if (scenario === 'an active turn') old.currentPiStream = {} as never;

    // pi dropped tc-1 (no tool result) and moved on to a new request.
    const next = stream(MODEL, withTools([start, old.turnOutput!, user('new task')]), {
      sessionId: scenario === 'another session' ? 'other' : 'owner',
    });

    expect(old.released).toBe(releases);
    expect(handles[0].interruptCalls).toBe(releases ? 1 : 0);
    const block = delivered()?.content[0];
    expect(block?.type === 'text' ? block.text : undefined).toBe(releases ? 'Operation aborted' : undefined);
    expect(queryCalls).toHaveLength(2);
    releaseGate();
    await collect(next);
  });

  test.each(['owner', 'compaction-uuid'])(
    'a tool-less side call on session %s neither releases nor blocks the live query',
    async (sessionId) => {
      let releaseGate!: () => void;
      const gate = new Promise<void>((r) => (releaseGate = r));
      runtime = makeRuntime(
        recordingQueryFn([[sysInit('sess-main')], [resultSuccess('summary')]], handles, queryCalls, gate),
      );
      const stream = createStreamClaudeAgentSdk(runtime);
      const start = user('start');
      const { old, delivered } = await startIdleQuery(stream, start);

      // pi compaction: no tools, the caller's session id or a fresh uuid.
      await collect(stream(MODEL, makeContext([user('summarize this')]), { sessionId }));
      expect(old.released).toBe(false);

      const next = stream(MODEL, withTools([start, old.turnOutput!, toolResult('tc-1', 'ok'), user('actually stop')]), {
        sessionId: 'owner',
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(old.released).toBe(false);
      expect(delivered()?.content).toEqual([{ type: 'text', text: 'ok' }]);
      expect(handles[0].steered?.map((m) => m.message.content)).toEqual(['actually stop']);
      expect(queryCalls).toHaveLength(2);
      releaseGate();
      await collect(next);
    },
  );
});

describe('model swap', () => {
  const SESSION = 'pi-session-1';
  const otherModel = { provider: 'openai', id: 'gpt-5' };
  const toolCallFrom = (provider: string, model: string, id: string) =>
    ({
      role: 'assistant',
      provider,
      model,
      stopReason: 'toolUse',
      content: [{ type: 'toolCall', id, name: 'read', arguments: {} }],
      timestamp: Date.now(),
    }) as unknown as Messages[number];
  const sessionOptions = { sessionId: SESSION } as unknown as SimpleStreamOptions;

  async function startIdleQuery() {
    const stream = createStreamClaudeAgentSdk(runtime);
    stream(MODEL, makeContext([user('do a thing')]), sessionOptions);
    await Promise.resolve();
    const queryCtx = ctx();
    // The turn ended with a tool call: pi stream done, handler waiting.
    queryCtx.currentPiStream = null;
    let delivered: McpResult | undefined;
    queryCtx.pendingToolCalls.set('tc-1', {
      toolName: 'mcp__custom-tools__read',
      resolve: (r) => {
        delivered = r;
      },
    });
    queryCtx.turnToolCallIds = ['tc-1'];
    return { stream, queryCtx, delivered: () => delivered };
  }

  test('releases an idle query when its session switches to another model', async () => {
    let releaseGate!: () => void;
    const gate = new Promise<void>((r) => (releaseGate = r));
    runtime = makeRuntime(recordingQueryFn([[sysInit('sess-swap0001')]], handles, queryCalls, gate));
    runtime.sessions.commit('sess-swap0001', 1, process.cwd(), SESSION);
    const { stream, queryCtx, delivered } = await startIdleQuery();

    stream.releaseStaleQueries(otherModel, SESSION);

    const block = delivered()?.content[0];
    expect(block?.type === 'text' ? block.text : undefined).toBe('Operation aborted');
    expect(handles[0].interruptCalls).toBeGreaterThan(0);
    expect(runtime.sessions.current).toBeNull();
    // The shared context is fresh, so the next query is not treated as nested.
    expect(ctx()).not.toBe(queryCtx);
    expect(ctx().activeQuery).toBeNull();
    releaseGate();
  });

  test('keeps queries of the same model or another session', async () => {
    let releaseGate!: () => void;
    const gate = new Promise<void>((r) => (releaseGate = r));
    runtime = makeRuntime(recordingQueryFn([[sysInit('sess-swap0002')]], handles, queryCalls, gate));
    const { stream, delivered } = await startIdleQuery();

    stream.releaseStaleQueries({ provider: 'claude-bridge', id: MODEL.id }, SESSION);
    stream.releaseStaleQueries(otherModel, 'another-session');
    stream.releaseStaleQueries(otherModel, undefined);

    expect(delivered()).toBeUndefined();
    expect(handles[0].interruptCalls).toBe(0);
    releaseGate();
  });

  test("continues another model's tool results in a fresh query", async () => {
    runtime = makeRuntime(
      recordingQueryFn(
        [[sysInit('sess-swap0003'), ...textBlock('continuing'), resultSuccess('continuing')]],
        handles,
        queryCalls,
      ),
    );
    const events = await collect(
      createStreamClaudeAgentSdk(runtime)(
        MODEL,
        makeContext([
          user('read the file'),
          toolCallFrom('openai', 'gpt-5', 'call_abc|fc_1'),
          toolResult('call_abc|fc_1', 'file contents'),
        ]),
        sessionOptions,
      ),
    );

    expect(queryCalls).toHaveLength(1);
    expect(queryCalls[0].prompt).toBe(HANDOFF_PROMPT);
    // The tool results went into the rebuilt session it resumes.
    expect(queryCalls[0].options?.resume).toBeDefined();
    expect(events.at(-1)!.type).toBe('done');
    const text = events
      .filter((e) => e.type === 'text_delta')
      .map((e) => e.delta as string)
      .join('');
    expect(text).toContain('continuing');
  });

  test('resumes orphaned results of its own tool calls instead of silently stopping', async () => {
    runtime = makeRuntime(
      recordingQueryFn([[sysInit('sess-recover'), resultSuccess('continuing')]], handles, queryCalls),
    );
    const stream = createStreamClaudeAgentSdk(runtime)(
      MODEL,
      makeContext([
        user('read the file'),
        toolCallFrom('claude-bridge', MODEL.id, 'toolu_1'),
        toolResult('toolu_1', 'file contents'),
      ]),
    );
    const events = await collect(stream);

    expect(queryCalls).toHaveLength(1);
    expect(queryCalls[0].prompt).toBe(HANDOFF_PROMPT);
    expect(events.at(-1)).toMatchObject({ type: 'done', reason: 'stop' });
    expect((await stream.result()).content).toContainEqual({ type: 'text', text: 'continuing' });
  });

  test('does not resume tool results when explicitly cancelled', async () => {
    runtime = makeRuntime(recordingQueryFn([], handles, queryCalls));
    const controller = new AbortController();
    controller.abort();
    const stream = createStreamClaudeAgentSdk(runtime)(
      MODEL,
      makeContext([
        user('read the file'),
        toolCallFrom('claude-bridge', MODEL.id, 'toolu_1'),
        toolResult('toolu_1', 'Operation aborted'),
      ]),
      { signal: controller.signal },
    );
    const events = await collect(stream);
    expect(queryCalls).toHaveLength(0);
    expect(events.at(-1)).toMatchObject({ type: 'error', reason: 'aborted' });
  });

  test('switching claude models mid-run moves the tool results to the new model', async () => {
    let releaseGate!: () => void;
    const gate = new Promise<void>((r) => (releaseGate = r));
    runtime = makeRuntime(
      recordingQueryFn(
        [
          [sysInit('sess-swap0004')],
          [sysInit('sess-swap0005'), ...textBlock('haiku here'), resultSuccess('haiku here')],
        ],
        handles,
        queryCalls,
        gate,
      ),
    );
    const { stream, delivered } = await startIdleQuery();
    const haiku = { ...MODEL, id: 'claude-haiku-4-5' } as Model<Api>;

    const followUp = stream(
      haiku,
      makeContext([
        user('do a thing'),
        toolCallFrom('claude-bridge', MODEL.id, 'tc-1'),
        toolResult('tc-1', 'file contents'),
      ]),
      sessionOptions,
    );
    releaseGate();
    const events = await collect(followUp);

    // The opus query was released, not fed the result.
    const block = delivered()?.content[0];
    expect(block?.type === 'text' ? block.text : undefined).toBe('Operation aborted');
    expect(queryCalls).toHaveLength(2);
    expect(queryCalls[1].options?.extraArgs?.model).toBe('claude-haiku-4-5');
    expect(queryCalls[1].prompt).toBe(HANDOFF_PROMPT);
    expect(events.at(-1)!.type).toBe('done');
  });
});

describe('pi 0.87 transcript context', () => {
  test('bridges tools and prompt that only arrive in system messages', async () => {
    runtime = makeRuntime(recordingQueryFn([[sysInit('sess-0870aaaa'), resultSuccess('ok')]], handles, queryCalls));
    const catalog =
      '<available_skills><skill><name>po-testing</name><description>Run focused tests.</description></skill></available_skills>';
    const context = {
      messages: [
        {
          role: 'system',
          content: 'you are pi',
          toolsAdded: [
            { name: 'bash', description: 'run', parameters: { type: 'object', properties: {} } },
            {
              name: 'load_skill',
              description: `Load a skill by name.\n${catalog}`,
              parameters: { type: 'object', properties: {} },
            },
          ],
          timestamp: 0,
        },
        user('good day sir'),
      ],
    } as unknown as Context;

    await collect(createStreamClaudeAgentSdk(runtime)(MODEL, context));

    expect(queryCalls).toHaveLength(1);
    expect(Object.keys(queryCalls[0].options?.mcpServers ?? {})).toEqual(['custom-tools']);
    const prompt = queryCalls[0].options?.systemPrompt;
    expect(typeof prompt).toBe('object');
    const append = typeof prompt === 'object' && 'append' in prompt ? prompt.append : undefined;
    expect(append).toContain(catalog);
    expect(append).toContain('mcp__custom-tools__load_skill');
    // The system message is not conversation history: a fresh session, no resume.
    expect(queryCalls[0].options?.resume).toBeUndefined();
  });
});

test.each([
  ['claude-fable-5-2', undefined, undefined, '5m'],
  ['claude-fable-5-2', 'short', undefined, '5m'],
  ['claude-fable-5-2', 'long', undefined, '1h'],
  ['claude-fable-5-2', undefined, '1h', '1h'],
  ['claude-fable-5-2', 'short', '1h', '5m'],
  ['claude-fable-5-2', 'none', '1h', undefined],
  ['claude-opus-4-7', undefined, undefined, '5m'],
  ['claude-opus-4-7', undefined, 'invalid', '5m'],
] as const)(
  'cache TTL for %s, retention %s, environment %s is %s',
  async (id, cacheRetention, environmentTtl, expected) => {
    vi.stubEnv('CLAUDE_CODE_PROMPT_CACHE_TTL', environmentTtl);
    runtime = makeRuntime(recordingQueryFn([[resultSuccess('ok')]], handles, queryCalls));
    const diagnostic = vi.spyOn(runtime.logger, 'diagDump');
    try {
      await collect(
        createStreamClaudeAgentSdk(runtime)({ ...MODEL, id }, makeContext([user('hi')]), { cacheRetention }),
      );
      if (!expected) expect(queryCalls[0].options?.settings).not.toHaveProperty('promptCacheTtl');
      else expect(queryCalls[0].options?.settings).toMatchObject({ promptCacheTtl: expected });
      expect(queryCalls[0].options?.env).not.toHaveProperty('CLAUDE_CODE_PROMPT_CACHE_TTL');
      expect(diagnostic).toHaveBeenCalledWith(
        'cache_query',
        expect.objectContaining({
          cacheDisabled: cacheRetention === 'none',
          requestedTtlSeconds: expected === '1h' ? 3600 : expected === '5m' ? 300 : 0,
        }),
      );
    } finally {
      diagnostic.mockRestore();
      vi.unstubAllEnvs();
    }
  },
);

test('retention is query-local and dynamic host prompts opt out of snapshots', async () => {
  const before = process.env.DISABLE_PROMPT_CACHING;
  runtime = makeRuntime(
    recordingQueryFn([[resultSuccess('ok')], [resultSuccess('ok')], [resultSuccess('ok')]], handles, queryCalls),
  );
  const stream = createStreamClaudeAgentSdk(runtime);
  for (const cacheRetention of ['short', 'long', 'none'] as const)
    await collect(stream(MODEL, makeContext([user('hi')]), { cacheRetention }));
  expect(queryCalls[0].options?.settings).toMatchObject({ promptCacheTtl: '5m' });
  expect(queryCalls[1].options?.settings).toMatchObject({ promptCacheTtl: '1h' });
  expect(queryCalls[2].options?.env?.DISABLE_PROMPT_CACHING).toBe('1');
  expect(process.env.DISABLE_PROMPT_CACHING).toBe(before);
  expect(queryCalls[0].options?.systemPrompt).toMatchObject({ snapshot: false });
});

test('prompt caching stays on even when the process disables it', async () => {
  const before = process.env.DISABLE_PROMPT_CACHING;
  process.env.DISABLE_PROMPT_CACHING = '1';
  try {
    runtime = makeRuntime(recordingQueryFn([[resultSuccess('ok')]], handles, queryCalls));
    await collect(createStreamClaudeAgentSdk(runtime)(MODEL, makeContext([user('hi')]), { cacheRetention: 'short' }));
    expect(queryCalls[0].options?.env?.DISABLE_PROMPT_CACHING).toBeUndefined();
    expect(process.env.DISABLE_PROMPT_CACHING).toBe('1');
  } finally {
    if (before === undefined) delete process.env.DISABLE_PROMPT_CACHING;
    else process.env.DISABLE_PROMPT_CACHING = before;
  }
});

test('unforwarded prompt changes preserve a live query', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  runtime = makeRuntime(recordingQueryFn([[]], handles, queryCalls, gate));
  runtime.providerSettings.appendSystemPrompt = false;
  const provider = createStreamClaudeAgentSdk(runtime);
  provider(MODEL, makeContext([user('start')]));
  const old = ctx();
  old.currentPiStream = null;
  old.turnToolCallIds = ['tc'];
  let delivered = false;
  old.pendingToolCalls.set('tc', {
    toolName: 'read',
    resolve: () => {
      delivered = true;
    },
  });
  const context = makeContext([user('start'), old.turnOutput!, toolResult('tc', 'ok')]);
  context.systemPrompt = 'changed but not forwarded';
  const next = provider(MODEL, context);
  expect(delivered).toBe(true);
  expect(old.released).toBe(false);
  expect(queryCalls).toHaveLength(1);
  release();
  await collect(next);
});

test.each([
  'prompt drift',
  'env drift',
  'tool added',
  'description changed',
  'tool removed',
  'schema changed',
  'retention changed',
])('live query on %s', async (change) => {
  const envBefore = process.env.PO_PROMPT_CACHE_ROOT_SESSION;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  runtime = makeRuntime(recordingQueryFn([[], [resultSuccess('ok')]], handles, queryCalls, gate));
  const provider = createStreamClaudeAgentSdk(runtime);
  const read = {
    name: 'read',
    description: 'Read',
    parameters: { type: 'object', properties: { path: { type: 'string' } } },
  };
  const first = makeContext([user('start')]);
  first.tools = [read] as never;
  provider(MODEL, first, { sessionId: 'owner', cacheRetention: 'short' });
  const old = ctx();
  old.currentPiStream = null;
  old.turnToolCallIds = ['tc'];
  let delivered: unknown;
  old.pendingToolCalls.set('tc', {
    toolName: 'read',
    resolve: (result) => {
      delivered = result.content;
    },
  });
  const context = makeContext([user('start'), old.turnOutput!, toolResult('tc', 'ok')]);
  context.tools = [read] as never;
  if (change === 'prompt drift') context.systemPrompt = ['you are a test', 'per-request mode section'] as never;
  if (change === 'tool added') context.tools = [read, { ...read, name: 'ls' }] as never;
  if (change === 'description changed') context.tools = [{ ...read, description: 'Read v2' }] as never;
  if (change === 'tool removed') context.tools = [] as never;
  if (change === 'schema changed')
    context.tools = [{ ...read, parameters: { type: 'object', properties: {} } }] as never;
  if (change === 'env drift') process.env.PO_PROMPT_CACHE_ROOT_SESSION = 'changed-root';
  const observe = vi.fn(() => {
    throw new Error('observer');
  });
  const diagnostic = vi.spyOn(runtime.logger, 'diagDump');
  let next: ReturnType<typeof provider>;
  try {
    next = provider(MODEL, context, {
      onCacheObservation: observe,
      sessionId: 'owner',
      cacheRetention: change === 'retention changed' ? 'long' : 'short',
    });
    expect(diagnostic).toHaveBeenCalledWith('cache_observation_failed', { threwError: true, continuingDelivery: true });
  } finally {
    diagnostic.mockRestore();
    if (envBefore === undefined) delete process.env.PO_PROMPT_CACHE_ROOT_SESSION;
    else process.env.PO_PROMPT_CACHE_ROOT_SESSION = envBefore;
  }
  const keeps = ['env drift', 'description changed'].includes(change);
  expect(observe).toHaveBeenCalledOnce();
  if (change === 'prompt drift') expect(observe).toHaveBeenCalledWith(expect.anything(), 'system_prompt');
  if (change === 'retention changed') expect(observe).toHaveBeenCalledWith(expect.anything(), 'ttl');
  expect(JSON.stringify(delivered)).toContain(keeps ? 'ok' : 'Operation aborted');
  expect(old.released).toBe(!keeps);
  expect(queryCalls).toHaveLength(keeps ? 1 : 2);
  release();
  await collect(next);
});
test('delivered invocation abort leaves zero idle queries and stateless continuation replays tools', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const call = {
    type: 'assistant',
    message: { content: [{ type: 'tool_use', id: 'tc', name: 'mcp__custom-tools__read', input: {} }] },
  } as unknown as SDKMessage;
  runtime = makeRuntime(recordingQueryFn([[call]], handles, queryCalls, gate));
  const provider = createStreamClaudeAgentSdk(runtime, { cwd: claudeDir });
  const first = new AbortController();
  const output = await provider(MODEL, makeContext([user('start')]), {
    sessionId: 'host-A:owner',
    signal: first.signal,
  }).result();
  expect(output.stopReason).toBe('toolUse');
  const old = ctx();
  let delivered = false;
  old.pendingToolCalls.set('tc', {
    toolName: 'read',
    resolve: () => {
      delivered = true;
    },
  });
  first.abort(new Error('Task 42 invocation has ended'));
  // A completed tool-use turn keeps its query, so the results resume it with a warm cache.
  expect(handles[0].interruptCalls).toBe(0);
  expect(delivered).toBe(false);
  expect(old.released).toBe(false);
  expect(ctx().activeQuery).not.toBeNull();
  // The stale release still cleans it up when the session moves on.
  provider.releaseStaleQueries(undefined, 'host-A:owner');
  expect(handles[0].interruptCalls).toBe(1);
  // Teardown is async: interrupt first, then close after the interrupt grace.
  await vi.waitFor(() => expect(handles[0].closeCalls).toBeGreaterThan(0));
  expect(delivered).toBe(true);
  expect(old.released).toBe(true);
  // Reconstruct everything as a stateless consumer would, with no live query.
  const replayRuntime = makeRuntime(recordingQueryFn([[resultSuccess('continued')]], handles, queryCalls));
  const replay = createStreamClaudeAgentSdk(replayRuntime, { cwd: claudeDir });
  const messages = JSON.parse(JSON.stringify([user('start'), output, toolResult('tc', 'ok')])) as Messages;
  const next = replay(MODEL, makeContext(messages), { sessionId: 'host-A:owner' });
  expect((await next.result()).stopReason).toBe('stop');
  expect(queryCalls).toHaveLength(2);
  expect(queryCalls[1].options?.cwd).toBe(claudeDir);
  expect(queryCalls[1].prompt).toBe(HANDOFF_PROMPT);
  const imported = readFileSync(getSessionPath(queryCalls[1].options!.resume!, claudeDir, claudeDir), 'utf8');
  const blocks = imported
    .trim()
    .split('\n')
    .flatMap((line) => JSON.parse(line).message?.content ?? []);
  expect(blocks.filter((block) => block.type === 'tool_use')).toMatchObject([{ id: 'tc', input: {} }]);
  expect(blocks.filter((block) => block.type === 'tool_result')).toMatchObject([
    { tool_use_id: 'tc', content: [{ type: 'text', text: 'ok' }] },
  ]);
  expect(output.stopReason).toBe('toolUse');
  release();
});

test.each(['active turn', 'user cancellation', 'model switch', 'shutdown'])(
  'delivered abort does not swallow %s',
  async (reason) => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    runtime = makeRuntime(recordingQueryFn([[]], handles, queryCalls, gate));
    const provider = createStreamClaudeAgentSdk(runtime);
    const controller = new AbortController();
    const stream = provider(MODEL, makeContext([user('start')]), { sessionId: 'owner', signal: controller.signal });
    const old = ctx();
    if (reason !== 'active turn') {
      old.currentPiStream = null;
      old.turnOutput!.stopReason = 'toolUse';
      old.turnToolCallIds = ['tc'];
    }
    if (reason === 'model switch' || reason === 'shutdown') {
      controller.abort(new Error('Task 42 invocation has ended'));
      // The completed turn keeps its query until the stale release below ends it.
      expect(handles[0].interruptCalls).toBe(0);
      if (reason === 'shutdown') await provider.shutdownSession('owner');
      else provider.releaseStaleQueries({ provider: 'other', id: 'other' }, 'owner');
    } else {
      controller.abort(reason === 'active turn' ? new Error('Task 42 invocation has ended') : undefined);
    }
    expect(handles[0].interruptCalls).toBe(1);
    await vi.waitFor(() => expect(handles[0].closeCalls).toBeGreaterThan(0));
    release();
    if (reason === 'active turn') await collect(stream);
    await new Promise<void>((resolve) => setImmediate(resolve));
  },
);

test('retention settings match the installed SDK contract', () => {
  const contract = readFileSync(
    new URL('../node_modules/@anthropic-ai/claude-agent-sdk/sdk.d.ts', import.meta.url),
    'utf8',
  );
  expect(contract).toContain("promptCacheTtl?: '5m' | '1h'");
  expect(contract).not.toContain('promptCacheTtl5m1h');
});

test.each(['summary', 'equal-length'])(
  'live compacted %s releases before results and ignores stale completion',
  async (kind) => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    runtime = makeRuntime(
      recordingQueryFn([[], [sysInit('fresh-compact'), resultSuccess('ok')]], handles, queryCalls, gate),
    );
    const provider = createStreamClaudeAgentSdk(runtime);
    provider(MODEL, makeContext([user('original'), user('task')]), { sessionId: 'owner' });
    const old = ctx();
    old.currentPiStream = null;
    old.turnToolCallIds = ['completed'];
    let settled: unknown;
    old.pendingToolCalls.set('completed', {
      toolName: 'read',
      resolve: (result) => {
        settled = result.content;
      },
    });
    const messages = kind === 'summary' ? [user('summary')] : [user('changed'), user('task')];
    const call = {
      ...old.turnOutput!,
      stopReason: 'toolUse',
      content: [{ type: 'toolCall', id: 'completed', name: 'read', arguments: {} }],
    } as Messages[number];
    const next = provider(MODEL, makeContext([...messages, call, toolResult('completed', 'already done')]), {
      sessionId: 'owner',
    });
    expect(old.released).toBe(true);
    expect(JSON.stringify(settled)).toContain('Operation aborted');
    expect(queryCalls).toHaveLength(2);
    expect(queryCalls[1].prompt).toBe(HANDOFF_PROMPT);
    const imported = readFileSync(getSessionPath(queryCalls[1].options!.resume!, process.cwd(), claudeDir), 'utf8');
    const records = imported
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    const blocks = records.flatMap((record) => (Array.isArray(record.message?.content) ? record.message.content : []));
    expect(imported).toContain(kind === 'summary' ? 'summary' : 'changed');
    expect(imported).not.toContain('original');
    expect(blocks.filter((block) => block.type === 'tool_use')).toMatchObject([{ id: 'completed' }]);
    expect(blocks.filter((block) => block.type === 'tool_result')).toMatchObject([
      { tool_use_id: 'completed', content: [{ type: 'text', text: 'already done' }] },
    ]);
    release();
    await collect(next);
    expect(queryCalls).toHaveLength(2);
    expect(old.pendingToolCalls.size).toBe(0);
    expect(old.pendingResults.size).toBe(0);
    expect(runtime.sessions.current?.sessionId).toBe('fresh-compact');
  },
);

test.each([true, false])('steers a busy image with its blocks (text=%s)', async (withText) => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  runtime = makeRuntime(recordingQueryFn([[sysInit('image-session')]], handles, queryCalls, gate));
  const provider = createStreamClaudeAgentSdk(runtime);
  provider(MODEL, makeContext([user('start')]));
  await Promise.resolve();
  const old = ctx();
  finalizeCurrentStream(old, 'toolUse');
  old.pendingToolCalls.set('image-tool', { toolName: 'read', resolve: () => {} });
  const blocks = [
    ...(withText ? [{ type: 'text', text: 'look' }] : []),
    { type: 'image', mimeType: 'image/png', data: 'aGVsbG8=' },
  ];
  const image = { role: 'user', content: blocks, timestamp: 0 } as Messages[number];
  const next = provider(MODEL, makeContext([user('start'), old.turnOutput!, toolResult('image-tool', 'ok'), image]));
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(handles[0].steered).toHaveLength(1);
  const content = handles[0].steered![0].message.content;
  if (!Array.isArray(content)) throw new Error('Expected image content blocks');
  expect(content.map((block) => block.type)).toEqual(withText ? ['text', 'image'] : ['image']);
  expect(content.at(-1)).toMatchObject({ type: 'image', source: { data: 'aGVsbG8=' } });
  release();
  await collect(next);
  expect(queryCalls).toHaveLength(1);
});

test('compaction with an image tail imports results without replaying the old queue', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  runtime = makeRuntime(recordingQueryFn([[], [resultSuccess('done')]], handles, queryCalls, gate));
  const provider = createStreamClaudeAgentSdk(runtime);
  provider(MODEL, makeContext([user('original'), user('task')]), { sessionId: 'owner' });
  const old = ctx();
  old.currentPiStream = null;
  old.pendingToolCalls.set('completed', { toolName: 'read', resolve: () => {} });
  const image = {
    role: 'user',
    content: [{ type: 'image', mimeType: 'image/png', data: 'aGVsbG8=' }],
    timestamp: 0,
  } as Messages[number];
  provider(
    MODEL,
    makeContext([user('original'), user('task'), old.turnOutput!, toolResult('completed', 'prior result'), image]),
    { sessionId: 'owner' },
  );
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(handles[0].steered).toHaveLength(1);
  old.pendingToolCalls.set('completed', { toolName: 'read', resolve: () => {} });
  old.currentPiStream = null;
  const call = {
    ...old.turnOutput!,
    stopReason: 'toolUse',
    content: [{ type: 'toolCall', id: 'completed', name: 'read', arguments: {} }],
  } as Messages[number];
  const next = provider(MODEL, makeContext([user('summary'), call, toolResult('completed', 'prior result'), image]), {
    sessionId: 'owner',
  });
  expect(queryCalls).toHaveLength(2);
  const imported = readFileSync(getSessionPath(queryCalls[1].options!.resume!, process.cwd(), claudeDir), 'utf8');
  expect(imported).toContain('summary');
  expect(imported).not.toContain('original');
  const blocks = imported
    .trim()
    .split('\n')
    .flatMap((line) => JSON.parse(line).message?.content ?? [])
    .filter((block) => typeof block === 'object');
  expect(blocks.filter((block) => block.type === 'tool_result')).toMatchObject([
    { tool_use_id: 'completed', content: [{ type: 'text', text: 'prior result' }] },
  ]);
  const deliveries: SDKUserMessage[] = [];
  for await (const message of queryCalls[1].prompt as AsyncIterable<SDKUserMessage>) deliveries.push(message);
  expect(deliveries).toHaveLength(1);
  expect(deliveries[0].message.content).toMatchObject([{ type: 'image', source: { data: 'aGVsbG8=' } }]);
  release();
  await collect(next);
  expect(handles[0].steered).toHaveLength(1);
  expect(queryCalls).toHaveLength(2);
});

test('unchanged tool-result continuation after handoff excludes the synthetic prompt baseline', async () => {
  runtime = makeRuntime(recordingQueryFn([[resultSuccess('done')], [resultSuccess('again')]], handles, queryCalls));
  const provider = createStreamClaudeAgentSdk(runtime);
  const call = {
    role: 'assistant',
    provider: 'claude-bridge',
    model: MODEL.id,
    stopReason: 'toolUse',
    content: [{ type: 'toolCall', id: 'completed', name: 'read', arguments: {} }],
    timestamp: 0,
  } as Messages[number];
  const context = makeContext([user('task'), call, toolResult('completed', 'prior result')]);
  await collect(provider(MODEL, context));
  const resume = queryCalls[0].options!.resume;
  await collect(provider(MODEL, context));
  expect(queryCalls).toHaveLength(2);
  expect(queryCalls.map((call) => call.prompt)).toEqual([HANDOFF_PROMPT, HANDOFF_PROMPT]);
  expect(queryCalls[1].options!.resume).toBe(resume);
  const imported = readFileSync(getSessionPath(resume!, process.cwd(), claudeDir), 'utf8');
  expect(imported).not.toContain(HANDOFF_PROMPT);
});

test.each([false, true])('canonical SDK call detects host argument edits (changed=%s)', async (changed) => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const call = {
    type: 'assistant',
    message: {
      content: [{ type: 'tool_use', id: 'canonical', name: 'mcp__custom-tools__read', input: { path: 'original' } }],
    },
  } as unknown as SDKMessage;
  runtime = makeRuntime(
    recordingQueryFn([[sysInit('canonical-session'), call], [resultSuccess('done')]], handles, queryCalls, gate),
  );
  const provider = createStreamClaudeAgentSdk(runtime);
  const start = user('start');
  const owner = await provider(MODEL, makeContext([start]), { sessionId: 'owner' }).result();
  const old = ctx();
  const toolCall = owner.content.find((block) => block.type === 'toolCall');
  if (changed && toolCall) toolCall.arguments.path = 'rewritten';
  const next = provider(MODEL, makeContext([start, owner, toolResult('canonical', 'result')]), { sessionId: 'owner' });
  expect(old.released).toBe(changed);
  expect(queryCalls).toHaveLength(changed ? 2 : 1);
  release();
  await collect(next);
});

test('busy image and multiple steering before result reach the live query in order exactly once', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const call = {
    type: 'assistant',
    message: { content: [{ type: 'tool_use', id: 'steer', name: 'mcp__custom-tools__read', input: {} }] },
  } as unknown as SDKMessage;
  runtime = makeRuntime(recordingQueryFn([[sysInit('steer-session'), call]], handles, queryCalls, gate));
  const provider = createStreamClaudeAgentSdk(runtime);
  const start = user('start');
  const owner = await provider(MODEL, makeContext([start]), { sessionId: 'owner' }).result();
  const old = ctx();
  const image = {
    role: 'user',
    content: [{ type: 'image', mimeType: 'image/png', data: 'aGVsbG8=' }],
    timestamp: 0,
  } as Messages[number];
  const steer = { ...user('second'), role: 'developer' } as unknown as Messages[number];
  const messages = [start, owner, image, steer, toolResult('steer', 'ok')];
  const next = provider(MODEL, makeContext(messages), { sessionId: 'owner' });
  expect(old.sessions!.unacceptedTail(messages)).toHaveLength(0);
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(handles[0].steered?.map((m) => m.message.content)).toMatchObject([
    [{ type: 'image', source: { data: 'aGVsbG8=' } }],
    'second',
  ]);
  expect(handles[0].steered?.every((m) => m.priority === 'next')).toBe(true);
  release();
  await collect(next);
  expect(queryCalls).toHaveLength(1);
});

test('query completion uses the captured initial count without reading the host context', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const queryFn = recordingQueryFn(
    [[sysInit('scalar-count'), ...textBlock('answer'), resultSuccess('answer')]],
    handles,
    queryCalls,
    gate,
  );
  runtime = makeRuntime(queryFn);
  const context = makeContext([user('question')]);
  const stream = createStreamClaudeAgentSdk(runtime)(MODEL, context);
  Object.defineProperty(context, 'messages', {
    get() {
      throw new Error('Host context retained by completion');
    },
  });
  release();
  expect((await stream.result()).stopReason).toBe('stop');
  expect(runtime.sessions.current?.cursor).toBe(1);
});

test('fresh queries fingerprint host prompts and tools without changing snapshot behavior', async () => {
  runtime = makeRuntime(
    recordingQueryFn(
      Array.from({ length: 4 }, () => [resultSuccess('ok')]),
      handles,
      queryCalls,
    ),
  );
  const provider = createStreamClaudeAgentSdk(runtime);
  const diagnostic = vi.spyOn(runtime.logger, 'diagDump');
  try {
    for (let i = 0; i < 4; i++) {
      const context = makeContext([user('private user prompt')]);
      context.systemPrompt = i >= 2 ? 'private changed system prompt' : 'private system prompt';
      context.tools = [
        {
          name: 'read',
          description: i === 3 ? 'private changed tool' : 'private tool',
          parameters: { type: 'object', properties: {} },
        },
      ] as Context['tools'];
      await collect(provider(MODEL, context, { sessionId: 'owner', cacheRetention: 'long' }));
    }
    const samples = diagnostic.mock.calls.filter(([label]) => label === 'cache_query').map(([, data]) => data);
    expect(samples).toHaveLength(4);
    expect(samples[0]).toMatchObject({ syncPath: 'clean-start', promptComparable: false, requestedTtlSeconds: 3600 });
    expect(samples[1]).toMatchObject({ promptComparable: true, hostPromptChanged: false, toolsChanged: false });
    expect(samples[1].hostPromptHash).toBe(samples[0].hostPromptHash);
    expect(samples[2]).toMatchObject({ hostPromptChanged: true, toolsChanged: false });
    expect(samples[3]).toMatchObject({ hostPromptChanged: false, toolsChanged: true });
    expect(samples[0].hostPromptHash).toMatch(/^[a-f0-9]{64}$/);
    expect(samples[0].queryId).not.toBe(samples[1].queryId);
    const usage = diagnostic.mock.calls.filter(([label]) => label === 'cache_usage').map(([, data]) => data);
    expect(usage.map((data) => data.queryId)).toEqual(samples.map((data) => data.queryId));
    expect(JSON.stringify(samples)).not.toContain('private');
    for (const call of queryCalls) expect(call.options?.systemPrompt).toMatchObject({ snapshot: false });
  } finally {
    diagnostic.mockRestore();
  }
});

test.each(['owner', 'model', 'cwd', 'sessionless'] as const)(
  'prompt comparison does not cross %s boundaries',
  async (boundary) => {
    runtime = makeRuntime(recordingQueryFn([[resultSuccess('ok')], [resultSuccess('ok')]], handles, queryCalls));
    const provider = createStreamClaudeAgentSdk(runtime);
    const diagnostic = vi.spyOn(runtime.logger, 'diagDump');
    try {
      await collect(
        provider(MODEL, makeContext([user('start')]), { sessionId: boundary === 'sessionless' ? undefined : 'owner' }),
      );
      const next = makeContext([user('next')]);
      next.systemPrompt = 'different';
      await collect(
        provider(boundary === 'model' ? { ...MODEL, id: 'claude-sonnet-4-6' } : MODEL, next, {
          sessionId: boundary === 'sessionless' ? undefined : boundary === 'owner' ? 'other-owner' : 'owner',
          ...(boundary === 'cwd' ? { cwd: claudeDir } : {}),
        }),
      );
      const samples = diagnostic.mock.calls.filter(([label]) => label === 'cache_query').map(([, data]) => data);
      expect(samples[1]).toMatchObject({ promptComparable: false, hostPromptChanged: false });
    } finally {
      diagnostic.mockRestore();
    }
  },
);

test.each([
  [true, undefined, [], true],
  [false, undefined, ['user', 'project'], false],
  [true, ['local'], ['local'], false],
  [false, [], [], false],
] as const)('source isolation append=%s sources=%j', async (appendSystemPrompt, sources, expected, strip) => {
  runtime = makeRuntime(recordingQueryFn([[resultSuccess('ok')]], handles, queryCalls));
  runtime.providerSettings = { appendSystemPrompt, ...(sources ? { settingSources: [...sources] } : {}) };
  await collect(createStreamClaudeAgentSdk(runtime)(MODEL, makeContext([user('hi')])));
  const options = queryCalls[0].options;
  expect(options?.settingSources).toEqual(expected);
  expect(options?.skills).toEqual(strip ? [] : undefined);
  expect(options?.verbatimPrompts).toBe(strip ? true : undefined);
  expect(options?.settings).toMatchObject({
    autoDreamEnabled: false,
    precomputeCompactionEnabled: false,
    idleCompaction: false,
    syncClaudeAiSkills: false,
    syncClaudeAiPlugins: false,
  });
  expect(options?.env?.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC).toBe('1');
});

test('synchronous SDK setup failure ends the claimed stream', async () => {
  const provider = createStreamClaudeAgentSdk(
    makeRuntime(() => {
      throw new Error('spawn failed');
    }),
  );
  const events = await collect(provider(MODEL, makeContext([user('hi')])));
  expect(events).toMatchObject([{ type: 'error', reason: 'error', error: { errorMessage: 'spawn failed' } }]);
  expect(ctx().currentPiStream).toBeNull();
});

test('abort ends a stalled iterator and guards a throwing close exactly once', async () => {
  const controller = new AbortController();
  const stalled = recordingQueryFn([[]], handles, queryCalls, new Promise<void>(() => {}));
  const close = vi.fn(() => {
    throw new Error('close failed');
  });
  const provider = createStreamClaudeAgentSdk(makeRuntime((args) => Object.assign(stalled(args), { close })));
  const result = provider(MODEL, makeContext([user('hi')]), { signal: controller.signal, sessionId: 's' }).result();
  controller.abort();
  expect((await result).stopReason).toBe('aborted');
  await provider.shutdownSession('s');
  expect(queryCalls[0].options?.abortController?.signal.aborted).toBe(true);
  expect(close).toHaveBeenCalledTimes(1);
});

test('late completion cannot commit over a new generation of the same session', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  runtime = makeRuntime(recordingQueryFn([[sysInit('old')], [sysInit('new')]], handles, queryCalls, gate));
  const provider = createStreamClaudeAgentSdk(runtime);
  const run = () => provider(MODEL, makeContext([user('hi')]), { sessionId: 's' }).result();
  const old = run();
  provider.resetSession();
  await run();
  release();
  await old;
  expect(runtime.sessions.current?.sessionId).toBe('new');
});

test('shutdown waiting for cleanup cannot clear a replacement session', async () => {
  runtime = makeRuntime(
    recordingQueryFn([[], [sysInit('replacement')]], handles, queryCalls, new Promise<void>(() => {})),
  );
  const provider = createStreamClaudeAgentSdk(runtime);
  const run = () => provider(MODEL, makeContext([user('hi')]), { sessionId: 's' }).result();
  const old = run();
  const shutdown = provider.shutdownSession('s');
  const clear = vi.spyOn(runtime.sessions, 'clear');
  const replacement = run();
  await Promise.all([old, shutdown, replacement]);
  expect(clear).not.toHaveBeenCalled();
  expect(runtime.sessions.current?.sessionId).toBe('replacement');
});

const snapshot = (...entries: [string, string][]) => ({
  metadata: { poUnstablePrompt: entries.map(([id, text]) => ({ id, text })) },
});

test('unstable prompt follows confirmed Claude sessions, not opening instructions', async () => {
  runtime = makeRuntime(
    recordingQueryFn(
      Array.from({ length: 5 }, () => [sysInit('sess-1234'), resultSuccess('ok')]),
      handles,
      queryCalls,
    ),
  );
  const stream = createStreamClaudeAgentSdk(runtime, { prompt: poClaudePrompt });
  const messages: Messages = [];
  const both = snapshot(['a', 'first data'], ['b', 'second data']);
  for (const options of [both, both, snapshot(['b', 'edited data']), snapshot(), both]) {
    messages.push(user('continue'));
    await collect(stream(MODEL, makeContext([...messages]), options));
  }
  const prompts = queryCalls.map((call) => call.prompt);
  expect(prompts[0]).toContain('first data');
  expect(prompts[0]).toContain('second data');
  expect(prompts[1]).toBe('continue');
  expect(prompts[2]).toContain('edited data');
  expect(prompts[2]).toContain('"a"');
  expect(prompts[3]).toContain('"b"');
  expect(prompts[4]).toBe(prompts[0]);
  for (const call of queryCalls) expect(call.options?.systemPrompt).toEqual(queryCalls[0].options?.systemPrompt);
  expect(JSON.stringify(queryCalls[0].options?.systemPrompt)).not.toContain('first data');
});

test.each(['early', 'waiting', 'cancelled'] as const)(
  'unstable prompt travels with one parallel result (%s)',
  async (mode) => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const call = {
      type: 'assistant',
      message: {
        content: ['one', 'two'].map((id) => ({
          type: 'tool_use',
          id,
          name: 'mcp__custom-tools__read',
          input: { path: id },
        })),
      },
    } as unknown as SDKMessage;
    runtime = makeRuntime(recordingQueryFn([[call], [resultSuccess('retry')]], handles, queryCalls, gate));
    const stream = createStreamClaudeAgentSdk(runtime, { prompt: poClaudePrompt });
    const start = user('read');
    const owner = await stream(MODEL, makeContext([start]), snapshot(['a', 'before'], ['b', 'unchanged'])).result();
    const current = ctx();
    const wait = (signal?: AbortSignal) => waitForTool(current, 'read', signal);
    const pending = mode === 'waiting' ? [wait(), wait()] : undefined;
    const input = makeContext([start, owner, toolResult('two', 'second'), toolResult('one', 'first')]);
    const options = snapshot(['a', 'after'], ['b', 'unchanged']);
    const next = stream(MODEL, input, options);
    expect(queryCalls).toHaveLength(1);
    expect(JSON.stringify(input)).not.toContain('after');
    const results = await Promise.all(
      pending ?? [wait(), wait(mode === 'cancelled' ? AbortSignal.abort() : undefined)],
    );
    release();
    if (mode === 'cancelled') {
      expect((await next.result()).stopReason).toBe('error');
      await collect(stream(MODEL, input, options));
      expect(queryCalls[1].prompt).toContain('after');
      expect(queryCalls[1].prompt).toContain('unchanged');
      return;
    }
    expect(results.map((r) => r.content)).toEqual([
      [{ type: 'text', text: 'first' }],
      [
        { type: 'text', text: 'second' },
        { type: 'text', text: 'after' },
      ],
    ]);
    expect((await next.result()).stopReason).toBe('stop');
    expect(handles[0].steered).toBeUndefined();
  },
);

test.each(['compaction', 'restart', 'model change', 'unmanaged'] as const)(
  'unstable prompt replay after %s',
  async (mode) => {
    const record = recordingQueryFn(
      [[sysInit('sess-before'), resultSuccess('ok')], [resultSuccess('ok')]],
      handles,
      queryCalls,
    );
    runtime = makeRuntime(record);
    const start = user('start');
    const options = snapshot(['plugin', 'current data']);
    await collect(
      createStreamClaudeAgentSdk(runtime, { prompt: poClaudePrompt })(MODEL, makeContext([start]), options),
    );
    if (mode === 'restart') runtime = makeRuntime(record);
    const next = createStreamClaudeAgentSdk(runtime, { prompt: poClaudePrompt });
    const model = mode === 'model change' ? { ...MODEL, id: 'claude-sonnet-4-6' } : MODEL;
    const input = makeContext([mode === 'compaction' ? user('summary') : start, user('next')]);
    await collect(next(model, input, mode === 'unmanaged' ? undefined : options));
    expect(queryCalls[1].prompt).toBe(mode === 'unmanaged' ? 'next' : 'next\n\ncurrent data');
    const imported = readFileSync(getSessionPath(queryCalls[1].options!.resume!, process.cwd(), claudeDir), 'utf8');
    expect(imported).not.toContain('current data');
  },
);

test('Po assembles current policy verbatim and keeps informational data out of the prefix', async () => {
  runtime = makeRuntime(recordingQueryFn([[sysInit('po-session'), resultSuccess('ok')]], handles, queryCalls));
  const stream = createStreamClaudeAgentSdk(runtime, { prompt: poClaudePrompt });
  await collect(
    stream(
      MODEL,
      {
        messages: [
          {
            role: 'system',
            content: 'Po policy: read .pi/notes',
            sections: { mode: 'old mode', stale: 'removed' },
            timestamp: 1,
          },
          user('continue'),
          { role: 'system', content: '', sections: { mode: 'Plan policy', stale: null }, timestamp: 2 },
        ],
      },
      snapshot(['task', 'new task']),
    ),
  );
  const system = JSON.stringify(queryCalls[0].options?.systemPrompt);
  expect(system).toContain('Po policy: read .pi/notes');
  expect(system).toContain('Plan policy');
  expect(system).not.toMatch(/old mode|removed|new task/);
  expect(queryCalls[0].prompt).toContain('new task');
});

test('poEntryIndex sends full block on fresh/compaction, deltas on resume, and never resets without a carrier', async () => {
  const index = (...entries: [string, string][]) => ({
    metadata: { poEntryIndex: entries.map(([id, text]) => ({ id, text })) },
  });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const call = {
    type: 'assistant',
    message: {
      content: [{ type: 'tool_use', id: 'c1', name: 'mcp__custom-tools__read', input: { path: 'a' } }],
    },
  } as unknown as SDKMessage;
  runtime = makeRuntime(
    recordingQueryFn(
      [
        [sysInit('sess-idx'), call],
        [resultSuccess('after-tool')],
        [resultSuccess('resumed')],
        [resultSuccess('compacted')],
      ],
      handles,
      queryCalls,
      gate,
    ),
  );
  const stream = createStreamClaudeAgentSdk(runtime, { prompt: poClaudePrompt });
  const start = user('read a');
  const owner = await stream(MODEL, makeContext([start]), index(['1', '1 u "read a"'])).result();
  expect(queryCalls).toHaveLength(1);
  expect(queryCalls[0].prompt).toContain('<context-entry-ids>');
  expect(queryCalls[0].prompt).toContain('1 u "read a"');

  // Tool result with a waiting MCP handler carries the new index row without resetting the live query.
  const withResult = makeContext([start, owner, toolResult('c1', 'body')]);
  const wait = waitForTool(ctx(), 'read');
  const next = stream(MODEL, withResult, index(['1', '1 u "read a"'], ['2', '2 a read(c1)']));
  expect(queryCalls).toHaveLength(1);
  const delivered = await wait;
  release();
  expect(delivered.content.map((part) => ('text' in part ? part.text : '')).join('\n')).toContain('2 a read(c1)');
  expect((await next.result()).stopReason).toBe('stop');

  // Resumed turn sends only the newly added row.
  const afterResume = makeContext([...withResult.messages, user('next')]);
  await collect(stream(MODEL, afterResume, index(['1', '1 u "read a"'], ['2', '2 a read(c1)'], ['3', '3 u "next"'])));
  expect(queryCalls[1].prompt).toContain('3 u "next"');
  expect(queryCalls[1].prompt).not.toContain('1 u "read a"');

  // Post-compaction sends one refreshed block without per-entry cleared spam.
  await collect(stream(MODEL, makeContext([user('summary')]), index(['10', '10 s "summary"'])));
  expect(queryCalls[2].prompt).toContain('<context-entry-ids>\n10 s "summary"\n</context-entry-ids>');
  expect(queryCalls[2].prompt).not.toContain('Informational context cleared');
});

test.each(['reject', 'stale', 'abort', 'stop'])('fresh guard blocks %s before query', async (mode) => {
  runtime = makeRuntime(recordingQueryFn([[]], handles, queryCalls));
  const stream = createStreamClaudeAgentSdk(runtime);
  const controller = new AbortController();
  const commit = vi.fn(() => {
    throw new Error('stale');
  });
  const result = await stream(MODEL, makeContext([user('start')]), {
    signal: controller.signal,
    poBeforeSend: async () => {
      if (mode === 'reject') throw new Error('denied');
      if (mode === 'abort') controller.abort();
      if (mode === 'stop') stream.abortRun(undefined);
      return commit;
    },
  }).result();
  expect(result.stopReason).toBe(['abort', 'stop'].includes(mode) ? 'aborted' : 'error');
  expect(commit).toHaveBeenCalledTimes(mode === 'stale' ? 1 : 0);
  expect(queryCalls).toHaveLength(0);
});

test.each(['steering', 'pending', 'queued'])('live guard blocks stale %s delivery', async (mode) => {
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  runtime = makeRuntime(recordingQueryFn([[sysInit('sess-7777aaaa')]], handles, queryCalls, gate));
  const stream = createStreamClaudeAgentSdk(runtime);
  const start = user('start');
  stream(MODEL, makeContext([start]));
  await Promise.resolve();
  const current = ctx();
  finalizeCurrentStream(current, 'toolUse');
  current.turnToolCallIds = ['tc'];
  const delivered = vi.fn();
  if (mode !== 'queued') current.pendingToolCalls.set('tc', { toolName: 'read', resolve: delivered });
  let attempts = 0;
  const follow = stream(
    MODEL,
    makeContext([
      start,
      current.turnOutput!,
      toolResult('tc', 'secret'),
      ...(mode === 'queued' ? [] : [user('redirect')]),
    ]),
    {
      poBeforeSend: async () => {
        const attempt = ++attempts;
        return () => {
          if (mode !== 'pending' || attempt === 2) throw new Error('stale');
        };
      },
    },
  );
  if (mode === 'queued') {
    expect(attempts).toBe(0);
    expect((await waitForTool(current, 'read')).isError).toBe(true);
  }
  expect((await follow.result()).stopReason).toBe('error');
  release();
  expect(attempts).toBe(mode === 'pending' ? 2 : 1);
  expect(handles[0].steered?.length ?? 0).toBe(mode === 'pending' ? 1 : 0);
  expect(delivered).not.toHaveBeenCalledWith(expect.objectContaining({ toolCallId: 'tc' }));
});
