import { type FileSystem, type Shell } from '@agimon-ai/po-core/platform';
import { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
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
import { Effect, Exit, Path, Scope } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createSandboxProvidersRoot } from '../../../src/extensions/(backend)/_lib/sandboxProviders';
import { registerProcessProvider } from '../../../src/extensions/(backend)/_lib/systemProvider';
import { RUNTIME_REQUIRED, type SystemSandboxes } from '../../../src/services/systemSandbox';
import type { SystemSandboxOptions } from '../../../src/services/systemSandbox/type';
import { path } from '../../hostPath';

const scopes: PoServerScope[] = [];
afterEach(async () => {
  for (const scope of scopes.splice(0)) await scope.dispose();
});

const missing = { ok: false, error: Object.assign(new Error('missing'), { code: 'not_found' }) };

async function mounted() {
  const context = await PoServerScope.open('host');
  scopes.push(context);
  const registry = createWorkspaceSandboxRegistry();
  await context.bind(PO_WORKSPACE_SANDBOXES_CONTRACT, registry);
  const exec = vi.fn<Shell['exec']>(async () => ({ ok: true, value: { exitCode: 1 } }) as never);
  const fs = {
    readTextFile: async () => missing,
    canonicalPath: async (file: string) => ({ ok: true, value: file }),
    createDir: async () => ({ ok: true, value: undefined }),
    listDir: async () => missing,
  } as unknown as FileSystem;
  await context.bind(PO_FS_CONTRACT, fs);
  await context.bind(PO_SHELL_CONTRACT, { exec, cleanup: vi.fn() } as unknown as Shell);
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
  const onNotice = vi.fn();
  const host = {
    scope: 'host',
    context: {
      scope: 'host',
      homeDirectory: '/home/ada',
      environment: { PATH: '/usr/bin' },
      // A source checkout: no installed runtime, so neither native provider can run.
      distribution: { version: '1.2.3', catalogPackages: [] },
      onNotice,
    },
  } as unknown as PoServerHostService;
  const scope = Effect.runSync(Scope.make());
  await Effect.runPromise(
    createSandboxProvidersRoot.pipe(
      Effect.provideService(Path.Path, path),
      Effect.provideService(PO_SERVER_HOST_CONTRACT, host),
      Effect.provideService(PO_SERVER_SCOPE_CONTRACT, context.service()),
      Effect.provideService(Scope.Scope, scope),
      Effect.provideService(PoInvocation, { runExit: Effect.runPromiseExit }),
    ),
  );
  return { registry, onNotice, unmount: () => Effect.runPromise(Scope.close(scope, Exit.void)) };
}

describe.each([
  ['system', 'System', 10],
  ['unkernel', 'MicroVM (unkernel)', 20],
])('%s provider', (id, label, priority) => {
  it('registers by priority and reports why it cannot run without an installed runtime', async () => {
    const { registry } = await mounted();
    const provider = registry.get(id)!;
    expect(provider).toMatchObject({ id, label, priority });
    await expect.poll(() => provider.availability?.()).toEqual({ available: false, reason: RUNTIME_REQUIRED });
    expect(provider.status?.('w1')).toBeUndefined();
  });

  it('refuses a switch-on, answers no endpoint and stops cleanly while unavailable', async () => {
    const { registry } = await mounted();
    const provider = registry.get(id)!;
    await expect.poll(() => provider.availability?.()).toBeDefined();
    const listener = vi.fn();
    const stopListening = provider.onStatusChange!(listener);
    await expect(provider.start?.({ id: 'w1', root: '/code/app' })).rejects.toThrow(RUNTIME_REQUIRED);
    await expect(provider.endpoint?.('w1')).resolves.toBeUndefined();
    await expect(provider.sessionHome?.('w1')).resolves.toEqual(expect.stringContaining('/home/ada/.po/'));
    await expect(provider.stop?.('w1')).resolves.toBeUndefined();
    await expect(provider.onCleanStop?.()).resolves.toBeUndefined();
    stopListening();
  });

  it('says it is not running once the host install unloads, and unregisters', async () => {
    const { registry, unmount } = await mounted();
    const provider = registry.get(id)!;
    await expect.poll(() => provider.availability?.()).toBeDefined();
    await unmount();
    expect(registry.get(id)).toBeUndefined();
    expect(provider.availability?.()).toBeUndefined();
    await expect(provider.start?.({ id: 'w1', root: '/code/app' })).rejects.toThrow(
      `The ${label} sandbox is not running.`,
    );
    await expect(provider.sessionHome?.('w1')).rejects.toThrow('is not running');
  });
});

describe('system provider host capability DI', () => {
  it.each(['runtime', 'process', 'loader'] as const)(
    'fails closed when %s service is missing',
    async (missingCapability) => {
      const context = await PoServerScope.open('host');
      scopes.push(context);
      await context.bind(PO_WORKSPACE_SANDBOXES_CONTRACT, createWorkspaceSandboxRegistry());
      await context.bind(PO_FS_CONTRACT, { readTextFile: async () => missing } as unknown as FileSystem);
      await context.bind(PO_SHELL_CONTRACT, { exec: vi.fn(), cleanup: vi.fn() } as unknown as Shell);
      if (missingCapability !== 'runtime') await context.bind(PO_HOST_RUNTIME_CONTRACT, { kind: 'node' });
      if (missingCapability !== 'process') {
        await context.bind(PO_HOST_PROCESS_CONTRACT, { pid: 1234, cwd: () => '/home/ada', platform: 'darwin' });
      }
      if (missingCapability !== 'loader') {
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
      const host = {
        scope: 'host',
        context: {
          scope: 'host',
          homeDirectory: '/home/ada',
          environment: { PATH: '/usr/bin' },
          distribution: { version: '1.2.3', catalogPackages: [] },
          onNotice: vi.fn(),
        },
      } as unknown as PoServerHostService;
      const scope = Effect.runSync(Scope.make());
      try {
        await expect(
          Effect.runPromise(
            createSandboxProvidersRoot.pipe(
              Effect.provideService(Path.Path, path),
              Effect.provideService(PO_SERVER_HOST_CONTRACT, host),
              Effect.provideService(PO_SERVER_SCOPE_CONTRACT, context.service()),
              Effect.provideService(Scope.Scope, scope),
              Effect.provideService(PoInvocation, { runExit: Effect.runPromiseExit }),
            ),
          ),
        ).rejects.toThrow('The System sandbox requires host runtime, process, and module loader services.');
      } finally {
        await Effect.runPromise(Scope.close(scope, Exit.void));
      }
    },
  );

  it('fails closed when homeDirectory is missing', async () => {
    const context = await PoServerScope.open('host');
    scopes.push(context);
    await context.bind(PO_FS_CONTRACT, { readTextFile: async () => missing } as unknown as FileSystem);
    await context.bind(PO_SHELL_CONTRACT, { exec: vi.fn(), cleanup: vi.fn() } as unknown as Shell);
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
    const registry = createWorkspaceSandboxRegistry();
    expect(() =>
      registerProcessProvider(
        context.service(),
        {
          scope: 'host',
          environment: {},
          onNotice: vi.fn(),
        } as unknown as PoServerHostService['context'],
        (provider) => registry.register(provider),
        {
          id: 'custom',
          label: 'Custom',
          priority: 15,
          create: () => {
            throw new Error('unused');
          },
        },
        { runExit: Effect.runPromiseExit },
        path,
      ),
    ).toThrow('The Custom sandbox needs the configured server home.');
  });

  it('wires shellRunner, probe, token, file mode, notice, availability, and status through host services', async () => {
    const context = await PoServerScope.open('host');
    scopes.push(context);
    const shellError = new Error('shell failed');
    const exec = vi
      .fn<Shell['exec']>()
      .mockImplementationOnce(async (_argv, options) => {
        options?.onOutput?.('out-', {} as never, { stream: 'stdout' } as never);
        options?.onOutput?.('err-', {} as never, { stream: 'stderr' } as never);
        return { ok: true, value: { exitCode: 0 } } as never;
      })
      .mockResolvedValueOnce({ ok: false, error: shellError } as never);
    const setFileMode = vi.fn(async () => undefined);
    const onNotice = vi.fn();

    await context.bind(PO_FS_CONTRACT, { readTextFile: async () => missing } as unknown as FileSystem);
    await context.bind(PO_SHELL_CONTRACT, { exec, cleanup: vi.fn() } as unknown as Shell);
    await context.bind(PO_HOST_RUNTIME_CONTRACT, { kind: 'node' });
    await context.bind(PO_HOST_PROCESS_CONTRACT, {
      pid: 1234,
      cwd: () => '/home/ada',
      platform: 'darwin',
      setFileMode,
    });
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

    let capturedOptions: SystemSandboxOptions | undefined;
    let availabilityState: { state: 'checking' } | { state: 'available' } | { state: 'unavailable'; reason: string } = {
      state: 'checking',
    };
    let statusState: { state: 'running'; pid: number } | undefined = { state: 'running', pid: 42 };
    const dispose = vi.fn();

    const registry = createWorkspaceSandboxRegistry();
    const stop = registerProcessProvider(
      context.service(),
      {
        scope: 'host',
        homeDirectory: '/home/ada',
        environment: { PATH: '/usr/bin', UNDEF: undefined },
        onNotice,
      } as unknown as PoServerHostService['context'],
      (provider) => registry.register(provider),
      {
        id: 'custom',
        label: 'Custom',
        priority: 15,
        create: (options) => {
          capturedOptions = options;
          return {
            availability: () => availabilityState,
            status: () => statusState,
            onChange: () => () => undefined,
            start: async () => undefined,
            stop: async () => undefined,
            stopAll: async () => undefined,
            sessionHome: () => '/home/ada/.po/w1',
            endpoint: async () => undefined,
            dispose,
          } as unknown as SystemSandboxes;
        },
      },
      { runExit: async () => Exit.succeed(204) as never },
      path,
    );

    const provider = registry.get('custom')!;
    expect(provider.availability?.()).toBeUndefined();
    availabilityState = { state: 'available' };
    expect(provider.availability?.()).toEqual({ available: true });
    expect(provider.status?.('w1')).toEqual({ state: 'running' });
    statusState = undefined;
    expect(provider.status?.('w1')).toBeUndefined();

    expect(capturedOptions).toBeDefined();
    const controller = new AbortController();
    await expect(capturedOptions!.run(['echo', 'hi'], controller.signal)).resolves.toEqual({
      exitCode: 0,
      stdout: 'out-',
      stderr: 'err-',
    });
    await expect(capturedOptions!.run(['echo', 'fail'])).rejects.toBe(shellError);

    expect(capturedOptions!.createToken()).toMatch(/^[0-9a-f]{64}$/);
    expect(() => capturedOptions!.allocatePort()).toThrow('Host network service is not available on this runtime.');
    await expect(capturedOptions!.setMode('/tmp/token', 0o600)).resolves.toBeUndefined();
    expect(setFileMode).toHaveBeenCalledWith('/tmp/token', 0o600);
    capturedOptions!.onNotice('hello');
    expect(onNotice).toHaveBeenCalledWith('hello');

    await expect(capturedOptions!.probe(1234, '/health')).resolves.toBe(204);
    await expect(capturedOptions!.probe(1234, '/health', 'tok', controller.signal)).resolves.toBe(204);

    stop();
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it('rejects setMode when hostProcess.setFileMode is unavailable', async () => {
    const context = await PoServerScope.open('host');
    scopes.push(context);
    await context.bind(PO_FS_CONTRACT, { readTextFile: async () => missing } as unknown as FileSystem);
    await context.bind(PO_SHELL_CONTRACT, { exec: vi.fn(), cleanup: vi.fn() } as unknown as Shell);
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

    let capturedOptions: SystemSandboxOptions | undefined;
    const registry = createWorkspaceSandboxRegistry();
    const stop = registerProcessProvider(
      context.service(),
      {
        scope: 'host',
        homeDirectory: '/home/ada',
        environment: {},
        onNotice: vi.fn(),
      } as unknown as PoServerHostService['context'],
      (provider) => registry.register(provider),
      {
        id: 'custom',
        label: 'Custom',
        priority: 15,
        create: (options) => {
          capturedOptions = options;
          return {
            availability: () => ({ state: 'available' }),
            status: () => undefined,
            onChange: () => () => undefined,
            start: async () => undefined,
            stop: async () => undefined,
            stopAll: async () => undefined,
            sessionHome: () => '/home/ada/.po/w1',
            endpoint: async () => undefined,
            dispose: vi.fn(),
          } as unknown as SystemSandboxes;
        },
      },
      { runExit: async () => Exit.fail({ _tag: 'ProbeFailed' }) as never },
      path,
    );

    await expect(capturedOptions!.setMode('/tmp/token', 0o600)).rejects.toThrow(
      'Host process file mode service is not available on this runtime.',
    );
    await expect(capturedOptions!.probe(1234, '/health')).resolves.toBeUndefined();
    stop();
  });
});
