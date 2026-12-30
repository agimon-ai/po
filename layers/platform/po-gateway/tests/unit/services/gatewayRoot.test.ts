import { AsyncLocalStorage } from 'node:async_hooks';
import { win32 } from 'node:path';

import {
  createHostProviderRuntime,
  failedAssistantMessage,
  PO_HOST_REQUESTS_CONTRACT,
  PO_MODEL_SETTINGS_CONTRACT,
  PO_SHARED_MODELS_CONTRACT,
} from '@agimon-ai/po-core/modelGateway';
import type { PoApi } from '@agimon-ai/po-core/packageApi';
import { PO_PI_EXTENSION_SUPPORT_CONTRACT } from '@agimon-ai/po-core/piExtensionSupport';
import type { FileSystem } from '@agimon-ai/po-core/platform';
import { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import {
  createHostServicesRegistry,
  PO_FS_CONTRACT,
  PO_HOST_SERVICES_CONTRACT,
  PO_SERVER_HOST_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
  PoServerScope,
  type PoServerHostService,
  type PoServerScopeHost,
  type PoServerScopeService,
  type PoServiceContract,
} from '@agimon-ai/po-core/serverPlugin';
import { mountPackageApi } from '@agimon-ai/po-core/testing';
import { Effect, Exit, Logger, Path, References, Scope } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { activateGateway, createGatewayRoot } from '../../../src/services/gatewayRoot';
import { PO_GATEWAY_AUTHORITY_CONTRACT } from '../../../src/services/gatewayRoot/type';

const runtime = vi.hoisted(() => ({
  getAvailable: async () => [],
  getProviders: () => [],
  hasConfiguredAuth: () => true,
  getModel: () => ({ provider: 'p', id: 'm' }),
  streamSimple: vi.fn(),
}));
vi.mock('@agimon-ai/po-core/modelGateway', async (original) => ({
  ...(await original<typeof import('@agimon-ai/po-core/modelGateway')>()),
  createHostProviderRuntime: vi.fn(async () => runtime),
}));

const path = Path.make({
  ...win32,
  fromFileUrl: () => Effect.die('unexpected file URL'),
  toFileUrl: () => Effect.die('unexpected file URL'),
});
const nodeAsyncContext: NonNullable<PoServerScopeHost['platform']['asyncContext']> = {
  bind: (fn) => AsyncLocalStorage.bind(fn),
  create<T>() {
    const storage = new AsyncLocalStorage<T>();
    return { run: <R>(value: T, fn: () => R) => storage.run(value, fn), current: () => storage.getStore() };
  },
};
const scopes: Scope.Closeable[] = [];
const serverScopes: PoServerScope[] = [];
afterEach(async () => {
  for (const scope of scopes.splice(0)) await Effect.runPromise(Scope.close(scope, Exit.void));
  for (const serverScope of serverScopes.splice(0)) await serverScope.dispose();
});

/** A scope service that resolves fixed bindings; `follow` attaches once, as a stable binding would. */
function serviceScope(bindings: readonly (readonly [{ readonly name: string }, unknown])[]): PoServerScopeService {
  const values = new Map<string, unknown>(bindings.map(([contract, value]) => [contract.name, value]));
  const resolve = (contract: PoServiceContract<unknown>) => values.get(contract.name);
  return {
    resolve,
    follow: (contract: PoServiceContract<unknown>, attach: (value: unknown) => (() => void) | void) => {
      const value = resolve(contract);
      const cleanup = value === undefined ? undefined : attach(value);
      return () => cleanup?.();
    },
  } as unknown as PoServerScopeService;
}

/** Builds the root as its mount would, with the level's host and scope services. */
async function buildRoot(
  host: Pick<PoServerHostService, 'scope' | 'context'>,
  scope: PoServerScopeService,
  invocation: NonNullable<Parameters<typeof activateGateway>[1]> = { runExit: Effect.runPromiseExit },
) {
  const owner = Effect.runSync(Scope.make());
  scopes.push(owner);
  await Effect.runPromise(
    createGatewayRoot.pipe(
      Effect.provideService(PO_SERVER_HOST_CONTRACT, host as PoServerHostService),
      Effect.provideService(PO_SERVER_SCOPE_CONTRACT, scope),
      Effect.provideService(Scope.Scope, owner),
      Effect.provideService(PoInvocation, invocation),
      Effect.provideService(Path.Path, path),
    ),
  );
}

describe('gateway root lifecycle', () => {
  it('runs the global surface of a workspace-only install on the global host', async () => {
    const unregister = vi.fn();
    const register = vi.fn(() => unregister);
    let logout: ((providerId: string) => Promise<void> | void) | undefined;
    const onProviderLogout = vi.fn((listener: typeof logout) => {
      logout = listener;
      return vi.fn();
    });
    const disposeApi = vi.fn();
    const apis: PoApi[] = [];
    const notices: string[] = [];
    let serving = true;
    const fs = {
      readTextFile: vi.fn(async () => ({ ok: true, value: '["p"]' })),
      cleanup: async () => undefined,
    } as unknown as FileSystem;
    const piExtensionSupport = { resolveProviderPackageEntries: vi.fn(), preload: vi.fn() };
    const globalHost = {
      scope: 'host',
      context: { homeDirectory: 'C:\\isolated', environment: {}, onNotice: vi.fn() },
      registerApi: (api: PoApi) => {
        apis.push(api);
        return { mounted: true, dispose: disposeApi };
      },
    } as unknown as PoServerHostService;
    const hostScope = await PoServerScope.open('host');
    serverScopes.push(hostScope);
    await hostScope.serve({
      host: globalHost,
      platform: {
        asyncContext: nodeAsyncContext,
        env: () => fs,
        path,
      } as unknown as PoServerScopeHost['platform'],
    });
    await hostScope.bind(PO_PI_EXTENSION_SUPPORT_CONTRACT, piExtensionSupport as never);
    await hostScope.bind(PO_HOST_REQUESTS_CONTRACT, {
      machineName: 'Here',
      hosts: () => [],
      fetch: vi.fn(),
      verify: async () => ({ hostId: 'peer' }),
    });
    await hostScope.bind(PO_SHARED_MODELS_CONTRACT, { register, onProviderLogout });
    await hostScope.bind(PO_MODEL_SETTINGS_CONTRACT, {
      read: async () => ({}),
      writeDefault: vi.fn(),
      writePinned: vi.fn(),
      writeThinking: vi.fn(),
    });
    const registry = createHostServicesRegistry({
      identify: (owner) => (owner.scope === 'host' ? 'host' : owner.context.workspaceId),
      rank: () => (serving ? 1 : undefined),
      open: async () => ({
        scope: hostScope.service(),
        host: globalHost,
        provide: (contract, value) => hostScope.bind(contract, value),
        dispose: async () => undefined,
      }),
      onNotice: (message) => notices.push(message),
    });
    const records = vi.fn();
    const logger = Logger.make(({ message, fiber }) =>
      records(message, fiber.getRef(References.CurrentLogAnnotations)),
    );
    let releaseTelemetry!: () => void;
    const heldTelemetry = new Promise<void>((resolve) => {
      releaseTelemetry = resolve;
    });
    await buildRoot(
      { scope: 'workspace', context: { workspaceId: 'workspace-1' } as PoServerHostService['context'] },
      serviceScope([[PO_HOST_SERVICES_CONTRACT, registry]]),
      {
        runExit: async (program, options) => {
          const exit = await Effect.runPromiseExit(
            Effect.provideService(program, Logger.CurrentLoggers, new Set([logger])).pipe(
              Effect.provideService(References.MinimumLogLevel, 'Debug'),
            ),
            options,
          );
          // Only telemetry is detached. Activation, HTTP and stream invocations must return.
          if (!options) await heldTelemetry;
          return exit;
        },
      },
    );
    await registry.reconcile();

    expect(notices).toEqual([]);
    expect(registry.owner('@agimon-ai/po-gateway')).toBe('workspace-1');
    expect(apis.map((api) => api.basePath)).toEqual(['gateway']);
    expect(register).toHaveBeenCalledOnce();
    expect(createHostProviderRuntime).toHaveBeenCalledWith(expect.objectContaining({ piExtensionSupport, path }));
    expect(fs.readTextFile).toHaveBeenCalledWith('C:\\isolated\\.po\\gateway\\consent.json', expect.anything());
    // Signing out of a provider that was never shared leaves consent untouched.
    await logout!('unshared');
    expect(notices).toEqual([]);
    const handler = apis[0]!.start({} as never);
    const settings = await handler.fetch(new Request('https://host/settings'));
    expect(settings.status).toBe(200);
    // The host holds its generation lease through response consumption.
    await settings.text();
    const message = {
      ...failedAssistantMessage({ api: 'openai-completions', provider: 'p', model: 'm' }, 'error', ''),
      stopReason: 'stop',
    };
    runtime.streamSimple.mockImplementation(async function* () {
      yield { type: 'done', reason: 'stop', message };
    });
    const mounted = mountPackageApi(apis[0]!);
    try {
      // More than the eight-call concurrency budget, while all telemetry exits are still held.
      for (let i = 0; i < 9; i++) {
        const response = await mounted.fetch(`${mounted.mountPath}/calls`, {
          method: 'POST',
          body: JSON.stringify({ provider: 'p', model: 'm', context: { messages: [] }, options: {} }),
        });
        expect(response.status).toBe(200);
        expect(await response.text()).toContain('"type":"done"');
      }
      expect(records).toHaveBeenCalledTimes(9);
      expect(records).toHaveBeenCalledWith(['gateway.call'], {
        bytes: expect.any(Number),
        durationMs: expect.any(Number),
        outcome: 'completed',
      });
    } finally {
      releaseTelemetry();
    }
    serving = false;
    await registry.reconcile();
    expect(disposeApi).toHaveBeenCalled();
    expect(unregister).toHaveBeenCalledOnce();
    expect((await handler.fetch(new Request('https://host/settings'))).status).toBe(503);
  });

  it('offers nothing from a session', async () => {
    const register = vi.fn();
    await buildRoot(
      { scope: 'session', context: {} as PoServerHostService['context'] },
      serviceScope([[PO_HOST_SERVICES_CONTRACT, { register }]]),
    );
    expect(register).not.toHaveBeenCalled();
  });

  it('refuses a global host without an admitted home directory', async () => {
    await expect(
      activateGateway({ host: { context: {} } } as never, { runExit: Effect.runPromiseExit }, path),
    ).rejects.toThrow('home directory');
  });
});

it('refuses an activation whose host services are missing', async () => {
  await expect(
    activateGateway(
      { host: { context: { homeDirectory: '/isolated' } }, scope: serviceScope([]) } as never,
      {
        runExit: Effect.runPromiseExit,
      },
      path,
    ),
  ).rejects.toThrow('host services are unavailable');
});

it('checks the bound owner for consent and live peer grants for lending and borrowing', async () => {
  const apis: PoApi[] = [];
  const saved = async () => ({ ok: true, value: undefined });
  const createDir = vi.fn(saved);
  const writeFile = vi.fn(saved);
  const fetch = vi.fn(async () => Response.json({ machineName: 'Remote', providers: [] }));
  let owner = false;
  let lend = false;
  let borrow = true;
  const scope = serviceScope([
    [
      PO_GATEWAY_AUTHORITY_CONTRACT,
      {
        runtime: { ...runtime, getProviders: () => [{ id: 'p', name: 'Provider' }] },
        authorizeOwner: async () => owner,
        allowsPeer: (id: string, action: string) => id === 'peer' && (action === 'lend' ? lend : borrow),
      },
    ],
    [
      PO_FS_CONTRACT,
      { readTextFile: async () => ({ ok: true, value: '[]' }), createDir, writeFile, renameFile: saved },
    ],
    [
      PO_HOST_REQUESTS_CONTRACT,
      {
        machineName: 'Here',
        hosts: () => ['peer', 'other'].map((hostId) => ({ hostId, https: true })),
        fetch,
        verify: async () => ({ hostId: 'peer' }),
      },
    ],
    [PO_SHARED_MODELS_CONTRACT, { register: () => vi.fn() }],
  ]);
  const stop = await activateGateway(
    {
      scope,
      host: {
        context: { homeDirectory: 'D:\\owner', onNotice: vi.fn() },
        registerApi: (api: PoApi) => {
          apis.push(api);
          return { mounted: true, dispose: vi.fn() };
        },
      },
    } as never,
    { runExit: Effect.runPromiseExit },
    path,
  );
  try {
    const handler = apis[0]!.start({} as never);
    const settings = () => handler.fetch(new Request('https://host/settings'));
    const enable = () =>
      handler.fetch(new Request('https://host/providers/p', { method: 'PUT', body: '{"shared":true}' }));
    const catalog = () => handler.fetch(new Request('https://host/catalog'));
    expect((await settings()).status).toBe(403);
    expect((await enable()).status).toBe(403);
    expect(writeFile).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    owner = true;
    expect((await enable()).status).toBe(200);
    expect(createDir).toHaveBeenCalledWith('D:\\owner\\.po\\gateway', { recursive: true }, expect.anything());
    expect(writeFile).toHaveBeenCalledOnce();
    expect(await (await settings()).json()).toMatchObject({
      editable: true,
      providers: [{ id: 'p', shared: true }],
      peers: [{ hostId: 'peer', status: 'ok' }],
    });
    expect(fetch).toHaveBeenCalledOnce();
    borrow = false;
    expect(await (await settings()).json()).toMatchObject({ peers: [] });
    expect((await catalog()).status).toBe(401);
    lend = true;
    expect((await catalog()).status).toBe(200);
    owner = false;
    expect((await settings()).status).toBe(403);
  } finally {
    await stop();
  }
});
