import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as hubs from '@agimon-ai/po-core/headlessHub';
import type { ModelGatewayHostRuntime } from '@agimon-ai/po-core/modelGateway';
import type { PoEffectServerPlugin } from '@agimon-ai/po-core/pluginAbi';
import { PoServerScope, type PoServerHostService } from '@agimon-ai/po-core/serverPlugin';
import * as serverPlugins from '@agimon-ai/po-core/serverPlugin';
import * as serverLogs from '@agimon-ai/po-core/serverTelemetry';
import {
  createProtocolClient,
  createTextLink,
  PoHubContract,
  PoSessionContract,
  type SessionRef,
} from '@agimon-ai/po-core/sessionProtocol';
import * as sandboxModule from '@agimon-ai/po-core/workspaceSandboxes';
import type { PoWorkspaceSandboxes } from '@agimon-ai/po-core/workspaceSandboxes';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import * as moduleResolution from '@agimon-ai/po-host-node/moduleResolution';
import * as web from '@agimon-ai/po-host-node/webCompositions';
import * as remotes from '@agimon-ai/po-remote';
import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type Context as ModelContext,
  type Model,
} from '@earendil-works/pi-ai';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';

import * as computers from '../../src/builders/server/computerUseBinding';
import * as servers from '../../src/builders/server/headlessServer';
import * as hostModels from '../../src/builders/server/hostModelGateway';
import * as liveActivityPush from '../../src/builders/server/liveActivityPush';
import * as logSink from '../../src/builders/server/logSink';
import * as nativePush from '../../src/builders/server/nativePush';
import { runServerRuntime } from '../../src/builders/server/runtime';
import { resolveHarnessOptions } from '../../src/cli/harnessOptions';
import * as harnessLogs from '../../src/composition/runtimeLogSinkTelemetry';
import { loadSandboxDatabase, sessionIds } from '../helpers/sandboxRegistry';

/**
 * The end to end route into a real workspace container: the sandbox builds an image with the published Po CLI,
 * the real host server runtime links to it, and a session created through the host's HTTP API runs in the container.
 * Its model calls come back to a deterministic fake model on the HOST model runtime through
 * the gateway, so no credentials are used. Everything lives under a temporary HOME and PO_HOME; only containers
 * labelled for that home and volumes named for its workspace are removed afterwards. The image is kept as a cache.
 *
 * Opt in with PO_SANDBOX_REAL_BOOT=1 and a reachable engine. The workspace CLI version must exist on npm.
 */

const packageRoot = fileURLToPath(new URL('../..', import.meta.url));
const workspaceRoot = path.resolve(packageRoot, '..', '..', '..');
const sandboxPackage = path.join(workspaceRoot, 'layers', 'dev', 'po-sandbox');
// The real user's engine configuration (context and socket), never the real Po home.
const dockerEnvironment: Record<string, string> = {
  DOCKER_CONFIG: process.env.DOCKER_CONFIG ?? path.join(os.userInfo().homedir, '.docker'),
  ...(process.env.DOCKER_HOST === undefined ? {} : { DOCKER_HOST: process.env.DOCKER_HOST }),
};
const ready =
  process.env.PO_SANDBOX_REAL_BOOT === '1' &&
  spawnSync('docker', ['info'], { env: { ...process.env, ...dockerEnvironment } }).status === 0;
const distribution = {
  version: (JSON.parse(fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf8')) as { version: string }).version,
  catalogPackages: ['@agimon-ai/po-read', '@agimon-ai/po-runner', '@agimon-ai/po-task'],
};

const DEADLINE_MS = 240_000;
const TOKEN = 'host-token';

/** The po-sandbox plugin, from its source: the host composition would load it from the global scope. */
async function sandboxPlugin(): Promise<PoEffectServerPlugin> {
  const module = (await import(path.join(sandboxPackage, 'generated', 'server.ts'))) as {
    serverPlugin: PoEffectServerPlugin;
  };
  return module.serverPlugin;
}

/** The labels and volume names the po-sandbox plan gives a workspace's container. */
async function workspacePlan(): Promise<{
  WORKSPACE_LABEL: string;
  volumeName(workspaceId: string, purpose: 'runtime' | 'git' | 'home'): string;
  sandboxDirectory(poHome: string, workspaceId: string): string;
}> {
  return (await import(path.join(sandboxPackage, 'src', 'services', 'workspacePlan', 'index.ts'))) as never;
}

async function poll<T>(
  probe: () => Promise<T | undefined> | T | undefined,
  what: string,
  ms = DEADLINE_MS,
): Promise<T> {
  const until = Date.now() + ms;
  let last: unknown;
  while (Date.now() < until) {
    try {
      const value = await probe();
      if (value !== undefined) return value;
    } catch (error) {
      last = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(
    `${what} did not happen in ${ms}ms${last === undefined ? '' : `: ${last instanceof Error ? last.message : JSON.stringify(last)}`}`,
  );
}

const FAKE_MODEL = {
  id: 'echo',
  name: 'Echo',
  api: 'openai-responses',
  provider: 'fake',
  baseUrl: '',
  reasoning: false,
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 100_000,
  maxTokens: 1_000,
} as unknown as Model<Api>;
const usage = {
  input: 1,
  output: 1,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 2,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/** The host's model runtime: one fake provider that streams `ECHO-<n>,` chunks, slowly when asked to. */
function fakeHostModels() {
  const calls: { aborted: boolean; tools: string[] }[] = [];
  let slow = false;
  const run = (_model: Model<Api>, context: ModelContext, options: Record<string, unknown> = {}) => {
    // Pi carries model-facing tool declarations as transcript deltas.
    const tools = context.messages.flatMap((message) =>
      'toolsAdded' in message ? (message.toolsAdded ?? []).map(({ name }) => name) : [],
    );
    const call = { aborted: false, tools };
    calls.push(call);
    const stream = createAssistantMessageEventStream();
    const signal = options.signal as AbortSignal | undefined;
    const partial: AssistantMessage = {
      role: 'assistant',
      content: [],
      api: FAKE_MODEL.api,
      provider: FAKE_MODEL.provider,
      model: FAKE_MODEL.id,
      usage,
      stopReason: 'pending' as never,
      timestamp: Date.now(),
    };
    const chunks = slow ? 400 : 5;
    const delay = slow ? 100 : 20;
    void (async () => {
      stream.push({ type: 'start', partial });
      partial.content.push({ type: 'text', text: '' });
      stream.push({ type: 'text_start', contentIndex: 0, partial });
      for (let index = 0; index < chunks; index += 1) {
        await new Promise((resolve) => setTimeout(resolve, delay));
        if (signal?.aborted) {
          call.aborted = true;
          stream.push({ type: 'error', reason: 'aborted', error: { ...partial, stopReason: 'aborted' } });
          stream.end();
          return;
        }
        const delta = `ECHO-${String(index)},`;
        (partial.content[0] as { text: string }).text += delta;
        stream.push({ type: 'text_delta', contentIndex: 0, delta, partial });
      }
      const text = (partial.content[0] as { text: string }).text;
      stream.push({ type: 'text_end', contentIndex: 0, content: text, partial });
      stream.push({ type: 'done', reason: 'stop', message: { ...structuredClone(partial), stopReason: 'stop' } });
      stream.end();
    })();
    return stream as AssistantMessageEventStream;
  };
  const modelRuntime: ModelGatewayHostRuntime = {
    getAllModels: () => [FAKE_MODEL],
    getAvailable: async () => [FAKE_MODEL],
    getModel: (provider: string, id: string) =>
      provider === FAKE_MODEL.provider && id === FAKE_MODEL.id ? FAKE_MODEL : undefined,
    getProviders: () => [{ id: 'fake', name: 'Fake' }] as never,
    hasConfiguredAuth: (provider: string) => provider === 'fake',
    isUsingSubscription: () => false,
    stream: run as never,
    streamSimple: run as never,
  };
  return {
    gateway: { modelRuntime, defaultModel: async () => ({ provider: 'fake', id: 'echo' }) },
    calls,
    setSlow: (value: boolean) => {
      slow = value;
    },
  };
}

/** Text of the assistant parts a session state shows, live or settled. */
function assistantText(state: unknown): string {
  return (
    JSON.stringify(state ?? null)
      .match(/ECHO-\d+,/gu)
      ?.join('') ?? ''
  );
}

describe.skipIf(!ready)('a contained workspace session in a real container', () => {
  // Vitest collects a skipped suite too: made only when it runs, so a skipped run leaves no empty folder behind.
  const root = ready ? fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-sandbox-e2e-'))) : '';
  const homeDirectory = path.join(root, 'home');
  const poHome = path.join(homeDirectory, '.po');
  const agentDirectory = path.join(poHome, 'agent');
  const workspace = path.join(root, 'workspace');
  const workspaceId = `e2e-${randomBytes(4).toString('hex')}`;
  const environment: Record<string, string> = {
    HOME: homeDirectory,
    PO_HOME: poHome,
    PI_CODING_AGENT_DIR: agentDirectory,
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    PO_AUTO_SYNC: '0',
    ...dockerEnvironment,
  };
  const scopes: PoServerScope[] = [];
  // Pi reads the agent directory from the process, as Po's bins pin it: pinned to the temporary home, so nothing
  // reads or writes the real one.
  beforeAll(() => {
    vi.stubEnv('PI_CODING_AGENT_DIR', agentDirectory);
  });

  /** One provider start: the po-sandbox root on a fresh global scope with the real Node fs and shell. */
  async function startProvider(
    sandboxed = true,
  ): Promise<{ registry: PoWorkspaceSandboxes; dispose(): Promise<void> }> {
    const scope = await PoServerScope.open('host');
    scopes.push(scope);
    const registry = sandboxModule.createWorkspaceSandboxRegistry();
    const notices: string[] = [];
    await scope.bind(sandboxModule.PO_WORKSPACE_SANDBOXES_CONTRACT, registry);
    await scope.serve({
      host: {
        scope: 'host',
        context: {
          scope: 'host',
          cwd: root,
          homeDirectory,
          environment,
          distribution,
          onNotice: (text: string) => notices.push(text),
        },
      } as unknown as PoServerHostService,
      platform: createNodePlatform({ homeDirectory, temporaryDirectory: root }),
    });
    const plugin = await sandboxPlugin();
    const installed = await scope.install([plugin], { onNotice: (text) => notices.push(text) });
    expect(installed, notices.join(' | ')).toContain(plugin.name);
    const service = scope.lookup('po/workspace-containers') as {
      ready: Promise<void>;
      availability(): unknown;
      status(id: string): { state: string } | undefined;
    };
    await service.ready;
    expect(service.availability()).toEqual({ state: 'available' });
    if (sandboxed) expect(service.status(workspaceId)?.state, notices.join(' | ')).toBe('running');
    return {
      registry,
      dispose: async () => {
        scopes.splice(scopes.indexOf(scope), 1);
        await scope.dispose();
      },
    };
  }

  /** One host server run: the real runtime, hub, listener and router; global packages and telemetry doubled. */
  async function startHost(registry: PoWorkspaceSandboxes, models: ReturnType<typeof fakeHostModels>) {
    const telemetry = {
      runInSpan: async (_name: string, _attributes: unknown, operation: () => Promise<unknown>) => operation(),
      recordEvent: async () => undefined,
      recordError: async () => undefined,
      flush: async () => undefined,
      shutdown: async () => undefined,
    };
    vi.spyOn(logSink, 'ensureGlobalLogSink').mockResolvedValue(undefined as never);
    vi.spyOn(computers, 'createComputerUseBinding').mockResolvedValue(undefined);
    vi.spyOn(serverLogs, 'createServerTelemetry').mockReturnValue(telemetry as never);
    vi.spyOn(harnessLogs, 'createHarnessTelemetry').mockReturnValue(telemetry as never);
    vi.spyOn(moduleResolution, 'optionalPackageEntry').mockReturnValue(undefined as never);
    // No global packages; a host session's own scopes load for real, so its composition finds the services its
    // routes need (a live host session of a local workspace runs on the host).
    const loadPackages = serverPlugins.loadServerPackages;
    vi.spyOn(serverPlugins, 'loadServerPackages').mockImplementation(async (scope, options) =>
      scope === 'host' ? loadSandboxDatabase() : loadPackages(scope, options),
    );
    vi.spyOn(web, 'createWebCompositions').mockReturnValue({
      prepare: async () => true,
      publishShell() {},
      publish() {},
      publishNative() {},
      remove() {},
      removeNative() {},
      get() {},
      getNative() {},
      apps() {},
      publicKey() {},
      shellTrust() {},
      close: async () => undefined,
    } as never);
    vi.spyOn(remotes, 'createRemoteRuntime').mockReturnValue({
      close: async () => undefined,
      remote: { publicOrigin: () => undefined, publicOriginRevision: () => 0 },
      team: () => undefined,
      tunnelIntent: () => undefined,
    } as never);
    vi.spyOn(nativePush, 'loadNativePushCredentials').mockResolvedValue({} as never);
    vi.spyOn(liveActivityPush, 'subscribeLiveActivityPush').mockReturnValue({ enrolled: vi.fn(), stop: vi.fn() });
    vi.spyOn(nativePush, 'subscribeNativePush').mockReturnValue(() => undefined);
    vi.spyOn(sandboxModule, 'createWorkspaceSandboxRegistry').mockReturnValue(registry);
    vi.spyOn(hostModels, 'createHostModelGateway').mockResolvedValue(models.gateway);
    let hub: hubs.HeadlessHub | undefined;
    const createHub = hubs.createHeadlessHub;
    vi.spyOn(hubs, 'createHeadlessHub').mockImplementation((options) => (hub = createHub(options)));
    let url: string | undefined;
    const serve = servers.serveHeadlessServer;
    vi.spyOn(servers, 'serveHeadlessServer').mockImplementation(async (options) => {
      const listening = await serve(options);
      url = listening.url;
      return listening;
    });
    const tokenFile = path.join(root, 'token');
    fs.writeFileSync(tokenFile, TOKEN);
    const controller = new AbortController();
    const notices: string[] = [];
    const running = runServerRuntime(
      { noSession: true, tokenFile, launchArgs: [], sessionName: 'host', webPort: 0 },
      {
        cwd: root,
        environment,
        signal: controller.signal,
        notice: (text) => {
          notices.push(text);
          console.info(`[host] ${text}`);
        },
        // The real resolution, over the temporary HOME and PO_HOME only.
        resolveHarnessOptions,
      },
    );
    const origin = await poll(() => url?.replace('localhost', '127.0.0.1'), 'The host listener');
    return {
      origin,
      hub: () => hub!,
      notices,
      async stop() {
        controller.abort();
        const code = await running;
        vi.restoreAllMocks();
        return code;
      },
    };
  }

  /** A protocol client of the host, as a browser would hold one. */
  async function hostClient(origin: string) {
    const client = createProtocolClient({
      name: 'browser',
      openLink: async () => {
        const socket = new WebSocket(`${origin.replace('http', 'ws')}/api/ws`, { headers: { 'x-po-token': TOKEN } });
        const port = createTextLink({ send: (text) => socket.send(text), close: () => socket.close() });
        socket.on('message', (data: WebSocket.RawData) =>
          port.deliver((Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer)).toString('utf8')),
        );
        socket.on('close', () => port.ended('closed'));
        await new Promise<void>((resolve, reject) => {
          socket.once('open', resolve);
          socket.once('error', reject);
        });
        return port.link;
      },
    });
    await client.connect();
    return client;
  }

  /** The workspace's sandbox states in the order the host registered them; `none` for no state. */
  function recordStates(hub: hubs.HeadlessHub): { states: string[]; stop(): void } {
    const states: string[] = [];
    const stop = hub.onEvent((event) => {
      if (event.kind === 'workspace_upsert' && event.workspace.id === workspaceId)
        states.push(event.workspace.sandboxState ?? 'none');
    });
    return { states, stop };
  }

  const api = async (origin: string, pathname: string, init: RequestInit = {}): Promise<Response> =>
    fetch(new URL(pathname, origin), { ...init, headers: { 'x-po-token': TOKEN, 'content-type': 'application/json' } });

  afterAll(async () => {
    vi.unstubAllEnvs();
    for (const scope of scopes.splice(0)) await scope.dispose();
    const env = { ...process.env, ...environment };
    const plan = await workspacePlan();
    // Only what this test created: the workspace id is its own random one.
    const ids = execFileSync('docker', ['ps', '-aq', '--filter', `label=${plan.WORKSPACE_LABEL}=${workspaceId}`], {
      env,
      encoding: 'utf8',
    }).trim();
    if (process.env.PO_SANDBOX_E2E_LOGS === '1')
      for (const id of ids.split('\n').filter(Boolean))
        console.info(spawnSync('docker', ['logs', '--tail', '200', id], { env, encoding: 'utf8' }).stderr);
    if (ids !== '') spawnSync('docker', ['rm', '-f', ...ids.split('\n')], { env });
    for (const purpose of ['runtime', 'git', 'home'] as const)
      spawnSync('docker', ['volume', 'rm', '-f', plan.volumeName(workspaceId, purpose)], { env });
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('creates, streams, aborts, closes, and brings a session back dormant after a host restart', async () => {
    fs.mkdirSync(poHome, { recursive: true });
    // Local package folders mean nothing in the sandbox until the host matches them to its release catalog.
    const local = (...segments: string[]) => path.relative(poHome, path.join(workspaceRoot, ...segments));
    fs.writeFileSync(
      path.join(poHome, 'presets.yaml'),
      [
        'default:',
        '  packages:',
        `    - "${local('packages', 'default', 'po-read')}"`,
        `    - "${local('packages', 'default', 'po-runner')}"`,
        'layers:',
        '  task:',
        '    packages:',
        `      - "${local('layers', 'agent', 'po-task')}"`,
        'defaultPreset: e2e',
        'preset:',
        '  e2e:',
        '    description: The selection this test runs with.',
        '    layers: [task]',
        '',
      ].join('\n'),
    );
    // A second seed file: its mount point inside P is placed by the lifecycle too.
    fs.writeFileSync(path.join(poHome, 'domains.yaml'), 'defaultDomains: []\nplugins:\n  roots: []\ndomains: {}\n');
    const plan = await workspacePlan();
    fs.mkdirSync(workspace);
    execFileSync('git', ['init', '-q', workspace]);
    fs.mkdirSync(path.join(agentDirectory, 'server'), { recursive: true });
    fs.writeFileSync(
      path.join(agentDirectory, 'server', 'workspaces.json'),
      JSON.stringify([{ id: workspaceId, root: workspace, name: 'E2E', sandbox: 'container' }]),
    );
    const models = fakeHostModels();

    // First host run: the provider starts the container; the host links to it.
    const provider = await startProvider();
    const host = await startHost(provider.registry, models);
    await poll(
      () =>
        host
          .hub()
          .workspaces()
          .find((entry) => entry.id === workspaceId)?.available
          ? true
          : undefined,
      'The contained workspace becoming available',
    );

    // The host runs the task layer too: its global task channel, which needs an admitted environment for a session
    // it serves, must leave a container session's mirror to the container's own channel.
    const { createTasksChannel } = (await import(
      path.join(
        workspaceRoot,
        'layers',
        'agent',
        'po-task',
        'src',
        'extensions',
        '(backend)',
        'channel',
        '_lib',
        'task-graph.ts',
      )
    )) as { createTasksChannel: () => Parameters<hubs.HeadlessHub['registerChannel']>[0] };
    host.hub().registerChannel(createTasksChannel(), { scope: 'host' });

    // A session created through the host API runs in the container, with the extensions the host's local-path modes
    // file selects, installed in the container from its runtime's catalog. That install runs in the background: a
    // session created before it finished starts without them, so sessions are created until one offers their tools.
    const client = await hostClient(host.origin);
    const expectedTools = ['bash', 'read', 'task'];
    const { sessionId, session } = await poll(
      async () => {
        const created = await api(host.origin, `/api/workspaces/${workspaceId}/sessions`, {
          method: 'POST',
          body: JSON.stringify({ name: 'boxed' }),
        });
        const createdBody = (await created.json()) as { sessionId?: string; error?: string };
        if (created.status !== 201) throw new Error(createdBody.error);
        const candidate: SessionRef = await client.get(PoSessionContract, { sessionId: createdBody.sessionId! });
        // A prompt answered by the host's fake model, streamed back to the host client.
        const call = models.calls.length;
        await candidate.prompt({ text: 'hello', waitFor: 'settled' } as never);
        const tools = await poll(() => models.calls[call]?.tools, 'The model call', 60_000);
        if (expectedTools.every((tool) => tools.includes(tool)))
          return { sessionId: createdBody.sessionId!, session: candidate };
        candidate.release();
        await api(host.origin, `/api/workspaces/${workspaceId}/sessions/${createdBody.sessionId!}`, {
          method: 'DELETE',
        });
        await new Promise((resolve) => setTimeout(resolve, 5_000));
        throw new Error(`the session offered ${tools.join(', ')}`);
      },
      `A container session offering ${expectedTools.join(', ')}`,
      600_000,
    );
    // Mirrored without error, and its task panel shows the container's task graph.
    expect(host.hub().session(sessionId)?.host.agentSession).toBeDefined();
    expect(host.notices.filter((text) => text.includes('could not be mirrored'))).toEqual([]);
    await poll(
      () =>
        host
          .hub()
          .channelFrames(sessionId)
          .find((frame) => frame.type === 'task_graph')?.payload,
      "The container's task graph on the mirror",
    );
    // The host wrote the container's presets file outside P, by package names only.
    const containerPresets = fs.readFileSync(path.join(poHome, 'sandbox-config', workspaceId, 'presets.yaml'), 'utf8');
    expect(containerPresets).toContain('@agimon-ai/po-task');
    expect(containerPresets).not.toContain('../');
    // A sandboxed workspace's settings still read on the host, so it can be switched off from Settings.
    const repositorySettings = await api(host.origin, `/api/workspaces/${workspaceId}/settings/repository`);
    const repositorySettingsBody = await repositorySettings.text();
    expect(repositorySettings.status, repositorySettingsBody).toBe(200);
    expect(JSON.parse(repositorySettingsBody)).toMatchObject({ repository: { id: workspaceId, path: workspace } });
    const listedRepositories = (await (
      await api(host.origin, `/api/workspaces/${workspaceId}/settings/repositories`)
    ).json()) as { repositories: { id: string }[] };
    expect(listedRepositories.repositories.map((entry) => entry.id)).toContain(workspaceId);
    await poll(
      async () => {
        const page = await session.readTranscriptPage({});
        return assistantText(page).includes('ECHO-4,') ? true : undefined;
      },
      'The answer in the transcript',
      60_000,
    );

    // A slow answer, aborted mid-turn: the abort reaches the host's model call.
    models.setSlow(true);
    const slowCall = models.calls.length;
    const seen: string[] = [];
    const stopWatch = session.state.subscribe((value) => {
      seen.push(assistantText(value));
    });
    await session.prompt({ text: 'slow', waitFor: 'accepted' } as never);
    // Only the slow answer gets past five chunks: these are its partials, streamed live to the host client.
    await poll(
      () => (seen.some((text) => text.includes('ECHO-5,')) ? true : undefined),
      'Streamed partial text',
      60_000,
    );
    expect(session.state.value?.live?.phase).toBe('turn');
    await session.abort();
    await poll(() => (models.calls[slowCall]?.aborted ? true : undefined), 'The host model call aborting', 30_000);
    await poll(() => (session.state.value?.live == null ? true : undefined), 'The turn ending', 30_000);
    stopWatch();
    models.setSlow(false);

    // Close: removed through the host, gone in the container.
    const closed = await api(host.origin, `/api/workspaces/${workspaceId}/sessions/${sessionId}`, { method: 'DELETE' });
    expect(closed.status).toBe(200);
    await poll(() => (host.hub().session(sessionId) === undefined ? true : undefined), 'The host mirror closing');

    // A second session survives a clean host stop as a dormant container session.
    const kept = (await (
      await api(host.origin, `/api/workspaces/${workspaceId}/sessions`, {
        method: 'POST',
        body: JSON.stringify({ name: 'kept' }),
      })
    ).json()) as { sessionId: string };
    client.dispose();
    expect(await host.stop()).toBe(0);
    await provider.dispose();

    // Second host run: the container starts again and lists the kept session as dormant; the host revives it.
    const secondProvider = await startProvider();
    const secondHost = await startHost(secondProvider.registry, models);
    const viewer = await hostClient(secondHost.origin);
    const hubRef = await viewer.get(PoHubContract, {});
    await poll(
      () => (hubRef.sessions.value?.[kept.sessionId]?.dormant === true ? true : undefined),
      'The kept session listed dormant on the host',
    );
    // The dormant container session's saved transcript comes from the container, through the host.
    const dormantTranscript = await api(
      secondHost.origin,
      `/api/workspaces/${workspaceId}/sessions/${kept.sessionId}/transcript`,
    );
    const dormantTranscriptBody = await dormantTranscript.text();
    expect(dormantTranscript.status, dormantTranscriptBody).toBe(200);
    expect(JSON.parse(dormantTranscriptBody)).toMatchObject({ entries: expect.any(Array) });
    const revived = await api(secondHost.origin, `/api/workspaces/${workspaceId}/sessions/${kept.sessionId}/revive`, {
      method: 'POST',
    });
    expect(revived.status).toBe(200);
    await poll(
      () => (secondHost.hub().session(kept.sessionId)?.host.agentSession !== undefined ? true : undefined),
      'The revived session mirrored live',
    );
    const keptInContainer: SessionRef = await viewer.get(PoSessionContract, { sessionId: kept.sessionId });
    await keptInContainer.prompt({ text: 'remember', waitFor: 'settled' } as never);
    await poll(
      async () => (assistantText(await keptInContainer.readTranscriptPage({})).includes('ECHO-4,') ? true : undefined),
      'The kept session answer in the container',
      60_000,
    );
    keptInContainer.release();
    // A live container session's history is read in the container too.
    const history = await api(secondHost.origin, `/api/workspaces/${workspaceId}/sessions/${kept.sessionId}/history`);
    const historyBody = await history.text();
    expect(history.status, historyBody).toBe(200);
    expect(JSON.parse(historyBody)).toMatchObject({ sessions: expect.any(Array) });

    // Switching off: the container stops and the kept session comes back to the host, where the host's own
    // dormant listing and transcript reader serve it from the moved database. A symbolic link the container planted
    // under P, named for the session, is not followed onto the host.
    const sandboxHome = fs.realpathSync(plan.sandboxDirectory(poHome, workspaceId));
    const planted = path.join(sandboxHome, 'agent', 'po-artifacts', `${kept.sessionId}.planted`);
    fs.mkdirSync(path.dirname(planted), { recursive: true });
    fs.symlinkSync(path.join(root, 'token'), planted);
    const offStates = recordStates(secondHost.hub());
    const off = await api(secondHost.origin, `/api/workspaces/${workspaceId}`, {
      method: 'PATCH',
      body: JSON.stringify({ sandbox: null }),
    });
    expect(off.status, await off.clone().text()).toBe(200);
    offStates.stop();
    // Stopping while the container stops and sessions move, then no state once the workspace is local again.
    expect(offStates.states[0]).toBe('stopping');
    expect(offStates.states.at(-1)).toBe('none');
    expect(offStates.states).not.toContain('failed');
    expect(
      fs.existsSync(path.join(agentDirectory, 'server', 'sessions', 'durable-v1', `${kept.sessionId}.sqlite`)),
    ).toBe(true);
    expect(fs.lstatSync(planted).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(path.join(agentDirectory, 'po-artifacts', `${kept.sessionId}.planted`))).toBe(false);
    await poll(
      () => (hubRef.sessions.value?.[kept.sessionId]?.dormant === true ? true : undefined),
      'The kept session listed dormant from the host record',
    );
    const transcript = await api(
      secondHost.origin,
      `/api/workspaces/${workspaceId}/sessions/${kept.sessionId}/transcript`,
    );
    const transcriptBody = await transcript.text();
    expect(transcript.status, transcriptBody).toBe(200);
    expect(assistantText(JSON.parse(transcriptBody))).toContain('ECHO-4,');
    hubRef.release();
    viewer.dispose();
    expect(await secondHost.stop()).toBe(0);
    await secondProvider.dispose();

    // Third host run, local: switching on moves the host session into P, starts the container, and the session
    // resumes there with its host transcript. A session that runs on the host needs a model of its own to start; it is
    // never prompted, so an unreachable one is enough.
    fs.writeFileSync(
      path.join(agentDirectory, 'models.json'),
      JSON.stringify({
        providers: {
          unused: {
            baseUrl: 'http://127.0.0.1:9/v1',
            api: 'openai-completions',
            apiKey: 'unused',
            models: [{ id: 'unused' }],
          },
        },
      }),
    );
    fs.appendFileSync(path.join(poHome, 'config.yaml'), '\nmodels:\n  default: unused/unused\n');
    // New host sessions use a minimal preset; transferred sessions still refer to their original e2e preset.
    const presetsFile = path.join(poHome, 'presets.yaml');
    const presets = fs.readFileSync(presetsFile, 'utf8');
    fs.writeFileSync(presetsFile, `${presets.replace('defaultPreset: e2e', 'defaultPreset: minimal')}  minimal: []\n`);
    const thirdProvider = await startProvider(false);
    const thirdHost = await startHost(thirdProvider.registry, models);
    const thirdViewer = await hostClient(thirdHost.origin);
    const thirdHub = await thirdViewer.get(PoHubContract, {});
    // A live host session of the local workspace, open while the workspace is switched on.
    const liveCreated = await api(thirdHost.origin, `/api/workspaces/${workspaceId}/sessions`, {
      method: 'POST',
      body: JSON.stringify({ name: 'live on host' }),
    });
    const liveBody = (await liveCreated.json()) as { sessionId?: string; error?: string };
    expect(liveCreated.status, liveBody.error).toBe(201);
    const liveId = liveBody.sessionId!;
    expect(thirdHost.hub().session(liveId)?.host.agentSession).toBeUndefined();
    // A host session closed to history before the switch: its name lives in its own journal and follows it.
    const savedCreated = await api(thirdHost.origin, `/api/workspaces/${workspaceId}/sessions`, {
      method: 'POST',
      body: JSON.stringify({ name: 'saved on host' }),
    });
    const savedBody = (await savedCreated.json()) as { sessionId?: string; error?: string };
    expect(savedCreated.status, savedBody.error).toBe(201);
    const savedId = savedBody.sessionId!;
    await thirdHost.hub().closeSession(savedId);
    const onStates = recordStates(thirdHost.hub());
    const on = await api(thirdHost.origin, `/api/workspaces/${workspaceId}`, {
      method: 'PATCH',
      body: JSON.stringify({ sandbox: 'container' }),
    });
    expect(on.status, await on.clone().text()).toBe(200);
    // Starting while sessions move in and the container starts, running once the host links to it.
    await poll(() => (onStates.states.at(-1) === 'running' ? true : undefined), 'The sandbox state running');
    onStates.stop();
    expect(onStates.states[0]).toBe('starting');
    expect(onStates.states.filter((state) => state !== 'starting' && state !== 'running')).toEqual([]);
    // The live host session keeps running on the host, its files untouched, until it closes.
    expect(thirdHost.hub().session(liveId)?.host.agentSession).toBeUndefined();
    const liveDatabase = (agentDir: string) =>
      path.join(agentDir, 'server', 'sessions', 'durable-v1', `${liveId}.sqlite`);
    const liveHadDatabase = fs.existsSync(liveDatabase(agentDirectory));
    // Closed and kept dormant: its files move into P and the running container adopts it as dormant.
    await thirdHost.hub().closeSession(liveId, { keepDormant: true });
    // The host drops its own record only once the container adopted the session.
    await poll(
      async () => ((await sessionIds(poHome)).includes(liveId) ? undefined : true),
      'The container adopting the closed host session',
    );
    await poll(
      () => (thirdHub.sessions.value?.[liveId]?.dormant === true ? true : undefined),
      'The closed host session listed dormant by the container',
    );
    expect(await sessionIds(sandboxHome, 'sandbox'), 'The container records the adopted session').toContain(liveId);
    if (liveHadDatabase) {
      expect(fs.existsSync(liveDatabase(path.join(sandboxHome, 'agent')))).toBe(true);
      expect(fs.existsSync(liveDatabase(agentDirectory))).toBe(false);
    }
    expect(
      fs.existsSync(path.join(sandboxHome, 'agent', 'server', 'sessions', 'durable-v1', `${kept.sessionId}.sqlite`)),
    ).toBe(true);
    expect(
      fs.existsSync(path.join(agentDirectory, 'server', 'sessions', 'durable-v1', `${kept.sessionId}.sqlite`)),
    ).toBe(false);
    await poll(
      () => (thirdHub.sessions.value?.[kept.sessionId]?.dormant === true ? true : undefined),
      'The host session listed dormant by the container',
    );
    const inBox = await api(thirdHost.origin, `/api/workspaces/${workspaceId}/sessions/${kept.sessionId}/revive`, {
      method: 'POST',
    });
    expect(inBox.status, await inBox.clone().text()).toBe(200);
    await poll(
      () => (thirdHost.hub().session(kept.sessionId)?.host.agentSession !== undefined ? true : undefined),
      'The host session mirrored live from the container',
    );
    const keptBack: SessionRef = await thirdViewer.get(PoSessionContract, { sessionId: kept.sessionId });
    await keptBack.prompt({ text: 'again', waitFor: 'settled' } as never);
    await poll(
      async () =>
        (assistantText(await keptBack.readTranscriptPage({})).match(/ECHO-4,/gu)?.length ?? 0) >= 2 ? true : undefined,
      'Both answers in the container transcript',
      60_000,
    );
    keptBack.release();

    // The saved host session resumes in the container under its own name, and the adopted one is listed under its.
    const resumed = await api(thirdHost.origin, `/api/workspaces/${workspaceId}/resume`, {
      method: 'POST',
      body: JSON.stringify({ targetSessionId: savedId }),
    });
    expect(resumed.status, await resumed.clone().text()).toBe(200);
    await poll(
      () => (thirdHost.hub().session(savedId)?.host.agentSession !== undefined ? true : undefined),
      'The saved host session mirrored live from the container',
    );
    expect(thirdHost.hub().session(savedId)?.name).toBe('saved on host');
    expect(thirdHub.sessions.value?.[liveId]?.name).toBe('live on host');
    // Switching off brings both back to the host, still under their names.
    const backOff = await api(thirdHost.origin, `/api/workspaces/${workspaceId}`, {
      method: 'PATCH',
      body: JSON.stringify({ sandbox: null }),
    });
    expect(backOff.status, await backOff.clone().text()).toBe(200);
    await poll(
      () => (thirdHub.sessions.value?.[savedId]?.dormant === true ? true : undefined),
      'The saved session listed dormant on the host again',
    );
    expect(thirdHub.sessions.value?.[savedId]?.name).toBe('saved on host');
    expect(thirdHub.sessions.value?.[liveId]?.name).toBe('live on host');
    thirdHub.release();
    thirdViewer.dispose();
    expect(await thirdHost.stop()).toBe(0);
    await thirdProvider.dispose();
  }, 1_200_000);
});
