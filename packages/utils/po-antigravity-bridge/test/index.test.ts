import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { clampThinkingLevel, getSupportedThinkingLevels, type Api, type Model } from '@earendil-works/pi-ai';
import { DefaultResourceLoader, SettingsManager } from '@earendil-works/pi-coding-agent';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { bridgeHome, readCatalogCache, writeCatalogCache } from '../home.js';
import registerExtension, { createPoAntigravityProvider, type BridgeHost } from '../index.js';
import { wireName } from '../mcp-server.js';
import { buildModels, costFor, thoughtLevelFor } from '../models.js';
import { createNodeBridgeFileSystem } from '../src/bin/fsHost.js';
import { createTestMcpCapabilities } from './mcpCapabilities.js';

const nodeFs = createNodeBridgeFileSystem();
const testMcp = createTestMcpCapabilities();
const FAKE_AGENT = fileURLToPath(new URL('./fake-agent.mjs', import.meta.url));
const STARTUP = [
  'gemini-4-neon',
  'gemini-4-argon',
  'gemini-4-hydrogen',
  'gemini-helium',
  'gemini-pro-orchestrator-neon',
  'gemini-pro-orchestrator-g1-pro',
];

function makeFakePi() {
  const providers: Array<{ id: string; config: Record<string, unknown> }> = [];
  const handlers: Record<string, (...args: unknown[]) => unknown> = {};
  const api = {
    registerProvider: (id: string, config: Record<string, unknown>) => providers.push({ id, config }),
    on: (event: string, handler: (...args: unknown[]) => unknown) => {
      handlers[event] = handler;
    },
  };
  return { providers, handlers, api };
}

let home: string;
let cwd: string;
let prevHome: string | undefined;
let prevPath: string | undefined;
let prevFakeLog: string | undefined;

function installAgyShim(dir: string): void {
  const esc = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  const shim = join(dir, 'agy');
  writeFileSync(shim, `#!/bin/sh\nexec ${esc(process.execPath)} ${esc(FAKE_AGENT)} "$@"\n`);
  chmodSync(shim, 0o755);
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'agb-home-'));
  cwd = mkdtempSync(join(tmpdir(), 'agb-cwd-'));
  prevHome = process.env.HOME;
  prevPath = process.env.PATH;
  prevFakeLog = process.env.FAKE_AGENT_LOG;
  process.env.HOME = home;
});

afterEach(() => {
  if (prevHome === undefined) delete process.env.HOME;
  else process.env.HOME = prevHome;
  if (prevPath === undefined) delete process.env.PATH;
  else process.env.PATH = prevPath;
  if (prevFakeLog === undefined) delete process.env.FAKE_AGENT_LOG;
  else process.env.FAKE_AGENT_LOG = prevFakeLog;
  rmSync(home, { recursive: true, force: true });
  rmSync(cwd, { recursive: true, force: true });
});

const sessionCtx = (id: string) => ({ cwd, sessionManager: { getSessionId: () => id } });

describe('extension registration', () => {
  test('Po owns registration and rejects unadmitted sessions before spawn', async () => {
    const pi = makeFakePi();
    const mount = createPoAntigravityProvider({
      cwd,
      homeDirectory: home,
      resolveSessionContext: () => undefined,
      onDisposeSession: () => {
        throw new Error('not admitted');
      },
    });
    mount.attach(pi.api as never);
    expect(pi.providers).toHaveLength(0);
    expect(mount.provider.models.some((m) => m.id === 'gemini-4-neon')).toBe(true);
    const reply = await mount.provider
      .streamSimple(
        { id: 'gemini-4-neon', api: mount.name, provider: mount.name } as never,
        { messages: [] },
        { sessionId: 'unbound' },
      )
      .result();
    expect(reply.errorMessage).toContain('no workspace');
  });
  test('registers Gemini model IDs without spawning Antigravity', () => {
    const pi = makeFakePi();
    registerExtension(pi.api as never);
    expect(pi.providers).toHaveLength(1);
    const { id, config } = pi.providers[0]!;
    expect(id).toBe('antigravity-bridge');
    expect(config.api).toBe('antigravity-bridge');
    expect((config.models as Array<{ id: string }>).map((m) => m.id)).toEqual(['default', ...STARTUP]);
    for (const event of ['session_start', 'session_shutdown', 'turn_start', 'agent_end'])
      expect(typeof pi.handlers[event]).toBe('function');
  });

  test('uses the session_start workspace and re-registers the models Antigravity reports', async () => {
    mkdirSync(join(cwd, '.pi'), { recursive: true });
    writeFileSync(
      join(cwd, '.pi', 'antigravity-bridge.json'),
      JSON.stringify({ command: process.execPath, args: [FAKE_AGENT] }),
    );
    const pi = makeFakePi();
    const stream = registerExtension(pi.api as never, { mcp: testMcp });
    pi.handlers.session_start!({ reason: 'startup' }, sessionCtx('s1'));
    const model = (pi.providers[0]!.config.models as Parameters<typeof stream>[0][])[0]!;
    let assertions = 0;
    const message = await stream(
      { ...model, api: 'antigravity-bridge', provider: 'antigravity-bridge' } as never,
      { messages: [{ role: 'user', content: 'hi', timestamp: 0 }] },
      {
        sessionId: 's1',
        poBeforeSend: async () => () => {
          assertions++;
        },
      },
    ).result();
    expect(assertions).toBe(1);
    expect(message.stopReason).toBe('stop');
    expect(pi.providers).toHaveLength(2);
    expect((pi.providers[1]!.config.models as Array<{ id: string }>).map((m) => m.id)).toEqual([
      'default',
      ...STARTUP,
      'model-a',
      'model-b',
    ]);
    expect(pi.providers[1]!.config.streamSimple).toBe(stream);
    await pi.handlers.session_shutdown!({}, sessionCtx('s1'));
  });

  test('a host instance streams with the workspace another instance saw at session_start', async () => {
    // Po's shared model runtime streams through the host instance; only session instances see session_start.
    mkdirSync(join(cwd, '.pi'), { recursive: true });
    writeFileSync(
      join(cwd, '.pi', 'antigravity-bridge.json'),
      JSON.stringify({ command: process.execPath, args: [FAKE_AGENT] }),
    );
    const host = makeFakePi();
    const hostStream = registerExtension(host.api as never, { mcp: testMcp });
    const session = makeFakePi();
    registerExtension(session.api as never, { mcp: testMcp });
    const other = makeFakePi();
    registerExtension(other.api as never, { mcp: testMcp });
    session.handlers.session_start!({ reason: 'startup' }, sessionCtx('s1'));
    other.handlers.session_start!({ reason: 'startup' }, { ...sessionCtx('s2'), cwd: home });
    const model = (host.providers[0]!.config.models as Parameters<typeof hostStream>[0][])[0]!;
    const message = await hostStream(
      { ...model, api: 'antigravity-bridge', provider: 'antigravity-bridge' } as never,
      { messages: [{ role: 'user', content: 'hi', timestamp: 0 }] },
      { sessionId: 's1' },
    ).result();
    expect(message.errorMessage).toBeUndefined();
    expect(message.stopReason).toBe('stop');
    await session.handlers.session_shutdown!({}, sessionCtx('s1'));
    await other.handlers.session_shutdown!({}, sessionCtx('s2'));
  });

  test("loads the built package through Pi's real extension loader", async () => {
    const packagePath = fileURLToPath(new URL('..', import.meta.url));
    const loader = new DefaultResourceLoader({
      cwd,
      agentDir: join(home, '.pi', 'agent'),
      settingsManager: SettingsManager.inMemory(),
      additionalExtensionPaths: [join(packagePath, 'dist', 'index.mjs')],
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
    });
    await loader.reload();
    const loaded = loader.getExtensions();
    expect(loaded.errors).toEqual([]);
    expect(loaded.extensions).toHaveLength(1);
    expect(loaded.runtime.pendingProviderRegistrations.map((entry) => entry.name)).toEqual(['antigravity-bridge']);
    expect(loaded.extensions[0]!.handlers.has('session_start')).toBe(true);
  });

  test('persists advertised models for the standard agy profile and loads them on restart without spawning ACP', async () => {
    const binDir = join(home, 'bin');
    mkdirSync(binDir, { recursive: true });
    installAgyShim(binDir);
    const firstLog = join(home, 'first.log');
    process.env.PATH = `${binDir}${delimiter}${prevPath ?? ''}`;
    process.env.FAKE_AGENT_LOG = firstLog;

    const firstPi = makeFakePi();
    const firstStream = registerExtension(firstPi.api as never, { mcp: testMcp });
    firstPi.handlers.session_start!({ reason: 'startup' }, sessionCtx('s1'));
    const initialModel = (firstPi.providers[0]!.config.models as Parameters<typeof firstStream>[0][])[0]!;
    const message = await firstStream(
      { ...initialModel, api: 'antigravity-bridge', provider: 'antigravity-bridge' } as never,
      { messages: [{ role: 'user', content: 'hi', timestamp: 0 }] },
      { sessionId: 's1' },
    ).result();
    expect(message.stopReason).toBe('stop');
    expect(existsSync(firstLog)).toBe(true);
    expect(readCatalogCache(nodeFs, bridgeHome(nodeFs))).toEqual([
      { value: 'model-a', name: 'Model A' },
      { value: 'model-b', name: 'Model B' },
    ]);
    await firstPi.handlers.session_shutdown!({}, sessionCtx('s1'));

    const restartLog = join(home, 'restart.log');
    process.env.FAKE_AGENT_LOG = restartLog;
    writeFileSync(
      join(home, '.pi', 'agent', 'antigravity-bridge.json'),
      JSON.stringify({ models: [{ id: 'model-a', contextWindow: 123_456 }, { id: 'extra-model' }] }),
    );
    const secondPi = makeFakePi();
    registerExtension(secondPi.api as never);
    expect(secondPi.providers).toHaveLength(1);
    const restartedModels = secondPi.providers[0]!.config.models as Array<{ id: string; contextWindow: number }>;
    expect(restartedModels.map((m) => [m.id, m.contextWindow])).toEqual([
      ['default', 200_000],
      ...STARTUP.map((id) => [id, 200_000]),
      ['model-a', 123_456],
      ['model-b', 200_000],
      ['extra-model', 200_000],
    ]);
    expect(existsSync(restartLog)).toBe(false);
  });

  test('does not overwrite shared catalog cache when config uses custom command, args, or authMethod', async () => {
    const seed = [{ value: 'cached-model', name: 'Cached Model' }];
    writeCatalogCache(nodeFs, bridgeHome(nodeFs), seed);

    mkdirSync(join(cwd, '.pi'), { recursive: true });
    writeFileSync(
      join(cwd, '.pi', 'antigravity-bridge.json'),
      JSON.stringify({ command: process.execPath, args: [FAKE_AGENT] }),
    );
    const customPi = makeFakePi();
    const customStream = registerExtension(customPi.api as never, { mcp: testMcp });
    customPi.handlers.session_start!({ reason: 'startup' }, sessionCtx('s1'));
    const customModel = (customPi.providers[0]!.config.models as Parameters<typeof customStream>[0][])[0]!;
    const customMessage = await customStream(
      { ...customModel, api: 'antigravity-bridge', provider: 'antigravity-bridge' } as never,
      { messages: [{ role: 'user', content: 'hi', timestamp: 0 }] },
      { sessionId: 's1' },
    ).result();
    expect(customMessage.stopReason).toBe('stop');
    expect(readCatalogCache(nodeFs, bridgeHome(nodeFs))).toEqual(seed);
    await customPi.handlers.session_shutdown!({}, sessionCtx('s1'));

    const binDir = join(home, 'bin');
    mkdirSync(binDir, { recursive: true });
    installAgyShim(binDir);
    process.env.PATH = `${binDir}${delimiter}${prevPath ?? ''}`;
    writeFileSync(join(cwd, '.pi', 'antigravity-bridge.json'), JSON.stringify({ authMethod: 'oauth-personal' }));

    const authPi = makeFakePi();
    const authStream = registerExtension(authPi.api as never, { mcp: testMcp });
    authPi.handlers.session_start!({ reason: 'startup' }, sessionCtx('s2'));
    const authModel = (authPi.providers[0]!.config.models as Parameters<typeof authStream>[0][])[0]!;
    const authMessage = await authStream(
      { ...authModel, api: 'antigravity-bridge', provider: 'antigravity-bridge' } as never,
      { messages: [{ role: 'user', content: 'hi', timestamp: 0 }] },
      { sessionId: 's2' },
    ).result();
    expect(authMessage.stopReason).toBe('stop');
    expect(readCatalogCache(nodeFs, bridgeHome(nodeFs))).toEqual(seed);
    await authPi.handlers.session_shutdown!({}, sessionCtx('s2'));
  });

  test('does not fail a turn when writing the catalog cache fails', async () => {
    const binDir = join(home, 'bin');
    mkdirSync(binDir, { recursive: true });
    installAgyShim(binDir);
    process.env.PATH = `${binDir}${delimiter}${prevPath ?? ''}`;
    mkdirSync(join(bridgeHome(nodeFs), 'catalog-v1.json'), { recursive: true });

    const pi = makeFakePi();
    const stream = registerExtension(pi.api as never, { mcp: testMcp });
    pi.handlers.session_start!({ reason: 'startup' }, sessionCtx('s1'));
    const model = (pi.providers[0]!.config.models as Parameters<typeof stream>[0][])[0]!;
    const message = await stream(
      { ...model, api: 'antigravity-bridge', provider: 'antigravity-bridge' } as never,
      { messages: [{ role: 'user', content: 'hi', timestamp: 0 }] },
      { sessionId: 's1' },
    ).result();
    expect(message.stopReason).toBe('stop');
    expect((pi.providers.at(-1)!.config.models as Array<{ id: string }>).map((m) => m.id)).toEqual([
      'default',
      ...STARTUP,
      'model-a',
      'model-b',
    ]);
    expect(readdirSync(bridgeHome(nodeFs)).filter((name) => name.endsWith('.tmp'))).toEqual([]);
    await pi.handlers.session_shutdown!({}, sessionCtx('s1'));
  });

  test('uses injected host capabilities without ambient process globals', () => {
    let envReads = 0;
    const beforeExit: Array<() => void | Promise<void>> = [];
    const host: BridgeHost = {
      cwd: () => cwd,
      env: () => {
        envReads += 1;
        return { AGENT_TELEMETRY_DISABLED: '1' };
      },
      onBeforeExit: (listener) => {
        beforeExit.push(listener);
      },
      fs: nodeFs,
    };
    const pi = makeFakePi();
    registerExtension(pi.api as never, { cwd, homeDirectory: home, host });
    expect(envReads).toBeGreaterThan(0);
    expect(beforeExit).toHaveLength(1);
    expect(pi.providers).toHaveLength(1);
  });
});

describe('models and names', () => {
  test('catalog keeps default first, merges advertised over startup models, adds configured models once', () => {
    const models = buildModels({ models: [{ id: 'model-a', contextWindow: 1000 }, { id: 'extra' }] }, [
      { value: 'model-a', name: 'A' },
      { value: 'model-b' },
      { value: 'gemini-4-neon', name: 'Neon (advertised)' },
    ]);
    expect(models.map((m) => [m.id, m.contextWindow])).toEqual([
      ['default', 200_000],
      ...STARTUP.map((id) => [id, 200_000]),
      ['model-a', 1000],
      ['model-b', 200_000],
      ['extra', 200_000],
    ]);
    // A partial ACP catalog must not drop a startup model; its advertised name wins.
    expect(models.find((m) => m.id === 'gemini-4-neon')?.name).toBe('Neon (advertised)');
  });

  test('exposes xhigh as a supported thinking level for every bridge model', () => {
    const models = buildModels({ models: [{ id: 'extra' }] }, [{ value: 'model-a' }]);
    for (const model of models) {
      expect(model.thinkingLevelMap).toEqual({ xhigh: 'xhigh' });
      const piModel: Model<Api> = {
        ...model,
        api: 'antigravity-bridge',
        provider: 'antigravity-bridge',
        baseUrl: 'antigravity-bridge',
      };
      expect(getSupportedThinkingLevels(piModel)).toEqual(['off', 'minimal', 'low', 'medium', 'high', 'xhigh']);
      expect(clampThinkingLevel(piModel, 'xhigh')).toBe('xhigh');
    }
  });

  test('thinking levels map only onto levels the model offers', () => {
    const option = { options: [{ value: 'low' }, { value: 'high' }] };
    expect(thoughtLevelFor('minimal', option)).toBe('low');
    expect(thoughtLevelFor('high', option)).toBe('high');
    expect(thoughtLevelFor('medium', option)).toBeUndefined();
    expect(thoughtLevelFor('xhigh', option)).toBeUndefined();
    expect(thoughtLevelFor('xhigh', { options: [...option.options, { value: 'xhigh' }] })).toBe('xhigh');
    expect(thoughtLevelFor(undefined, option)).toBeUndefined();
  });

  test('prices Helium and its agy thinking levels at standard Gemini API rates', () => {
    for (const suffix of ['', '-low', '-medium', '-high', '-xhigh']) {
      expect(costFor({}, `gemini-helium${suffix}`)).toEqual({
        input: 1.5,
        output: 7.5,
        cacheRead: 0.075,
        cacheWrite: 0,
      });
    }
  });

  test('prices orchestrator pro models alongside their base Gemini models', () => {
    expect(costFor({}, 'gemini-pro-orchestrator-neon')).toEqual(costFor({}, 'gemini-4-neon'));
    expect(costFor({}, 'gemini-pro-orchestrator-g1-pro')).toEqual(costFor({}, 'gemini-4-argon'));
    expect(costFor({}, 'gemini-pro-orchestrator-neon').input).toBeGreaterThan(0);
    expect(costFor({}, 'gemini-pro-orchestrator-g1-pro').input).toBeGreaterThan(0);
    expect(costFor({}, 'constructor')).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  });

  test('MCP names strip one mcp__ layer and keep the MCP charset', () => {
    expect(wireName('read')).toBe('read');
    expect(wireName('mcp__custom-tools__exec')).toBe('custom-tools__exec');
    expect(wireName('a.b c')).toBe('a_b_c');
  });
});
