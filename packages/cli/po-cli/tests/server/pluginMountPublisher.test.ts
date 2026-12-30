import type { PoApiMount, PoApiScope } from '@agimon-ai/po-core/packageApi';
import type { PoClientPluginInventory } from '@agimon-ai/po-core/serverPlugin';
import { describe, expect, it, vi } from 'vitest';

import type { GlobalNativeBuildRecord } from '../../src/builders/native';
import {
  createPluginMountPublisher,
  REMOTE_COMPOSITION_ID,
  type PluginMountCompositions,
  type PluginMountTarget,
} from '../../src/builders/server/pluginMountPublisher';
import type { GlobalWebBuildRecord } from '../../src/builders/web';

type TestComposition = { readonly scope: PoApiScope; readonly ids: readonly string[] };

function makeWebBuild(): GlobalWebBuildRecord {
  return {
    plugins: [
      {
        pluginId: 'alpha',
        slot: 'slot-alpha-ws',
        packageDir: '/ws/alpha',
        isHost: false,
        brain: { packageName: '@agimon-ai/po-alpha', metadata: { version: 1, slots: [], fills: [], diagnostics: [] } },
      },
      {
        pluginId: 'alpha',
        slot: 'slot-alpha-host',
        packageDir: '/host/alpha',
        isHost: true,
        brain: { packageName: '@agimon-ai/po-alpha', metadata: { version: 1, slots: [], fills: [], diagnostics: [] } },
      },
      {
        pluginId: 'beta',
        slot: 'slot-beta',
        packageDir: '/ws/beta',
        isHost: false,
        brain: { packageName: 'my-personal-plugin', metadata: { version: 1, slots: [], fills: [], diagnostics: [] } },
      },
      {
        pluginId: 'bad',
        slot: 'slot-bad',
        packageDir: '/ws/bad',
        isHost: false,
        brain: { packageName: '../invalid', metadata: { version: 1, slots: [], fills: [], diagnostics: [] } },
      },
    ],
  } as unknown as GlobalWebBuildRecord;
}

function makeNativeBuild(): GlobalNativeBuildRecord {
  return {
    key: 'native',
    pluginsDirectory: '/build/native/plugins',
    pluginEntries: { 'native-a.host': 'a-host.js', 'native-a.ws': 'a-ws.js', 'native-h.host': 'h.js' },
    plugins: [
      { pluginId: 'native-a', slot: 'native-a.host', packageDir: '/host/native-a', isHost: false },
      { pluginId: 'native-a', slot: 'native-a.ws', packageDir: '/ws/native-a', isHost: false },
      { pluginId: 'native-h', slot: 'native-h.host', packageDir: '/host/native-h', isHost: false },
    ],
  };
}

function setup(overrides?: {
  webBuild?: GlobalWebBuildRecord | undefined;
  nativeBuild?: GlobalNativeBuildRecord | undefined;
  hostPackageRoots?: readonly string[];
  shippedPackages?: ReadonlySet<string> | undefined;
}) {
  const inventories = new Map<string, PoClientPluginInventory>();
  const clientInventoryFor = (mount: PoApiMount): PoClientPluginInventory => {
    const key =
      mount.scope === 'host'
        ? 'host'
        : mount.scope === 'workspace'
          ? `workspace:${mount.workspaceId}`
          : `session:${mount.sessionId}`;
    let inventory = inventories.get(key);
    if (!inventory) inventories.set(key, (inventory = { available: false, packages: [] }));
    return inventory;
  };
  const webStore = new Map<string, string>();
  const nativeStore = new Map<string, string>();
  const store = (served: Map<string, string>, mount: PluginMountTarget, ids: readonly string[]) => {
    const key = JSON.stringify(mount);
    const changed = served.get(key) !== JSON.stringify(ids);
    served.set(key, JSON.stringify(ids));
    return { composition: { scope: mount, ids } as unknown as TestComposition, changed };
  };

  const compositions: PluginMountCompositions<TestComposition, TestComposition, string[], string[]> = {
    publish: vi.fn((mount, _build, _channels, slots) => store(webStore, mount, slots)),
    publishNative: vi.fn((mount, _build, _channels, pluginIds) => store(nativeStore, mount, pluginIds)),
  };

  const packageRoots = vi.fn((root: string, _preset?: string, extraLayers?: readonly string[]) => {
    if (root === '/host-root') return ['/host/alpha', '/host/native-a', '/host/native-h'];
    if (extraLayers?.length) return ['/ws/beta', '/ws/bad'];
    return ['/ws/alpha', '/ws/beta', '/ws/native-a'];
  });

  const reportPublishes = vi.fn();
  const announce = vi.fn();
  const publisher = createPluginMountPublisher({
    packageRoots,
    getHostPackageRoots: () => overrides?.hostPackageRoots ?? [],
    getWebBuild: () => overrides?.webBuild,
    getNativeBuild: () => overrides?.nativeBuild,
    getCompositions: () => compositions,
    getChannelTypes: () => ['events'],
    getHostLocales: () => ['en'],
    clientInventoryFor,
    shippedPackages: overrides?.shippedPackages ?? new Set(['@agimon-ai/po-alpha']),
    globalRoot: '/host-root',
    reportPublishes,
    announce,
  });

  return { publisher, compositions, packageRoots, inventories, reportPublishes, announce };
}

describe('createPluginMountPublisher', () => {
  it('appends hostPackageRoots only for host scope and forwards extraLayers for non-host scopes', () => {
    const { publisher, packageRoots } = setup({ hostPackageRoots: ['/extra/host'] });
    expect(publisher.mountPackageRoots({ scope: 'host' }, '/host-root', 'default', ['layer'])).toEqual([
      '/host/alpha',
      '/host/native-a',
      '/host/native-h',
      '/extra/host',
    ]);
    expect(packageRoots).toHaveBeenLastCalledWith('/host-root', 'default');

    expect(publisher.mountPackageRoots({ scope: 'workspace' }, '/ws-root', 'ws-preset', ['extra-layer'])).toEqual([
      '/ws/beta',
      '/ws/bad',
    ]);
    expect(packageRoots).toHaveBeenLastCalledWith('/ws-root', 'ws-preset', ['extra-layer']);
  });

  it('publishes web mount, forwards hostLocales only for host, and classifies client inventory origins', () => {
    const { publisher, compositions, inventories } = setup({ webBuild: makeWebBuild() });

    expect(publisher.publishWebMount({ scope: 'host' }, '/host-root')).toEqual({
      composition: { scope: { scope: 'host' }, ids: ['slot-alpha-host'] },
      changed: true,
    });
    expect(compositions.publish).toHaveBeenLastCalledWith(
      { scope: 'host' },
      expect.anything(),
      ['events'],
      ['slot-alpha-host'],
      ['en'],
    );
    expect(inventories.get('host')).toEqual({
      available: true,
      packages: [
        {
          owner: { kind: 'package', packageName: '@agimon-ai/po-alpha', origin: 'po' },
          web: { version: 1, slots: [], fills: [], diagnostics: [] },
        },
      ],
    });

    publisher.publishWebMount({ scope: 'workspace', workspaceId: 'ws-1' }, '/ws-root', undefined, ['extra']);
    expect(compositions.publish).toHaveBeenLastCalledWith(
      { scope: 'workspace', workspaceId: 'ws-1' },
      expect.anything(),
      ['events'],
      ['slot-alpha-host', 'slot-beta', 'slot-bad'],
      undefined,
    );
    expect(inventories.get('workspace:ws-1')).toEqual({
      available: true,
      packages: [
        {
          owner: { kind: 'package', packageName: '@agimon-ai/po-alpha', origin: 'po' },
          web: { version: 1, slots: [], fills: [], diagnostics: [] },
        },
        {
          owner: { kind: 'package', packageName: 'my-personal-plugin', origin: 'personal' },
          web: { version: 1, slots: [], fills: [], diagnostics: [] },
        },
        {
          owner: { kind: 'unknown', packageName: null, origin: 'unknown' },
          web: null,
        },
      ],
    });
  });

  it("publishes each mount's own copy of a native plugin by plugin id", () => {
    const { publisher, compositions } = setup({ nativeBuild: makeNativeBuild() });
    const published = () => {
      const [, build, , pluginIds] = vi.mocked(compositions.publishNative).mock.lastCall!;
      return { entries: build.pluginEntries, pluginIds };
    };
    publisher.publishNativeMount({ scope: 'host' }, '/host-root');
    expect(published()).toEqual({
      entries: { 'native-a': 'a-host.js', 'native-h': 'h.js' },
      pluginIds: ['native-a', 'native-h'],
    });
    publisher.publishNativeMount({ scope: 'workspace', workspaceId: 'ws-1' }, '/ws-root');
    expect(published()).toEqual({ entries: { 'native-a': 'a-ws.js' }, pluginIds: ['native-a'] });
  });

  it('returns undefined when web or native build is missing', () => {
    const { publisher } = setup({ webBuild: undefined, nativeBuild: undefined });
    expect(publisher.publishWebMount({ scope: 'host' }, '/host-root')).toBeUndefined();
    expect(publisher.publishNativeMount({ scope: 'host' }, '/host-root')).toBeUndefined();
    expect(publisher.publishRemoteCompositions(['alpha'])).toBeUndefined();
  });

  it('reports a pass once, returning only the mounts whose web or native composition changed', () => {
    const { publisher, reportPublishes, announce } = setup({
      webBuild: makeWebBuild(),
      nativeBuild: makeNativeBuild(),
    });
    const host = { root: '/host-root', mount: { scope: 'host' } } as const;
    const workspace = { root: '/ws-root', mount: { scope: 'workspace', workspaceId: 'ws-1' } } as const;

    expect(publisher.publishSharedMounts('refresh', [host])).toEqual([host.mount]);
    expect(publisher.publishSharedMounts('refresh', [host, workspace])).toEqual([workspace.mount]);
    expect(publisher.publishSharedMounts('admission', [workspace])).toEqual([]);
    // The pass that changed nothing announces nothing.
    expect(announce.mock.calls).toEqual([[[host.mount]], [[workspace.mount]]]);
    expect(reportPublishes.mock.calls).toEqual([
      [{ trigger: 'refresh', mount_count: 1, published_count: 1, noop_count: 0, failed_count: 0 }],
      [{ trigger: 'refresh', mount_count: 2, published_count: 1, noop_count: 1, failed_count: 0 }],
      [{ trigger: 'admission', mount_count: 1, published_count: 0, noop_count: 1, failed_count: 0 }],
    ]);
  });

  it('keeps the plugin inventory populated when a pass changes nothing', () => {
    const { publisher, inventories, announce } = setup({ webBuild: makeWebBuild(), nativeBuild: makeNativeBuild() });
    const target = { root: '/ws-root', mount: { scope: 'workspace', workspaceId: 'ws-1' } } as const;
    publisher.publishSharedMounts('refresh', [target]);
    const populated = structuredClone(inventories.get('workspace:ws-1'));
    expect(populated).toMatchObject({ available: true, packages: [{ owner: { origin: 'po' } }, {}] });
    // A fresh inventory object, as after the host drops the old one, is filled again.
    inventories.clear();
    announce.mockClear();
    expect(publisher.publishSharedMounts('refresh', [target])).toEqual([]);
    expect(announce).not.toHaveBeenCalled();
    expect(inventories.get('workspace:ws-1')).toEqual(populated);
  });

  it('reports and announces the mounts published before one throws and still stops the pass', () => {
    const { publisher, compositions, reportPublishes, announce } = setup({ webBuild: makeWebBuild() });
    const failure = new Error('mount failed');
    const mount = (workspaceId: string) => ({ root: '/ws-root', mount: { scope: 'workspace', workspaceId } }) as const;
    vi.mocked(compositions.publish)
      .mockImplementationOnce(vi.mocked(compositions.publish).getMockImplementation()!)
      .mockImplementationOnce(() => {
        throw failure;
      });

    expect(() => publisher.publishSharedMounts('refresh', [mount('a'), mount('b'), mount('c')])).toThrow(failure);
    expect(compositions.publish).toHaveBeenCalledTimes(2);
    expect(announce.mock.calls).toEqual([[[mount('a').mount]]]);
    expect(reportPublishes.mock.calls).toEqual([
      [{ trigger: 'refresh', mount_count: 3, published_count: 1, noop_count: 0, failed_count: 1 }],
    ]);
  });

  it('announces a mount whose web half throws after its native half published', () => {
    const { publisher, compositions, reportPublishes, announce } = setup({
      webBuild: makeWebBuild(),
      nativeBuild: makeNativeBuild(),
    });
    const target = { root: '/ws-root', mount: { scope: 'workspace', workspaceId: 'ws-1' } } as const;
    vi.mocked(compositions.publish).mockImplementationOnce(() => {
      throw new Error('web failed');
    });

    expect(() => publisher.publishSharedMounts('admission', [target])).toThrow('web failed');
    expect(announce.mock.calls).toEqual([[[target.mount]]]);
    // The mount is counted once, as the one the pass stopped on.
    expect(reportPublishes.mock.calls).toEqual([
      [{ trigger: 'admission', mount_count: 1, published_count: 0, noop_count: 0, failed_count: 1 }],
    ]);
    // The retry announces the web half.
    expect(publisher.publishSharedMounts('refresh', [target])).toEqual([target.mount]);
  });

  it('stays behind after a pass throws until a whole refresh completes', () => {
    const { publisher, compositions } = setup({ webBuild: makeWebBuild() });
    const target = { root: '/ws-root', mount: { scope: 'workspace', workspaceId: 'ws-1' } } as const;
    expect(publisher.isBehind()).toBe(false);
    vi.mocked(compositions.publish).mockImplementationOnce(() => {
      throw new Error('mount failed');
    });
    expect(() => publisher.publishSharedMounts('refresh', [target])).toThrow('mount failed');
    expect(publisher.isBehind()).toBe(true);
    // One mount says nothing about the others.
    publisher.publishSharedMounts('admission', [target]);
    expect(publisher.isBehind()).toBe(true);
    publisher.publishSharedMounts('refresh', [target]);
    expect(publisher.isBehind()).toBe(false);
  });

  it('publishes remote compositions preferring host copies under REMOTE_COMPOSITION_ID', () => {
    const { publisher } = setup({ webBuild: makeWebBuild() });
    const remote = publisher.publishRemoteCompositions(['alpha', 'beta']);
    expect(remote).toEqual({
      workspace: {
        scope: {
          scope: 'workspace',
          workspaceId: REMOTE_COMPOSITION_ID,
        },
        ids: ['slot-alpha-host', 'slot-beta'],
      },
      session: {
        scope: {
          scope: 'session',
          sessionId: REMOTE_COMPOSITION_ID,
        },
        ids: ['slot-alpha-host', 'slot-beta'],
      },
    });
  });
});
