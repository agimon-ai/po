import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { PoHostCryptoService, PoHostRuntimeService } from '@agimon-ai/po-contract';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import type { Api, Model } from '@earendil-works/pi-ai';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { Effect } from 'effect';
import { Type } from 'typebox';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { LoadedMcpPlugin, PoMcpPluginContext } from '../../../../../src/exports/mcpFacet';
import { defineEffectServerPlugin, defineRoot } from '../../../../../src/exports/pluginAbi';
import {
  PO_ASYNC_CONTEXT_CONTRACT,
  PO_HOST_CRYPTO_CONTRACT,
  PO_HOST_RUNTIME_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
  PoServerScope,
  type PoServerBundleEntry,
} from '../../../../../src/exports/serverPlugin';
import { bindGenerationContext } from '../../../../../src/server/generationGate';
import { createHeadlessSessionHost } from '../../../../../src/systems/main/adapters/headlessSessionHost';

bindGenerationContext(createNodePlatform().asyncContext);

const model: Model<Api> = {
  id: 'test-model',
  name: 'Test Model',
  api: 'openai-responses',
  provider: 'openai',
  baseUrl: 'https://example.invalid',
  reasoning: false,
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 1024,
  maxTokens: 128,
};

const cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()?.();
  vi.restoreAllMocks();
});

const utf8 = (value: string): Uint8Array => new TextEncoder().encode(value);

function bundleEntry(packageName: string): PoServerBundleEntry {
  return {
    packageName,
    entry: './server.mjs',
    module: './server.mjs',
    owners: [{ preset: 'test', layer: 'default' }],
    required: false,
    scopes: ['session'],
  };
}

function mcpDeclaration(packageName: string): LoadedMcpPlugin['declaration'] {
  return {
    packageName,
    entry: './mcp.mjs',
    module: './mcp.mjs',
    sha256: '0'.repeat(64),
    owners: [{ preset: 'test', layer: 'default' }],
  };
}

async function createSessionFixture(
  mcpPlugins: readonly LoadedMcpPlugin[],
  options: {
    readonly onNotice?: (notice: string) => void;
    readonly bindHostRuntime?: boolean;
  } = {},
) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-mcp-host-cap-'));
  const agentDir = path.join(root, 'agent');
  const cwd = path.join(root, 'project');
  fs.mkdirSync(agentDir);
  fs.mkdirSync(cwd);
  vi.stubEnv('PI_CODING_AGENT_DIR', agentDir);
  vi.spyOn(ModelRuntime, 'create').mockResolvedValue({
    getAuth: vi.fn(),
    getModel: (provider: string, id: string) => (provider === model.provider && id === model.id ? model : undefined),
    getModels: () => [model],
    getAvailable: async () => [model],
    getAvailableSnapshot: () => [model],
    hasConfiguredAuth: (provider: string) => provider === model.provider,
    complete: vi.fn(),
    registerProvider: vi.fn(),
  } as unknown as ModelRuntime);

  const platform = createNodePlatform({ sessionsRoot: path.join(root, 'sessions') });
  const hostScope = await PoServerScope.open('host');
  await hostScope.bind(PO_ASYNC_CONTEXT_CONTRACT, platform.asyncContext);
  const unbindHostCrypto = await hostScope.bind(PO_HOST_CRYPTO_CONTRACT, platform.hostCrypto!);
  const unbindHostRuntime =
    options.bindHostRuntime === false
      ? undefined
      : await hostScope.bind(PO_HOST_RUNTIME_CONTRACT, platform.hostRuntime!);
  const sessionScope = await PoServerScope.open('session', hostScope);

  const host = await createHeadlessSessionHost({
    platform,
    cwd,
    repoRoot: cwd,
    sessionId: 'mcp-host-capabilities',
    sessionName: 'MCP host capabilities',
    environment: {},
    candidates: [],
    modelSettings: { default: `${model.provider}/${model.id}` },
    mcpPlugins,
    piExtensions: false,
    onNotice: options.onNotice,
    selection: { preset: 'test', activeLayers: [], domains: [], state: { mode: [] } },
  });
  await host.preparePackages(sessionScope);

  cleanup.push(async () => {
    await host.dispose();
    await sessionScope.dispose();
    await hostScope.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  });

  return { host, platform, hostScope, sessionScope, unbindHostCrypto, unbindHostRuntime };
}

describe('headlessSessionMcp declared host capability injection', () => {
  it('injects declared host capabilities into the declaring package MCP context without expanding grants', async () => {
    const notices: string[] = [];
    let editContext: PoMcpPluginContext | undefined;
    let otherContext: PoMcpPluginContext | undefined;
    let hostOnlyContext: PoMcpPluginContext | undefined;

    const current = await createSessionFixture(
      [
        {
          declaration: mcpDeclaration('@agimon-ai/pkg-crypto'),
          plugin: {
            name: '@agimon-ai/pkg-crypto',
            session: (context) => {
              editContext = context;
              const hostCrypto = context.services.get<PoHostCryptoService>(PO_HOST_CRYPTO_CONTRACT.name);
              if (!hostCrypto) throw new Error('Host Crypto service is unavailable.');
              return {
                tools: [
                  {
                    name: 'hash_text',
                    label: 'Hash Text',
                    description: 'Hash text with host crypto',
                    parameters: Type.Object({ text: Type.String() }),
                    execute: async (_id, params) => {
                      const text = (params as { text: string }).text;
                      return {
                        content: [
                          { type: 'text', text: Buffer.from(hostCrypto.sha256Sync!(utf8(text))).toString('hex') },
                        ],
                        details: undefined,
                      };
                    },
                  },
                ],
              };
            },
          },
        },
        {
          declaration: mcpDeclaration('@agimon-ai/pkg-plain'),
          plugin: {
            name: '@agimon-ai/pkg-plain',
            session: (context) => {
              otherContext = context;
              return {};
            },
          },
        },
        {
          declaration: mcpDeclaration('@agimon-ai/pkg-host-only'),
          plugin: {
            name: '@agimon-ai/pkg-host-only',
            session: (context) => {
              hostOnlyContext = context;
              return {};
            },
          },
        },
      ],
      { onNotice: (notice) => notices.push(notice) },
    );

    // Host-level declaration must NOT grant session-level MCP access.
    await current.hostScope.install([
      defineEffectServerPlugin({
        name: '@agimon-ai/pkg-host-only',
        host: {
          roots: [defineRoot(Effect.void, { id: 'host-only/host', inject: [PO_HOST_CRYPTO_CONTRACT] })],
          contributions: {},
        },
      }),
    ]);

    await current.sessionScope.install([
      {
        declaration: bundleEntry('@agimon-ai/pkg-crypto'),
        plugin: defineEffectServerPlugin({
          name: '@agimon-ai/pkg-crypto',
          session: {
            roots: [defineRoot(Effect.void, { id: 'pkg-crypto/session', inject: [PO_HOST_CRYPTO_CONTRACT] })],
            contributions: {},
          },
        }),
      },
      {
        declaration: bundleEntry('@agimon-ai/pkg-plain'),
        plugin: defineEffectServerPlugin({
          name: '@agimon-ai/pkg-plain',
          session: {
            roots: [defineRoot(Effect.void, { id: 'pkg-plain/session', inject: [] })],
            contributions: {},
          },
        }),
      },
    ]);

    await current.host.activatePackages(['@agimon-ai/pkg-crypto', '@agimon-ai/pkg-plain']);

    expect(notices).toEqual([]);
    const surface = current.host.mcpSurface.readSurface();
    expect(surface.tools.map((tool) => tool.name)).toContain('hash_text');

    // Declaring package receives guarded hostCrypto, not undeclared hostRuntime or protected non-host services.
    const hostCrypto = editContext!.services.get<PoHostCryptoService>(PO_HOST_CRYPTO_CONTRACT.name);
    expect(hostCrypto).toBeDefined();
    expect(hostCrypto!.sha256Sync!(utf8('hello'))).toStrictEqual(
      current.platform.hostCrypto!.sha256Sync!(utf8('hello')),
    );
    expect(editContext!.services.get<PoHostRuntimeService>(PO_HOST_RUNTIME_CONTRACT.name)).toBeUndefined();
    expect(editContext!.services.get(PO_SERVER_SCOPE_CONTRACT.name)).toBeUndefined();
    expect(editContext!.services.get('po/vault')).toBeUndefined();

    // Non-declaring session package and host-only package receive no hostCrypto grant.
    expect(otherContext!.services.get<PoHostCryptoService>(PO_HOST_CRYPTO_CONTRACT.name)).toBeUndefined();
    expect(hostOnlyContext!.services.get<PoHostCryptoService>(PO_HOST_CRYPTO_CONTRACT.name)).toBeUndefined();
  });

  it('admits optional host capabilities only when bound at mount time', async () => {
    let contextWithBinding: PoMcpPluginContext | undefined;
    const withBinding = await createSessionFixture(
      [
        {
          declaration: mcpDeclaration('@agimon-ai/pkg-opt'),
          plugin: {
            name: '@agimon-ai/pkg-opt',
            session: (context) => {
              contextWithBinding = context;
              return {};
            },
          },
        },
      ],
      { bindHostRuntime: true },
    );

    await withBinding.sessionScope.install([
      {
        declaration: bundleEntry('@agimon-ai/pkg-opt'),
        plugin: defineEffectServerPlugin({
          name: '@agimon-ai/pkg-opt',
          session: {
            roots: [
              defineRoot(Effect.void, {
                id: 'pkg-opt/session',
                optionalHostCapabilities: [PO_HOST_RUNTIME_CONTRACT],
              }),
            ],
            contributions: {},
          },
        }),
      },
    ]);
    await withBinding.host.activatePackages(['@agimon-ai/pkg-opt']);
    expect(contextWithBinding!.services.get<PoHostRuntimeService>(PO_HOST_RUNTIME_CONTRACT.name)).toBeDefined();

    let contextWithoutBinding: PoMcpPluginContext | undefined;
    const withoutBinding = await createSessionFixture(
      [
        {
          declaration: mcpDeclaration('@agimon-ai/pkg-opt'),
          plugin: {
            name: '@agimon-ai/pkg-opt',
            session: (context) => {
              contextWithoutBinding = context;
              return {};
            },
          },
        },
      ],
      { bindHostRuntime: false },
    );

    await withoutBinding.sessionScope.install([
      {
        declaration: bundleEntry('@agimon-ai/pkg-opt'),
        plugin: defineEffectServerPlugin({
          name: '@agimon-ai/pkg-opt',
          session: {
            roots: [
              defineRoot(Effect.void, {
                id: 'pkg-opt/session',
                optionalHostCapabilities: [PO_HOST_RUNTIME_CONTRACT],
              }),
            ],
            contributions: {},
          },
        }),
      },
    ]);
    await withoutBinding.host.activatePackages(['@agimon-ai/pkg-opt']);
    // Binding after mount must not retroactively grant the optional capability before remount.
    await withoutBinding.hostScope.bind(PO_HOST_RUNTIME_CONTRACT, withoutBinding.platform.hostRuntime!);
    expect(contextWithoutBinding!.services.get<PoHostRuntimeService>(PO_HOST_RUNTIME_CONTRACT.name)).toBeUndefined();
  });

  it('expires guarded MCP host capability handles on surface refresh, package uninstall, rebind, and disposal', async () => {
    const capturedContexts: PoMcpPluginContext[] = [];
    const current = await createSessionFixture([
      {
        declaration: mcpDeclaration('@agimon-ai/pkg-expiry'),
        plugin: {
          name: '@agimon-ai/pkg-expiry',
          session: (context) => {
            capturedContexts.push(context);
            return {};
          },
        },
      },
    ]);

    await current.sessionScope.install([
      {
        declaration: bundleEntry('@agimon-ai/pkg-expiry'),
        plugin: defineEffectServerPlugin({
          name: '@agimon-ai/pkg-expiry',
          session: {
            roots: [defineRoot(Effect.void, { id: 'pkg-expiry/session', inject: [PO_HOST_CRYPTO_CONTRACT] })],
            contributions: {},
          },
        }),
      },
    ]);
    await current.host.activatePackages(['@agimon-ai/pkg-expiry']);

    // 1. Surface refresh expires previous context and its retained handle + detached method.
    const firstContext = capturedContexts[0]!;
    const firstCrypto = firstContext.services.get<PoHostCryptoService>(PO_HOST_CRYPTO_CONTRACT.name)!;
    const detachedSha = firstCrypto.sha256Sync!;
    expect(detachedSha(utf8('ok'))).toStrictEqual(current.platform.hostCrypto!.sha256Sync!(utf8('ok')));

    firstContext.refresh();
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
    expect(capturedContexts.length).toBeGreaterThanOrEqual(2);
    expect(() => firstCrypto.sha256Sync!(utf8('after-refresh'))).toThrow(/Service access expired/i);
    expect(() => detachedSha(utf8('after-refresh'))).toThrow(/Service access expired/i);
    expect(firstContext.services.get<PoHostCryptoService>(PO_HOST_CRYPTO_CONTRACT.name)).toBeUndefined();

    // 2. Host capability rebind/withdrawal expires the active handle.
    const secondContext = capturedContexts.at(-1)!;
    const secondCrypto = secondContext.services.get<PoHostCryptoService>(PO_HOST_CRYPTO_CONTRACT.name)!;
    expect(secondCrypto.sha256Sync!(utf8('before-rebind'))).toStrictEqual(
      current.platform.hostCrypto!.sha256Sync!(utf8('before-rebind')),
    );
    await current.unbindHostCrypto();
    expect(() => secondCrypto.sha256Sync!(utf8('after-rebind'))).toThrow(/Service access expired/i);
    await current.hostScope.bind(PO_HOST_CRYPTO_CONTRACT, current.platform.hostCrypto!);
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
    expect(() => secondCrypto.sha256Sync!(utf8('after-rebind-2'))).toThrow(/Service access expired/i);

    // 3. Package uninstall expires the handle and removes future lookups.
    const thirdCrypto = secondContext.services.get<PoHostCryptoService>(PO_HOST_CRYPTO_CONTRACT.name)!;
    expect(thirdCrypto.sha256Sync!(utf8('before-uninstall'))).toStrictEqual(
      current.platform.hostCrypto!.sha256Sync!(utf8('before-uninstall')),
    );
    await current.sessionScope.uninstall(['@agimon-ai/pkg-expiry']);
    expect(() => thirdCrypto.sha256Sync!(utf8('after-uninstall'))).toThrow(/Service access expired/i);
    expect(secondContext.services.get<PoHostCryptoService>(PO_HOST_CRYPTO_CONTRACT.name)).toBeUndefined();

    // 4. Reinstall and verify session disposal also expires the handle.
    await current.sessionScope.install([
      {
        declaration: bundleEntry('@agimon-ai/pkg-expiry'),
        plugin: defineEffectServerPlugin({
          name: '@agimon-ai/pkg-expiry',
          session: {
            roots: [defineRoot(Effect.void, { id: 'pkg-expiry/session', inject: [PO_HOST_CRYPTO_CONTRACT] })],
            contributions: {},
          },
        }),
      },
    ]);
    const fourthCrypto = secondContext.services.get<PoHostCryptoService>(PO_HOST_CRYPTO_CONTRACT.name)!;
    expect(fourthCrypto.sha256Sync!(utf8('before-dispose'))).toStrictEqual(
      current.platform.hostCrypto!.sha256Sync!(utf8('before-dispose')),
    );
    await current.host.dispose();
    expect(() => fourthCrypto.sha256Sync!(utf8('after-dispose'))).toThrow(/Service access expired/i);
    expect(secondContext.services.get<PoHostCryptoService>(PO_HOST_CRYPTO_CONTRACT.name)).toBeUndefined();
  });
});
