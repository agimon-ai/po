import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { globalPoConfigDirectory } from '@agimon-ai/po-config';
import {
  createProtocolClient,
  PoSessionContract,
  webSocketLink,
  type WebSocketLike,
} from '@agimon-ai/po-core/sessionProtocol';
import { initializeRuntimeEnvironment } from '@agimon-ai/po-host-node/runtimeEnvironment';
import { chromium } from '@playwright/test';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';

import {
  installPoFixturePackages,
  writeContentProvenance,
} from '../../../../cli/po-cli/tests/support/installPoFixturePackages.js';
import { startHeadless, type HeadlessProcess } from '../../src/adapters/headlessProcess';
import { serveWeb } from '../../src/adapters/httpServer';
import { createNodeHeadlessProcessHost } from '../../src/bin/headlessProcessHost';
import { createNodeWebServerHost } from '../../src/bin/webServerHost';

const realEntry = path.join(
  path.dirname(createRequire(import.meta.url).resolve('@agimon-ai/po-cli/package.json')),
  'dist',
  'bin',
  'serve.mjs',
);

function linkDependencies(source: string, modules: string): void {
  fs.mkdirSync(modules);
  if (!fs.existsSync(source)) return;
  for (const dependency of fs.readdirSync(source)) {
    if (!dependency.startsWith('.'))
      fs.symlinkSync(path.join(source, dependency), path.join(modules, dependency), 'dir');
  }
}

function installServerPackages(root: string): void {
  installPoFixturePackages(root);
  // Snapshots belong to the disposable package, not the checkout's node_modules.
  const scope = path.join(root, 'node_modules/@agimon-ai');
  for (const name of fs.readdirSync(scope)) {
    const modules = path.join(scope, name, 'node_modules');
    const source = fs.readlinkSync(modules);
    fs.unlinkSync(modules);
    linkDependencies(source, modules);
  }
  // Protected host services must load the executable's own server entries, not payload copies.
  const poRequire = createRequire(realEntry);
  const fixtureRequire = createRequire(path.join(root, 'package.json'));
  for (const name of [
    '@agimon-ai/po-db',
    '@agimon-ai/po-profile',
    '@agimon-ai/po-environment',
    '@agimon-ai/po-vault',
    '@agimon-ai/po-mode',
  ]) {
    const target = path.join(root, 'node_modules', name);
    fs.rmSync(target, { recursive: true });
    fs.symlinkSync(path.dirname(poRequire.resolve(name + '/package.json')), target, 'dir');
    const entry = name + '/extensions/server';
    expect(fs.realpathSync(fixtureRequire.resolve(entry).replace(/\.cjs$/, '.mjs'))).toBe(
      fs.realpathSync(poRequire.resolve(entry).replace(/\.cjs$/, '.mjs')),
    );
  }
}

/**
 * Fixture packages live outside the workspace, so they import po-core and effect by file URL, resolved
 * through the real po build so the plugin shares the server's Effect instance.
 */
function fixturePrelude(): string {
  const poRequire = createRequire(realEntry);
  const abi = poRequire.resolve('@agimon-ai/po-core/pluginAbi').replace(/\.cjs$/, '.mjs');
  const serverPlugin = poRequire.resolve('@agimon-ai/po-core/serverPlugin').replace(/\.cjs$/, '.mjs');
  const effectRequire = createRequire(abi);
  const effect = path.join(path.dirname(effectRequire.resolve('effect/package.json')), 'dist', 'index.js');
  return [
    `import { Effect } from ${JSON.stringify(pathToFileURL(effect).href)};`,
    `import { defineEffectServerPlugin, defineRoot } from ${JSON.stringify(pathToFileURL(abi).href)};`,
    `import { defineServiceContract, PO_SERVER_SCOPE_CONTRACT } from ${JSON.stringify(pathToFileURL(serverPlugin).href)};`,
    '',
  ].join('\n');
}

/** A host plugin whose one root runs `body` (a generator body yielding Effects) when it mounts. */
function hostFixturePlugin(exportName: string, name: string, body: string): string {
  return `export const ${exportName} = defineEffectServerPlugin({
  name: ${JSON.stringify(name)},
  host: { roots: [defineRoot(Effect.gen(function* () {
${body}
  }))], contributions: {} },
});
export default ${exportName};
`;
}

/** The host agent's own Po variables must not reach the server under test or point cleanup at the live registry. */
function cleanEnvironment(): NodeJS.ProcessEnv {
  // Keep the fixture's installed packages stable across server restarts.
  return {
    ...Object.fromEntries(
      Object.entries(process.env).filter(
        ([name]) => !name.startsWith('PO_') && !name.startsWith('LOG_SINK_') && name !== 'PI_CODING_AGENT_DIR',
      ),
    ),
    PO_AUTO_SYNC: '0',
  };
}

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const address = probe.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

function serverPids(port: number): number[] {
  try {
    return execFileSync('pgrep', ['-f', `serve.mjs.*--web ${String(port)}`], { encoding: 'utf8' })
      .split('\n')
      .filter((line) => line !== '')
      .map(Number);
  } catch (error) {
    // pgrep exits with 1 for no matching processes during a restart.
    if (error instanceof Error && 'status' in error && error.status === 1) return [];
    throw error;
  }
}

async function waitFor<T>(probe: () => Promise<T | undefined>, timeoutMs: number): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await probe().catch(() => undefined);
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`condition not met within ${String(timeoutMs)}ms`);
}

// Allowlisted timing only: never log headers, request/response bodies, tokens or environment.
function trace(phase: string, fields: Record<string, string | number> = {}): void {
  console.info('[real-restart]', JSON.stringify({ at: new Date().toISOString(), phase, ...fields }));
}

async function tracedFetch(url: string, init?: RequestInit): Promise<Response> {
  const started = Date.now();
  const fields = { method: init?.method ?? 'GET', path: new URL(url).pathname };
  trace('http.begin', fields);
  try {
    const response = await fetch(url, init);
    trace('http.headers', { ...fields, status: response.status, elapsedMs: Date.now() - started });
    return response;
  } catch (error) {
    trace('http.failed', {
      ...fields,
      error: error instanceof Error ? error.name : 'unknown',
      elapsedMs: Date.now() - started,
    });
    throw error instanceof Error ? error : new Error('fetch failed', { cause: error });
  }
}

interface RealServer {
  readonly home: string;
  readonly globalConfig: string;
  readonly workspace: string;
  readonly port: number;
  readonly url: string;
  readonly notices: string[];
  api(pathname: string, init?: RequestInit): Promise<Response>;
  createSession(): Promise<string>;
  /** Every session the server lists, over every workspace it knows. */
  sessions(): Promise<{ id: string; workspaceId: string; dormant?: boolean }[]>;
  restartedPid(previous: number): Promise<number>;
}

describe.skipIf(!fs.existsSync(realEntry))('startHeadless with the real po-server', () => {
  let pendingModel: ReturnType<typeof createServer> | undefined;
  let headless: HeadlessProcess | undefined;
  let home: string | undefined;
  let collectorHome: string | undefined;
  let collectorEnvironment: NodeJS.ProcessEnv | undefined;
  const testCwd = process.cwd();

  // Collector shutdown needs the live server's registry, so call this before closing the server.
  function stopCollector(): void {
    if (!headless || !collectorHome) return;
    const cli = createRequire(realEntry).resolve('@agimon-ai/po-logsink/cli');
    execFileSync(process.execPath, [cli, 'stop', '--global'], {
      cwd: collectorHome,
      env: { ...collectorEnvironment, HOME: collectorHome, USERPROFILE: collectorHome },
      timeout: 15_000,
    });
  }

  // Removing both disposable package trees took 72s during concurrent packed tests.
  // Keep the independent 5s server stop and 15s collector deadlines.
  afterEach(async () => {
    try {
      try {
        stopCollector();
      } finally {
        trace('close.begin');
        await headless?.close();
        trace('close.end');
      }
    } finally {
      pendingModel?.close();
      pendingModel = undefined;
      headless = undefined;
      process.chdir(testCwd);
      if (home !== undefined) {
        await fs.promises.rm(home, { force: true, recursive: true, maxRetries: 5, retryDelay: 100 });
      }
      home = undefined;
      collectorHome = undefined;
    }
  }, 150_000);

  // Keep a model request open until the crash. Idle sessions do not enter the recovery journal.
  let requests = 0;
  async function pendingModelUrl(): Promise<string> {
    const model = createServer((socket) => {
      socket.once('data', () => requests++);
      socket.resume();
    });
    pendingModel = model;
    await new Promise<void>((resolve) => model.listen(0, '127.0.0.1', resolve));
    const address = model.address();
    if (!address || typeof address === 'string') throw new Error('Missing model address');
    return 'http://127.0.0.1:' + String(address.port) + '/v1';
  }

  async function startWork(server: RealServer, ...ids: string[]): Promise<void> {
    const client = createProtocolClient({
      name: 'restart-test',
      openLink: async () => {
        const socket = new WebSocket(server.url.replace('http:', 'ws:') + '/api/ws?token=' + headless!.token);
        const link = webSocketLink(socket as unknown as WebSocketLike);
        await new Promise<void>((resolve, reject) => {
          socket.once('open', resolve);
          socket.once('error', reject);
        });
        return link;
      },
    });
    try {
      await client.connect();
      const expectedRequests = requests + ids.length;
      for (const sessionId of ids) {
        const session = await client.get(PoSessionContract, { sessionId });
        await session.prompt({ text: 'Work until interrupted', requestId: crypto.randomUUID(), waitFor: 'accepted' });
        session.release();
      }
      // Admission alone does not mean the model has started the turn.
      await waitFor(async () => (requests >= expectedRequests ? true : undefined), 10_000);
      const file = path.join(server.globalConfig, 'agent/server/recycle.json');
      await waitFor(async () => {
        const state = JSON.parse(await fs.promises.readFile(file, 'utf8')) as { sessionIds: string[] };
        return ids.every((id) => state.sessionIds.includes(id)) ? state : undefined;
      }, 10_000);
    } finally {
      client.dispose();
    }
  }

  /**
   * Starts the real po-server in a fresh HOME with no layers installed: it seeds that HOME,
   * keeps one preset (`presetsYaml`), and runs from a throwaway repository rather than
   * this checkout and its .po config.
   */
  async function startRealServer(options: {
    presetsYaml: string;
    modelBaseUrl?: string;
    namedEnvironment?: 'dev' | 'test' | 'staging';
    environment?: NodeJS.ProcessEnv;
    seed?: (globalConfig: string) => void;
  }): Promise<RealServer> {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-real-headless-')));
    home = root;
    collectorHome = options.namedEnvironment === undefined ? root : path.join(root, 'host-home');
    fs.mkdirSync(collectorHome, { recursive: true });
    const environment: NodeJS.ProcessEnv = { ...cleanEnvironment(), HOME: collectorHome, ...options.environment };
    let cli = path.join(path.dirname(path.dirname(realEntry)), 'bin', 'cli.mjs');
    if (options.namedEnvironment !== undefined) {
      fs.writeFileSync(path.join(root, 'pnpm-workspace.yaml'), 'packages: [packages/*/*]\n');
      const sourceCli = path.dirname(path.dirname(path.dirname(realEntry)));
      const checkoutCli = path.join(root, 'packages/cli/po-cli');
      const checkoutWeb = path.join(root, 'packages/clients/po-web');
      fs.mkdirSync(checkoutCli, { recursive: true });
      fs.mkdirSync(checkoutWeb, { recursive: true });
      fs.copyFileSync(path.join(sourceCli, 'package.json'), path.join(checkoutCli, 'package.json'));
      fs.cpSync(path.join(sourceCli, 'dist'), path.join(checkoutCli, 'dist'), { recursive: true });
      fs.cpSync(path.join(sourceCli, 'locales'), path.join(checkoutCli, 'locales'), { recursive: true });
      linkDependencies(path.join(sourceCli, 'node_modules'), path.join(checkoutCli, 'node_modules'));
      // Named reloads bundle the web shell with the selected foundation plugins.
      const sourceWeb = path.resolve(import.meta.dirname, '../..');
      fs.copyFileSync(path.join(sourceWeb, 'package.json'), path.join(checkoutWeb, 'package.json'));
      fs.cpSync(path.join(sourceWeb, 'src'), path.join(checkoutWeb, 'src'), { recursive: true });
      fs.cpSync(path.join(sourceWeb, 'locales'), path.join(checkoutWeb, 'locales'), { recursive: true });
      linkDependencies(path.join(sourceWeb, 'node_modules'), path.join(checkoutWeb, 'node_modules'));
      cli = path.join(checkoutCli, 'dist/bin/cli.mjs');
      initializeRuntimeEnvironment(pathToFileURL(cli).href, {
        argv: ['node', cli, '--environment', options.namedEnvironment],
        env: environment,
        cwd: root,
        homeDir: collectorHome,
      });
    }
    collectorEnvironment = environment;
    trace('fixture.begin');
    installServerPackages(root);
    trace('init.begin');
    execFileSync(process.execPath, [cli, 'init'], { cwd: root, env: environment });
    trace('init.end');
    const globalConfig = globalPoConfigDirectory(collectorHome, environment, path);
    fs.writeFileSync(path.join(globalConfig, 'presets.yaml'), options.presetsYaml);
    options.seed?.(globalConfig);
    // A session needs a resolvable model; only turn tests provide a listening endpoint.
    // Po's bins pin PI_CODING_AGENT_DIR to <HOME>/.po/agent, so models.json must live there.
    const agentDir = path.join(globalConfig, 'agent');
    fs.mkdirSync(agentDir, { recursive: true });
    fs.writeFileSync(
      path.join(agentDir, 'models.json'),
      JSON.stringify({
        providers: {
          unused: {
            baseUrl: options.modelBaseUrl ?? 'http://127.0.0.1:9/v1',
            api: 'openai-completions',
            apiKey: 'unused',
            models: [{ id: 'unused' }],
          },
        },
      }),
    );
    fs.appendFileSync(path.join(globalConfig, 'config.yaml'), '\nmodels:\n  default: unused/unused\n');
    const workspace = path.join(root, 'workspace');
    fs.mkdirSync(workspace);
    installServerPackages(workspace);
    execFileSync('git', ['init', '-q'], { cwd: workspace });
    process.chdir(workspace);
    const port = await freePort();
    const url = `http://127.0.0.1:${String(port)}`;
    const notices: string[] = [];
    trace('start.begin', { port });
    headless = await startHeadless({
      host: createNodeHeadlessProcessHost(),
      url,
      environment: {
        ...environment,
        PI_CODING_AGENT_DIR: agentDir,
        PO_SERVER_COMMAND: environment.PO_SERVER_COMMAND ?? realEntry,
      },
      onNotice: (message) => {
        notices.push(message);
        const kind = message.includes('SIGKILL')
          ? 'killed'
          : message.includes('recycled')
            ? 'recycled'
            : message.startsWith('headless server on ')
              ? 'ready'
              : 'other';
        trace('notice', { kind, pids: serverPids(port).join(',') });
      },
      restart: { backoffMs: [100], crashLoopLimit: 5, crashLoopWindowMs: 60_000 },
    });
    trace('start.end', { port });
    expect(headless.url).toBe(url);
    expect((await tracedFetch(`${url}/api/health`)).ok).toBe(true);
    const api = async (pathname: string, init: RequestInit = {}): Promise<Response> =>
      await tracedFetch(`${url}${pathname}`, {
        ...init,
        headers: { authorization: `Bearer ${headless!.token}`, 'content-type': 'application/json' },
      });
    return {
      home: root,
      globalConfig,
      workspace,
      port,
      url,
      notices,
      api,
      async createSession() {
        const created = await api('/api/sessions', { method: 'POST', body: JSON.stringify({ cwd: workspace }) });
        expect(created.status, created.status === 201 ? '' : await created.text()).toBe(201);
        return ((await created.json()) as { sessionId: string }).sessionId;
      },
      async sessions() {
        const { workspaces } = (await (await api('/api/workspaces')).json()) as { workspaces: { id: string }[] };
        const results = await Promise.all(
          workspaces.map(async ({ id }) => {
            const response = await api(`/api/workspaces/${encodeURIComponent(id)}/sessions`);
            return ((await response.json()) as { sessions: { id: string; workspaceId: string; dormant?: boolean }[] })
              .sessions;
          }),
        );
        return results.flat();
      },
      async restartedPid(previous) {
        trace('restart.begin', { previous });
        const pid = await waitFor(async () => {
          const next = serverPids(port).find((candidate) => candidate !== previous);
          if (next === undefined) return undefined;
          return (await tracedFetch(`${url}/api/health`)).ok ? next : undefined;
        }, 60_000);
        trace('restart.end', { previous, pid });
        return pid;
      },
    };
  }

  const recycleFiles = (root: string): string =>
    execFileSync('find', [root, '-name', 'node_modules', '-prune', '-o', '-name', 'recycle.json', '-print'], {
      encoding: 'utf8',
    });

  it('wakes a stopped session on browser Send and reads a directory before replying once', async () => {
    const prompt = 'List the wake directory please';
    const reply = 'Dormant read complete';
    // Load the CLI test fixture at runtime, outside po-web's TypeScript rootDir.
    const fixture = new URL('../../../../cli/po-cli/tests/system/support/scriptedModel.ts', import.meta.url);
    const { startScriptedModel } = await import(fixture.href);
    const model: {
      baseUrl: string;
      requests: { toolNames: string[]; messages: { role: string; content: unknown }[] }[];
      waitForRequests(count: number): Promise<unknown>;
      close(): Promise<void>;
    } = await startScriptedModel([
      { toolCalls: [{ id: 'call_read', name: 'ls', arguments: { path: 'wake' } }] },
      { content: reply },
    ]);
    let web: Awaited<ReturnType<typeof serveWeb>> | undefined;
    let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
    try {
      const server = await startRealServer({
        presetsYaml: 'defaultPreset: bare\npreset:\n  bare:\n    description: Browser wake.\n    layers: []\n',
        modelBaseUrl: model.baseUrl,
      });
      fs.mkdirSync(path.join(server.workspace, 'wake'));
      fs.writeFileSync(path.join(server.workspace, 'wake', 'wake-file-marker.txt'), '');
      const sessionId = await server.createSession();
      const { workspaces } = (await (await server.api('/api/workspaces')).json()) as {
        workspaces: { id: string; root: string }[];
      };
      const workspace = workspaces.find((item) => item.root === server.workspace)!;
      const route = '/api/workspaces/' + encodeURIComponent(workspace.id) + '/sessions/' + sessionId;
      web = await serveWeb({
        port: 0,
        assetsDir: path.resolve(import.meta.dirname, '../../dist/web'),
        headlessUrl: server.url,
        headlessToken: headless!.token,
        webHost: createNodeWebServerHost(),
      });
      browser = await chromium.launch({ args: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
      const page = await browser.newPage();
      let revives = 0;
      let sends = 0;
      page.on('request', (request) => {
        if (request.url().endsWith(route + '/revive')) revives++;
        if (request.url().endsWith(route + '/submit')) sends++;
      });
      await page.goto(web.url + '/session/' + sessionId);
      // Keep the same browser tab across the server restart.
      await page.getByTestId('composer-input').waitFor();
      const [pid] = serverPids(server.port);
      expect(pid).toBeGreaterThan(0);
      process.kill(pid!, 'SIGTERM');
      await server.restartedPid(pid!);
      // The rail labels dormant sessions idle. Check dormancy at the host, not by display copy.
      await expect
        .poll(async () => (await server.sessions()).find((record) => record.id === sessionId)?.dormant, {
          timeout: 15_000,
        })
        .toBe(true);
      await page.getByTestId('session-card-' + sessionId).waitFor({ timeout: 15_000 });
      await page.getByTestId('composer-input').fill(prompt, { timeout: 15_000 });
      expect((await server.sessions()).find((record) => record.id === sessionId)?.dormant).toBe(true);
      expect(revives).toBe(0);
      await page.getByTestId('composer-send').click();
      await model.waitForRequests(2);
      expect(
        model.requests[0]?.messages.filter(
          (message) => message.role === 'user' && JSON.stringify(message.content).includes(prompt),
        ),
      ).toHaveLength(1);
      expect(model.requests[0]?.toolNames).toContain('ls');
      expect(model.requests[1]?.messages.filter((message) => message.role === 'tool')).toEqual([
        { role: 'tool', content: 'wake-file-marker.txt' },
      ]);
      const answer = page.getByText(reply, { exact: true });
      await answer.waitFor({ timeout: 15_000 });
      expect(await answer.count()).toBe(1);
      expect(revives).toBe(0);
      expect(sends).toBe(1);
      expect(model.requests).toHaveLength(2);
    } finally {
      await browser?.close();
      await web?.close();
      await model.close();
    }
  }, 120_000);

  it('restores crashed sessions twice, pauses a crash loop, and clears intent on normal quit', async () => {
    const server = await startRealServer({
      modelBaseUrl: await pendingModelUrl(),
      presetsYaml: 'defaultPreset: bare\npreset:\n  bare:\n    description: Restart test.\n    layers: []\n',
    });
    const sessionId = await server.createSession();
    expect((await server.sessions()).find((session) => session.id === sessionId)?.dormant).not.toBe(true);

    await startWork(server, sessionId);
    const [pid] = serverPids(server.port);
    expect(pid).toBeGreaterThan(0);
    process.kill(pid!, 'SIGKILL');

    expect(await server.restartedPid(pid!)).not.toBe(pid);
    expect(server.notices.some((notice) => notice.includes('signal SIGKILL'))).toBe(true);
    await waitFor(
      async () => (await server.sessions()).find((session) => session.id === sessionId && session.dormant !== true),
      30_000,
    );
    await startWork(server, sessionId);
    const recoveryFile = recycleFiles(server.home).trim();
    // The server writes this file in the background, so session state can be visible before the write lands.
    const recoveryState = () => JSON.parse(fs.readFileSync(recoveryFile, 'utf8')) as unknown;
    await expect.poll(recoveryState, { timeout: 15_000 }).toMatchObject({ kind: 'live', sessionIds: [sessionId] });
    for (let crash = 2; crash <= 3; crash++) {
      if (crash === 3) await startWork(server, sessionId);
      const [previous] = serverPids(server.port);
      process.kill(previous!, 'SIGKILL');
      await server.restartedPid(previous!);
      await waitFor(
        async () =>
          (await server.sessions()).find(
            (session) => session.id === sessionId && (session.dormant === true) === (crash === 3),
          ),
        30_000,
      );
    }
    await expect.poll(recoveryState, { timeout: 15_000 }).toMatchObject({ kind: 'live', sessionIds: [] });
    const workspaces = (await (await server.api('/api/workspaces')).json()) as { workspaces: { id: string }[] };
    const workspaceId = workspaces.workspaces[0]!.id;
    const wake = () =>
      server.api(`/api/workspaces/${encodeURIComponent(workspaceId)}/sessions/${sessionId}/revive`, { method: 'POST' });
    const wakes = await Promise.all([wake(), wake()]);
    expect(wakes.map((response) => response.status)).toEqual([200, 200]);
    expect((await server.sessions()).find((session) => session.id === sessionId)?.dormant).not.toBe(true);
    stopCollector();
    await headless!.close();
    headless = undefined;
    expect(recycleFiles(server.home)).toBe('');
  }, 180_000);

  it('keeps workspace-free working folders through restart, revival and shared-history resume', async () => {
    const server = await startRealServer({
      modelBaseUrl: await pendingModelUrl(),
      presetsYaml: 'defaultPreset: bare\npreset:\n  bare:\n    description: Workspace-free test.\n    layers: []\n',
    });
    // A workspace-free session must compose from global configuration, not this launch repository.
    fs.mkdirSync(path.join(server.workspace, '.po'), { recursive: true });
    fs.writeFileSync(path.join(server.workspace, '.po', 'presets.yaml'), 'preset: invalid\n');
    const create = async (name: string) => {
      const response = await server.api('/api/sessions', { method: 'POST', body: JSON.stringify({ name }) });
      expect(response.status, response.status === 201 ? '' : await response.text()).toBe(201);
      return (await response.json()) as {
        sessionId: string;
        session: { id: string; cwd: string; workspaceId: string };
        workspace: { id: string; root: string; kind: string };
      };
    };
    const [first, second] = await Promise.all([create('Weekend'), create('Travel')]);
    expect(first.workspace.kind).toBe('session');
    expect(second.workspace).toEqual(first.workspace);
    expect(first.session.workspaceId).toBe(first.workspace.id);
    expect(first.session.cwd).not.toBe(second.session.cwd);
    expect(path.dirname(first.session.cwd)).toBe(first.workspace.root);
    expect(path.dirname(second.session.cwd)).toBe(first.workspace.root);
    expect(first.workspace.root.startsWith(`${fs.realpathSync(server.home)}${path.sep}`)).toBe(true);
    expect(first.workspace.root).not.toBe(server.workspace);
    expect(fs.statSync(path.join(first.workspace.root, '.po')).isDirectory()).toBe(true);
    expect(fs.existsSync(path.join(first.workspace.root, '.git'))).toBe(false);
    fs.writeFileSync(path.join(first.session.cwd, 'notes.txt'), 'weekend');
    fs.writeFileSync(path.join(second.session.cwd, 'notes.txt'), 'travel');
    const route = (id: string) => `/api/workspaces/${encodeURIComponent(first.workspace.id)}/sessions/${id}`;
    const read = async (id: string) => {
      const response = await server.api(route(id));
      expect(response.status).toBe(200);
      return (await response.json()) as { cwd: string };
    };
    expect(
      (
        await server.api(`/api/workspaces/${encodeURIComponent(first.workspace.id)}/sessions`, {
          method: 'POST',
          body: '{}',
        })
      ).status,
    ).toBe(409);
    expect((await server.api(`${route(first.sessionId)}/restart`, { method: 'POST' })).status).toBe(200);
    expect((await read(first.sessionId)).cwd).toBe(first.session.cwd);

    // The third rapid crash pauses auto-revival, leaving saved records available to explicit actions.
    for (let crash = 1; crash <= 3; crash++) {
      await startWork(server, first.sessionId, second.sessionId);
      const [previous] = serverPids(server.port);
      expect(previous).toBeGreaterThan(0);
      process.kill(previous!, 'SIGKILL');
      await server.restartedPid(previous!);
      await waitFor(async () => {
        const records = await server.sessions();
        return [first.sessionId, second.sessionId].every((id) =>
          records.some((record) => record.id === id && (record.dormant === true) === (crash === 3)),
        )
          ? records
          : undefined;
      }, 30_000);
    }
    const restored = (await (await server.api('/api/workspaces')).json()) as {
      workspaces: { id: string; root: string; kind?: string }[];
    };
    expect(restored.workspaces.find(({ id }) => id === first.workspace.id)).toMatchObject({
      root: first.workspace.root,
      kind: 'session',
    });
    expect((await server.api(`${route(first.sessionId)}/revive`, { method: 'POST' })).status).toBe(200);
    expect((await read(first.sessionId)).cwd).toBe(first.session.cwd);
    const history = (await (await server.api(`${route(first.sessionId)}/history`)).json()) as {
      sessions: { id: string }[];
    };
    expect(history.sessions.map(({ id }) => id)).toContain(second.sessionId);
    const resumed = await server.api(`${route(first.sessionId)}/resume`, {
      method: 'POST',
      body: JSON.stringify({ targetSessionId: second.sessionId }),
    });
    expect(resumed.status, resumed.status === 200 ? '' : await resumed.text()).toBe(200);
    expect(await resumed.json()).toEqual({ sessionId: second.sessionId });
    expect((await read(second.sessionId)).cwd).toBe(second.session.cwd);
    expect((await server.api(route(second.sessionId), { method: 'DELETE' })).status).toBe(200);
    expect(fs.readFileSync(path.join(first.session.cwd, 'notes.txt'), 'utf8')).toBe('weekend');
    expect(fs.readFileSync(path.join(second.session.cwd, 'notes.txt'), 'utf8')).toBe('travel');
  }, 180_000);

  it('projects an onboarding Home coordinator as a personal assistant with a working portrait', async () => {
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    );
    const server = await startRealServer({
      modelBaseUrl: await pendingModelUrl(),
      presetsYaml: 'defaultPreset: bare\npreset:\n  bare:\n    description: Home coordinator test.\n    layers: []\n',
      seed: (globalConfig) => {
        const directory = path.join(globalConfig, 'agents', 'po');
        fs.mkdirSync(directory, { recursive: true });
        fs.writeFileSync(path.join(directory, 'avatar.png'), png);
        fs.writeFileSync(path.join(directory, 'SOUL.md'), 'Personal assistant.');
        fs.writeFileSync(
          path.join(directory, 'profile.md'),
          '---\nname: "Po"\nicon: avatar.png\nrole: coordinator\n---\n',
        );
        fs.writeFileSync(path.join(globalConfig, 'profiles.yaml'), 'profiles:\n  roots: [agents]\n  entries: {}\n');
      },
    });
    const created = await server.api('/api/coordinators/home', {
      method: 'POST',
      body: JSON.stringify({ profile: 'po', name: 'Po' }),
    });
    expect(created.status, created.ok ? '' : await created.text()).toBe(200);
    const organization = await server.api('/api/profile-organization?name=po&origin=personal&sourceId=files');
    expect(organization.status).toBe(200);
    const data = await organization.json();
    const sessions = await server.sessions();
    expect(data).toMatchObject({
      workspaces: [{ kind: 'session', bots: [{ name: 'Po', coordinator: true, state: 'live' }] }],
    });
    expect(sessions).toHaveLength(1);
    const livePortrait = async () => {
      const [current] = (await server.sessions()) as {
        id: string;
        workspaceId: string;
        dormant?: boolean;
        profile?: { name: string; iconVersion?: string };
      }[];
      return current?.profile?.iconVersion && !current.dormant ? current : undefined;
    };
    const session = await waitFor(livePortrait, 10_000);
    expect(session.profile).toMatchObject({ name: 'po', iconVersion: expect.any(String) });
    const image = await server.api(
      `/api/workspaces/${session.workspaceId}/sessions/${session.id}/avatar?v=${session.profile?.iconVersion}`,
    );
    expect(image.status).toBe(200);
    expect(Buffer.from(await image.arrayBuffer())).toEqual(png);
    await startWork(server, session.id);
    const [pid] = serverPids(server.port);
    expect(pid).toBeGreaterThan(0);
    process.kill(pid!, 'SIGKILL');
    await server.restartedPid(pid!);
    const restored = await waitFor(livePortrait, 30_000);
    expect(restored).toMatchObject({ id: session.id, workspaceId: session.workspaceId, profile: session.profile });
    const restoredImage = await server.api(
      `/api/workspaces/${session.workspaceId}/sessions/${session.id}/avatar?v=${session.profile?.iconVersion}`,
    );
    expect(restoredImage.status).toBe(200);
    expect(Buffer.from(await restoredImage.arrayBuffer())).toEqual(png);
  }, 90_000);

  it('retries a delayed bot profile after restart without losing identity or blocking the next bot', async () => {
    const server = await startRealServer({
      modelBaseUrl: await pendingModelUrl(),
      presetsYaml: [
        'defaultPreset: bare',
        'layers:',
        '  profiles:',
        '    packages: [./delayed-profile-plugin]',
        'preset:',
        '  bare:',
        '    description: Delayed profile restart test.',
        '    layers: [profiles]',
        '',
      ].join('\n'),
      seed: (globalConfig) => {
        const directory = path.join(globalConfig, 'delayed-profile-plugin');
        fs.mkdirSync(directory);
        fs.writeFileSync(path.join(directory, 'published'), 'ready');
        fs.writeFileSync(
          path.join(directory, 'package.json'),
          JSON.stringify({
            name: 'delayed-profile-plugin',
            type: 'module',
            exports: { './extensions/server': './server.mjs', './package.json': './package.json' },
            poServer: { entry: './server.mjs', dist: './server.mjs', scopes: ['host'] },
          }),
        );
        // The gate is owned by the test, not a slow network or a startup-relative timer.
        fs.writeFileSync(
          path.join(directory, 'server.mjs'),
          `${fixturePrelude()}import fs from 'node:fs';
const published = ${JSON.stringify(path.join(directory, 'published'))};
const waiting = ${JSON.stringify(path.join(directory, 'waiting'))};
const profile = (name) => ({ name, source: 'restart-fixture:' + name, files: { 'SOUL.md': name + ' persona.' } });
const PROFILE_SOURCES = defineServiceContract()('po/profile-sources', { scope: 'host', description: 'Profile sources.' });
${hostFixturePlugin(
  'delayedProfilePlugin',
  'delayed-profile-plugin',
  `    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    const stop = scope.follow(PROFILE_SOURCES, (sources) =>
      sources.register('restart-fixture', {
        list: () => [profile('available'), ...(fs.existsSync(published) ? [profile('delayed')] : [])],
        ready: async (_scope, signal) => {
          if (!fs.existsSync(waiting)) fs.writeFileSync(waiting, String(Date.now()));
          while (!fs.existsSync(published)) {
            signal.throwIfAborted();
            await new Promise((resolve) => setTimeout(resolve, 25));
          }
        },
      }),
    );
    yield* Effect.addFinalizer(() => Effect.sync(stop));`,
)}
`,
        );
      },
    });
    const directory = path.join(server.globalConfig, 'delayed-profile-plugin');
    const createBot = async (profile: string): Promise<string> => {
      const response = await server.api('/api/sessions', {
        method: 'POST',
        body: JSON.stringify({ cwd: server.workspace, selection: { profile }, bot: true }),
      });
      expect(response.status, response.status === 201 ? '' : await response.text()).toBe(201);
      return ((await response.json()) as { sessionId: string }).sessionId;
    };
    // Creation order matters: recovery must get past the missing first profile to reach the second bot.
    const delayed = await createBot('delayed');
    const available = await createBot('available');
    const sessions = async () =>
      (await server.sessions()) as {
        id: string;
        dormant?: boolean;
        profile?: { name: string };
        bot?: { wakePeriodMs?: number };
      }[];
    const before = await sessions();
    expect(before).toHaveLength(2);
    expect(before.every(({ dormant }) => dormant !== true)).toBe(true);
    expect(before.find(({ id }) => id === delayed)).toMatchObject({ profile: { name: 'delayed' }, bot: {} });
    expect(before.find(({ id }) => id === available)).toMatchObject({ profile: { name: 'available' }, bot: {} });

    await startWork(server, delayed, available);
    fs.rmSync(path.join(directory, 'published'));
    fs.rmSync(path.join(directory, 'waiting'), { force: true });
    const [pid] = serverPids(server.port);
    expect(pid).toBeGreaterThan(0);
    process.kill(pid!, 'SIGKILL');
    await server.restartedPid(pid!);
    const waitingSince = await waitFor(async () => {
      const marker = path.join(directory, 'waiting');
      return fs.existsSync(marker) ? Number(fs.readFileSync(marker, 'utf8')) : undefined;
    }, 30_000);
    // Real process time must pass the old ten-second deadline before the source can publish.
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, waitingSince + 11_000 - Date.now())));
    const partial = await waitFor(async () => {
      const records = await sessions();
      return records.some(({ id, dormant }) => id === available && dormant !== true) ? records : undefined;
    }, 30_000);
    expect(partial).toHaveLength(2);
    expect(partial.find(({ id }) => id === available)).toMatchObject({ profile: { name: 'available' }, bot: {} });
    expect(partial.find(({ id }) => id === delayed)).toMatchObject({ dormant: true, bot: {} });

    fs.writeFileSync(path.join(directory, 'published'), 'ready');
    const recovered = await waitFor(async () => {
      const records = await sessions();
      return records.some(({ id, dormant }) => id === delayed && dormant !== true) ? records : undefined;
    }, 30_000);
    expect(recovered).toHaveLength(2);
    expect(recovered.map(({ id }) => id).sort()).toEqual([delayed, available].sort());
    expect(recovered.find(({ id }) => id === delayed)).toMatchObject({ profile: { name: 'delayed' }, bot: {} });
    expect(recovered.find(({ id }) => id === available)).toMatchObject({ profile: { name: 'available' }, bot: {} });
  }, 180_000);

  it('recycles at idle once a package version is superseded and keeps idle sessions available for revival', async () => {
    // One host server plugin from a local package; rewriting its build supersedes a version.
    const plugin = (globalConfig: string) => path.join(globalConfig, 'reload-plugin', 'dist', 'server.mjs');
    // The host installs a default export only when it is an Effect server plugin.
    const pluginSource = (version: number) =>
      `${fixturePrelude()}export const version = ${String(version)};\n${hostFixturePlugin('reloadPlugin', 'reload-plugin', '    yield* Effect.void;')}`;
    const server = await startRealServer({
      presetsYaml: [
        'defaultPreset: bare',
        'layers:',
        '  reload:',
        '    packages: [./reload-plugin]',
        'preset:',
        '  bare:',
        '    description: Restart test.',
        '    layers: [reload]',
        '',
      ].join('\n'),
      seed: (globalConfig) => {
        fs.mkdirSync(path.dirname(plugin(globalConfig)), { recursive: true });
        fs.writeFileSync(
          path.join(globalConfig, 'reload-plugin', 'package.json'),
          JSON.stringify({
            name: 'reload-plugin',
            type: 'module',
            exports: { './extensions/server': './dist/server.mjs', './package.json': './package.json' },
            poServer: { entry: './dist/server.mjs', dist: './dist/server.mjs', scopes: ['host'] },
          }),
        );
        fs.writeFileSync(plugin(globalConfig), pluginSource(1));
      },
      // One superseded version is enough; the debounce lets the second session finish opening.
      environment: { PO_IDLE_RESTART_LIMIT: '1', PO_IDLE_RESTART_DEBOUNCE_MS: '5000' },
    });
    const first = await server.createSession();
    const [pid] = serverPids(server.port);
    expect(pid).toBeGreaterThan(0);

    fs.writeFileSync(plugin(server.globalConfig), pluginSource(2));
    // Session creation is the reload checkpoint that notices the new version.
    const second = await server.createSession();

    expect(await server.restartedPid(pid!)).not.toBe(pid);
    expect(server.notices).toContain('headless server recycled; restarting it');
    // Idle sessions survive in the catalog, but only unfinished work restarts automatically.
    const saved = await server.sessions();
    for (const id of [first, second]) {
      const record = saved.find((session) => session.id === id);
      expect(record?.dormant).toBe(true);
      const route = '/api/workspaces/' + encodeURIComponent(record!.workspaceId) + '/sessions/' + id;
      expect((await server.api(route + '/revive', { method: 'POST' })).status).toBe(200);
    }
    const live = await waitFor(async () => {
      const sessions = await server.sessions();
      return [first, second].every((id) => sessions.some((session) => session.id === id && session.dormant !== true))
        ? sessions
        : undefined;
    }, 30_000);
    expect(live.map((session) => session.id)).toEqual(expect.arrayContaining([first, second]));
    const recovery = JSON.parse(fs.readFileSync(recycleFiles(server.home).trim(), 'utf8')) as {
      kind: string;
      sessionIds: string[];
    };
    expect(recovery.kind).toBe('live');
    expect(recovery.sessionIds).toEqual([]);
  }, 180_000);
  it.each(['dev', 'test', 'staging'] as const)(
    'reloads code/config and preserves %s pins through recycling',
    async (name) => {
      let globalRoot = '';
      const markerSource = (version: number) => `${fixturePrelude()}import fs from 'node:fs';
${hostFixturePlugin(
  'reloadMarker',
  'reload-marker',
  `    fs.writeFileSync(${JSON.stringify(path.join(globalRoot, 'applied.json'))}, JSON.stringify({
      version: ${String(version)}, name: process.env.PO_ENVIRONMENT, home: process.env.PO_HOME,
      root: process.env.PO_CHECKOUT_ROOT, packages: process.env.PO_CHECKOUT_PACKAGES,
      config: fs.readFileSync(${JSON.stringify(path.join(globalRoot, 'config.yaml'))}, 'utf8'),
    }));`,
)}`;
      const server = await startRealServer({
        namedEnvironment: name,
        presetsYaml:
          'defaultPreset: bare\nlayers:\n  reload:\n    packages: [./reload-marker, ./reload-controller]\npreset:\n  bare:\n    description: Named environment reload.\n    layers: [reload]\n',
        // Give the cold web composition time to publish before idle recycling starts.
        environment: {
          // Only this throwaway host invokes service.sync before reloading the marker.
          PO_AUTO_SYNC: '1',
          PO_IDLE_RESTART_LIMIT: '1',
          PO_IDLE_RESTART_DEBOUNCE_MS: '20000',
        },
        seed(globalConfig) {
          globalRoot = globalConfig;
          for (const packageName of ['reload-marker', 'reload-controller']) {
            const directory = path.join(globalConfig, packageName);
            fs.mkdirSync(directory);
            fs.writeFileSync(
              path.join(directory, 'package.json'),
              JSON.stringify({
                name: packageName,
                version: '1.0.0',
                files: ['server.mjs', 'dist'],
                type: 'module',
                exports: { './extensions/server': './server.mjs', './package.json': './package.json' },
                poServer: { entry: './server.mjs', dist: './server.mjs', scopes: ['host'] },
              }),
            );
          }
          fs.writeFileSync(path.join(globalConfig, 'reload-marker/server.mjs'), markerSource(1));
          writeContentProvenance(path.join(globalConfig, 'reload-marker'));
          fs.writeFileSync(
            path.join(globalConfig, 'reload-controller/server.mjs'),
            `${fixturePrelude()}import fs from 'node:fs';
const root = ${JSON.stringify(globalConfig)};
const SELF_IMPROVE = defineServiceContract()('po/self-improve', { scope: 'host', description: 'Self-improve.' });
${hostFixturePlugin(
  'reloadController',
  'reload-controller',
  `    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    const stop = scope.follow(SELF_IMPROVE, (service) => {
      let busy = false;
      const timer = setInterval(async () => {
        if (busy || !fs.existsSync(root + '/request.json')) return;
        busy = true;
        const request = JSON.parse(fs.readFileSync(root + '/request.json', 'utf8'));
        fs.unlinkSync(root + '/request.json');
        try {
          let result;
          if (request.kind === 'reload') {
            const target = { scope: 'host', sessionId: request.sessionId };
            await service.sync({ ...target, expectedRevisions: {} });
            const status = await service.status(target);
            const marker = status.packages.find((entry) => entry.packageName === 'reload-marker');
            if (!marker?.changed || !marker.built) throw new Error('Expected a new reload-marker revision');
            result = await service.reload({ ...target, expectedRevisions: { 'reload-marker': marker.built } });
          } else {
            result = await service.refresh({ sessionId: request.sessionId, axes: ['preset'] });
          }
          fs.writeFileSync(root + '/result.json', JSON.stringify({ ok: true, result }));
        } catch (error) {
          fs.writeFileSync(root + '/result.json', JSON.stringify({ ok: false, error: String(error), stack: error.stack }));
        } finally { busy = false; }
      }, 50);
      return () => clearInterval(timer);
    });
    yield* Effect.addFinalizer(() => Effect.sync(stop));`,
)}`,
          );
        },
      });
      const sessionId = await server.createSession();
      interface Marker {
        version: number;
        name: string;
        home: string;
        root: string;
        packages: string;
        config: string;
      }
      const marker = (): Marker => JSON.parse(fs.readFileSync(path.join(globalRoot, 'applied.json'), 'utf8')) as Marker;
      const initial = marker();
      expect(initial).toMatchObject({ version: 1, name, home: server.globalConfig, root: server.home });
      const invoke = async (kind: string): Promise<{ ok: boolean; result: { failed?: unknown[] }; error?: string }> => {
        fs.rmSync(path.join(globalRoot, 'result.json'), { force: true });
        fs.writeFileSync(path.join(globalRoot, 'request.json'), JSON.stringify({ kind, sessionId }));
        return waitFor(
          async () =>
            fs.existsSync(path.join(globalRoot, 'result.json'))
              ? (JSON.parse(fs.readFileSync(path.join(globalRoot, 'result.json'), 'utf8')) as {
                  ok: boolean;
                  result: { failed?: unknown[] };
                  error?: string;
                })
              : undefined,
          30_000,
        );
      };
      const previous = serverPids(server.port)[0]!;
      fs.writeFileSync(path.join(globalRoot, 'reload-marker/server.mjs'), markerSource(2));
      writeContentProvenance(path.join(globalRoot, 'reload-marker'));
      const reload = await invoke('reload');
      expect(reload.ok, reload.error).toBe(true);
      expect(reload.result.failed).toEqual([]);
      expect(marker().version).toBe(2);
      fs.appendFileSync(path.join(globalRoot, 'config.yaml'), '\nselection:\n  preset: bare\n');
      const refresh = await invoke('refresh');
      expect(refresh.ok, refresh.error).toBe(true);
      await server.restartedPid(previous);
      expect(server.notices).toContain('headless server recycled; restarting it');
      await waitFor(async () => (marker().config.includes('preset: bare') ? true : undefined), 30_000);
      expect(marker()).toMatchObject({ ...initial, version: 2, config: expect.stringContaining('preset: bare') });
      expect((await server.sessions()).map(({ id }) => id)).toContain(sessionId);
    },
    180_000,
  );
});
