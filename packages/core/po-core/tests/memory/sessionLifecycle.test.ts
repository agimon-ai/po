import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StatementSync } from 'node:sqlite';
import { setImmediate as yieldTurn } from 'node:timers/promises';

import { createHistoryOwnership } from '@agimon-ai/po-host-node';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { createAssistantMessageEventStream, type Api, type AssistantMessage, type Model } from '@earendil-works/pi-ai';
import {
  ModelRuntime,
  createExtensionRuntime,
  initTheme,
  SettingsManager,
  type Extension,
} from '@earendil-works/pi-coding-agent';
import { afterEach, expect, it, vi } from 'vitest';

import { PO_CHILD_SESSION_CONTRACT, type PoChildSessionHandle } from '../../src/exports/childSession';
import { PO_ASYNC_CONTEXT_CONTRACT } from '../../src/schemas/hostServiceContracts';
import type { PiExtensionHost, HeadlessPiExtensionsInput } from '../../src/schemas/piExtensionSupport';
import { createDirectHarnessRuntime } from '../../src/server/directHarnessRuntime';
import { bindGenerationContext } from '../../src/server/generationGate';
import { createHeadlessHub } from '../../src/server/headlessHub';
import { PoServerScope } from '../../src/server/serverScope';
import { readContextDetail, writeContextDetail } from '../../src/services/contextDetailStore';
import { createNativeToolFactories } from '../../src/services/nativeChildTools';
import { runCleanups } from '../../src/services/pluginLifecycle';
import { createHeadlessChildSessionService } from '../../src/systems/child/adapters/headlessChildSessionService';
import { createHeadlessSessionManager } from '../../src/systems/main/adapters/headlessSessionManager';
import { scopePlugin } from '../support/effectPlugin';

const model: Model<Api> = {
  id: 'lifecycle-model',
  name: 'Lifecycle scripted model',
  provider: 'test-provider',
  api: 'test-api',
  baseUrl: 'http://localhost',
  reasoning: false,
  input: ['text'],
  contextWindow: 65_536,
  maxTokens: 128,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

function reply(): AssistantMessage {
  return {
    role: 'assistant',
    api: model.api,
    provider: model.provider,
    model: model.id,
    timestamp: 1,
    stopReason: 'stop',
    content: [{ type: 'text', text: 'completed' }],
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
}

interface Target {
  label: string;
  ref: WeakRef<object>;
}

async function collect(targets: readonly Target[]): Promise<void> {
  expect(typeof globalThis.gc, 'test-memory requires --expose-gc').toBe('function');
  let retained: string[] = [];
  for (let attempt = 0; attempt < 40; attempt += 1) {
    // Dereferencing protects a target until the end of the job. Yield before GC,
    // not merely after it, so the previous attempt cannot keep it alive.
    await yieldTurn();
    globalThis.gc!();
    await yieldTurn();
    retained = targets.filter(({ ref }) => ref.deref() !== undefined).map(({ label }) => label);
    if (retained.length === 0) return;
  }
  expect(retained, 'closed lifecycle objects are still strongly reachable').toEqual([]);
}

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  try {
    await runCleanups(cleanup.splice(0).reverse(), 'Lifecycle test cleanup failed');
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  }
});

it('retention: a held disposed scope releases deferred packages and owner callbacks even on failure', async () => {
  async function close(fail: boolean) {
    const scope = await PoServerScope.open('session');
    const view = scope.service();
    const candidate = {
      declaration: {
        packageName: 'later',
        entry: './server.ts',
        module: './later.mjs',
        scopes: ['session' as const],
        owners: [{ preset: 'coding', layer: 'tools' }],
        required: false,
      },
      plugin: scopePlugin('later'),
      initiallyEligible: false,
    };
    const options = { onNotice: (_message: string) => undefined };
    await scope.install([candidate], options);
    if (fail)
      view.own(() => {
        throw new Error('owner failed');
      });
    const closing = scope.dispose();
    expect(scope.dispose()).toBe(closing);
    if (fail) await expect(closing).rejects.toBeInstanceOf(AggregateError);
    else await closing;
    return {
      scope,
      targets: Object.entries({ candidate, options, notice: options.onNotice, view }).map(([label, value]) => ({
        label,
        ref: new WeakRef(value),
      })),
    };
  }
  for (const fail of [false, true]) {
    const { scope, targets } = await close(fail);
    await collect(targets);
    expect(scope.installDeferred({ preset: 'coding', activeLayers: ['tools'] })).toBeUndefined();
  }
});

it('retention: oversized native reads never allocate file-sized buffers', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-native-retention-'));
  cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const target = path.join(root, 'large.txt');
  fs.closeSync(fs.openSync(target, 'w'));
  fs.truncateSync(target, 128 * 1024 * 1024);
  const env = createNodePlatform().env(root);
  const open = env.openBinaryReader.bind(env);
  const read = vi.fn();
  vi.spyOn(env, 'openBinaryReader').mockImplementation(async (...args) => {
    const result = await open(...args);
    if (!result.ok) return result;
    const reader = result.value;
    read.mockImplementation(reader.read.bind(reader));
    return { ok: true, value: { ...reader, info: reader.info.bind(reader), close: reader.close.bind(reader), read } };
  });
  const tool = createNativeToolFactories({ fs: env }).read(root);
  for (let attempt = 0; attempt < 20; attempt++)
    await expect(tool.execute('read', { path: target })).rejects.toThrow('read limit');
  expect(read).not.toHaveBeenCalled();
});

async function harness(failClose = false) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-lifecycle-'));
  cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const agentDir = path.join(root, 'agent');
  fs.mkdirSync(agentDir);
  vi.stubEnv('PI_CODING_AGENT_DIR', agentDir);
  const environment = { PI_CODING_AGENT_DIR: agentDir };
  let active = 0;
  let peak = 0;
  let completed = 0;
  let cycleStartCompleted = 0;
  let memoryAtPeakConcurrency = process.memoryUsage();
  let observedMaxHeap = memoryAtPeakConcurrency.heapUsed;
  let observedMaxRss = memoryAtPeakConcurrency.rss;
  const streamSimple: ModelRuntime['streamSimple'] = () => {
    const stream = createAssistantMessageEventStream();
    active += 1;
    const memory = process.memoryUsage();
    observedMaxHeap = Math.max(observedMaxHeap, memory.heapUsed);
    observedMaxRss = Math.max(observedMaxRss, memory.rss);
    if (active > peak) {
      peak = active;
      memoryAtPeakConcurrency = memory;
    }
    setImmediate(() => {
      active -= 1;
      completed += 1;
      stream.push({ type: 'done', reason: 'stop', message: reply() });
      stream.end();
    });
    return stream;
  };
  vi.spyOn(ModelRuntime, 'create').mockResolvedValue({
    getAuth: vi.fn(),
    getModel: (provider: string, id: string) => (provider === model.provider && id === model.id ? model : undefined),
    getModels: () => [model],
    getAvailable: async () => [model],
    getAvailableSnapshot: () => [model],
    hasConfiguredAuth: (provider: string) => provider === model.provider,
    complete: vi.fn(),
    streamSimple,
    // A mock call log would retain each host through its OAuth callbacks.
    registerProvider: () => undefined,
  } as unknown as ModelRuntime);
  const platform = createNodePlatform({
    sessionsRoot: path.join(root, 'sessions'),
    historyOwnership: createHistoryOwnership(),
  });
  bindGenerationContext(platform.asyncContext);
  const hostScope = await PoServerScope.open('host');
  cleanup.push(() => hostScope.dispose());
  await hostScope.bind(PO_ASYNC_CONTEXT_CONTRACT, platform.asyncContext);
  const manager = createHeadlessSessionManager();
  const pendingScopes = new Map<string, PoServerScope>();
  const createSession = manager.create;
  const closeSession = manager.closeSession;
  manager.create = async (options) => {
    const host = await createSession(options);
    const scope = pendingScopes.get(options.sessionId);
    if (scope !== undefined) {
      pendingScopes.delete(options.sessionId);
      try {
        await host.preparePackages(scope);
        await host.activatePackages([]);
      } catch (error) {
        await closeSession(options.sessionId);
        throw error;
      }
    }
    return host;
  };
  if (failClose)
    manager.closeSession = async (id) => {
      const host = manager.get(id);
      await closeSession(id);
      if (id.endsWith('-0')) throw new Error('injected shutdown failure after disposal', { cause: host });
    };
  const hub = createHeadlessHub({ platform, manager, readGitStatus: async () => undefined });
  cleanup.push(() => hub.close());
  return {
    root,
    environment,
    platform,
    hostScope,
    manager,
    hub,
    openSession: async (scope: PoServerScope, options: Parameters<typeof hub.create>[0]) => {
      pendingScopes.set(options.sessionId, scope);
      try {
        return await hub.create(options);
      } finally {
        pendingScopes.delete(options.sessionId);
      }
    },
    beginCycle: () => {
      expect(active).toBe(0);
      cycleStartCompleted = completed;
      peak = 0;
      memoryAtPeakConcurrency = process.memoryUsage();
      observedMaxHeap = memoryAtPeakConcurrency.heapUsed;
      observedMaxRss = memoryAtPeakConcurrency.rss;
    },
    stats: () => ({
      completed,
      completedThisCycle: completed - cycleStartCompleted,
      peakConcurrentModelCalls: peak,
      memoryAtPeakConcurrency,
      observedMaxHeapAtModelStart: observedMaxHeap,
      observedMaxRssAtModelStart: observedMaxRss,
    }),
  };
}

async function cycle(
  current: Awaited<ReturnType<typeof harness>>,
  parents: number,
  children: number,
  cycleId: number,
  failClose = false,
) {
  const targets: Target[] = [];
  const scopes = new Map<string, PoServerScope>();
  const sessionIds: string[] = [];
  const handles: PoChildSessionHandle[] = [];
  current.beginCycle();
  try {
    for (let index = 0; index < parents; index += 1) {
      // Reuse parent IDs on the next same-size round to reopen their SQLite histories.
      const id = `lifecycle-${parents}-${index}`;
      const scope = await PoServerScope.open('session', current.hostScope);
      scopes.set(id, scope);
      const { host } = await current.openSession(scope, {
        platform: current.platform,
        cwd: current.root,
        repoRoot: current.root,
        sessionId: id,
        sessionName: id,
        environment: current.environment,
        candidates: [],
        modelSettings: { default: `${model.provider}/${model.id}` },
        mcpPlugins: [],
        piExtensions: false,
        selection: { preset: 'test', activeLayers: [], domains: [], state: { mode: [] } },
      });
      sessionIds.push(id);
      targets.push(
        { label: `${id}:host`, ref: new WeakRef(host) },
        { label: `${id}:runtime`, ref: new WeakRef(host.runtime) },
      );
      expect(writeContextDetail(createNodePlatform(), id, 1, [], current.environment)).toBe(true);
    }
    const afterParentSetup = process.memoryUsage();
    const allHandles = await Promise.all(
      sessionIds.flatMap((id) => {
        const service = scopes.get(id)!.resolve(PO_CHILD_SESSION_CONTRACT)!;
        return Array.from({ length: children }, (_, index) =>
          service.start({
            runId: `${id}-cycle-${cycleId}-child-${index}`,
            parentSessionId: id,
            scope: { rootSessionId: id, scopeKey: 'lifecycle' },
            source: { kind: 'fresh' },
            agent: 'scripted',
            task: 'return completed',
            cwd: current.root,
            tools: [],
            environment: current.environment,
          }),
        );
      }),
    );
    handles.push(...allHandles);
    await vi.waitFor(
      () => expect(handles.map((handle) => handle.state())).toEqual(Array(parents * children).fill('completed')),
      { timeout: 120_000 },
    );
    for (const handle of handles) targets.push({ label: 'child', ref: new WeakRef(handle) });
    for (const id of sessionIds) {
      const service = scopes.get(id)!.resolve(PO_CHILD_SESSION_CONTRACT)!;
      expect(service.markReported).toBeTypeOf('function');
      for (let index = 0; index < children; index += 1) {
        await service.markReported!(`${id}-cycle-${cycleId}-child-${index}`);
      }
    }
    return { targets, afterParentSetup, metrics: current.stats() };
  } finally {
    handles.length = 0;
    try {
      const results = await Promise.allSettled(sessionIds.map((id) => current.hub.closeSession(id)));
      expect(results.filter((result) => result.status === 'rejected')).toHaveLength(failClose ? 1 : 0);
      for (const id of sessionIds) {
        expect(current.hub.sessionService.isLive(id)).toBe(false);
        expect(current.manager.get(id)).toBeUndefined();
        expect(readContextDetail(createNodePlatform(), id, current.environment)).toBeUndefined();
      }
      expect(current.manager.sessions()).toHaveLength(0);
      expect(current.hub.snapshot()).toHaveLength(0);
    } finally {
      const owned = [...scopes.values()];
      scopes.clear();
      await runCleanups(
        owned.map((scope) => () => scope.dispose()),
        'Lifecycle scope cleanup failed',
      );
    }
  }
}

it('retention: closed sessions and child lanes are collectible while the hub stays alive', async () => {
  const current = await harness(true);
  const control = { deliberatelyRetained: true };
  const retained = new WeakRef(control);
  for (let round = 0; round < 2; round += 1) {
    const { targets } = await cycle(current, 4, 2, round, true);
    await collect(targets);
    expect(retained.deref()).toBe(control);
    const failed = current.hub.lifecycle.snapshot('lifecycle-4-0');
    expect(failed?.reason).toBe('stop_failed');
    // Ordinary record removal cannot clear a shutdown fence. Only this fixture knows
    // disposal completed before its synthetic error, so retire that exact attempt.
    current.hub.notifySessionRemoved('lifecycle-4-0');
    expect(current.hub.lifecycle.snapshot('lifecycle-4-0')).toBe(failed);
    current.hub.lifecycle.transition('lifecycle-4-0', failed!.attemptId, 'removed');
    expect(current.hub.lifecycle.list()).toEqual([]);
  }
});

it('retention: an idle release frees the live session, keeps it dormant and revives with history', async () => {
  const current = await harness();
  const id = 'release-lifecycle';
  const open = async () => {
    const scope = await PoServerScope.open('session', current.hostScope);
    const { host } = await current.openSession(scope, {
      platform: current.platform,
      cwd: current.root,
      repoRoot: current.root,
      sessionId: id,
      sessionName: id,
      environment: current.environment,
      candidates: [],
      modelSettings: { default: `${model.provider}/${model.id}` },
      mcpPlugins: [],
      piExtensions: false,
      selection: { preset: 'test', activeLayers: [], domains: [], state: { mode: [] } },
    });
    return { host, scope };
  };
  const release = async (): Promise<Target[]> => {
    const { host, scope } = await open();
    await host.runtime.prompt('complete');
    const targets = [
      { label: 'released host', ref: new WeakRef(host) },
      { label: 'released runtime', ref: new WeakRef(host.runtime) },
    ];
    expect(await current.hub.dehydrateIfIdle!(id)).toBe(true);
    expect(current.manager.get(id)).toBeUndefined();
    expect(current.hub.lifecycle.snapshot(id)?.state).toBe('dormant');
    await scope.dispose();
    return targets;
  };
  // The first release warms module and SQLite caches; the second must return heap to that baseline.
  await collect(await release());
  const baseline = process.memoryUsage().heapUsed;
  await collect(await release());
  expect(process.memoryUsage().heapUsed).toBeLessThan(baseline * 1.1);
  const revived = await open();
  cleanup.push(() => revived.scope.dispose());
  expect((await revived.host.runtime.readState()).messageCount).toBeGreaterThanOrEqual(2);
  await current.hub.closeSession(id);
});

it('scale: 100 SQLite sessions and 1,000 scripted child lanes survive close/reopen', async () => {
  const current = await harness();
  await collect([]);
  const baseline = process.memoryUsage();
  const started = performance.now();
  const measurements = [];
  for (const [round, parents] of [10, 100, 100].entries()) {
    const began = performance.now();
    const { targets, afterParentSetup, metrics } = await cycle(current, parents, 10, round);
    await collect(targets);
    measurements.push({
      parents,
      children: parents * 10,
      durationMs: performance.now() - began,
      afterParentSetup,
      afterClose: process.memoryUsage(),
      ...metrics,
    });
  }
  // This is a core-provider lifecycle exercise, not Team tool dispatch or live LLM load.
  const report = JSON.stringify(
    {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      baseline,
      durationMs: performance.now() - started,
      measurements,
    },
    null,
    2,
  );
  console.info(report);
  const output = process.env.PO_MEMORY_SCALE_REPORT;
  if (output) fs.writeFileSync(output, report, { flag: 'wx', mode: 0o600 });
  expect(current.stats().completed).toBe(2100);
});

it('retention: cold stats read write-time snapshots without scanning entry pages', async () => {
  const current = await harness();
  const models = await ModelRuntime.create();
  const writer = await createDirectHarnessRuntime({
    cwd: current.root,
    platform: current.platform,
    model,
    models,
    compaction: { enabled: false },
  });
  const sessionId = writer.sessionId;
  try {
    await writer.appendMessage({
      role: 'toolResult',
      toolCallId: 'large',
      toolName: 'fixture',
      content: [{ type: 'text', text: 'payload'.repeat(1024 * 1024) }],
      timestamp: 1,
      isError: false,
    });
  } finally {
    await writer.dispose();
  }
  const runtime = await createDirectHarnessRuntime({
    cwd: current.root,
    platform: current.platform,
    sessionId,
    model,
    models,
    compaction: { enabled: false },
  });
  try {
    let scans = 0;
    runtime.lane.entries = async () => {
      scans++;
      throw new Error('cold stats must not scan durable entry pages');
    };
    const [state, stats] = await Promise.all([runtime.readState(), runtime.getSessionStats()]);
    expect(scans).toBe(0);
    expect(state.messageCount).toBe(1);
    expect(stats.messageCount).toBe(1);
    expect(stats.toolResults).toBe(1);
  } finally {
    await runtime.dispose();
  }
});

// Run with vitest.memory.config.ts -t long-resume. Load optional layers only for this
// workspace benchmark: the core package does not depend on its consumers.
async function resumeLayers() {
  const load = (relative: string) => import(/* @vite-ignore */ new URL(relative, import.meta.url).href);
  const { createPiExtensionHost } = await load(
    '../../../../foundations/po-pi-extension/src/services/piExtensionHost/index.ts',
  );
  const { TaskStore } = await load('../../../../../layers/agent/po-task/src/exports/storeTaskStore.ts');
  const { applyTaskMutation } = await load('../../../../../layers/agent/po-task/src/exports/storeReducer.ts');
  initTheme(undefined, false);
  return { createPiExtensionHost, TaskStore, applyTaskMutation };
}

// Measure returned SQLite rows (including transactional reads) without retaining
// arguments or results in spy call logs. Bytes count text and blob payloads.
function resumeMeter() {
  const proto = StatementSync.prototype;
  const { all, get } = proto;
  let rows = 0,
    bytes = 0,
    reads = 0,
    heap = 0,
    rss = 0;
  const sample = () => {
    const usage = process.memoryUsage();
    heap = Math.max(heap, usage.heapUsed);
    rss = Math.max(rss, usage.rss);
  };
  const record = (row: Record<string, unknown>) => {
    rows++;
    for (const value of Object.values(row)) {
      if (typeof value === 'string') bytes += Buffer.byteLength(value);
      else if (value instanceof Uint8Array) bytes += value.byteLength;
    }
  };
  proto.all = function (this: StatementSync, ...args: Parameters<typeof all>) {
    const page = all.apply(this, args);
    reads++;
    for (const row of page) record(row);
    if (page.length > 10 || reads % 64 === 0) sample();
    return page;
  } as typeof all;
  proto.get = function (this: StatementSync, ...args: Parameters<typeof get>) {
    const row = get.apply(this, args);
    reads++;
    if (row) record(row);
    if (reads % 64 === 0) sample();
    return row;
  } as typeof get;
  const timer = setInterval(sample, 5);
  return {
    async phase<T>(run: () => Promise<T>) {
      heap = rss = rows = reads = bytes = 0;
      const start = performance.now();
      const result = await run();
      const ms = performance.now() - start;
      sample();
      return { result, metrics: { rows, bytes, reads, heap, rss, ms } };
    },
    close() {
      clearInterval(timer);
      proto.all = all;
      proto.get = get;
    },
  };
}

it('long-resume: compare core, Pi, Team restore, Task and combined SQLite startup', async () => {
  const { root, platform, environment, stats } = await harness();
  const { createPiExtensionHost, TaskStore, applyTaskMutation } = await resumeLayers();
  const models = await ModelRuntime.create();
  const storePath = path.join(root, 'tasks.json');
  await new TaskStore({ storePath }).mutate((doc: unknown) => ({
    document: applyTaskMutation(
      doc,
      'upsert',
      {
        tasks: Array.from({ length: 100 }, (_, i) => ({ subject: 'Completed ' + i, status: 'completed' })),
      },
      undefined,
      100,
    ).document,
    value: undefined,
  }));
  const sessionId = 'resume_fixture';
  const options = {
    cwd: root,
    platform,
    models,
    model,
    sessionId,
    compaction: { enabled: false, keepRecentTokens: 0 },
  };
  const completed = (handle: PoChildSessionHandle) =>
    new Promise<void>((resolve, reject) => {
      handle.subscribe((event) => {
        if (event.state === 'completed') resolve();
        if (event.state === 'failed' || event.state === 'stopped') reject(new Error(event.message));
      });
    });
  const sessions = path.join(root, 'sessions');
  const seed = async (compact: boolean) => {
    const runtime = await createDirectHarnessRuntime({
      ...options,
      beforeCompaction: () => ({ compaction: { summary: 'earlier history', tokensBefore: 100, retainedTail: [] } }),
    });
    const service = createHeadlessChildSessionService({ cwd: root, runtime });
    try {
      await runtime.appendMessage({ role: 'user', content: 'fork anchor', timestamp: 1 });
      for (let i = 0; i < 100; i++)
        await completed(
          await service.start({
            runId: 'child-' + i,
            parentSessionId: sessionId,
            scope: { rootSessionId: sessionId, scopeKey: 'resume' },
            source: i === 0 ? { kind: 'fork' } : { kind: 'fresh' },
            agent: 'scripted',
            task: 'complete',
            cwd: root,
            tools: [],
            environment,
          }),
        );
      for (let i = 0; i < 512; i++) {
        if (compact && i === 384) {
          await runtime.appendMessage({ role: 'user', content: 'summarize', timestamp: i + 1 });
          await runtime.compact();
          expect(await runtime.hasHeadMarker()).toBe(true);
        }
        await runtime.appendMessage({
          role: 'toolResult',
          toolCallId: String(i),
          toolName: 'fixture',
          content: [{ type: 'text', text: String(i) + ':' + 'x'.repeat(65536) }],
          timestamp: i + 2,
          isError: false,
        });
      }
    } finally {
      await service.close();
      await runtime.dispose();
    }
  };
  async function measure(kind: string) {
    const team = kind === 'team' || kind === 'combined';
    const task = kind === 'task' || kind === 'combined';
    const pi = kind === 'pi' || kind === 'combined';
    await collect([]);
    const baseline = process.memoryUsage().heapUsed;
    const meter = resumeMeter();
    let host: PiExtensionHost | undefined;
    let transformed = 0;
    try {
      const open = await meter.phase(async () => {
        const runtime = await createDirectHarnessRuntime({
          ...options,
          transformContext: async ({ messages }) => ({
            messages: host ? await host.transformContext(messages) : messages,
          }),
        });
        if (pi) {
          const input: HeadlessPiExtensionsInput = {
            runtime,
            getModel: () => model,
            getThinkingLevel: () => 'off',
            client: () => undefined,
          };
          const extension = {
            path: 'fixture.mjs',
            tools: new Map(),
            handlers: new Map([
              [
                'context',
                [
                  () => {
                    transformed++;
                  },
                ],
              ],
            ]),
            commands: new Map(),
            flags: new Map(),
            shortcuts: new Map(),
            messageRenderers: new Map(),
          } as unknown as Extension;
          const bridge: PiExtensionHost = createPiExtensionHost({
            ...input,
            cwd: root,
            files: platform.env(root),
            agentDir: environment.PI_CODING_AGENT_DIR,
            models,
            settings: SettingsManager.inMemory(),
            preload: { extensions: [extension], errors: [], runtime: createExtensionRuntime() },
          });
          host = bridge;
          await bridge.load();
        }
        const store = task ? new TaskStore({ storePath }) : undefined;
        if (store) expect((await store.readAsync()).tasks).toHaveLength(100);
        const children = team ? createHeadlessChildSessionService({ cwd: root, runtime }) : undefined;
        if (children) {
          const runs = await children.stored!();
          expect(new Set(runs.map((run) => run.request.runId)).size).toBe(100);
          for (const { request } of runs) {
            await completed(await children.restore!(request.runId));
            await children.markReported!(request.runId);
          }
          expect(await children.stored!()).toHaveLength(0);
        }
        return { runtime, store, children };
      });
      const { runtime, children } = open.result;
      const targets = Object.entries(open.result)
        .filter(([, value]) => value)
        .map(([label, value]) => ({ label, ref: new WeakRef(value) }));
      const depth = async () => Number((await runtime.readState()).pendingMessageCount);
      const queued = [await depth()];
      const turn = await meter.phase(() => runtime.prompt('complete'));
      if (pi) expect(transformed).toBeGreaterThan(0);
      queued.push(await depth());
      const idle = await meter.phase(async () => {
        await collect([]);
        return process.memoryUsage().heapUsed;
      });
      const dispose = await meter.phase(async () => {
        await host?.shutdown();
        await children?.close();
        await runtime.dispose();
      });
      expect(queued).toEqual([0, 0]);
      return {
        targets,
        baseline,
        open: open.metrics,
        turn: turn.metrics,
        idle: idle.metrics,
        settled: idle.result,
        dispose: dispose.metrics,
        queued,
      };
    } finally {
      meter.close();
    }
  }
  for (const compact of [false, true]) {
    await seed(compact);
    const copy = path.join(root, 'fixture-' + compact);
    fs.renameSync(sessions, copy);
    for (const kind of ['core', 'pi', 'team', 'task', 'combined']) {
      const cycles = kind === 'combined' && !compact ? 10 : 1;
      for (let cycle = 0; cycle < cycles; cycle++) {
        fs.cpSync(copy, sessions, { recursive: true });
        const before = stats().completed;
        const { targets, ...metrics } = await measure(kind);
        await collect(targets);
        const closed = process.memoryUsage().heapUsed;
        expect(stats().completed - before).toBe(1);
        expect(metrics.open.rows).toBeGreaterThan(0);
        console.info('RESUME ' + JSON.stringify({ kind, compact, cycle, ...metrics, closed }));
        fs.rmSync(sessions, { recursive: true, force: true });
      }
    }
  }
});
