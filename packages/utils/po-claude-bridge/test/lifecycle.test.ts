import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import type { Api, Context, Model, SimpleStreamOptions } from '@earendil-works/pi-ai';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { NOOP_BRIDGE_LOGGER } from '../debug.js';
import type { McpResult } from '../extract-tool-results.js';
import { createStreamClaudeAgentSdk, type ProviderSessionLifecycle } from '../provider.js';
import { QueryState } from '../query-state.js';
import type { BridgeRuntime, QueryFn } from '../runtime.js';
import { SessionStore } from '../session-store.js';
import { finalizeCurrentStream } from '../stream-processing.js';
import { nodeHost } from './node-host.js';

type Messages = Context['messages'];
const SESSION = 'pi-session-1';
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
const toolResult = (toolCallId: string, text: string, isError = false) =>
  ({ role: 'toolResult', toolCallId, content: text, isError, timestamp: Date.now() }) as unknown as Messages[number];
const makeContext = (messages: Messages): Context =>
  ({ messages, systemPrompt: ['you are a test'], tools: [] }) as unknown as Context;
const sysInit = (sessionId: string): SDKMessage =>
  ({ type: 'system', subtype: 'init', session_id: sessionId }) as unknown as SDKMessage;
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

interface Handle {
  log: string[];
  interruptCalls: number;
  closeCalls: number;
  steered: SDKUserMessage[];
  abortController?: AbortController;
}

function queryFnWith(handles: Handle[], log: string[], opts: { hangInterrupt?: boolean } = {}): QueryFn {
  return ((args: Parameters<QueryFn>[0]) => {
    const handle: Handle = { log, interruptCalls: 0, closeCalls: 0, steered: [] };
    handle.abortController = args.options?.abortController;
    handle.abortController?.signal.addEventListener('abort', () => log.push(`abort:${handles.indexOf(handle)}`));
    handles.push(handle);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const q = (async function* () {
      yield sysInit(`sess-${handles.length}`);
      await gate;
    })() as AsyncGenerator<SDKMessage> & Record<string, unknown>;
    q.interrupt = () => {
      handle.interruptCalls++;
      log.push(`interrupt:${handles.indexOf(handle)}`);
      if (opts.hangInterrupt) return new Promise<void>(() => {});
      release();
      return Promise.resolve();
    };
    q.close = () => {
      handle.closeCalls++;
      log.push(`close:${handles.indexOf(handle)}`);
      release();
    };
    q.streamInput = async (input: AsyncIterable<SDKUserMessage>) => {
      for await (const m of input) handle.steered.push(m);
    };
    return q;
  }) as unknown as QueryFn;
}

function makeRuntime(queryFn: QueryFn): BridgeRuntime {
  return {
    host: nodeHost,
    logger: { ...NOOP_BRIDGE_LOGGER },
    queryState: new QueryState(),
    providerSettings: {},
    longContextSettings: { plan: 'pro', longContextExtraUsage: false },
    sessions: new SessionStore(undefined, nodeHost),
    ui: null,
    askClaudeToolName: 'AskClaude',
    cachedSystemPrompt: [],
    queryFn,
  };
}

function makeLifecycle() {
  const hooks: {
    abort: Array<(id: string | undefined) => void>;
    turn: Array<(id: string | undefined) => void>;
    dispose: Array<(id: string | undefined) => void | Promise<void>>;
  } = { abort: [], turn: [], dispose: [] };
  const lifecycle: ProviderSessionLifecycle = {
    onAbortRun: (handler) => void hooks.abort.push(handler),
    onTurnStart: (handler) => void hooks.turn.push(handler),
    onDisposeSession: (handler) => void hooks.dispose.push(handler),
  };
  return { hooks, lifecycle };
}

let claudeDir: string;
let prevConfigDir: string | undefined;
beforeEach(() => {
  claudeDir = mkdtempSync(join(tmpdir(), 'cb-life-'));
  prevConfigDir = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = claudeDir;
});
afterEach(() => {
  if (prevConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = prevConfigDir;
  rmSync(claudeDir, { recursive: true, force: true });
});

/** Start a query and leave it idle after a toolUse turn with one waiting MCP handler. */
async function idleAfterToolUse(
  runtime: BridgeRuntime,
  stream: ReturnType<typeof createStreamClaudeAgentSdk>,
  log: string[],
  signal?: AbortSignal,
  prior: Messages = [],
) {
  stream(MODEL, makeContext([...prior, user('start')]), {
    sessionId: SESSION,
    signal,
  } as unknown as SimpleStreamOptions);
  await tick();
  const queryCtx = runtime.queryState.ctx();
  queryCtx.turnToolCallIds = ['tc-1'];
  queryCtx.turnOutput!.content.push({ type: 'toolCall', id: 'tc-1', name: 'read', arguments: {} } as never);
  finalizeCurrentStream(queryCtx, 'toolUse');
  queryCtx.currentPiStream = null;
  queryCtx.turnOutput!.stopReason = 'toolUse';
  const delivered: McpResult[] = [];
  queryCtx.pendingToolCalls.set('tc-1', {
    toolName: 'mcp__custom-tools__read',
    resolve: (result) => {
      delivered.push(result);
      log.push(`resolve:${JSON.stringify(result.content)}`);
    },
  });
  return { queryCtx, delivered };
}

describe('stop lifecycle', () => {
  test('stop during a tool interrupts before failing the waiting tool, then aborts and closes', async () => {
    const log: string[] = [];
    const handles: Handle[] = [];
    const { hooks, lifecycle } = makeLifecycle();
    const runtime = makeRuntime(queryFnWith(handles, log));
    const stream = createStreamClaudeAgentSdk(runtime, { lifecycle });
    const { delivered } = await idleAfterToolUse(runtime, stream, log);

    expect(hooks.abort).toHaveLength(1);
    hooks.abort[0](SESSION);
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(delivered).toEqual([{ isError: true, content: [{ type: 'text', text: 'Operation aborted' }] }]);
    expect(log.indexOf('interrupt:0')).toBeGreaterThanOrEqual(0);
    expect(log.indexOf('interrupt:0')).toBeLessThan(log.findIndex((e) => e.startsWith('resolve:')));
    expect(log.findIndex((e) => e.startsWith('resolve:'))).toBeLessThan(log.indexOf('abort:0'));
    expect(log.indexOf('abort:0')).toBeLessThan(log.indexOf('close:0'));
    expect(runtime.queryState.ctx().activeQuery).toBeNull();
  });

  test('clean interrupt keeps the Claude session; a hung interrupt hard-kills and rotates it', async () => {
    for (const hangInterrupt of [false, true]) {
      const log: string[] = [];
      const handles: Handle[] = [];
      const runtime = makeRuntime(queryFnWith(handles, log, { hangInterrupt }));
      const stream = createStreamClaudeAgentSdk(runtime);
      const reply = {
        role: 'assistant',
        provider: 'claude-bridge',
        model: MODEL.id,
        stopReason: 'stop',
        content: [{ type: 'text', text: 'hi' }],
        timestamp: Date.now(),
      } as unknown as Messages[number];
      await idleAfterToolUse(runtime, stream, log, undefined, [user('earlier'), reply]);
      const before = runtime.sessions.current?.sessionId;
      expect(before).toBeDefined();
      stream.abortRun(SESSION);
      await new Promise((resolve) => setTimeout(resolve, hangInterrupt ? 400 : 20));
      expect(log).toContain('close:0');
      expect(runtime.sessions.current?.sessionId).toBe(before);
      expect(Boolean(runtime.sessions.current?.forceRotate)).toBe(hangInterrupt);
    }
  });

  test('an abort after a toolUse turn is honored even though the invocation-ended signal was ignored', async () => {
    const log: string[] = [];
    const handles: Handle[] = [];
    const runtime = makeRuntime(queryFnWith(handles, log));
    const stream = createStreamClaudeAgentSdk(runtime);
    const invocation = new AbortController();
    const { delivered } = await idleAfterToolUse(runtime, stream, log, invocation.signal);
    invocation.abort(new Error('Task 3 invocation has ended'));
    await tick();
    expect(handles[0].interruptCalls).toBe(0);

    stream.abortRun(SESSION);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(handles[0].interruptCalls).toBe(1);
    expect(delivered[0]?.content).toEqual([{ type: 'text', text: 'Operation aborted' }]);
  });

  test('refuses to resume a zombie query whose tool results were aborted', async () => {
    const log: string[] = [];
    const handles: Handle[] = [];
    const runtime = makeRuntime(queryFnWith(handles, log));
    const stream = createStreamClaudeAgentSdk(runtime);
    const { queryCtx } = await idleAfterToolUse(runtime, stream, log);
    const toolTurn = queryCtx.turnOutput!;

    stream(
      MODEL,
      makeContext([user('start'), toolTurn, toolResult('tc-1', 'Operation aborted', true), user('new question')]),
      { sessionId: SESSION } as unknown as SimpleStreamOptions,
    );
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(handles[0].steered).toEqual([]);
    expect(log).toContain('close:0');
    expect(handles).toHaveLength(2);
    expect(handles[1].abortController).not.toBe(handles[0].abortController);
  });

  test('refuses to resume after an abort followed by a new user turn', async () => {
    const log: string[] = [];
    const handles: Handle[] = [];
    const runtime = makeRuntime(queryFnWith(handles, log, { hangInterrupt: true }));
    const stream = createStreamClaudeAgentSdk(runtime);
    const { queryCtx } = await idleAfterToolUse(runtime, stream, log);
    const toolTurn = queryCtx.turnOutput!;
    stream.abortRun(SESSION);
    stream(MODEL, makeContext([user('start'), toolTurn, toolResult('tc-1', 'partial output'), user('next')]), {
      sessionId: SESSION,
    } as unknown as SimpleStreamOptions);
    await tick();
    expect(handles[0].steered).toEqual([]);
    expect(handles).toHaveLength(2);
  });

  test('disposing the session tears down every live CLI query', async () => {
    const log: string[] = [];
    const handles: Handle[] = [];
    const { hooks, lifecycle } = makeLifecycle();
    const runtime = makeRuntime(queryFnWith(handles, log));
    const stream = createStreamClaudeAgentSdk(runtime, { lifecycle });
    await idleAfterToolUse(runtime, stream, log);
    expect(hooks.dispose).toHaveLength(1);
    await hooks.dispose[0](SESSION);
    expect(handles[0].closeCalls).toBe(1);
    expect(log).toContain('abort:0');
    expect(runtime.queryState.ctx().activeQuery).toBeNull();
  });

  test('uses the host runtime for async teardown when provided', async () => {
    const log: string[] = [];
    const handles: Handle[] = [];
    let ran = 0;
    const { Effect } = await import('effect');
    const hostRuntime = {
      runPromise: <A, E>(effect: import('effect').Effect.Effect<A, E>) => {
        ran++;
        return Effect.runPromise(effect);
      },
      runFork: <A, E>(effect: import('effect').Effect.Effect<A, E>) => {
        ran++;
        return Effect.runFork(effect);
      },
    };
    const runtime = makeRuntime(queryFnWith(handles, log));
    const stream = createStreamClaudeAgentSdk(runtime, { hostRuntime });
    await idleAfterToolUse(runtime, stream, log);
    stream.abortRun(SESSION);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(ran).toBeGreaterThan(0);
    expect(log).toContain('close:0');
  });
});
