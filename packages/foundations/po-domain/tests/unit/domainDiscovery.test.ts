import { resolveManifestPluginEntriesAsync } from '@agimon-ai/po-config/domains';
import type { PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';
import type { FileSystem } from '@agimon-ai/po-core/platform';
import { PoServerScope } from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Effect } from 'effect';
import { expect, it, vi } from 'vitest';

import { mountDomainDiscovery } from '../../src/services/domainDiscovery';

const names = ['a', 'b', 'c', 'd', 'e', 'f'];
vi.mock('@agimon-ai/po-config/domains', () => ({
  loadDomainsAsync: async () => ({}),
  domainNamesOf: () => names,
  resolveManifestPluginEntriesAsync: vi.fn(),
}));
vi.mock('../../src/services/pluginMaterializer', () => ({ materializePluginEntries: async () => [] }));

const context = { environment: { HOME: '/home' } } as unknown as PoHeadlessExecutionContext;
const invocation = { runExit: Effect.runPromiseExit };

it('bounds independent reads, isolates failures and preserves declaration order per refresh', async () => {
  const scope = await PoServerScope.open('session');
  const lifetime = new AbortController();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const resolve = vi.mocked(resolveManifestPluginEntriesAsync).mockImplementation(async (_, __, [name]) => {
    await gate;
    if (name === 'b') throw new Error('broken');
    return [];
  });
  try {
    const read = mountDomainDiscovery(
      scope.service(),
      context,
      {} as FileSystem,
      createNodePlatform().path,
      lifetime.signal,
      undefined,
      invocation,
    );
    const refresh = ['domains'];
    const first = read(refresh);
    expect(read(refresh)).toBe(first);
    await vi.waitFor(() => expect(resolve).toHaveBeenCalledTimes(4));
    release();
    const snapshot = await first;
    expect(Object.keys(snapshot.domains)).toEqual(names);
    expect(snapshot.domains.b).toEqual({ error: 'broken' });
    expect(snapshot.domains.f).toEqual({ plugins: [] });
    expect(Object.isFrozen(snapshot.domains.f)).toBe(true);
    expect(await read(['domains'])).not.toBe(snapshot);
    expect(resolve).toHaveBeenCalledTimes(12);
  } finally {
    release();
    lifetime.abort();
    await scope.dispose();
  }
});

it('interrupts a pending origin read before it can launch discovery', async () => {
  const scope = await PoServerScope.open('session');
  const lifetime = new AbortController();
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const origin = vi.fn(async () => {
    await pending;
    return null;
  });
  const resolve = vi.mocked(resolveManifestPluginEntriesAsync).mockClear();
  try {
    const read = mountDomainDiscovery(
      scope.service(),
      context,
      {} as FileSystem,
      createNodePlatform().path,
      lifetime.signal,
      origin,
      invocation,
    );
    const result = read();
    await vi.waitFor(() => expect(origin).toHaveBeenCalledOnce());
    lifetime.abort(new Error('retired'));
    await expect(result).rejects.toThrow('retired');
    finish();
    await pending;
    expect(resolve).not.toHaveBeenCalled();
  } finally {
    finish();
    await scope.dispose();
  }
});

it('shares in-flight mount work before invocation is available', async () => {
  const scope = await PoServerScope.open('session');
  const lifetime = new AbortController();
  let finish!: () => void;
  const gate = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const origin = vi.fn(async () => {
    await gate;
    return null;
  });
  const mount = () =>
    mountDomainDiscovery(
      scope.service(),
      context,
      {} as FileSystem,
      createNodePlatform().path,
      lifetime.signal,
      origin,
    );
  try {
    const first = mount();
    const second = mount();
    const snapshots = Effect.runPromise(Effect.scoped(Effect.all([first.initial, second.initial], { concurrency: 2 })));
    await vi.waitFor(() => expect(origin).toHaveBeenCalledOnce());
    finish();
    const [left, right] = await snapshots;
    expect(left).toBe(right);
    expect(await second()).toBe(left);
    expect(origin).toHaveBeenCalledOnce();
  } finally {
    finish();
    lifetime.abort();
    await scope.dispose();
  }
});
