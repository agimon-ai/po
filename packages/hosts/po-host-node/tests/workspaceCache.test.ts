import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  computeWorkspaceKey,
  createNodePlatform,
  ensureWorkspaceCacheDirectories,
  objectPathForDigest,
  openNodeWorkspaceCache,
  resolveWorkspaceCachePaths,
  WorkspaceCacheError,
  WorkspaceCacheStore,
} from '../src/exports';

const FP_A = 'a'.repeat(64);
const FP_B = 'b'.repeat(64);
const FP_C = 'c'.repeat(64);
const FP_D = 'd'.repeat(64);

function bytesOf(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function key(fingerprint: string, namespace = 'thumbnails', version = 1) {
  return { namespace, version, fingerprint };
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('Node workspace content-addressable cache', () => {
  let poHome: string;

  beforeEach(async () => {
    poHome = await mkdtemp(path.join(os.tmpdir(), 'po-ws-cache-test-'));
  });

  afterEach(async () => {
    await rm(poHome, { recursive: true, force: true });
  });

  it('persists entries across reopen, deduplicates identical bytes, and returns detached copies', async () => {
    const factory1 = await openNodeWorkspaceCache({ poHomeDirectory: poHome, workspaceId: 'ws-1' });
    const cache1 = factory1.forCaller(
      '@agimon-ai/pkg-a',
      () => true,
      () => {},
    );

    const original = bytesOf('hello-webp-bytes');
    const expectedDigest = sha256(original);

    const putResult = await cache1.put(key(FP_A), {
      bytes: original,
      contentType: 'image/webp',
      metadata: JSON.stringify({ w: 144, h: 92 }),
    });

    expect(putResult.hit).toBe(false);
    expect(putResult.digest).toBe(expectedDigest);
    expect(putResult.byteLength).toBe(original.byteLength);
    expect(putResult.metadata).toBe(JSON.stringify({ w: 144, h: 92 }));

    // Mutate caller input buffer and returned buffer.
    original[0] = 0x00;
    putResult.bytes[1] = 0x00;

    // Store same content under another key (content-addressable deduplication).
    await cache1.put(key(FP_B), {
      bytes: bytesOf('hello-webp-bytes'),
      contentType: 'image/webp',
    });

    await factory1.close();

    // Reopen fresh factory (simulating host restart).
    const factory2 = await openNodeWorkspaceCache({ poHomeDirectory: poHome, workspaceId: 'ws-1' });
    const cache2 = factory2.forCaller(
      '@agimon-ai/pkg-a',
      () => true,
      () => {},
    );

    const hitA = await cache2.get(key(FP_A));
    expect(hitA).toBeDefined();
    expect(hitA!.hit).toBe(true);
    expect(new TextDecoder().decode(hitA!.bytes)).toBe('hello-webp-bytes');
    expect(hitA!.metadata).toBe(JSON.stringify({ w: 144, h: 92 }));

    // Mutate hit bytes and confirm subsequent read is unaffected.
    hitA!.bytes[0] = 0xff;
    const hitA2 = await cache2.get(key(FP_A));
    expect(new TextDecoder().decode(hitA2!.bytes)).toBe('hello-webp-bytes');

    // Invalidating FP_A leaves FP_B intact because ref_count > 0.
    await cache2.invalidate(key(FP_A));
    expect(await cache2.get(key(FP_A))).toBeUndefined();
    const hitB = await cache2.get(key(FP_B));
    expect(hitB).toBeDefined();
    expect(new TextDecoder().decode(hitB!.bytes)).toBe('hello-webp-bytes');

    await factory2.close();
  });

  it('isolates workspaces and calling package namespaces', async () => {
    const ws1 = await openNodeWorkspaceCache({ poHomeDirectory: poHome, workspaceId: 'workspace-one' });
    const ws2 = await openNodeWorkspaceCache({ poHomeDirectory: poHome, workspaceId: 'workspace-two' });

    const pkgA = ws1.forCaller(
      '@agimon-ai/pkg-a',
      () => true,
      () => {},
    );
    const pkgB = ws1.forCaller(
      '@agimon-ai/pkg-b',
      () => true,
      () => {},
    );
    const pkgAOtherWs = ws2.forCaller(
      '@agimon-ai/pkg-a',
      () => true,
      () => {},
    );

    await pkgA.put(key(FP_A), { bytes: bytesOf('secret-a'), contentType: 'text/plain' });

    expect(await pkgB.get(key(FP_A))).toBeUndefined();
    expect(await pkgAOtherWs.get(key(FP_A))).toBeUndefined();

    // Package B cannot invalidate Package A's entry.
    await pkgB.invalidate(key(FP_A));
    const stillThere = await pkgA.get(key(FP_A));
    expect(stillThere).toBeDefined();
    expect(new TextDecoder().decode(stillThere!.bytes)).toBe('secret-a');

    // Package B can store its own entry under the exact same key without overwriting A.
    await pkgB.put(key(FP_A), { bytes: bytesOf('value-b'), contentType: 'text/plain' });
    expect(new TextDecoder().decode((await pkgA.get(key(FP_A)))!.bytes)).toBe('secret-a');
    expect(new TextDecoder().decode((await pkgB.get(key(FP_A)))!.bytes)).toBe('value-b');

    expect(computeWorkspaceKey('workspace-one')).not.toBe(computeWorkspaceKey('workspace-two'));

    await ws1.close();
    await ws2.close();
  });

  it('validates keys, values, metadata size, and value_too_large ceiling', async () => {
    const factory = await openNodeWorkspaceCache({
      poHomeDirectory: poHome,
      workspaceId: 'ws-val',
      config: { maxBytes: 1024, maxObjectBytes: 64 },
    });
    const cache = factory.forCaller(
      '@agimon-ai/pkg-a',
      () => true,
      () => {},
    );

    await expect(cache.get({ namespace: 'BAD SPACE', version: 1, fingerprint: FP_A })).rejects.toMatchObject({
      code: 'invalid_key',
    });
    await expect(cache.get({ namespace: 'ok', version: 0, fingerprint: FP_A })).rejects.toMatchObject({
      code: 'invalid_key',
    });
    await expect(cache.get({ namespace: 'ok', version: 1, fingerprint: 'not-hex' })).rejects.toMatchObject({
      code: 'invalid_key',
    });
    await expect(cache.put(key(FP_A), { bytes: bytesOf('ok'), contentType: 'invalid mime' })).rejects.toMatchObject({
      code: 'invalid_value',
    });
    await expect(
      cache.put(key(FP_A), { bytes: bytesOf('ok'), contentType: 'text/plain', metadata: 'x'.repeat(4097) }),
    ).rejects.toMatchObject({ code: 'invalid_value' });
    await expect(
      cache.put(key(FP_A), { bytes: new Uint8Array(65), contentType: 'application/octet-stream' }),
    ).rejects.toMatchObject({ code: 'value_too_large' });

    await factory.close();
  });

  it('supports disabled persistence (maxBytes: 0) and cacheable: false without persisting', async () => {
    const disabled = await openNodeWorkspaceCache({
      poHomeDirectory: poHome,
      workspaceId: 'ws-disabled',
      config: { maxBytes: 0 },
    });
    const dc = disabled.forCaller(
      '@agimon-ai/pkg-a',
      () => true,
      () => {},
    );

    expect(await dc.get(key(FP_A))).toBeUndefined();
    const put = await dc.put(key(FP_A), { bytes: bytesOf('ephemeral'), contentType: 'text/plain' });
    expect(put.hit).toBe(false);
    expect(new TextDecoder().decode(put.bytes)).toBe('ephemeral');
    expect(await dc.get(key(FP_A))).toBeUndefined();

    let calls = 0;
    const computed = await dc.getOrCompute(key(FP_A), async () => {
      calls += 1;
      return { bytes: bytesOf('live'), contentType: 'text/plain' };
    });
    expect(computed.hit).toBe(false);
    expect(calls).toBe(1);
    await disabled.close();

    // Enabled cache with cacheable: false
    const enabled = await openNodeWorkspaceCache({ poHomeDirectory: poHome, workspaceId: 'ws-nocache' });
    const ec = enabled.forCaller(
      '@agimon-ai/pkg-a',
      () => true,
      () => {},
    );
    const res = await ec.getOrCompute(key(FP_B), async () => ({
      bytes: bytesOf('skip-store'),
      contentType: 'text/plain',
      cacheable: false,
    }));
    expect(res.hit).toBe(false);
    expect(new TextDecoder().decode(res.bytes)).toBe('skip-store');
    expect(await ec.get(key(FP_B))).toBeUndefined();
    await enabled.close();
  });

  it('coalesces concurrent getOrCompute calls with reference-counted abort and no error poisoning', async () => {
    const factory = await openNodeWorkspaceCache({ poHomeDirectory: poHome, workspaceId: 'ws-sf' });
    const cache = factory.forCaller(
      '@agimon-ai/pkg-a',
      () => true,
      () => {},
    );

    const gate = deferred<{ bytes: Uint8Array; contentType: string }>();
    const started = deferred<void>();
    let invocations = 0;
    let producerAborted = false;

    const c1 = new AbortController();
    const c2 = new AbortController();

    const p1 = cache.getOrCompute(
      key(FP_A),
      async (signal) => {
        invocations += 1;
        signal.addEventListener('abort', () => {
          producerAborted = true;
        });
        started.resolve();
        return gate.promise;
      },
      { signal: c1.signal },
    );

    const p2 = cache.getOrCompute(
      key(FP_A),
      async () => {
        invocations += 1;
        return { bytes: bytesOf('should-not-run'), contentType: 'text/plain' };
      },
      { signal: c2.signal },
    );

    // Ensure both callers have joined the single-flight entry before aborting caller 1.
    await started.promise;
    await Promise.resolve();

    // Abort caller 1 while caller 2 is still waiting: producer must keep running.
    c1.abort();
    await expect(p1).rejects.toMatchObject({ code: 'aborted' });
    expect(producerAborted).toBe(false);
    expect(invocations).toBe(1);

    gate.resolve({ bytes: bytesOf('coalesced'), contentType: 'text/plain' });
    const r2 = await p2;
    expect(r2.hit).toBe(false);
    expect(new TextDecoder().decode(r2.bytes)).toBe('coalesced');

    // Now abort when only one caller is waiting: producer aborts.
    const gate2 = deferred<{ bytes: Uint8Array; contentType: string }>();
    let secondProducerAborted = false;
    const c3 = new AbortController();
    const p3 = cache.getOrCompute(
      key(FP_B),
      async (signal) => {
        signal.addEventListener('abort', () => {
          secondProducerAborted = true;
          gate2.reject(new Error('stopped'));
        });
        return gate2.promise;
      },
      { signal: c3.signal },
    );
    c3.abort();
    await expect(p3).rejects.toMatchObject({ code: 'aborted' });
    expect(secondProducerAborted).toBe(true);

    // Producer failure must propagate distinctly and never poison subsequent calls.
    await expect(
      cache.getOrCompute(key(FP_C), async () => {
        throw new Error('render boom');
      }),
    ).rejects.toThrow('render boom');

    const retry = await cache.getOrCompute(key(FP_C), async () => ({
      bytes: bytesOf('recovered'),
      contentType: 'text/plain',
    }));
    expect(retry.hit).toBe(false);
    expect(new TextDecoder().decode(retry.bytes)).toBe('recovered');

    await factory.close();
  });

  it('evicts entries by idle TTL and bounded LRU down to 80% of maxBytes', async () => {
    let nowMs = 1_000_000;
    const factory = await openNodeWorkspaceCache({
      poHomeDirectory: poHome,
      workspaceId: 'ws-gc',
      config: { maxBytes: 250, maxObjectBytes: 200, idleTtlDays: 1 },
      now: () => nowMs,
    });
    const cache = factory.forCaller(
      '@agimon-ai/pkg-a',
      () => true,
      () => {},
    );

    // Store 3 x 100 bytes = 300 > maxBytes (250). Target = floor(250 * 0.8) = 200.
    await cache.put(key(FP_A), { bytes: new Uint8Array(100).fill(1), contentType: 'application/octet-stream' });
    nowMs += 100;
    await cache.put(key(FP_B), { bytes: new Uint8Array(100).fill(2), contentType: 'application/octet-stream' });
    nowMs += 100;
    await cache.put(key(FP_C), { bytes: new Uint8Array(100).fill(3), contentType: 'application/octet-stream' });

    // Give async GC a moment to settle.
    await new Promise((resolve) => setTimeout(resolve, 50));

    // Oldest (FP_A) should be evicted; newer entries remain.
    expect(await cache.get(key(FP_A))).toBeUndefined();
    expect(await cache.get(key(FP_B))).toBeDefined();
    expect(await cache.get(key(FP_C))).toBeDefined();

    // Advance past idleTtlDays (1 day).
    nowMs += 2 * 24 * 60 * 60 * 1000;
    expect(await cache.get(key(FP_B))).toBeUndefined();
    expect(await cache.get(key(FP_C))).toBeUndefined();

    await factory.close();
  });

  it('self-heals missing or corrupt object files and corrupt index.sqlite', async () => {
    const factory1 = await openNodeWorkspaceCache({ poHomeDirectory: poHome, workspaceId: 'ws-heal' });
    const cache1 = factory1.forCaller(
      '@agimon-ai/pkg-a',
      () => true,
      () => {},
    );
    const paths = resolveWorkspaceCachePaths(poHome, 'ws-heal');

    const entryA = await cache1.put(key(FP_A), { bytes: bytesOf('missing-later'), contentType: 'text/plain' });
    const entryB = await cache1.put(key(FP_B), { bytes: bytesOf('corrupt-later'), contentType: 'text/plain' });

    // Delete object A out of band.
    await unlink(objectPathForDigest(paths.objectsDir, entryA.digest));
    expect(await cache1.get(key(FP_A))).toBeUndefined();

    // Flip a byte in object B (same byte length, bad SHA-256).
    const bPath = objectPathForDigest(paths.objectsDir, entryB.digest);
    const corrupted = bytesOf('Xorrupt-later');
    await writeFile(bPath, corrupted);
    expect(await cache1.get(key(FP_B))).toBeUndefined();

    await factory1.close();

    // Corrupt index.sqlite completely.
    await writeFile(paths.indexPath, Buffer.from('NOT A SQLITE DATABASE AT ALL!!'));
    const factory2 = await openNodeWorkspaceCache({ poHomeDirectory: poHome, workspaceId: 'ws-heal' });
    const cache2 = factory2.forCaller(
      '@agimon-ai/pkg-a',
      () => true,
      () => {},
    );
    expect(await cache2.get(key(FP_D))).toBeUndefined();

    // Cache works normally after recovery.
    await cache2.put(key(FP_D), { bytes: bytesOf('fresh-after-recovery'), contentType: 'text/plain' });
    const hitD = await cache2.get(key(FP_D));
    expect(hitD).toBeDefined();
    expect(new TextDecoder().decode(hitD!.bytes)).toBe('fresh-after-recovery');
    await factory2.close();
  });

  it('enforces 0700 directories, rejects symlinks, and wires createNodePlatform.openWorkspaceCache', async () => {
    const paths = await ensureWorkspaceCacheDirectories(poHome, 'ws-perm');
    if (process.platform !== 'win32') {
      const rootStat = await stat(paths.rootDir);
      expect(rootStat.mode & 0o077).toBe(0);
    }

    // Replace shard dir with symlink to detect refusal.
    const symlinkTarget = await mkdtemp(path.join(os.tmpdir(), 'po-ws-cache-evil-'));
    try {
      const symWsId = 'ws-sym';
      const symKey = computeWorkspaceKey(symWsId);
      const cacheRoot = path.join(poHome, 'cache', 'workspaces');
      await mkdir(cacheRoot, { recursive: true, mode: 0o700 });
      await symlink(symlinkTarget, path.join(cacheRoot, symKey));
      await expect(ensureWorkspaceCacheDirectories(poHome, symWsId)).rejects.toThrow();
    } finally {
      await rm(symlinkTarget, { recursive: true, force: true });
    }

    // Verify NodeHostPlatform wiring.
    const platform = createNodePlatform({ homeDirectory: poHome, poHomeDirectory: poHome });
    const factory = await platform.openWorkspaceCache({ workspaceId: 'ws-platform' });
    let active = true;
    const disposers: Array<() => void> = [];
    const handle = factory.forCaller(
      '@agimon-ai/po-style-system',
      () => active,
      (d) => disposers.push(d),
    );
    await handle.put(key(FP_A), { bytes: bytesOf('platform-ok'), contentType: 'text/plain' });
    expect(new TextDecoder().decode((await handle.get(key(FP_A)))!.bytes)).toBe('platform-ok');

    // Withdrawn handle rejects further operations.
    active = false;
    await expect(handle.get(key(FP_A))).rejects.toBeInstanceOf(WorkspaceCacheError);
    await expect(handle.get(key(FP_A))).rejects.toMatchObject({ code: 'storage_unavailable' });

    await factory.close();
  });

  it('overwrites an entry digest safely under FK constraints and isolates content_type per entry', async () => {
    const factory = await openNodeWorkspaceCache({ poHomeDirectory: poHome, workspaceId: 'ws-fk-mime' });
    const pkgA = factory.forCaller(
      '@agimon-ai/pkg-a',
      () => true,
      () => {},
    );
    const pkgB = factory.forCaller(
      '@agimon-ai/pkg-b',
      () => true,
      () => {},
    );

    // Overwrite FP_A with different bytes (previously failed FK constraint by deleting old object first).
    const first = await pkgA.put(key(FP_A), { bytes: bytesOf('version-1'), contentType: 'text/plain' });
    const second = await pkgA.put(key(FP_A), { bytes: bytesOf('version-2'), contentType: 'application/json' });
    expect(second.digest).not.toBe(first.digest);

    const hitA = await pkgA.get(key(FP_A));
    expect(hitA).toBeDefined();
    expect(hitA!.contentType).toBe('application/json');
    expect(new TextDecoder().decode(hitA!.bytes)).toBe('version-2');

    // Old unreferenced object should be unlinked.
    const paths = resolveWorkspaceCachePaths(poHome, 'ws-fk-mime');
    await expect(stat(objectPathForDigest(paths.objectsDir, first.digest))).rejects.toMatchObject({
      code: 'ENOENT',
    });

    // Two packages storing identical bytes with different content_type keep their own MIME type.
    await pkgB.put(key(FP_A), { bytes: bytesOf('version-2'), contentType: 'text/plain' });
    expect((await pkgA.get(key(FP_A)))!.contentType).toBe('application/json');
    expect((await pkgB.get(key(FP_A)))!.contentType).toBe('text/plain');

    await factory.close();
  });

  it('propagates non-ENOENT failures from unlinkObjectDigests and sweepStaleTempFiles', async () => {
    const paths = await ensureWorkspaceCacheDirectories(poHome, 'ws-store-err');
    const store = await WorkspaceCacheStore.open(paths);

    // Put a directory where an object file is expected so unlink fails with EISDIR/EPERM (non-ENOENT).
    const fakeDigest = 'e'.repeat(64);
    const badObjectPath = objectPathForDigest(paths.objectsDir, fakeDigest);
    await mkdir(badObjectPath, { recursive: true, mode: 0o700 });
    await expect(store.unlinkObjectDigests([fakeDigest])).rejects.toThrow();

    // Replace tmpDir with a regular file so readdir fails with ENOTDIR (non-ENOENT).
    await rm(paths.tmpDir, { recursive: true, force: true });
    await writeFile(paths.tmpDir, 'not-a-directory');
    await expect(store.sweepStaleTempFiles(Date.now())).rejects.toThrow();

    store.close();
  });

  it('refuses symlinked parent shards on read, unlink, and recovery sweep without touching outside sentinel', async () => {
    const outsideDir = await mkdtemp(path.join(os.tmpdir(), 'po-ws-cache-sentinel-'));
    try {
      const sentinelContent = 'outside-sentinel';
      const sentinelBytes = bytesOf(sentinelContent);
      const digest = sha256(sentinelBytes);
      const l1 = digest.slice(0, 2);
      const l2 = digest.slice(2, 4);

      // Case 1: Level-1 shard symlinked directly to outside directory.
      const paths1 = await ensureWorkspaceCacheDirectories(poHome, 'ws-sym-l1');
      const outsideL2 = path.join(outsideDir, l2);
      await mkdir(outsideL2, { recursive: true, mode: 0o700 });
      const sentinelPath1 = path.join(outsideL2, digest);
      await writeFile(sentinelPath1, sentinelBytes);
      await symlink(outsideDir, path.join(paths1.objectsDir, l1));

      const store1 = await WorkspaceCacheStore.open(paths1);
      await expect(store1.readObjectBytes(digest, sentinelBytes.byteLength)).rejects.toThrow();
      await expect(store1.unlinkObjectDigests([digest])).rejects.toThrow();
      await expect(store1.sweepUnreferencedObjects()).rejects.toThrow();
      expect(await readFile(sentinelPath1, 'utf8')).toBe(sentinelContent);
      store1.close();

      // Recovery sweep failure with corrupt index must close db and leave sentinel untouched.
      await writeFile(paths1.indexPath, Buffer.from('CORRUPT-SQLITE-HEADER!!'));
      await expect(WorkspaceCacheStore.open(paths1)).rejects.toThrow();
      expect(await readFile(sentinelPath1, 'utf8')).toBe(sentinelContent);

      // Case 2: Level-2 shard symlinked directly to outside directory.
      const paths2 = await ensureWorkspaceCacheDirectories(poHome, 'ws-sym-l2');
      const outsideDirect = await mkdtemp(path.join(os.tmpdir(), 'po-ws-cache-sentinel-l2-'));
      try {
        const sentinelPath2 = path.join(outsideDirect, digest);
        await writeFile(sentinelPath2, sentinelBytes);
        await mkdir(path.join(paths2.objectsDir, l1), { recursive: true, mode: 0o700 });
        await symlink(outsideDirect, path.join(paths2.objectsDir, l1, l2));

        const store2 = await WorkspaceCacheStore.open(paths2);
        await expect(store2.readObjectBytes(digest, sentinelBytes.byteLength)).rejects.toThrow();
        await expect(store2.unlinkObjectDigests([digest])).rejects.toThrow();
        await expect(store2.sweepUnreferencedObjects()).rejects.toThrow();
        expect(await readFile(sentinelPath2, 'utf8')).toBe(sentinelContent);
        store2.close();
      } finally {
        await rm(outsideDirect, { recursive: true, force: true });
      }
    } finally {
      await rm(outsideDir, { recursive: true, force: true });
    }
  });

  it('refuses symlinked index.sqlite and WAL/SHM sidecars without modifying outside sentinel', async () => {
    const outsideDir = await mkdtemp(path.join(os.tmpdir(), 'po-ws-cache-sidecar-'));
    try {
      const sentinelContent = 'index-outside-sentinel';
      const sentinelPath = path.join(outsideDir, 'sentinel.db');
      await writeFile(sentinelPath, sentinelContent);

      for (const suffix of ['', '-wal', '-shm']) {
        const paths = await ensureWorkspaceCacheDirectories(poHome, `ws-sidecar-${suffix || 'db'}`);
        await symlink(sentinelPath, `${paths.indexPath}${suffix}`);
        await expect(WorkspaceCacheStore.open(paths)).rejects.toThrow();
        expect(await readFile(sentinelPath, 'utf8')).toBe(sentinelContent);
      }
    } finally {
      await rm(outsideDir, { recursive: true, force: true });
    }
  });

  it('pauses persistence when maintenance unlink fails while keeping existing hits readable', async () => {
    const factory = await openNodeWorkspaceCache({ poHomeDirectory: poHome, workspaceId: 'ws-pause' });
    const cache = factory.forCaller(
      '@agimon-ai/pkg-a',
      () => true,
      () => {},
    );
    await cache.put(key(FP_A), { bytes: bytesOf('keep-me'), contentType: 'text/plain' });
    const entryB = await cache.put(key(FP_B), { bytes: bytesOf('block-unlink'), contentType: 'text/plain' });

    // Replace object B with a directory so unlinkObjectDigests fails with non-ENOENT during invalidate.
    const paths = resolveWorkspaceCachePaths(poHome, 'ws-pause');
    const objectBPath = objectPathForDigest(paths.objectsDir, entryB.digest);
    await rm(objectBPath, { force: true });
    await mkdir(objectBPath, { mode: 0o700 });

    await cache.invalidate(key(FP_B));

    const hitA = await cache.get(key(FP_A));
    expect(hitA).toBeDefined();
    expect(new TextDecoder().decode(hitA!.bytes)).toBe('keep-me');

    const putC = await cache.put(key(FP_C), { bytes: bytesOf('should-not-persist'), contentType: 'text/plain' });
    expect(putC.hit).toBe(false);
    expect(new TextDecoder().decode(putC.bytes)).toBe('should-not-persist');
    expect(await cache.get(key(FP_C))).toBeUndefined();

    await factory.close();
  });

  it('yields to the event loop between GC batches', async () => {
    const paths = await ensureWorkspaceCacheDirectories(poHome, 'ws-gc-yield');
    const store = await WorkspaceCacheStore.open(paths);
    const baseNow = 10_000;
    const fps = [FP_A, FP_B, FP_C, FP_D, '1'.repeat(64)];

    for (let i = 0; i < fps.length; i += 1) {
      const payload = bytesOf(`entry-${i}`);
      const digest = sha256(payload);
      await store.writeObjectAtomic(digest, payload);
      store.upsertEntry({
        packageName: '@agimon-ai/pkg-a',
        namespace: 'gc-yield',
        version: 1,
        fingerprint: fps[i]!,
        digest,
        byteLength: payload.byteLength,
        contentType: 'text/plain',
        nowMs: baseNow + i,
      });
    }

    let ranBetweenBatches = false;
    const gcPromise = store.collectGarbage({
      maxBytes: 0,
      targetBytes: 0,
      idleTtlMs: 0,
      nowMs: baseNow + 1000,
      batchSize: 2,
    });
    setImmediate(() => {
      ranBetweenBatches = true;
    });

    const removed = await gcPromise;
    expect(removed).toBe(5);
    expect(ranBetweenBatches).toBe(true);
    expect(store.totalStoredBytes()).toBe(0);

    store.close();
  });
});
