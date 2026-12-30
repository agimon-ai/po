import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import { PO_FILE_LIMITS } from '@agimon-ai/po-contract/env';
import { expect, it, vi } from 'vitest';

import { DoFileStore } from '../src/composition/doFileSystem';
import { installBlobSchema, SessionBlobs } from '../src/composition/sessionBlobs';
import { fileFixture } from './support/fileFixture';

function setup() {
  const { database, storage } = fileFixture();
  installBlobSchema(storage);
  const remove = vi.fn();
  const put = vi.fn().mockResolvedValue({});
  const access = {
    org: 'one',
    workspace: 'ws',
    bucket: { put, delete: remove } as unknown as SessionBlobs['access']['bucket'],
    acquire: vi.fn(),
    cancel: vi.fn(),
    release: vi.fn(),
    schedule: vi.fn(),
  };
  const blobs = new SessionBlobs(storage, access);
  return { database, storage, blobs, access, remove, put };
}

it('fences delayed acquisition on recovery and retries cancellation after eviction', async () => {
  const { database, storage, blobs, access, remove } = setup();
  try {
    access.acquire.mockRejectedValueOnce(new Error('uncertain'));
    const commit = vi.fn();
    await expect(blobs.publish(new Uint8Array([1]), commit)).rejects.toThrow('uncertain');
    expect(commit).not.toHaveBeenCalled();
    access.cancel.mockRejectedValueOnce(new Error('retry'));
    await expect(new SessionBlobs(storage, access).flush()).rejects.toThrow('retry');
    expect(await new SessionBlobs(storage, access).flush()).toBe(true);
    expect(access.cancel).toHaveBeenCalledTimes(2);
    expect(access.cancel).toHaveBeenCalledWith(access.acquire.mock.calls[0][0]);
    expect(remove).not.toHaveBeenCalled();
  } finally {
    database.close();
  }
});

it('rolls back counts on a lost revision race and cancels acquired blobs', async () => {
  const { database, blobs, access } = setup();
  try {
    await expect(
      blobs.publish(new Uint8Array([2]), () => {
        throw new Error('stale');
      }),
    ).rejects.toThrow('stale');
    expect(database.prepare('SELECT * FROM po_fs_session_blob_counts').all()).toEqual([]);
    expect(await blobs.flush()).toBe(true);
    expect(access.cancel).toHaveBeenCalledOnce();
  } finally {
    database.close();
  }
});

it('does not cancel live uploads and retries failed releases', async () => {
  const { database, blobs, access, put, remove } = setup();
  try {
    put.mockImplementationOnce(async () => {
      expect(await blobs.flush()).toBe(false);
      return {};
    });
    await blobs.publish(new Uint8Array([3]), (ref, digest) => {
      expect(digest).toHaveLength(64);
      expect(ref.acquisitionGen).toBeGreaterThan(0);
    });
    expect(remove).not.toHaveBeenCalled();
    database
      .prepare('INSERT INTO po_fs_blob_releases(blob_id, acquisition_gen) VALUES (?,?)')
      .run(crypto.randomUUID(), 3);
    access.release.mockRejectedValueOnce(new Error('later'));
    await expect(blobs.flush()).rejects.toThrow('later');
    expect(await blobs.flush()).toBe(true);
    expect(access.release).toHaveBeenCalledTimes(2);
  } finally {
    database.close();
  }
});

it('spills large writes but keeps zero-byte replacements inline and releases the last reference', async () => {
  const { database, storage, blobs, access, put } = setup();
  try {
    const files = new DoFileStore(storage, 'session', {}, blobs);
    const path = '/workspace/x';
    await files.put(path, 'file', new Uint8Array(8));
    expect(put).not.toHaveBeenCalled();
    expect(access.acquire).not.toHaveBeenCalled();
    await files.put(path, 'file', new Uint8Array(131073));
    expect(files.get(path)?.blobId).toBeDefined();
    expect(files.get(path)?.content).toBeUndefined();
    expect(database.prepare('SELECT inline_bytes_total FROM po_fs_meta').get()).toEqual({ inline_bytes_total: 0 });
    await files.put(path, 'file', new Uint8Array());
    expect(files.get(path)?.content).toHaveLength(0);
    expect(await blobs.flush()).toBe(true);
    expect(access.release).toHaveBeenCalledWith([access.acquire.mock.calls[0][0]]);
  } finally {
    database.close();
  }
});

it('credits replaced inline bytes at the budget and spills only the excess', async () => {
  const { database, storage, blobs, access, put } = setup();
  try {
    const files = new DoFileStore(storage, 'session', {}, blobs);
    const path = '/workspace/x';
    const bytes = new Uint8Array(PO_FILE_LIMITS.inlineCacheLimit);
    await files.put(path, 'file', bytes);
    database.prepare('UPDATE po_fs_meta SET inline_bytes_total=?').run(PO_FILE_LIMITS.sessionInlineBudget);
    expect(files.overwrite(path, bytes)).toBe(true);
    expect(put).not.toHaveBeenCalled();
    expect(access.schedule).not.toHaveBeenCalled();
    expect(files.overwrite(path, new Uint8Array(bytes.length + 1))).toBe(false);
    expect((await files.view().writeFile('y', 'a', BACKGROUND_CONTEXT)).ok).toBe(true);
    expect(files.get('/workspace/y')?.blobId).toBeDefined();
    expect((await files.view().writeFile('x', 'a', BACKGROUND_CONTEXT)).ok).toBe(true);
    expect(files.get(path)?.content).toHaveLength(1);
    database.prepare('UPDATE po_fs_meta SET inline_bytes_total=?').run(PO_FILE_LIMITS.sessionInlineBudget);
    expect((await files.view().writeFile('x', 'ab', BACKGROUND_CONTEXT)).ok).toBe(true);
    expect(files.get(path)?.blobId).toBeDefined();
    expect(database.prepare('SELECT inline_bytes_total FROM po_fs_meta').get()).toEqual({
      inline_bytes_total: PO_FILE_LIMITS.sessionInlineBudget - 1,
    });
    expect(put).toHaveBeenCalledTimes(2);
    expect((await files.view().truncateFile('x', Number.MAX_SAFE_INTEGER, BACKGROUND_CONTEXT)).ok).toBe(false);
  } finally {
    database.close();
  }
});

it.each(['put', 'checkout'])(
  'fences a recreated parent during %s and cancels the acquired reference',
  async (operation) => {
    const { database, storage, blobs, access } = setup();
    try {
      const files = new DoFileStore(storage, 'session', {}, blobs);
      const root = '/workspace/sub';
      await files.put(root, 'directory', null);
      access.acquire.mockImplementationOnce(async () => {
        await files.delete(root);
        await files.put(root, 'directory', null);
      });
      const bytes = new Uint8Array(PO_FILE_LIMITS.inlineCacheLimit + 1);
      if (operation === 'put') await expect(files.put(root + '/x', 'file', bytes)).rejects.toThrow('Parent changed');
      else
        expect(await files.createFileExclusiveUnderRoot(root, ['x'], bytes)).toMatchObject({
          ok: false,
          code: 'not_found',
        });
      expect(files.get(root + '/x')).toBeUndefined();
      expect(await blobs.flush()).toBe(true);
      expect(access.cancel).toHaveBeenCalledOnce();
    } finally {
      database.close();
    }
  },
);

it('pins upload bytes before hashing and refuses oversized streams before scheduling', async () => {
  const { database, blobs, access, put } = setup();
  try {
    await expect(
      blobs.publish(
        { size: PO_FILE_LIMITS.r2MaxBytes + 1, stream: new ReadableStream(), opId: 'bad', sha256: '0'.repeat(64) },
        vi.fn(),
      ),
    ).rejects.toThrow('size');
    expect(access.schedule).not.toHaveBeenCalled();
    const bytes = new Uint8Array([1]);
    const publishing = blobs.publish(bytes, vi.fn());
    bytes[0] = 2;
    await publishing;
    expect(put.mock.calls[0][1]).toEqual(new Uint8Array([1]));
  } finally {
    database.close();
  }
});
