import { once } from 'node:events';
import { globSync, readFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { expect, it, vi } from 'vitest';
import WebSocket from 'ws';

const observed = vi.hoisted(() => ({ roots: [] as WeakRef<object>[], packages: [] as string[] }));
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
import { heapDominators, sampleMemory, slope } from './support/copilotMetrics';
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

it('measures live Copilot cohorts through production session creation', async () => {
  expect(global.gc).toBeTypeOf('function');
  const root = mkdtempSync(join(tmpdir(), 'copilot-memory-'));
  const cwd = join(root, 'workspace');
  const pi = join(root, '.po', 'agent');
  const tokenFile = join(root, 'token');
  mkdirSync(join(cwd, '.po'), { recursive: true });
  mkdirSync(pi, { recursive: true });
  vi.stubEnv('HOME', root);
  vi.stubEnv('PI_CODING_AGENT_DIR', pi);
  // Resolve the real preset against this checkout without fetching or syncing packages.
  const roots = new Map<string, string>();
  for (const file of globSync(['../../../packages/*/*/package.json', '../../../layers/*/*/package.json'])) {
    const { name } = JSON.parse(readFileSync(file, 'utf8')) as { name: string };
    roots.set(name, resolve(file, '..'));
  }
  const soak = process.env.PROBE_ENVIRONMENT === 'test';
  const environment = resolve('../../../.po', soak ? 'test' : 'staging');
  const extra = process.env.PROBE_PLUGIN_ROOT;
  const plugins = extra
    ? globSync('*/package.json', { cwd: extra })
        .sort()
        .map((file) => resolve(extra, file, '..'))
    : [];
  const presets = readFileSync(join(environment, 'presets.yaml'), 'utf8')
    .replace(/@agimon-ai\/po-[\w-]+/g, (name) => roots.get(name) ?? name)
    .replace(/"(\.\.\/\.\.\/(?:packages|layers)\/[^"]+)"/g, (_, path) => JSON.stringify(resolve(environment, path)))
    .replace(
      'default:\n  packages:',
      (header) => header + plugins.map((path) => '\n    - ' + JSON.stringify(path)).join(''),
    );
  const workspaces = Array.from({ length: soak ? 5 : 1 }, (_, i) => (i === 0 ? cwd : join(root, 'workspace' + i)));
  for (const path of workspaces) mkdirSync(join(path, '.po'), { recursive: true });
  writeFileSync(join(root, '.po/presets.yaml'), presets);
  writeFileSync(tokenFile, 'probe-token', { mode: 0o600 });
  const observe = process.env.PROBE_OBSERVERS === '1';
  let streaming: ReturnType<typeof sampleMemory> | undefined;
  let stalled: ReturnType<typeof sampleMemory> | undefined;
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
  expect([200000, 500000, 800000]).toContain(target);
  const fixtureTokens = target - 4400;
  writeFileSync(join(root, '.po/config.yaml'), 'models:\n  default: scripted/probe\n');
  writeFileSync(join(root, '.po/domains.yaml'), 'domains: {default: {plugins: []}}\n');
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
  const sqlite = trackSQLite();
  const running = runServerRuntime(
    { noSession: true, tokenFile, launchArgs: ['--preset', 'copilot'], sessionName: 'probe', webPort: 0 },
    {
      cwd,
      environment: { HOME: root, PI_CODING_AGENT_DIR: pi, PO_AUTO_SYNC: '0', PATH: process.env.PATH },
      signal: stop.signal,
      notice: (message) => {
        if (/failed|error/i.test(message)) process.stderr.write(`${message}\n`);
      },
      resolveHarnessOptions,
    },
  );
  try {
    const { headlessHub: hub, url } = await Promise.race([
      ready,
      running.then((): never => {
        throw new Error('Server stopped before listening');
      }),
    ]);
    const shape = process.env.PROBE_SHAPE ?? 'empty';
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
      let peakRss = process.memoryUsage.rss();
      const sampler = setInterval(() => {
        peakRss = Math.max(peakRss, process.memoryUsage.rss());
      }, 5);
      try {
        await (
          await runtime.submitPrompt('Reply ok.')
        ).settled;
      } finally {
        clearInterval(sampler);
        socket?.terminate();
      }
      const turnMs = performance.now() - submit;
      const postTurn = sampleMemory();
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
        const sample = { ...(await retained()), ...sqlite.sample() };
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
        let peakRss = before.rss;
        const sampler = setInterval(() => {
          peakRss = Math.max(peakRss, process.memoryUsage.rss());
        }, 5);
        try {
          await Promise.all(
            ids.slice(0, count).map(async (id) => {
              const turn = await hub.runtime(id)!.submitPrompt('Replay ' + id);
              await turn.settled;
            }),
          );
        } finally {
          clearInterval(sampler);
        }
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
    stop.abort();
    spy.mockRestore();
    await Promise.all([running, model.close()]);
    sqlite.dispose();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
}, 1800000);
