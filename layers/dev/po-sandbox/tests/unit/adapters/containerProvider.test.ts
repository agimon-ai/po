import { type FileSystem, type Shell } from '@agimon-ai/po-core/platform';
import { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { PO_SANDBOX_IDENTITY_CONTRACT } from '@agimon-ai/po-core/sandboxIdentity';
import {
  PO_FS_CONTRACT,
  PO_HOST_PROCESS_CONTRACT,
  PO_HOST_RUNTIME_CONTRACT,
  PO_MODULE_LOADER_CONTRACT,
  PO_SERVER_HOST_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
  PO_SHELL_CONTRACT,
  PoServerScope,
  type PoServerHostService,
} from '@agimon-ai/po-core/serverPlugin';
import { createWorkspaceSandboxRegistry, PO_WORKSPACE_SANDBOXES_CONTRACT } from '@agimon-ai/po-core/workspaceSandboxes';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Effect, Exit, Logger, Path, Scope, Tracer } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { serverPlugin } from '../../../generated/server';
import { createSandboxProvidersRoot } from '../../../src/extensions/(backend)/_lib/sandboxProviders';
import { ENGINE_MISSING } from '../../../src/services/containerEngine';
import { CLI_VERSION_REQUIRED, WORKSPACE_CONTAINERS_CONTRACT } from '../../../src/services/workspaceContainers';
import { path } from '../../hostPath';

const scopes: PoServerScope[] = [];
afterEach(async () => {
  for (const scope of scopes.splice(0)) await scope.dispose();
});

async function fixture(
  options: { contained?: boolean; scope?: 'host' | 'session'; registry?: boolean; version?: string } = {},
) {
  const context = await PoServerScope.open('host');
  scopes.push(context);
  const registry = createWorkspaceSandboxRegistry();
  if (options.registry !== false) await context.bind(PO_WORKSPACE_SANDBOXES_CONTRACT, registry);
  if (options.contained !== undefined)
    await context.bind(PO_SANDBOX_IDENTITY_CONTRACT, { contained: options.contained, workspaceId: 'w1' });
  const onNotice = vi.fn();
  const host = {
    scope: options.scope ?? 'host',
    context: {
      scope: options.scope ?? 'host',
      homeDirectory: '/home/ada',
      environment: { PATH: '/usr/bin' },
      ...(options.version === undefined ? {} : { distribution: { version: options.version, catalogPackages: [] } }),
      onNotice,
    },
  } as unknown as PoServerHostService;
  return { context, registry, host, onNotice };
}

async function bindHostCapabilities(context: PoServerScope) {
  await context.bind(PO_HOST_RUNTIME_CONTRACT, { kind: 'node' });
  await context.bind(PO_HOST_PROCESS_CONTRACT, { pid: 1234, cwd: () => '/home/ada', platform: 'darwin' });
  await context.bind(PO_MODULE_LOADER_CONTRACT, {
    resolve: (specifier: string) => specifier,
    isBuiltin: () => false,
    builtinModules: [],
    createRequire: () => () => {
      throw new Error('unused');
    },
    importLocal: async () => {
      throw new Error('unused');
    },
  });
}

/** Builds the root in its own Effect scope, as the host install does; the result closes it again. */
async function mount(context: PoServerScope, host: PoServerHostService) {
  const scope = Effect.runSync(Scope.make());
  const value = await Effect.runPromise(
    createSandboxProvidersRoot.pipe(
      Effect.provideService(Path.Path, path),
      Effect.provideService(PO_SERVER_HOST_CONTRACT, host),
      Effect.provideService(PO_SERVER_SCOPE_CONTRACT, context.service()),
      Effect.provideService(Scope.Scope, scope),
      Effect.provideService(PoInvocation, { runExit: Effect.runPromiseExit }),
    ),
  );
  return { value, unmount: () => Effect.runPromise(Scope.close(scope, Exit.void)) };
}

describe('container provider root', () => {
  it('registers the container provider on a host server while the host scope loads', async () => {
    const { context, registry, host } = await fixture();
    const { unmount } = await mount(context, host);
    expect(registry.list().map((provider) => provider.id)).toEqual(['system', 'unkernel', 'container']);
    expect(registry.get('container')).toEqual({
      id: 'container',
      label: 'Container',
      priority: 30,
      onCleanStop: expect.any(Function),
      start: expect.any(Function),
      stop: expect.any(Function),
      sessionHome: expect.any(Function),
      endpoint: expect.any(Function),
      availability: expect.any(Function),
      status: expect.any(Function),
      onStatusChange: expect.any(Function),
    });
    // Nothing is known before the lifecycle runs.
    expect(registry.get('container')?.availability?.()).toBeUndefined();
    expect(registry.get('container')?.status?.('w1')).toBeUndefined();

    // Removed again with the host install.
    await unmount();
    expect(registry.list()).toEqual([]);
  });

  it('also registers when the identity says not contained', async () => {
    const { context, registry, host } = await fixture({ contained: false });
    await mount(context, host);
    expect(registry.get('container')).toBeDefined();
  });

  it('registers nothing and runs no lifecycle inside a contained server', async () => {
    const { context, registry, host } = await fixture({ contained: true });
    const { value } = await mount(context, host);
    expect(registry.list()).toEqual([]);
    expect(value).toEqual({});
    expect(context.resolve(WORKSPACE_CONTAINERS_CONTRACT)).toBeUndefined();
  });

  it('registers nothing below the host scope, where the registry has closed', async () => {
    const { context, registry, host } = await fixture({ scope: 'session' });
    registry.close();
    expect((await mount(context, host)).value).toEqual({});
    expect(registry.list()).toEqual([]);
  });

  it('does nothing on a host without the registry', async () => {
    const { context, host } = await fixture({ registry: false });
    expect((await mount(context, host)).value).toEqual({});
  });

  it('registers again after a host reload while a workspace or session still leases the old root', async () => {
    const { context, registry, host } = await fixture();
    const { unmount } = await mount(context, host);
    const first = registry.get('container');
    const replaced = vi.fn();
    registry.close(replaced);
    // A reload unloads the old install's services. A leased root keeps its own hooks back, so none runs here.
    await unmount();
    expect(registry.get('container')).toBeUndefined();

    await mount(context, host);
    const second = registry.get('container');
    expect(second).toBeDefined();
    expect(second).not.toBe(first);
    expect(replaced).toHaveBeenCalledWith(second);
  });

  it.each([false, true])('keeps the mounted engine outcome when the tracer fails: %s', async (failTrace) => {
    const { context, host, registry, onNotice } = await fixture();
    const exec = vi.fn<Shell['exec']>(
      async () =>
        ({
          ok: false,
          error: Object.assign(new Error('spawn docker ENOENT'), { code: 'spawn_error' }),
        }) as never,
    );
    const platform = createNodePlatform({ homeDirectory: '/home/ada' });
    const spans: Tracer.Span[] = [];
    const trace = vi.fn();
    await context.serve({
      host,
      platform: {
        ...platform,
        env: () => ({ exec, cleanup: vi.fn() }) as unknown as ReturnType<typeof platform.env>,
        telemetry: {
          tracer: Tracer.make({
            span(options) {
              if (options.name !== 'po_sandbox.container_engine') return Tracer.nativeTracer.span(options);
              trace();
              if (failTrace) throw new Error('Tracer unavailable');
              const span = Tracer.nativeTracer.span(options);
              spans.push(span);
              return span;
            },
          }),
          logger: Logger.make(() => undefined),
          endpointSource: 'none',
          flush: async () => undefined,
        },
      },
    });
    await context.install([serverPlugin]);

    const service = context.resolve(WORKSPACE_CONTAINERS_CONTRACT);
    expect(service).toBeDefined();
    await service!.ready;
    expect(service!.availability()).toEqual({ state: 'unavailable', reason: ENGINE_MISSING });
    // The provider reports the same reason, so the host can say why the switch is off.
    expect(registry.get('container')?.availability?.()).toEqual({ available: false, reason: ENGINE_MISSING });
    expect(exec).toHaveBeenCalledOnce();
    // Both initial discovery and a later switch-on run after mount admission.
    await expect(registry.get('container')!.start!({ id: 'w1', root: '/workspace' })).rejects.toThrow(ENGINE_MISSING);
    expect(exec).toHaveBeenCalledTimes(2);
    await vi.waitFor(() => expect(trace).toHaveBeenCalledTimes(2));
    if (failTrace) {
      await vi.waitFor(() =>
        expect(onNotice).toHaveBeenCalledExactlyOnceWith('Workspace container telemetry could not be recorded.'),
      );
    } else {
      await vi.waitFor(() => expect([...spans[0]!.attributes]).toEqual([['outcome', 'failed']]));
      expect(onNotice).not.toHaveBeenCalled();
    }
    expect(exec).toHaveBeenCalledWith(
      ['docker', 'info', '--format', '{{.ServerVersion}}'],
      expect.objectContaining({ env: { PATH: '/usr/bin' }, inheritEnv: false }),
      expect.anything(),
    );
    await context.uninstall([serverPlugin.name]);
    expect(registry.get('container')).toBeUndefined();
    expect(exec).toHaveBeenCalledTimes(2);
  });

  it('checks again before a switch-on and tells status listeners what changed', async () => {
    const { context, host, registry } = await fixture();
    let dockerUp = false;
    const exec = vi.fn<Shell['exec']>(async (_command, options) => {
      if (!dockerUp)
        return { ok: false, error: Object.assign(new Error('spawn docker ENOENT'), { code: 'spawn_error' }) } as never;
      options?.onOutput?.('27.0.0\n', {} as never, { stream: 'stdout' } as never);
      return { ok: true, value: { exitCode: 0 } } as never;
    });
    // No CLI version was provided, so Docker becoming available still fails closed.
    await context.bind(PO_FS_CONTRACT, { exists: async () => ({ ok: true, value: false }) } as unknown as FileSystem);
    await context.bind(PO_SHELL_CONTRACT, { exec, cleanup: vi.fn() } as unknown as Shell);
    await bindHostCapabilities(context);
    await mount(context, host);
    const service = context.resolve(WORKSPACE_CONTAINERS_CONTRACT)!;
    await service.ready;
    const provider = registry.get('container')!;
    expect(provider.availability?.()).toEqual({ available: false, reason: ENGINE_MISSING });

    const listener = vi.fn();
    const stop = provider.onStatusChange!(listener);
    dockerUp = true;
    await expect(provider.start?.({ id: 'w1', root: '/code/app' })).rejects.toThrow(CLI_VERSION_REQUIRED);
    expect(listener).toHaveBeenCalled();
    expect(provider.availability?.()).toEqual({ available: false, reason: CLI_VERSION_REQUIRED });
    stop();
  });
});

describe('container provider clean stop', () => {
  async function running() {
    const { context, registry, host } = await fixture({ version: '1.2.3' });
    // docker info answers, ps lists one running container this hub owns for w1, its token is kept.
    const exec = vi.fn<Shell['exec']>(async (command, options) => {
      const args = command.slice(1);
      const stdout =
        args[0] === 'inspect'
          ? JSON.stringify([
              {
                Image: 'sha256:baked',
                Mounts: [
                  {
                    Type: 'bind',
                    Source: '/home/ada/.po/agent/po-host-artifacts',
                    Destination: '/po-home/po-host-artifacts',
                    RW: true,
                  },
                ],
                Config: { Env: ['PO_HOST_ARTIFACTS_DIR=/po-home/po-host-artifacts'] },
              },
            ])
          : args[0] === 'image'
            ? 'sha256:baked'
            : args[0] === 'ps'
              ? 'abc123\trunning\t41000\n'
              : args[0] === 'info'
                ? '27.0.0\n'
                : '';
      if (stdout !== '') options?.onOutput?.(stdout, {} as never, { stream: 'stdout' } as never);
      return { ok: true, value: { exitCode: 0 } } as never;
    });
    const files: Record<string, string> = {
      '/home/ada/.po/agent/server/workspaces.json': JSON.stringify([
        { id: 'w1', root: '/code/app', sandbox: 'container' },
      ]),
      '/home/ada/.po/sandbox-tokens/w1': 'kept',
    };
    const fs = {
      readTextFile: async (file: string) =>
        file in files
          ? { ok: true, value: files[file] }
          : { ok: false, error: Object.assign(new Error('missing'), { code: 'not_found' }) },
      canonicalPath: async (file: string) => ({ ok: true, value: file }),
      fileInfo: async () => ({ ok: true, value: { kind: 'directory' } }),
      createDir: async () => ({ ok: true, value: undefined }),
    } as unknown as FileSystem;
    await context.bind(PO_FS_CONTRACT, fs);
    await context.bind(PO_SHELL_CONTRACT, { exec, cleanup: vi.fn() } as unknown as Shell);
    await bindHostCapabilities(context);
    await mount(context, host);
    const service = context.resolve(WORKSPACE_CONTAINERS_CONTRACT)!;
    await service.ready;
    expect(service.status('w1')).toMatchObject({ state: 'running', container: { adopted: true } });
    const stops = () => exec.mock.calls.filter(([command]) => command[1] === 'stop').map(([command]) => command);
    return { context, registry, stops, exec };
  }

  it('stops the running containers when the server runs the clean-stop hook', async () => {
    const { registry, stops } = await running();
    await registry.get('container')?.onCleanStop?.();
    expect(stops()).toEqual([['docker', 'stop', 'abc123']]);
  });

  it('reports availability and each workspace status, and tells listeners when they change', async () => {
    const { registry } = await running();
    const provider = registry.get('container')!;
    expect(provider.availability?.()).toEqual({ available: true });
    // The token stays inside the lifecycle: the provider answers the state only.
    expect(provider.status?.('w1')).toEqual({ state: 'running' });
    expect(provider.status?.('other')).toBeUndefined();
    const listener = vi.fn();
    const stop = provider.onStatusChange!(listener);
    await provider.stop?.('w1');
    expect(listener).toHaveBeenCalled();
    expect(provider.status?.('w1')).toBeUndefined();
    stop();
  });

  it('switches off when the engine cannot be reached: no container of ours can run, so the stop succeeds', async () => {
    const { registry, exec, stops } = await running();
    exec.mockImplementation(async () => ({ ok: true, value: { exitCode: 1 } }) as never);
    await expect(registry.get('container')?.stop?.('w1')).resolves.toBeUndefined();
    expect(stops()).toEqual([]);
    expect(registry.get('container')?.status?.('w1')).toBeUndefined();
  });

  it('answers the endpoint of a running container, and nothing for a workspace without one', async () => {
    const { registry } = await running();
    const endpoint = registry.get('container')?.endpoint;
    await expect(endpoint?.('w1')).resolves.toEqual({
      origin: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+$/u),
      token: expect.any(String),
    });
    await expect(endpoint?.('other')).resolves.toBeUndefined();
  });

  it('leaves them running when the host scope unloads without a clean stop (reload, restart, crash)', async () => {
    const { registry, stops } = await running();
    const hook = registry.get('container')?.onCleanStop;
    for (const scope of scopes.splice(0)) await scope.dispose();
    expect(stops()).toEqual([]);
    // A late hook after the lifecycle has gone stops nothing either.
    await hook?.();
    expect(stops()).toEqual([]);
  });

  it('awaits in-flight provide withdrawal on unmount before resolving teardown', async () => {
    const { context, host } = await fixture({ version: '1.2.3' });
    const fs = {
      readTextFile: async () => ({ ok: false, error: Object.assign(new Error('missing'), { code: 'not_found' }) }),
      canonicalPath: async (file: string) => ({ ok: true, value: file }),
      fileInfo: async () => ({ ok: true, value: { kind: 'directory' } }),
      createDir: async () => ({ ok: true, value: undefined }),
    } as unknown as FileSystem;
    const shell = {
      exec: vi.fn(async () => ({ ok: true, value: { exitCode: 1 } })),
      cleanup: vi.fn(),
    } as unknown as Shell;
    await context.bind(PO_FS_CONTRACT, fs);
    await context.bind(PO_SHELL_CONTRACT, shell);
    await bindHostCapabilities(context);
    let resolveRelease!: () => void;
    const release = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveRelease = resolve;
        }),
    );
    const originalService = context.service();
    const provideSpy = vi.spyOn(originalService, 'provide').mockResolvedValue(release);
    const scope = Effect.runSync(Scope.make());
    await Effect.runPromise(
      createSandboxProvidersRoot.pipe(
        Effect.provideService(Path.Path, path),
        Effect.provideService(PO_SERVER_HOST_CONTRACT, host),
        Effect.provideService(PO_SERVER_SCOPE_CONTRACT, originalService),
        Effect.provideService(Scope.Scope, scope),
        Effect.provideService(PoInvocation, { runExit: Effect.runPromiseExit }),
      ),
    );
    expect(provideSpy).toHaveBeenCalledWith(WORKSPACE_CONTAINERS_CONTRACT, expect.anything());
    let settled = false;
    const closing = Effect.runPromise(Scope.close(scope, Exit.void)).then(() => {
      settled = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(release).toHaveBeenCalledTimes(1);
    expect(settled).toBe(false);
    resolveRelease();
    await closing;
    expect(settled).toBe(true);
  });
});
