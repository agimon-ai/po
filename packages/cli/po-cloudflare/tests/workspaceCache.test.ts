import { describe, expect, it, vi } from 'vitest';

import { PoWorkspaceObject } from '../src/composition/poWorkspaceObject';
import {
  purgePrefixesFor,
  workspaceBlobKey,
  workspaceCacheObjectKey,
  workspaceCachePrefix,
} from '../src/composition/r2Keys';
import { createCloudflareWorkspaceCacheFactory } from '../src/composition/workspaceCache';
import { PoWorkspaceCacheError } from '../src/dataTypes/workspaceCacheErrors';
import { fileFixture } from './support/fileFixture';

vi.mock('cloudflare:workers', () => ({
  DurableObject: class {
    constructor(
      readonly ctx: unknown,
      readonly env: unknown,
    ) {}
  },
}));

const DIGEST_A = 'a'.repeat(64);
const DIGEST_B = 'b'.repeat(64);
const FP_1 = '1'.repeat(64);
const FP_2 = '2'.repeat(64);

function makeR2Bucket() {
  const objects = new Map<string, { bytes: Uint8Array; httpMetadata?: { contentType?: string } }>();
  const deleted: string[] = [];
  const bucket = {
    objects,
    deleted,
    put: vi.fn(async (key: string, value: Uint8Array, options?: { httpMetadata?: { contentType?: string } }) => {
      const copy = new Uint8Array(value.byteLength);
      copy.set(value);
      objects.set(key, { bytes: copy, httpMetadata: options?.httpMetadata });
    }),
    get: vi.fn(async (key: string) => {
      const entry = objects.get(key);
      if (!entry) return null;
      return {
        arrayBuffer: async () => entry.bytes.slice().buffer,
        httpMetadata: entry.httpMetadata,
      };
    }),
    delete: vi.fn(async (keys: string | string[]) => {
      const list = Array.isArray(keys) ? keys : [keys];
      for (const k of list) {
        objects.delete(k);
        deleted.push(k);
      }
    }),
    list: vi.fn(async () => ({ objects: [], truncated: false })),
  };
  return bucket;
}

function makeWorkspaceFixture(org = 'org-1', workspaceId = 'ws-1', sharedBucket = makeR2Bucket()) {
  const { storage } = fileFixture();
  const tx = { get: vi.fn(), put: vi.fn(), setAlarm: vi.fn(), deleteAlarm: vi.fn() };
  Object.assign(storage, { transaction: (fn: (txn: typeof tx) => unknown) => fn(tx) });
  const open = () =>
    new PoWorkspaceObject(
      { storage, id: `${org}/${workspaceId}` } as unknown as ConstructorParameters<typeof PoWorkspaceObject>[0],
      {
        PO_OWNER: { idFromName: (id: string) => id, get: () => ({ drainJobRefs: async () => {} }) },
        PO_WORKSPACES: { idFromName: (id: string) => id },
        PO_ARTIFACTS: sharedBucket,
        PO_SESSIONS: { idFromName: (id: string) => id, get: () => ({ purgeHostedSession: async () => 'purged' }) },
      } as unknown as ConstructorParameters<typeof PoWorkspaceObject>[1],
    );
  return { org, workspaceId, storage, bucket: sharedBucket, open, workspace: open() };
}

const activeTrue = () => true;
const noopOwn = (_dispose: () => void) => {};

describe('r2Keys workspace cache layout', () => {
  it('builds validated sharded object keys disjoint from blobs and sessions', () => {
    const prefix = workspaceCachePrefix('org-1', 'ws-1');
    expect(prefix).toBe('v2/orgs/org-1/workspaces/ws-1/cache/v1/');
    const key = workspaceCacheObjectKey('org-1', 'ws-1', DIGEST_A);
    expect(key).toBe(`v2/orgs/org-1/workspaces/ws-1/cache/v1/objects/aa/aa/${DIGEST_A}`);
    expect(key.startsWith(prefix)).toBe(true);
    expect(key).not.toContain('/blobs/');
    expect(key).not.toContain('/sessions/');
    expect(workspaceBlobKey('org-1', 'ws-1', '12345678-1234-4123-8123-123456789abc').startsWith(prefix)).toBe(false);

    const purge = purgePrefixesFor('v2', 'hosted', 'workspace', { orgId: 'org-1', workspaceId: 'ws-1' });
    expect(purge.some((p) => p.bucket === 'PO_ARTIFACTS' && prefix.startsWith(p.prefix))).toBe(true);
  });

  it('rejects invalid digests and IDs', () => {
    expect(() => workspaceCacheObjectKey('org-1', 'ws-1', 'not-a-sha')).toThrow('Invalid workspace cache digest');
    expect(() => workspaceCacheObjectKey('org-1', 'ws-1', 'A'.repeat(64))).toThrow('Invalid workspace cache digest');
    expect(() => workspaceCacheObjectKey('org-1', 'ws-1', '../' + 'a'.repeat(61))).toThrow(
      'Invalid workspace cache digest',
    );
    expect(() => workspaceCachePrefix('org/bad', 'ws-1')).toThrow('Invalid R2 identifier');
  });
});

describe('Cloudflare workspace cache', () => {
  it('reuses cached entries across sessions and restarts within the same workspace', async () => {
    const fx = makeWorkspaceFixture();
    const factoryA = createCloudflareWorkspaceCacheFactory({
      org: fx.org,
      workspaceId: fx.workspaceId,
      bucket: fx.bucket as unknown as R2Bucket,
      workspace: () => fx.workspace,
    });
    const sessionA = factoryA.forCaller('@agimon-ai/po-style-system', activeTrue, noopOwn);
    const key = { namespace: 'story-thumbnails', version: 1, fingerprint: FP_1 };
    const input = new Uint8Array([1, 2, 3, 4, 5]);

    const stored = await sessionA.put(key, {
      bytes: input,
      contentType: 'image/webp',
      metadata: JSON.stringify({ width: 144, height: 92 }),
    });
    expect(stored.hit).toBe(false);
    expect(stored.byteLength).toBe(5);
    expect(stored.digest).toMatch(/^[a-f0-9]{64}$/u);

    // Mutate input and returned bytes to verify defensive detachment.
    input[0] = 99;
    stored.bytes[1] = 88;

    // Second session + fresh PoWorkspaceObject instance simulating host restart.
    const restartedWorkspace = fx.open();
    const factoryB = createCloudflareWorkspaceCacheFactory({
      org: fx.org,
      workspaceId: fx.workspaceId,
      bucket: fx.bucket as unknown as R2Bucket,
      workspace: () => restartedWorkspace,
    });
    const sessionB = factoryB.forCaller('@agimon-ai/po-style-system', activeTrue, noopOwn);
    const hit = await sessionB.get(key);
    expect(hit).toBeDefined();
    expect(hit!.hit).toBe(true);
    expect(hit!.digest).toBe(stored.digest);
    expect(hit!.contentType).toBe('image/webp');
    expect(hit!.metadata).toBe(JSON.stringify({ width: 144, height: 92 }));
    expect(Array.from(hit!.bytes)).toEqual([1, 2, 3, 4, 5]);

    await factoryA.close();
    await factoryB.close();
  });

  it('isolates different workspaces and different calling packages', async () => {
    const sharedBucket = makeR2Bucket();
    const ws1 = makeWorkspaceFixture('org-1', 'ws-1', sharedBucket);
    const ws2 = makeWorkspaceFixture('org-1', 'ws-2', sharedBucket);
    const key = { namespace: 'thumbs', version: 1, fingerprint: FP_1 };

    const f1 = createCloudflareWorkspaceCacheFactory({
      org: ws1.org,
      workspaceId: ws1.workspaceId,
      bucket: sharedBucket as unknown as R2Bucket,
      workspace: () => ws1.workspace,
    });
    const f2 = createCloudflareWorkspaceCacheFactory({
      org: ws2.org,
      workspaceId: ws2.workspaceId,
      bucket: sharedBucket as unknown as R2Bucket,
      workspace: () => ws2.workspace,
    });

    const pkgA = f1.forCaller('pkg-alpha', activeTrue, noopOwn);
    const pkgB = f1.forCaller('pkg-beta', activeTrue, noopOwn);
    const otherWsPkgA = f2.forCaller('pkg-alpha', activeTrue, noopOwn);

    await pkgA.put(key, { bytes: new Uint8Array([10, 20]), contentType: 'application/octet-stream' });
    // Storing identical bytes with a different MIME type in another package keeps each entry's own contentType.
    await pkgB.put(
      { namespace: 'other', version: 1, fingerprint: FP_2 },
      { bytes: new Uint8Array([10, 20]), contentType: 'image/png' },
    );
    expect((await pkgA.get(key))?.contentType).toBe('application/octet-stream');
    expect((await pkgB.get({ namespace: 'other', version: 1, fingerprint: FP_2 }))?.contentType).toBe('image/png');

    expect(await pkgB.get(key)).toBeUndefined();
    expect(await otherWsPkgA.get(key)).toBeUndefined();
    await pkgB.invalidate(key);
    expect((await pkgA.get(key))?.hit).toBe(true);

    await f1.close();
    await f2.close();
  });

  it('coalesces concurrent getOrCompute calls and supports partial cancellation', async () => {
    const fx = makeWorkspaceFixture();
    const factory = createCloudflareWorkspaceCacheFactory({
      org: fx.org,
      workspaceId: fx.workspaceId,
      bucket: fx.bucket as unknown as R2Bucket,
      workspace: () => fx.workspace,
    });
    const cache = factory.forCaller('pkg-alpha', activeTrue, noopOwn);
    const key = { namespace: 'thumbs', version: 1, fingerprint: FP_1 };
    const gate = Promise.withResolvers<Uint8Array>();
    const produce = vi.fn(async (signal: AbortSignal) => {
      const bytes = await gate.promise;
      if (signal.aborted) throw new Error('producer aborted');
      return { bytes, contentType: 'image/webp' };
    });

    const ac1 = new AbortController();
    const ac2 = new AbortController();
    const p1 = cache.getOrCompute(key, produce, { signal: ac1.signal });
    const p2 = cache.getOrCompute(key, produce, { signal: ac2.signal });

    await new Promise((r) => setTimeout(r, 10));
    expect(produce).toHaveBeenCalledTimes(1);

    // Abort only the first caller; the producer must keep running for caller 2.
    ac1.abort(new Error('caller-1-cancelled'));
    await expect(p1).rejects.toMatchObject({ code: 'aborted' });

    gate.resolve(new Uint8Array([7, 8, 9]));
    const res2 = await p2;
    expect(res2.hit).toBe(false);
    expect(Array.from(res2.bytes)).toEqual([7, 8, 9]);

    // Subsequent read hits cache without calling produce again.
    const res3 = await cache.getOrCompute(key, produce);
    expect(res3.hit).toBe(true);
    expect(produce).toHaveBeenCalledTimes(1);

    await factory.close();
  });

  it('does not poison future calls when producer fails and propagates producer errors', async () => {
    const fx = makeWorkspaceFixture();
    const factory = createCloudflareWorkspaceCacheFactory({
      org: fx.org,
      workspaceId: fx.workspaceId,
      bucket: fx.bucket as unknown as R2Bucket,
      workspace: () => fx.workspace,
    });
    const cache = factory.forCaller('pkg-alpha', activeTrue, noopOwn);
    const key = { namespace: 'thumbs', version: 1, fingerprint: FP_1 };

    await expect(
      cache.getOrCompute(key, async () => {
        throw new Error('render boom');
      }),
    ).rejects.toThrow('render boom');

    const ok = await cache.getOrCompute(key, async () => ({
      bytes: new Uint8Array([42]),
      contentType: 'application/octet-stream',
    }));
    expect(Array.from(ok.bytes)).toEqual([42]);
    await factory.close();
  });

  it('disables persistence when maxBytes is 0 and skips persistence when cacheable is false', async () => {
    const fx = makeWorkspaceFixture();
    const disabled = createCloudflareWorkspaceCacheFactory({
      org: fx.org,
      workspaceId: fx.workspaceId,
      bucket: fx.bucket as unknown as R2Bucket,
      workspace: () => fx.workspace,
      config: { maxBytes: 0 },
    });
    const disabledCache = disabled.forCaller('pkg-alpha', activeTrue, noopOwn);
    const key = { namespace: 'thumbs', version: 1, fingerprint: FP_1 };

    const putRes = await disabledCache.put(key, { bytes: new Uint8Array([1, 2]), contentType: 'image/png' });
    expect(putRes.hit).toBe(false);
    expect(fx.bucket.put).not.toHaveBeenCalled();
    expect(await disabledCache.get(key)).toBeUndefined();

    const enabled = createCloudflareWorkspaceCacheFactory({
      org: fx.org,
      workspaceId: fx.workspaceId,
      bucket: fx.bucket as unknown as R2Bucket,
      workspace: () => fx.workspace,
    });
    const enabledCache = enabled.forCaller('pkg-alpha', activeTrue, noopOwn);
    const uncached = await enabledCache.put(key, {
      bytes: new Uint8Array([3, 4]),
      contentType: 'image/png',
      cacheable: false,
    });
    expect(uncached.hit).toBe(false);
    expect(fx.bucket.put).not.toHaveBeenCalled();
    expect(await enabledCache.get(key)).toBeUndefined();

    await disabled.close();
    await enabled.close();
  });

  it('evicts TTL-expired and LRU entries down to <= 80% of maxBytes and deletes retired R2 objects', async () => {
    const fx = makeWorkspaceFixture();
    let clock = 1_700_000_000_000;
    const factory = createCloudflareWorkspaceCacheFactory({
      org: fx.org,
      workspaceId: fx.workspaceId,
      bucket: fx.bucket as unknown as R2Bucket,
      workspace: () => fx.workspace,
      config: { maxBytes: 2500, maxObjectBytes: 1500, idleTtlDays: 7 },
      now: () => clock,
    });
    const cache = factory.forCaller('pkg-alpha', activeTrue, noopOwn);

    const k1 = { namespace: 'thumbs', version: 1, fingerprint: '1'.repeat(64) };
    const k2 = { namespace: 'thumbs', version: 1, fingerprint: '2'.repeat(64) };
    const k3 = { namespace: 'thumbs', version: 1, fingerprint: '3'.repeat(64) };

    await cache.put(k1, { bytes: new Uint8Array(1000).fill(1), contentType: 'application/octet-stream' });
    clock += 1000;
    await cache.put(k2, { bytes: new Uint8Array(1000).fill(2), contentType: 'application/octet-stream' });
    clock += 1000;
    // Exceeds maxBytes (3000 > 2500) -> evicts oldest entries until <= 2000 (80% of 2500).
    await cache.put(k3, { bytes: new Uint8Array(1000).fill(3), contentType: 'application/octet-stream' });

    expect(await cache.get(k1)).toBeUndefined();
    expect((await cache.get(k2))?.hit).toBe(true);
    expect((await cache.get(k3))?.hit).toBe(true);
    expect(fx.bucket.deleted).toHaveLength(1);

    // Advance past idleTtlDays -> k3 expires on read.
    clock += 8 * 86_400_000;
    expect(await cache.get(k3)).toBeUndefined();

    await factory.close();
  });

  it('rejects oversized objects with value_too_large and validates keys', async () => {
    const fx = makeWorkspaceFixture();
    const factory = createCloudflareWorkspaceCacheFactory({
      org: fx.org,
      workspaceId: fx.workspaceId,
      bucket: fx.bucket as unknown as R2Bucket,
      workspace: () => fx.workspace,
      config: { maxBytes: 4096, maxObjectBytes: 1024 },
    });
    const cache = factory.forCaller('pkg-alpha', activeTrue, noopOwn);

    await expect(
      cache.put(
        { namespace: 'thumbs', version: 1, fingerprint: FP_1 },
        { bytes: new Uint8Array(2048), contentType: 'application/octet-stream' },
      ),
    ).rejects.toMatchObject({ code: 'value_too_large' });

    await expect(cache.get({ namespace: 'BAD/NS', version: 1, fingerprint: FP_1 })).rejects.toBeInstanceOf(
      PoWorkspaceCacheError,
    );
    await expect(cache.get({ namespace: 'thumbs', version: 0, fingerprint: FP_1 })).rejects.toMatchObject({
      code: 'invalid_key',
    });

    await factory.close();
  });

  it('self-heals missing R2 objects without clobbering concurrent newer digests', async () => {
    const fx = makeWorkspaceFixture();
    const factory = createCloudflareWorkspaceCacheFactory({
      org: fx.org,
      workspaceId: fx.workspaceId,
      bucket: fx.bucket as unknown as R2Bucket,
      workspace: () => fx.workspace,
    });
    const cache = factory.forCaller('pkg-alpha', activeTrue, noopOwn);
    const key = { namespace: 'thumbs', version: 1, fingerprint: FP_1 };

    // Corrupt R2 payload (same byte length, different content) -> SHA-256 verification fails and prunes entry.
    const corruptStored = await cache.put(key, { bytes: new Uint8Array([9, 8, 7]), contentType: 'image/webp' });
    const corruptR2Key = workspaceCacheObjectKey(fx.org, fx.workspaceId, corruptStored.digest);
    fx.bucket.objects.set(corruptR2Key, {
      bytes: new Uint8Array([9, 8, 0]),
      httpMetadata: { contentType: 'image/webp' },
    });
    expect(await cache.get(key)).toBeUndefined();
    expect(fx.storage.sql.exec('SELECT * FROM ws_cache_entries').toArray()).toEqual([]);

    const stored = await cache.put(key, { bytes: new Uint8Array([9, 8, 7]), contentType: 'image/webp' });
    // Simulate out-of-band R2 object loss.
    fx.bucket.objects.delete(workspaceCacheObjectKey(fx.org, fx.workspaceId, stored.digest));
    expect(await cache.get(key)).toBeUndefined();
    expect(fx.storage.sql.exec('SELECT * FROM ws_cache_entries').toArray()).toEqual([]);

    // Verify pruneDigest checks expectedDigest before deleting.
    await fx.workspace.cachePut(fx.org, fx.workspaceId, 'pkg-alpha', key, {
      digest: DIGEST_B,
      byteLength: 3,
      contentType: 'image/webp',
    });
    await fx.workspace.cachePruneDigest(fx.org, fx.workspaceId, 'pkg-alpha', key, DIGEST_A);
    expect(fx.storage.sql.exec('SELECT digest FROM ws_cache_entries').toArray()).toEqual([{ digest: DIGEST_B }]);

    await factory.close();
  });

  it('revokes handles immediately on caller deactivation and clears cache tables on workspace purge', async () => {
    const fx = makeWorkspaceFixture();
    const factory = createCloudflareWorkspaceCacheFactory({
      org: fx.org,
      workspaceId: fx.workspaceId,
      bucket: fx.bucket as unknown as R2Bucket,
      workspace: () => fx.workspace,
    });
    let dispose: (() => void) | undefined;
    const handle = factory.forCaller(
      'pkg-alpha',
      () => true,
      (fn) => {
        dispose = fn;
      },
    );
    const key = { namespace: 'thumbs', version: 1, fingerprint: FP_2 };
    await handle.put(key, { bytes: new Uint8Array([1, 2, 3]), contentType: 'application/octet-stream' });

    dispose?.();
    await expect(handle.get(key)).rejects.toMatchObject({ code: 'storage_unavailable' });

    // Workspace purge deletes ws_cache_* tables and fences subsequent RPC calls.
    await fx.workspace.purge(fx.org, fx.workspaceId, []);
    expect(fx.storage.sql.exec('SELECT * FROM ws_cache_entries').toArray()).toEqual([]);
    expect(fx.storage.sql.exec('SELECT * FROM ws_cache_objects').toArray()).toEqual([]);
    await expect(fx.workspace.cacheGet(fx.org, fx.workspaceId, 'pkg-alpha', key)).rejects.toThrow('Workspace deleted');
    await expect(fx.workspace.cacheGet(fx.org, 'wrong-ws', 'pkg-alpha', key)).rejects.toThrow('Wrong workspace');

    await factory.close();
  });
});
