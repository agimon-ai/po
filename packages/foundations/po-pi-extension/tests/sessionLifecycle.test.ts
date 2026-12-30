import fs from 'node:fs';
import { Session } from 'node:inspector/promises';
import os from 'node:os';
import path from 'node:path';
import { setImmediate as yieldTurn } from 'node:timers/promises';

import { createHeadlessSessionManager } from '@agimon-ai/po-core/headlessSessionManager';
import { createNodeModelDependencies } from '@agimon-ai/po-core/modelGateway';
import { createHeadlessHub, runCleanups } from '@agimon-ai/po-core/server';
import { PO_ASYNC_CONTEXT_CONTRACT, PoServerScope } from '@agimon-ai/po-core/serverPlugin';
import { createHistoryOwnership, createNodePlatform } from '@agimon-ai/po-host-node';
import { createAssistantMessageEventStream, type Api, type AssistantMessage, type Model } from '@earendil-works/pi-ai';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { afterEach, expect, it, vi } from 'vitest';

import { createPiExtensionSupport } from '../src/exports';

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

async function collect(inspector: Session, targets: readonly Target[]): Promise<void> {
  let retained: string[] = [];
  for (let attempt = 0; attempt < 40; attempt += 1) {
    // Dereferencing protects a target until the end of the job. Yield before GC,
    // not merely after it, so the previous attempt cannot keep it alive.
    await yieldTurn();
    await inspector.post('HeapProfiler.collectGarbage');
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

it('retention: a closed Pi bridge releases its manager and image history while the hub stays alive', async () => {
  // This package's Vitest workers run without --expose-gc. Force collection in this same isolate.
  const inspector = new Session();
  inspector.connect();
  cleanup.push(() => inspector.disconnect());
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-lifecycle-'));
  cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const agentDir = path.join(root, 'agent');
  fs.mkdirSync(agentDir);
  vi.stubEnv('PI_CODING_AGENT_DIR', agentDir);
  const environment = { PI_CODING_AGENT_DIR: agentDir };
  const streamSimple: ModelRuntime['streamSimple'] = () => {
    const stream = createAssistantMessageEventStream();
    setImmediate(() => {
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
    registerProvider: vi.fn(),
  } as unknown as ModelRuntime);
  const platform = createNodePlatform({
    sessionsRoot: path.join(root, 'sessions'),
    historyOwnership: createHistoryOwnership(),
  });
  const manager = createHeadlessSessionManager();
  const hub = createHeadlessHub({ platform, manager, readGitStatus: async () => undefined });
  cleanup.push(() => hub.close());
  const piExtensionSupport = createPiExtensionSupport(platform.path!, platform.asyncContext);
  cleanup.push(() => piExtensionSupport.dispose());
  const image = Buffer.alloc(32_768, 1).toString('base64');
  const closePiSession = async (): Promise<Target[]> => {
    const targets: Target[] = [];
    const hostScope = await PoServerScope.open('host');
    await hostScope.bind(PO_ASYNC_CONTEXT_CONTRACT, platform.asyncContext);
    const scope = await PoServerScope.open('session', hostScope);
    const id = 'pi-lifecycle';
    const probeKey = '__poPiRetentionProbe';
    const globals = (await import('node:process')).default as unknown as Record<string, unknown>;
    globals[probeKey] = (manager: object) => {
      targets.push({ label: 'Pi session manager', ref: new WeakRef(manager) });
    };
    const packageDir = path.join(root, 'retention-probe');
    fs.mkdirSync(packageDir, { recursive: true });
    fs.writeFileSync(
      path.join(packageDir, 'package.json'),
      JSON.stringify({
        name: 'retention-probe',
        type: 'module',
        pi: { extensions: ['./index.mjs'] },
      }),
    );
    fs.writeFileSync(
      path.join(packageDir, 'index.mjs'),
      `import process from 'node:process';
    export const retentionProbe = (pi) => {
      pi.on('session_start', (_event, ctx) => process[${JSON.stringify(probeKey)}](ctx.sessionManager));
    };
    export default retentionProbe;`,
    );
    const notices: string[] = [];
    const create = manager.create;
    manager.create = async (options) => {
      const host = await create(options);
      try {
        await host.preparePackages(scope);
        await host.activatePackages([]);
        return host;
      } catch (error) {
        await manager.closeSession(options.sessionId);
        throw error;
      }
    };
    try {
      const { host } = await hub.create({
        platform,
        cwd: root,
        repoRoot: root,
        sessionId: id,
        sessionName: id,
        onNotice: (notice) => notices.push(notice),
        environment,
        candidates: [],
        modelDependencies: (input) => createNodeModelDependencies(input, { piExtensionSupport }),
        modelSettings: { default: `${model.provider}/${model.id}`, packages: [packageDir] },
        mcpPlugins: [],
        selection: { preset: 'test', activeLayers: [], domains: [], state: { mode: [] } },
      });
      targets.push(
        { label: 'Pi host', ref: new WeakRef(host) },
        { label: 'Pi runtime', ref: new WeakRef(host.runtime) },
      );
      delete globals[probeKey];
      expect(notices).toEqual([]);
      expect(targets).toHaveLength(3);
      for (let turn = 0; turn < 200; turn += 1) {
        await host.runtime.appendMessage({ role: 'user', content: `turn ${turn}`, timestamp: turn });
        await host.runtime.appendMessage(reply());
        if (turn % 5 === 0)
          await host.runtime.appendMessage({
            role: 'toolResult',
            toolCallId: `image-${turn}`,
            toolName: 'read',
            content: [{ type: 'image', data: image, mimeType: 'image/png' }],
            isError: false,
            timestamp: turn,
          });
      }
      await host.runtime.prompt('complete');
      return targets;
    } finally {
      manager.create = create;
      delete globals[probeKey];
      try {
        await hub.closeSession(id);
      } finally {
        await scope.dispose();
        await hostScope.dispose();
      }
    }
  };
  for (let round = 0; round < 2; round += 1) await collect(inspector, await closePiSession());
}, 300_000);
