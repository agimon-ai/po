import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createHostModelRuntime, createHostProviderRuntime } from '@agimon-ai/po-core/modelGateway';
import { createNodeModelDependencies } from '@agimon-ai/po-core/modelGateway';
import { PO_PI_EXTENSION_SUPPORT_CONTRACT } from '@agimon-ai/po-core/piExtensionSupport';
import { createPoServerHost, PoServerScope } from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform, NodeExecutionEnv } from '@agimon-ai/po-host-node';
import { serverPlugin } from '@agimon-ai/po-pi-extension/extensions/server';
import { afterEach, expect, it, vi } from 'vitest';

import { createMachineApi } from '../../src/builders/server/machineApi';
import { createTestPiExtensionSupport } from '../support/piExtensionSupport';

// Fixture paths are absolute, so the reader's cwd does not matter.
const piExtensionSupport = createTestPiExtensionSupport();
const files = new NodeExecutionEnv({ cwd: os.tmpdir() });

const PROVIDER_EXTENSION = `import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

export function registerBridgeProvider(pi: Pick<ExtensionAPI, 'registerProvider'>) {
  pi.registerProvider('pi-bridge', {
    baseUrl: 'pi-bridge',
    apiKey: 'not-used',
    api: 'pi-bridge',
    models: [{ id: 'bridge-model', name: 'Bridge Model', reasoning: false, input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1000, maxTokens: 100 }],
    streamSimple: () => { throw new Error('not streamed in tests'); },
  });
}

export default registerBridgeProvider;
`;

const roots: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function bridgeHome(): { home: string; settings: { packages: string[] } } {
  const home = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'po-machine-models-')));
  roots.push(home);
  const bridge = path.join(home, 'bridge');
  mkdirSync(bridge, { recursive: true });
  mkdirSync(path.join(home, '.po', 'agent'), { recursive: true });
  writeFileSync(path.join(bridge, 'index.ts'), PROVIDER_EXTENSION);
  writeFileSync(
    path.join(bridge, 'package.json'),
    JSON.stringify({ name: 'machine-provider', pi: { extensions: ['./index.ts'] } }),
  );
  return { home, settings: { packages: [bridge] } };
}

it('shares the host runtime only when the agent directory and provider set match', async () => {
  const { home, settings } = bridgeHome();
  const host = await createHostModelRuntime({
    files,
    piExtensionSupport,
    homeDirectory: home,
    path: createNodePlatform().path!,
    environment: {},
    modelSettings: async () => settings,
    onNotice: () => {},
  });
  vi.stubEnv('PI_CODING_AGENT_DIR', host.agentDir);
  const hostPath = createNodePlatform().path!;
  const options = {
    cwd: home,
    modelSettings: settings,
    onNotice: () => {},
    platform: { env: () => files, path: hostPath },
  } as never;

  const register = vi.spyOn(host.runtime, 'registerProvider');
  const first = await createNodeModelDependencies(options, { hostModelRuntime: host, piExtensionSupport });
  const second = await createNodeModelDependencies(options, { hostModelRuntime: host, piExtensionSupport });
  expect(first.modelRuntime).toBe(host.runtime);
  expect(second.modelRuntime).toBe(host.runtime);
  // Sessions reuse the host preload's providers, so none of their closures is pinned in the host runtime.
  expect(register).not.toHaveBeenCalled();
  register.mockRestore();
  expect(host.runtime.getAllModels('pi-bridge')).toHaveLength(1);

  const mismatched = await createNodeModelDependencies(options, {
    piExtensionSupport,
    hostModelRuntime: { ...host, extensionPaths: [] },
  });
  expect(mismatched.modelRuntime).not.toBe(host.runtime);
  expect(mismatched.modelRuntime.getModel('pi-bridge', 'bridge-model')).toBeDefined();

  const contained = await createNodeModelDependencies(options, {
    modelRuntime: host.runtime,
    piExtensionSupport,
    hostModelRuntime: { ...host, runtime: mismatched.modelRuntime as unknown as typeof host.runtime },
  });
  expect(contained.modelRuntime).toBe(host.runtime);
});

it.each(['machine', 'helper'])('%s lists providers from the configured provider packages', async (target) => {
  const { home, settings } = bridgeHome();

  if (target === 'helper') {
    const runtime = await createHostProviderRuntime({
      files,
      piExtensionSupport,
      homeDirectory: home,
      path: createNodePlatform().path!,
      environment: {},
      modelSettings: async () => settings,
      onNotice: () => {},
    });
    expect(runtime.getModel('pi-bridge', 'bridge-model')).toBeDefined();
    return;
  }
  const store = {
    read: async () => settings,
    writeDefault: async () => {},
    writePinned: async () => {},
    writeThinking: async () => {},
  };
  const context = { scope: 'host' as const, environment: {}, homeDirectory: home, onNotice: vi.fn() };
  const host = createPoServerHost({ scope: 'host', context });
  const scope = await PoServerScope.open('host');
  try {
    await scope.serve({ host, platform: createNodePlatform({ homeDirectory: home }) });
    expect(await scope.install([serverPlugin])).toContain('@agimon-ai/po-pi-extension');
    const support = scope.resolve(PO_PI_EXTENSION_SUPPORT_CONTRACT);
    expect(support).toBeDefined();
    const handler = createMachineApi({ modelSettings: store, files, piExtensionSupport: support! }).start(context);
    try {
      const result = await handler.fetch(new Request('http://localhost/models'));
      const body = (await result.json()) as { models: { value: string }[] };
      expect(body.models.map((model) => model.value)).toContain('pi-bridge/bridge-model');
    } finally {
      handler.close();
    }
  } finally {
    await scope.dispose();
    host.dispose();
  }
});
