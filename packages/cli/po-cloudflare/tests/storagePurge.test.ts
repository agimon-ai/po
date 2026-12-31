import { expect, it, vi } from 'vitest';

import { StoragePurge } from '../src/composition/storagePurge';
import { fileFixture } from './support/fileFixture';

const prefixes = [{ bucket: 'PO_ARTIFACTS', prefix: 'a/' }] as const;
const pending = { status: 'pending' };
function fixture() {
  const { storage } = fileFixture();
  const open = () => new StoragePurge(storage, 'session:a');
  const keys = new Set<string>();
  const upload = { key: 'a/key', uploadId: 'u', abort: vi.fn(async () => {}), complete: vi.fn(async () => ({})) };
  const list = vi.fn(async ({ prefix, limit }: { prefix: string; limit: number }) => {
    const all = [...keys].filter((key) => key.startsWith(prefix));
    return { objects: all.slice(0, limit).map((key) => ({ key })), truncated: all.length > limit };
  });
  const raw = {
    list,
    delete: vi.fn(async (batch: string[]) => {
      for (const key of batch) keys.delete(key);
    }),
    createMultipartUpload: async () => upload,
    resumeMultipartUpload: () => upload,
  } as unknown as Parameters<StoragePurge['guard']>[1];
  const env = { PO_ARTIFACTS: raw };
  const schedule = vi.fn(async (_at: number) => {});
  const step = () => open().step(prefixes, env, schedule);
  const bucket = open().guard('PO_ARTIFACTS', raw);
  return { open, storage, keys, upload, raw, bucket, schedule, step, env, list };
}

it('bounds each alarm, resumes, re-sweeps, and replays a stable tenant receipt', async () => {
  const { open, keys, step, schedule, raw, storage } = fixture();
  expect(open().fenced()).toBe(false);
  expect(open().begin()).toEqual(pending);
  keys.add('ab/other');
  for (let i = 0; i < 129; i++) keys.add('a/' + i);
  expect(await step()).toEqual(pending);
  expect(keys.size).toBe(2);
  expect(await step()).toEqual(pending);
  expect(await step()).toEqual(pending);
  keys.add('a/late');
  expect(await step()).toEqual(pending);
  const result = await step();
  expect(result).toEqual({ status: 'complete', receipt: expect.stringContaining('session:a') });
  expect(open().begin()).toEqual(result);
  expect(await step()).toEqual(result);
  expect(new StoragePurge(storage, 'session:b').status()).toBeUndefined();
  expect(keys).toEqual(new Set(['ab/other']));
  expect(raw.delete).toHaveBeenCalledTimes(3);
  expect(schedule).toHaveBeenCalledTimes(5);
});

it('waits for live puts and rejects stale writes', async () => {
  const { raw, open, bucket, step, list, storage } = fixture();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  raw.put = async () => {
    await gate;
    return {} as Awaited<ReturnType<typeof raw.put>>;
  };
  const put = bucket.put('a/key', 'data');
  open().begin();
  await expect(bucket.put('a/new', '')).rejects.toThrow('purged');
  await expect(bucket.delete('a/key')).rejects.toThrow('purged');
  expect(await step()).toEqual(pending);
  expect(list).not.toHaveBeenCalled();
  release();
  await put;
  expect(await step()).toEqual(pending);
  expect((await step()).status).toBe('complete');
  const stale = new StoragePurge(storage, 'other', () => true).guard('PO_ARTIFACTS', raw);
  await expect(stale.delete('other')).rejects.toThrow('purged');
});

it('aborts an incomplete multipart on restart before any listing', async () => {
  const { open, bucket, upload, step, list } = fixture();
  const handle = await bucket.createMultipartUpload('a/key');
  open().begin();
  await expect(handle.complete([])).rejects.toThrow('purged');
  expect(await step()).toEqual(pending);
  expect(upload.abort).toHaveBeenCalledOnce();
  expect(upload.complete).not.toHaveBeenCalled();
  expect(list).not.toHaveBeenCalled();
  await step();
  expect((await step()).status).toBe('complete');
});

it.each(['put', 'delete', 'complete'])('quarantines ambiguous %s indefinitely and re-sweeps', async (kind) => {
  const { open, bucket, upload, step, keys, raw } = fixture();
  const fail = async () => {
    throw new Error('lost reply');
  };
  raw.put = fail;
  raw.delete = fail;
  upload.complete.mockImplementation(fail);
  const op =
    kind === 'put'
      ? bucket.put('a/key', '')
      : kind === 'delete'
        ? bucket.delete('a/key')
        : (await bucket.createMultipartUpload('a/key')).complete([]);
  await expect(op).rejects.toThrow('lost reply');
  raw.delete = async () => {
    keys.clear();
  };
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  open().begin();
  for (let i = 0; i < 6; i++) {
    if (i === 3) keys.add('a/key');
    expect(await step()).toEqual(pending);
  }
  expect(keys.size).toBe(0);
  expect(upload.abort).not.toHaveBeenCalled();
  expect(error).toHaveBeenCalledOnce();
  error.mockRestore();
});

it('rearms before missing bindings and rejects changed scope or foreign keys', async () => {
  const { open, schedule, env, list, raw, step } = fixture();
  await expect(step()).rejects.toThrow('not fenced');
  open().begin();
  await expect(open().step(prefixes, {}, schedule)).rejects.toThrow('Missing purge bucket');
  expect(schedule).toHaveBeenCalledOnce();
  await expect(open().step([{ bucket: 'PO_REGISTRIES', prefix: 'a/' }], env, schedule)).rejects.toThrow(
    'scope changed',
  );
  list.mockResolvedValueOnce({ objects: [{ key: 'outside' }], truncated: false });
  await expect(step()).rejects.toThrow('Invalid purge page');
  expect(raw.delete).not.toHaveBeenCalled();
  expect(open().status()).toEqual(pending);
});

it('resumes an unmounted local session without losing the pinned scope', async () => {
  const { open, schedule } = fixture();
  open().begin();
  await expect(open().step(prefixes, {}, schedule)).rejects.toThrow('Missing purge bucket');
  expect((await open().step(prefixes, {}, schedule, 'v1-local-session')).status).toBe('complete');
});

it('never treats an interrupted R2 sweep as local storage', async () => {
  const { open, schedule, step } = fixture();
  open().begin();
  expect(await step()).toEqual(pending);
  await expect(open().step(prefixes, {}, schedule, 'v1-local-session')).rejects.toThrow('Missing purge bucket');
  expect(open().status()).toEqual(pending);
});

it('requires explicit unmounted workspace and blocks outstanding job references', async () => {
  const { open, schedule, storage } = fixture();
  open().begin();
  await expect(open().step([], {}, schedule)).rejects.toThrow('Invalid purge prefixes');
  storage.sql.exec('CREATE TABLE org_job_refs(id INTEGER)');
  storage.sql.exec('INSERT INTO org_job_refs VALUES (1)');
  expect(await open().step([], {}, schedule, 'v1-workspace')).toEqual(pending);
  storage.sql.exec('DELETE FROM org_job_refs');
  expect((await open().step([], {}, schedule, 'v1-workspace')).status).toBe('complete');
});

it('waits for in-flight parts before aborting an upload', async () => {
  const { open, bucket, upload, step } = fixture();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  Object.assign(upload, {
    uploadPart: async () => {
      await gate;
      return { partNumber: 1, etag: 'etag' };
    },
  });
  const handle = await bucket.createMultipartUpload('a/key');
  const part = handle.uploadPart(1, 'data');
  open().begin();
  expect(await step()).toEqual(pending);
  expect(upload.abort).not.toHaveBeenCalled();
  release();
  await part;
  expect(await step()).toEqual(pending);
  expect(upload.abort).toHaveBeenCalledOnce();
});

it('preserves two-bucket progress and refuses a receipt if a binding disappears', async () => {
  const { open, env, list, schedule } = fixture();
  const registry = fixture();
  const plan = [...prefixes, { bucket: 'PO_REGISTRIES', prefix: 'plugins/' }] as const;
  const step = () => open().step(plan, { ...env, PO_REGISTRIES: registry.raw }, schedule);
  open().begin();
  for (let i = 0; i < 3; i++) expect(await step()).toEqual(pending);
  await expect(open().step(plan, { PO_REGISTRIES: registry.raw }, schedule)).rejects.toThrow('Missing purge bucket');
  expect((await step()).status).toBe('complete');
  expect(list).toHaveBeenCalledTimes(2);
  expect(registry.list).toHaveBeenCalledTimes(2);
});
