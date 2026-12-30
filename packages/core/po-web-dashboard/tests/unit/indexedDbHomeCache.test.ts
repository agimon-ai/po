import { expect, it, vi } from 'vitest';

import type { CachedHomeEntry } from '../../src/web/lib/homeReadState';
import { bindAccountRelay } from '../../src/web/lib/hostIdentity';
import { createIndexedDbHomeCache } from '../../src/web/lib/indexedDbHomeCache';

it('separates direct and relay Home writes and refuses stale or unverified reads', async () => {
  const host = '01234567-89ab-cdef-0123-456789abcdef';
  const key = JSON.stringify(['owner', host, 'query']);
  const entry = { query: key, savedAt: 1 } as CachedHomeEntry;
  const put = vi.fn();
  const get = vi.fn(() => {
    const request = { result: { entry }, onsuccess: () => {} };
    queueMicrotask(() => request.onsuccess());
    return request;
  });
  const factory = {
    open() {
      const result = {
        transaction() {
          const tx = { objectStore: () => ({ put, get }), oncomplete: () => {} };
          queueMicrotask(() => queueMicrotask(() => tx.oncomplete()));
          return tx;
        },
      };
      const request = { result, onsuccess: () => {} };
      queueMicrotask(() => request.onsuccess());
      return request;
    },
  };
  const cache = createIndexedDbHomeCache(factory as unknown as IDBFactory);
  await cache.write(key, entry);
  expect(put.mock.calls[0]?.[1]).toEqual(['direct', key]);
  const acme = { issuer: 'https://example.com', userId: 'u', orgId: 'acme', generation: 1, grantEpoch: 'grant' };
  bindAccountRelay(host, acme);
  await cache.write(key, entry);
  const pending = cache.read(key);
  bindAccountRelay(host, { ...acme, orgId: 'other' });
  expect(await pending).toBeUndefined();
  await cache.write(key, entry);
  expect(put.mock.calls[1]?.[1]).not.toEqual(put.mock.calls[2]?.[1]);
  expect(put.mock.calls[1]?.[1]).not.toEqual(put.mock.calls[0]?.[1]);
  bindAccountRelay(host, null);
  await cache.write(key, entry);
  expect(await cache.read(key)).toBeUndefined();
  expect(put).toHaveBeenCalledTimes(3);
  expect(get).toHaveBeenCalledOnce();
});
