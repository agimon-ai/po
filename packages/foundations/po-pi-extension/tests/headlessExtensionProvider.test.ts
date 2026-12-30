import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import { PO_CHILD_SESSION_CONTRACT } from '@agimon-ai/po-core/childSession';
import { createNodeModelDependencies } from '@agimon-ai/po-core/modelGateway';
import { PO_ASYNC_CONTEXT_CONTRACT, PoServerScope } from '@agimon-ai/po-core/serverPlugin';
import { createHeadlessSessionHost } from '@agimon-ai/po-core/testing';
import { createNodePlatform, NodeExecutionEnv } from '@agimon-ai/po-host-node';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { Effect, Exit, Path, Scope } from 'effect';
import { expect, it, vi } from 'vitest';

import { createPiExtensionSupport } from '../src/exports';
import { makeAntigravityPool } from '../src/services/piExtensionHost/antigravityPool';
const EXTENSION = `import fs from 'node:fs';
export default async function extension(pi) {
  fs.appendFileSync(new URL('./loaded', import.meta.url), 'loaded\\n');
  pi.registerProvider('ext-provider', {
    name: 'Extension provider',
    baseUrl: 'http://localhost',
    apiKey: 'not-a-secret',
    api: 'anthropic-messages',
    models: ['ext-model', 'child-model'].map((id) => ({
      id,
      name: id,
      provider: 'ext-provider',
      api: 'anthropic-messages',
      baseUrl: 'http://localhost',
      reasoning: false,
      input: ['text'],
      contextWindow: 65536,
      maxTokens: 128,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    })),
    streamSimple: (model) => {
      const message = {
        role: 'assistant', content: [{ type: 'text', text: 'MODEL=' + model.id }],
        api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(), stopReason: 'stop',
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      };
      return {
        async *[Symbol.asyncIterator]() {
          yield { type: 'start', partial: message };
          yield { type: 'done', reason: 'stop', message };
        },
        result: async () => message,
      };
    },
  });
}
`;

// A provider that only exists once a Pi extension registers it must be in the model runtime
// before the configured default is looked up. When it is not, resolution misses and the session
// silently falls back to whichever model happens to be first in `getAvailable()`.
it('resolves a default model whose provider a Pi extension registers', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-extension-provider-'));
  const agentDir = path.join(root, 'agent');
  const cwd = path.join(root, 'project');
  fs.mkdirSync(agentDir);
  fs.mkdirSync(cwd);
  fs.writeFileSync(
    path.join(root, 'package.json'),
    JSON.stringify({
      name: 'test-provider',
      type: 'module',
      pi: { extensions: ['./extension.js'] },
    }),
  );
  const extensionPath = path.join(root, 'extension.js');
  fs.writeFileSync(extensionPath, EXTENSION);
  vi.stubEnv('PI_CODING_AGENT_DIR', agentDir);

  const platform = createNodePlatform({ sessionsRoot: path.join(root, 'sessions') });
  let session: Awaited<ReturnType<typeof createHeadlessSessionHost>> | undefined;
  try {
    session = await createHeadlessSessionHost({
      platform,
      cwd,
      repoRoot: cwd,
      sessionId: 'extension-provider',
      sessionName: 'Extension provider',
      environment: {},
      candidates: [],
      modelDependencies: (options) =>
        createNodeModelDependencies(options, {
          piExtensionSupport: createPiExtensionSupport(platform.path!, platform.asyncContext),
        }),
      modelSettings: { default: 'ext-provider/ext-model', packages: [root] },
      selection: { preset: 'test', activeLayers: [], domains: [], state: {} },
    });
    await expect(session.runtime.readState()).resolves.toMatchObject({
      model: { provider: 'ext-provider', id: 'ext-model' },
    });
  } finally {
    await session?.dispose();
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it('loads an authenticated settings-package provider once for real parent and non-current-model child runs', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-settings-provider-'));
  const agentDir = path.join(root, 'agent');
  const cwd = path.join(root, 'project');
  const packageDir = path.join(agentDir, 'local', 'provider');
  fs.mkdirSync(packageDir, { recursive: true });
  fs.mkdirSync(cwd);
  fs.writeFileSync(
    path.join(packageDir, 'package.json'),
    JSON.stringify({ name: 'external-provider', type: 'module', pi: { extensions: ['./index.mjs'] } }),
  );
  fs.writeFileSync(path.join(packageDir, 'index.mjs'), EXTENSION);
  vi.stubEnv('PI_CODING_AGENT_DIR', agentDir);
  const platform = createNodePlatform({ sessionsRoot: path.join(root, 'sessions') });
  const hostScope = await PoServerScope.open('host');
  await hostScope.bind(PO_ASYNC_CONTEXT_CONTRACT, platform.asyncContext);
  const context = await PoServerScope.open('session', hostScope);
  let session: Awaited<ReturnType<typeof createHeadlessSessionHost>> | undefined;
  try {
    session = await createHeadlessSessionHost({
      platform,
      cwd,
      repoRoot: cwd,
      sessionId: 'settings-provider-parent',
      sessionName: 'Settings provider',
      environment: {},
      candidates: [],
      modelDependencies: (options) =>
        createNodeModelDependencies(options, {
          piExtensionSupport: createPiExtensionSupport(platform.path!, platform.asyncContext),
        }),
      modelSettings: { default: 'ext-provider/ext-model', packages: [packageDir] },
      selection: { preset: 'test', activeLayers: [], domains: [], state: {} },
    });
    await expect(session.runtime.readState()).resolves.toMatchObject({
      model: { provider: 'ext-provider', id: 'ext-model' },
    });
    await session.preparePackages(context);
    await session.activatePackages([]);
    await expect(session.host!.context.getAvailableModels!()).resolves.toEqual(
      expect.arrayContaining([
        { provider: 'ext-provider', id: 'ext-model', input: ['text'], maxTokens: 128 },
        { provider: 'ext-provider', id: 'child-model', input: ['text'], maxTokens: 128 },
      ]),
    );
    await session.runtime.prompt('parent');
    const parentMessages = await session.runtime.getContextMessages();
    expect(JSON.stringify(parentMessages)).toContain('MODEL=ext-model');
    const children = context.resolve(PO_CHILD_SESSION_CONTRACT)!;
    const child = await children.start({
      runId: 'settings-provider-child',
      parentSessionId: session.runtime.sessionId,
      scope: { rootSessionId: session.runtime.sessionId, scopeKey: 'settings-provider' },
      source: { kind: 'fresh' },
      agent: 'child',
      task: 'child',
      cwd,
      environment: {},
      model: 'ext-provider/child-model',
    });
    const messages: string[] = [];
    const unsubscribe = child.subscribe((event) => {
      if (event.message) messages.push(event.message);
    });
    try {
      await vi.waitFor(() => expect(child.state()).toBe('completed'), { timeout: 10_000 });
      expect(messages.join('\n')).toContain('MODEL=child-model');
      expect(await session.runtime.getContextMessages()).toEqual(parentMessages);
      expect(fs.readFileSync(path.join(packageDir, 'loaded'), 'utf8')).toBe('loaded\n');
    } finally {
      unsubscribe();
      await child.dispose();
    }
  } finally {
    await session?.dispose();
    await context.dispose();
    await hostScope.dispose();
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it('loads the manifest-checked Antigravity factory and revokes only the released admission', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-antigravity-loader-'));
  const scope = Scope.makeUnsafe();
  const platform = createNodePlatform();
  const pool = await Effect.runPromise(
    Scope.provide(makeAntigravityPool, scope).pipe(Effect.provideService(Path.Path, platform.path!)),
  );
  const support = createPiExtensionSupport(platform.path!, platform.asyncContext, pool, root);
  const file = path.join(root, 'index.mjs');
  const output = path.join(root, 'disposals');
  const files = new NodeExecutionEnv({ cwd: root });
  try {
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: '@agimon-ai/po-antigravity-bridge' }));
    fs.writeFileSync(
      file,
      `import fs from 'node:fs';
export default function () { throw new Error('standalone loader called'); }
export function registerAntigravityBridge(pi, scope) {
  const dispose = async (id) => fs.appendFileSync(${JSON.stringify(output)}, id + '\\n');
  (${EXTENSION.replace(/^import fs from 'node:fs';\nexport default async function extension/, 'async function extension').trim()})(new Proxy(pi, {
    get(target, prop) {
      if (prop !== 'registerProvider') return target[prop];
      return (id, config) => target.registerProvider(id, {
        ...config, streamSimple(model, context, options) {
          const admitted = scope.resolveSessionContext(options.sessionId, options.poProviderSessionToken);
          if (admitted) scope.onDisposeSession(options.sessionId, dispose);
          return config.streamSimple({ ...model, id: admitted?.workspaceId ?? 'denied' });
        },
      });
    },
  }));
}`,
    );
    const models = await ModelRuntime.create();
    await support.preload({
      cwd: root,
      agentDir: root,
      models,
      extensionPaths: [file],
      files,
      onNotice: (message) => {
        throw new Error(message);
      },
    });
    const model = models.getModel('ext-provider', 'ext-model')!;
    expect(model).toBeDefined();
    const a = {},
      b = {};
    const admit = (workspaceId: string, requestToken: object) =>
      support.bindProviderSession!(workspaceId, {
        cwd: root,
        homeDirectory: root,
        files,
        filesystemId: files.id,
        environment: {},
        workspaceId,
        requestToken,
      });
    const dropA = admit('a', a);
    const dropB = admit('b', b);
    const send = async (id: string, token: object) => {
      const options = { sessionId: id, poProviderSessionToken: token };
      return (await models.streamSimple(model, { messages: [] }, options).result()).content;
    };
    expect(await send('a', a)).toEqual([{ type: 'text', text: 'MODEL=a' }]);
    expect(await send('b', a)).toEqual([{ type: 'text', text: 'MODEL=denied' }]);
    expect(await send('b', b)).toEqual([{ type: 'text', text: 'MODEL=b' }]);
    await dropA();
    expect(fs.readFileSync(output, 'utf8')).toBe('a\n');
    expect(await send('a', a)).toEqual([{ type: 'text', text: 'MODEL=denied' }]);
    expect(await send('b', b)).toEqual([{ type: 'text', text: 'MODEL=b' }]);
    await dropB();
    expect(fs.readFileSync(output, 'utf8')).toBe('a\nb\n');
  } finally {
    await support.dispose();
    await Effect.runPromise(Scope.close(scope, Exit.void));
    await files.cleanup(BACKGROUND_CONTEXT);
    fs.rmSync(root, { recursive: true, force: true });
  }
});
