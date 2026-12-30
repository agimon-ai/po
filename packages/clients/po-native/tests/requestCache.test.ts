import { expect, it, vi } from 'vitest';

import { cachedData, clearCached, loadCached, updateCached } from '../src/services/requestCache';

it('joins a running load, keeps the last answer through a failed reload, and rolls a local change back', async () => {
  let calls = 0;
  const load = async () => `answer ${++calls}`;
  await Promise.all([loadCached('host:a', load), loadCached('host:a', load)]);
  expect(calls).toBe(1);
  expect(cachedData('host:a')).toBe('answer 1');

  await loadCached('host:a', () => Promise.reject(new Error('offline')));
  expect(cachedData('host:a')).toBe('answer 1');

  const rollback = updateCached<string>('host:a', () => 'renamed');
  expect(cachedData('host:a')).toBe('renamed');
  rollback();
  expect(cachedData('host:a')).toBe('answer 1');

  clearCached('host:');
  expect(cachedData('host:a')).toBeUndefined();
});

it('fences a revoked request and rollback even when a replacement uses the same key', async () => {
  const key = 'host:catalog';
  const rollback = updateCached(key, () => 'private');
  let finish!: (answer: string) => void;
  const pending = loadCached(
    key,
    () =>
      new Promise<string>((resolve) => {
        finish = resolve;
      }),
  );
  await Promise.resolve();
  clearCached('host:');
  await loadCached(key, async () => 'replacement');
  finish('revoked');
  await pending;
  rollback();
  expect(cachedData(key)).toBe('replacement');
  clearCached('host:');
});

it('evicts least recently used entries by count and serialized UTF-8 size', () => {
  for (let i = 0; i < 128; i++) updateCached('row:' + i, () => i);
  expect(cachedData('row:0')).toBe(0);
  updateCached('row:128', () => 128);
  expect(cachedData('row:1')).toBeUndefined();
  expect(cachedData('row:0')).toBe(0);
  const value = '界'.repeat(800_000);
  updateCached('row:a', () => value);
  updateCached('row:b', () => value);
  expect(cachedData('row:a')).toBeUndefined();
  expect(cachedData('row:b')).toBe(value);
  clearCached('row:');
});

it('revalidates after 30 seconds without refreshing stale data on errors', async () => {
  vi.useFakeTimers();
  try {
    await loadCached('ttl', async () => 'answer');
    vi.advanceTimersByTime(29_999);
    expect(cachedData('ttl')).toBe('answer');
    vi.advanceTimersByTime(1);
    expect(cachedData('ttl')).toBeUndefined();
    await loadCached('ttl', async () => Promise.reject(new Error('offline')));
    expect(cachedData('ttl')).toBeUndefined();
    vi.advanceTimersByTime(270_000);
    updateCached('ttl', (value) => {
      expect(value).toBeUndefined();
      return 'fresh';
    });
  } finally {
    clearCached('ttl');
    vi.useRealTimers();
  }
});
