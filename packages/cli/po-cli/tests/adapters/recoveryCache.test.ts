import { expect, it, vi } from 'vitest';

import { createRecoveryCache } from '../../src/builders/server/recoveryCache';
import { createSessionBundleCache } from '../../src/builders/server/sessionBundleLoad';

function gate() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { wait, release };
}

const selection = {
  watchGeneration: 1,
  compositionRoot: '/root',
  scope: 'session',
  preset: 'default',
  activeLayers: ['a', 'b'],
  configEnvironment: { A: '1', B: '2' },
};

it('shares both timed loads only for the same admitted selection and generation', async () => {
  const cache = createSessionBundleCache<object, object>();
  const load = vi.fn(async () => ({}));
  const get = (changes = {}) => cache.get({ ...selection, ...changes }, load, load);
  const [a, b] = await Promise.all([get(), get({ configEnvironment: { B: '2', A: '1' } })]);
  expect(a.reused).toBe(false);
  expect(a.elapsedMs).toBeGreaterThanOrEqual(Math.max(a.bundleMs, a.mcpMs));
  for (const hit of [b, await get()]) {
    expect(hit.bundle).toBe(a.bundle);
    expect(hit.mcpBundle).toBe(a.mcpBundle);
    expect(hit).toMatchObject({ reused: true, bundleMs: 0, mcpMs: 0 });
    expect(hit.elapsedMs).toBeGreaterThanOrEqual(0);
  }
  expect(load).toHaveBeenCalledTimes(2);
  const clock = vi.spyOn(performance, 'now').mockReturnValue(100);
  try {
    const warm = get();
    clock.mockReturnValue(107);
    expect((await warm).elapsedMs).toBe(7);
  } finally {
    clock.mockRestore();
  }
  const variants = [
    { watchGeneration: 2 },
    { compositionRoot: '/other' },
    { scope: 'workspace' },
    { preset: 'other' },
    { activeLayers: ['b', 'a'] },
    { extraLayers: ['c'] },
    { configHomeDirectory: '/other' },
    { configEnvironment: { A: '2', B: '2' } },
  ];
  for (const variant of variants) await get(variant);
  expect(load).toHaveBeenCalledTimes(2 * (1 + variants.length));
});

it('does not publish old completions after invalidation', async () => {
  const cache = createRecoveryCache<string>('generation');
  const slow = gate();
  const old = cache.get('1', async () => {
    await slow.wait;
    return 'old';
  });
  cache.invalidateAll();
  await cache.get('2', async () => 'new');
  slow.release();
  expect(await old).toBe('old');
  expect(await cache.get('2', async () => 'unexpected')).toBe('new');
});

it.each(['generation', 'in-flight'] as const)(
  'retries failures and isolates waiter interruption: %s',
  async (lifetime) => {
    const cache = createRecoveryCache<boolean>(lifetime);
    const failure = new Error('failed');
    await expect(
      cache.get('x', async () => {
        throw failure;
      }),
    ).rejects.toBe(failure);
    const slow = gate();
    const load = vi.fn(async () => {
      await slow.wait;
      return false;
    });
    const controller = new AbortController();
    const first = cache.get('x', load, controller.signal);
    const second = cache.get('x', load);
    controller.abort();
    await expect(first).rejects.toThrow();
    slow.release();
    expect(await second).toBe(false);
    expect(load).toHaveBeenCalledTimes(1);
    expect(await cache.get('x', async () => true)).toBe(lifetime === 'in-flight');
  },
);
