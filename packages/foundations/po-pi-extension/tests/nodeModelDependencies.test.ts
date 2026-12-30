import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { PoAsyncContextService } from '@agimon-ai/po-contract';
import { createNodeModelDependencies } from '@agimon-ai/po-core/modelGateway';
import type { HeadlessSessionHostOptions } from '@agimon-ai/po-core/server';
import { createNodePlatform, NodeExecutionEnv } from '@agimon-ai/po-host-node';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { afterEach, describe, expect, it } from 'vitest';

import { createPiExtensionSupport } from '../src/exports';

const hostPath = createNodePlatform().path!;
const asyncContext: PoAsyncContextService = {
  create<T>() {
    const storage = new AsyncLocalStorage<T>();
    return {
      run<R>(value: T, fn: () => R) {
        return storage.run(value, fn);
      },
      current: () => storage.getStore(),
    };
  },
};
const dirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'po-node-model-deps-'));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })),
  );
});

function hostOptions(cwd: string, extensionFile: string): HeadlessSessionHostOptions {
  return {
    cwd,
    modelSettings: { packages: [extensionFile] },
    platform: { path: hostPath, env: (root: string) => new NodeExecutionEnv({ cwd: root }) },
  } as unknown as HeadlessSessionHostOptions;
}

describe('createNodeModelDependencies Pi extension host gating (P.3)', () => {
  it('skips creating a Pi extension host for provider-only extensions', async () => {
    const dir = await tempDir();
    const ext = path.join(dir, 'provider-only.mjs');
    await writeFile(
      ext,
      `export default function (pi) {
        pi.registerProvider('demo-provider', {
          apiKey: 'test-key',
          baseUrl: 'https://example.invalid',
          api: 'openai-completions',
          models: [{ id: 'demo-1', name: 'Demo 1' }],
        });
      }\n`,
    );
    const runtime = await ModelRuntime.create({
      authPath: path.join(dir, 'auth.json'),
      modelsPath: path.join(dir, 'models.json'),
      refreshOnCreate: false,
    });
    const deps = await createNodeModelDependencies(hostOptions(dir, ext), {
      modelRuntime: runtime,
      piExtensionSupport: createPiExtensionSupport(hostPath, asyncContext),
    });
    expect(deps.modelRuntime.getModel('demo-provider', 'demo-1')).toBeDefined();
    expect(deps.piExtensions).toBeUndefined();
  });

  it('attaches a Pi extension host when an extension registers a runtime handler or tool', async () => {
    const dir = await tempDir();
    const ext = path.join(dir, 'hooked-ext.mjs');
    await writeFile(
      ext,
      `export default function (pi) {
        pi.on('turn_start', () => {});
      }\n`,
    );
    const runtime = await ModelRuntime.create({
      authPath: path.join(dir, 'auth.json'),
      modelsPath: path.join(dir, 'models.json'),
      refreshOnCreate: false,
    });
    const deps = await createNodeModelDependencies(hostOptions(dir, ext), {
      modelRuntime: runtime,
      piExtensionSupport: createPiExtensionSupport(hostPath, asyncContext),
    });
    expect(deps.piExtensions).toBeTypeOf('function');
  });

  it('attaches a Pi extension host when an extension registers an MCP server', async () => {
    const dir = await tempDir();
    const ext = path.join(dir, 'mcp-only-ext.mjs');
    await writeFile(
      ext,
      `export default function (pi) {
        pi.registerMcpServer('test-mcp', { command: 'echo', args: ['ok'] });
      }\n`,
    );
    const runtime = await ModelRuntime.create({
      authPath: path.join(dir, 'auth.json'),
      modelsPath: path.join(dir, 'models.json'),
      refreshOnCreate: false,
    });
    const deps = await createNodeModelDependencies(hostOptions(dir, ext), {
      modelRuntime: runtime,
      piExtensionSupport: createPiExtensionSupport(hostPath, asyncContext),
    });
    expect(deps.piExtensions).toBeTypeOf('function');
  });
});
