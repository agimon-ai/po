import type { WebPluginMount, WebPluginRuntime } from '@agimon-ai/po-core/web';
import { beforeEach, expect, it, vi } from 'vitest';

const clearCached = vi.hoisted(() => vi.fn());
vi.mock('../src/services/requestCache', () => ({ clearCached }));
const registry = vi.hoisted(() => ({
  installHostWebPlugins: vi.fn(),
  installWorkspaceWebPlugins: vi.fn(),
  installSessionWebPlugins: vi.fn(),
  removeWorkspaceWebPlugins: vi.fn(),
  removeSessionWebPlugins: vi.fn(),
  bindSessionWebWorkspace: vi.fn(),
  startPluginDefinitions: vi.fn(() => vi.fn()),
  dispatchChannelFrame: vi.fn(),
}));
const hostRegistries = vi.hoisted(() => new Map<string, typeof registry>());
vi.mock('@agimon-ai/po-web-dashboard/core', () => ({
  configureOfflineOutboxStorage: async () => undefined,
  purgeOutboxForAuthority: async () => undefined,
  ...registry,
  pluginsAtScope: (plugins: unknown[]) => plugins,
  webPluginRegistryForHost: (hostId: string) => hostRegistries.get(hostId) ?? registry,
}));
import type { BundleCache } from '../src/services/bundleCache';
import { bindNativeLogSend, flushNativeLogs } from '../src/services/logExport';
import { createPluginRuntime } from '../src/services/pluginRuntime';

beforeEach(() => {
  vi.clearAllMocks();
  hostRegistries.clear();
});
const descriptor = { id: 'bundle', revision: 1, pluginEntries: [['alpha', '/a.js']] as const };
const source = 'exports.nativePlugin={id:"alpha"}';
function setup(load: (...args: never[]) => Promise<{ source: string }> = vi.fn(async () => ({ source }))) {
  return createPluginRuntime({
    cache: { load } as unknown as BundleCache,
    hostModules: {},
    runtime: {} as WebPluginRuntime,
    fetchComposition: vi.fn(),
  });
}

it('clears registry ownership on unmount and stop, including global host data', async () => {
  const runtime = setup();
  const mounts: WebPluginMount[] = [
    { scope: 'host' },
    { scope: 'workspace', workspaceId: 'w' },
    { scope: 'session', workspaceId: 'w', sessionId: 's' },
  ];
  for (const mount of mounts) await runtime.mount(mount, descriptor);
  runtime.unmount(mounts[2]!);
  expect(registry.removeSessionWebPlugins).toHaveBeenCalledWith('s');
  runtime.stop();
  expect(registry.removeWorkspaceWebPlugins).toHaveBeenCalledWith('w');
  expect(registry.installHostWebPlugins).toHaveBeenLastCalledWith([]);
  expect(runtime.mounted(mounts[0]!, descriptor)).toBe(false);
});

it('does not publish definitions when start fails', async () => {
  registry.startPluginDefinitions.mockImplementationOnce(() => {
    throw new Error('start failed');
  });
  const runtime = setup();
  await expect(runtime.mount({ scope: 'workspace', workspaceId: 'w' }, descriptor)).rejects.toThrow('start failed');
  expect(registry.installWorkspaceWebPlugins).not.toHaveBeenCalled();
});

it('does not install a pending load after unmount', async () => {
  let resolve!: (value: { source: string }) => void;
  const runtime = setup(
    vi.fn(
      () =>
        new Promise<{ source: string }>((done) => {
          resolve = done;
        }),
    ),
  );
  const mount = { scope: 'host' } as const;
  const pending = runtime.mount(mount, descriptor);
  runtime.unmount(mount);
  resolve({ source });
  await pending;
  expect(registry.installHostWebPlugins).not.toHaveBeenCalled();
});

it('clears every mount even when a disposer fails', async () => {
  registry.startPluginDefinitions.mockImplementationOnce(() =>
    vi.fn(() => {
      throw new Error('stop failed');
    }),
  );
  const runtime = setup();
  await runtime.mount({ scope: 'host' }, descriptor);
  await runtime.mount({ scope: 'workspace', workspaceId: 'w' }, descriptor);
  expect(() => runtime.stop()).toThrow('Native plugin mounts failed to stop');
  expect(registry.installHostWebPlugins).toHaveBeenLastCalledWith([]);
  expect(registry.removeWorkspaceWebPlugins).toHaveBeenCalledWith('w');
});

it('coalesces concurrent identical owner loads but keeps owners and superseded descriptors independent', async () => {
  const replies: Array<(bundle: { source: string }) => void> = [];
  const load = vi.fn(() => new Promise<{ source: string }>((resolve) => replies.push(resolve)));
  const runtime = setup(load);
  const mount = { scope: 'host' } as const;
  const requests = Array.from({ length: 10 }, () => runtime.mount(mount, descriptor));
  expect(load).toHaveBeenCalledTimes(1);
  replies[0]!({ source });
  await Promise.all(requests);
  expect(registry.startPluginDefinitions).toHaveBeenCalledTimes(1);
  expect(runtime.mounted(mount, descriptor)).toBe(true);

  const stale = runtime.mount(mount, { ...descriptor, revision: 2 });
  const latest = runtime.mount(mount, { ...descriptor, revision: 3 });
  const other = runtime.mount({ scope: 'workspace', workspaceId: 'w' }, descriptor);
  expect(load).toHaveBeenCalledTimes(4);
  replies[2]!({ source: `${source};exports.nativePlugin.generation=3;` });
  replies[3]!({ source });
  await Promise.all([latest, other]);
  replies[1]!({ source: `${source};exports.nativePlugin.generation=2;` });
  await stale;
  expect(runtime.mounted(mount, { ...descriptor, revision: 3 })).toBe(true);
  expect(registry.startPluginDefinitions).toHaveBeenCalledTimes(3);
  runtime.stop();
});

it('runs each workspace its own copy of a plugin from one composition', async () => {
  const load = vi.fn(async (_id: string, _revision: number, path: string) => ({
    source: `exports.nativePlugin={id:"alpha",copy:${JSON.stringify(path)}}`,
  }));
  const runtime = setup(load);
  const copy = (path: string) => ({
    ...descriptor,
    pluginEntries: [['alpha', path]] as const,
    plugins: ['alpha'],
    pluginFingerprints: { alpha: path },
  });
  const workspace = (workspaceId: string) => ({ scope: 'workspace', workspaceId }) as const;
  await Promise.all([runtime.mount(workspace('one'), copy('/v1.js')), runtime.mount(workspace('two'), copy('/v2.js'))]);
  const installed = () => new Map(registry.installWorkspaceWebPlugins.mock.calls as [string, unknown][]);
  expect(installed()).toEqual(
    new Map([
      ['one', [{ id: 'alpha', copy: '/v1.js' }]],
      ['two', [{ id: 'alpha', copy: '/v2.js' }]],
    ]),
  );
  // Same composition and revision, other copy: the loaded module is not reused, and the sibling is left alone.
  registry.installWorkspaceWebPlugins.mockClear();
  await runtime.mount(workspace('one'), copy('/v2.js'));
  expect(installed()).toEqual(new Map([['one', [{ id: 'alpha', copy: '/v2.js' }]]]));
  runtime.stop();
});

it('retries a failed coalesced load', async () => {
  const load = vi.fn(async () => ({ source }));
  load.mockRejectedValueOnce(new Error('offline'));
  const runtime = setup(load);
  const mount = { scope: 'host' } as const;
  await expect(runtime.mount(mount, descriptor)).rejects.toThrow('offline');
  await runtime.mount(mount, descriptor);
  expect(load).toHaveBeenCalledTimes(2);
  expect(runtime.mounted(mount, descriptor)).toBe(true);
  runtime.stop();
});

it('installs the modules that loaded, warns about the rest and retries a partial mount', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const load = vi.fn(async (_id: string, _revision: number, path: string) => {
    if (path === '/broken.js') throw new Error('offline');
    return { source: path === '/a.js' ? source : 'exports.other=1' };
  });
  const runtime = setup(load);
  const partial = {
    ...descriptor,
    pluginEntries: [
      ['alpha', '/a.js'],
      ['broken', '/broken.js'],
      ['empty', '/empty.js'],
    ] as const,
  };
  await runtime.mount({ scope: 'host' }, partial);
  expect(registry.installHostWebPlugins).toHaveBeenCalledWith([{ id: 'alpha' }]);
  expect(warn).toHaveBeenCalledWith("native plugin 'broken' could not be loaded", expect.any(Error));
  expect(warn).toHaveBeenCalledWith("native plugin 'empty' failed to load", expect.any(Error));
  expect(runtime.mounted({ scope: 'host' }, partial)).toBe(false);
  warn.mockRestore();
  runtime.stop();
});

it('shares one host UI instance across scopes and remounts that host alone on a newer generation', async () => {
  const uiSource = (version: number) => `exports.CountBadge=()=>${String(version)};exports.Context={};`;
  const pluginSource =
    'const UI=require("@agimon-ai/po-native-components");exports.nativePlugin={id:"alpha",badge:UI.CountBadge(),context:UI.Context};';
  const load = vi.fn(async (_id: string, revision: number, path: string) => ({
    source: path === '/ui.js' ? uiSource(revision) : pluginSource,
  }));
  const otherRegistry = { ...registry, installHostWebPlugins: vi.fn(), startPluginDefinitions: vi.fn(() => vi.fn()) };
  hostRegistries.set('B', otherRegistry);
  const options = {
    cache: { load } as unknown as BundleCache,
    hostModules: { '@agimon-ai/po-native-components': {} },
    runtime: {} as WebPluginRuntime,
    fetchComposition: vi.fn(),
  };
  const a = createPluginRuntime({ ...options, hostId: 'A' });
  const b = createPluginRuntime({ ...options, hostId: 'B' });
  const global = { scope: 'host' } as const;
  const session = { scope: 'session', workspaceId: 'same', sessionId: 'same' } as const;
  const old = { ...descriptor, uiEntry: '/ui.js' };
  await Promise.all([a.mount(global, old), a.mount(session, old), b.mount(global, old)]);
  expect(load.mock.calls.filter((call) => call[2] === '/ui.js')).toHaveLength(2);
  const firstGlobal = registry.installHostWebPlugins.mock.calls.at(-1)![0][0];
  const firstSession = registry.installSessionWebPlugins.mock.calls.at(-1)![1][0];
  expect(firstGlobal.context).toBe(firstSession.context);
  expect(firstGlobal.badge).toBe(1);
  const bStarts = otherRegistry.startPluginDefinitions.mock.calls.length;
  const current = { ...old, id: 'new-build', revision: 2 };
  await a.mount(global, current);
  expect(registry.installHostWebPlugins.mock.calls.at(-1)![0][0].badge).toBe(2);
  expect(registry.installSessionWebPlugins.mock.calls.at(-1)![1][0].badge).toBe(2);
  expect(registry.installSessionWebPlugins.mock.calls.at(-1)![1][0].context).toBe(
    registry.installHostWebPlugins.mock.calls.at(-1)![0][0].context,
  );
  expect(otherRegistry.startPluginDefinitions).toHaveBeenCalledTimes(bStarts);
  expect(otherRegistry.installHostWebPlugins.mock.calls.at(-1)![0][0].badge).toBe(1);
  await a.mount(session, { ...old, pluginEntries: [['alpha', '/different.js']] });
  expect(registry.installSessionWebPlugins.mock.calls.at(-1)![1][0].badge).toBe(2);
  a.stop();
  expect(otherRegistry.installHostWebPlugins.mock.calls.at(-1)![0][0].badge).toBe(1);
  b.stop();
});

it('falls back to embedded UI, reports only incompatible plugins and clears the notice after a host update', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const onCompatibility = vi.fn();
  const probe = { ran: false };
  const guarded = `const UI=require('@agimon-ai/po-native-components');if(!UI.CountBadge){const error=new Error('Update Po');error.code='PO_INCOMPATIBLE';error.module='@agimon-ai/po-native-components';error.export='CountBadge';throw error;}require('probe').ran=true;exports.nativePlugin={id:'new'};`;
  const load = vi.fn(async (_id: string, revision: number, path: string) => {
    if (path === '/ui.js') {
      if (revision === 1) throw new Error('offline');
      return { source: 'exports.CountBadge=function CountBadge(){}' };
    }
    return { source: path === '/new.js' ? guarded : source };
  });
  const runtime = createPluginRuntime({
    hostId: 'A',
    cache: { load } as unknown as BundleCache,
    hostModules: { '@agimon-ai/po-native-components': {}, probe },
    runtime: {} as WebPluginRuntime,
    fetchComposition: vi.fn(),
    onCompatibility,
  });
  const target = { scope: 'host' } as const;
  const generation = {
    ...descriptor,
    uiEntry: '/ui.js',
    pluginEntries: [
      ['alpha', '/a.js'],
      ['new', '/new.js'],
    ] as const,
  };
  await runtime.mount(target, generation);
  expect(probe.ran).toBe(false);
  expect(registry.installHostWebPlugins).toHaveBeenLastCalledWith([{ id: 'alpha' }]);
  expect(onCompatibility).toHaveBeenLastCalledWith([
    { hostId: 'A', pluginId: 'new', module: '@agimon-ai/po-native-components', export: 'CountBadge' },
  ]);
  expect(runtime.mounted(target, generation)).toBe(false);
  await runtime.mount(target, { ...generation, revision: 2 });
  expect(probe.ran).toBe(true);
  expect(registry.installHostWebPlugins).toHaveBeenLastCalledWith([{ id: 'alpha' }, { id: 'new' }]);
  expect(onCompatibility).toHaveBeenLastCalledWith([]);
  runtime.stop();
  warn.mockRestore();
});

it('does not evaluate a host UI module whose download completes after stop', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  let finish!: (value: { source: string }) => void;
  const probe = { ran: false };
  const load = vi.fn(async (_id: string, _revision: number, path: string) =>
    path === '/ui.js'
      ? new Promise<{ source: string }>((resolve) => {
          finish = resolve;
        })
      : { source },
  );
  const runtime = createPluginRuntime({
    cache: { load } as unknown as BundleCache,
    hostModules: { probe },
    runtime: {} as WebPluginRuntime,
    fetchComposition: vi.fn(),
  });
  const pending = runtime.mount({ scope: 'host' }, { ...descriptor, uiEntry: '/ui.js' });
  runtime.stop();
  finish({ source: "require('probe').ran=true;exports.CountBadge=()=>null;" });
  await pending;
  expect(probe.ran).toBe(false);
  expect(registry.installHostWebPlugins).not.toHaveBeenCalled();
  warn.mockRestore();
});

it('evaluates a plugin once across scopes and keeps its context when a session is reopened', async () => {
  const runtime = setup(vi.fn(async () => ({ source: 'exports.nativePlugin={id:"alpha",context:{}};' })));
  const global = { scope: 'host' } as const;
  const session = { scope: 'session', workspaceId: 'w', sessionId: 's' } as const;
  await runtime.mount(global, descriptor);
  await runtime.mount(session, descriptor);
  const globalPlugin = registry.installHostWebPlugins.mock.calls.at(-1)![0][0];
  expect(registry.installSessionWebPlugins.mock.calls.at(-1)![1][0]).toBe(globalPlugin);
  runtime.unmount(session);
  await runtime.mount(session, descriptor);
  expect(registry.installSessionWebPlugins.mock.calls.at(-1)![1][0]).toBe(globalPlugin);
  runtime.stop();
});

it('refuses the retired global contribution key', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const runtime = setup(vi.fn(async () => ({ source: 'exports.nativePlugin={id:"alpha",global:{tabs:[]}};' })));
  const host = { scope: 'host' } as const;
  const session = { scope: 'session', workspaceId: 'w', sessionId: 's' } as const;
  await runtime.mount(host, descriptor);
  await runtime.mount(session, descriptor);
  expect(registry.installHostWebPlugins.mock.calls.at(-1)![0]).toEqual([]);
  expect(registry.installSessionWebPlugins.mock.calls.at(-1)![1]).toEqual([]);
  runtime.stop();
  warn.mockRestore();
});

it('does not restart unchanged module bytes when publication metadata changes', async () => {
  const load = vi.fn(async (_id: string, _revision: number, path: string) => ({
    source: path === '/ui.js' ? 'exports.Context={};' : source,
  }));
  const runtime = setup(load);
  const mount = { scope: 'host' } as const;
  const original = { ...descriptor, uiEntry: '/ui.js' };
  await runtime.mount(mount, original);
  const stop = registry.startPluginDefinitions.mock.results[0]!.value;
  const replacement = { ...original, id: 'republished', revision: 2 };
  await runtime.mount(mount, replacement);
  expect(runtime.mounted(mount, replacement)).toBe(true);
  expect(registry.startPluginDefinitions).toHaveBeenCalledTimes(1);
  expect(stop).not.toHaveBeenCalled();
  expect(clearCached).toHaveBeenCalledWith('settings::catalog');
  runtime.stop();
  expect(clearCached).toHaveBeenCalledWith('appearance::');
  expect(clearCached).toHaveBeenCalledWith('settings::');
});

it('rebinds unchanged definitions when a session moves to another workspace', async () => {
  const runtime = setup();
  const original = { scope: 'session', sessionId: 's', workspaceId: 'one' } as const;
  const moved = { ...original, workspaceId: 'two' };
  await runtime.mount(original, descriptor);
  expect(runtime.mounted(moved, descriptor)).toBe(false);
  await runtime.mount(moved, descriptor);
  expect(registry.bindSessionWebWorkspace).toHaveBeenLastCalledWith('s', 'two');
  expect(registry.startPluginDefinitions).toHaveBeenCalledTimes(2);
  runtime.stop();
});

it('retains evaluated contexts across network runtimes without sharing them with another host', async () => {
  const options = {
    cache: {
      load: vi.fn(async (_id: string, _revision: number, path: string) => ({
        source:
          path === '/ui.js'
            ? 'exports.Context={};'
            : 'exports.nativePlugin={id:"alpha",context:require("@agimon-ai/po-native-components").Context};',
      })),
    } as unknown as BundleCache,
    hostModules: {},
    runtime: {} as WebPluginRuntime,
    fetchComposition: vi.fn(),
  };
  const target = { ...descriptor, uiEntry: '/ui.js' };
  const first = createPluginRuntime({ ...options, hostId: 'A' });
  await first.mount({ scope: 'host' }, target);
  const plugin = registry.installHostWebPlugins.mock.calls.at(-1)![0][0];
  first.stop(true);
  expect(registry.installHostWebPlugins).not.toHaveBeenCalledWith([]);
  const second = createPluginRuntime({ ...options, hostId: 'A' });
  await second.mount({ scope: 'host' }, target);
  expect(registry.installHostWebPlugins.mock.calls.at(-1)![0][0]).toBe(plugin);
  const other = createPluginRuntime({ ...options, hostId: 'B' });
  await other.mount({ scope: 'host' }, target);
  expect(registry.installHostWebPlugins.mock.calls.at(-1)![0][0].context).not.toBe(plugin.context);
  second.stop();
  other.stop();
});

it('never downloads or runs a host copy of a plugin the app ships itself', async () => {
  const load = vi.fn(async () => ({ source }));
  const runtime = createPluginRuntime({
    cache: { load } as unknown as BundleCache,
    hostModules: {},
    runtime: {} as WebPluginRuntime,
    fetchComposition: vi.fn(),
    bundled: new Set(['identity']),
  });
  await runtime.mount(
    { scope: 'host' },
    {
      id: 'bundle',
      revision: 1,
      pluginEntries: [
        ['identity', '/identity.js'],
        ['alpha', '/a.js'],
      ],
    },
  );
  expect(load.mock.calls.map((call: unknown[]) => call[2])).toEqual(['/a.js']);
});

it('handles directional hostApiRange compatibility across app versions without blocking sibling plugins', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const onCompatibility = vi.fn();
  const rangePreamble = (min: [number, number, number], max: [number, number, number], raw: string) =>
    `(function(){var h=require('@agimon-ai/po-core/native').NATIVE_HOST_API_VERSION;var c=[1,0,0];` +
    `if(typeof h==='string'){var m=/^(\\d+)\\.(\\d+)\\.(\\d+)$/.exec(h);if(m)c=[+m[1],+m[2],+m[3]];}` +
    `var cmp=function(a,b){return a[0]-b[0]||a[1]-b[1]||a[2]-b[2];};` +
    `var tooOld=cmp(c,${JSON.stringify(min)})<0,tooNew=cmp(c,${JSON.stringify(max)})>=0;` +
    `if(tooOld||tooNew){var e=new Error('Incompatible');` +
    `e.code='PO_INCOMPATIBLE';e.module='@agimon-ai/po-core/native';e.export='NATIVE_HOST_API_VERSION';` +
    `e.reason=tooOld?'app-too-old':'plugin-too-old';e.requiredRange=${JSON.stringify(raw)};` +
    `e.hostVersion=typeof h==='string'?h:'1.0.0';throw e;}})();`;

  // 1. Newer app (1.1.0) + older signed bundle (no range) loads cleanly.
  const legacyRuntime = createPluginRuntime({
    cache: { load: vi.fn(async () => ({ source })) } as unknown as BundleCache,
    hostModules: { '@agimon-ai/po-core/native': { NATIVE_HOST_API_VERSION: '1.1.0' } },
    runtime: {} as WebPluginRuntime,
    fetchComposition: vi.fn(),
    onCompatibility,
  });
  await legacyRuntime.mount({ scope: 'host' }, descriptor);
  expect(registry.installHostWebPlugins.mock.calls.at(-1)![0]).toEqual([{ id: 'alpha' }]);
  expect(onCompatibility).toHaveBeenLastCalledWith([]);
  legacyRuntime.stop();

  // 2. Older unversioned host map (no NATIVE_HOST_API_VERSION) + newer bundle:
  //    >=1.0.0 <2.0.0 passes; >=1.1.0 <2.0.0 fails locally before body executes with app-too-old.
  const probe = { ran: false };
  const unversionedSources: Record<string, string> = {
    '/ok.js': `${rangePreamble([1, 0, 0], [2, 0, 0], '>=1.0.0 <2.0.0')}exports.nativePlugin={id:"ok"};`,
    '/future.js': `${rangePreamble([1, 1, 0], [2, 0, 0], '>=1.1.0 <2.0.0')}require('probe').ran=true;exports.nativePlugin={id:"future"};`,
  };
  const unversionedRuntime = createPluginRuntime({
    cache: {
      load: vi.fn(async (_id, _rev, path: string) => ({ source: unversionedSources[path]! })),
    } as unknown as BundleCache,
    hostModules: { '@agimon-ai/po-core/native': {}, probe },
    runtime: {} as WebPluginRuntime,
    fetchComposition: vi.fn(),
    onCompatibility,
  });
  await unversionedRuntime.mount(
    { scope: 'host' },
    {
      id: 'bundle',
      revision: 1,
      pluginEntries: [
        ['ok', '/ok.js'],
        ['future', '/future.js'],
      ],
    },
  );
  expect(probe.ran).toBe(false);
  expect(registry.installHostWebPlugins.mock.calls.at(-1)![0]).toEqual([{ id: 'ok' }]);
  expect(onCompatibility).toHaveBeenLastCalledWith([
    expect.objectContaining({
      pluginId: 'future',
      reason: 'app-too-old',
      requiredRange: '>=1.1.0 <2.0.0',
      hostVersion: '1.0.0',
    }),
  ]);
  unversionedRuntime.stop();

  // 3. Same-major additive minor (1.1.0) + existing plugin (>=1.0.0 <2.0.0) runs without upgrade.
  const minorRuntime = createPluginRuntime({
    cache: { load: vi.fn(async () => ({ source: unversionedSources['/ok.js']! })) } as unknown as BundleCache,
    hostModules: { '@agimon-ai/po-core/native': { NATIVE_HOST_API_VERSION: '1.1.0' } },
    runtime: {} as WebPluginRuntime,
    fetchComposition: vi.fn(),
    onCompatibility,
  });
  await minorRuntime.mount({ scope: 'host' }, { id: 'bundle', revision: 1, pluginEntries: [['ok', '/ok.js']] });
  expect(registry.installHostWebPlugins.mock.calls.at(-1)![0]).toEqual([{ id: 'ok' }]);
  expect(onCompatibility).toHaveBeenLastCalledWith([]);
  minorRuntime.stop();

  // 4. Breaking major (2.0.0) + mixed catalog (one <2.0.0, one >=2.0.0 <3.0.0):
  //    outdated plugin skipped with plugin-too-old, sibling mounts, rollback re-evaluates against current app.
  const majorSources: Record<string, string> = {
    '/old.js': `${rangePreamble([1, 0, 0], [2, 0, 0], '>=1.0.0 <2.0.0')}require('probe').ran=true;exports.nativePlugin={id:"old"};`,
    '/v2.js': `${rangePreamble([2, 0, 0], [3, 0, 0], '>=2.0.0 <3.0.0')}exports.nativePlugin={id:"v2"};`,
    '/old-v1.js': `${rangePreamble([1, 0, 0], [2, 0, 0], '>=1.0.0 <2.0.0')}exports.nativePlugin={id:"old"};`,
  };
  const majorRuntime = createPluginRuntime({
    cache: {
      load: vi.fn(async (_id, _rev, path: string) => ({ source: majorSources[path]! })),
    } as unknown as BundleCache,
    hostModules: { '@agimon-ai/po-core/native': { NATIVE_HOST_API_VERSION: '2.0.0' }, probe },
    runtime: {} as WebPluginRuntime,
    fetchComposition: vi.fn(),
    onCompatibility,
  });
  await majorRuntime.mount(
    { scope: 'host' },
    {
      id: 'bundle',
      revision: 2,
      pluginEntries: [
        ['old', '/old.js'],
        ['v2', '/v2.js'],
      ],
    },
  );
  expect(probe.ran).toBe(false);
  expect(registry.installHostWebPlugins.mock.calls.at(-1)![0]).toEqual([{ id: 'v2' }]);
  expect(onCompatibility).toHaveBeenLastCalledWith([
    expect.objectContaining({
      pluginId: 'old',
      reason: 'plugin-too-old',
      requiredRange: '>=1.0.0 <2.0.0',
      hostVersion: '2.0.0',
    }),
  ]);
  // Rollback to an older revision still re-evaluates against current app (2.0.0).
  await majorRuntime.mount({ scope: 'host' }, { id: 'bundle', revision: 1, pluginEntries: [['old', '/old-v1.js']] });
  expect(registry.installHostWebPlugins.mock.calls.at(-1)![0]).toEqual([]);
  expect(onCompatibility).toHaveBeenLastCalledWith([
    expect.objectContaining({ pluginId: 'old', reason: 'plugin-too-old', hostVersion: '2.0.0' }),
  ]);
  majorRuntime.stop();
  warn.mockRestore();
});

it('rejects mismatched nativePlugin.id even when both ids are admitted, reports partial sibling loads, and tracks inherited session teardown', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const sources: Record<string, string> = {
    '/alpha.js': 'exports.nativePlugin = { id: "beta" };',
    '/good.js': 'exports.nativePlugin = { id: "good" };',
  };
  const runtime = createPluginRuntime({
    cache: {
      load: vi.fn(async (_id, _rev, path: string) => {
        if (path === '/bad.js') throw new Error('network failed');
        return { source: sources[path]! };
      }),
    } as unknown as BundleCache,
    hostModules: {},
    runtime: {} as WebPluginRuntime,
    fetchComposition: vi.fn(),
  });

  // Mismatched exported id is rejected even though both 'alpha' and 'beta' are in descriptor.plugins.
  const spoofResult = await runtime.mount(
    { scope: 'host' },
    {
      id: 'bundle',
      revision: 1,
      pluginEntries: [
        ['alpha', '/alpha.js'],
        ['good', '/good.js'],
      ],
      plugins: ['alpha', 'beta', 'good'],
    },
  );
  expect(spoofResult).toEqual({ complete: true, errors: [] });
  expect(registry.installHostWebPlugins.mock.calls.at(-1)![0]).toEqual([{ id: 'good' }]);

  // Partial sibling load still installs working siblings and returns { complete: false, errors }.
  const partialResult = await runtime.mount(
    { scope: 'workspace', workspaceId: 'w1' },
    {
      id: 'bundle',
      revision: 1,
      pluginEntries: [
        ['good', '/good.js'],
        ['bad', '/bad.js'],
      ],
      plugins: ['good', 'bad'],
    },
  );
  expect(partialResult.complete).toBe(false);
  expect(partialResult.errors).toHaveLength(1);
  expect(registry.installWorkspaceWebPlugins.mock.calls.at(-1)).toEqual(['w1', [{ id: 'good' }]]);

  // preserveInherited binds workspace + installs empty session plugins without removing, then default unmount removes.
  registry.bindSessionWebWorkspace.mockClear();
  registry.installSessionWebPlugins.mockClear();
  registry.removeSessionWebPlugins.mockClear();
  runtime.unmount({ scope: 'session', sessionId: 's1', workspaceId: 'w1' }, { preserveInherited: true });
  expect(registry.bindSessionWebWorkspace).toHaveBeenCalledWith('s1', 'w1');
  expect(registry.installSessionWebPlugins).toHaveBeenCalledWith('s1', []);
  expect(registry.removeSessionWebPlugins).not.toHaveBeenCalled();

  runtime.unmount({ scope: 'session', sessionId: 's1', workspaceId: 'w1' });
  expect(registry.removeSessionWebPlugins).toHaveBeenCalledWith('s1');

  // stop() also drains remaining inheritedSessions.
  registry.removeSessionWebPlugins.mockClear();
  runtime.unmount({ scope: 'session', sessionId: 's2', workspaceId: 'w1' }, { preserveInherited: true });
  runtime.stop();
  expect(registry.removeSessionWebPlugins).toHaveBeenCalledWith('s2');
  warn.mockRestore();
});

it('passes mount to fetchComposition during loadPluginModules', async () => {
  const fetchComposition = vi.fn(async () => ({
    signed: {},
    source: new TextEncoder().encode('exports.nativePlugin = { id: "alpha" };'),
  }));
  const runtime = createPluginRuntime({
    cache: {
      load: vi.fn(async (_id, _rev, _path, fetchRemote) => {
        const remote = await fetchRemote();
        return { source: new TextDecoder().decode(remote.source), manifest: { revision: 1, assets: [] } };
      }),
    } as unknown as BundleCache,
    hostModules: {},
    runtime: {} as WebPluginRuntime,
    fetchComposition,
  });
  const target = { scope: 'session' as const, sessionId: 's1', workspaceId: 'w1' };
  await runtime.mount(target, { id: 'pub', revision: 1, pluginEntries: [['alpha', '/alpha.js']], plugins: ['alpha'] });
  expect(fetchComposition).toHaveBeenCalledWith(expect.objectContaining({ id: 'pub' }), '/alpha.js', target);
  runtime.stop();
});

it('narrows [A, B] -> [A] with zero restart of A, isolates throwing disposers, excludes unadmitted plugins, and coalesces/fences host UI loads', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const counts = { aStart: 0, aStop: 0, bStart: 0, bStop: 0, excludedEvaluated: false, uiEvaluated: 0 };
  registry.startPluginDefinitions.mockImplementation(((plugins?: { id: string }[]) => {
    const id = plugins?.[0]?.id;
    if (id === 'a') {
      counts.aStart += 1;
      return vi.fn(() => {
        counts.aStop += 1;
      });
    }
    if (id === 'b') {
      counts.bStart += 1;
      return vi.fn(() => {
        counts.bStop += 1;
        throw new Error('b disposer exploded');
      });
    }
    return vi.fn();
  }) as unknown as typeof registry.startPluginDefinitions);

  let releaseUi!: () => void;
  const load = vi.fn(async (_id: string, _rev: number, path: string) => {
    if (path === '/ui.js') {
      await new Promise<void>((resolve) => {
        releaseUi = resolve;
      });
      return { source: 'require("probe").uiEvaluated += 1; exports.UI = true;' };
    }
    if (path === '/excluded.js') {
      return { source: 'require("probe").excludedEvaluated = true; exports.nativePlugin = { id: "excluded" };' };
    }
    const id = path.slice(1, -3);
    return { source: `exports.nativePlugin = { id: ${JSON.stringify(id)} };` };
  });

  const runtime = createPluginRuntime({
    cache: { load } as unknown as BundleCache,
    hostModules: { probe: counts },
    runtime: {} as WebPluginRuntime,
    fetchComposition: vi.fn(),
  });

  // 1. Mount [a, b] while excluding 'excluded' before fetch/eval.
  const target = { scope: 'session' as const, sessionId: 's1', workspaceId: 'w1' };
  await runtime.mount(target, {
    id: 'pub',
    revision: 1,
    pluginEntries: [
      ['a', '/a.js'],
      ['b', '/b.js'],
      ['excluded', '/excluded.js'],
    ],
    plugins: ['a', 'b'],
  });
  expect(counts.excludedEvaluated).toBe(false);
  expect(counts.aStart).toBe(1);
  expect(counts.bStart).toBe(1);

  // 2. Narrow [a, b] -> [a]: b's throwing disposer is isolated, a is untouched (aStart=1, aStop=0).
  await runtime.mount(target, {
    id: 'pub',
    revision: 1,
    pluginEntries: [['a', '/a.js']],
    plugins: ['a'],
  });
  expect(counts.bStop).toBe(1);
  expect(counts.aStart).toBe(1);
  expect(counts.aStop).toBe(0);

  // 3. Fence during in-flight host UI load prevents stale evaluation; subsequent mount evaluates UI once.
  const hostDesc = {
    id: 'host',
    revision: 1,
    uiEntry: '/ui.js',
    pluginEntries: [['a', '/a.js']] as [string, string][],
    plugins: ['a'],
  };
  const firstHost = runtime.mount({ scope: 'host' }, hostDesc);
  await vi.waitFor(() => expect(releaseUi).toBeTypeOf('function'));
  runtime.fence({ scope: 'host' });
  releaseUi();
  await firstHost;
  expect(counts.uiEvaluated).toBe(0);

  // Two concurrent identical host mounts coalesce onto one UI load and evaluate once.
  releaseUi = undefined as unknown as () => void;
  const secondHost = runtime.mount({ scope: 'host' }, hostDesc);
  const thirdHost = runtime.mount({ scope: 'host' }, hostDesc);
  await vi.waitFor(() => expect(releaseUi).toBeTypeOf('function'));
  releaseUi();
  await Promise.all([secondHost, thirdHost]);
  expect(counts.uiEvaluated).toBe(1);
  expect(runtime.mounted({ scope: 'host' }, hostDesc)).toBe(true);
  expect(runtime.activeUiRevision()).toBe(1);

  runtime.stop();
  warn.mockRestore();
});

it('keeps the admitted runtime on a failed replacement', async () => {
  const load = vi
    .fn()
    .mockResolvedValueOnce({ source })
    .mockResolvedValueOnce({ source: source + ';' });
  const runtime = setup(load);
  const mount = { scope: 'host' as const };
  const stop = vi.fn();
  registry.startPluginDefinitions.mockReturnValueOnce(stop);
  await runtime.mount(mount, descriptor);
  registry.startPluginDefinitions.mockImplementationOnce(() => {
    throw new Error('replacement failed');
  });
  await expect(runtime.mount(mount, { ...descriptor, revision: 2 })).rejects.toThrow('replacement failed');
  expect(runtime.mounted(mount, descriptor)).toBe(true);
  expect(stop).not.toHaveBeenCalled();
  expect(registry.installHostWebPlugins).toHaveBeenCalledOnce();
  runtime.stop();
});

it('rolls back a new UI generation when a sibling scope cannot start', async () => {
  const runtime = setup(
    vi.fn(async (_id: string, revision: number, path: string) => ({
      source: path === '/ui.js' ? 'exports.version=' + String(revision) : source,
    })),
  );
  const host = { scope: 'host' as const };
  const session = { scope: 'session' as const, workspaceId: 'w', sessionId: 's' };
  const initial = { ...descriptor, uiEntry: '/ui.js' };
  const oldHost = vi.fn();
  const oldSession = vi.fn();
  const staged = vi.fn();
  registry.startPluginDefinitions.mockReturnValueOnce(oldHost).mockReturnValueOnce(oldSession);
  await runtime.mount(host, initial);
  await runtime.mount(session, descriptor);
  registry.startPluginDefinitions.mockReturnValueOnce(staged).mockImplementationOnce(() => {
    throw new Error('session failed');
  });
  await expect(runtime.mount(host, { ...initial, revision: 2 })).rejects.toThrow('session failed');
  expect(runtime.activeUiRevision()).toBe(1);
  expect(oldHost).not.toHaveBeenCalled();
  expect(oldSession).not.toHaveBeenCalled();
  expect(staged).toHaveBeenCalledOnce();
  expect(clearCached).not.toHaveBeenCalled();
  runtime.stop();
});

it.each(['rollback', 'failure'])('fences outstanding UI imports on %s', async (reason) => {
  const probe = { ran: false };
  let finish!: (value: { source: string }) => void;
  const ui = new Promise<{ source: string }>((resolve) => {
    finish = resolve;
  });
  const load = async (_id: string, revision: number, path: string) => {
    if (path === '/ui.js') return ui;
    if (revision === 2 && reason === 'failure') throw new Error('download failed');
    return { source };
  };
  const runtime = createPluginRuntime({
    cache: { load } as unknown as BundleCache,
    hostModules: { probe },
    runtime: {} as WebPluginRuntime,
    fetchComposition: vi.fn(),
  });
  const host = { scope: 'host' as const };
  await runtime.mount(host, descriptor);
  const pending = runtime.mount(host, { ...descriptor, revision: 2, uiEntry: '/ui.js' });
  if (reason === 'failure') await expect(pending).rejects.toThrow('download failed');
  else await runtime.mount(host, descriptor);
  await runtime.mount({ scope: 'workspace', workspaceId: 'w' }, descriptor);
  finish({ source: "require('probe').ran=true;" });
  await Promise.allSettled([pending, ui]);
  expect(probe.ran).toBe(false);
  expect(runtime.mounted(host, descriptor)).toBe(true);
  runtime.stop();
});

it('revokes host plugins and cached access before a pending replacement fails', async () => {
  let fail!: (error: Error) => void;
  const load = vi
    .fn()
    .mockResolvedValueOnce({ source })
    .mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          fail = reject;
        }),
    );
  const runtime = setup(load);
  const host = { scope: 'host' as const };
  const stop = vi.fn();
  registry.startPluginDefinitions.mockReturnValueOnce(stop);
  await runtime.mount(host, descriptor);
  const pending = runtime.mount(host, { id: 'bundle', revision: 2, pluginEntries: [['beta', '/b.js']] });
  expect(stop).toHaveBeenCalledOnce();
  expect(clearCached).toHaveBeenCalledWith('settings::');
  expect(clearCached).toHaveBeenCalledWith('appearance::');
  fail(new Error('replacement failed'));
  await expect(pending).rejects.toThrow('replacement failed');
  expect(registry.installHostWebPlugins).toHaveBeenLastCalledWith([]);
  runtime.stop();
});

it('installs saved activity groups without starting plugins, then starts on live focus', async () => {
  const runtime = setup(async () => ({
    source: 'exports.nativePlugin={id:"alpha",activityGroups:[{name:"Git"}],start(){}}',
  }));
  const mount = { scope: 'session' as const, workspaceId: 'w', sessionId: 's' };
  await runtime.mount(mount, { ...descriptor, sidebarOnly: true });
  expect(registry.startPluginDefinitions).not.toHaveBeenCalled();
  const [plugin] = registry.installSessionWebPlugins.mock.calls.at(-1)![1];
  expect(plugin.activityGroups).toEqual([{ name: 'Git' }]);
  expect(plugin.start).toBeUndefined();
  await runtime.mount(mount, descriptor);
  expect(registry.startPluginDefinitions).toHaveBeenCalledOnce();
  runtime.stop();
});

it('shares native media only with session lifecycles without acquiring on mount', async () => {
  const releaseCapture = vi.fn(async () => {});
  const unsubscribe = vi.fn();
  const diagnostics = { recording: false, foregroundServiceActive: false, microphoneRevoked: true };
  const nativeAudio: NonNullable<WebPluginRuntime['nativeAudio']> = {
    startRecording: vi.fn(),
    playPcm: vi.fn(),
    close: vi.fn(),
    releaseCapture,
    getRecordingDiagnostics: async () => diagnostics,
    subscribeInterruptions(listener) {
      listener('route-change');
      return unsubscribe;
    },
  };
  const nativeRealtime = vi.fn();
  const runNativeVoice = vi.fn();
  const runtime = createPluginRuntime({
    cache: { load: async () => ({ source }) } as unknown as BundleCache,
    hostModules: {},
    runtime: { ...({} as WebPluginRuntime), nativeAudio, nativeRealtime, runNativeVoice },
    fetchComposition: vi.fn(),
  });
  await runtime.mount({ scope: 'host' }, descriptor);
  await runtime.mount({ scope: 'workspace', workspaceId: 'w' }, descriptor);
  await runtime.mount({ scope: 'session', workspaceId: 'w', sessionId: 's' }, descriptor);
  const calls = registry.startPluginDefinitions.mock.calls as unknown as [unknown, WebPluginRuntime][];
  expect(calls).toHaveLength(3);
  for (const [, binding] of calls.slice(0, 2)) {
    expect(binding.nativeAudio).toBeUndefined();
    expect(binding.nativeRealtime).toBeUndefined();
    expect(binding.runNativeVoice).toBeUndefined();
  }
  const binding = calls[2]![1];
  expect(binding.nativeAudio).toBe(nativeAudio);
  expect(nativeAudio.startRecording).not.toHaveBeenCalled();
  expect(nativeRealtime).not.toHaveBeenCalled();
  expect(runNativeVoice).not.toHaveBeenCalled();
  const { signal } = new AbortController();
  const handlers = { onPcm: vi.fn(), onEnded: vi.fn() };
  await binding.nativeAudio!.startRecording(handlers, signal);
  expect(nativeAudio.startRecording).toHaveBeenCalledWith(handlers, signal);
  const start = vi.fn();
  const stop = vi.fn();
  await binding.runNativeVoice!(start, stop, signal);
  expect(runNativeVoice).toHaveBeenCalledWith(start, stop, signal);
  binding.nativeRealtime!({ signal, negotiate: vi.fn(), onEvent: vi.fn(), onState: vi.fn() });
  expect(nativeRealtime).toHaveBeenCalledWith(expect.objectContaining({ signal }));
  expect(await binding.nativeAudio!.getRecordingDiagnostics!()).toEqual(diagnostics);
  const listener = vi.fn();
  binding.nativeAudio!.subscribeInterruptions!(listener)();
  expect(listener).toHaveBeenCalledWith('route-change');
  expect(unsubscribe).toHaveBeenCalledOnce();
  releaseCapture.mockRejectedValueOnce(new Error('still recording'));
  await expect(binding.nativeAudio!.releaseCapture!()).rejects.toThrow('still recording');
});

it('retries an approval evaluation failure without restarting mounted siblings', async () => {
  const probe = { ready: false };
  const approval = 'if (!require("probe").ready) throw new Error("not ready"); exports.nativePlugin={id:"approval"}';
  const runtime = createPluginRuntime({
    cache: {
      load: async (_id: string, _revision: number, path: string) => ({ source: path === '/a.js' ? source : approval }),
    } as unknown as BundleCache,
    hostModules: { probe },
    runtime: {} as WebPluginRuntime,
    fetchComposition: vi.fn(),
  });
  const host = { scope: 'host' } as const;
  const catalog = {
    ...descriptor,
    pluginEntries: [...descriptor.pluginEntries, ['approval', '/approval.js']] as const,
  };
  const result = await runtime.mount(host, catalog);
  expect(result.complete).toBe(false);
  expect(result.errors).toHaveLength(1);
  expect(runtime.mounted(host, catalog)).toBe(false);
  probe.ready = true;
  expect(await runtime.mount(host, catalog)).toEqual({ complete: true, errors: [] });
  expect(registry.installHostWebPlugins).toHaveBeenLastCalledWith([{ id: 'alpha' }, { id: 'approval' }]);
  expect(registry.startPluginDefinitions).toHaveBeenCalledTimes(2);
  runtime.stop();
});

it('exports mount and reuse counts for the computer that owns the runtime', async () => {
  vi.useFakeTimers();
  const send = vi.fn(async (_target: string, _body: string) => new Response('{}'));
  const unbind = bindNativeLogSend(send, 'traced');
  // Records queued by the cases above belong to no connected computer, so this one would take them.
  while (await flushNativeLogs());
  const exported = async () => {
    send.mockClear();
    await flushNativeLogs();
    return send.mock.calls.flatMap(([, body]) =>
      (
        JSON.parse(body) as {
          resourceLogs: {
            scopeLogs: {
              logRecords: {
                body: { stringValue: string };
                attributes: { key: string; value: { doubleValue: number } }[];
              }[];
            }[];
          }[];
        }
      ).resourceLogs[0]!.scopeLogs[0]!.logRecords.map((record) => [
        record.body.stringValue,
        Object.fromEntries(record.attributes.map(({ key, value }) => [key, value.doubleValue])),
      ]),
    );
  };
  const runtime = createPluginRuntime({
    hostId: 'traced',
    cache: {
      load: async (_id: string, revision: number, path: string) => ({
        source: `exports.nativePlugin={id:"${path === '/a.js' ? 'alpha' : 'beta'}",revision:${String(revision)}}`,
      }),
    } as unknown as BundleCache,
    hostModules: {},
    runtime: {} as WebPluginRuntime,
    fetchComposition: vi.fn(),
  });
  const host = { scope: 'host' } as const;
  const first = {
    id: 'bundle',
    revision: 1,
    pluginEntries: [
      ['alpha', '/a.js'],
      ['beta', '/b.js'],
    ] as const,
    pluginFingerprints: { alpha: 'a1', beta: 'b1' },
  };
  try {
    await runtime.mount(host, first);
    await runtime.mount(host, first);
    // Nothing is exported until the window closes.
    expect(await exported()).toEqual([]);
    await vi.advanceTimersByTimeAsync(10_000);
    const none = {
      mounts: 0,
      in_place_mounts: 0,
      noop_mounts: 0,
      modules_loaded: 0,
      modules_reused: 0,
      plugins_started: 0,
      plugins_retained: 0,
    };
    expect(await exported()).toEqual([
      [
        'plugin.mounts',
        { ...none, mounts: 1, noop_mounts: 1, modules_loaded: 2, plugins_started: 2, window_ms: 10_000 },
      ],
    ]);

    // Only beta changed, so alpha keeps its module and its running lifecycle.
    await runtime.mount(host, { ...first, revision: 2, pluginFingerprints: { alpha: 'a1', beta: 'b2' } });
    // Nothing changed but the revision, so the mount only moves its descriptor.
    await runtime.mount(host, { ...first, revision: 3, pluginFingerprints: { alpha: 'a1', beta: 'b2' } });
    // Stopping closes the window early.
    runtime.stop();
    expect(await exported()).toEqual([
      [
        'plugin.mounts',
        {
          ...none,
          mounts: 1,
          in_place_mounts: 1,
          modules_loaded: 1,
          modules_reused: 3,
          plugins_started: 1,
          plugins_retained: 3,
          window_ms: 0,
        },
      ],
    ]);
    // An idle runtime exports nothing.
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await exported()).toEqual([]);
  } finally {
    unbind();
    vi.useRealTimers();
  }
});
