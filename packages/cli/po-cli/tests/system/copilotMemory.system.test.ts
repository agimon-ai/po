import { execFileSync, fork, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';

import { expect, it, vi } from 'vitest';
import WebSocket from 'ws';

const observed = vi.hoisted(() => ({
  roots: [] as WeakRef<object>[],
  packages: [] as string[],
  build: '',
  drift: false,
  counting: false,
  finalized: new Set<string>(),
  atProviderClose: new Map<string, number>(),
  producers: new Map<string, { count: number; bytes: number }>(),
}));
// Observe completion of the real disposal phases, not hub removal or a caller's deadline.
vi.mock(import('../../src/builders/server/shutdown'), async (original) => {
  const api = await original();
  if (process.env.PROBE_SCENARIO !== 'shutdown') return api;
  return {
    ...api,
    async disposeSession(...args) {
      await api.disposeSession(...args);
      observed.finalized.add(args[0]);
    },
  };
});
vi.mock(import('../../src/builders/server/shutdownStack'), async (original) => {
  const api = await original();
  if (process.env.PROBE_SCENARIO !== 'shutdown') return api;
  return {
    ...api,
    createShutdownStack(options) {
      const stack = api.createShutdownStack(options);
      return {
        ...stack,
        push(label, operation, config) {
          if (label !== 'model gateway shutdown' && label !== 'host package shutdown')
            return stack.push(label, operation, config);
          stack.push(
            label,
            () => {
              observed.atProviderClose.set(label, observed.finalized.size);
              return operation();
            },
            config,
          );
        },
      };
    },
  };
});
// Count at the host boundary before exporter sampling. Keep no session ids or payloads.
vi.mock(import('../../src/builders/server/hostTelemetry'), async (original) => {
  const api = await original();
  return {
    ...api,
    createDeferredHostTelemetry(...args) {
      const host = api.createDeferredHostTelemetry(...args);
      if (process.env.PROBE_TELEMETRY !== '1') return host;
      const server = host.server;
      const count = (level: string, event: string, fields: unknown) => {
        if (!observed.counting) return;
        const key = level + ':' + event;
        const item = observed.producers.get(key) ?? { count: 0, bytes: 0 };
        item.count++;
        item.bytes += Buffer.byteLength(JSON.stringify({ event, fields }));
        observed.producers.set(key, item);
      };
      return {
        ...host,
        server: {
          ...server,
          recordEvent(name, fields) {
            count('info', name, fields);
            return server.recordEvent(name, fields);
          },
          recordDebug(name, fields) {
            if (server.isLevelEnabled('debug')) count('debug', name, fields);
            return server.recordDebug(name, fields);
          },
        },
      };
    },
  };
});
vi.mock(import('@agimon-ai/po-core/headlessSessionManager'), async (original) => {
  const api = await original();
  return {
    ...api,
    createHeadlessSessionManager(options) {
      const manager = api.createHeadlessSessionManager(options);
      const create = manager.create.bind(manager);
      manager.create = async (request) => {
        const host = await create(request);
        observed.roots.push(new WeakRef(host));
        return host;
      };
      return manager;
    },
  };
});
vi.mock(import('@agimon-ai/po-core/packageApiServer'), async (original) => {
  const api = await original();
  return {
    ...api,
    serveSessionApis(options) {
      observed.packages = (options.packages ?? []).map((pkg) => ('plugin' in pkg ? pkg.plugin : pkg).name);
      const builds = (options.packages ?? []).map((pkg) => ('declaration' in pkg ? pkg.declaration : pkg.name));
      const build = createHash('sha256').update(JSON.stringify(builds)).digest('hex');
      if (observed.build && observed.build !== build) observed.drift = true;
      observed.build = build;
      return api.serveSessionApis({
        ...options,
        preparePackages: async (scope) => {
          observed.roots.push(new WeakRef(scope));
          await options.preparePackages?.(scope);
        },
      });
    },
  };
});

import * as servers from '../../src/builders/server/headlessServer';
import { runServerRuntime } from '../../src/builders/server/runtime';
import { resolveHarnessOptions } from '../../src/cli/harnessOptions';
import { fixture } from './support/copilotFixtures';
import {
  allocationProfile,
  calibratePeak,
  heapDominators,
  sampleMemory,
  slope,
  stageMemory,
  trialEnvironment,
  requireTestEnvironment,
} from './support/copilotMetrics';
import { trackSQLite } from './support/copilotSQLite';
import { startScriptedModel, type ModelRequest } from './support/scriptedModel';

function expectHistory(request: ModelRequest, messages: ReturnType<typeof fixture>, shape: string) {
  if (shape === 'paged') {
    expect(messages.length).toBeGreaterThan(512);
    const received = request.messages
      .filter((m) => m.role === 'user')
      .flatMap(({ content }) => (Array.isArray(content) ? content.map((part) => part.text) : [content]));
    const expected = messages.map((m) => m.content);
    const start = received.indexOf(expected[0]);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(received.slice(start, start + expected.length)).toEqual(expected);
    return;
  }
  const body = JSON.stringify(request.messages);
  let offset = 0;
  function next(value: string) {
    const index = body.indexOf(value, offset);
    expect(index).toBeGreaterThanOrEqual(0);
    offset = index + value.length;
  }
  for (const { content } of messages) {
    if (typeof content === 'string') next(content);
    else
      for (const part of content) {
        if (part.type === 'text') next(part.text);
        if (part.type === 'image') next(part.data);
      }
  }
}

async function retained() {
  for (let i = 0; i < 3; i++) {
    await delay(100);
    global.gc!();
  }
  return sampleMemory();
}

it('rejects non-test performance environments', () => {
  for (const name of [undefined, '', 'dev', 'staging', 'production'])
    expect(() => requireTestEnvironment(name)).toThrow();
  requireTestEnvironment('test');
});

it.runIf(process.env.PROBE_ENVIRONMENT === 'test')(
  'calibrates peak RSS with a synchronous spike and empty control',
  () => {
    const size = 16 * 1024 ** 2;
    const empty = calibratePeak(0);
    const positive = calibratePeak(size);
    process.stdout.write(JSON.stringify({ empty, positive }) + '\n');
    expect(empty.delta).toBeLessThan(size / 8);
    expect(positive.delta).toBeGreaterThanOrEqual(size * 0.9);
  },
);

// Correctness-only: inspect the installed SDK's exact pre-compression payload without
// attributing our own serialization or tokenization to its peak memory cost.
it.runIf(process.env.PROBE_SDK === '1')(
  'records provider JSON and wire sizes using only a local mock',
  async () => {
    requireTestEnvironment(process.env.PROBE_ENVIRONMENT);
    const { normalizeContext } = await import('@earendil-works/pi-ai/utils/transcript');
    const { stream } = await import('@earendil-works/pi-ai/api/openai-codex-responses');
    const { countTokens } = await import('./support/copilotFixtures');
    const model = {
      id: 'probe',
      name: 'Probe',
      api: 'openai-codex-responses' as const,
      provider: 'openai-codex',
      baseUrl: 'http://127.0.0.1:1',
      reasoning: false,
      input: ['text' as const],
      contextWindow: 2000000,
      maxTokens: 8192,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    };
    const claim = btoa(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'test' } }));
    for (const shape of ['prose', 'code', 'unicode', 'tool', 'paged']) {
      const messages = fixture(shape, 1000000, 'probe');
      const tokens = countTokens(messages);
      expect(tokens).toBe(1000000);
      let expectedDigest = '';
      let jsonBytes = 0,
        units = 0,
        wireBytes = 0;
      const result = await stream(model, normalizeContext({ messages }), {
        apiKey: 'test.' + claim + '.test',
        transport: 'sse',
        maxRetries: 0,
        onPayload(body) {
          const json = JSON.stringify(body);
          expectedDigest = createHash('sha256').update(json).digest('hex');
          jsonBytes = Buffer.byteLength(json);
          units = json.length;
        },
        fetch: async (_url, init) => {
          const body = init?.body;
          wireBytes =
            typeof body === 'string' ? Buffer.byteLength(body) : body instanceof Uint8Array ? body.byteLength : 0;
          return new Response(
            'data: {"type":"response.completed","response":{"id":"probe","status":"completed","output":[]}}\n\n',
            { headers: { 'Content-Type': 'text/event-stream' } },
          );
        },
      }).result();
      process.stdout.write(
        JSON.stringify({ shape, tokens, jsonBytes, units, wireBytes, stop: result.stopReason }) + '\n',
      );
      expect(wireBytes).toBeGreaterThan(0);
      expect(result.stopReason, result.errorMessage).not.toBe('error');
      const { createModelGatewayExecutor } = await import('@agimon-ai/po-core/modelGateway');
      const digest = createHash('sha256');
      let streamed = 0,
        maxChunk = 0;
      const executor = createModelGatewayExecutor({
        modelRuntime: {
          getModel: () => model,
          hasConfiguredAuth: () => true,
          getProviders: () => [],
          getAllModels: () => [model],
          getAvailable: async () => [model],
          isUsingSubscription: () => false,
          streamSimple: () => {
            throw new Error('Unexpected simple dispatch');
          },
          stream: (_model, context, options) =>
            stream(model, normalizeContext(context), {
              ...(options as Parameters<typeof stream>[2]),
              apiKey: 'test.' + claim + '.test',
              maxRetries: 0,
            }),
        },
      });
      const admitted = executor.admit({
        op: 'stream',
        model: { id: model.id, provider: model.provider },
        context: { messages },
        options: {},
      });
      if ('refusal' in admitted) throw new Error(admitted.refusal);
      const events: string[] = [];
      await executor.execute(admitted, {
        signal: new AbortController().signal,
        emit(event) {
          events.push(event.type);
        },
        trustedOptions: {
          fetch: async (_url: unknown, init: RequestInit) => {
            const reader = (init.body as ReadableStream<Uint8Array>).getReader();
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              digest.update(value);
              streamed += value.byteLength;
              maxChunk = Math.max(maxChunk, value.byteLength);
            }
            return new Response(
              'data: {"type":"response.completed","response":{"id":"probe","status":"completed","output":[]}}\n\n',
              { headers: { 'Content-Type': 'text/event-stream' } },
            );
          },
        },
      });
      process.stdout.write(JSON.stringify({ shape, streamed, maxChunk, events }) + '\n');
      expect(events.at(-1)).toBe('done');
      expect(streamed).toBe(jsonBytes);
      expect(digest.digest('hex')).toBe(expectedDigest);
      expect(maxChunk).toBeLessThan(40000);
    }
  },
  120000,
);

it.runIf(process.env.PROBE_GATEWAY === '1')(
  'measures isolated gateway processes over loopback',
  async () => {
    requireTestEnvironment(process.env.PROBE_ENVIRONMENT);
    if (process.env.PO_ENVIRONMENT !== undefined) requireTestEnvironment(process.env.PO_ENVIRONMENT);
    const shape = process.env.PROBE_SHAPE ?? 'prose';
    const root = mkdtempSync(join(tmpdir(), 'gateway-memory-'));
    const file = join(root, 'request.json');
    const children: ChildProcess[] = [];
    let received = 0;
    const server = createServer((req, res) => {
      req.on('data', (data: Buffer) => {
        received += data.length;
      });
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end('data: {"type":"response.completed","response":{"id":"probe","status":"completed","output":[]}}\n\n');
      });
    });
    const launch = (...args: string[]) => {
      const child = fork(join(process.cwd(), 'tests/system/support/copilotGateway.ts'), args, {
        execArgv: ['--expose-gc'],
        cwd: root,
        env: { HOME: root, PO_HOME: root, PROBE_ENVIRONMENT: 'test', PO_ENVIRONMENT: 'test' },
      });
      children.push(child);
      const stages = new Map<string, ReturnType<typeof stageMemory> & { endpoint?: string }>();
      child.on('message', (sample: ReturnType<typeof stageMemory> & { stage: string }) => {
        stages.set(sample.stage, sample);
        if (sample.stage !== 'listen')
          process.stdout.write(JSON.stringify({ shape, role: args[0], pid: child.pid, ...sample }) + '\n');
      });
      return { child, stages };
    };
    const wait = async (ready: () => boolean) => {
      const until = performance.now() + 20000;
      while (!ready()) {
        if (children.some((child) => child.exitCode !== null || child.signalCode !== null) || performance.now() > until)
          throw new Error('Gateway trial interrupted');
        await delay(2);
      }
    };
    try {
      writeFileSync(file, JSON.stringify(fixture(shape, 1000000, 'probe')));
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('No local sink');
      const sdk = process.env.PROBE_SDK_BASELINE === '1';
      const driver = sdk ? launch('sdk', file, String(address.port)) : launch('container', file);
      const processes = [driver];
      if (!sdk) {
        await wait(() => driver.stages.has('listen'));
        const host = launch('host', driver.stages.get('listen')!.endpoint!, String(address.port));
        processes.push(host);
        await wait(() => host.stages.has('attached'));
      }
      await wait(() => driver.stages.has('warm'));
      const boundary = async (stage: string) => {
        for (const child of children) child.send(stage);
        await wait(() => processes.every((proc) => proc.stages.has(stage)));
        return processes.reduce((sum, proc) => sum + proc.stages.get(stage)!.heapPlusExternal, 0);
      };
      const rss = () => {
        const rows = execFileSync('ps', ['-o', 'rss=', '-p', children.map((child) => child.pid).join(',')], {
          encoding: 'utf8',
        })
          .trim()
          .split(/\s+/u)
          .map(Number);
        if (rows.length !== processes.length || rows.some((n) => !(n > 0))) throw new Error('Lost probe process');
        return rows.reduce((sum, row) => sum + row, 0) * 1024;
      };
      const measure = async (command: 'run' | 'empty' | 'positive') => {
        const baseline = rss();
        let peak = baseline,
          samples = 0;
        const start = performance.now();
        driver.child.send(command);
        do {
          peak = Math.max(peak, rss());
          samples++;
          await delay(0);
          if (performance.now() - start > 20000 || children.some((child) => child.exitCode !== null))
            throw new Error('Gateway did not deliver');
        } while (!driver.stages.has(command === 'run' ? 'done' : command));
        return { samples, elapsed: performance.now() - start, baseline, peak, observedIncrease: peak - baseline };
      };
      const before = await boundary('before');
      received = 0;
      const trial = await measure('run');
      const after = await boundary('after');
      // Calibrate the same PID set after the trial so the spike cannot prime the allocator.
      const empty = await measure('empty');
      const positive = await measure('positive');
      process.stdout.write(
        JSON.stringify({ shape, sdk, received, retained: after - before, ...trial, empty, positive }) + '\n',
      );
      // The stock SDK compresses these repetitive fixtures; the negotiated gateway sends JSON.
      expect(received).toBeGreaterThan(sdk ? 0 : 1000000);
      expect(trial.samples).toBeGreaterThan(1);
      expect(empty.observedIncrease).toBeLessThan(2 * 1024 ** 2);
      expect(positive.observedIncrease).toBeGreaterThanOrEqual(0.9 * 16 * 1024 ** 2);
      for (const { child } of processes) {
        const exit = once(child, 'exit');
        child.send('close');
        expect(await exit).toEqual([0, null]);
      }
      if (process.env.PROBE_BUDGET === '1') {
        expect(after - before).toBeLessThanOrEqual(6 * 1024 ** 2);
        expect(trial.observedIncrease).toBeLessThanOrEqual(6 * 1024 ** 2);
      }
    } finally {
      for (const child of children) if (child.exitCode === null) child.kill();
      server.closeAllConnections();
      server.close();
      rmSync(root, { recursive: true, force: true });
    }
  },
  60000,
);
it.runIf(Boolean(process.env.PROBE_ENVIRONMENT || process.env.PROBE_SCENARIO || process.env.PROBE_SHAPE))(
  'measures live Copilot cohorts through production session creation',
  async () => {
    expect(global.gc).toBeTypeOf('function');
    const root = mkdtempSync(join(tmpdir(), 'copilot-memory-'));
    const cwd = join(root, 'workspace');
    const environment = trialEnvironment(root);
    const home = environment.PO_HOME!;
    const pi = environment.PI_CODING_AGENT_DIR!;
    for (const [key, value] of Object.entries(environment)) vi.stubEnv(key, value);
    const tokenFile = join(root, 'token');
    const scenario = process.env.PROBE_SCENARIO;
    const soak = !scenario && process.env.PROBE_SOAK === '1';
    const workspaces = Array.from({ length: soak ? 5 : 1 }, (_, i) => (i === 0 ? cwd : join(root, 'workspace' + i)));
    for (const path of workspaces) mkdirSync(join(path, '.po/test'), { recursive: true });
    writeFileSync(tokenFile, 'probe-token', { mode: 0o600 });
    const observe = process.env.PROBE_OBSERVERS === '1';
    let streaming: ReturnType<typeof sampleMemory> | undefined;
    let stalled: ReturnType<typeof sampleMemory> | undefined;
    let receivedBytes = 0;
    const budget = process.env.PROBE_BUDGET === '1';
    const model = await startScriptedModel(
      (request) =>
        soak &&
        request.toolNames.includes('exec') &&
        request.messages.at(-1)?.role === 'user' &&
        JSON.stringify(request.messages.at(-1)).includes('Reply ok.')
          ? { toolCalls: [{ id: 'call_probe', name: 'exec', arguments: { code: 'return 42;' } }] }
          : { content: 'ok' },
      observe
        ? async () => {
            streaming = sampleMemory();
            await delay(250);
            stalled = sampleMemory();
          }
        : undefined,
      budget || scenario
        ? (bytes) => {
            receivedBytes += bytes;
          }
        : undefined,
    );
    const provider = {
      baseUrl: model.baseUrl,
      api: 'openai-completions',
      apiKey: 'test',
      models: [
        {
          id: 'probe',
          name: 'Probe',
          reasoning: false,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          input: ['text', 'image'],
          contextWindow: 2000000,
          maxTokens: 8192,
        },
      ],
    };
    writeFileSync(join(pi, 'models.json'), JSON.stringify({ providers: { scripted: provider } }));
    const target = Number(process.env.PROBE_TARGET ?? 200000);
    expect([200000, 500000, 800000, 1000000]).toContain(target);
    const fixtureTokens = target - 4400;
    writeFileSync(join(home, 'config.yaml'), 'models:\n  default: scripted/probe\n');
    writeFileSync(join(home, 'domains.yaml'), 'domains: {default: {plugins: []}}\n');
    const failures: string[] = [];
    const stop = new AbortController();
    const listen = servers.serveHeadlessServer;
    type Listening = Parameters<typeof listen>[0] & { url: string };
    let notify!: (value: Listening) => void;
    const ready = new Promise<Listening>((resolve) => {
      notify = resolve;
    });
    const spy = vi.spyOn(servers, 'serveHeadlessServer').mockImplementation(async (options) => {
      const server = await listen(options);
      notify({ ...options, url: server.url });
      return server;
    });
    const sqlite = (scenario && scenario !== 'shutdown') || budget ? undefined : trackSQLite();
    let stopping: string[] | undefined;
    const running = runServerRuntime(
      {
        noSession: true,
        tokenFile,
        launchArgs: ['--preset', 'copilot'],
        sessionName: 'probe',
        webPort: 0,
        logLevel: process.env.PROBE_DEBUG === '1' ? 'debug' : 'info',
      },
      {
        cwd,
        environment,
        signal: stop.signal,
        notice: (message) => {
          if (/conflict|sync.*fail|package.*fail|timed out|exceeded|cleanup unconfirmed|shutdown failed/i.test(message))
            failures.push(message);
          if (/failed|error/i.test(message)) process.stderr.write(message + '\n');
        },
        resolveHarnessOptions,
      },
    );
    try {
      const {
        headlessHub: hub,
        url,
        dormantSessions,
      } = await Promise.race([
        ready,
        running.then((): never => {
          throw new Error('Server stopped before listening');
        }),
      ]);
      if (scenario) {
        expect(['fresh', 'revival', 'prompted', 'cycle', 'delete', 'burst', 'shutdown']).toContain(scenario);
        const pid = process.pid;
        const ids: string[] = [];
        let workspace = '';
        const max = Number(process.env.PROBE_MAX ?? 100);
        expect([1, 10, 30, 60, 100]).toContain(max);
        const headers = { authorization: 'Bearer probe-token' };
        const create = async () => {
          const { sessionId } = await hub.sessionService.create({
            cwd,
            name: 'Probe ' + ids.length,
            selection: { preset: 'copilot' },
          });
          workspace ||= hub.session(sessionId)!.workspaceId!;
          expect(hub.session(sessionId)?.workspaceId).toBe(workspace);
          ids.push(sessionId);
          if (scenario === 'prompted') {
            await (
              await hub.runtime(sessionId)!.submitPrompt('Reply ok.')
            ).settled;
            expect(receivedBytes).toBeGreaterThan(0);
            receivedBytes = 0;
          }
        };
        const route = async (id: string, method: 'POST' | 'DELETE', automatic = false) => {
          const path = '/api/workspaces/' + workspace + '/sessions/' + id + (method === 'POST' ? '/revive' : '');
          const response = await fetch(new URL(path, url), {
            headers,
            method,
            body: automatic ? JSON.stringify({ automatic: true }) : undefined,
            signal: AbortSignal.timeout(120000),
          });
          expect(response.ok, await response.text()).toBe(true);
        };
        const sample = async (phase: string, awake: number, cycle: number) => {
          const health = await fetch(new URL('/api/health', url), { headers, signal: AbortSignal.timeout(5000) });
          expect(health.ok).toBe(true);
          expect(await health.json()).toMatchObject({ ok: true });
          observed.roots.length = 0;
          const memory = await retained();
          expect(process.pid).toBe(pid);
          expect(failures).toEqual([]);
          expect(observed.drift).toBe(false);
          expect(ids.filter((id) => hub.sessionService.isLive(id))).toEqual(ids.slice(0, awake));
          expect(hub.snapshot().length).toBe(awake);
          if (ids.length && phase !== 'deleted') {
            expect(observed.packages).toContain('@agimon-ai/po-codemode');
            const dormant = new Set(dormantSessions?.().map((r) => r.sessionId));
            for (const id of ids.slice(awake)) expect(dormant.has(id)).toBe(true);
          }
          process.stdout.write(
            JSON.stringify({
              scenario,
              cycle,
              phase,
              pid,
              workspace,
              awake,
              ...memory,
              build: observed.build,
              plugins: awake === 1 ? observed.packages : undefined,
            }) + '\n',
          );
          if (phase === 'live' && process.env.PROBE_DOMINATORS === String(awake))
            process.stdout.write(JSON.stringify({ awake, dominators: await heapDominators() }) + '\n');
        };
        const sleep = async () => {
          await delay(250);
          for (const id of ids) await hub.closeSession(id, { keepDormant: true });
        };
        const revive = scenario === 'revival' || scenario === 'cycle' || scenario === 'burst';
        if (revive) {
          while (ids.length < max) await create();
          await sleep();
        }
        if (scenario === 'burst') {
          await sample('dormant', 0, 0);
          const finish = process.env.PROBE_TRACE === 'all' ? await allocationProfile('all') : undefined;
          observed.producers.clear();
          observed.counting = process.env.PROBE_TELEMETRY === '1';
          const lag = monitorEventLoopDelay({ resolution: 20 });
          lag.enable();
          const cpu = process.cpuUsage();
          const start = performance.now();
          // Compare the HTTP shapes only. Bodyless requests do not exercise device step-up or Cloud auth.
          const mixed = process.env.PROBE_MIXED === '1';
          const classes = ['manual', 'webSilent', 'nativeSilent', 'cloudComputer'] as const;
          const outcomes = await Promise.all(
            ids.map(async (id, index) => {
              const wake = mixed ? classes[index % classes.length]! : 'manual';
              try {
                await route(id, 'POST', wake === 'webSilent');
                return { wake, elapsed: performance.now() - start, ok: true };
              } catch (error) {
                return { wake, elapsed: performance.now() - start, ok: false, error: String(error).slice(0, 160) };
              }
            }),
          );
          lag.disable();
          const usage = process.cpuUsage(cpu);
          if (finish) process.stdout.write(JSON.stringify({ profile: await finish() }) + '\n');
          if (observed.counting) {
            observed.counting = false;
            process.stdout.write(JSON.stringify({ producers: Object.fromEntries(observed.producers) }) + '\n');
            expect(observed.producers.size).toBeGreaterThan(0);
          }
          const percentile = (values: typeof outcomes) => {
            const sorted = values.map((item) => item.elapsed).sort((a, b) => a - b);
            return [0.5, 0.95].map((p) => sorted[Math.ceil(p * sorted.length) - 1] ?? null);
          };
          const success = outcomes.filter((item) => item.ok);
          process.stdout.write(
            JSON.stringify({
              burst: max,
              ok: success.length,
              byClass: mixed
                ? classes.map((wake) => {
                    const requests = outcomes.filter((item) => item.wake === wake);
                    return {
                      wake,
                      total: requests.length,
                      ok: requests.filter((item) => item.ok).length,
                      inclusive: percentile(requests),
                    };
                  })
                : undefined,
              inclusive: percentile(outcomes),
              success: percentile(success),
              loopP95Ms: lag.percentile(95) / 1e6,
              cpu: usage,
              errors: outcomes.filter((item) => !item.ok),
            }) + '\n',
          );
          expect(success).toHaveLength(max);
          await sample('live', max, 0);
          await sleep();
          await sample('sleep', 0, 0);
          return;
        }
        for (let cycle = 0; cycle < (scenario === 'cycle' ? 3 : 1); cycle++) {
          let awake = 0;
          const mode = process.env.PROBE_TRACE;
          let finish: Awaited<ReturnType<typeof allocationProfile>> | undefined;
          for (const count of [0, 1, 10, 30, 60, 100]) {
            if (count > max) break;
            const elapsed: number[] = [];
            while (awake < count) {
              const start = performance.now();
              if (revive) await route(ids[awake]!, 'POST');
              else await create();
              elapsed.push(performance.now() - start);
              awake++;
            }
            process.stdout.write(JSON.stringify({ scenario, cycle, count, elapsed }) + '\n');
            await sample('live', awake, cycle);
            if (count === 10 && (mode === 'live' || mode === 'all') && max >= 30)
              finish = await allocationProfile(mode);
            if (count === 30 && finish) process.stdout.write(JSON.stringify({ profile: await finish() }) + '\n');
          }
          if (scenario === 'shutdown') {
            expect(observed.finalized.size).toBe(0);
            stopping = ids;
            return;
          }
          if (scenario === 'delete') {
            for (const id of ids) await route(id, 'DELETE');
            await sample('deleted', 0, cycle);
            expect(dormantSessions?.().some((r) => ids.includes(r.sessionId))).toBe(false);
          } else {
            await sleep();
            await sample('sleep', 0, cycle);
          }
        }
        return;
      }
      const shape = process.env.PROBE_SHAPE ?? 'empty';
      if (budget) {
        expect(soak || observe).toBe(false);
        const { sessionId } = await hub.sessionService.create({
          cwd,
          name: 'Budget',
          selection: { preset: 'copilot' },
        });
        const runtime = hub.runtime(sessionId)!;
        await (
          await runtime.submitPrompt('Reply ok.')
        ).settled;
        expect(receivedBytes).toBeGreaterThan(0);
        const warmBytes = receivedBytes;
        receivedBytes = 0;
        const warm = await retained();
        // Keep fixture and tokenizer work outside the window, in a completed frame.
        await (async () => {
          for (const message of fixture(shape, target, sessionId)) await runtime.appendMessage(message);
        })();
        await retained();
        const before = stageMemory();
        await (
          await runtime.submitPrompt('Reply ok.')
        ).settled;
        const after = stageMemory();
        const settled = await retained();
        process.stdout.write(
          JSON.stringify({ shape, target, warmBytes, receivedBytes, warm, before, after, settled }) + '\n',
        );
        expect(receivedBytes).toBeGreaterThan(warmBytes + target);
        expect(model.requests).toHaveLength(0);
        expect(failures).toEqual([]);
        await hub.closeSession(sessionId);
        return;
      }
      const { countTokens } = await import('gpt-tokenizer');
      const open = async (ids: string[], probes: WeakRef<object>[]) => {
        const { sessionId: id } = await hub.sessionService.create({
          cwd: workspaces[ids.length % workspaces.length]!,
          name: `Probe ${ids.length}`,
          selection: { preset: 'copilot' },
        });
        ids.push(id);
        const runtime = hub.runtime(id)!;
        if (ids.length === 1) process.stdout.write(`${JSON.stringify({ packages: observed.packages })}\n`);
        expect(observed.roots.length).toBe(2);
        probes.push(...observed.roots.splice(0));
        if (process.env.PROBE_RETAINERS) Object.defineProperty(runtime, 'poMemoryProbeMarker', { value: true });
        probes.push(new WeakRef(runtime));
        const opened = sampleMemory();
        for (const name of ['team', 'task', 'codemode', 'autocompact']) {
          expect(observed.packages).toContain(`@agimon-ai/po-${name}`);
        }
        const messages = fixture(shape, fixtureTokens, id);
        for (const message of messages) probes.push(new WeakRef(message));
        const start = performance.now();
        for (const message of messages) await runtime.appendMessage(message);
        const socket = observe
          ? new WebSocket(
              `${url.replace('http:', 'ws:')}/api/workspaces/${hub.session(id)!.workspaceId}/sessions/${id}/ws?token=probe-token`,
            )
          : undefined;
        if (socket) {
          await once(socket, 'open');
          socket.pause();
          streaming = stalled = undefined;
        }
        if (soak) await delay(500);
        const submit = performance.now();
        const beforeTurn = stageMemory();
        try {
          await (
            await runtime.submitPrompt('Reply ok.')
          ).settled;
        } finally {
          socket?.terminate();
        }
        const turnMs = performance.now() - submit;
        const postTurn = stageMemory();
        const peakRss = postTurn.highWaterRss > beforeTurn.highWaterRss ? postTurn.highWaterRss : null;
        if (observe) {
          expect(stalled).toBeDefined();
          process.stdout.write(`${JSON.stringify({ streaming, stalled })}\n`);
        }
        process.stdout.write(
          `${JSON.stringify({ dispatches: model.requests.map((r) => ({ bytes: Buffer.byteLength(JSON.stringify(r.body)), tools: r.toolNames.length, roles: r.messages.map((m) => m.role) })) })}\n`,
        );
        const turns = model.requests.filter(
          (r) => r.toolNames.includes('exec') && (!soak || JSON.stringify(r.messages).includes('Reply ok.')),
        );
        expect(turns).toHaveLength(soak ? 2 : 1);
        if (soak)
          expect(turns[1]!.messages.some((m) => m.role === 'tool' && JSON.stringify(m.content).includes('42'))).toBe(
            true,
          );
        const request = turns[0];
        const payload = JSON.stringify(request.body);
        let tokens = 0;
        for (const { content } of request.messages) {
          if (typeof content === 'string') tokens += countTokens(content);
          if (Array.isArray(content))
            for (const part of content) {
              if (typeof part.text === 'string') tokens += countTokens(part.text);
            }
        }
        const tools = countTokens(JSON.stringify(request.body.tools ?? []));
        process.stdout.write(
          `${JSON.stringify({ tokens, tools, contentLengths: request.messages.map((m) => JSON.stringify(m.content)?.length) })}\n`,
        );
        expectHistory(request, messages, shape);
        process.stdout.write(
          `${JSON.stringify({ opened, storageMs: submit - start, turnMs, peakRss, postTurn, tokens, tools, toolNames: request.toolNames, bytes: Buffer.byteLength(payload) })}\n`,
        );
        if (messages.length) {
          expect(tokens + tools).toBeGreaterThan(target - 1500);
          expect(tokens + tools).toBeLessThan(target);
        }
        Reflect.set(model.requests, 'length', 0);
      };
      // The page-boundary regression needs one real dispatch and replay, not a memory cohort.
      const paged = shape === 'paged';
      for (let cycle = paged ? 0 : -1; cycle < (paged ? 1 : Number(process.env.PROBE_CYCLES ?? 2)); cycle++) {
        const ids: string[] = [];
        const probes: WeakRef<object>[] = [];
        const points = [];
        for (const sessions of paged || cycle < 0 ? [0, 1] : [0, 1, 5, 10, 20]) {
          if (sessions > Number(process.env.PROBE_MAX ?? 20)) break;
          while (ids.length < sessions) await open(ids, probes);
          expect(ids.every((id) => hub.sessionService.isLive(id))).toBe(true);
          const workspaceCount = new Set(ids.map((id) => hub.session(id)!.workspaceId)).size;
          expect(workspaceCount).toBe(Math.min(sessions, workspaces.length));
          const sample = { ...(await retained()), ...sqlite?.sample() };
          points.push({ sessions, bytes: sample.heapPlusExternal });
          process.stdout.write(`${JSON.stringify({ cycle, sessions, workspaceCount, shape, target, ...sample })}\n`);
          if (process.env.PROBE_DOMINATORS === String(sessions) && cycle === 0) {
            process.stdout.write(`${JSON.stringify({ dominators: await heapDominators() })}\n`);
          }
        }
        // Replay after the live sample so the second request cannot warm or evict its measured history.
        if (paged || (cycle >= 0 && process.env.PROBE_REPLAY === '1')) {
          const count = Math.min(ids.length, 2);
          const before = await retained();
          const previousPeak = stageMemory().highWaterRss;
          await Promise.all(
            ids.slice(0, count).map(async (id) => {
              const turn = await hub.runtime(id)!.submitPrompt('Replay ' + id);
              await turn.settled;
            }),
          );
          const peak = stageMemory().highWaterRss;
          const peakRss = peak > previousPeak ? peak : null;
          const requests = model.requests.filter((r) => r.toolNames.includes('exec'));
          expect(requests).toHaveLength(count);
          for (const id of ids.slice(0, count)) {
            const request = requests.find((r) => JSON.stringify(r.messages.at(-1)).includes(id));
            expect(request).toBeDefined();
            expectHistory(request!, fixture(shape, fixtureTokens, id), shape);
          }
          process.stdout.write(`${JSON.stringify({ replay: count, cycle, before, peakRss })}\n`);
          Reflect.set(model.requests, 'length', 0);
        }
        for (const id of ids) {
          const workspace = hub.session(id)!.workspaceId;
          const response = await fetch(new URL(`/api/workspaces/${workspace}/sessions/${id}`, url), {
            method: 'DELETE',
            headers: { authorization: 'Bearer probe-token' },
          });
          expect(response.status, await response.text()).toBeLessThan(300);
        }
        process.stdout.write(`${JSON.stringify({ cycle, slope: slope(points), closed: await retained() })}\n`);
        if (process.env.PROBE_RETAINERS) {
          await delay(2000);
          await retained();
          await heapDominators();
        }
        await vi.waitFor(
          async () => {
            await retained();
            expect(probes.filter((ref) => ref.deref()).length).toBe(0);
          },
          { timeout: 15000, interval: 500 },
        );
      }
    } finally {
      const shutdown = performance.now();
      stop.abort();
      spy.mockRestore();
      await Promise.all([running, model.close()]);
      const shutdownMs = performance.now() - shutdown;
      const handles = stopping ? sqlite?.sample() : undefined;
      const completed = stopping ? observed.finalized.size : undefined;
      const beforeClose = stopping ? Object.fromEntries(observed.atProviderClose) : undefined;
      process.stdout.write(JSON.stringify({ shutdownMs, pid: process.pid, completed, beforeClose, handles }) + '\n');
      sqlite?.dispose();
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
      if (stopping) {
        expect(failures).toEqual([]);
        expect(observed.finalized).toEqual(new Set(stopping));
        expect(beforeClose).toEqual({
          'model gateway shutdown': stopping.length,
          'host package shutdown': stopping.length,
        });
        expect(handles?.openDatabases).toBe(0);
        expect(shutdownMs).toBeLessThan(26000);
      }
    }
  },
  1800000,
);
