import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { beforeEach, describe, expect, test, vi } from 'vitest';

import type { ToolCallState } from '../askclaude-ui.js';
import {
  ASKCLAUDE_ALWAYS_BLOCKED,
  MODE_DISALLOWED_TOOLS,
  errorMessage,
  promptAndWait,
  registerAskClaudeTool,
} from '../askclaude.js';
import { NOOP_BRIDGE_LOGGER } from '../debug.js';
import { QueryState } from '../query-state.js';
import type { BridgeRuntime, QueryFn } from '../runtime.js';
import { SessionStore } from '../session-store.js';
import { nodeHost } from './node-host.js';

const resultSuccess = (result: string): SDKMessage =>
  ({
    type: 'result',
    subtype: 'success',
    result,
    usage: { input_tokens: 3, output_tokens: 2 },
    num_turns: 1,
  }) as unknown as SDKMessage;

const resultError = (): SDKMessage =>
  ({
    type: 'result',
    subtype: 'error_max_turns',
    num_turns: 5,
  }) as unknown as SDKMessage;

function fakeQuery(messages: SDKMessage[] | (() => AsyncGenerator<SDKMessage>)) {
  const gen =
    typeof messages === 'function'
      ? messages()
      : (async function* () {
          for (const m of messages) yield m;
        })();
  const q = gen as AsyncGenerator<SDKMessage> & {
    interrupt: () => Promise<void>;
    close: () => void;
  };
  q.interrupt = async () => {};
  q.close = () => {};
  return q;
}

let queryCalls: Array<Parameters<QueryFn>[0]>;
let runtime: BridgeRuntime;

function makeRuntime(messages: SDKMessage[] | (() => AsyncGenerator<SDKMessage>)): BridgeRuntime {
  const queryFn = ((args: Parameters<QueryFn>[0]) => {
    queryCalls.push(args);
    return fakeQuery(messages);
  }) as unknown as QueryFn;
  return {
    host: nodeHost,
    logger: { ...NOOP_BRIDGE_LOGGER },
    queryState: new QueryState(),
    providerSettings: {},
    longContextSettings: { plan: 'pro', longContextExtraUsage: false },
    sessions: new SessionStore(() => {}, nodeHost),
    ui: null,
    askClaudeToolName: 'AskClaude',
    cachedSystemPrompt: [],
    queryFn,
  };
}

beforeEach(() => {
  queryCalls = [];
});

describe('promptAndWait mode gating', () => {
  test('full mode blocks only the always-blocked interactive tools', async () => {
    runtime = makeRuntime([resultSuccess('ok')]);
    await promptAndWait(runtime, 'hi', 'full', new Map<string, ToolCallState>());
    expect(queryCalls[0].options?.disallowedTools).toEqual(MODE_DISALLOWED_TOOLS.full);
    for (const t of ASKCLAUDE_ALWAYS_BLOCKED) {
      expect(queryCalls[0].options?.disallowedTools).toContain(t);
    }
  });

  test('read mode additionally blocks write/bash tools', async () => {
    runtime = makeRuntime([resultSuccess('ok')]);
    await promptAndWait(runtime, 'hi', 'read', new Map<string, ToolCallState>());
    const blocked = queryCalls[0].options?.disallowedTools ?? [];
    expect(blocked).toEqual(MODE_DISALLOWED_TOOLS.read);
    expect(blocked).toContain('Write');
    expect(blocked).toContain('Bash');
    expect(blocked).not.toContain('Read');
  });

  test('none mode also blocks read/explore tools', async () => {
    runtime = makeRuntime([resultSuccess('ok')]);
    await promptAndWait(runtime, 'hi', 'none', new Map<string, ToolCallState>());
    const blocked = queryCalls[0].options?.disallowedTools ?? [];
    expect(blocked).toEqual(MODE_DISALLOWED_TOOLS.none);
    expect(blocked).toContain('Read');
    expect(blocked).toContain('Grep');
    expect(blocked).toContain('WebSearch');
  });

  test('every mode includes the always-blocked set', () => {
    for (const mode of ['full', 'read', 'none'] as const) {
      for (const t of ASKCLAUDE_ALWAYS_BLOCKED) {
        expect(MODE_DISALLOWED_TOOLS[mode]).toContain(t);
      }
    }
  });
});

describe('promptAndWait result handling', () => {
  test('returns the SDK result text on success', async () => {
    runtime = makeRuntime([resultSuccess('the answer')]);
    const { responseText, stopReason } = await promptAndWait(runtime, 'q', 'read', new Map<string, ToolCallState>());
    expect(responseText).toBe('the answer');
    expect(stopReason).toBe('stop');
  });

  test('emits cache counters for delegation without verbose logging', async () => {
    runtime = makeRuntime([
      {
        ...resultSuccess('ok'),
        usage: {
          input_tokens: 2,
          output_tokens: 5,
          cache_read_input_tokens: 1000,
          cache_creation_input_tokens: 100,
          cache_creation: { ephemeral_5m_input_tokens: 20, ephemeral_1h_input_tokens: 80 },
        },
      } as SDKMessage,
    ]);
    const diagnostic = vi.fn();
    runtime.logger = { ...NOOP_BRIDGE_LOGGER, diagDump: diagnostic };
    await promptAndWait(runtime, 'private prompt', 'read', new Map<string, ToolCallState>());
    expect(diagnostic).toHaveBeenCalledWith(
      'cache_usage',
      expect.objectContaining({
        askClaude: true,
        queryId: expect.any(String),
        'gen_ai.usage.input_tokens': 2,
        'gen_ai.usage.output_tokens': 5,
        'gen_ai.usage.cache_read_tokens': 1000,
        'gen_ai.usage.cache_write_tokens': 100,
        'gen_ai.usage.cache_write_5m_tokens': 20,
        'gen_ai.usage.cache_write_1h_tokens': 80,
      }),
    );
    expect(JSON.stringify(diagnostic.mock.calls)).not.toContain('private prompt');
  });

  test('rejects SDK errors, including flagged success', async () => {
    runtime = makeRuntime([resultError()]);
    await expect(promptAndWait(runtime, 'q', 'read', new Map())).rejects.toThrow('error_max_turns');
    runtime = makeRuntime([{ ...resultSuccess('failed'), is_error: true } as SDKMessage]);
    await expect(promptAndWait(runtime, 'q', 'read', new Map())).rejects.toThrow('failed');
  });
});

describe('promptAndWait error surfaces', () => {
  test('rejects (does not hang) when the SDK stream throws', async () => {
    runtime = makeRuntime(async function* () {
      throw new Error('SDK subprocess died');
      // eslint-disable-next-line no-unreachable
      yield resultSuccess('never');
    });
    await expect(promptAndWait(runtime, 'q', 'read', new Map<string, ToolCallState>())).rejects.toThrow(
      'SDK subprocess died',
    );
  });

  test('aborts immediately when the signal is already aborted', async () => {
    runtime = makeRuntime([resultSuccess('unused')]);
    const controller = new AbortController();
    const sync = vi.spyOn(runtime.sessions, 'sync');
    controller.abort();
    await expect(
      promptAndWait(runtime, 'q', 'read', new Map<string, ToolCallState>(), controller.signal, {
        context: [{ role: 'user', content: 'hi', timestamp: 0 }],
      }),
    ).rejects.toThrow('Aborted');
    expect(sync).not.toHaveBeenCalled();
    expect(queryCalls).toHaveLength(0);
  });
});

describe('errorMessage', () => {
  test('unwraps Error instances', () => {
    expect(errorMessage(new Error('boom'))).toBe('boom');
  });
  test('reads message/error fields off plain objects', () => {
    expect(errorMessage({ message: 'm' })).toBe('m');
    expect(errorMessage({ error: 'e' })).toBe('e');
  });
  test('falls back to String for primitives', () => {
    expect(errorMessage('plain')).toBe('plain');
    expect(errorMessage(42)).toBe('42');
  });
});

test('invalid mode fails before spawn', async () => {
  runtime = makeRuntime([]);
  await expect(promptAndWait(runtime, 'hi', 'invalid' as never, new Map())).rejects.toThrow(/mode/);
  expect(queryCalls).toHaveLength(0);
});
test('AskClaude honors explicit isolation without stripping its skills', async () => {
  runtime = makeRuntime([resultSuccess('ok')]);
  await promptAndWait(runtime, 'hi', 'read', new Map());
  expect(queryCalls[0].options?.settingSources).toEqual(['user', 'project']);
  runtime.providerSettings.settingSources = [];
  await promptAndWait(runtime, 'hi', 'read', new Map());
  expect(queryCalls[1].options?.settingSources).toEqual([]);
  expect(queryCalls[1].options?.skills).toBeUndefined();
  expect(queryCalls[1].options?.verbatimPrompts).toBeUndefined();
});

test.each(['auto', '5m', '1h'] as const)(
  'AskClaude configured TTL %s wins over environment',
  async (promptCacheTtl) => {
    vi.stubEnv('CLAUDE_CODE_PROMPT_CACHE_TTL', '1h');
    try {
      runtime = makeRuntime([resultSuccess('ok')]);
      runtime.providerSettings.promptCacheTtl = promptCacheTtl;
      await promptAndWait(runtime, 'hi', 'read', new Map());
      const options = queryCalls[0].options;
      expect(options?.env).not.toHaveProperty('CLAUDE_CODE_PROMPT_CACHE_TTL');
      if (promptCacheTtl === 'auto') expect(options?.settings).not.toHaveProperty('promptCacheTtl');
      else expect(options?.settings).toMatchObject({ promptCacheTtl });
    } finally {
      vi.unstubAllEnvs();
    }
  },
);

function makeGate() {
  let resolve!: () => void;
  const promise = new Promise<void>((release) => {
    resolve = release;
  });
  return { promise, resolve };
}

function executeTool(signal?: AbortSignal, update?: () => void) {
  const registerTool = vi.fn();
  registerAskClaudeTool({ registerTool } as never, runtime, {});
  const tool = registerTool.mock.calls[0][0] as {
    execute: (
      id: string,
      params: { prompt: string },
      signal: AbortSignal | undefined,
      update: (() => void) | undefined,
      ctx: object,
    ) => Promise<unknown>;
  };
  return tool.execute('id', { prompt: 'q' }, signal, update, {});
}

test('interrupts a stalled read and closes once even if cleanup throws', async () => {
  const started = makeGate();
  const query = fakeQuery(async function* () {
    started.resolve();
    await new Promise<void>(() => {});
    yield resultSuccess('never');
  });
  query.interrupt = () => new Promise<void>(() => {});
  query.close = vi.fn(() => {
    throw new Error('cleanup');
  });
  runtime = makeRuntime([]);
  runtime.queryFn = ((args: Parameters<QueryFn>[0]) => {
    queryCalls.push(args);
    return query;
  }) as unknown as QueryFn;
  const controller = new AbortController();
  const pending = promptAndWait(runtime, 'q', 'read', new Map(), controller.signal);
  await started.promise;
  controller.abort();
  await expect(pending).rejects.toThrow('Aborted');
  expect(queryCalls[0].options?.abortController?.signal.aborted).toBe(true);
  expect(query.close).toHaveBeenCalledTimes(1);
});

test('throwing close preserves success', async () => {
  const query = fakeQuery([resultSuccess('ok')]);
  query.close = vi.fn(() => {
    throw new Error('cleanup');
  });
  runtime = makeRuntime([]);
  runtime.queryFn = (() => query) as unknown as QueryFn;
  await expect(promptAndWait(runtime, 'q', 'read', new Map())).resolves.toMatchObject({ responseText: 'ok' });
  expect(query.close).toHaveBeenCalledTimes(1);
});

test('executor distinguishes SDK failure and cancellation', async () => {
  runtime = makeRuntime([resultError()]);
  await expect(executeTool(AbortSignal.abort())).resolves.toMatchObject({ details: { cancelled: true } });
  expect(queryCalls).toHaveLength(0);
  await expect(executeTool()).resolves.toMatchObject({
    details: { error: true },
    content: [{ text: expect.stringContaining('error_max_turns') }],
  });
  const controller = new AbortController();
  const started = makeGate();
  runtime = makeRuntime(async function* () {
    started.resolve();
    await new Promise<void>(() => {});
    yield resultSuccess('never');
  });
  const pending = executeTool(controller.signal);
  await started.promise;
  controller.abort();
  await expect(pending).resolves.toMatchObject({ details: { cancelled: true } });
});

test('progress exceptions do not replace success and ticks stop on exit', async () => {
  vi.useFakeTimers();
  try {
    const gate = makeGate();
    runtime = makeRuntime(async function* () {
      await gate.promise;
      yield resultSuccess('ok');
    });
    const update = vi.fn(() => {
      throw new Error('render');
    });
    const pending = executeTool(undefined, update);
    await vi.advanceTimersByTimeAsync(999);
    expect(update).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1100);
    expect(update).toHaveBeenCalledTimes(2);
    gate.resolve();
    await expect(pending).resolves.toMatchObject({ content: [{ text: 'ok' }] });
    await vi.advanceTimersByTimeAsync(3000);
    expect(update).toHaveBeenCalledTimes(3);
  } finally {
    vi.useRealTimers();
  }
});

test('promptAndWait blocks stale dispatch', async () => {
  runtime = makeRuntime([resultSuccess('ok')]);
  await expect(
    promptAndWait(runtime, 'hi', 'full', new Map(), undefined, {
      poBeforeSend: async () => () => {
        throw new Error('stale');
      },
    }),
  ).rejects.toThrow('stale');
  expect(queryCalls).toHaveLength(0);
});
