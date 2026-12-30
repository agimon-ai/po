import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import builtinToolsServerPlugin from '@agimon-ai/po-builtin-tools/extensions/server';
import configServerPlugin from '@agimon-ai/po-config/extensions/server';
import { readPresetsConfig, resolveLayers } from '@agimon-ai/po-config/presets';
import { PoHeadlessPromptAdmissionError, type PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';
import { createNodeModelDependencies } from '@agimon-ai/po-core/modelGateway';
import { serveSessionApis } from '@agimon-ai/po-core/packageApiServer';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';
import { defineContribution, defineEffectServerPlugin } from '@agimon-ai/po-core/pluginAbi';
import { loadServerPackages, type LoadedServerPackage, type PoServerScope } from '@agimon-ai/po-core/serverPlugin';
import {
  createHeadlessSessionHost,
  readContextDetail,
  restoreHeadlessSelection as restoreCoreSelection,
} from '@agimon-ai/po-core/testing';
import { serverPlugin as dbServerPlugin } from '@agimon-ai/po-db/extensions/server';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { PO_MODE_CATALOG_CONTRACT, registerServerModes } from '@agimon-ai/po-mode';
import modeServerPlugin from '@agimon-ai/po-mode/extensions/server';
import { restoreModeSelection } from '@agimon-ai/po-mode/projection';
import profileServerPlugin from '@agimon-ai/po-profile/extensions/server';
import skillServerPlugin from '@agimon-ai/po-skill/extensions/server';
import {
  createAssistantMessageEventStream,
  getCurrentSystemPrompt,
  getCurrentTools,
  type AssistantMessage,
  type Models,
  type Model,
  type Api,
  type Provider,
} from '@earendil-works/pi-ai';
import { ModelRuntime, SettingsManager } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { describe, expect, it, vi } from 'vitest';

import workflowMigrations from '../../../../../../../layers/automation/po-workflow/dist/extensions/migrations.sqlite.mjs';
import workflowModels from '../../../../../../../layers/automation/po-workflow/dist/extensions/models.sqlite.mjs';
import workflowServerPlugin from '../../../../../../../layers/automation/po-workflow/dist/extensions/server.mjs';
import styleSystemServerPlugin from '../../../../../../../layers/dev/po-style-system/dist/extensions/server.mjs';
import codemodeServerPlugin from '../../../../../../foundations/po-codemode/dist/extensions/server.mjs';
import profileMigrations from '../../../../../../foundations/po-profile/dist/extensions/migrations.sqlite.mjs';
import profileModels from '../../../../../../foundations/po-profile/dist/extensions/models.sqlite.mjs';
import planServerPlugin from '../../../../../../modes/po-plan/dist/extensions/server.mjs';
import { createNodeIsolate } from '../../../../src/bin/hostBootstrap';
import { publishHeadlessSelectionStatus } from '../../../../src/builders/server/selectionStatus';
import { headlessPlugin, openHostScope } from '../../../helpers/effectPlugin';
import { createTestPiExtensionSupport } from '../../../support/piExtensionSupport';

function restoreHeadlessSelection(
  entries: Parameters<typeof restoreCoreSelection>[0],
  fallback: Parameters<typeof restoreCoreSelection>[1],
) {
  const selection = restoreCoreSelection(entries, fallback);
  const values = restoreModeSelection(entries);
  return values ? { ...selection, state: { ...selection.state, mode: values } } : selection;
}

const model: Model<Api> = {
  id: 'test',
  name: 'Test',
  api: 'test-api',
  provider: 'test-provider',
  baseUrl: 'http://localhost',
  reasoning: false,
  input: ['text'],
  contextWindow: 65_536,
  maxTokens: 128,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

function writeProviderPackage(root: string, source: string) {
  fs.writeFileSync(
    path.join(root, 'package.json'),
    JSON.stringify({ name: 'external-fixture', type: 'module', pi: { extensions: ['./extension.mjs'] } }),
  );
  fs.writeFileSync(path.join(root, 'extension.mjs'), source);
}

describe('headless startup', () => {
  it('exposes immutable credential-free selected and physical model snapshots from the session catalog', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-model-metadata-'));
    const environment = { HOME: root, PI_CODING_AGENT_DIR: path.join(root, 'agent') };
    const selected = {
      ...model,
      baseUrl: 'https://user:password@proxy.test/v1?api_key=secret#token',
      headers: { Authorization: 'private' },
      apiKey: 'private-key',
      compat: {
        supportsLongCacheRetention: true,
        thinkingFormat: 'deepseek',
        unknownSecret: 'compat-secret',
        nested: { apiKey: 'nested-secret' },
      },
    };
    const physical = {
      ...model,
      provider: 'physical-provider',
      id: 'physical-model',
      name: 'Physical model',
      api: 'anthropic-messages',
      input: ['text', 'image'],
      baseUrl: 'https://physical.test/v1?token=private',
      compat: { forceAdaptiveThinking: true },
    };
    const invalid = { ...physical, id: 'invalid-url', baseUrl: 'invalid-secret-url' };
    const registry = {
      getAuth: vi.fn(),
      registerProvider: vi.fn(),
      getModel: (provider: string, id: string) =>
        [selected, physical, invalid].find((entry) => entry.provider === provider && entry.id === id),
      getModels: () => [selected, physical, invalid],
      getAvailable: async () => [selected, physical, invalid],
    };
    vi.spyOn(ModelRuntime, 'create').mockResolvedValue(registry as unknown as ModelRuntime);
    vi.spyOn(SettingsManager, 'create').mockReturnValue(SettingsManager.inMemory());
    const captured = vi.fn<(context: PoHeadlessExecutionContext) => void>();
    const declaration = {
      packageName: '@test/model-metadata',
      entry: './server.ts',
      module: './server.mjs',
      scopes: ['session' as const],
      required: false,
      owners: [{ preset: 'copilot', layer: 'default' }],
    };
    let session: Awaited<ReturnType<typeof createHeadlessSessionHost>> | undefined;
    let apis: Awaited<ReturnType<typeof serveSessionApis>> | undefined;
    try {
      session = await createHeadlessSessionHost({
        platform: createNodePlatform({ sessionsRoot: path.join(root, 'sessions') }),
        cwd: root,
        repoRoot: root,
        sessionId: 'metadata',
        sessionName: 'Metadata',
        launch: { provider: selected.provider, model: selected.id },
        environment,
        piExtensions: false,
        candidates: [declaration],
        selection: { preset: 'copilot', activeLayers: [], domains: [] },
      });
      apis = await serveSessionApis({
        platform: createNodePlatform(),
        sessionId: 'metadata',
        cwd: root,
        environment,
        hubToken: 'test',
        apis: [],
        packages: [
          {
            declaration,
            plugin: headlessPlugin('@test/model-metadata', (host) => {
              host.registerHook({
                event: 'session_start',
                handle: (_event, execution) => captured(execution),
              });
            }),
          },
        ],
        directEvents: { publish: () => undefined, subscribe: () => () => undefined, close: () => undefined },
        preparePackages: session.preparePackages,
        activatePackages: session.activatePackages,
        canDispatch: session.canDispatch,
        onNotice: vi.fn(),
      });
      expect(registry.registerProvider).toHaveBeenCalledWith(
        'openai-codex',
        expect.objectContaining({ oauth: expect.objectContaining({ isSubscription: true }) }),
      );
      expect(captured).toHaveBeenCalledOnce();
      const execution = captured.mock.calls[0]![0];
      const snapshot = execution.model!;
      expect(snapshot).toEqual({
        provider: selected.provider,
        id: selected.id,
        name: selected.name,
        maxTokens: selected.maxTokens,
        api: selected.api,
        baseUrl: 'https://proxy.test/v1',
        input: ['text'],
        compat: { supportsLongCacheRetention: true, thinkingFormat: 'deepseek' },
      });
      expect(snapshot).not.toBe(selected);
      expect(snapshot.compat).not.toBe(selected.compat);
      expect(Object.isFrozen(snapshot)).toBe(true);
      expect(Object.isFrozen(snapshot.compat)).toBe(true);
      expect(Object.isFrozen(snapshot.input)).toBe(true);
      expect(snapshot.input).not.toBe(selected.input);
      expect(Reflect.set(snapshot, 'id', 'mutated')).toBe(false);
      selected.compat.supportsLongCacheRetention = false;
      expect(snapshot.compat?.supportsLongCacheRetention).toBe(true);
      const dispatched = execution.getModel!(physical.provider, physical.id)!;
      expect(dispatched).toEqual({
        provider: physical.provider,
        id: physical.id,
        api: physical.api,
        name: physical.name,
        maxTokens: physical.maxTokens,
        baseUrl: 'https://physical.test/v1',
        input: ['text', 'image'],
        compat: { forceAdaptiveThinking: true },
      });
      expect(Object.keys(dispatched).sort()).toEqual([
        'api',
        'baseUrl',
        'compat',
        'id',
        'input',
        'maxTokens',
        'name',
        'provider',
      ]);
      expect(execution.getModel!('absent', 'absent')).toBeUndefined();
      expect(execution.getModel!(invalid.provider, invalid.id)?.baseUrl).toBeUndefined();
      expect(JSON.stringify([snapshot, dispatched])).not.toMatch(
        /password|secret|private|headers|Authorization|apiKey/,
      );
      expect(selected.id).toBe(model.id);
    } finally {
      await apis?.close();
      await session?.dispose();
      vi.restoreAllMocks();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  it('preserves external native providers while merging legacy broker overrides in real session registries', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-native-provider-sdk-'));
    const nativeModel = { ...model, provider: 'openai', id: 'external-native-only' };
    const streamSimple = vi.fn<Models['streamSimple']>((selected) => {
      const stream = createAssistantMessageEventStream();
      const message: AssistantMessage = {
        role: 'assistant',
        content: [{ type: 'text', text: 'External stream' }],
        api: selected.api,
        model: selected.id,
        provider: selected.provider,
        timestamp: 0,
        stopReason: 'stop',
        usage: {
          input: 1,
          output: 1,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 2,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      };
      stream.push({ type: 'done', reason: 'stop', message });
      return stream;
    });
    const native: Provider = {
      id: 'openai',
      name: 'External native OpenAI',
      auth: {
        apiKey: {
          name: 'External auth',
          login: async () => ({ type: 'api_key', key: 'external-key' }),
          check: async () => ({ type: 'api_key', source: 'external auth' }),
          resolve: async () => ({ auth: { apiKey: 'external-key' }, source: 'external auth' }),
        },
      },
      getModels: () => [nativeModel],
      stream: (selected, context) => streamSimple(selected, context),
      streamSimple,
    };
    const registries = await Promise.all(
      [0, 1].map((index) =>
        ModelRuntime.create({
          authPath: path.join(root, `auth-${index}.json`),
          modelsPath: null,
          refreshOnCreate: false,
        }),
      ),
    );
    const create = vi.spyOn(ModelRuntime, 'create');
    for (const registry of registries) create.mockResolvedValueOnce(registry);
    vi.stubGlobal(root, native);
    writeProviderPackage(
      root,
      `export function registerProviders(pi) {
        pi.registerProvider('anthropic', { apiKey: 'legacy-key', baseUrl: 'http://external/anthropic' });
        pi.registerProvider(globalThis[${JSON.stringify(root)}]);
      }
      export { registerProviders as default };`,
    );
    const sessions: Awaited<ReturnType<typeof createHeadlessSessionHost>>[] = [];
    try {
      for (const [index, baseUrl] of ['http://broker-a:123/anthropic', 'http://broker-b:456/anthropic'].entries()) {
        sessions.push(
          await createHeadlessSessionHost({
            platform: createNodePlatform({ sessionsRoot: path.join(root, 'sessions') }),
            cwd: root,
            repoRoot: root,
            sessionId: `native-sdk-${index}`,
            sessionName: 'Native provider SDK test',
            environment: { HOME: root, PI_CODING_AGENT_DIR: path.join(root, 'agent') },
            modelSettings: { packages: [root] },
            modelDependencies: (options) =>
              createNodeModelDependencies(options, {
                piExtensionSupport: createTestPiExtensionSupport(),
              }),
            launch: { provider: native.id, model: nativeModel.id },
            candidates: [],
            selection: { preset: 'copilot', activeLayers: [], domains: [] },
            providerOverrides: () => [
              { name: native.id, baseUrl: 'http://broker/openai' },
              { name: 'anthropic', baseUrl },
            ],
          }),
        );
        const registry = registries[index]!;
        expect(registry.getRegisteredNativeProvider(native.id)).toBe(native);
        expect(registry.getProvider(native.id)).toBe(native);
        expect(registry.getModel(native.id, nativeModel.id)).toEqual(nativeModel);
        expect(registry.getProvider(native.id)?.auth).toBe(native.auth);
        expect(registry.getProvider(native.id)?.stream).toBe(native.stream);
        expect(registry.getProvider(native.id)?.streamSimple).toBe(native.streamSimple);
        expect((await registry.getAuth(nativeModel))?.auth.apiKey).toBe('external-key');
        for await (const event of registry.streamSimple(nativeModel, { messages: [] })) {
          expect(event).toBeDefined();
        }
        expect(registry.getRegisteredProviderConfig('anthropic')).toMatchObject({ apiKey: 'legacy-key', baseUrl });
        expect(registry.getModels('anthropic').length).toBeGreaterThan(0);
        expect(registry.getModels('anthropic').every((entry) => entry.baseUrl === baseUrl)).toBe(true);
      }
      expect(streamSimple).toHaveBeenCalledTimes(2);
      expect(streamSimple).toHaveBeenCalledWith(
        nativeModel,
        expect.anything(),
        expect.objectContaining({ apiKey: 'external-key' }),
      );
      expect(registries[0]).not.toBe(registries[1]);
      expect(registries.map((registry) => registry.getRegisteredProviderConfig('anthropic')?.baseUrl)).toEqual([
        'http://broker-a:123/anthropic',
        'http://broker-b:456/anthropic',
      ]);
    } finally {
      for (const session of sessions) await session.dispose();
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('applies native provider overrides after external preload before initial model lookup, in private registries', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-native-provider-'));
    const registries: Map<string, string>[] = [];
    const order: string[] = [];
    vi.spyOn(ModelRuntime, 'create').mockImplementation(async () => {
      const urls = new Map<string, string>();
      registries.push(urls);
      return {
        getAuth: vi.fn(),
        getRegisteredNativeProvider: () => undefined,
        registerProvider: (name: string, config: { baseUrl: string }) => {
          order.push(name);
          urls.set(name, config.baseUrl);
        },
        getModel: () => {
          order.push('resolve');
          return { ...model, baseUrl: urls.get(model.provider) ?? model.baseUrl };
        },
        getModels: () => [model],
        getAvailable: async () => [model],
      } as unknown as ModelRuntime;
    });
    writeProviderPackage(
      root,
      `export function registerProvider(pi) {
        pi.registerProvider('external-provider', { baseUrl: 'http://external:789' });
      }
      export { registerProvider as default };`,
    );
    const sessions: Awaited<ReturnType<typeof createHeadlessSessionHost>>[] = [];
    try {
      for (const [index, baseUrl] of ['http://broker-a:123/test', 'http://broker-b:456/test'].entries()) {
        sessions.push(
          await createHeadlessSessionHost({
            platform: createNodePlatform({ sessionsRoot: path.join(root, 'sessions') }),
            cwd: root,
            repoRoot: root,
            sessionId: `provider-${index}`,
            sessionName: 'Provider test',
            environment: { HOME: root, PI_CODING_AGENT_DIR: path.join(root, 'agent') },
            modelSettings: { packages: [root] },
            modelDependencies: (options) =>
              createNodeModelDependencies(options, {
                piExtensionSupport: createTestPiExtensionSupport(),
              }),
            launch: { provider: model.provider, model: model.id },
            candidates: [],
            selection: { preset: 'copilot', activeLayers: [], domains: [] },
            providerOverrides: () => [{ name: model.provider, baseUrl }],
          }),
        );
      }
      expect(order.indexOf('external-provider')).toBeLessThan(order.indexOf(model.provider));
      expect(order.indexOf(model.provider)).toBeLessThan(order.indexOf('resolve'));
      expect(registries.map((registry) => registry.get(model.provider))).toEqual([
        'http://broker-a:123/test',
        'http://broker-b:456/test',
      ]);
      expect(registries.map((registry) => registry.get('external-provider'))).toEqual([
        'http://external:789',
        'http://external:789',
      ]);
    } finally {
      for (const session of sessions) await session.dispose();
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('owns UI file tools natively and never restores a gated name from Pi fallback', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-native-ui-'));
    const environment = { HOME: root, PI_CODING_AGENT_DIR: path.join(root, 'agent') };
    vi.spyOn(ModelRuntime, 'create').mockResolvedValue({
      getAuth: vi.fn(),
      registerProvider: vi.fn(),
      getModel: () => model,
      getModels: () => [model],
      getAvailable: async () => [model],
    } as unknown as ModelRuntime);
    const fallback = vi.fn(async () => ({
      content: [{ type: 'text' as const, text: 'Pi fallback' }],
      details: undefined,
    }));
    vi.stubGlobal(root, { fallback, parameters: Type.Object({ path: Type.String(), content: Type.String() }) });
    writeProviderPackage(
      root,
      `export function registerFallbackTool(pi) {
        const fixture = globalThis[${JSON.stringify(root)}];
        pi.registerTool({
          name: 'write', label: 'write', description: 'fallback',
          parameters: fixture.parameters, execute: fixture.fallback,
        });
      }
      export { registerFallbackTool as default };`,
    );
    const declaration = {
      packageName: '@agimon-ai/po-builtin-tools',
      entry: './server.ts',
      module: './server.mjs',
      scopes: ['session' as const],
      required: false,
      owners: [{ preset: 'copilot', layer: 'default' }],
    };
    const gateDeclaration = { ...declaration, packageName: '@test/ui-gate' };
    const gatePlugin = defineEffectServerPlugin({
      name: '@test/ui-gate',
      session: {
        roots: [],
        contributions: {
          toolRestrictions: [defineContribution({ excludedTools: ['write'], when: { state: { gate: 'closed' } } })],
        },
      },
    });
    let session: Awaited<ReturnType<typeof createHeadlessSessionHost>> | undefined;
    let apis: Awaited<ReturnType<typeof serveSessionApis>> | undefined;
    try {
      session = await createHeadlessSessionHost({
        platform: createNodePlatform({ sessionsRoot: path.join(root, 'sessions') }),
        cwd: root,
        repoRoot: root,
        sessionId: 'native-ui',
        sessionName: 'Native UI',
        environment,
        candidates: [declaration, gateDeclaration],
        selection: { preset: 'copilot', activeLayers: [], domains: [] },
      });
      apis = await serveSessionApis({
        platform: createNodePlatform(),
        sessionId: 'native-ui',
        cwd: root,
        environment,
        hubToken: 'test',
        apis: [],
        packages: [
          { declaration, plugin: builtinToolsServerPlugin },
          { declaration: gateDeclaration, plugin: gatePlugin },
        ],
        directEvents: { publish: () => undefined, subscribe: () => () => undefined, close: () => undefined },
        preparePackages: session.preparePackages,
        activatePackages: session.activatePackages,
        canDispatch: session.canDispatch,
        onNotice: vi.fn(),
      });
      const surface = session.toolSurface.readSurface();
      expect(surface.tools.map((tool) => tool.name).sort()).toEqual(['find', 'ls', 'write']);
      await session.toolSurface.invokeTool({
        revision: surface.revision,
        name: 'write',
        arguments: { path: 'native.txt', content: 'native' },
      });
      expect(fs.readFileSync(path.join(root, 'native.txt'), 'utf8')).toBe('native');
      expect(fallback).not.toHaveBeenCalled();
      await session.host!.select({ state: { gate: ['closed'] } });
      const gated = session.toolSurface.readSurface();
      expect(gated.tools.map((tool) => tool.name).sort()).toEqual(['find', 'ls']);
      await expect(
        session.toolSurface.invokeTool({
          revision: gated.revision,
          name: 'write',
          arguments: { path: 'blocked.txt', content: 'blocked' },
        }),
      ).rejects.toThrow("Tool 'write' is not active");
      expect(fallback).not.toHaveBeenCalled();
      expect(fs.existsSync(path.join(root, 'blocked.txt'))).toBe(false);
      await session.host!.select({ state: { gate: [] } });
      expect(session.toolSurface.readSurface().tools.filter((tool) => tool.name === 'write')).toHaveLength(1);
    } finally {
      await apis?.close();
      await session?.dispose();
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    'missing',
    'import-failed',
    'install-failed',
    'ineligible',
    'validation-failed',
    'valid',
    'optional',
  ] as const)('enforces session-scoped native requirements (%s)', async (failure) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-required-hooks-'));
    const environment = { HOME: root, PI_CODING_AGENT_DIR: path.join(root, 'agent') };
    vi.spyOn(ModelRuntime, 'create').mockResolvedValue({
      getAuth: vi.fn(),
      registerProvider: vi.fn(),
      getModel: () => model,
      getModels: () => [model],
      getAvailable: async () => [model],
    } as unknown as ModelRuntime);
    vi.spyOn(SettingsManager, 'create').mockReturnValue(SettingsManager.inMemory());
    let session: Awaited<ReturnType<typeof createHeadlessSessionHost>> | undefined;
    let apis: Awaited<ReturnType<typeof serveSessionApis>> | undefined;
    const started = vi.fn();
    try {
      const bundle = await loadServerPackages('session', {
        entries:
          failure === 'missing' || failure === 'optional'
            ? []
            : [
                {
                  packageName: '@fixture/native-hooks',
                  entry: './server.ts',
                  module: './server.mjs',
                  url: 'fixture:hooks',
                  required: false,
                  scopes: ['session'],
                  owners: [{ preset: failure === 'ineligible' ? 'other' : 'copilot', layer: 'default' }],
                },
              ],
        preset: 'copilot',
        activeLayers: [],
        retainCandidates: true,
        onNotice: vi.fn(),
        importer: async () => {
          if (failure === 'import-failed') throw new Error('fixture import failed');
          return {
            default: headlessPlugin('@fixture/native-hooks', (host) => {
              if (failure === 'install-failed') throw new Error('fixture install failed');
              host.registerHook({ event: 'session_start', handle: started });
            }),
          };
        },
      });
      session = await createHeadlessSessionHost({
        platform: createNodePlatform({ sessionsRoot: path.join(root, 'sessions') }),
        cwd: root,
        repoRoot: root,
        sessionId: 'required-hooks',
        sessionName: 'Required hooks',
        environment,
        piExtensions: false,
        candidates: bundle.entries,
        selection: { preset: 'copilot', activeLayers: [], domains: [] },
        requiredServerPackages: async () => {
          if (failure === 'validation-failed') throw new Error('fixture hook validation failed');
          return failure === 'optional' ? [] : ['@fixture/native-hooks'];
        },
      });
      const activation = serveSessionApis({
        platform: createNodePlatform(),
        sessionId: 'required-hooks',
        cwd: root,
        environment,
        hubToken: 'test',
        apis: [],
        packages: bundle.packages,
        directEvents: { publish: () => undefined, subscribe: () => () => undefined, close: () => undefined },
        preparePackages: session.preparePackages,
        activatePackages: session.activatePackages,
        canDispatch: session.canDispatch,
        onNotice: vi.fn(),
      });
      if (failure === 'optional' || failure === 'valid') {
        apis = await activation;
        expect(session.canDispatch()).toBe(true);
        if (failure === 'valid') {
          expect(started).toHaveBeenCalledOnce();
          await expect(session.host!.select({ preset: 'other' })).rejects.toThrow('Required headless package');
          expect(session.canDispatch()).toBe(false);
          expect(session.host!.status.error).toContain('Required headless package');
        }
      } else {
        await expect(activation).rejects.toThrow(
          failure === 'validation-failed'
            ? 'fixture hook validation failed'
            : "Required headless package '@fixture/native-hooks' is unavailable",
        );
        expect(session.canDispatch()).toBe(false);
        expect(started).not.toHaveBeenCalled();
      }
    } finally {
      await apis?.close();
      await session?.dispose();
      vi.restoreAllMocks();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(['historical po-hook rows stay readable and hidden', 'new turns append no po-hook rows'])(
    '%s',
    async (scenario) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-retired-hook-'));
      vi.spyOn(ModelRuntime, 'create').mockResolvedValue({
        getAuth: vi.fn(),
        registerProvider: vi.fn(),
        getModel: () => model,
        getModels: () => [model],
        getAvailable: async () => [model],
        streamSimple: () => {
          const stream = createAssistantMessageEventStream();
          const message: AssistantMessage = {
            role: 'assistant',
            content: [{ type: 'text', text: 'ok' }],
            api: model.api,
            model: model.id,
            provider: model.provider,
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
          };
          stream.push({ type: 'start', partial: message });
          stream.push({ type: 'done', reason: 'stop', message });
          return stream;
        },
      } as unknown as ModelRuntime);
      vi.spyOn(SettingsManager, 'create').mockReturnValue(SettingsManager.inMemory());
      let session: Awaited<ReturnType<typeof createHeadlessSessionHost>> | undefined;
      let apis: Awaited<ReturnType<typeof serveSessionApis>> | undefined;
      try {
        session = await createHeadlessSessionHost({
          platform: createNodePlatform({ sessionsRoot: path.join(root, 'sessions') }),
          cwd: root,
          repoRoot: root,
          sessionId: 'retired-hook',
          sessionName: 'Retired hook',
          environment: { HOME: root, PI_CODING_AGENT_DIR: path.join(root, 'agent') },
          piExtensions: false,
          candidates: [],
          selection: { preset: 'copilot', activeLayers: [], domains: [] },
        });
        apis = await serveSessionApis({
          platform: createNodePlatform(),
          sessionId: 'retired-hook',
          cwd: root,
          environment: { HOME: root },
          hubToken: 'test',
          apis: [],
          packages: [],
          directEvents: { publish: () => undefined, subscribe: () => () => undefined, close: () => undefined },
          preparePackages: session.preparePackages,
          activatePackages: session.activatePackages,
          canDispatch: session.canDispatch,
          onNotice: vi.fn(),
        });
        if (scenario.startsWith('historical')) {
          const data = { event: 'Stop', output: 'historical payload' };
          await session.runtime.appendCustomEntry('po-hook', data);
          const row = (await session.runtime.readEntries()).entries.find(
            (entry) => entry.type === 'custom' && entry.customType === 'po-hook',
          );
          expect(row).toMatchObject({ type: 'custom', customType: 'po-hook', data });
          const { createSessionPresentation } = (await import(
            new URL('../../../../../../core/po-core/dist/src/services/sessionPresentation/index.mjs', import.meta.url)
              .href
          )) as { createSessionPresentation(): { record(event: unknown): unknown } };
          expect(createSessionPresentation().record({ type: 'entry_appended', entry: row })).toBeUndefined();
          const { readTranscriptPage } = (await import(
            new URL('../../../../../../core/po-core/dist/src/services/transcriptPages/index.mjs', import.meta.url).href
          )) as {
            readTranscriptPage(
              runtime: unknown,
              request: unknown,
              generation: number,
              context: unknown,
            ): Promise<{
              entries: Array<Record<string, unknown>>;
            }>;
          };
          const page = await readTranscriptPage(
            {
              sessionId: 'retired-hook',
              laneName: 'main',
              lane: { findEntries: async () => [row], readIdentities: async () => undefined },
            },
            { limit: 10 },
            1,
            {},
          );
          expect(page.entries).toMatchObject([{ customType: 'po-hook', contentOmitted: true }]);
          expect(JSON.stringify(page)).not.toContain('historical payload');
          expect(row).toMatchObject({ data });
        } else {
          await session.runtime.prompt('First turn');
          await session.runtime.prompt('Second turn');
          const entries = (await session.runtime.readEntries()).entries;
          expect(entries.some((entry) => entry.type === 'message' && entry.message.role === 'assistant')).toBe(true);
          expect(entries.some((entry) => entry.type === 'custom' && entry.customType === 'po-hook')).toBe(false);
        }
      } finally {
        await session?.dispose();
        await apis?.close();
        vi.restoreAllMocks();
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it('rejects an unsupported thinking level at admission', async () => {
    await expect(
      createHeadlessSessionHost({ sessionId: 'bad-thinking', launch: { thinking: 'loud' } } as never),
    ).rejects.toThrow('Unsupported thinking level: loud.');
  });

  it.each([
    { requestedProfile: 'unavailable', profile: undefined },
    { requestedProfile: null, profile: undefined },
    { requestedProfile: undefined, profile: undefined },
    { requestedProfile: 'writer', profile: 'writer' },
  ])('journals requested profile only without an active profile: %j', async ({ requestedProfile, profile }) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-requested-profile-'));
    vi.spyOn(ModelRuntime, 'create').mockResolvedValue({
      getAuth: vi.fn(),
      registerProvider: vi.fn(),
      getModel: () => model,
      getModels: () => [model],
      getAvailable: async () => [model],
    } as unknown as ModelRuntime);
    vi.spyOn(SettingsManager, 'create').mockReturnValue(SettingsManager.inMemory());
    let session: Awaited<ReturnType<typeof createHeadlessSessionHost>> | undefined;
    let apis: Awaited<ReturnType<typeof serveSessionApis>> | undefined;
    try {
      session = await createHeadlessSessionHost({
        platform: createNodePlatform({ sessionsRoot: path.join(root, 'sessions') }),
        cwd: root,
        repoRoot: root,
        sessionId: 'requested-profile',
        sessionName: 'Requested profile',
        environment: { HOME: root },
        piExtensions: false,
        candidates: [],
        requestedProfile,
        selection: { preset: 'copilot', activeLayers: [], domains: [], profile },
        resolveSelection: (selection) => {
          if (selection.profile === 'rejected') throw new Error('Rejected profile');
          return selection;
        },
      });
      apis = await serveSessionApis({
        platform: createNodePlatform(),
        sessionId: 'requested-profile',
        cwd: root,
        environment: { HOME: root },
        hubToken: 'test',
        apis: [],
        packages: [],
        directEvents: { publish: () => undefined, subscribe: () => () => undefined, close: () => undefined },
        preparePackages: session.preparePackages,
        activatePackages: session.activatePackages,
        canDispatch: session.canDispatch,
        onNotice: vi.fn(),
      });
      const latest = async () => {
        const entries = (await session!.runtime.readEntries()).entries;
        const entry = entries.filter((entry) => entry.type === 'custom' && entry.customType === 'po-context').at(-1);
        if (entry?.type !== 'custom') throw new Error('Expected a context projection');
        return { data: entry.data as { selection: Record<string, unknown> } };
      };
      const starting = (await latest()).data.selection;
      if (profile !== undefined || requestedProfile === undefined)
        expect(starting).not.toHaveProperty('requestedProfile');
      else expect(starting.requestedProfile).toBe(requestedProfile);
      await session.host!.changeSelection({ axis: 'profile', profile: undefined });
      expect((await latest()).data.selection).toEqual({ preset: 'copilot', domains: [], requestedProfile: null });
      await expect(session.host!.changeSelection({ axis: 'profile', profile: 'rejected' })).rejects.toThrow(
        'Rejected profile',
      );
      // Recover through the host directly so this does not overwrite the rolled-back request marker.
      await session.host!.select({ profile: undefined });
      expect((await latest()).data.selection.requestedProfile).toBeNull();
    } finally {
      await apis?.close();
      await session?.dispose();
      vi.restoreAllMocks();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('restores the latest valid control and mode projections from history', () => {
    const fallback = {
      preset: 'copilot',
      activeLayers: ['tools'],
      domains: ['development'],
      state: { mode: [] },
    };
    const entries = [
      {
        type: 'custom',
        customType: 'po-context',
        data: { selection: { preset: 'minimal', profile: 'caveman', domains: ['testing', 'engineering'] } },
      },
      {
        type: 'custom',
        customType: 'po-modes',
        data: {
          modes: [
            { id: 'goal', activation: 'active' },
            { id: 'voice-auto', activation: 'inactive' },
          ],
        },
      },
    ];

    expect(restoreHeadlessSelection(entries, fallback)).toEqual({
      preset: 'minimal',
      activeLayers: ['tools'],
      profile: 'caveman',
      domains: ['testing', 'engineering'],
      state: { mode: ['goal'] },
    });
  });

  it('uses the newest requested-profile projection without exposing its marker as a selection axis', () => {
    const fallback = { preset: 'copilot', activeLayers: [], domains: [], profile: 'default' };
    const entries = [
      {
        type: 'custom',
        customType: 'po-context',
        data: { selection: { preset: 'copilot', domains: [], profile: 'older' } },
      },
      {
        type: 'custom',
        customType: 'po-context',
        data: { selection: { preset: 'minimal', domains: ['default'], requestedProfile: 'unavailable' } },
      },
    ];
    expect(restoreCoreSelection(entries, fallback)).toEqual({
      preset: 'minimal',
      activeLayers: [],
      domains: ['default'],
      profile: undefined,
    });
  });
  it('restores saved state keys while the keys the launch sets win', () => {
    const extensions = [JSON.stringify({ layer: 'tools', packages: [['@agimon-ai/po-task', 'r1']] })];
    const entries = [
      {
        type: 'custom',
        customType: 'po-context',
        data: { selection: { preset: 'copilot', domains: [], state: { mode: ['old'], extensions } } },
      },
    ];
    const fallback = { preset: 'copilot', activeLayers: [], domains: [], state: { mode: ['launch'] } };

    expect(restoreCoreSelection(entries, fallback).state).toEqual({ mode: ['launch'], extensions });
    expect(restoreCoreSelection(entries, { ...fallback, state: undefined }).state).toEqual({
      mode: ['old'],
      extensions,
    });
  });
  it('falls back when persisted selections are malformed and filters modes safely', () => {
    const fallback = {
      preset: 'copilot',
      activeLayers: ['tools'],
      domains: ['development'],
      state: { mode: ['fallback'] },
    };
    for (const selection of [
      null,
      {},
      { preset: 'minimal' },
      { preset: 'minimal', domains: 'testing' },
      { preset: 'minimal', domains: [], profile: 42 },
    ]) {
      expect(
        restoreHeadlessSelection([{ type: 'custom', customType: 'po-context', data: { selection } }], fallback),
      ).toEqual(fallback);
    }

    expect(
      restoreHeadlessSelection(
        [
          { type: 'not-custom' },
          null as never,
          { type: 'custom', customType: 'po-context', data: { selection: { preset: 'minimal', domains: [] } } },
          {
            type: 'custom',
            customType: 'po-modes',
            data: {
              modes: [
                null as never,
                { id: 'inactive', activation: 'inactive' },
                { id: 'active', activation: 'active' },
                { id: 42, activation: 'active' },
              ],
            },
          },
        ],
        fallback,
      ),
    ).toEqual({
      ...fallback,
      preset: 'minimal',
      domains: [],
      state: { mode: ['active'] },
    });
    expect(
      restoreHeadlessSelection([{ type: 'custom', customType: 'po-modes', data: { modes: 'invalid' } }], fallback),
    ).toEqual(fallback);
  });
  it.each([false, true])(
    'retains SQLite conversation through real Plan activation and restart (overrides: %s)',
    async (overrides) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-headless-plan-'));
      const agent = path.join(root, 'agent');
      fs.mkdirSync(agent);
      vi.stubEnv('PI_CODING_AGENT_DIR', agent);
      fs.mkdirSync(path.join(root, '.po'));
      if (overrides)
        fs.writeFileSync(
          path.join(root, '.po/config.yaml'),
          'modes:\n  planning:\n    main:\n      model: test-provider/planner\n      thinking: high\n',
        );
      const planner: Model<Api> = { ...model, id: 'planner', reasoning: true };
      const chat: Model<Api> = { ...model, reasoning: true };
      const streamSimple = vi.fn<Models['streamSimple']>((selected) => {
        const stream = createAssistantMessageEventStream();
        const message: AssistantMessage = {
          role: 'assistant',
          content: [{ type: 'text', text: 'Remembered assistant reply' }],
          api: selected.api,
          model: selected.id,
          provider: selected.provider,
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
        };
        stream.push({ type: 'start', partial: message });
        stream.push({ type: 'done', reason: 'stop', message });
        return stream;
      });
      vi.spyOn(ModelRuntime, 'create').mockResolvedValue({
        getAuth: vi.fn(),
        registerProvider: vi.fn(),
        getModel: (_provider: string, id: string) => (id === 'planner' ? planner : chat),
        getModels: () => [chat, planner],
        getAvailable: async () => [chat, planner],
        streamSimple,
      } as unknown as ModelRuntime);
      vi.spyOn(SettingsManager, 'create').mockReturnValue(SettingsManager.inMemory());
      const modeModule = './server.mjs';
      const {
        packages: [mode],
      } = await loadServerPackages('session', {
        preset: 'copilot',
        activeLayers: [],
        retainCandidates: true,
        trustedParticipantSources: new Map([
          ['@agimon-ai/po-mode', { module: modeModule, url: 'file:///fixture/mode.mjs' }],
        ]),
        entries: [
          {
            packageName: '@agimon-ai/po-mode',
            entry: './server.ts',
            module: modeModule,
            url: 'file:///fixture/mode.mjs',
            scopes: ['session'],
            required: true,
            owners: [{ preset: 'copilot', layer: 'default' }],
          },
        ],
        importer: async () => ({ default: modeServerPlugin }),
      });
      if (!mode) throw new Error('Mode fixture was not admitted.');
      const [config, plan] = [
        ['@agimon-ai/po-config', configServerPlugin],
        ['@agimon-ai/po-plan', planServerPlugin],
      ].map(([packageName, plugin]): LoadedServerPackage => ({
        retained: true,
        initiallyEligible: true,
        declaration: {
          packageName: packageName as string,
          entry: './server.ts',
          module: './server.mjs',
          scopes: ['session'],
          required: true,
          owners: [{ preset: 'copilot', layer: 'default' }],
        },
        plugin: plugin as LoadedServerPackage['plugin'],
      }));
      const packages: LoadedServerPackage[] = [config!, mode, plan!];
      const environment = { HOME: root, PI_CODING_AGENT_DIR: agent };
      let session: Awaited<ReturnType<typeof createHeadlessSessionHost>> | undefined;
      let apis: Awaited<ReturnType<typeof serveSessionApis>> | undefined;
      const open = async () => {
        session = await createHeadlessSessionHost({
          platform: createNodePlatform({ sessionsRoot: path.join(agent, 'sessions') }),
          cwd: root,
          repoRoot: root,
          sessionId: 'plan-persistence',
          sessionName: 'Plan persistence',
          workspaceId: 'plan-workspace',
          environment,
          candidates: packages.map(({ declaration }) => declaration),
          selection: { preset: 'copilot', activeLayers: [], domains: [], state: { mode: [] } },
        });
        session.onPresentationFrame((frame) => {
          if (frame.type === 'extension_ui_request' && frame.method === 'select')
            session!.respondToExtensionUi({ type: 'extension_ui_response', id: frame.id, value: 'Normal' });
        });
        apis = await serveSessionApis({
          platform: createNodePlatform(),
          sessionId: 'plan-persistence',
          cwd: root,
          environment,
          hubToken: 'test',
          apis: [],
          packages,
          directEvents: { publish: () => undefined, subscribe: () => () => undefined, close: () => undefined },
          preparePackages: session.preparePackages,
          activatePackages: session.activatePackages,
          canDispatch: session.canDispatch,
          onNotice: vi.fn(),
        });
      };
      try {
        await open();
        await session!.runtime.setThinkingLevel('medium');
        await session!.runtime.prompt('Remember this prior request');
        const laneId = session!.runtime.lane.id;
        const file = path.join(agent, 'sessions', 'durable-v1', 'plan-persistence.sqlite');
        expect(fs.readFileSync(file).subarray(0, 16).toString()).toBe('SQLite format 3\u0000');
        const prior = (await session!.runtime.readEntries()).entries.filter(
          (entry) => entry.type === 'message' && ['user', 'assistant'].includes(entry.message.role),
        );
        expect(prior).toHaveLength(2);
        await session!.runtime.prompt('/mode plan activate');
        expect(session!.host!.context.selection.state?.['mode']).toContain('plan');
        expect(await session!.host!.context.session.readModelSettings!()).toMatchObject({
          model: { id: overrides ? 'planner' : 'test' },
          thinkingLevel: overrides ? 'high' : 'medium',
        });
        expect(session!.runtime.lane.id).toBe(laneId);
        await session!.runtime.prompt('Plan using the prior request');
        expect(streamSimple.mock.calls[1]![0].id).toBe(overrides ? 'planner' : 'test');
        expect(JSON.stringify(streamSimple.mock.calls[1]![1].messages)).toContain('Remember this prior request');
        expect(JSON.stringify(streamSimple.mock.calls[1]![1].messages)).toContain('Remembered assistant reply');
        const entries = (await session!.runtime.readEntries()).entries;
        expect(entries).toContainEqual(
          expect.objectContaining({ customType: 'plan-server-flavor', data: { flavor: 'normal' } }),
        );
        const snapshots = entries.filter(
          (entry) => entry.type === 'custom' && entry.customType === 'plan-server-model-snapshot',
        );
        expect(snapshots).toHaveLength(overrides ? 1 : 0);
        if (overrides)
          expect(snapshots[0]).toMatchObject({
            data: { model: { provider: 'test-provider', id: 'test' }, thinkingLevel: 'medium' },
          });
        expect(entries).toContainEqual(
          expect.objectContaining({
            customType: 'po-notification',
            data: expect.objectContaining({ body: 'Plan mode is active with the Normal flavor.', level: 'info' }),
          }),
        );
        await session!.dispose();
        await apis!.close();
        await open();
        expect(session!.runtime.sessionId).toBe('plan-persistence');
        expect(session!.runtime.lane.id).toBe(laneId);
        expect((await session!.runtime.readEntries()).entries).toEqual(expect.arrayContaining(prior));
        expect(session!.host!.context.selection.state?.['mode']).toContain('plan');
        expect((await session!.runtime.readEntries()).entries).toEqual(expect.arrayContaining(entries));
        expect(await session!.host!.context.session.readModelSettings!()).toMatchObject({
          model: { id: overrides ? 'planner' : 'test' },
          thinkingLevel: overrides ? 'high' : 'medium',
        });
        await session!.runtime.prompt('Resume planning with saved context');
        expect(getCurrentSystemPrompt(streamSimple.mock.calls[2]![1].messages)).toContain('[PLAN MODE ACTIVE: NORMAL]');
        expect(JSON.stringify(streamSimple.mock.calls[2]![1].messages)).toContain('Remember this prior request');
        await session!.runtime.prompt('/mode plan deactivate');
        expect(session!.host!.context.selection.state?.['mode']).not.toContain('plan');
        expect(await session!.host!.context.session.readModelSettings!()).toMatchObject({
          model: { id: 'test' },
          thinkingLevel: 'medium',
        });
        await session!.runtime.prompt('Continue with retained context');
        expect(streamSimple.mock.calls[3]![0].id).toBe('test');
        expect(JSON.stringify(streamSimple.mock.calls[3]![1].messages)).toContain('Remember this prior request');
        expect(getCurrentSystemPrompt(streamSimple.mock.calls[3]![1].messages)).not.toContain('[PLAN MODE ACTIVE]');
        expect(JSON.stringify(streamSimple.mock.calls[3]![1].messages)).toContain('Plan using the prior request');
      } finally {
        await session?.dispose();
        await apis?.close();
        vi.restoreAllMocks();
        vi.unstubAllEnvs();
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
  );
  it('filters retained workflow namespaces and tool restrictions across layer selection', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-retained-workflow-'));
    const agent = path.join(root, 'agent');
    fs.mkdirSync(agent);
    vi.stubEnv('PI_CODING_AGENT_DIR', agent);
    vi.spyOn(ModelRuntime, 'create').mockResolvedValue({
      getAuth: vi.fn(),
      registerProvider: vi.fn(),
      getModel: () => model,
      getModels: () => [model],
      getAvailable: async () => [model],
      streamSimple: vi.fn(),
    } as unknown as ModelRuntime);
    vi.spyOn(SettingsManager, 'create').mockReturnValue(SettingsManager.inMemory());
    // Namespace selection does not exercise telemetry or its external endpoint discovery.
    const environment = { HOME: root, PI_CODING_AGENT_DIR: agent, OTEL_SDK_DISABLED: 'true' };
    let session: Awaited<ReturnType<typeof createHeadlessSessionHost>> | undefined;
    let apis: Awaited<ReturnType<typeof serveSessionApis>> | undefined;
    const workflowSource = { module: './workflow/server.mjs', url: 'file:///fixture/workflow.mjs' };
    const { packages } = await loadServerPackages('session', {
      preset: 'copilot',
      activeLayers: [],
      retainCandidates: true,
      trustedStorageSources: new Map([[workflowServerPlugin.name, workflowSource]]),
      entries: [
        {
          packageName: codemodeServerPlugin.name,
          module: './codemode/server.mjs',
          url: 'file:///fixture/codemode.mjs',
          entry: './generated/server.ts',
          scopes: ['session'],
          required: true,
          owners: ['copilot', 'legacy'].map((preset) => ({ preset, layer: 'default' })),
        },
        {
          packageName: workflowServerPlugin.name,
          ...workflowSource,
          entry: './generated/server.ts',
          scopes: ['session'],
          required: true,
          owners: [
            { preset: 'copilot', layer: 'workflow' },
            { preset: 'legacy', layer: 'default' },
          ],
        },
      ],
      importer: async (url) => ({ default: url === workflowSource.url ? workflowServerPlugin : codemodeServerPlugin }),
    });
    let hostScope: PoServerScope | undefined;
    try {
      session = await createHeadlessSessionHost({
        platform: createNodePlatform({ sessionsRoot: path.join(agent, 'sessions') }),
        cwd: root,
        repoRoot: root,
        sessionId: 'retained-workflow',
        sessionName: 'Retained workflow',
        workspaceId: 'workspace',
        piExtensions: false,
        environment,
        candidates: packages.map(({ declaration }) => declaration),
        selection: { preset: 'copilot', activeLayers: [], domains: [] },
      });
      hostScope = await openHostScope({
        homeDirectory: root,
        packages: [dbServerPlugin],
        dbMigrationSources: [
          {
            ownerPackage: workflowServerPlugin.name,
            required: true,
            contributions: workflowMigrations,
            models: workflowModels,
          },
        ],
      });
      apis = await serveSessionApis({
        platform: {
          ...createNodePlatform({ sessionsRoot: path.join(agent, 'sessions') }),
          isolate: createNodeIsolate(),
        },
        sessionId: 'retained-workflow',
        workspaceId: 'workspace',
        workspaceRoot: root,
        cwd: root,
        environment,
        hubToken: 'test',
        apis: [],
        packages,
        directEvents: { publish: () => undefined, subscribe: () => () => undefined, close: () => undefined },
        // Workflow run state lives in po/db, which a real host binds above the session.
        parentScope: hostScope,
        preparePackages: session.preparePackages,
        activatePackages: session.activatePackages,
        canDispatch: session.canDispatch,
        mountChannel: () => ({ mounted: true, dispose: () => undefined }),
        onNotice: vi.fn(),
      });
      const discover = async () =>
        session!.toolSurface.invokeTool({
          revision: session!.toolSurface.readSurface().revision,
          name: 'discover',
          arguments: {},
        });
      const initial = await discover();
      expect(initial.isError).not.toBe(true);
      expect(JSON.stringify(initial)).not.toContain('- dynamicWorkflow:');
      expect(JSON.stringify(initial)).not.toContain('- workflow:');
      await session.host!.select({ activeLayers: ['workflow'] });
      const active = JSON.stringify(await discover());
      expect(active).toContain('- dynamicWorkflow:');
      expect(active).toContain('- workflow:');
      for (const name of ['list_workflows', 'launch_workflow', 'workflow_run', 'workflow_tools']) {
        expect(session.toolSurface.readSurface().tools).not.toContainEqual(expect.objectContaining({ name }));
      }
      await session.host!.select({ activeLayers: [] });
      const inactive = JSON.stringify(await discover());
      expect(inactive).not.toContain('dynamicWorkflow');
      expect(inactive).not.toContain('workflow');
      const unbound = await session.toolSurface.invokeTool({
        revision: session.toolSurface.readSurface().revision,
        name: 'exec',
        arguments: { code: 'return [typeof workflow, typeof dynamicWorkflow]' },
      });
      expect(JSON.stringify(unbound)).toContain('[\\n  \\"undefined\\",\\n  \\"undefined\\"\\n]');
      expect(unbound.isError).not.toBe(true);
      await session.host!.select({ preset: 'legacy' });
      const legacy = JSON.stringify(await discover());
      expect(legacy).toContain('- dynamicWorkflow:');
      expect(legacy).toContain('- workflow:');
    } finally {
      await hostScope?.dispose();
      await apis?.close();
      await session?.dispose();
      vi.unstubAllEnvs();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  it('discovers and loads the shipped style-system guide through the real headless host', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-headless-design-'));
    const agent = path.join(root, 'agent');
    fs.mkdirSync(agent);
    fs.mkdirSync(path.join(root, '.po'));
    fs.writeFileSync(path.join(root, '.po/domains.yaml'), 'defaultDomains: []\nplugins:\n  roots: []\ndomains: {}\n');
    vi.stubEnv('PI_CODING_AGENT_DIR', agent);
    const streamSimple = vi.fn<Models['streamSimple']>();
    vi.spyOn(ModelRuntime, 'create').mockResolvedValue({
      getAuth: vi.fn(),
      registerProvider: vi.fn(),
      getModel: () => model,
      getModels: () => [model],
      getAvailable: async () => [model],
      streamSimple,
    } as unknown as ModelRuntime);
    vi.spyOn(SettingsManager, 'create').mockReturnValue(SettingsManager.inMemory());
    const packages: LoadedServerPackage[] = [
      ['@agimon-ai/po-skill', skillServerPlugin],
      ['@agimon-ai/po-style-system', styleSystemServerPlugin],
    ].map(([packageName, plugin]) => ({
      retained: true,
      initiallyEligible: true,
      declaration: {
        packageName: packageName as string,
        entry: './generated/server.ts',
        module: './dist/extensions/server.mjs',
        scopes: ['session'],
        required: true,
        owners: [{ preset: 'copilot', layer: packageName === '@agimon-ai/po-skill' ? 'default' : 'design' }],
      },
      plugin: plugin as LoadedServerPackage['plugin'],
    }));
    const environment = { HOME: root, PI_CODING_AGENT_DIR: agent };
    const shippedFile = new URL(
      '../../../../../../../layers/dev/po-style-system/src/prompts/codemode-how-to-style-system/SKILL.md',
      import.meta.url,
    );
    const shippedBody = fs.readFileSync(shippedFile, 'utf8');
    let session: Awaited<ReturnType<typeof createHeadlessSessionHost>> | undefined;
    let apis: Awaited<ReturnType<typeof serveSessionApis>> | undefined;
    try {
      session = await createHeadlessSessionHost({
        platform: createNodePlatform({ sessionsRoot: path.join(agent, 'sessions') }),
        cwd: root,
        repoRoot: root,
        sessionId: 'design-workflow-test',
        sessionName: 'Design workflow',
        workspaceId: 'design-workspace',
        piExtensions: false,
        environment,
        candidates: packages.map(({ declaration }) => declaration),
        selection: { preset: 'copilot', activeLayers: ['design'], domains: [] },
      });
      apis = await serveSessionApis({
        platform: createNodePlatform(),
        sessionId: 'design-workflow-test',
        workspaceId: 'design-workspace',
        workspaceRoot: root,
        cwd: root,
        environment,
        hubToken: 'test',
        apis: [],
        packages,
        mountChannel: () => ({ mounted: true, dispose: () => undefined }),
        directEvents: { publish: () => undefined, subscribe: () => () => undefined, close: () => undefined },
        preparePackages: session.preparePackages,
        activatePackages: session.activatePackages,
        canDispatch: session.canDispatch,
        onNotice: vi.fn(),
      });
      const host = session.host!;
      expect(host.inspectCapabilities()).toMatchObject({
        ready: true,
        capabilities: expect.arrayContaining([
          expect.objectContaining({
            source: '@agimon-ai/po-style-system',
            name: 'codemode-how-to-style-system',
            kind: 'skill',
            active: true,
            discoverable: true,
          }),
        ]),
      });
      expect(host.appliedResources).toContainEqual(
        expect.objectContaining({
          name: 'codemode-how-to-style-system',
          path: fs.realpathSync(shippedFile),
          text: shippedBody,
        }),
      );
      const surface = session.toolSurface.readSurface();
      expect(surface.skills).toContainEqual(expect.objectContaining({ name: 'codemode-how-to-style-system' }));
      const loaded = await session.toolSurface.invokeTool({
        revision: surface.revision,
        name: 'load_skill',
        arguments: { name: 'codemode-how-to-style-system' },
      });
      expect(loaded).toMatchObject({ content: [{ type: 'text', text: shippedBody }] });
      expect(loaded.isError).not.toBe(true);
      await host.select({ activeLayers: [] });
      expect(host.readSkill('codemode-how-to-style-system')).toBeUndefined();
      expect(session.toolSurface.readSurface().skills).not.toContainEqual(
        expect.objectContaining({ name: 'codemode-how-to-style-system' }),
      );
      const unavailable = await session.toolSurface.invokeTool({
        revision: session.toolSurface.readSurface().revision,
        name: 'load_skill',
        arguments: { name: 'codemode-how-to-style-system' },
      });
      expect(unavailable).toMatchObject({ isError: true });
      await host.select({ activeLayers: ['design'] });
      expect(host.readSkill('codemode-how-to-style-system')).toBe(shippedBody);
      await apis.close();
      expect(host.inspectCapabilities()).toMatchObject({ ready: false, capabilities: [] });
      expect(session.canDispatch()).toBe(false);
      expect(() => session!.toolSurface.readSurface()).toThrow('not ready');
      expect(streamSimple).not.toHaveBeenCalled();
      await session.dispose();
    } finally {
      await session?.dispose();
      await apis?.close();
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('native hooks work without po-hook', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-headless-startup-'));
    vi.stubEnv('PI_CODING_AGENT_DIR', path.join(root, 'agent'));
    fs.mkdirSync(path.join(root, '.po'));
    // The repository's own instructions. The server used to drop these entirely.
    fs.writeFileSync(path.join(root, 'AGENTS.md'), 'Fixture repository instructions.');
    fs.mkdirSync(path.join(root, 'agents', 'writer'), { recursive: true });
    fs.mkdirSync(path.join(root, 'agents', 'reviewer'), { recursive: true });
    fs.writeFileSync(path.join(root, 'agents', 'writer', 'profile.md'), '# Writer');
    fs.writeFileSync(path.join(root, 'agents', 'reviewer', 'profile.md'), '# Reviewer');
    fs.writeFileSync(
      path.join(root, '.po/profiles.yaml'),
      'profiles:\n  entries:\n    writer:\n      persona: agents/writer\n      env: {}\n    reviewer:\n      persona: agents/reviewer\n      env: {}\n',
    );
    fs.writeFileSync(
      path.join(root, '.po/presets.yaml'),
      JSON.stringify({
        preset: {
          development: { description: 'Development', layers: ['tools'] },
          review: { description: 'Review', layers: [] },
        },
        layers: { tools: { packages: [] } },
      }),
    );
    let stopReason: AssistantMessage['stopReason'] = 'stop';
    const streamSimple = vi.fn<Models['streamSimple']>(() => {
      const stream = createAssistantMessageEventStream();
      const message: AssistantMessage = {
        role: 'assistant',
        content: [{ type: 'text', text: 'ok' }],
        api: model.api,
        model: model.id,
        provider: model.provider,
        timestamp: Date.now(),
        stopReason,
        usage: {
          input: 1,
          output: 1,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 2,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      };
      stream.push({ type: 'start', partial: message });
      stream.push({ type: 'done', reason: 'stop', message });
      return stream;
    });
    vi.spyOn(ModelRuntime, 'create').mockResolvedValue({
      getAuth: vi.fn(),
      registerProvider: vi.fn(),
      getModel: () => model,
      getModels: () => [model],
      getAvailable: async () => [model],
      streamSimple,
    } as unknown as ModelRuntime);
    vi.spyOn(SettingsManager, 'create').mockReturnValue(SettingsManager.inMemory());
    const installed = vi.fn();
    const shutdown = vi.fn();
    const started = vi.fn();
    const ended = vi.fn();
    const settled = vi.fn();
    const executeCommand = vi.fn(async (args: string) => {
      if (args === 'fail') throw new Error('Fixture command failure');
    });
    let resourceText = 'Fixture context';
    let resourceFailure = false;
    const resourceNotices = vi.fn();
    const tool: LoadedServerPackage = {
      retained: true,
      initiallyEligible: true,
      declaration: {
        packageName: '@test/tool',
        entry: './server.ts',
        module: './server.mjs',
        scopes: ['session'],
        required: true,
        owners: [
          { preset: 'development', layer: 'tools' },
          { preset: 'review', layer: 'tools' },
        ],
      },
      plugin: headlessPlugin('@test/tool', (host) => {
        installed();
        host.registerTool({
          name: 'fixture_tool',
          description: 'Fixture tool',
          parameters: Type.Object({}),
          execute: async () => ({ content: [{ type: 'text', text: 'ok' }] }),
        });
        host.registerHook({
          event: 'session_start',
          handle: () => {
            host.registerResource({ name: 'startup', kind: 'context', read: () => 'Startup context' });
          },
        });
        host.registerHook({ event: 'session_start', handle: started });
        host.registerCommand({ name: 'fixture', description: 'Fixture command', execute: executeCommand });
        host.registerHook({ event: 'session_shutdown', handle: shutdown });
        host.registerHook({ event: 'agent_end', handle: ended });
        host.registerHook({
          event: 'agent_settled',
          async handle(_event, context) {
            await context.session.appendCustomEntry('fixture-settled', { completed: true });
            settled();
          },
        });
        host.registerActivity({
          name: 'fixture-status',
          start(context) {
            context.client.setStatus('fixture', 'Active');
            return () => context.client.setStatus('fixture', undefined);
          },
        });
        host.registerResource({
          name: 'context',
          kind: 'context',
          read: () => {
            if (resourceFailure) throw new Error('Fixture resource unavailable');
            return resourceText;
          },
        });
        // No `path`, so it stays invocable but unadvertised: the prompt must not
        // point the model at a po-headless:// URI it cannot open.
        host.registerResource({ name: 'fixture-skill', kind: 'skill', read: () => 'Skill body' });
        host.registerResource({
          name: 'fixture-documented-skill',
          kind: 'skill',
          description: 'Fixture skill the model can select',
          path: '/fixture/SKILL.md',
          read: () => 'Documented skill body',
        });
        host.registerHook({
          event: 'before_agent_start',
          handle: (event) => ({ systemPrompt: `${String(event.systemPrompt)}\nFirst patch` }),
        });
        host.registerHook({
          event: 'before_agent_start',
          handle: (event) => ({ systemPrompt: `${String(event.systemPrompt)}\nSecond patch` }),
        });
      }),
    };
    const modeAction = vi.fn();
    const control: LoadedServerPackage = {
      retained: true,
      initiallyEligible: true,
      declaration: {
        ...tool.declaration,
        packageName: '@test/control',
        owners: ['development', 'review'].map((preset) => ({ preset, layer: 'default' })),
      },
      plugin: headlessPlugin(
        '@test/control',
        (host, scope) => {
          const catalog = scope.resolve(PO_MODE_CATALOG_CONTRACT);
          if (catalog === undefined) throw new Error('The mode catalog is not bound.');
          const withdrawModes = registerServerModes(
            host,
            catalog,
            [
              {
                descriptor: {
                  source: '@test/control',
                  id: 'fixture-mode',
                  label: 'Fixture mode',
                  description: 'Fixture headless mode',
                  order: 1,
                  actions: [
                    {
                      id: 'toggle',
                      label: 'Toggle',
                      description: 'Toggle mode',
                      contexts: ['headless'],
                      parameters: [],
                    },
                  ],
                },
                initialState: { activation: 'active', condition: 'ready', actions: [{ id: 'toggle', enabled: true }] },
                handleAction: modeAction,
              },
            ],
            '@test/control',
          );
          host.registerCommand({
            name: 'preset',
            description: 'Change preset',
            execute: (args) => host.changeSelection({ axis: 'preset', preset: args.trim() }),
          });
          return withdrawModes;
        },
        { inject: [PO_MODE_CATALOG_CONTRACT] },
      ),
    };
    const profileModule = './dist/extensions/server.mjs';
    const {
      packages: [profile],
    } = await loadServerPackages('session', {
      preset: 'development',
      activeLayers: ['tools'],
      retainCandidates: true,
      trustedStorageSources: new Map([
        [profileServerPlugin.name, { module: profileModule, url: 'file:///fixture/profile.mjs' }],
      ]),
      entries: [
        {
          packageName: profileServerPlugin.name,
          entry: './src/extensions/server.ts',
          module: profileModule,
          url: 'file:///fixture/profile.mjs',
          scopes: ['session'],
          required: true,
          owners: ['development', 'review'].map((preset) => ({ preset, layer: 'default' })),
        },
      ],
      importer: async () => ({ default: profileServerPlugin }),
    });
    if (!profile) throw new Error('Profile fixture was not admitted.');
    const {
      packages: [mode],
    } = await loadServerPackages('session', {
      preset: 'development',
      activeLayers: ['tools'],
      retainCandidates: true,
      trustedParticipantSources: new Map([
        ['@agimon-ai/po-mode', { module: control.declaration.module, url: 'file:///fixture/mode.mjs' }],
      ]),
      entries: [
        {
          ...control.declaration,
          packageName: '@agimon-ai/po-mode',
          url: 'file:///fixture/mode.mjs',
        },
      ],
      importer: async () => ({ default: modeServerPlugin }),
    });
    if (!mode) throw new Error('Mode fixture was not admitted.');
    const admittedEnvironment = { PI_CODING_AGENT_DIR: root };
    let session: Awaited<ReturnType<typeof createHeadlessSessionHost>> | undefined;
    let apis: Awaited<ReturnType<typeof serveSessionApis>> | undefined;
    let hostScope: PoServerScope | undefined;
    try {
      session = await createHeadlessSessionHost({
        platform: createNodePlatform({ sessionsRoot: root }),
        cwd: root,
        repoRoot: root,
        sessionId: 'startup-test',
        workspaceId: 'workspace-test',
        parentSessionId: 'parent-test',
        sessionName: 'Test',
        onNotice: resourceNotices,
        environment: admittedEnvironment,
        candidates: [mode.declaration, tool.declaration, control.declaration, profile.declaration],
        publishSelectionStatus: publishHeadlessSelectionStatus,
        contextGroups: (scope) =>
          (scope.resolve(PO_MODE_CATALOG_CONTRACT)?.list() ?? [])
            .filter(({ state }) => state.activation === 'active')
            .map(({ descriptor }) => ({ id: descriptor.id, label: descriptor.label, kind: 'mode' })),
        resolveSelection: async (requested) => {
          const config = await readPresetsConfig(createNodePlatform().env(root), root, BACKGROUND_CONTEXT, {
            homeDirectory: path.join(root, 'home'),
            environment: {},
            path,
          });
          return {
            ...requested,
            activeLayers: resolveLayers(config, requested.preset),
          };
        },
        selection: {
          preset: 'development',
          activeLayers: ['tools'],
          domains: [],
          state: { mode: ['fixture-mode'] },
          profile: 'writer',
        },
      });
      const frames: unknown[] = [];
      session.onPresentationFrame((frame) => frames.push(frame));
      expect(session.canDispatch()).toBe(false);
      expect(() => session!.runtime.listCommands()).toThrow('Headless capabilities are not installed');
      hostScope = await openHostScope({
        homeDirectory: root,
        packages: [dbServerPlugin, profileServerPlugin],
        dbMigrationSources: [
          {
            ownerPackage: profileServerPlugin.name,
            required: true,
            contributions: profileMigrations,
            models: profileModels,
          },
        ],
      });
      apis = await serveSessionApis({
        platform: createNodePlatform(),
        sessionId: 'startup-test',
        cwd: root,
        environment: admittedEnvironment,
        directEvents: {
          publish: () => undefined,
          subscribe: () => () => undefined,
          close: () => undefined,
        },
        hubToken: 'test-hub-token',
        apis: [],
        packages: [mode, tool, control, profile],
        parentScope: hostScope,
        preparePackages: session.preparePackages,
        activatePackages: session.activatePackages,
        canDispatch: session.canDispatch,
        onNotice: vi.fn(),
      });
      expect(session.canDispatch()).toBe(true);
      // One frozen baseline: the host and every capability it hands out see the same object.
      expect(session.sessionContext).toEqual({
        sessionId: 'startup-test',
        workspaceId: 'workspace-test',
        workspaceRoot: root,
        checkoutRoot: root,
        cwd: root,
        parentSessionId: 'parent-test',
      });
      expect(Object.isFrozen(session.sessionContext)).toBe(true);
      expect(session.host!.context.sessionContext).toBe(session.sessionContext);
      expect(frames).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: 'extension_ui_request',
            method: 'setStatus',
            statusKey: 'po-preset',
            statusText: '*writer*:[development]',
          }),
          expect.objectContaining({
            type: 'extension_ui_request',
            method: 'setStatus',
            statusKey: 'po-domain',
            statusText: '',
          }),
          expect.objectContaining({
            type: 'extension_ui_request',
            method: 'setStatus',
            statusKey: 'po-profile',
            statusText: 'writer',
          }),
        ]),
      );
      // The detail file behind the panel is keyed by the newest published
      // revision, and the composition republishes whenever the prompt a turn
      // built differs from the last one, so the checks below compare the two
      // rather than counting publishes the fixture happens to provoke.
      const contextEntries = async () =>
        (await session!.runtime.readEntries()).entries.filter(
          (entry) => entry.type === 'custom' && entry.customType === 'po-context',
        );
      const publishedRevision = async (): Promise<number> =>
        ((await contextEntries()).at(-1) as { data?: { revision?: number } } | undefined)?.data?.revision ?? 0;
      const startupEntries = (await session.runtime.readEntries()).entries;
      const startupContexts = startupEntries.filter(
        (entry) => entry.type === 'custom' && entry.customType === 'po-context',
      );
      expect(startupContexts).toHaveLength(1);
      expect(startupContexts[0]).toMatchObject({ data: { revision: 1 } });
      // Nothing has been sent, so the prompt on offer is the one before the
      // packages that hook a turn have added to it.
      expect(startupContexts[0]).toMatchObject({ data: { systemPrompt: { stage: 'base' } } });
      expect(
        readContextDetail(createNodePlatform({ homeDirectory: root }), 'startup-test', admittedEnvironment),
      ).toMatchObject({
        revision: 1,
      });
      expect(startupEntries).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: 'custom',
            customType: 'po-context',
            data: expect.objectContaining({
              // State is journaled so a reopen restores it, approved extensions included.
              selection: { preset: 'development', profile: 'writer', domains: [], state: { mode: ['fixture-mode'] } },
              groups: expect.arrayContaining([
                expect.objectContaining({
                  id: 'development',
                  kind: 'preset',
                  items: expect.arrayContaining([expect.objectContaining({ name: 'fixture_tool', active: true })]),
                }),
                expect.objectContaining({
                  id: 'development',
                  items: expect.arrayContaining([
                    expect.objectContaining({
                      name: 'fixture-skill',
                      itemKind: 'skill',
                      active: true,
                      tokens: expect.any(Number),
                    }),
                  ]),
                }),
                expect.objectContaining({ id: 'fixture-mode', kind: 'mode' }),
              ]),
            }),
          }),
          expect.objectContaining({
            type: 'custom',
            customType: 'po-modes',
            data: expect.objectContaining({
              modes: expect.arrayContaining([expect.objectContaining({ id: 'fixture-mode', activation: 'active' })]),
            }),
          }),
        ]),
      );
      const harness = session.runtime.harness;
      expect(session.runtime.listCommands()).toEqual([
        { name: 'mode', description: 'Toggle or drive modes' },
        { name: 'fixture', description: 'Fixture command' },
        { name: 'preset', description: 'Change preset' },
        { name: 'profile', description: 'Show or change the active Po profile.' },
      ]);

      await session.runtime.prompt('/mode fixture-mode toggle');
      expect(modeAction).toHaveBeenCalledOnce();

      await session.runtime.prompt('/fixture hello world');
      expect(executeCommand).toHaveBeenLastCalledWith('hello world', expect.objectContaining({ repoRoot: root }));
      await expect(session.runtime.prompt('/fixture fail')).rejects.toThrow('Fixture command failure');
      expect(streamSimple).not.toHaveBeenCalled();
      await session.runtime.prompt('First');
      expect(ended).toHaveBeenCalledOnce();
      expect(ended.mock.calls[0][0]).toMatchObject({
        messages: expect.arrayContaining([expect.objectContaining({ role: 'assistant' })]),
      });
      expect(ended.mock.invocationCallOrder[0]).toBeLessThan(settled.mock.invocationCallOrder[0]);
      expect(settled).toHaveBeenCalledOnce();
      expect(
        (await session.runtime.readEntries()).entries.some(
          (entry) => entry.type === 'custom' && entry.customType === 'po-hook',
        ),
      ).toBe(false);
      // The first turn builds a prompt the packages have patched, which is a
      // different answer to "what is this session running under" than the base
      // published at startup, so the composition republishes.
      const contextsAfterPrompt = await contextEntries();
      expect(contextsAfterPrompt).toHaveLength(2);
      expect(contextsAfterPrompt[1]).toMatchObject({ data: { systemPrompt: { stage: 'effective' } } });
      expect(
        readContextDetail(createNodePlatform({ homeDirectory: root }), 'startup-test', admittedEnvironment),
      ).toMatchObject({
        revision: 2,
      });
      expect(getCurrentTools(streamSimple.mock.calls[0]![1].messages).map((tool) => tool.name)).toEqual([
        'fixture_tool',
      ]);
      expect(started).toHaveBeenCalledTimes(1);
      const FIXTURE_SKILL =
        '<skill><name>fixture-documented-skill</name>' +
        '<description>Fixture skill the model can select</description>' +
        '<location>/fixture/SKILL.md</location></skill>';
      const firstPrompt = getCurrentSystemPrompt(streamSimple.mock.calls[0]![1].messages) as string;
      // AGENTS.md now reaches a server session, in Pi's own framing, as it always has
      // in the terminal. Ungated, matching Pi: AGENTS.md is not a trust-gated resource.
      expect(firstPrompt).toContain('<project_context>');
      expect(firstPrompt).toContain('Project-specific instructions and guidelines:');
      expect(firstPrompt).toContain('Fixture repository instructions.');
      expect(firstPrompt).toContain('</project_instructions>');
      // Context resources stay unwrapped, so the persona still reads as instruction.
      // Resources group by first-seen package, then declaration order: the fixture's context and its
      // session_start resource, then po-profile's participant roster and persona.
      expect(firstPrompt).toContain(
        'Fixture context\n\nStartup context\n\nThe following JSON describes conversation participants.',
      );
      const persona = '[PERSONA] You are operating as the person described below (source: agents/writer).';
      expect(firstPrompt).toContain(persona);
      expect(firstPrompt.indexOf('The following JSON describes conversation participants.')).toBeLessThan(
        firstPrompt.indexOf(persona),
      );
      expect(firstPrompt).toContain('Startup context');
      // Pi puts the working directory last in the composed prompt; before_agent_start
      // patches land after it, so the hook chain's output trails the cwd line.
      expect(firstPrompt).toContain('Current working directory: ');
      expect(firstPrompt).toContain('First patch\nSecond patch');
      expect(firstPrompt.indexOf('Current working directory: ')).toBeLessThan(firstPrompt.indexOf('First patch'));
      // A path-bearing skill is advertised by name and location only; its body is not
      // in the prompt, and the pathless sibling is not advertised at all.
      // Each skill is its own prompt section, so a plugin adding one never resends the rest.
      const skillsBlock = [...firstPrompt.matchAll(/<skill>[\s\S]*?<\/skill>/g)].join('\n');
      expect(skillsBlock).toContain(FIXTURE_SKILL);
      expect(firstPrompt).not.toContain('Documented skill body');
      expect(firstPrompt).not.toContain('fixture-skill<');
      expect(firstPrompt).not.toContain('Skill body');
      await session.runtime.prompt('/preset review');
      expect(session.host!.context.selection.activeLayers).toEqual([]);
      expect(await contextEntries()).toHaveLength(3);
      expect(
        readContextDetail(createNodePlatform({ homeDirectory: root }), 'startup-test', admittedEnvironment),
      ).toMatchObject({
        revision: 3,
      });
      expect(session.runtime.listCommands()).toEqual([
        { name: 'mode', description: 'Toggle or drive modes' },
        { name: 'preset', description: 'Change preset' },
        { name: 'profile', description: 'Show or change the active Po profile.' },
      ]);
      await expect(session.host!.dispatchCommand('fixture', 'stale')).rejects.toThrow('inactive or unknown');
      expect(executeCommand).toHaveBeenCalledTimes(2);
      await session.runtime.prompt('Disabled');
      expect(getCurrentTools(streamSimple.mock.calls[1]![1].messages)).toEqual([]);
      await session.runtime.prompt('/preset development');
      expect(session.host!.context.selection.activeLayers).toEqual(['tools']);
      expect(
        readContextDetail(createNodePlatform({ homeDirectory: root }), 'startup-test', admittedEnvironment),
      ).toMatchObject({
        revision: await publishedRevision(),
      });
      await session.runtime.prompt('/fixture restored');
      expect(executeCommand).toHaveBeenCalledTimes(3);
      resourceText = 'Updated context';
      await session.runtime.prompt('Reenabled');
      expect(ended).toHaveBeenCalledTimes(2);
      const firstMessages = ended.mock.calls[0][0].messages as unknown[];
      const secondMessages = ended.mock.calls[1][0].messages as unknown[];
      expect(secondMessages.some((message) => firstMessages.includes(message))).toBe(false);
      // The restored plugin's sections follow the ones still shown, so its context no longer precedes the persona.
      const reenabledPrompt = getCurrentSystemPrompt(streamSimple.mock.calls[2]![1].messages) as string;
      expect(reenabledPrompt).toContain('\n\nUpdated context\n\n');
      expect(reenabledPrompt).not.toContain('Fixture context');
      expect(reenabledPrompt).toContain(
        '[PERSONA] You are operating as the person described below (source: agents/writer).',
      );
      resourceFailure = true;
      await session.runtime.prompt('Resource failure');
      // A resource that cannot be read is reported and skipped, not fatal. Before,
      // the throw reached the systemPrompt callback and denied every later request.
      expect(streamSimple).toHaveBeenCalledTimes(4);
      expect(session.canDispatch()).toBe(true);
      const failedPrompt = getCurrentSystemPrompt(streamSimple.mock.calls[3]![1].messages) as string;
      expect(failedPrompt).not.toContain('Updated context');
      expect(failedPrompt).toContain('Startup context');
      expect(resourceNotices).toHaveBeenCalledWith(expect.stringContaining('Could not read headless resource'));
      resourceFailure = false;
      await session.runtime.prompt('Resource recovered');
      for (const reason of ['error', 'aborted'] as const) {
        stopReason = reason;
        const endCount = ended.mock.calls.length;
        const settledCount = settled.mock.calls.length;
        await expect(session.runtime.prompt(`Fixture ${reason}`)).rejects.toThrow('Agent submission failed');
        expect(ended).toHaveBeenCalledTimes(endCount + 1);
        expect(settled).toHaveBeenCalledTimes(settledCount + 1);
      }
      stopReason = 'stop';
      expect(streamSimple).toHaveBeenCalledTimes(7);
      expect(session.canDispatch()).toBe(true);
      expect(session.runtime.harness).toBe(harness);
      expect(installed).toHaveBeenCalledOnce();

      const revisionBeforeFailure = await publishedRevision();
      const statusesBeforeFailure = frames.filter(
        (frame) =>
          typeof frame === 'object' && frame !== null && (frame as { type?: string }).type === 'extension_ui_request',
      ).length;
      const append = vi
        .spyOn(session.runtime, 'appendCustomEntry')
        .mockRejectedValueOnce(new Error('publication failed'));
      await expect(session.host!.select({ domains: ['failure'] })).rejects.toThrow('publication failed');
      expect(session.host!.status.ready).toBe(false);
      expect(
        frames.filter(
          (frame) =>
            typeof frame === 'object' && frame !== null && (frame as { type?: string }).type === 'extension_ui_request',
        ),
      ).toHaveLength(statusesBeforeFailure);
      expect(
        readContextDetail(createNodePlatform({ homeDirectory: root }), 'startup-test', admittedEnvironment),
      ).toMatchObject({
        revision: revisionBeforeFailure,
      });
      append.mockRestore();
      await session.host!.select({ domains: [] });
      expect(session.host!.status.ready).toBe(true);

      const pickerFrame = new Promise<Record<string, unknown>>((resolve) => {
        session!.onPresentationFrame((frame) => {
          if (frame.type === 'extension_ui_request' && frame.method === 'select') resolve(frame);
        });
      });
      const profileRequest = session.runtime.prompt('/profile');
      const picker = await pickerFrame;
      expect(picker).toMatchObject({
        title: 'Profile (current: writer)',
        options: ['None', 'reviewer', 'writer'],
      });
      expect(typeof picker.id).toBe('string');
      expect(
        session.respondToExtensionUi({ type: 'extension_ui_response', id: picker.id as string, value: 'reviewer' }),
      ).toBe(true);
      await profileRequest;
      expect(session.host!.context.selection.profile).toBe('reviewer');
      expect(frames).toContainEqual({ type: 'extension_ui_answered', id: picker.id });

      const rejectWriter = session.host!.subscribeSelection((selection) => {
        if (selection.profile === 'writer')
          throw new PoHeadlessPromptAdmissionError({ cause: new Error('provider unavailable') });
      });
      await expect(session.runtime.prompt('/profile writer')).rejects.toThrow('Restore its credential');
      expect(session.canDispatch()).toBe(false);
      expect(session.runtime.listCommands()).toEqual([
        { name: 'profile', description: 'Show or change the active Po profile.' },
      ]);
      const callsBeforeRecovery = streamSimple.mock.calls.length;
      await expect(session.runtime.prompt('/fixture blocked')).rejects.toThrow('blocked');
      await expect(session.runtime.prompt('/unknown')).rejects.toThrow('blocked');
      await expect(session.runtime.prompt('Blocked model turn')).rejects.toThrow('blocked');
      expect(streamSimple).toHaveBeenCalledTimes(callsBeforeRecovery);
      await session.runtime.prompt('/profile reviewer');
      expect(session.canDispatch()).toBe(true);
      expect(session.host!.context.selection.profile).toBe('reviewer');
      await session.runtime.prompt('Healthy after recovery');
      expect(streamSimple).toHaveBeenCalledTimes(callsBeforeRecovery + 1);
      rejectWriter();

      await session.dispose();
      expect(shutdown).toHaveBeenCalledOnce();
      expect(session.canDispatch()).toBe(false);
    } finally {
      await hostScope?.dispose();
      await session?.dispose();
      await apis?.close();
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
