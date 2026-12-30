import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { PO_CONFIG_CONTRACT, type IPoConfigService } from '@agimon-ai/po-config';
import { createModelPromptService } from '@agimon-ai/po-config/modelPrompts';
import { PoHeadlessHost, type PoHeadlessExecutionContext, type PoHeadlessTool } from '@agimon-ai/po-core/headless';
import { PO_MODEL_PROMPTS_CONTRACT } from '@agimon-ai/po-core/modelPrompts';
import { serveSessionApis } from '@agimon-ai/po-core/packageApiServer';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';
import { defineEffectServerPlugin, defineHook, defineRoot, defineServerTool } from '@agimon-ai/po-core/pluginAbi';
import type { PoModelRuntime } from '@agimon-ai/po-core/server';
import { PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { createHeadlessSessionHost } from '@agimon-ai/po-core/testing';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { buildSubagentEntryMetadata } from '@agimon-ai/po-session/historyQuery';
import { ModelRuntime, SettingsManager } from '@earendil-works/pi-coding-agent';
import { Effect, Logger, Tracer } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { serverPlugin as nativePlugin } from '../../generated/server';
import {
  CHECKPOINT_HEADINGS,
  CHECKPOINT_MESSAGE_TYPE,
  CONTEXT_MESSAGE_TYPE,
  RUNTIME_STATE_MESSAGE_TYPE,
  STATE_CUSTOM_TYPE,
  STATE_VERSION,
} from '../../src/constants/autocompact';
import { createInitialState, projectContextMessages } from '../../src/services/compactionPolicy';
import { createHistoryNamespace } from '../../src/services/historyNamespace';

type Models = PoModelRuntime;
type Model = ReturnType<Models['getModels']>[number];
type AssistantMessage = Awaited<ReturnType<Models['complete']>>;
const config = vi.hoisted(() => vi.fn(() => ({ modes: {} }) as unknown));
const summary = CHECKPOINT_HEADINGS.join('\n');
const nativeContext = BACKGROUND_CONTEXT;
const disposals: Array<() => Promise<unknown>> = [];
let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-native-autocompact-'));
  config.mockReturnValue({ modes: {} });
});
afterEach(async () => {
  for (const dispose of disposals.splice(0).reverse()) await dispose();
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((yes) => {
    resolve = yes;
  });
  return { promise, resolve };
}
async function fixture(
  prepare?: (runtime: Awaited<ReturnType<typeof createHeadlessSessionHost>>['runtime']) => Promise<void>,
  reopen = false,
  options: {
    coordinator?: boolean;
    agy?: boolean;
    nativeManual?: boolean;
    resume?: boolean;
    planning?: boolean;
    liveLimit?: number;
    requiredRead?: () => string;
    switchPublication?: Parameters<typeof createHeadlessSessionHost>[0]['switchPublication'];
  } = {},
) {
  const model: Model = {
    id: 'native',
    name: 'Native',
    api: 'test',
    provider: options.agy ? 'antigravity-bridge' : 'fixture',
    baseUrl: 'http://localhost',
    reasoning: true,
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: options.planning ? 200_000 : 65536,
    maxTokens: 128,
  };
  const answer = (content: string, input = 40000): AssistantMessage => ({
    role: 'assistant',
    content: [{ type: 'text', text: content }],
    api: model.api,
    provider: model.provider,
    model: model.id,
    timestamp: Date.now(),
    stopReason: 'stop',
    usage: {
      input,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: input + 1,
      ...(options.liveLimit ? { contextWindow: options.liveLimit } : {}),
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  });
  const controls: {
    overflow?: boolean;
    input?: number;
    checkpoint?: string;
    thresholdGate?: Promise<void>;
    streamGate?: Promise<void>;
    compactGate?: Promise<void>;
    toolGate?: Promise<void>;
    tool: boolean;
  } = { tool: false };
  const streamSimple = vi.fn<Models['streamSimple']>((target) => {
    const message = answer(target.provider === 'other' ? summary : 'KEPT ASSISTANT TAIL', controls.input);
    if (options.coordinator) {
      // A warm cached prefix still occupies the context window.
      message.usage.cacheRead = message.usage.input - 1;
      message.usage.input = 1;
    }
    if (controls.overflow) {
      controls.overflow = false;
      message.stopReason = 'error';
      message.errorMessage = 'Antigravity prompt is too long.';
      message.content = [];
    }
    if (controls.tool) {
      controls.tool = false;
      message.content = [{ type: 'toolCall', id: 'actual-tool-call', name: 'fixture', arguments: {} }];
      message.stopReason = 'toolUse';
    }
    return {
      async *[Symbol.asyncIterator]() {
        await controls.streamGate;
        yield { type: 'start', partial: message };
        if (message.stopReason === 'error') yield { type: 'error', reason: 'error', error: message };
        else yield { type: 'done', reason: 'stop', message };
      },
      result: async () => message,
    } as unknown as ReturnType<Models['streamSimple']>;
  });
  const complete = vi.fn<Models['complete']>(async () =>
    answer(`<shouldCompact>true</shouldCompact>\n${controls.checkpoint ?? summary}`, 1),
  );
  vi.spyOn(ModelRuntime, 'create').mockResolvedValue({
    registerProvider: vi.fn(),
    getModels: () => [model],
    getAvailable: async () => [model],
    getModel: (provider: string) => (options.agy && provider === 'other' ? { ...model, provider } : model),
    hasConfiguredAuth: () => true,
    getAuth: vi.fn(),
    streamSimple,
    completeSimple: async () => {
      await controls.thresholdGate;
      return answer('BACKGROUND SUMMARY', 1);
    },
    complete,
  } as unknown as ModelRuntime);
  vi.spyOn(SettingsManager, 'create').mockReturnValue(SettingsManager.inMemory({ compaction: { enabled: false } }));
  const declaration = {
    packageName: '@agimon-ai/po-autocompact',
    entry: './server.ts',
    module: './server.mjs',
    scopes: ['session' as const],
    required: true,
    owners: [{ preset: 'copilot', layer: 'default' }],
  };
  const open = (resume = false) =>
    createHeadlessSessionHost({
      ...(options.switchPublication ? { switchPublication: options.switchPublication } : {}),
      platform: createNodePlatform({ sessionsRoot: path.join(root, 'sessions') }),
      cwd: root,
      repoRoot: root,
      sessionId: 'real-compaction',
      sessionName: 'Compaction',
      ...(options.coordinator ? { workspaceId: 'workspace', sessionProvenance: 'coordinator' } : {}),
      ...(resume ? { resume: true } : {}),
      launch: { provider: model.provider, model: model.id },
      environment: { HOME: root, PI_CODING_AGENT_DIR: path.join(root, 'agent') },
      piExtensions: false,
      candidates: [declaration, { ...declaration, packageName: 'fixture-tools' }],
      selection: {
        preset: 'copilot',
        activeLayers: [],
        domains: [],
        ...(options.planning ? { state: { mode: ['plan'] } } : {}),
      },
      requiredServerPackages: async () => [declaration.packageName],
    });
  let session = await open(options.resume);
  await prepare?.(session.runtime);
  if (reopen) {
    await session.dispose();
    session = await open(true);
  }
  disposals.push(() => session.dispose());
  const logs = vi.fn();
  const flush = vi.fn(async () => {});
  const telemetry = {
    tracer: Tracer.nativeTracer,
    logger: Logger.make(({ message }) => logs(message)),
    minimumLogLevel: 'debug' as const,
    endpointSource: 'none' as const,
    flush,
  };
  let execution!: PoHeadlessExecutionContext;
  const turns: Record<string, unknown>[] = [];
  const trees: Record<string, unknown>[] = [];
  const notices = vi.fn();
  const apis = await serveSessionApis({
    platform: { ...createNodePlatform(), telemetry },
    sessionId: 'real-compaction',
    cwd: root,
    environment: { HOME: root },
    hubToken: 'test',
    apis: [],
    packages: [
      { declaration, plugin: nativePlugin },
      {
        declaration: { ...declaration, packageName: 'fixture-tools' },
        plugin: defineEffectServerPlugin({
          name: 'fixture-tools',
          session: {
            roots: [
              defineRoot(
                Effect.gen(function* () {
                  const agent = yield* PoHeadlessHost;
                  const scope = yield* PO_SERVER_SCOPE_CONTRACT;
                  execution = agent.context;
                  if (options.requiredRead)
                    agent.registerResource({
                      name: 'profile',
                      kind: 'context',
                      required: true,
                      read: options.requiredRead,
                    });
                  yield* Effect.promise(() =>
                    scope.provide(PO_CONFIG_CONTRACT, {
                      getSnapshot: () => ({ settings: config() }),
                    } as unknown as IPoConfigService),
                  );
                  yield* Effect.promise(() =>
                    scope.provide(
                      PO_MODEL_PROMPTS_CONTRACT,
                      createModelPromptService({
                        layers: {
                          read: async () => ({ host: { path: 'h', hash: '', overrides: {} } }),
                          write: async () => {},
                        } as never,
                        writable: true,
                      }),
                    ),
                  );
                }),
                { id: 'fixture-tools/session', inject: [PoHeadlessHost, PO_SERVER_SCOPE_CONTRACT] },
              ),
            ],
            contributions: {
              tools: [
                defineServerTool({
                  name: 'fixture',
                  description: 'Native fixture tool',
                  parameters: { type: 'object', properties: {} } as PoHeadlessTool['parameters'],
                  async execute() {
                    await controls.toolGate;
                    return {
                      content: [{ type: 'text' as const, text: 'verified tool result' }],
                      details: { verified: true },
                    };
                  },
                }),
              ],
              hooks: [
                defineHook<'turn_end'>({
                  event: 'turn_end',
                  name: 'fixture-record-turn',
                  description: 'Record turn ends for the fixture.',
                  handle: (event) => {
                    turns.push(event as unknown as Record<string, unknown>);
                  },
                }),
                defineHook<'session_tree'>({
                  event: 'session_tree',
                  name: 'fixture-record-tree',
                  description: 'Record tree navigation for the fixture.',
                  handle: (event) => {
                    trees.push(event as unknown as Record<string, unknown>);
                  },
                }),
                defineHook<'session_before_compact'>({
                  event: 'session_before_compact',
                  name: 'fixture-native-compaction',
                  description: 'Answer manual compaction with a native summary.',
                  handle: async (event) => {
                    if (options.nativeManual === false) return undefined;
                    if (event.reason === 'manual') await controls.compactGate;
                    return event.reason === 'manual'
                      ? { compaction: { summary: 'NATIVE SUMMARY', tokensBefore: 40000, retainedTail: [] } }
                      : undefined;
                  },
                }),
              ],
            },
          },
        }),
      },
    ],
    directEvents: { publish: () => undefined, subscribe: () => () => undefined, close: () => undefined },
    preparePackages: session.preparePackages,
    activatePackages: session.activatePackages,
    canDispatch: session.canDispatch,
    onNotice: notices,
  });
  disposals.push(() => apis.close());
  const entries = async () => (await session.runtime.readEntries()).entries;
  const state = async () =>
    (await entries()).findLast((entry) => entry.type === 'custom' && entry.customType === STATE_CUSTOM_TYPE);
  return {
    session,
    execution,
    entries,
    notices,
    state,
    complete,
    streamSimple,
    turns,
    trees,
    logs,
    flush,
    close: () => apis.close(),
    async reopen() {
      await apis.close();
      await session.dispose();
      const resumed = await open(true);
      disposals.push(() => resumed.dispose());
      return resumed;
    },
    controls,
  };
}
describe('mounted native autocompact on Durable headless runtime', () => {
  it.each([512_000, undefined])('replays 148,044 Neon planning tokens with live limit %s', async (liveLimit) => {
    config.mockReturnValue({
      modes: {
        autocompact: {
          model: 'other/native',
          overrides: [{ model: 'antigravity-bridge/*', tokens: { pass1: 75000, pass2: 125000, pass3: 175000 } }],
        },
      },
    });
    const f = await fixture(undefined, false, { agy: true, planning: true, liveLimit });
    f.controls.input = 148_043;
    await f.session.runtime.prompt('preserve planning evidence');
    expect(await f.execution.session.contextUsage?.()).toMatchObject({
      tokens: 148_044,
      contextWindow: liveLimit ?? 200_000,
    });
    if (liveLimit) {
      expect(f.complete).not.toHaveBeenCalled();
      f.controls.input = 256_000;
      await f.session.runtime.prompt('cross the first checkpoint');
    }
    await vi.waitFor(async () =>
      expect(await f.state()).toMatchObject({ data: { phase: 'waiting', cycle: 1, pass: 2 } }),
    );
    expect(f.complete).toHaveBeenCalledOnce();
    expect(JSON.stringify(await f.session.runtime.getContextMessages())).toContain('preserve planning evidence');
  });
  it.each([false, true])('retries an Antigravity overflow with a checkpoint (child: %s)', async (child) => {
    config.mockReturnValue({
      modes: {
        planning: { subagents: { model: 'other/native' } },
        autocompact: { model: 'other/native', thresholds: { pass1: 0.9 } },
      },
    });
    const f = await fixture(undefined, false, { agy: true });
    const { runtime } = f.session;
    // Recovery only replays when the checkpoint shrinks the rejected request.
    await runtime.appendMessage({ role: 'user', content: 'old evidence '.repeat(15000), timestamp: 1 });
    if (child) f.complete.mockRejectedValueOnce(new Error('offline'));
    f.controls.overflow = true;
    f.controls.input = 10;
    await runtime.prompt('continue latest');
    expect(f.complete).toHaveBeenCalledOnce();
    expect(f.complete.mock.calls[0]![0].provider).toBe('other');
    const input = JSON.stringify(f.complete.mock.calls[0]![1]);
    expect(input).toContain('old evidence');
    expect(input).not.toContain('continue latest');
    expect(f.streamSimple).toHaveBeenCalledTimes(child ? 3 : 2);
    if (child) {
      const [target, request] = f.streamSimple.mock.calls[1]!;
      expect(target.provider).toBe('other');
      expect(request.tools ?? []).toEqual([]);
      expect(JSON.stringify(request)).toContain('old evidence');
      expect(JSON.stringify(request)).not.toContain('continue latest');
    }
    const replay = JSON.stringify(f.streamSimple.mock.calls.at(-1)![1]);
    expect(replay).toContain('## Goal');
    expect(replay).toContain('continue latest');
    expect(replay).not.toContain('old evidence');
  });
  it('prepares required context for a switch before the first prompt after restart', async () => {
    const original = await fixture(undefined, false, { nativeManual: false });
    await original.session.runtime.prompt('evidence');
    await original.close();
    await original.session.dispose();
    // Core retries a failed context read, so the profile stays missing for the whole first attempt.
    let profile = '';
    const requiredRead = vi.fn(() => profile);
    const publishing = deferred<void>();
    const waiting = deferred<void>();
    const f = await fixture(undefined, false, {
      resume: true,
      nativeManual: false,
      requiredRead,
      switchPublication: {
        async prepare(signal, run) {
          waiting.resolve();
          await publishing.promise;
          return run(() => signal.throwIfAborted());
        },
      },
    });
    const { runtime } = f.session;
    const attempt = async () => {
      const task = await runtime.admitCompact('[po-settings-switch]{}', { switchOperationId: 'first' });
      if (task.status !== 'accepted') throw new Error('Expected a switch task');
      return task.settled;
    };
    const lease = runtime.reserveSettingsSwitch!('first');
    try {
      const pending = attempt();
      await waiting.promise;
      expect(requiredRead).not.toHaveBeenCalled();
      expect(f.complete).not.toHaveBeenCalled();
      publishing.resolve();
      expect(await pending).toMatchObject({ status: 'failed' });
      expect(f.complete).not.toHaveBeenCalled();
      expect(f.logs).toHaveBeenCalledWith(['po_autocompact.switch_failed: Required context unavailable']);
      profile = 'private profile';
      const outcome = await attempt();
      expect(outcome).toMatchObject({ status: 'completed' });
      expect(requiredRead).toHaveBeenCalled();
      expect(f.complete).toHaveBeenCalledOnce();
      expect(JSON.stringify(f.complete.mock.calls[0]![1])).not.toContain('private profile');
    } finally {
      lease.release(true);
    }
  });

  it('summarizes only the selected manual prefix through the guarded model', async () => {
    config.mockReturnValue({ modes: { autocompact: { thresholds: { pass1: 0.8 } } } });
    const f = await fixture(undefined, false, { nativeManual: false });
    const { runtime } = f.session;
    const ends: unknown[] = [];
    runtime.onEvent((event) => {
      if (event.type === 'compaction_end') ends.push(event);
    });
    await runtime.prompt('manual prefix evidence');
    const system = (await runtime.lane.context(nativeContext)).messages.find((message) => message.role === 'system');
    expect(JSON.stringify(system)).toContain('Current working directory:');
    await runtime.compact();
    expect(f.complete).toHaveBeenCalledTimes(1);
    const input = JSON.stringify(f.complete.mock.calls[0]![1]);
    expect(input).toContain('manual prefix evidence');
    expect(input).not.toContain('Current working directory:');
    expect(input).not.toContain('KEPT ASSISTANT TAIL');
    await vi.waitFor(() => expect(ends).toMatchObject([{ status: 'completed', summarySource: 'po_autocompact' }]));
    expect(await f.entries()).toContainEqual(
      expect.objectContaining({ type: 'compaction', summary: expect.stringContaining('## Goal') }),
    );
    expect(f.notices).not.toHaveBeenCalled();
  });

  it('recovers a tagged Plan subagent result after compaction through the history namespace', async () => {
    const f = await fixture(undefined, false, { nativeManual: false });
    const { runtime } = f.session;
    await runtime.prompt('explore the store');
    const findings = Array.from({ length: 30 }, (_, index) => `finding line ${index}`).join('\n');
    const metadata = buildSubagentEntryMetadata({
      source: 'po-team',
      deliveryKind: 'background',
      primaryResult: true,
      agent: 'po-scout',
      status: 'completed',
      runId: 'scout-1',
      modes: ['plan'],
      planFlavor: 'normal',
    });
    await f.execution.session.appendCustomEntry('subagent-notify', { content: findings }, { metadata });
    await runtime.prompt('continue planning');
    await runtime.compact();
    const compaction = (await f.entries()).findLast((entry) => entry.type === 'compaction') as { summary: string };
    expect(compaction.summary).toContain('<recoverable-tagged-history>');
    const cited = /\[entryId (\d+)\]/u.exec(compaction.summary)?.[1];
    expect(cited).toBeDefined();
    // Recover the exact findings with line slicing, as an agent would after compaction.
    const history = createHistoryNamespace({
      sessionId: f.execution.sessionId,
      session: () => f.execution.session,
      available: () => true,
    }).bind({
      sessionId: f.execution.sessionId,
      caller: 'main',
      signal: new AbortController().signal,
      onDispose() {},
    }) as {
      subagents(options: unknown): Promise<{ items: { entryId: string }[] }>;
      read(options: unknown): Promise<{ body: unknown }>;
    };
    const listed = await history.subagents({ mode: 'plan', limit: 5 });
    expect(listed.items.map((item: { entryId: string }) => item.entryId)).toEqual([cited]);
    const read = await history.read({ entryId: cited, lineOffset: 10, lineLimit: 5 });
    expect(read.body).toMatchObject({ text: findings.split('\n').slice(10, 15).join('\n'), nextLineOffset: 15 });
  });

  it('stages pass one, commits pass two and manually summarizes the reset context', async () => {
    const f = await fixture(undefined, false, { nativeManual: false });
    const { runtime } = f.session;
    await runtime.prompt('original evidence');
    await vi.waitFor(async () =>
      expect(await f.state()).toMatchObject({ data: { phase: 'waiting', cycle: 1, pass: 2 } }),
    );
    f.controls.input = 51000;
    f.controls.checkpoint = `${summary}\nUnique pass two checkpoint`;
    await runtime.prompt('pass two evidence');
    await vi.waitFor(async () =>
      expect(await f.state()).toMatchObject({ data: { phase: 'waiting', cycle: 2, pass: 1 } }),
    );
    // The new baseline requires a usage sample from the reset context.
    if ((await f.execution.session.contextUsage?.())?.tokens == null) {
      f.controls.input = 10;
      await runtime.prompt('measure the reset context');
    }
    await vi.waitFor(async () => expect(await f.state()).toMatchObject({ data: { cycle: 2, baselinePending: false } }));
    await vi.waitFor(async () => expect((await runtime.readState()).isIdle).toBe(true));
    const entries = await f.entries();
    const [first, second] = entries.filter((entry) => entry.type === 'message' && entry.message.role === 'assistant');
    const checkpoint = entries.find((entry) => entry.type === 'custom' && entry.customType === CHECKPOINT_MESSAGE_TYPE);
    expect(checkpoint?.timestamp).toBeGreaterThan(0);
    const staged = { cycle: 1, pass: 1, requestId: `real-compaction:1:1:${first!.id}` };
    const committed = { cycle: 1, pass: 2, requestId: `real-compaction:1:2:${second!.id}`, snapshotLeafId: second!.id };
    expect(
      entries.filter((entry) => entry.type === 'custom' && entry.customType === CHECKPOINT_MESSAGE_TYPE),
    ).toMatchObject([{ data: { ...staged, summary } }]);
    expect(entries).toContainEqual(
      expect.objectContaining({
        customType: STATE_CUSTOM_TYPE,
        data: expect.objectContaining({ ...staged, phase: 'checkpoint_ready', snapshotLeafId: first!.id }),
      }),
    );
    expect(entries).toContainEqual(
      expect.objectContaining({
        customType: STATE_CUSTOM_TYPE,
        data: expect.objectContaining({ ...committed, phase: 'checkpoint_ready' }),
      }),
    );
    expect(
      entries.filter(
        (entry) =>
          entry.type === 'message' &&
          entry.message.role === 'custom' &&
          entry.message.customType === CONTEXT_MESSAGE_TYPE,
      ),
    ).toMatchObject([{ message: { content: f.controls.checkpoint, details: { poAutocompact: committed } } }]);
    await runtime.appendMessage({ role: 'user', content: 'after reset', timestamp: 4 });
    await runtime.appendMessage({ role: 'user', content: 'kept tail', timestamp: 5 });
    await runtime.compact();
    expect(f.complete).toHaveBeenCalledTimes(3);
    const input = JSON.stringify(f.complete.mock.calls[2]![1]);
    expect(input.split('Unique pass two checkpoint')).toHaveLength(2);
    expect(input).toContain('after reset');
    const [conversation, steering] = input.split('<runtime-steering>');
    expect(conversation).not.toContain('original evidence');
    expect(steering).toContain('<user-prompt-lineage>');
    expect(steering).toContain('original evidence');
    expect(steering).not.toContain('Asynchronous compaction completed');
    expect(input).not.toContain('Additional focus');
    expect(input).not.toContain('kept tail');
  });

  it('reconciles a busy background threshold summary before applying a ready checkpoint', async () => {
    const f = await fixture();
    const { runtime } = f.session;
    const threshold = deferred<void>();
    const stream = deferred<void>();
    f.controls.thresholdGate = threshold.promise;
    f.controls.tool = true;
    const tool = deferred<void>();
    f.controls.toolGate = tool.promise;
    await runtime.appendMessage({ role: 'user', content: 'prefix', timestamp: 1 });
    const ends: unknown[] = [];
    runtime.onEvent((event) => {
      if (event.type === 'compaction_end') ends.push(event);
    });
    const watch = await runtime.lane.watch(nativeContext);
    watch.start(async () => {});
    // Exceed the native background and keep-recent budgets without crossing the blocking threshold.
    const run = runtime.prompt('long context '.repeat(8000));
    try {
      await vi.waitFor(() => expect(f.streamSimple).toHaveBeenCalledTimes(1));
      f.controls.streamGate = stream.promise;
      tool.resolve();
      await vi.waitFor(() => expect(f.streamSimple).toHaveBeenCalledTimes(2));
      await vi.waitFor(async () => expect(await f.state()).toMatchObject({ data: { phase: 'checkpoint_ready' } }));
      threshold.resolve();
      await vi.waitFor(() => expect(watch.value.docs['pi.inbox']?.items).toHaveLength(1));
      expect(ends).toEqual([]);
    } finally {
      tool.resolve();
      threshold.resolve();
      stream.resolve();
      await watch.stop();
      await run;
    }
    const entries = await f.entries();
    const compacted = entries.filter((entry) => entry.type === 'compaction');
    expect(compacted).toMatchObject([{ summary: expect.stringContaining('BACKGROUND SUMMARY') }]);
    const entryId = compacted[0]!.id;
    await vi.waitFor(() => expect(ends).toMatchObject([{ status: 'completed', reason: 'threshold', entryId }]));
    const reset = { cycle: 2, pass: 1, phase: 'waiting', invalidAttempts: 0, nativeLastCompactionId: entryId };
    await vi.waitFor(async () => expect(await f.state()).toMatchObject({ data: reset }));
    const reconciled = await f.state();
    expect(entries.filter((entry) => entry.type === 'custom' && entry.customType === CHECKPOINT_MESSAGE_TYPE)).toEqual(
      [],
    );
    expect(f.logs).not.toHaveBeenCalledWith(['po_autocompact.checkpoint_failed']);
    expect(JSON.stringify(f.notices.mock.calls)).not.toContain("Couldn't shorten the conversation.");
    await f.close();
    await f.session.dispose();
    const resumed = await fixture(undefined, false, { resume: true });
    expect(await resumed.state()).toEqual(reconciled);
    expect(resumed.complete).not.toHaveBeenCalled();
    expect((await resumed.entries()).filter((entry) => entry.type === 'compaction')).toEqual(compacted);
  });

  it.each([false, true])(
    'arms idle compaction after live assistant promotion (coordinator: %s)',
    async (coordinator) => {
      config.mockReturnValue({ modes: { autocompact: { thresholds: { pass1: 0.8 } } } });
      const f = await fixture(undefined, false, { coordinator });
      if (coordinator) expect(f.execution.sessionContext?.provenance).toBe('coordinator');
      await f.session.runtime.prompt('already long before promotion');
      await vi.waitFor(async () => expect((await f.execution.session.activity()).isIdle).toBe(true));
      const checkpoint = { notes: 'follow up later' };
      await f.execution.session.appendCustomEntry('po.wake-checkpoint', checkpoint);
      const lifecycle = f.execution.session.lifecycle!;
      const scheduleIdle = lifecycle.scheduleIdle.bind(lifecycle);
      const schedule = vi.spyOn(lifecycle, 'scheduleIdle').mockImplementation((_delay, task) => scheduleIdle(10, task));
      // po-assistant-terminology: ignore - durable session marker API
      await expect(f.session.runtime.setAssistant({ bot: {}, expectedRevision: 0 })).resolves.toMatchObject({
        ok: true,
      });
      await vi.waitFor(async () =>
        expect(await f.session.runtime.getContextMessages()).toContainEqual(
          expect.objectContaining({ role: 'compactionSummary', summary }),
        ),
      );
      expect(schedule).toHaveBeenCalledTimes(1);
      expect(await f.execution.session.customSnapshot?.('po.wake-checkpoint')).toMatchObject({
        entry: { data: checkpoint },
      });
      expect(f.complete).toHaveBeenCalledTimes(1);
      expect(f.streamSimple).toHaveBeenCalledTimes(1);
    },
  );

  it('resets a resting assistant context without starting another agent turn', async () => {
    config.mockReturnValue({ modes: { autocompact: { thresholds: { pass1: 0.8 } } } });
    const f = await fixture();
    // po-assistant-terminology: ignore - po-core runtime API owned by another step
    await expect(f.session.runtime.setAssistant({ bot: {}, expectedRevision: 0 })).resolves.toMatchObject({ ok: true });
    const lifecycle = f.execution.session.lifecycle!;
    const scheduleIdle = lifecycle.scheduleIdle.bind(lifecycle);
    const schedule = vi.spyOn(lifecycle, 'scheduleIdle').mockImplementation((_delay, task) => scheduleIdle(10, task));
    await f.session.runtime.prompt('compact this assistant after it settles');
    await vi.waitFor(() => expect(schedule).toHaveBeenCalled());
    const [delay] = schedule.mock.calls.at(-1)!;
    expect(delay).toBeGreaterThanOrEqual(180_000);
    expect(delay).toBeLessThanOrEqual(195_000);
    await vi.waitFor(async () => {
      expect(await f.session.runtime.getContextMessages()).toContainEqual(
        expect.objectContaining({ role: 'compactionSummary', summary }),
      );
    });
    expect(f.complete).toHaveBeenCalledTimes(1);
    expect(f.streamSimple).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(await f.session.runtime.getContextMessages())).not.toContain(
      'compact this assistant after it settles',
    );
  });

  it('triggers one checkpoint, stages outside context, and passes the guarded summarizer canonical messages', async () => {
    const f = await fixture();
    await f.session.runtime.prompt('verified native threshold');
    await vi.waitFor(async () =>
      expect(
        (await f.entries()).filter((entry) => entry.type === 'custom' && entry.customType === CHECKPOINT_MESSAGE_TYPE),
      ).toHaveLength(1),
    );
    expect(f.complete).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(f.complete.mock.calls[0]![1])).toContain('verified native threshold');
    expect(JSON.stringify(await f.session.runtime.getContextMessages())).not.toContain(
      'Create Po autocompact checkpoint',
    );
    expect(f.turns).toEqual(expect.arrayContaining([expect.objectContaining({ toolResults: [] })]));
    await f.close();
    await f.session.dispose();
    expect(f.flush).not.toHaveBeenCalled();
    expect(f.logs).toHaveBeenCalledWith(['po_autocompact.checkpoint_started']);
    expect(JSON.stringify(f.logs.mock.calls)).not.toContain('verified native threshold');
  });
  it('commits a restored ready checkpoint, retaining an image tail through SQLite reopen', async () => {
    const retained = {
      role: 'user' as const,
      content: [{ type: 'image' as const, data: 'ORIGINAL_IMAGE_DATA', mimeType: 'image/png' }],
      timestamp: 2,
    };
    const f = await fixture(async (runtime) => {
      await runtime.appendMessage({ role: 'user', content: 'READY EVIDENCE', timestamp: 1 });
      const snapshot = await runtime.getContextMessages();
      const leafId = (await runtime.readEntries()).leafId!;
      await runtime.appendMessage(retained);
      await runtime.appendCustomEntry(STATE_CUSTOM_TYPE, {
        ...createInitialState(),
        pass: 2,
        checkpointQueue: [2],
        phase: 'checkpoint_ready',
        requestId: 'ready-native',
        snapshotLeafId: leafId,
        snapshotTokens: 40000,
        pendingCheckpoint: `<shouldCompact>true</shouldCompact>\n${summary}`,
        nativeSnapshot: snapshot,
      });
    });
    expect(f.logs).not.toHaveBeenCalledWith(['po_autocompact.checkpoint_failed']);
    await vi.waitFor(() => expect(f.streamSimple).toHaveBeenCalledTimes(1));
    await vi.waitFor(async () => expect((await f.session.runtime.readState()).isStreaming).toBe(false));
    expect(f.complete).not.toHaveBeenCalled();
    expect(
      (await f.entries()).filter(
        (entry) =>
          entry.type === 'message' &&
          entry.message.role === 'custom' &&
          entry.message.customType === CONTEXT_MESSAGE_TYPE,
      ),
    ).toHaveLength(1);
    expect(JSON.stringify(f.streamSimple.mock.calls[0]![1])).toContain('## Goal');
    expect(JSON.stringify(f.streamSimple.mock.calls[0]![1])).not.toContain('READY EVIDENCE');
    expect(await f.state()).toMatchObject({ data: { cycle: 2, baselinePending: false } });
    const canonical = await f.session.runtime.getContextMessages();
    expect(canonical[0]).toMatchObject({ role: 'compactionSummary', summary });
    expect(canonical[1]).toEqual(retained);
    const marker = (await f.entries()).find(
      (entry) =>
        entry.type === 'message' &&
        entry.message.role === 'custom' &&
        entry.message.customType === CONTEXT_MESSAGE_TYPE,
    );
    expect(marker).toMatchObject({ message: { details: { retainedMessages: [retained] } } });
    const branch = (await f.entries()) as unknown as Parameters<typeof projectContextMessages>[1];
    f.controls.input = 10;
    const prefix = JSON.stringify(f.streamSimple.mock.calls[0]![1].messages.slice(0, 3));
    expect(prefix).toContain('<summary>');
    expect(prefix).toContain('ORIGINAL_IMAGE_DATA');
    for (let turn = 1; turn <= 3; turn++) {
      await f.session.runtime.prompt(`after ${turn}`);
      expect(JSON.stringify(f.streamSimple.mock.calls[turn]![1].messages.slice(0, 3))).toBe(prefix);
    }
    const resumed = await f.reopen();
    const messages = (await resumed.runtime.getContextMessages()) as unknown as Parameters<
      typeof projectContextMessages
    >[0];
    expect(messages.slice(0, 2)).toEqual(canonical.slice(0, 2));
    const projection = projectContextMessages(messages, branch);
    expect(projection.marker).toBeDefined();
    expect(projection.messages).toBe(messages);
  });
  it.each([
    [false, false],
    [false, true],
    [true, false],
    [true, true],
  ])(
    'recovers the committed marker after SQLite reopen (runtime evidence=%s, legacy snapshot=%s)',
    async (runtimeCommitted, legacySnapshot) => {
      const f = await fixture(async (runtime) => {
        await runtime.appendMessage({ role: 'user', content: 'INTERRUPTED EVIDENCE', timestamp: 1 });
        const snapshot = await runtime.getContextMessages();
        const leafId = (await runtime.readEntries()).leafId!;
        await runtime.appendCustomEntry(STATE_CUSTOM_TYPE, {
          ...createInitialState(),
          pass: 2,
          checkpointQueue: [2],
          phase: 'checkpoint_ready',
          requestId: 'interrupted-native',
          snapshotLeafId: leafId,
          snapshotTokens: 40000,
          pendingCheckpoint: `<shouldCompact>true</shouldCompact>\n${summary}`,
          ...(legacySnapshot ? { nativeSnapshot: snapshot } : {}),
        });
        await runtime.appendMessage({
          role: 'custom',
          customType: CONTEXT_MESSAGE_TYPE,
          content: summary,
          display: false,
          timestamp: 2,
          details: {
            readFiles: ['read.ts'],
            modifiedFiles: ['write.ts'],
            retainedMessages: [],
            poAutocompact: {
              version: STATE_VERSION,
              cycle: 1,
              pass: 2,
              requestId: 'interrupted-native',
              snapshotLeafId: leafId,
              tokensBefore: 40000,
            },
          },
        });
        if (runtimeCommitted)
          await runtime.appendMessage({
            role: 'custom',
            customType: RUNTIME_STATE_MESSAGE_TYPE,
            content: 'ORIGINAL COMMITTED CONTRIBUTION',
            display: false,
            timestamp: 3,
            details: {
              version: 2,
              contributions: [{ source: 'fixture', id: 'state', text: 'ORIGINAL COMMITTED CONTRIBUTION' }],
              contributionErrors: [],
            },
          });
      }, true);
      expect(f.complete).not.toHaveBeenCalled();
      expect(f.streamSimple).not.toHaveBeenCalled();
      expect(await f.state()).toMatchObject({
        data: {
          cycle: 2,
          pass: 1,
          phase: 'waiting',
          baselinePending: true,
          invalidAttempts: 0,
          readFiles: ['read.ts'],
          modifiedFiles: ['write.ts'],
        },
      });
      expect(JSON.stringify(await f.session.runtime.getContextMessages())).toContain('## Goal');
      await f.session.runtime.prompt('first post-recovery turn');
      expect(f.streamSimple).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(f.streamSimple.mock.calls[0]![1])).toContain('## Goal');
      expect(JSON.stringify(f.streamSimple.mock.calls[0]![1])).not.toContain('INTERRUPTED EVIDENCE');
      expect(JSON.stringify(f.streamSimple.mock.calls[0]![1]).includes('ORIGINAL COMMITTED CONTRIBUTION')).toBe(
        runtimeCommitted,
      );
      expect(
        (await f.entries()).filter(
          (entry) =>
            entry.type === 'message' &&
            entry.message.role === 'custom' &&
            entry.message.customType === RUNTIME_STATE_MESSAGE_TYPE,
        ),
      ).toHaveLength(runtimeCommitted ? 1 : 0);
      expect(f.complete).not.toHaveBeenCalled();
      expect(await f.state()).toMatchObject({ data: { cycle: 2, baselinePending: false, invalidAttempts: 0 } });
      expect(
        (await f.entries()).filter(
          (entry) =>
            entry.type === 'message' &&
            entry.message.role === 'custom' &&
            entry.message.customType === CONTEXT_MESSAGE_TYPE,
        ),
      ).toHaveLength(1);
      expect(f.logs).not.toHaveBeenCalledWith(['po_autocompact.checkpoint_failed']);
    },
  );
  it('recovers a staged pass after SQLite reopen without duplicating its artifact', async () => {
    const f = await fixture(async (runtime) => {
      await runtime.appendMessage({ role: 'user', content: 'staged evidence', timestamp: 1 });
      const snapshot = await runtime.getContextMessages();
      const leafId = (await runtime.readEntries()).leafId!;
      await runtime.appendCustomEntry(STATE_CUSTOM_TYPE, {
        ...createInitialState(),
        checkpointQueue: [1],
        phase: 'checkpoint_ready',
        requestId: 'interrupted-stage',
        snapshotLeafId: leafId,
        snapshotTokens: 40000,
        pendingCheckpoint: summary,
        nativeSnapshot: snapshot,
      });
      await runtime.appendCustomEntry(CHECKPOINT_MESSAGE_TYPE, {
        version: STATE_VERSION,
        cycle: 1,
        pass: 1,
        requestId: 'interrupted-stage',
        summary,
      });
    }, true);
    expect(await f.state()).toMatchObject({ data: { cycle: 1, pass: 2, phase: 'waiting', invalidAttempts: 0 } });
    await f.session.runtime.prompt('post-staged-recovery');
    expect(f.complete).not.toHaveBeenCalled();
    expect(f.streamSimple).toHaveBeenCalledTimes(1);
    expect(
      (await f.entries()).filter((entry) => entry.type === 'custom' && entry.customType === CHECKPOINT_MESSAGE_TYPE),
    ).toHaveLength(1);
    expect(f.logs).not.toHaveBeenCalledWith(['po_autocompact.checkpoint_failed']);
  });
  it.each(['unmatched', 'malformed'] as const)('does not recover a %s marker as the saved request', async (kind) => {
    const f = await fixture(async (runtime) => {
      await runtime.appendMessage({ role: 'user', content: 'unchanged evidence', timestamp: 1 });
      const snapshot = await runtime.getContextMessages();
      const leafId = (await runtime.readEntries()).leafId!;
      await runtime.appendCustomEntry(STATE_CUSTOM_TYPE, {
        ...createInitialState(),
        pass: 2,
        checkpointQueue: [2],
        phase: 'checkpoint_ready',
        requestId: 'expected',
        snapshotLeafId: leafId,
        snapshotTokens: 40000,
        pendingCheckpoint: `<shouldCompact>true</shouldCompact>\n${summary}`,
        nativeSnapshot: kind === 'malformed' ? undefined : snapshot,
      });
      await runtime.appendMessage({
        role: 'custom',
        customType: CONTEXT_MESSAGE_TYPE,
        content: summary,
        display: false,
        timestamp: 2,
        details: {
          readFiles: kind === 'malformed' ? 42 : [],
          modifiedFiles: [],
          retainedMessages: [],
          poAutocompact: {
            version: STATE_VERSION,
            cycle: 1,
            pass: 2,
            requestId: kind === 'unmatched' ? 'different' : 'expected',
            snapshotLeafId: leafId,
            tokensBefore: 40000,
          },
        },
      });
    }, true);
    await vi.waitFor(async () =>
      expect(await f.state()).toMatchObject({
        data: { cycle: 1, pass: 2, phase: 'waiting', invalidAttempts: kind === 'malformed' ? 0 : 1 },
      }),
    );
    expect(f.complete).not.toHaveBeenCalled();
    expect(f.streamSimple).not.toHaveBeenCalled();
    expect(
      (await f.entries()).filter(
        (entry) =>
          entry.type === 'message' &&
          entry.message.role === 'custom' &&
          entry.message.customType === CONTEXT_MESSAGE_TYPE,
      ),
    ).toHaveLength(1);
  });
  it('keeps real successor streaming and native compaction busy', async () => {
    config.mockReturnValue({ modes: { autocompact: { enabled: false } } });
    const f = await fixture();
    const stream = deferred<void>();
    f.controls.streamGate = stream.promise;
    const run = f.session.runtime.prompt('real active successor');
    await vi.waitFor(async () => expect((await f.session.runtime.readState()).isStreaming).toBe(true));
    expect(await f.execution.session.activity()).toMatchObject({ isIdle: false });
    stream.resolve();
    await run;
    f.controls.streamGate = undefined;
    const compact = deferred<void>();
    f.controls.compactGate = compact.promise;
    const operation = f.session.runtime.compact();
    await vi.waitFor(async () => expect((await f.session.runtime.readState()).isCompacting).toBe(true));
    expect(await f.execution.session.activity()).toMatchObject({ isIdle: false });
    compact.resolve();
    await operation;
  });
  it('applies a busy ready summary at actual tool-result turn_end without admitting a duplicate run', async () => {
    const f = await fixture(async (runtime) => {
      await runtime.appendCustomEntry(STATE_CUSTOM_TYPE, { ...createInitialState(), pass: 2, checkpointQueue: [2] });
    });
    const summaryCall = deferred<AssistantMessage>();
    f.complete.mockImplementationOnce(() => summaryCall.promise);
    await f.session.runtime.prompt('earlier checkpoint evidence');
    await vi.waitFor(() => expect(f.complete).toHaveBeenCalledTimes(1));
    const tool = deferred<void>();
    f.controls.tool = true;
    f.controls.toolGate = tool.promise;
    const run = f.session.runtime.prompt('continue using tool');
    await vi.waitFor(() => expect(f.streamSimple).toHaveBeenCalledTimes(2));
    summaryCall.resolve({
      role: 'assistant',
      content: [{ type: 'text', text: `<shouldCompact>true</shouldCompact>\n${summary}` }],
      api: 'test',
      provider: 'fixture',
      model: 'native',
      timestamp: 3,
      stopReason: 'stop',
      usage: {
        input: 1,
        output: 1,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    });
    await vi.waitFor(async () => expect(await f.state()).toMatchObject({ data: { phase: 'checkpoint_ready' } }));
    expect(
      (await f.entries()).some(
        (entry) =>
          entry.type === 'message' &&
          entry.message.role === 'custom' &&
          entry.message.customType === CONTEXT_MESSAGE_TYPE,
      ),
    ).toBe(false);
    const precedingWrite = await f.session.runtime.lane.submit(
      {
        type: 'write',
        entry: {
          kind: 'fixture.passive',
          model: [{ role: 'user', content: 'preceding passive receipt', timestamp: 4 }],
        },
      },
      nativeContext,
    );
    expect((await precedingWrite.status(nativeContext)).status).toBe('queued');
    tool.resolve();
    await Promise.all([run, precedingWrite.wait(nativeContext)]);
    expect(f.streamSimple).toHaveBeenCalledTimes(3);
    expect(f.turns).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          toolResults: [
            expect.objectContaining({
              role: 'toolResult',
              toolCallId: 'actual-tool-call',
              toolName: 'fixture',
              details: { verified: true },
            }),
          ],
        }),
      ]),
    );
    const request = JSON.stringify(f.streamSimple.mock.calls[2]![1]);
    expect(request).toContain('## Goal');
    expect(request).toContain('verified tool result');
    expect(request).not.toContain('earlier checkpoint evidence');
    expect(request).toContain('preceding passive receipt');
    expect(f.turns.filter((turn) => Array.isArray(turn.toolResults) && turn.toolResults.length > 0)).toHaveLength(1);
    const markers = (await f.entries()).filter(
      (entry) =>
        entry.type === 'message' &&
        entry.message.role === 'custom' &&
        entry.message.customType === CONTEXT_MESSAGE_TYPE,
    );
    expect(markers).toHaveLength(1);
    // The marker heads native context and carries its retained tail, so native compaction summarizes it exactly once.
    const view = await f.session.runtime.lane.context(nativeContext);
    expect(String(view.head?.id)).toBe(markers[0]!.id);
    const native = JSON.stringify(view.messages);
    expect(native).not.toContain('earlier checkpoint evidence');
    expect(native.split('continue using tool')).toHaveLength(2);
    expect(request.split('continue using tool')).toHaveLength(2);
    expect(JSON.stringify(await f.session.runtime.getContextMessages()).split('continue using tool')).toHaveLength(2);
  });
  it('projects a legacy committed marker after resume and preserves canonical native edits', async () => {
    config.mockReturnValue({ modes: { autocompact: { enabled: false } } });
    const f = await fixture(async (runtime) => {
      await runtime.appendMessage({ role: 'user', content: 'OLD PREFIX', timestamp: 1 });
      await runtime.appendMessage({
        role: 'custom',
        customType: CONTEXT_MESSAGE_TYPE,
        content: summary,
        display: false,
        timestamp: 2,
        details: {
          readFiles: [],
          modifiedFiles: [],
          retainedMessages: [{ role: 'user', content: 'LEGACY TAIL', timestamp: 1 }],
          poAutocompact: {
            version: 2,
            cycle: 1,
            pass: 2,
            requestId: 'legacy-resume',
            snapshotLeafId: 'old',
            tokensBefore: 100,
          },
        },
      });
    });
    await f.session.runtime.prompt('continue legacy');
    const request = JSON.stringify(f.streamSimple.mock.calls[0]![1]);
    expect(request).toContain('LEGACY TAIL');
    expect(request).not.toContain('OLD PREFIX');
    expect(f.complete).not.toHaveBeenCalled();
    const edited = await f.session.runtime.appendMessage({ role: 'user', content: 'REPLACE ME', timestamp: 3 });
    await (
      await f.session.runtime.lane.submit(
        {
          type: 'write',
          entry: {
            kind: 'fixture.edit',
            edits: [
              {
                target: (await f.session.runtime.lane.context(nativeContext)).entries.find(
                  (entry) => String(entry.id) === edited,
                )!.id,
                action: 'replace',
                messages: [{ role: 'user', content: 'EDITED CANONICAL', timestamp: 4 }],
              },
            ],
          },
        },
        nativeContext,
      )
    ).wait(nativeContext);
    await f.session.runtime.prompt('after edit');
    const next = JSON.stringify(f.streamSimple.mock.calls.at(-1)![1]);
    expect(next).toContain('EDITED CANONICAL');
    expect(next).not.toContain('REPLACE ME');
  });
  it('resets only after matching actual native compaction and exposes navigation-start suspension', async () => {
    config.mockReturnValue({ modes: { autocompact: { enabled: false } } });
    const f = await fixture();
    await f.session.runtime.prompt('one');
    const target = (await f.session.runtime.readEntries()).leafId!;
    await f.session.runtime.compact();
    await vi.waitFor(async () => expect(await f.state()).toMatchObject({ data: { cycle: 2, baselinePending: true } }));
    expect(JSON.stringify(await f.session.runtime.getContextMessages())).toContain('NATIVE SUMMARY');
    await f.session.runtime.navigateTree(target);
    expect(f.trees.map((event) => event.status)).toEqual(['started', 'completed']);
    expect(f.complete).not.toHaveBeenCalled();
  });
  it('rejects edited checkpoint evidence without a fabricated retained tail and ignores a delayed summary after navigation', async () => {
    const pending = deferred<AssistantMessage>();
    const f = await fixture(async (runtime) => {
      await runtime.appendCustomEntry(STATE_CUSTOM_TYPE, { ...createInitialState(), pass: 2, checkpointQueue: [2] });
    });
    f.complete.mockRejectedValue(new Error('retry denied'));
    f.complete.mockImplementationOnce(() => pending.promise);
    await f.session.runtime.prompt('snapshot evidence');
    await vi.waitFor(() => expect(f.complete).toHaveBeenCalledTimes(1));
    const source = (await f.entries()).find((entry) => entry.type === 'message' && entry.message.role === 'user')!;
    await (
      await f.session.runtime.lane.submit(
        {
          type: 'write',
          entry: {
            kind: 'fixture.edit',
            edits: [
              {
                target: (await f.session.runtime.lane.context(nativeContext)).entries.find(
                  (entry) => String(entry.id) === source.id,
                )!.id,
                action: 'replace',
                messages: [{ role: 'user', content: 'EDITED', timestamp: 4 }],
              },
            ],
          },
        },
        nativeContext,
      )
    ).wait(nativeContext);
    pending.resolve({
      role: 'assistant',
      content: [{ type: 'text', text: `<shouldCompact>true</shouldCompact>\n${summary}` }],
      api: 'test',
      provider: 'fixture',
      model: 'native',
      timestamp: Date.now(),
      stopReason: 'stop',
      usage: {
        input: 1,
        output: 1,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    });
    await vi.waitFor(async () =>
      expect(await f.entries()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: 'custom',
            customType: STATE_CUSTOM_TYPE,
            data: expect.objectContaining({ phase: 'waiting', invalidAttempts: 1, checkpointQueue: [2] }),
          }),
        ]),
      ),
    );
    expect(
      (await f.entries()).some(
        (entry) =>
          entry.type === 'message' &&
          entry.message.role === 'custom' &&
          entry.message.customType === CONTEXT_MESSAGE_TYPE,
      ),
    ).toBe(false);
    config.mockReturnValue({ modes: { autocompact: { enabled: false } } });
    await f.session.runtime.navigateTree(null);
    expect(f.trees.map((event) => event.status)).toEqual(['started', 'completed']);
    expect(JSON.stringify(await f.session.runtime.getContextMessages())).not.toContain('snapshot evidence');
  });
});
