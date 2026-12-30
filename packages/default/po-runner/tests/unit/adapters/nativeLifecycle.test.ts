import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { readPoSessionEnvironment } from '@agimon-ai/po-core/extensionRunnerHost';
import { serveSessionApis } from '@agimon-ai/po-core/packageApiServer';
import { asContribution, defineEffectServerPlugin, defineHook } from '@agimon-ai/po-core/pluginAbi';
import type { PoModelRuntime } from '@agimon-ai/po-core/server';
import { createHeadlessSessionHost } from '@agimon-ai/po-core/testing';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { ModelRuntime, SettingsManager } from '@earendil-works/pi-coding-agent';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { serverPlugin } from '../../../generated/server';
import { getResultMaxBytes, getRunnerSettings, setRunnerSettings } from '../../../src/services/runnerConfig';

const mocks = vi.hoisted(() => ({
  settings: {} as Record<string, unknown>,
  active: [
    {
      id: 'retained',
      name: 'build',
      state: 'running',
      sessionId: 'native-runner',
      promoted: false,
      logPath: '/tmp/build.log',
      startedAt: '2026-08-07T00:00:00.000Z',
    },
  ],
  arm: vi.fn(async () => '/tmp/fixture-lifeline'),
  reconcile: vi.fn(async () => ({ errors: [], reclaimed: [] })),
  sweep: vi.fn(async () => ({ errors: [] })),
  close: vi.fn(),
  telemetry: { recordEvent: vi.fn(async () => {}), shutdown: vi.fn(async () => {}) },
}));
vi.mock('@agimon-ai/po-core/telemetry', () => ({ createPoTelemetry: () => mocks.telemetry }));
vi.mock('../../../src/services/reconcile', () => ({
  reconcileActiveRunners: mocks.reconcile,
  stopRunnerProcess: vi.fn(async () => true),
}));
vi.mock('../../../src/services/runnerDependencies/sync', () => ({
  createRunnerDependencies: (options: unknown) => {
    mocks.settings = (options as { settings: Record<string, unknown> }).settings;
    return {
      environment: (options as { environment: object }).environment,
      platform: (options as { platform?: unknown }).platform,
      paths: {
        setSessionId: vi.fn(),
        storeDirectory: () => '/tmp/po-runner-store',
        sweepHistoryAsync: mocks.sweep,
        stateDirectory: () =>
          path.join(
            (options as { environment: Record<string, string> }).environment.PO_SESSION_TEMP_DIR!,
            'po-runner',
            'native-runner',
            'runs',
          ),
        repositoryPath: () => root,
      },
      processRegistry: (options as { processRegistry: unknown }).processRegistry,
      lifeline: { arm: mocks.arm, dispose: vi.fn() },
      runnerRegistry: {
        listAll: async () => mocks.active,
        listBySession: async () => mocks.active,
        list: async () => mocks.active,
        subscribe: () => () => {},
        close: mocks.close,
        complete: async () => {},
        get: async () => undefined,
      },
      launcher: {},
      rmuxBackend: {},
      processControl: {},
      ptyHost: { disposeAll: async () => {} },
    };
  },
}));
const disposals: Array<() => Promise<unknown>> = [];
let root: string;
afterEach(async () => {
  for (const dispose of disposals.splice(0).reverse()) await dispose();
  vi.restoreAllMocks();
  setRunnerSettings({});
  if (root) fs.rmSync(root, { recursive: true, force: true });
});
type Models = PoModelRuntime;
async function fixture(settings = JSON.stringify({ maxResultBytes: 12345, headRatio: 0.3 })) {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-native-runner-'));
  fs.mkdirSync(path.join(root, '.pi'));
  fs.writeFileSync(path.join(root, '.pi', 'po-runner.json'), settings);
  const model: ReturnType<Models['getModels']>[number] = {
    id: 'native',
    name: 'Native',
    api: 'test',
    provider: 'fixture',
    baseUrl: 'http://localhost',
    reasoning: false,
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 65536,
    maxTokens: 128,
  };
  const answer = {
    role: 'assistant' as const,
    content: [{ type: 'text' as const, text: 'done' }],
    api: model.api,
    provider: model.provider,
    model: model.id,
    timestamp: Date.now(),
    stopReason: 'stop' as const,
    usage: {
      input: 100,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 101,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
  const requests: unknown[] = [];
  vi.spyOn(ModelRuntime, 'create').mockResolvedValue({
    getAuth: vi.fn(),
    registerProvider: vi.fn(),
    getModels: () => [model],
    getAvailable: async () => [model],
    getModel: () => model,
    hasConfiguredAuth: () => true,
    complete: async () => answer,
    streamSimple: (_model: unknown, context: unknown) => {
      requests.push(context);
      return {
        async *[Symbol.asyncIterator]() {
          yield { type: 'start', partial: answer };
          yield { type: 'done', reason: 'stop', message: answer };
        },
        result: async () => answer,
      };
    },
  } as unknown as ModelRuntime);
  vi.spyOn(SettingsManager, 'create').mockReturnValue(SettingsManager.inMemory({ compaction: { enabled: false } }));
  const declaration = {
    packageName: '@agimon-ai/po-runner',
    entry: './server.ts',
    module: './server.mjs',
    scopes: ['session' as const],
    required: true,
    owners: [{ preset: 'copilot', layer: 'default' }],
  };
  const session = await createHeadlessSessionHost({
    platform: createNodePlatform({ sessionsRoot: path.join(root, 'sessions') }),
    cwd: root,
    repoRoot: root,
    sessionId: 'native-runner',
    sessionName: 'Runner',
    launch: { provider: model.provider, model: model.id },
    environment: { HOME: root, PI_CODING_AGENT_DIR: path.join(root, 'agent') },
    piExtensions: false,
    candidates: [declaration, { ...declaration, packageName: 'fixture' }],
    selection: { preset: 'copilot', activeLayers: [], domains: [] },
    requiredServerPackages: async () => [declaration.packageName],
  });
  disposals.push(() => session.dispose());
  const apis = await serveSessionApis({
    platform: createNodePlatform(),
    sessionId: 'native-runner',
    cwd: root,
    environment: readPoSessionEnvironment('native-runner')!,
    hubToken: 'test',
    apis: [],
    mountChannel: () => ({ mounted: true, dispose() {} }),
    packages: [
      { declaration, plugin: serverPlugin },
      {
        declaration: { ...declaration, packageName: 'fixture' },
        plugin: defineEffectServerPlugin({
          name: 'fixture',
          session: {
            roots: [],
            contributions: {
              hooks: [
                asContribution(
                  defineHook({
                    name: 'fixture-native-summary',
                    description: 'Answers compaction with a fixed summary.',
                    event: 'session_before_compact' as const,
                    handle: () => ({
                      compaction: { summary: 'NATIVE SUMMARY', tokensBefore: 100, retainedTail: [] },
                    }),
                  }),
                ),
              ],
            },
          },
        }),
      },
    ],
    directEvents: { publish: () => {}, subscribe: () => () => {}, close: () => {} },
    preparePackages: session.preparePackages,
    activatePackages: session.activatePackages,
    canDispatch: session.canDispatch,
    onNotice: vi.fn(),
  });
  disposals.push(() => apis.close());
  return { session, requests };
}
describe('actual generated native runner lifecycle', () => {
  it('keeps project validation and environment precedence under the inherited trusted bridge', async () => {
    const warning = vi.spyOn(process, 'emitWarning').mockImplementation(() => {});
    await fixture(JSON.stringify({ maxResultBytes: 999999999, headRatio: 4, unknownSetting: true }));
    expect(mocks.settings).toEqual({ maxResultBytes: 262144 });
    expect(getRunnerSettings()).toEqual({});
    expect(getResultMaxBytes({ PO_RUNNER_RESULT_MAX_BYTES: '222' })).toBe(222);
    expect(warning).toHaveBeenCalledWith(expect.stringContaining('unknown key unknownSetting'));
    expect(warning).toHaveBeenCalledWith(expect.stringContaining('headRatio'));
  });

  it('initializes settings/history once and persists successful compaction recovery in canonical context without waking', async () => {
    const { session, requests } = await fixture();
    expect(mocks.settings).toEqual({ maxResultBytes: 12345, headRatio: 0.3 });
    expect(getRunnerSettings()).toEqual({});
    expect(getResultMaxBytes({ PO_RUNNER_RESULT_MAX_BYTES: '555' })).toBe(555);
    expect(mocks.sweep).toHaveBeenCalledOnce();
    expect(mocks.reconcile).toHaveBeenCalledWith(expect.objectContaining({ startup: true }));
    await session.runtime.prompt('initial evidence');
    await session.runtime.compact();
    await vi.waitFor(async () =>
      expect(
        (await session.runtime.readEntries()).entries.some(
          (entry) =>
            entry.type === 'message' &&
            entry.message.role === 'custom' &&
            entry.message.customType === 'po-runner-compaction',
        ),
      ).toBe(true),
    );
    expect(requests).toHaveLength(1);
    expect(JSON.stringify(await session.runtime.getContextMessages())).toContain('build (retained)');
    await session.runtime.prompt('check retained runner');
    expect(JSON.stringify(requests.at(-1))).toContain('build (retained)');
  });
});
