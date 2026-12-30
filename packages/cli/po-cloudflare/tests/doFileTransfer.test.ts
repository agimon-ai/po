import { createHash } from 'node:crypto';

import { expect, it, vi } from 'vitest';

import { DoFileStore } from '../src/composition/doFileSystem';
import { SessionBlobs } from '../src/composition/sessionBlobs';
import { fileFixture } from './support/fileFixture';

const srcKey = '/workspace/source';
const dstKey = '/workspace/destination';
async function operation({ transfer }: DoFileStore) {
  const pin = await transfer.pin(srcKey);
  if (!pin) throw new Error('Missing source');
  return {
    ...pin,
    srcKey,
    dstKey,
    srcAuthority: transfer.authority,
    dstAuthority: transfer.authority,
    opId: crypto.randomUUID(),
    createdMs: 1,
    expiresMs: 2,
  };
}

it.each([0, 3])(
  'publishes %i inline bytes once, probes across restart and preserves identical recreated sources',
  async (size) => {
    const { database, storage, files } = fileFixture();
    try {
      const bytes = new Uint8Array(size);
      const { transfer } = files;
      expect(await transfer.pin(srcKey)).toBeNull();
      await files.put(srcKey, 'file', bytes);
      const op = await operation(files);
      expect(op.srcSha256).toBe(createHash('sha256').update(bytes).digest('hex'));
      const stream = await transfer.openPinned(op);
      await files.delete(srcKey);
      await files.put(srcKey, 'file', bytes);
      await expect(transfer.openPinned(op)).rejects.toThrow('Stale');
      expect(await transfer.publishExclusive(op, stream)).toBe(true);
      const reopened = new DoFileStore(storage, 'test');
      expect(await reopened.transfer.probe(op)).toEqual({ customMetadata: { opId: op.opId } });
      await reopened.transfer.deletePinned(op);
      expect(files.get(srcKey)?.content).toEqual(bytes);
      const current = await operation(files);
      expect(await transfer.publishExclusive(current, await transfer.openPinned(current))).toBe(false);
      await files.put(dstKey, 'file', bytes);
      expect(await transfer.probe(op)).toEqual({});
      await transfer.deletePinned(current);
      expect(await transfer.pin(srcKey)).toBeNull();
    } finally {
      database.close();
    }
  },
);

it('rejects a wrong digest before committing a revision', async () => {
  const { database, files } = fileFixture();
  try {
    await files.put(srcKey, 'file', new Uint8Array([1]));
    const op = await operation(files);
    await expect(files.transfer.publishExclusive(op, new Response(new Uint8Array([2])).body!)).rejects.toThrow(
      'integrity',
    );
    expect(await files.transfer.probe(op)).toBeNull();
  } finally {
    database.close();
  }
});

it('streams pinned spills with R2 checksum verification, releases on delete and rolls back publication races', async () => {
  const { database, storage } = fileFixture();
  vi.stubGlobal(
    'FixedLengthStream',
    class extends TransformStream {
      constructor() {
        super();
      }
    },
  );
  try {
    const bytes = new Uint8Array(2 * 1024 * 1024);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const put = vi.fn(async (_key: string, data: ReadableStream<Uint8Array> | Uint8Array, opts: R2PutOptions) => {
      if (data instanceof Uint8Array) return {};
      expect(opts).toMatchObject({ sha256, onlyIf: { etagDoesNotMatch: '*' }, customMetadata: { sha256 } });
      expect(
        createHash('sha256')
          .update(new Uint8Array(await new Response(data).arrayBuffer()))
          .digest('hex'),
      ).toBe(sha256);
      return {};
    });
    const bucket = { put, get: async () => ({ body: new Response(bytes).body }) } as unknown as R2Bucket;
    const acquire = vi.fn();
    const release = vi.fn();
    const cancel = vi.fn();
    const blobs = new SessionBlobs(storage, {
      bucket,
      org: 'one',
      workspace: 'ws',
      schedule: vi.fn(),
      acquire,
      release,
      cancel,
    });
    const files = new DoFileStore(storage, 'test', {}, blobs);
    await files.put(srcKey, 'file', bytes);
    const op = await operation(files);
    expect(op.srcSha256).toBe(sha256);
    const { transfer } = files;
    expect(await transfer.publishExclusive(op, await transfer.openPinned(op))).toBe(true);
    expect(files.get(dstKey)?.blobId).toBeDefined();
    expect(await transfer.probe(op)).toEqual({ customMetadata: { opId: op.opId } });
    await files.delete(dstKey);
    acquire.mockImplementationOnce(() => files.put(dstKey, 'file', new Uint8Array()));
    expect(await transfer.publishExclusive(op, await transfer.openPinned(op))).toBe(false);
    expect(await transfer.probe(op)).toEqual({});
    await transfer.deletePinned(op);
    expect(await blobs.flush()).toBe(true);
    expect(cancel).toHaveBeenCalledOnce();
    expect(release.mock.calls[0][0]).toHaveLength(2);
  } finally {
    database.close();
    vi.unstubAllGlobals();
  }
});
