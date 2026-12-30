import { describe, expect, it, vi } from 'vitest';

import { BoundedKeySet } from '../../src/services/boundedKeySet';
import {
  DEFAULT_FILE_SYSTEM_RETRY_DELAYS_MS,
  delayForFileSystemRetry,
  isRetryableFileSystemError,
  runFileSystemOperationWithRetry,
  runFileSystemOperationWithRetryAsync,
} from '../../src/services/fileSystemRetry';
import { LruCache } from '../../src/services/lruCache';
import { describeVersionedFailure, parseVersioned } from '../../src/services/versioned';
function errorWithCode(code: string): NodeJS.ErrnoException {
  const error = new Error(code) as NodeJS.ErrnoException;
  error.code = code;
  return error;
}

describe('LruCache', () => {
  it('rejects a capacity below one', () => {
    expect(() => new LruCache(0)).toThrow(/at least 1/);
    expect(() => new LruCache(1.5)).toThrow(/integer/);
  });

  it('evicts the least recently used entry, not the oldest inserted', () => {
    const cache = new LruCache<string, number>(2);
    cache.set('a', 1);
    cache.set('b', 2);

    // Reading 'a' makes 'b' the eviction candidate even though 'a' went in first.
    expect(cache.get('a')).toBe(1);
    cache.set('c', 3);

    expect(cache.has('a')).toBe(true);
    expect(cache.has('b')).toBe(false);
    expect(cache.has('c')).toBe(true);
  });

  it('is the fix for the predecessor cache degenerating past its cap', () => {
    // FIFO eviction at the cap evicts the entry that is about to be read again.
    // Under LRU a repeatedly-read key survives an unbounded stream of new keys.
    const cache = new LruCache<string, number>(50);
    cache.set('hot', 1);
    for (let index = 0; index < 500; index++) {
      cache.set(`cold-${index}`, index);
      expect(cache.get('hot')).toBe(1);
    }

    expect(cache.size).toBe(50);
    expect(cache.get('hot')).toBe(1);
  });

  it('keeps size at the cap and reports order from oldest', () => {
    const cache = new LruCache<string, number>(3);
    for (const key of ['a', 'b', 'c', 'd']) cache.set(key, 1);

    expect(cache.size).toBe(3);
    expect(cache.keysFromOldest()).toEqual(['b', 'c', 'd']);
  });

  it('replaces a value without growing, and refreshes recency', () => {
    const cache = new LruCache<string, number>(2);
    cache.set('a', 1);
    cache.set('b', 2);
    cache.set('a', 99);

    expect(cache.size).toBe(2);
    expect(cache.get('a')).toBe(99);

    cache.set('c', 3);
    expect(cache.has('b')).toBe(false);
  });

  it('supports miss, delete and clear', () => {
    const cache = new LruCache<string, number>(2);
    expect(cache.get('missing')).toBeUndefined();

    cache.set('a', 1);
    expect(cache.delete('a')).toBe(true);
    expect(cache.delete('a')).toBe(false);

    cache.set('b', 2);
    cache.clear();
    expect(cache.size).toBe(0);
  });
});

describe('BoundedKeySet', () => {
  it('rejects a capacity below one', () => {
    expect(() => new BoundedKeySet(0)).toThrow(/at least 1/);
  });

  it('reports whether a key was newly added', () => {
    const seen = new BoundedKeySet<string>(4);
    expect(seen.add('a')).toBe(true);
    expect(seen.add('a')).toBe(false);
    expect(seen.size).toBe(1);
  });

  it('evicts the oldest key rather than growing without bound', () => {
    const seen = new BoundedKeySet<string>(3);
    for (const key of ['a', 'b', 'c', 'd']) seen.add(key);

    expect(seen.size).toBe(3);
    expect(seen.has('a')).toBe(false);
    expect(seen.has('d')).toBe(true);
  });

  it('stays bounded across a long event stream', () => {
    const seen = new BoundedKeySet<number>(100);
    for (let index = 0; index < 10_000; index++) seen.add(index);

    expect(seen.size).toBe(100);
  });

  it('supports delete and clear', () => {
    const seen = new BoundedKeySet<string>(2);
    seen.add('a');
    expect(seen.delete('a')).toBe(true);
    expect(seen.delete('a')).toBe(false);

    seen.add('b');
    seen.clear();
    expect(seen.size).toBe(0);
  });
});

describe('parseVersioned', () => {
  it('accepts a supported version', () => {
    const result = parseVersioned<{ version: number; id: string }>({ version: 1, id: 'a' }, [1]);
    expect(result).toEqual({ ok: true, value: { version: 1, id: 'a' } });
  });

  it.each([
    ['a non-object', 'nope', 'not-an-object'],
    ['null', null, 'not-an-object'],
    ['an array', [], 'not-an-object'],
    ['a missing version', { id: 'a' }, 'missing-version'],
    ['a non-integer version', { version: 1.5 }, 'missing-version'],
    ['a string version', { version: '1' }, 'missing-version'],
  ])('rejects %s', (_label, value, reason) => {
    const result = parseVersioned(value, [1]);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.failure.reason).toBe(reason);
  });

  it('reports the version it found when unsupported', () => {
    const result = parseVersioned({ version: 9 }, [1, 2]);
    expect(result).toEqual({ ok: false, failure: { reason: 'unsupported-version', found: 9 } });
  });

  it('accepts any of several supported versions', () => {
    expect(parseVersioned({ version: 2 }, [1, 2]).ok).toBe(true);
  });

  it('describes each failure for logs', () => {
    expect(describeVersionedFailure({ reason: 'not-an-object' }, 'status.json')).toMatch(/not an object/);
    expect(describeVersionedFailure({ reason: 'missing-version' }, 'status.json')).toMatch(/no integer version/);
    expect(describeVersionedFailure({ reason: 'unsupported-version', found: 4 }, 'status.json')).toMatch(
      /unsupported version 4/,
    );
  });
});

describe('file system retry', () => {
  it('classifies only contention codes as retryable', () => {
    for (const code of ['EACCES', 'EBUSY', 'EPERM']) {
      expect(isRetryableFileSystemError(errorWithCode(code))).toBe(true);
    }
    for (const code of ['ENOENT', 'ENOTDIR', 'EISDIR']) {
      expect(isRetryableFileSystemError(errorWithCode(code))).toBe(false);
    }
    expect(isRetryableFileSystemError(new Error('no code'))).toBe(false);
    expect(isRetryableFileSystemError(undefined)).toBe(false);
  });

  it('retries a contended operation until it succeeds', () => {
    const waits: number[] = [];
    let attempts = 0;
    const result = runFileSystemOperationWithRetry(
      () => {
        attempts++;
        if (attempts < 3) throw errorWithCode('EBUSY');
        return 'done';
      },
      { retryDelaysMs: [1, 2, 3], wait: (delayMs) => waits.push(delayMs) },
    );

    expect(result).toBe('done');
    expect(waits).toEqual([1, 2]);
  });

  it('rethrows immediately for a non-retryable code', () => {
    let attempts = 0;
    expect(() =>
      runFileSystemOperationWithRetry(
        () => {
          attempts++;
          throw errorWithCode('ENOENT');
        },
        { retryDelaysMs: [1, 2], wait: () => undefined },
      ),
    ).toThrow(/ENOENT/);
    expect(attempts).toBe(1);
  });

  it('gives up once the delay list is exhausted', () => {
    let attempts = 0;
    expect(() =>
      runFileSystemOperationWithRetry(
        () => {
          attempts++;
          throw errorWithCode('EPERM');
        },
        { retryDelaysMs: [1, 2], wait: () => undefined },
      ),
    ).toThrow(/EPERM/);
    expect(attempts).toBe(3);
  });

  it('retries asynchronously without blocking', async () => {
    const waits: number[] = [];
    let attempts = 0;
    const result = await runFileSystemOperationWithRetryAsync(
      () => {
        attempts++;
        if (attempts < 2) throw errorWithCode('EACCES');
        return Promise.resolve('async-done');
      },
      { retryDelaysMs: [1], wait: async (delayMs) => void waits.push(delayMs) },
    );

    expect(result).toBe('async-done');
    expect(waits).toEqual([1]);
  });

  it('propagates a non-retryable async failure', async () => {
    await expect(
      runFileSystemOperationWithRetryAsync(
        () => {
          throw errorWithCode('ENOENT');
        },
        { retryDelaysMs: [1], wait: async () => undefined },
      ),
    ).rejects.toThrow(/ENOENT/);
  });

  it('resolves immediately for a non-positive delay', async () => {
    await expect(delayForFileSystemRetry(0)).resolves.toBeUndefined();
  });

  it('schedules a real timer for a positive delay', async () => {
    vi.useFakeTimers();
    try {
      let settled = false;
      const pending = delayForFileSystemRetry(50).then(() => {
        settled = true;
      });
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(50);
      await pending;
      expect(settled).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('exposes a backoff that grows', () => {
    const delays = [...DEFAULT_FILE_SYSTEM_RETRY_DELAYS_MS];
    expect(delays[0]).toBe(10);
    for (let index = 1; index < delays.length; index++) {
      expect(delays[index]!).toBeGreaterThan(delays[index - 1]!);
    }
  });
});
