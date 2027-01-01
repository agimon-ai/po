import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { Api, AssistantMessage, AssistantMessageEvent, Context, Model } from '@earendil-works/pi-ai';
import { isContextOverflow } from '@earendil-works/pi-ai/utils/overflow';
import { calculateContextTokens } from '@earendil-works/pi-coding-agent';
import { afterEach, describe, expect, test } from 'vitest';

import { FolderProcess } from '../acp.js';
import type { Config } from '../config.js';
import { BridgeMcpServer } from '../mcp-server.js';
import { CONTINUE_PROMPT, REFUSED_PROMPT, SUBAGENT_PROMPT } from '../prompt.js';
import {
  createStreamAntigravity,
  mediaRead,
  type ProcessSpec,
  type ProviderScope,
  type StreamSimpleFn,
} from '../provider.js';
import { spawnNodeAgyProcess } from '../src/bin/acpHost.js';
import { createNodeBridgeFileSystem } from '../src/bin/fsHost.js';
import { createTestMcpCapabilities } from './mcpCapabilities.js';

const FAKE_AGENT = fileURLToPath(new URL('./fake-agent.mjs', import.meta.url));
const processExecutable = process.execPath;
const READ_TOOL = {
  name: 'read',
  description: 'Read a file',
  parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
} as unknown as NonNullable<Context['tools']>[number];

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

function setup(config: Config = {}, env: NodeJS.ProcessEnv = {}, extra: Partial<ProviderScope> = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'agb-'));
  const log = join(cwd, 'agent.log');
  const advertised: string[][] = [];
  const bridge = createStreamAntigravity({
    cwdFor: () => cwd,
    configFor: () => ({ command: process.execPath, args: [FAKE_AGENT], cancelTimeoutMs: 2000, ...config }),
    env: { ...process.env, FAKE_AGENT_LOG: log, ...env },
    spawnProcess: spawnNodeAgyProcess,
    fs: createNodeBridgeFileSystem(),
    mcp: createTestMcpCapabilities(),
    onModels: (_config, models) => advertised.push(models.map((m) => m.value)),
    ...extra,
  });
  cleanups.push(async () => {
    await bridge.dispose('s1');
    rmSync(cwd, { recursive: true, force: true });
  });
  const requests = (method: string) => {
    let text = '';
    try {
      text = readFileSync(log, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    return text
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { method: string; params: Record<string, unknown> })
      .filter((entry) => entry.method === method)
      .map((entry) => entry.params);
  };
  return { bridge, cwd, advertised, requests };
}

function model(id = 'default'): Model<Api> {
  return {
    id,
    name: id,
    api: 'antigravity-bridge',
    provider: 'antigravity-bridge',
    baseUrl: 'antigravity-bridge',
    reasoning: true,
    input: ['text', 'image'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200_000,
    maxTokens: 32_000,
  } as Model<Api>;
}

const user = (text: string) => ({ role: 'user' as const, content: text, timestamp: 0 });
const toolResult = (id: string, text: string) => ({
  role: 'toolResult' as const,
  toolCallId: id,
  toolName: 'read',
  content: [{ type: 'text' as const, text }],
  isError: false,
  timestamp: 0,
});

async function run(stream: StreamSimpleFn, context: Context, options: Parameters<StreamSimpleFn>[2] = {}) {
  const events: AssistantMessageEvent[] = [];
  const out = stream(model((options as { model?: string }).model), context, { sessionId: 's1', ...options });
  for await (const event of out) events.push(event);
  const terminal = events.at(-1)!;
  const message = (terminal.type === 'done' ? terminal.message : (terminal as { error: AssistantMessage }).error)!;
  const text = message.content
    .filter((block) => block.type === 'text')
    .map((block) => (block as { text: string }).text)
    .join('');
  return { events, message, text };
}

function toolCallOf(message: AssistantMessage) {
  return message.content.find((block) => block.type === 'toolCall') as
    | { id: string; name: string; arguments: Record<string, unknown> }
    | undefined;
}

describe('antigravity-bridge provider', () => {
  test('keeps ACP warm on tool reordering but refreshes changed declarations and MCP name winners', async () => {
    const { bridge, requests } = setup();
    const history: Context['messages'] = [];
    const send = async (tools: Context['tools'], sessions: number) => {
      const ask = user('round ' + history.length);
      const result = await run(bridge, { messages: [...history, ask], tools });
      expect(result.message.stopReason).toBe('stop');
      expect(requests('session/new')).toHaveLength(sessions);
      history.push(ask, result.message);
      return result.text;
    };
    const other = { ...READ_TOOL, name: 'lookup' };
    await send([READ_TOOL, other], 1);
    expect(await send([other, READ_TOOL], 1)).toBe('heard: round 2');
    const changed = { ...other, description: 'Look up public records only' };
    await send([changed, READ_TOOL], 2);
    await send([READ_TOOL], 3);
    const shadow = { ...READ_TOOL, name: 'mcp__read' };
    await send([READ_TOOL, shadow], 4);
    await send([shadow, READ_TOOL], 5);
  });
  test('uses the live ACP window and refuses a follow-up before sending to a full session', async () => {
    const { bridge, requests } = setup({}, { FAKE_USAGE_UPDATE: '1' });
    const first = await run(bridge, { messages: [user('fixture full')] });
    expect(first.message.usage.totalTokens).toBe(1_000_000);
    const next = await run(bridge, { messages: [user('fixture full'), first.message, user('keep this')] });
    expect(next.message.errorMessage).toBe('Antigravity prompt is too long.');
    expect(requests('session/prompt')).toHaveLength(1);
    const recovered = await run(bridge, { messages: [user('checkpoint'), user('keep this')] });
    expect(recovered.text).toContain('keep this');
  });
  test('routes ACP context errors to recovery, not quota errors', async () => {
    const { bridge } = setup();
    expect((await run(bridge, { messages: [user('fixture overflow')] })).message.errorMessage).toBe(
      'Antigravity prompt is too long.',
    );
    expect((await run(bridge, { messages: [user('fixture quota')] })).message.errorMessage).toContain('quota exceeded');
  });
  test('does not carry occupancy into a new unmeasured prompt on the same session', async () => {
    const { bridge, requests } = setup({}, { FAKE_USAGE_UPDATE: '1' });
    const tools = [READ_TOOL];
    const ask = user('call read {}');
    const first = await run(bridge, { messages: [ask], tools });
    const history = [ask, first.message, toolResult(toolCallOf(first.message)!.id, 'done')];
    const second = await run(bridge, { messages: history, tools });
    expect(second.message.usage.totalTokens).toBe(1500);
    const next = await run(bridge, { messages: [...history, second.message, user('again')], tools });
    expect(next.message.stopReason).toBe('stop');
    expect(next.message.usage.totalTokens).toBe(0);
    expect(requests('session/new')).toHaveLength(1);
  });
  test('Neon reports thought tokens within output and fresh usage supersedes stale occupancy', async () => {
    const { bridge } = setup({}, { FAKE_USAGE_UPDATE: '1' });
    const tools = [READ_TOOL];
    const ask = user('call read {}');
    const first = await run(bridge, { messages: [ask], tools });
    const history = [ask, first.message, toolResult(toolCallOf(first.message)!.id, 'x')];
    const second = await run(bridge, { messages: history, tools });
    expect(second.message.usage.totalTokens).toBe(1500);
    const third = await run(bridge, { messages: [...history, second.message, user('fixture billing')], tools });
    expect(third.message.usage).toMatchObject({
      input: 2166,
      output: 6,
      reasoning: 4,
      cacheRead: 9204,
      cacheWrite: 0,
      totalTokens: 11376,
    });
  });
  test('forwards large UTF-8 prompts and replays to ACP instead of faking context overflow', async () => {
    const { bridge, requests } = setup();
    const first = user('first');
    const previous = await run(bridge, { messages: [first] });
    const large = '界'.repeat(62_000);
    const followUp = await run(bridge, { messages: [first, previous.message, user(large)] });
    expect(followUp.message.stopReason).toBe('stop');
    expect(followUp.text).toBe(`heard: ${large}`);
    const replay = await run(bridge, {
      messages: [user(large), previous.message, user('latest')],
    });
    expect(replay.message.stopReason).toBe('stop');
    expect(replay.text).toContain(`[user]: ${large}`);
    expect(replay.text).toMatch(/\| latest$/);
    expect(requests('session/prompt')).toHaveLength(3);
  });

  test('a child exit fails its turn and the next request starts fresh', async () => {
    const { bridge, requests } = setup();
    const failed = await run(bridge, { messages: [user('crash')] });
    expect(failed.message.stopReason).toBe('error');
    const next = await run(bridge, { messages: [user('next')] });
    expect(next.text).toMatch(/next$/);
    expect(requests('initialize')).toHaveLength(2);
    expect(requests('session/prompt')).toHaveLength(2);
  });

  test('a stuck session drains its child without disrupting a sibling tool handoff', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'agb-pooled-'));
    const log = join(cwd, 'agent.log');
    const processes = new Set<FolderProcess>();
    let current: FolderProcess | undefined;
    const borrows = new Map<FolderProcess, number>();
    const context = {
      cwd,
      workspaceId: 'w',
      filesystemId: 'local',
      homeDirectory: cwd,
      environment: { ...process.env },
    };
    const bridge = createStreamAntigravity({
      cwdFor: () => undefined,
      configFor: () => ({ cancelTimeoutMs: 20 }),
      env: {},
      spawnProcess: spawnNodeAgyProcess,
      fs: createNodeBridgeFileSystem(),
      mcp: createTestMcpCapabilities(),
      onModels: () => {},
      resolveSessionContext: () => context,
      pool: {
        async acquire(spec: ProcessSpec) {
          const process = (current ??= new FolderProcess(
            { ...spec, command: processExecutable, args: [FAKE_AGENT], env: { FAKE_AGENT_LOG: log } },
            undefined,
            spawnNodeAgyProcess,
          ));
          processes.add(process);
          borrows.set(process, (borrows.get(process) ?? 0) + 1);
          return {
            process,
            async invalidate() {
              process.drain();
              if (current === process) current = undefined;
            },
            async release() {
              const left = borrows.get(process)! - 1;
              borrows.set(process, left);
              if (left === 0 && process.draining) await process.close();
            },
          };
        },
      },
    });
    cleanups.push(async () => {
      await Promise.all(['a', 'b', 'c'].map(bridge.dispose));
      await Promise.all([...processes].map((child) => child.close()));
      rmSync(cwd, { recursive: true, force: true });
    });
    const controller = new AbortController();
    const a = bridge(model(), { messages: [user('stuck')] }, { sessionId: 'a', signal: controller.signal });
    for await (const event of a) if (event.type === 'text_delta') break;
    const ask = user('call read {"path":"beta.txt"}');
    const tools = [READ_TOOL];
    const b = await run(bridge, { messages: [ask], tools }, { sessionId: 'b', reasoning: 'low' });
    expect(b.message.stopReason).toBe('toolUse');
    expect(processes.size).toBe(1);
    const sessions = readFileSync(log, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
      .filter((entry) => entry.method === 'session/new');
    expect(sessions).toHaveLength(2);
    for (const { params } of sessions) {
      expect(params.cwd).toBe(join(cwd, '.pi', 'agent', 'antigravity-bridge', 'worker'));
      expect(params.mcpServers).toMatchObject([{ type: 'http' }]);
    }
    controller.abort();
    await bridge.dispose('a');
    expect((await run(bridge, { messages: [user('new generation')] }, { sessionId: 'c' })).text).toContain(
      'new generation',
    );
    expect(processes.size).toBe(2);
    const call = toolCallOf(b.message)!;
    const result = await run(
      bridge,
      { messages: [ask, b.message, toolResult(call.id, 'beta-only')], tools },
      { sessionId: 'b' },
    );
    expect(result.text).toBe('result:beta-only');
    const records = readFileSync(log, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    const starts = records.filter((entry) => entry.method === 'initialize');
    expect(starts).toHaveLength(2);
    expect(new Set(starts.map((entry) => entry.pid)).size).toBe(2);
    expect(records.filter((entry) => entry.method === 'tools/call').map((entry) => entry.pid)).toEqual([starts[0].pid]);
  });
  test('delivers unstable context deltas, clears and full state after compaction', async () => {
    const { bridge, requests } = setup();
    const a = { id: 'alpha', text: 'live-A' };
    const b = { id: 'beta', text: 'live-B' };
    const messages: Context['messages'] = [];
    const send = async (...poUnstablePrompt: (typeof a)[]) => {
      messages.push(user('next'));
      const result = await run(bridge, { messages }, { metadata: { poUnstablePrompt } });
      messages.push(result.message);
      return result.text;
    };
    expect(await send(a, b)).toContain('live-A\n\nlive-B');
    expect(await send(a, b)).toBe('heard: next');
    expect(await send({ ...a, text: 'live-C' }, b)).toBe('heard: live-C | next');
    expect(await send(b)).toBe('heard: Informational context cleared: "alpha" | next');
    expect(await send()).toBe('heard: Informational context cleared: "beta" | next');
    expect(await send()).toBe('heard: next');
    await send(b);
    expect(requests('session/new')).toHaveLength(1);
    messages.length = 0;
    expect(await send(b)).toContain('live-B');
    const prompts = requests('session/prompt');
    expect(prompts).toHaveLength(8);
    expect((prompts[7]!.prompt as unknown[])[0]).toEqual((prompts[0]!.prompt as unknown[])[0]);
    messages.push(user('unmanaged'));
    await run(bridge, { messages });
    expect(requests('session/new')).toHaveLength(3);
  });

  test('delivers poEntryIndex full block on fresh/compaction and only added rows on resume', async () => {
    const { bridge, requests } = setup();
    const messages: Context['messages'] = [];
    const send = async (...entries: [string, string][]) => {
      messages.push(user('next'));
      const result = await run(
        bridge,
        { messages },
        { metadata: { poEntryIndex: entries.map(([id, text]) => ({ id, text })) } },
      );
      messages.push(result.message);
      return result.text;
    };
    const first = await send(['1', '1 u "one"'], ['2', '2 u "two"']);
    expect(first).toContain('<context-entry-ids>\n1 u "one"\n2 u "two"\n</context-entry-ids>');
    const second = await send(['1', '1 u "one"'], ['2', '2 u "two"']);
    expect(second).toBe('heard: next');
    const third = await send(['1', '1 u "one"'], ['2', '2 u "two"'], ['3', '3 u "three"']);
    expect(third).toContain('<context-entry-ids>\n3 u "three"\n</context-entry-ids>');
    expect(third).not.toContain('1 u "one"');
    const collision = await send(
      ['1', '1 u "one" ~abcd'],
      ['2', '2 u "two"'],
      ['3', '3 u "three"'],
      ['4', '4 u "one" ~abcd'],
    );
    expect(collision).toContain('<context-entry-ids>\n4 u "one" ~abcd\n</context-entry-ids>');
    expect(collision).not.toContain('1 u "one"');
    expect(requests('session/new')).toHaveLength(1);
    // Compaction resets transcript and emits one refreshed block with no cleared spam.
    messages.length = 0;
    const fourth = await send(['10', '10 s "summary"']);
    expect(fourth).toContain('<context-entry-ids>\n10 s "summary"\n</context-entry-ids>');
    expect(fourth).not.toContain('Informational context cleared');
  });

  test('delivers unstable context once across concurrent MCP calls without editing history', async () => {
    const { bridge, requests } = setup();
    const tools = [READ_TOOL];
    const messages: Context['messages'] = [user('parallel read')];
    const first = await run(bridge, { messages, tools }, { metadata: { poUnstablePrompt: [] } });
    const results: ReturnType<typeof toolResult>[] = [];
    let reply = first;
    for (let i = 0; i < 2 && reply.message.stopReason === 'toolUse'; i++) {
      messages.push(reply.message);
      for (const block of reply.message.content) {
        if (block.type !== 'toolCall') continue;
        const result = toolResult(block.id, 'body');
        results.push(result);
        messages.push(result);
      }
      reply = await run(
        bridge,
        { messages, tools },
        { metadata: { poUnstablePrompt: [{ id: 'alpha', text: 'live-A' }] } },
      );
    }
    expect(results).toHaveLength(2);
    expect(JSON.stringify(results)).not.toContain('live-A');
    expect(reply.text.match(/live-A/g)).toHaveLength(1);
    expect(requests('session/prompt')).toHaveLength(1);
  });

  test('replies, then reuses the live session for a follow-up', async () => {
    const { bridge, requests } = setup();
    const first = await run(bridge, { messages: [user('hello')] });
    expect(first.message.stopReason).toBe('stop');
    expect(first.text).toMatch(/\| hello$/);

    const second = await run(bridge, { messages: [user('hello'), first.message, user('again')] });
    expect(second.text).toBe('heard: again');
    expect(requests('session/new')).toHaveLength(1);
    expect(requests('initialize')[0]).toMatchObject({
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    });
  });

  test('routes an Antigravity MCP call through Pi and continues the same prompt', async () => {
    const { bridge, requests } = setup();
    const tools = [READ_TOOL];
    const ask = user('call read {"path":"a.txt"}');
    const first = await run(bridge, { messages: [ask], tools });
    expect(first.message.stopReason).toBe('toolUse');
    const call = toolCallOf(first.message)!;
    expect(call).toMatchObject({ name: 'read', arguments: { path: 'a.txt' } });
    expect(call.id).toMatch(/^agy_[a-f0-9]{8}_1$/);
    expect(first.events.map((e) => e.type)).toEqual(['start', 'toolcall_start', 'toolcall_end', 'done']);

    const second = await run(bridge, { messages: [ask, first.message, toolResult(call.id, 'file body')], tools });
    expect(second.message.stopReason).toBe('stop');
    expect(second.text).toBe('result:file body');
    expect(second.message.usage).toMatchObject({ input: 10, output: 5, cacheRead: 2, totalTokens: 17 });
    expect(requests('session/prompt')).toHaveLength(1);
  });

  test('falls back to response components when the total is explicitly zero', async () => {
    const { bridge } = setup({}, { FAKE_RESPONSE_USAGE: 'zero' });
    const tools = [READ_TOOL];
    const ask = user('call read {}');
    const first = await run(bridge, { messages: [ask], tools });
    const second = await run(bridge, {
      messages: [ask, first.message, toolResult(toolCallOf(first.message)!.id, 'x')],
      tools,
    });
    expect(second.message.usage.totalTokens).toBe(17);
  });
  test('reports the context size from usage_update on toolUse and final turns', async () => {
    const { bridge } = setup({}, { FAKE_USAGE_UPDATE: '1' });
    const tools = [READ_TOOL];
    const ask = user('call read {}');
    const first = await run(bridge, { messages: [ask], tools });
    expect(first.message.stopReason).toBe('toolUse');
    expect(first.message.usage).toMatchObject({ totalTokens: 1200, contextWindow: 1_000_000 });

    const second = await run(bridge, {
      messages: [ask, first.message, toolResult(toolCallOf(first.message)!.id, 'x')],
      tools,
    });
    expect(second.message.usage).toMatchObject({
      input: 10,
      output: 5,
      cacheRead: 2,
      totalTokens: 1500,
      contextWindow: 1_000_000,
    });
  });

  test('delivers a message sent while a tool ran once agy ends its turn', async () => {
    const { bridge, requests } = setup();
    const tools = [READ_TOOL];
    const ask = user('call read {}');
    const first = await run(bridge, { messages: [ask], tools });
    const second = await run(bridge, {
      messages: [ask, first.message, toolResult(toolCallOf(first.message)!.id, 'x'), user('also check b.txt')],
      tools,
    });
    expect(requests('session/prompt')).toHaveLength(2);
    expect(JSON.stringify(requests('session/prompt')[1])).toContain('also check b.txt');
    expect(second.message.stopReason).toBe('stop');
  });
  test('prices usage at the model Antigravity runs for the session default', async () => {
    const cost = { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 0 };
    const { bridge } = setup(
      { models: [{ id: 'model-a', cost }] },
      { FAKE_USAGE_UPDATE: '1', FAKE_RESPONSE_USAGE: 'multi' },
    );
    const tools = [READ_TOOL];
    const ask = user('call read {}');
    const first = await run(bridge, { messages: [ask], tools });
    const second = await run(bridge, {
      messages: [ask, first.message, toolResult(toolCallOf(first.message)!.id, 'x')],
      tools,
    });
    expect(second.message.usage).toMatchObject({ input: 300_000, output: 5, cacheRead: 2, totalTokens: 1500 });
    expect(second.message.usage.cost.total).toBeCloseTo((300_000 * 1 + 5 * 2 + 2 * 0.5) / 1_000_000, 12);
  });

  test.each(['default', 'model-b'])('recovers an expired ACP session on follow-up (%s)', async (id) => {
    const { bridge, requests } = setup({}, { FAKE_EXPIRE_AFTER_TOOL: '1', FAKE_USAGE_UPDATE: '1' });
    const tools = [READ_TOOL];
    const ask = user('call read {}');
    const first = await run(bridge, { messages: [ask], tools });
    const history = [ask, first.message, toolResult(toolCallOf(first.message)!.id, 'already read')];
    const second = await run(bridge, { messages: history, tools });
    let assertions = 0;
    const options = {
      model: id,
      poBeforeSend: async () => () => {
        assertions++;
      },
    };
    const next = await run(bridge, { messages: [...history, second.message, user('again')], tools }, options);
    expect(assertions).toBe(id === 'default' ? 2 : 3);
    expect(next.text).toContain('[tool result from read]: already read');
    expect(second.message.usage.totalTokens).toBe(1500);
    expect(next.message.usage.totalTokens).toBe(0);
    expect(next.text).toMatch(/\| again$/);
    expect(requests('session/new')).toHaveLength(2);
  });

  test.each([1, 2, 3])('recovers after a tool result with %i empty replies', async (emptyReplies) => {
    const { bridge, requests } = setup({}, { FAKE_EMPTY_AFTER_TOOL: String(emptyReplies) });
    const tools = [READ_TOOL];
    const ask = user('call read {}');
    const first = await run(bridge, { messages: [ask], tools });
    const second = await run(bridge, {
      messages: [ask, first.message, toolResult(toolCallOf(first.message)!.id, 'done')],
      tools,
    });
    if (emptyReplies < 3) {
      expect(second.message.stopReason).toBe('stop');
      expect(second.text).toBe(`heard: ${CONTINUE_PROMPT}`);
    } else {
      expect(second.message.stopReason).toBe('error');
      expect(second.message.errorMessage).toContain('ended without an answer');
    }
    expect(second.message.usage.totalTokens).toBe(17);
    expect(requests('session/prompt')).toHaveLength(Math.min(1 + emptyReplies, 3));
    expect(requests('session/new')).toHaveLength(1);
    expect(requests('tools/call')).toHaveLength(1);
  });

  test('continues the turn when Antigravity ends it after launching a subagent', async () => {
    const { bridge, requests } = setup();
    const result = await run(bridge, { messages: [user('subagent')] });
    expect(result.message.stopReason).toBe('stop');
    expect(result.text).toBe(`launched. heard: ${SUBAGENT_PROMPT}`);
    expect(requests('session/prompt')).toHaveLength(2);
  });

  test.each([
    ['subagent', 'FAKE_SUBAGENT_LOOP', 'native subagent'],
    ['native', 'FAKE_NATIVE_LOOP', 'unsupported tool'],
  ])('reports an error when every recovery ends on %s', async (prompt, loopFlag, reason) => {
    const { bridge, requests } = setup({}, { [loopFlag]: '1' });
    const result = await run(bridge, { messages: [user(prompt)] });
    expect(result.message.stopReason).toBe('error');
    expect(result.message.errorMessage).toContain(reason);
    expect(requests('session/prompt')).toHaveLength(3);
    expect(requests('tools/call')).toHaveLength(0);
  });

  test('a Pi subagent tool runs through MCP like any other Pi tool', async () => {
    const { bridge, requests } = setup();
    const tools = [{ ...READ_TOOL, name: 'subagent' }];
    const ask = user('call subagent {"task":"t"}');
    const first = await run(bridge, { messages: [ask], tools });
    const call = toolCallOf(first.message)!;
    expect(call).toMatchObject({ name: 'subagent', arguments: { task: 't' } });
    const second = await run(bridge, { messages: [ask, first.message, toolResult(call.id, 'run-1')], tools });
    expect(second.text).toBe('result:run-1');
    expect(requests('session/prompt')).toHaveLength(1);
  });

  test.each([
    ['carry', 1200],
    ['detached', 1400],
  ] as const)(
    'carries %s context through the next tool generation and a final response without usage',
    async (mode, tokens) => {
      const { bridge, requests } = setup({}, { FAKE_USAGE_UPDATE: mode, FAKE_RESPONSE_USAGE: 'omit' });
      const tools = [READ_TOOL];
      const ask = user('call2 read {"path":"a"}');
      const first = await run(bridge, { messages: [ask], tools });
      if (mode === 'detached') await expect.poll(() => requests('fixture/detached-usage').length).toBe(1);
      const one = toolCallOf(first.message)!;
      const second = await run(bridge, { messages: [ask, first.message, toolResult(one.id, 'R1')], tools });
      expect(second.message.stopReason).toBe('toolUse');
      expect(calculateContextTokens(second.message.usage)).toBe(tokens);
      const two = toolCallOf(second.message)!;
      expect(two.id).not.toBe(one.id);
      expect(two.arguments).toEqual({ n: 2 });
      const third = await run(bridge, {
        messages: [ask, first.message, toolResult(one.id, 'R1'), second.message, toolResult(two.id, 'R2')],
        tools,
      });
      expect(third.text).toBe('result:R1 result2:R2');
      expect(first.message.usage.totalTokens).toBe(1200);
      expect(third.message.usage).toEqual({ ...first.message.usage, totalTokens: tokens });
      expect(calculateContextTokens(third.message.usage)).toBe(tokens);
    },
  );

  test('ignores the abort Pi sends after a completed toolUse generation', async () => {
    const { bridge } = setup();
    const tools = [READ_TOOL];
    const ask = user('call read {"path":"b"}');
    const controller = new AbortController();
    const first = await run(bridge, { messages: [ask], tools }, { signal: controller.signal });
    controller.abort(new Error('Task 1 invocation has ended'));
    const call = toolCallOf(first.message)!;
    const second = await run(bridge, { messages: [ask, first.message, toolResult(call.id, 'still here')], tools });
    expect(second.text).toBe('result:still here');
  });

  test('refuses permission for Antigravity built-in tools', async () => {
    const { bridge } = setup();
    // agy ends its turn after a refusal, so the bridge continues it once.
    expect((await run(bridge, { messages: [user('native')] })).text).toBe(`denied:denyheard: ${REFUSED_PROMPT}`);
  });

  test('lets read_file open images and videos only', () => {
    const read = (...paths: string[]) =>
      mediaRead({ toolCallId: 't', name: 'read_file', locations: paths.map((path) => ({ path })) } as never);
    expect(read('/tmp/a.PNG')).toBe(true);
    expect(read('/x/clip.mp4', '/x/b.jpeg')).toBe(true);
    expect(read('/repo/src/index.ts')).toBe(false);
    expect(read('/x/clip.mp4', '/home/me/.ssh/id_ed25519')).toBe(false);
    expect(read()).toBe(false);
    expect(mediaRead({ toolCallId: 't', name: 'write_file', locations: [{ path: '/tmp/a.png' }] } as never)).toBe(
      false,
    );
  });

  test('recognizes Pi MCP tools in both agy permission shapes', async () => {
    const server = await BridgeMcpServer.start(createTestMcpCapabilities());
    try {
      server.setTools([{ name: 'read', description: '', parameters: {} } as never]);
      const mcp = (ServerName: string, ToolName: string) => ({
        name: 'call_mcp_tool',
        rawInput: { ServerName, ToolName },
      });
      expect(server.ownsAgentTool(mcp('pi', 'read'))).toBe(true);
      expect(server.ownsAgentTool(mcp('other', 'read'))).toBe(false);
      expect(server.ownsAgentTool(mcp('pi', 'write'))).toBe(false);
      expect(server.ownsAgentTool({ name: 'mcp_pi_read' })).toBe(true);
      expect(server.ownsAgentTool({ name: 'call_mcp_tool' })).toBe(false);
    } finally {
      server.close();
    }
  });
  test('refuses an MCP tool name Pi does not offer', async () => {
    const { bridge } = setup();
    const result = await run(bridge, { messages: [user('call bash {}')], tools: [READ_TOOL] });
    expect(result.text).toBe(`refused:denyheard: ${REFUSED_PROMPT}`);
  });

  test('replays unchanged unstable context after an interrupted handoff', async () => {
    const { bridge, requests } = setup();
    const controller = new AbortController();
    const metadata = { poUnstablePrompt: [{ id: 'alpha', text: 'live-A' }] };
    const out = bridge(model(), { messages: [user('hang')] }, { sessionId: 's1', signal: controller.signal, metadata });
    for await (const event of out) {
      if (event.type === 'text_delta') controller.abort();
    }
    const retry = await run(bridge, { messages: [user('hang'), user('retry')] }, { metadata });
    expect(retry.text).toContain('live-A');
    expect(requests('session/new')).toHaveLength(2);
  });

  test('a real abort cancels the prompt and the next request starts a new one', async () => {
    const { bridge, requests } = setup();
    const controller = new AbortController();
    const out = bridge(model(), { messages: [user('hang')] }, { sessionId: 's1', signal: controller.signal });
    for await (const event of out) {
      if (event.type === 'text_delta') controller.abort();
      if (event.type === 'error') expect(event.reason).toBe('aborted');
    }
    const next = await run(bridge, { messages: [user('hang'), user('hello')] });
    expect(next.message.errorMessage).toBeUndefined();
    expect(next.text).toContain('hello');
    expect(requests('session/cancel')).toHaveLength(1);
  });

  test('an idle session stops agy and the next request respawns it with the history', async () => {
    const { bridge, requests } = setup({ idleTimeoutMs: 100 });
    const first = await run(bridge, { messages: [user('one')] });
    await new Promise((resolve) => setTimeout(resolve, 300));
    const next = await run(bridge, { messages: [user('one'), first.message, user('two')] });
    expect(next.text).toContain('[user]: one');
    expect(next.text).toMatch(/\| two$/);
    expect(requests('initialize')).toHaveLength(2);
  });

  test('a prompt that ignores cancel is killed and the next request spawns a new process', async () => {
    const { bridge, requests } = setup({ cancelTimeoutMs: 200 });
    const controller = new AbortController();
    const out = bridge(model(), { messages: [user('stuck')] }, { sessionId: 's1', signal: controller.signal });
    for await (const event of out) if (event.type === 'text_delta') controller.abort();
    const next = await run(bridge, { messages: [user('hello')] });
    expect(next.text).toMatch(/\| hello$/);
    expect(requests('initialize')).toHaveLength(2);
  });

  test('changed history opens a fresh session and replays it as text', async () => {
    const { bridge, requests } = setup();
    await run(bridge, { messages: [user('one')] });
    const assistant = { role: 'assistant', content: [{ type: 'text', text: 'summary' }] } as AssistantMessage;
    const result = await run(bridge, { messages: [user('compacted'), assistant, user('two')] });
    expect(result.text).toContain('<conversation_history>');
    expect(result.text).toContain('[user]: compacted');
    expect(result.text).toContain('[assistant]: summary');
    expect(result.text).toMatch(/\| two$/);
    const routes = requests('session/new').map(
      (request) => (request.mcpServers as Array<{ url: string; headers: Array<{ value: string }> }>)[0]!,
    );
    expect(routes).toHaveLength(2);
    expect(routes[0]!.url).not.toBe(routes[1]!.url);
    expect(routes[0]!.headers[0]!.value).not.toBe(routes[1]!.headers[0]!.value);
    expect(requests('session/close')).toHaveLength(1);
    const stale = await fetch(routes[0]!.url, {
      method: 'POST',
      headers: { authorization: routes[0]!.headers[0]!.value, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'read' } }),
    }).then(
      (response) => response.status,
      (error: unknown) => {
        if ((error as { cause?: { code?: string } }).cause?.code === 'ECONNREFUSED') return 'listener closed';
        throw error instanceof Error ? error : new Error(String(error));
      },
    );
    expect([404, 'listener closed']).toContain(stale);
  });

  test.each([1, 2, 3])('blocks revoked config or prompt attempt %i', async (deny) => {
    const { bridge, requests } = setup();
    let attempts = 0;
    const options = {
      model: 'model-b',
      reasoning: 'medium' as const,
      poBeforeSend: async () => {
        const attempt = ++attempts;
        return () => {
          if (attempt === deny) throw new Error('revoked');
        };
      },
    };
    const { message } = await run(bridge, { messages: [user('hi')] }, options);
    expect(message.errorMessage).toBe('revoked');
    expect(attempts).toBe(deny);
    expect(requests('session/set_config_option')).toHaveLength(deny - 1);
    expect(requests('session/prompt')).toHaveLength(0);
  });

  test('abort during authorization prevents the final assertion and send', async () => {
    const { bridge, requests } = setup();
    const controller = new AbortController();
    let asserted = false;
    const { message } = await run(
      bridge,
      { messages: [user('hi')] },
      {
        signal: controller.signal,
        poBeforeSend: async () => {
          controller.abort();
          return () => {
            asserted = true;
          };
        },
      },
    );
    expect(message.stopReason).toBe('aborted');
    expect(asserted).toBe(false);
    expect(requests('session/prompt')).toHaveLength(0);
  });

  test('reauthorizes automatic continuation and fails closed on rejection', async () => {
    const { bridge, requests } = setup();
    let attempts = 0;
    const { message } = await run(
      bridge,
      { messages: [user('subagent')] },
      {
        poBeforeSend: async () => {
          if (++attempts === 2) throw new Error('revoked');
          return () => {};
        },
      },
    );
    expect(message.errorMessage).toBe('revoked');
    expect(requests('session/prompt')).toHaveLength(1);
  });

  test('checks the new generation before releasing pending MCP results', async () => {
    const { bridge, requests } = setup();
    const tools = [READ_TOOL];
    const ask = user('call read {}');
    const first = await run(bridge, { messages: [ask], tools });
    const messages = [ask, first.message, toolResult(toolCallOf(first.message)!.id, 'private')];
    const { message } = await run(
      bridge,
      { messages, tools },
      {
        poBeforeSend: async () => {
          throw new Error('revoked');
        },
      },
    );
    expect(message.errorMessage).toBe('revoked');
    expect(requests('session/prompt')).toHaveLength(1);
  });

  test('selects the model and thinking level through config options', async () => {
    const { bridge, requests, advertised } = setup();
    await run(bridge, { messages: [user('hi')] }, { model: 'model-b', reasoning: 'medium' } as never);
    expect(advertised).toEqual([['model-a', 'model-b']]);
    expect(requests('session/set_config_option').map((p) => [p.configId, p.value])).toEqual([
      ['model', 'model-b'],
      ['thought_level', 'medium'],
    ]);
  });

  test('selects xhigh thinking level when advertised', async () => {
    const { bridge, requests } = setup();
    await run(bridge, { messages: [user('hi')] }, { model: 'model-b', reasoning: 'xhigh' } as never);
    expect(requests('session/set_config_option').map((p) => [p.configId, p.value])).toEqual([
      ['model', 'model-b'],
      ['thought_level', 'xhigh'],
    ]);
  });

  test('an unavailable model fails the generation clearly', async () => {
    const { bridge } = setup();
    const result = await run(bridge, { messages: [user('hi')] }, { model: 'nope' } as never);
    expect(result.message.stopReason).toBe('error');
    expect(result.message.errorMessage).toContain('unknown model nope');
  });

  test('thought chunks stream as Pi thinking', async () => {
    const { bridge } = setup();
    const result = await run(bridge, { messages: [user('think')] });
    expect(result.message.content).toEqual([
      { type: 'thinking', thinking: 'pondering' },
      { type: 'text', text: 'answer' },
    ]);
  });

  test('sends Pi instructions in the first prompt, not in advertised append metadata', async () => {
    const { bridge, requests } = setup();
    const first = await run(bridge, { systemPrompt: 'BE BRIEF', messages: [user('hi')] });
    expect(requests('session/new')[0]!._meta).toBeUndefined();
    expect(first.text).toContain('<system_instructions>');
    expect(first.text).toContain('mcp_pi_');
    expect(first.text).toContain('BE BRIEF');
    const second = await run(bridge, {
      systemPrompt: 'BE BRIEF',
      messages: [user('hi'), first.message, user('again')],
    });
    expect(second.text).toBe('heard: again');
    expect(requests('session/new')).toHaveLength(1);
    await run(bridge, {
      systemPrompt: 'NEW PROFILE',
      messages: [user('hi'), first.message, user('again'), second.message, user('third')],
    });
    expect(requests('session/new')).toHaveLength(2);
    expect(JSON.stringify(requests('session/prompt')[2])).toContain('NEW PROFILE');
  });

  test('resets stale instructions even when returning a pending tool result', async () => {
    const { bridge, requests } = setup();
    const tools = [READ_TOOL];
    const ask = user('call read {}');
    const first = await run(bridge, { messages: [ask], tools });
    const reasons: unknown[] = [];
    const options = {
      sessionId: 's1',
      onCacheObservation(_payload: unknown, reason?: string) {
        reasons.push(reason);
        throw new Error('observer');
      },
    };
    const next = run(
      bridge,
      {
        systemPrompt: 'NEW MODE',
        tools,
        messages: [ask, first.message, toolResult(toolCallOf(first.message)!.id, 'done')],
      },
      options,
    );
    expect(reasons).toEqual(['system_prompt']);
    await next;
    expect(requests('session/new')).toHaveLength(2);
    expect(JSON.stringify(requests('session/prompt')[1])).toContain('NEW MODE');
  });

  test('reuses the stored sign-in: authenticate is sent only when authMethod is configured', async () => {
    const stored = setup();
    expect((await run(stored.bridge, { messages: [user('hi')] })).text).toMatch(/\| hi$/);
    expect(stored.requests('authenticate')).toEqual([]);
    const forced = setup({ authMethod: 'oauth-personal' });
    await run(forced.bridge, { messages: [user('hi')] });
    expect(forced.requests('authenticate')).toEqual([{ methodId: 'oauth-personal' }]);
  });

  test('sign-in failure, no stored sign-in and a missing executable fail with actionable errors', async () => {
    const signIn = setup({ authMethod: 'gemini-api-key' });
    expect((await run(signIn.bridge, { messages: [user('hi')] })).message.errorMessage).toContain('sign-in failed');
    const signedOut = setup({}, { FAKE_SIGNED_OUT: '1' });
    expect((await run(signedOut.bridge, { messages: [user('hi')] })).message.errorMessage).toContain(
      'not signed in: Authentication required. Run `agy` once to sign in.',
    );
    const missing = setup({ command: '/nonexistent/agy' });
    expect((await run(missing.bridge, { messages: [user('hi')] })).message.errorMessage).toContain(
      'Antigravity CLI not found',
    );
  });

  test('the MCP server rejects requests without its bearer token', async () => {
    const { bridge, requests } = setup();
    await run(bridge, { messages: [user('hi')] });
    const server = (requests('session/new')[0]!.mcpServers as Array<{ url: string }>)[0]!;
    const response = await fetch(server.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(response.status).toBe(401);
  });

  test('a request without a known workspace fails instead of guessing', async () => {
    const bridge = createStreamAntigravity({
      cwdFor: () => undefined,
      configFor: () => ({}),
      env: {},
      spawnProcess: spawnNodeAgyProcess,
      mcp: createTestMcpCapabilities(),
      onModels: () => {},
    });
    const result = await run(bridge, { messages: [user('hi')] });
    expect(result.message.errorMessage).toContain('no workspace');
  });

  test('only treats a missing fake agent log as empty', () => {
    const { cwd, requests } = setup();
    expect(requests('session/new')).toEqual([]);
    mkdirSync(join(cwd, 'agent.log'));
    expect(() => requests('session/new')).toThrow(/EISDIR/);
  });

  test('requires admission and cancels only the admitted summary', async () => {
    const { cwd, requests } = setup();
    const token = {};
    const context = {
      cwd,
      workspaceId: 'w',
      filesystemId: 'local',
      homeDirectory: cwd,
      environment: { ...process.env, FAKE_AGENT_LOG: join(cwd, 'agent.log') },
    };
    const bridge = createStreamAntigravity({
      cwdFor: () => undefined,
      configFor: () => ({ command: process.execPath, args: [FAKE_AGENT] }),
      env: {},
      spawnProcess: spawnNodeAgyProcess,
      mcp: createTestMcpCapabilities(),
      onModels: () => {},
      resolveSessionContext: (id, key) => (id === 's1' && key === token ? context : undefined),
    });
    cleanups.unshift(() => bridge.dispose('s1'));
    const admitted = { sessionId: 's1', poProviderSessionToken: token };
    const ask = user('main');
    const first = await run(bridge, { messages: [ask] }, admitted);
    const summary = { messages: [user('hang')] };
    const refused = await run(bridge, summary, { cacheRetention: 'none' });
    expect(refused.message.errorMessage).toContain('no workspace');
    expect(requests('initialize')).toHaveLength(1);
    const controller = new AbortController();
    const pending = run(bridge, summary, { ...admitted, cacheRetention: 'none', signal: controller.signal });
    await expect.poll(() => requests('session/prompt')).toHaveLength(2);
    controller.abort();
    expect((await pending).message.stopReason).toBe('aborted');
    const next = await run(bridge, { messages: [ask, first.message, user('next')] }, admitted);
    expect(next.text).toMatch(/next$/);
    expect(requests('session/new')).toHaveLength(2);
  });

  test('denies tools and surfaces ACP overflow on summary requests without resetting the main session', async () => {
    const { bridge, requests } = setup();
    const ask = user('main');
    const first = await run(bridge, { messages: [ask] });
    const summarize = (text: string) => run(bridge, { messages: [user(text)] }, { cacheRetention: 'none' });
    expect((await summarize('call read {}')).message.stopReason).toBe('error');
    expect(isContextOverflow((await summarize('fixture overflow')).message)).toBe(true);
    const next = await run(bridge, { messages: [ask, first.message, user('next')] });
    expect(next.message.stopReason).toBe('stop');
    expect(requests('session/new')).toHaveLength(3);
    expect(requests('session/prompt')).toHaveLength(4);
    expect(JSON.stringify(requests('session/prompt').at(-1))).not.toContain('main');
  });

  test('isolates a background compaction call so an open tool prompt continues uninterrupted', async () => {
    const { bridge, requests } = setup();
    const tools = [READ_TOOL];
    const ask = user('call read {"path":"a.txt"}');
    const first = await run(bridge, { messages: [ask], tools });
    expect(first.message.stopReason).toBe('toolUse');
    const call = toolCallOf(first.message)!;

    // Background compaction shares the Pi sessionId, carries no tools and cacheRetention 'none'.
    const compactionPromise = run(
      bridge,
      { systemPrompt: 'Summarize the conversation', messages: [user('summarize everything')] },
      { cacheRetention: 'none' },
    );
    const second = await run(bridge, { messages: [ask, first.message, toolResult(call.id, 'file body')], tools });
    const compaction = await compactionPromise;

    expect(second.message.stopReason).toBe('stop');
    expect(second.text).toBe('result:file body');
    expect(compaction.message.stopReason).toBe('stop');
    expect(compaction.text).toContain('summarize everything');
    expect(requests('session/new')[1]?.mcpServers).toEqual([]);
    expect(JSON.stringify(requests('session/prompt')[1])).not.toContain('mcp_pi_');
    expect(requests('session/cancel')).toHaveLength(0);
    const sessions = requests('session/prompt').map((request) => request.sessionId);
    await expect.poll(() => requests('session/close')).toEqual([{ sessionId: sessions.at(-1) }]);
    expect(requests('session/new')).toHaveLength(2);
  });

  test('isolates a tool-less side completion while a tool-bearing conversation is paused on tool calls', async () => {
    const { bridge, requests } = setup();
    const tools = [READ_TOOL];
    const ask = user('call read {"path":"b.txt"}');
    const first = await run(bridge, { messages: [ask], tools });
    const call = toolCallOf(first.message)!;

    const side = await run(bridge, { messages: [user('extract profile memory')] });
    const second = await run(bridge, { messages: [ask, first.message, toolResult(call.id, 'still live')], tools });

    expect(side.message.stopReason).toBe('stop');
    expect(side.text).toContain('extract profile memory');
    expect(second.message.stopReason).toBe('stop');
    expect(second.text).toBe('result:still live');
    expect(requests('session/cancel')).toHaveLength(0);
  });

  test('a superseded turn never opens an orphaned session or corrupts the superseding turn', async () => {
    const { bridge, requests } = setup();
    const first = bridge(model(), { messages: [user('hang')] }, { sessionId: 's1' });
    for await (const event of first) {
      if (event.type === 'text_delta') break;
    }

    // Two overlapping turns arrive while the first prompt is still open; the third supersedes the second.
    const secondPromise = run(bridge, { messages: [user('superseded')] }, {
      model: 'model-a',
      reasoning: 'low',
    } as never);
    const thirdPromise = run(bridge, { messages: [user('winner')] }, { model: 'model-b', reasoning: 'high' } as never);
    const [second, third] = await Promise.all([secondPromise, thirdPromise]);

    expect(second.message.stopReason).toBe('error');
    expect(second.message.errorMessage).toContain('Superseded');
    expect(third.message.stopReason).toBe('stop');
    expect(third.text).toMatch(/\| winner$/);
    // One session for `hang`, one replacement session for `winner`; `superseded` opened none.
    expect(requests('session/new')).toHaveLength(2);
  });

  test('fails a named-model turn before session/prompt when ACP omits model selection, while allowing default', async () => {
    const { bridge, requests } = setup({}, { FAKE_NO_MODEL_OPTION: '1' });

    const named = await run(bridge, { messages: [user('hi')] }, { model: 'model-b' } as never);
    expect(named.message.stopReason).toBe('error');
    expect(named.message.errorMessage).toContain(
      'Antigravity did not advertise model selection; cannot select model-b',
    );
    expect(requests('session/prompt')).toHaveLength(0);

    const fallback = await run(bridge, { messages: [user('hello default')] }, { model: 'default' } as never);
    expect(fallback.message.stopReason).toBe('stop');
    expect(fallback.text).toContain('hello default');
    expect(requests('session/prompt')).toHaveLength(1);
  });

  test('shares one loopback HTTP MCP port across sessions while isolating routes and tokens', async () => {
    const { bridge, requests } = setup();
    const tools = [READ_TOOL];
    try {
      const ask1 = user('call read {"path":"one.txt"}');
      const ask2 = user('call read {"path":"two.txt"}');
      const first1 = await run(bridge, { messages: [ask1], tools }, { sessionId: 's1' });
      const first2 = await run(bridge, { messages: [ask2], tools }, { sessionId: 's2' });
      expect(first1.message.stopReason).toBe('toolUse');
      expect(first2.message.stopReason).toBe('toolUse');

      const opened = requests('session/new') as Array<{
        mcpServers: Array<{ url: string; headers: Array<{ name: string; value: string }> }>;
      }>;
      expect(opened).toHaveLength(2);
      const mcp1 = opened[0]!.mcpServers[0]!;
      const mcp2 = opened[1]!.mcpServers[0]!;
      const url1 = new URL(mcp1.url);
      const url2 = new URL(mcp2.url);
      expect(url1.port).toBe(url2.port);
      expect(url1.pathname).not.toBe(url2.pathname);
      expect(mcp1.headers[0]!.value).not.toBe(mcp2.headers[0]!.value);

      // Wrong token on a valid route is rejected with 401.
      const wrongAuth = await fetch(mcp1.url, {
        method: 'POST',
        headers: { Authorization: mcp2.headers[0]!.value, 'Content-Type': 'application/json' },
        body: '{}',
      });
      expect(wrongAuth.status).toBe(401);

      // Disposing s1 unregisters its route (404) without breaking s2's active tool call.
      await bridge.dispose('s1');
      const gone = await fetch(mcp1.url, {
        method: 'POST',
        headers: { Authorization: mcp1.headers[0]!.value, 'Content-Type': 'application/json' },
        body: '{}',
      });
      expect(gone.status).toBe(404);

      const call2 = toolCallOf(first2.message)!;
      const done2 = await run(
        bridge,
        { messages: [ask2, first2.message, toolResult(call2.id, 'from-s2')], tools },
        { sessionId: 's2' },
      );
      expect(done2.message.stopReason).toBe('stop');
      expect(done2.text).toBe('result:from-s2');
    } finally {
      await bridge.dispose('s2');
    }
  });

  test('idle cleanup closes the MCP listener when the last session idles out and restarts cleanly', async () => {
    const { bridge, requests } = setup({ idleTimeoutMs: 100 });
    const first = await run(bridge, { messages: [user('one')] });
    expect(first.message.stopReason).toBe('stop');

    const firstUrl = (requests('session/new')[0] as { mcpServers: Array<{ url: string }> }).mcpServers[0]!.url;

    await new Promise((resolve) => setTimeout(resolve, 300));
    await expect(fetch(firstUrl, { method: 'POST', body: '{}' })).rejects.toThrow();

    const next = await run(bridge, { messages: [user('one'), first.message, user('two')] });
    expect(next.message.stopReason).toBe('stop');
    expect(next.text).toMatch(/\| two$/);
  });
});

describe('antigravity-bridge stop and steer', () => {
  const abortedResult = (id: string) => ({ ...toolResult(id, 'Operation aborted'), isError: true });
  const until = async (check: () => boolean, ms = 2500) => {
    const deadline = Date.now() + ms;
    while (!check()) {
      if (Date.now() > deadline) throw new Error('condition not met in time');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };

  test('host onAbortRun cancels a prompt waiting on a Pi tool before failing the tool call', async () => {
    const abortListeners = new Map<string, (id: string) => void | Promise<void>>();
    const { bridge, requests } = setup(
      {},
      {},
      {
        lifecycle: { onAbortRun: (id, listener) => void abortListeners.set(id, listener) },
      },
    );
    const tools = [READ_TOOL];
    const ask = user('call read {}');
    const first = await run(bridge, { messages: [ask], tools });
    const call = toolCallOf(first.message)!;
    const started = Date.now();
    await abortListeners.get('s1')!('s1');
    await until(() => requests('session/cancel').length === 1);
    expect(Date.now() - started).toBeLessThan(2500);
    const next = await run(bridge, { messages: [ask, first.message, abortedResult(call.id), user('next')], tools });
    expect(Date.now() - started).toBeLessThan(2500);
    expect(next.text).toContain('next');
    expect(next.text).not.toContain('result:');
  });

  test('refuses to resume a stopped prompt with an aborted tool result', async () => {
    const { bridge, requests } = setup();
    const tools = [READ_TOOL];
    const ask = user('call read {}');
    const first = await run(bridge, { messages: [ask], tools });
    const call = toolCallOf(first.message)!;
    const next = await run(bridge, {
      messages: [ask, first.message, abortedResult(call.id), user('start over')],
      tools,
    });
    expect(next.text).not.toContain('result:');
    expect(next.text).toMatch(/start over$/);
    expect(requests('session/cancel')).toHaveLength(1);
    expect(requests('session/new')).toHaveLength(1);
  });

  test('a steer at a tool boundary cancels fast and sends [toolResults, steer] as a fresh prompt', async () => {
    const { bridge, requests } = setup();
    const tools = [READ_TOOL];
    const ask = user('call read {}');
    const first = await run(bridge, { messages: [ask], tools });
    const started = Date.now();
    const history = [ask, first.message, toolResult(toolCallOf(first.message)!.id, 'file body'), user('also b.txt')];
    const second = await run(bridge, { messages: history, tools });
    expect(Date.now() - started).toBeLessThan(2500);
    expect(requests('session/cancel')).toHaveLength(1);
    const fresh = JSON.stringify(requests('session/prompt')[1]);
    expect(fresh).toContain('file body');
    expect(fresh).toContain('also b.txt');
    expect(second.text).toMatch(/also b\.txt$/);
    const third = await run(bridge, { messages: [...history, second.message, user('more')], tools });
    expect(third.text).toBe('heard: more');
    expect(requests('session/new')).toHaveLength(1);
  });

  test('a cooperative cancel settles and the next prompt completes within 2.5 s', async () => {
    const { bridge } = setup({ cancelTimeoutMs: undefined });
    const controller = new AbortController();
    const out = bridge(model(), { messages: [user('hang')] }, { sessionId: 's1', signal: controller.signal });
    let started = 0;
    for await (const event of out) {
      if (event.type === 'text_delta') {
        started = Date.now();
        controller.abort();
      }
    }
    const next = await run(bridge, { messages: [user('hang'), user('hello')] });
    expect(next.text).toContain('hello');
    expect(Date.now() - started).toBeLessThan(2500);
  });

  test('a prompt that ignores cancel is retired on the 2 s default, not 15 s', async () => {
    const { bridge, requests } = setup({ cancelTimeoutMs: undefined });
    const controller = new AbortController();
    const out = bridge(model(), { messages: [user('stuck')] }, { sessionId: 's1', signal: controller.signal });
    let started = 0;
    for await (const event of out)
      if (event.type === 'text_delta') {
        started = Date.now();
        controller.abort();
      }
    const next = await run(bridge, { messages: [user('hello')] });
    expect(next.text).toMatch(/\| hello$/);
    expect(requests('initialize')).toHaveLength(2);
    expect(Date.now() - started).toBeLessThan(4000);
  });
});
