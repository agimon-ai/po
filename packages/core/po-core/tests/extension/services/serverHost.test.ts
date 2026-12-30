import { Effect } from 'effect';
import { Type } from 'typebox';
import { describe, expect, it, vi } from 'vitest';

import { PoServerManifestError } from '../../../src/dataTypes/serverPluginErrors';
import { defineRoot } from '../../../src/extensions/effectExtensionFile';
import { defineEffectServerPlugin } from '../../../src/extensions/effectServerPlugin';
import type { PoHubChannelHost } from '../../../src/schemas/hubChannel';
import type { PoApi, PoApiContext } from '../../../src/schemas/packageApi';
import { createPoPluginRegistry, definePoPluginMethod } from '../../../src/schemas/pluginProtocol';
import { declaredServerPackagesOf, orderServerPackages } from '../../../src/schemas/serverPlugin';
import { createPoServerHost } from '../../../src/services/serverHost';

function contextWith(onNotice: (message: string) => void): PoApiContext {
  return { scope: 'session', sessionId: 'session-1', cwd: '/repo', onNotice };
}

function apiNamed(basePath: string, close = vi.fn()): PoApi {
  return {
    basePath,
    start: () => ({ fetch: () => new Response(basePath), close }),
  };
}

function channelHost(): PoHubChannelHost {
  return {
    sessions: () => [],
    directEvents: {
      publish: () => undefined,
      subscribe: () => () => undefined,
      close: () => undefined,
    },
    publish: () => undefined,
    requestSessionApi: async () => new Response(null, { status: 204 }),
    onNotice: () => undefined,
  };
}
describe('createPoServerHost', () => {
  it('binds direct handler retirement and closes once across host and registration disposal', async () => {
    const host = createPoServerHost({ scope: 'session', context: contextWith(vi.fn()) });
    class Handler {
      readonly retiring = vi.fn();
      readonly close = vi.fn();
      fetch() {
        return new Response(null);
      }
      async retire(options: { reason: string; deadlineAtMs: number }) {
        this.retiring(options);
      }
    }
    const handler = new Handler();
    const registration = host.registerApi({ basePath: 'direct', start: () => handler });
    const retire = host.handlerFor('direct')!.retire!;
    const options = { reason: 'reload', deadlineAtMs: 123 };
    await retire(options);
    expect(handler.retiring).toHaveBeenCalledExactlyOnceWith(options);
    host.dispose();
    registration.dispose();
    expect(handler.close).toHaveBeenCalledTimes(1);
  });

  it('mounts typed methods only at its own scope and releases them with the host', async () => {
    const registry = createPoPluginRegistry();
    const host = createPoServerHost({
      scope: 'workspace',
      context: { scope: 'workspace', workspaceId: 'work-1', workspaceRoot: '/repo', onNotice: vi.fn() },
      pluginRegistry: registry,
    });
    const method = definePoPluginMethod({
      service: 'example',
      method: 'read',
      scope: 'workspace',
      direction: 'client-to-server',
      input: Type.Object({ id: Type.String() }),
      output: Type.Object({ name: Type.String() }),
    });
    expect(host.registerMethod(method, ({ id }) => ({ name: id })).mounted).toBe(true);
    await expect(
      registry.invoke(
        {
          mount: { scope: 'workspace', workspaceId: 'work-1' },
          service: 'example',
          method: 'read',
          input: { id: 'a' },
        },
        'client-to-server',
      ),
    ).resolves.toEqual({ name: 'a' });
    host.dispose();
    await expect(
      registry.invoke(
        {
          mount: { scope: 'workspace', workspaceId: 'work-1' },
          service: 'example',
          method: 'read',
          input: { id: 'a' },
        },
        'client-to-server',
      ),
    ).rejects.toMatchObject({ code: 'METHOD_NOT_FOUND' });
  });
  it('mounts an api and hands its handler to the router', async () => {
    const host = createPoServerHost({ scope: 'session', context: contextWith(vi.fn()) });

    expect(host.registerApi(apiNamed('runner')).mounted).toBe(true);

    expect(host.mounted()).toEqual(['runner']);
    const response = await host.handlerFor('runner')?.fetch(new Request('http://host/log'));
    expect(await response?.text()).toBe('runner');
  });

  it('accepts public routes only at global scope and never starts a refused api', () => {
    const publicRoutes = { paths: ['/extension'], authenticate: () => true };
    const global = createPoServerHost({ scope: 'host', context: { scope: 'host', onNotice: vi.fn() } });
    expect(global.registerApi({ ...apiNamed('browse'), publicRoutes }).mounted).toBe(true);
    expect(global.publicRoutesFor('browse')).toBe(publicRoutes);
    expect(global.publicRoutesFor('missing')).toBeUndefined();

    for (const scope of ['workspace', 'session'] as const) {
      const onNotice = vi.fn();
      const start = vi.fn();
      const host = createPoServerHost({
        scope,
        context: { scope, workspaceId: 'work-1', sessionId: 'session-1', onNotice },
      });
      expect(host.registerApi({ basePath: 'browse', publicRoutes, start }).mounted).toBe(false);
      expect(start).not.toHaveBeenCalled();
      expect(host.mounted()).toEqual([]);
      expect(onNotice).toHaveBeenCalledWith(
        "package API 'browse' is skipped: public routes are accepted at host scope only.",
      );
    }
    const onNotice = vi.fn();
    const relative = createPoServerHost({ scope: 'host', context: { scope: 'host', onNotice } });
    expect(
      relative.registerApi({ ...apiNamed('browse'), publicRoutes: { ...publicRoutes, paths: ['extension'] } }).mounted,
    ).toBe(false);
    expect(onNotice).toHaveBeenCalledWith(expect.stringContaining("must start with '/'"));
  });

  it('reports the mount table on every change', () => {
    const onChange = vi.fn();
    const host = createPoServerHost({ scope: 'session', context: contextWith(vi.fn()), onChange });

    const registration = host.registerApi(apiNamed('runner'));
    registration.dispose();

    expect(onChange.mock.calls).toEqual([[['runner']], [[]]]);
  });

  it('refuses a base path another package already claims', () => {
    const notices: string[] = [];
    const host = createPoServerHost({ scope: 'session', context: contextWith((m) => notices.push(m)) });

    host.registerApi(apiNamed('runner'));
    expect(host.registerApi(apiNamed('runner')).mounted).toBe(false);

    expect(host.mounted()).toEqual(['runner']);
    expect(notices).toEqual(["package API 'runner' is skipped: another package already claims it."]);
  });

  it('skips an api whose start throws and keeps the rest mounted', () => {
    const notices: string[] = [];
    const host = createPoServerHost({ scope: 'session', context: contextWith((m) => notices.push(m)) });

    expect(
      host.registerApi({
        basePath: 'broken',
        start: () => {
          throw new Error('no socket');
        },
      }).mounted,
    ).toBe(false);
    expect(host.registerApi(apiNamed('runner')).mounted).toBe(true);

    expect(host.mounted()).toEqual(['runner']);
    expect(notices[0]).toContain("package API 'broken' did not start");
  });

  it('closes a handler once, however often the registration is disposed', () => {
    const close = vi.fn();
    const host = createPoServerHost({ scope: 'session', context: contextWith(vi.fn()) });

    const registration = host.registerApi(apiNamed('runner', close));
    registration.dispose();
    registration.dispose();

    expect(close).toHaveBeenCalledTimes(1);
    expect(host.handlerFor('runner')).toBeUndefined();
  });

  it('closes every handler on dispose and refuses later registrations', () => {
    const first = vi.fn();
    const second = vi.fn();
    const notices: string[] = [];
    const host = createPoServerHost({ scope: 'session', context: contextWith((m) => notices.push(m)) });
    host.registerApi(apiNamed('runner', first));
    host.registerApi(apiNamed('voice-media', second));

    host.dispose();
    host.dispose();
    host.registerApi(apiNamed('git'));

    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
    expect(host.mounted()).toEqual([]);
    expect(notices).toEqual(["package API 'git' is skipped: the server host is already disposed."]);
  });

  it('reports a handler that does not close cleanly rather than throwing', () => {
    const notices: string[] = [];
    const host = createPoServerHost({ scope: 'session', context: contextWith((m) => notices.push(m)) });
    host.registerApi(
      apiNamed(
        'runner',
        vi.fn(() => {
          throw new Error('busy');
        }),
      ),
    );

    expect(() => host.dispose()).not.toThrow();
    expect(notices[0]).toContain("package API 'runner' did not close cleanly");
  });

  it('owns channel sources and rejects duplicate frame types', () => {
    const notices: string[] = [];
    const close = vi.fn();
    const host = createPoServerHost({
      scope: 'host',
      context: { scope: 'host', cwd: '/repo', onNotice: (message) => notices.push(message) },
      channelHost: channelHost(),
    });
    const channel = { frameType: 'tasks', start: () => ({ payloadFor: () => undefined, close }) };

    expect(host.registerChannel(channel).mounted).toBe(true);
    expect(host.registerChannel(channel).mounted).toBe(false);
    expect(host.mountedChannels()).toEqual(['tasks']);

    host.dispose();
    expect(close).toHaveBeenCalledOnce();
    expect(notices).toEqual(["hub channel 'tasks' is skipped: another package already claims it."]);
  });
});
describe('declaredServerPackagesOf', () => {
  const manifest = (poServer: unknown): Record<string, unknown> => ({ name: '@scope/pkg', poServer });

  it('returns nothing when a package declares no server entry', () => {
    expect(declaredServerPackagesOf('/pkg', { name: '@scope/pkg' })).toEqual([]);
  });

  it('requires explicit mount ownership', () => {
    expect(() =>
      declaredServerPackagesOf('/pkg', manifest({ entry: './src/extensions/server.ts', dist: './dist/server.mjs' })),
    ).toThrow('scopes must be declared explicitly');
  });

  it('keeps a declared scope list and drops repeats', () => {
    const [declared] = declaredServerPackagesOf(
      '/pkg',
      manifest({ entry: './src/e.ts', dist: './dist/e.mjs', scopes: ['workspace', 'workspace'] }),
    );
    expect(declared?.scopes).toEqual(['workspace']);
  });

  it('falls back to the directory when the manifest has no name', () => {
    const [declared] = declaredServerPackagesOf('/pkg', {
      poServer: { entry: './src/e.ts', dist: './dist/e.mjs', scopes: ['session'] },
    });
    expect(declared?.packageName).toBe('/pkg');
  });

  it.each([
    ['a non-object block', 'nope', 'the block must be an object'],
    ['a missing entry', { dist: './dist/e.mjs' }, 'entry must be a package-relative'],
    [
      'an escaping entry',
      { entry: './../e.ts', dist: './dist/e.mjs' },
      "entry must be a package-relative ./path with no '..'",
    ],
    ['a missing dist', { entry: './src/e.ts' }, 'dist is required'],
    ['a bare dist', { entry: './src/e.ts', dist: 'dist/e.mjs' }, 'dist must be a package-relative'],
    ['an empty scope list', { entry: './src/e.ts', dist: './dist/e.mjs', scopes: [] }, 'scopes must name'],
    ['an unknown scope', { entry: './src/e.ts', dist: './dist/e.mjs', scopes: ['tui'] }, "Unknown scope 'tui'"],
  ])('rejects %s', (_name, block, message) => {
    expect(() => declaredServerPackagesOf('/pkg', manifest(block))).toThrow(PoServerManifestError);
    expect(() => declaredServerPackagesOf('/pkg', manifest(block))).toThrow(message as string);
  });
});

describe('orderServerPackages', () => {
  const declared = (packageName: string, packageDir: string): ReturnType<typeof declaredServerPackagesOf>[number] => ({
    packageName,
    packageDir,
    entry: './src/e.ts',
    dist: './dist/e.mjs',
    scopes: ['session'],
  });

  it('orders by package name', () => {
    const ordered = orderServerPackages([declared('@scope/b', '/b'), declared('@scope/a', '/a')]);
    expect(ordered.map((entry) => entry.packageName)).toEqual(['@scope/a', '@scope/b']);
  });

  it('keeps the first directory claiming a package name', () => {
    const notices: string[] = [];
    const ordered = orderServerPackages([declared('@scope/a', '/second'), declared('@scope/a', '/first')], (m) =>
      notices.push(m),
    );

    expect(ordered.map((entry) => entry.packageDir)).toEqual(['/first']);
    expect(notices).toEqual(["server package '@scope/a' from /second is skipped: /first already claims it."]);
  });
});
describe('pure provider metadata extraction', () => {
  it('extracts function metadata without invoking root mounting', () => {
    const mount = vi.fn();
    const metadata = vi.fn(() => [{ name: 'test', baseUrl: 'http://broker' }]);
    const root = defineRoot(Effect.sync(mount), { providerOverrides: metadata });
    const plugin = defineEffectServerPlugin({ name: 'providers', session: { roots: [root], contributions: {} } });
    const environment = { BROKER: 'session' };
    expect(plugin.providerOverrides?.({ environment })).toEqual([{ name: 'test', baseUrl: 'http://broker' }]);
    expect(metadata).toHaveBeenCalledExactlyOnceWith({ environment });
    expect(mount).not.toHaveBeenCalled();
  });
});
