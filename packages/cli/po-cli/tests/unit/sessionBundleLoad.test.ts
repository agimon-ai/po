import { defineEffectServerPlugin } from '@agimon-ai/po-core/pluginAbi';
import {
  PoServerScope,
  loadServerPackages,
  type LoadedServerPackages,
  type LiveServerPackageEntry,
} from '@agimon-ai/po-core/serverPlugin';
import { expect, it, vi } from 'vitest';

import { createBundlerService } from '../../src/builders/server/bundlerService';
import { createLiveModuleCache } from '../../src/builders/server/packageReloadCheck';
import {
  createSessionBundleCache,
  createWakeBarrier,
  loadSessionBundles,
} from '../../src/builders/server/sessionBundleLoad';

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
it('overlaps both loaders and keeps simultaneous creations independent', async () => {
  const ready = gate();
  let started = 0;
  const load = async (value: string) => {
    if (++started === 4) ready.resolve();
    await ready.promise;
    return value;
  };
  const results = await Promise.all(
    ['a', 'b'].map((id) =>
      loadSessionBundles(
        () => load(id),
        () => load(id + 'm'),
      ),
    ),
  );
  expect(results.map(({ bundle, mcpBundle }) => [bundle, mcpBundle])).toEqual([
    ['a', 'am'],
    ['b', 'bm'],
  ]);
  for (const result of results)
    expect(result.elapsedMs).toBeGreaterThanOrEqual(Math.max(result.bundleMs, result.mcpMs));
});

it.each(['composition', 'mcp', 'abort'])('joins before cleanup on %s and allows retry', async (mode) => {
  const controller = new AbortController();
  const failure = new Error(mode);
  const slow = gate();
  const started = gate();
  const wait = () => {
    started.resolve();
    return slow.promise;
  };
  const fail = async () => {
    if (mode === 'abort') controller.abort(failure);
    else throw failure;
  };
  const cleanup = vi.fn();
  const run = loadSessionBundles(mode === 'mcp' ? wait : fail, mode === 'mcp' ? fail : wait, controller.signal).finally(
    cleanup,
  );
  await started.promise;
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(cleanup).not.toHaveBeenCalled();
  slow.resolve();
  await expect(run).rejects.toBe(failure);
  expect(cleanup).toHaveBeenCalledOnce();
  await expect(
    loadSessionBundles(
      async () => 1,
      async () => 2,
    ),
  ).resolves.toMatchObject({ bundle: 1, mcpBundle: 2 });
});

it.each(['composition', 'mcp'])('wraps non-Error %s rejections with their cause', async (branch) => {
  const reason = branch === 'composition' ? 'load failed' : { code: 'unavailable' };
  const fail = () => Promise.reject(reason);
  const ok = async () => 1;
  const run = loadSessionBundles(branch === 'composition' ? fail : ok, branch === 'mcp' ? fail : ok);
  await expect(run).rejects.toBeInstanceOf(Error);
  await expect(run).rejects.toMatchObject({ cause: reason });
});

it('starts no work after cancellation', async () => {
  const load = vi.fn(async () => 1);
  await expect(loadSessionBundles(load, load, AbortSignal.abort())).rejects.toThrow();
  expect(load).not.toHaveBeenCalled();
});

it('correlates workspace commits and reused session imports without logging private URLs or cache keys', async () => {
  const recordBuild = vi.fn();
  const root = '/private/secret-checkout';
  const bundler = createBundlerService({ homeDirectory: root, environment: {}, readOnly: true, recordBuild });
  const { preset } = await bundler.defaultSelection(root);
  const name = '@test/identity';
  const snapshot = 'a'.repeat(32);
  const contentRevision = 'b'.repeat(64);
  const entry: LiveServerPackageEntry = {
    module: root + '/dist/index.js',
    entry: './index.js',
    packageName: name,
    contentRevision,
    url: 'file://' + root + '/node_modules/.po-snapshots/' + snapshot + '/index.js?token=secret-token',
    required: true,
    scopes: ['workspace', 'session'],
    owners: [{ preset, layer: 'default' }],
  };
  const evaluate = vi.fn(async () => ({
    default: defineEffectServerPlugin({
      name,
      workspace: { roots: [], contributions: {} },
      session: { roots: [], contributions: {} },
    }),
  }));
  const importer = createLiveModuleCache(evaluate);
  const load = async (scope: 'workspace' | 'session') => {
    const bundle = await loadServerPackages(scope, {
      entries: [{ ...entry }],
      importer,
      preset,
      activeLayers: [],
    });
    await bundler.recordImports(root, scope, 7, bundle);
    return bundle;
  };
  const workspace = await load('workspace');
  const live = await PoServerScope.open('workspace');
  try {
    await live.install(workspace.packages);
    expect(live.outcomes([name])).toMatchObject([{ status: 'installed' }]);
    bundler.commitScope('workspace:secret-id', root, 'workspace', workspace, live);
  } finally {
    await live.dispose();
  }
  const cache = createSessionBundleCache<LoadedServerPackages, number>(bundler.recordLookup);
  const read = () =>
    cache.get(
      {
        watchGeneration: 7,
        compositionRoot: root,
        scope: 'session',
        preset,
        activeLayers: [],
        configEnvironment: { PO_HOME: 'secret-home' },
      },
      () => load('session'),
      async () => 1,
    );
  const first = await read();
  expect((await read()).bundle).toBe(first.bundle);
  expect((await read()).bundle).toBe(first.bundle); // No second cache_reuse report.
  expect(first.bundle.packages[0]?.plugin).toBe(workspace.packages[0]?.plugin);
  expect(evaluate).toHaveBeenCalledOnce();
  const events = recordBuild.mock.calls.map(([fields]) => fields);
  expect(events.map((event) => event.outcome)).toEqual([
    'imported',
    'committed',
    'imported',
    'cache_load',
    'cache_reuse',
  ]);
  expect(events[1]).toMatchObject({ commitGeneration: 1, scope: 'workspace' });
  for (const event of events)
    expect(event).toMatchObject({
      packageName: name,
      watchGeneration: 7,
      build: events[0].build,
      snapshot,
      contentHash: contentRevision,
      rootFingerprint: expect.stringMatching(/^[a-f0-9]{32}$/),
      urlFingerprint: events[0].urlFingerprint,
    });
  expect(JSON.stringify(events)).not.toMatch(/secret|private|token|file:/);
});

it('lets waiting wakes finish between consecutive scope checks without replaying creation', async () => {
  const barrier = createWakeBarrier();
  const signal = new AbortController().signal;
  const first = gate();
  const publishing = barrier.publishScopeCheck(() => first.promise);
  const release = barrier.beginWake();
  const create = vi.fn();
  const wake = barrier
    .prepare(signal, async (check) => {
      check();
      create();
    })
    .finally(release);
  first.resolve();
  await publishing;
  await barrier.publishScopeCheck(async () => expect(create).toHaveBeenCalledOnce());
  await wake;
  expect(create).toHaveBeenCalledOnce();
});

it('allows nested live sync pickup and releases queued checks after a cancelled wake', async () => {
  const barrier = createWakeBarrier();
  const endSync = barrier.begin();
  const release = barrier.beginWake();
  await barrier.publishScopeCheck(async () => undefined);
  endSync();
  const check = vi.fn(async () => undefined);
  const queued = barrier.publishScopeCheck(check);
  expect(check).not.toHaveBeenCalled();
  release();
  await queued;
  expect(check).toHaveBeenCalledOnce();
});

it('preserves unrelated startup failures even if publication started concurrently', async () => {
  const barrier = createWakeBarrier();
  const failure = new Error('storage unavailable');
  const run = vi.fn(async () => {
    barrier.begin()();
    throw failure;
  });
  await expect(barrier.prepare(new AbortController().signal, run)).rejects.toBe(failure);
  expect(run).toHaveBeenCalledOnce();
});

it('releases stale preparation before retrying once and never replays a failed creation', async () => {
  const barrier = createWakeBarrier();
  const signal = new AbortController().signal;
  const create = vi.fn(() => {
    throw new Error('creation failed');
  });
  const run = vi.fn(async (check: () => void) => {
    if (run.mock.calls.length === 1) barrier.begin()();
    check();
    create();
  });
  await expect(barrier.prepare(signal, run)).rejects.toThrow('creation failed');
  expect(run).toHaveBeenCalledTimes(2);
  expect(create).toHaveBeenCalledOnce();
  const churn = vi.fn(async (check: () => void) => {
    barrier.begin()();
    check();
  });
  await expect(barrier.prepare(signal, churn)).rejects.toThrow('Package publication started');
  expect(churn).toHaveBeenCalledTimes(2);
});
it('admits wakes only after overlapping publications settle and fences obsolete preparations', async () => {
  const barrier = createWakeBarrier();
  const signal = new AbortController().signal;
  const previous = await barrier.wait(signal);
  const finish = barrier.begin();
  const pickup = gate();
  const publishing = barrier.publish(() => pickup.promise);
  const admit = vi.fn();
  const wake = barrier.wait(signal).then((revision) => {
    barrier.assertCurrent(revision);
    admit();
  });
  finish();
  await Promise.resolve();
  expect(admit).not.toHaveBeenCalled();
  pickup.resolve();
  await Promise.all([publishing, wake]);
  expect(admit).toHaveBeenCalledOnce();
  expect(() => barrier.assertCurrent(previous)).toThrow('Package publication started');
});

it('cancels a waiting wake without cancelling publication and releases on publication failure', async () => {
  const barrier = createWakeBarrier();
  const pickup = gate();
  const publishing = barrier.publish(async () => {
    await pickup.promise;
    throw new Error('failed sync');
  });
  const controller = new AbortController();
  const wake = barrier.wait(controller.signal);
  controller.abort(new Error('cancelled wake'));
  await expect(wake).rejects.toThrow('cancelled wake');
  pickup.resolve();
  await expect(publishing).rejects.toThrow('failed sync');
  barrier.assertCurrent(await barrier.wait(new AbortController().signal));
});

it('shares in-flight partial inventory but reads again after dependency recovery at the same revision', async () => {
  const cache = createSessionBundleCache<string[], number>(undefined, (bundle) => bundle.length === 2);
  const ready = gate();
  const load = vi
    .fn(async () => ['core', 'skill'])
    .mockImplementationOnce(async () => {
      await ready.promise;
      return ['core'];
    });
  const read = () =>
    cache.get(
      { watchGeneration: 7, compositionRoot: '/root', scope: 'session', preset: 'test', activeLayers: [] },
      load,
      async () => 1,
    );
  const pending = [read(), read()];
  ready.resolve();
  const concurrent = await Promise.all(pending);
  expect(concurrent.map(({ discovery }) => discovery)).toEqual(['miss', 'coalesced']);
  expect(concurrent.map(({ bundle }) => bundle)).toEqual([['core'], ['core']]);
  const restored = await read();
  expect(restored.bundle).toEqual(['core', 'skill']);
  expect(restored.discovery).toBe('miss');
  const warm = await read();
  expect(warm.discovery).toBe('hit');
  expect(warm.bundle).toBe(restored.bundle);
  expect(load).toHaveBeenCalledTimes(2);
});
