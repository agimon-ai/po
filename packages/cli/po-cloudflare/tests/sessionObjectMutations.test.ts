import { afterEach, expect, it, vi } from 'vitest';

import { SessionObjectMutations } from '../src/composition/sessionObjectMutations';
import { fileFixture } from './support/fileFixture';

const key = 'v2/session/file';
const limit = 32 * 1024 * 1024;
const crash = new Error('lost response');
const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const close of cleanup.splice(0)) close();
});
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { resolve, promise };
}
function setup(prefix = 'v2/session/') {
  const { database, storage } = fileFixture();
  cleanup.push(() => database.close());
  const objects = new Map<string, { size: number; customMetadata?: Record<string, string>; version: string }>();
  const upload = {
    uploadId: 'upload',
    uploadPart: vi.fn().mockResolvedValue({ partNumber: 1, etag: 'part' }),
    complete: vi.fn(),
    abort: vi.fn(),
  };
  const bucket = {
    head: vi.fn(async (name: string) => objects.get(name) ?? null),
    put: vi.fn(async (name: string, value: Uint8Array, options: { customMetadata?: Record<string, string> }) => {
      const object = { size: value.byteLength, customMetadata: options.customMetadata, version: crypto.randomUUID() };
      objects.set(name, object);
      return object;
    }),
    delete: vi.fn(async (name: string) => {
      objects.delete(name);
    }),
    list: vi.fn(),
    createMultipartUpload: vi.fn().mockResolvedValue(upload),
    resumeMultipartUpload: vi.fn(() => upload),
  };
  const schedule = vi.fn().mockResolvedValue(undefined);
  const restart = () =>
    new SessionObjectMutations(
      storage,
      bucket as unknown as ConstructorParameters<typeof SessionObjectMutations>[1],
      prefix,
      schedule,
    );
  const row = () => database.prepare('SELECT * FROM session_object_mutations').get();
  const pending = () =>
    database.prepare('SELECT pending_reserved_bytes FROM session_artifact_quota').get()?.pending_reserved_bytes;
  return { database, bucket, objects, upload, schedule, restart, row, pending, session: restart() };
}

it('gates writes during bounded, resumable public initialization and never counts a page twice', async () => {
  const { bucket, schedule, restart, session } = setup('owner/session/');
  bucket.list
    .mockResolvedValueOnce({ objects: [{ key: 'owner/session/a', size: 3 }], truncated: true, cursor: 'next' })
    .mockResolvedValueOnce({ objects: [{ key: 'owner/session/b', size: 4 }], truncated: false });
  await expect(session.put('owner/session/a', 'a', 1)).rejects.toMatchObject({ status: 503, retryAfter: 1 });
  expect(schedule).toHaveBeenCalledOnce();
  expect(bucket.head).not.toHaveBeenCalled();
  expect(session.hidden('owner/session/a')).toBe(false);
  expect(await session.recover()).toBe(false);
  expect(bucket.list).toHaveBeenCalledExactlyOnceWith({ prefix: 'owner/session/', limit: 64 });
  expect(await restart().recover()).toBe(true);
  expect(bucket.list).toHaveBeenLastCalledWith({ prefix: 'owner/session/', limit: 64, cursor: 'next' });
  expect(session.artifactBytes()).toBe(7);
  expect(session.ready()).toBe(true);
  const apply = vi.fn();
  await session.outbox.flush(apply);
  expect(apply).toHaveBeenCalledExactlyOnceWith('owner/session/', 1, [
    { kind: 'observe', key: 'owner/session/a' },
    { kind: 'observe', key: 'owner/session/b' },
  ]);
});

it('reserves across keys before dispatch and never recovers a live writer', async () => {
  const { session, schedule, pending, bucket, row } = setup();
  expect(session.ready()).toBe(true);
  const gate = deferred();
  const armed = deferred();
  schedule.mockImplementationOnce(() => {
    armed.resolve();
    return gate.promise;
  });
  const put = session.put(key, new Uint8Array(limit), limit);
  await armed.promise;
  expect(row()?.rpc_dispatched).toBe(0);
  expect(pending()).toBe(limit);
  expect(await session.recover()).toBe(false);
  await expect(session.put(key + '2', 'x', 1)).rejects.toMatchObject({ status: 413 });
  await expect(session.delete(key)).rejects.toMatchObject({ status: 503 });
  gate.resolve();
  await put;
  expect(session.artifactBytes()).toBe(limit);
  expect(pending()).toBe(0);
  expect(bucket.list).not.toHaveBeenCalled();
  await session.put(key, new Uint8Array(2), 2);
  expect(session.artifactBytes()).toBe(2);
  await session.delete(key);
  expect(session.artifactBytes()).toBe(0);
});

it('recovers pre-dispatch reservations without probing R2', async () => {
  const { session, restart, pending, schedule, bucket } = setup();
  const armed = deferred();
  schedule.mockImplementationOnce(() => {
    armed.resolve();
    return new Promise(() => {});
  });
  void session.put(key, 'a', 1);
  await armed.promise;
  expect(await restart().recover()).toBe(true);
  expect(pending()).toBe(0);
  expect(bucket.head).toHaveBeenCalledOnce();
  expect(bucket.put).not.toHaveBeenCalled();
});

it.each(['create', 'overwrite', 'move_dst', 'multipart_complete'])(
  'keeps %s quarantined until positive opId evidence',
  async (kind) => {
    const { session, restart, bucket, row, objects, pending, upload } = setup();
    const initial = kind === 'overwrite' ? 2 : 0;
    if (initial) await session.put(key, new Uint8Array(initial), initial);
    bucket.put.mockRejectedValueOnce(crash);
    upload.complete.mockRejectedValueOnce(crash);
    const options = { customMetadata: { opId: 'transfer' } };
    const write =
      kind === 'multipart_complete'
        ? session.multipart(key, 5, async (put) => [await put(1, new Uint8Array(5))], options)
        : session.put(key, new Uint8Array(5), 5, options, kind === 'move_dst' ? key + 'src' : undefined);
    await expect(write).rejects.toThrow(crash);
    expect(row()?.rpc_dispatched).toBe(1);
    const recovered = restart();
    expect(await recovered.recover()).toBe(false);
    expect(row()?.state).toBe('unresolved_' + kind);
    expect(pending()).toBe(5 - initial);
    expect(recovered.artifactBytes()).toBe(initial);
    expect(upload.abort).not.toHaveBeenCalled();
    await expect(recovered.delete(key)).rejects.toMatchObject({ status: 503 });
    await expect(recovered.put(key, 'x', 1)).rejects.toMatchObject({ status: 503 });
    objects.set(key, { size: 5, customMetadata: { opId: 'wrong' }, version: 'same' });
    expect(await recovered.recover()).toBe(false);
    objects.set(key, { size: 5, customMetadata: { opId: 'transfer' }, version: 'new' });
    expect(await recovered.recover()).toBe(true);
    expect(pending()).toBe(0);
    expect(recovered.artifactBytes()).toBe(5);
    expect(recovered.blocked(key)).toBe(false);
  },
);

it('resumes and aborts unfinished multipart uploads before releasing quota', async () => {
  const { session, restart, pending, bucket, upload } = setup();
  await expect(
    session.multipart(key, 10, async () => {
      throw crash;
    }),
  ).rejects.toThrow(crash);
  upload.abort.mockRejectedValueOnce(crash);
  await expect(restart().recover()).rejects.toThrow(crash);
  expect(pending()).toBe(10);
  const recovered = restart();
  await recovered.recover();
  expect(await recovered.recover()).toBe(true);
  expect(bucket.resumeMultipartUpload).toHaveBeenCalledWith(key, 'upload');
  expect(upload.abort).toHaveBeenCalledTimes(2);
  expect(pending()).toBe(0);
});

it.each(['delete', 'move_src'])('credits %s once while blocking recreation even after absence', async (kind) => {
  const { session, restart, objects, bucket, row } = setup();
  const object = await session.put(key, new Uint8Array(5), 5);
  await expect(session.delete(key, 'stale')).rejects.toThrow('changed');
  expect(bucket.delete).not.toHaveBeenCalled();
  bucket.delete.mockRejectedValueOnce(crash);
  await expect(session.delete(key, object!.version, kind === 'move_src' ? key + 'dest' : undefined)).rejects.toThrow(
    crash,
  );
  const recovered = restart();
  expect(await recovered.recover()).toBe(false);
  expect(row()?.state).toBe('unresolved_' + kind);
  expect(recovered.hidden(key)).toBe(true);
  expect(recovered.artifactBytes()).toBe(0);
  objects.clear();
  expect(await recovered.recover()).toBe(false);
  expect(recovered.artifactBytes()).toBe(0);
  await expect(recovered.put(key, 'x', 1)).rejects.toMatchObject({ status: 503 });
  await expect(recovered.delete(key)).rejects.toMatchObject({ status: 503 });
  expect(bucket.delete).toHaveBeenCalledTimes(1);
});

it('rolls back a failed reserve and recovers a published write if the settle outbox insert fails', async () => {
  const { session, restart, bucket, pending, row } = setup();
  const original = session.outbox.enqueue.bind(session.outbox);
  const enqueue = vi.spyOn(session.outbox, 'enqueue');
  enqueue.mockImplementationOnce(() => {
    throw crash;
  });
  await expect(session.put(key, new Uint8Array(4), 4)).rejects.toThrow(crash);
  expect(pending()).toBe(0);
  expect(row()).toBeUndefined();
  expect(bucket.put).not.toHaveBeenCalled();

  enqueue.mockImplementationOnce(original).mockImplementationOnce(() => {
    throw crash;
  });
  await expect(session.put(key, new Uint8Array(4), 4, { customMetadata: { opId: 'upload' } })).rejects.toThrow(crash);
  expect(pending()).toBe(4);
  expect(session.artifactBytes()).toBe(0);
  const recovered = restart();
  expect(await recovered.recover()).toBe(true);
  expect(recovered.artifactBytes()).toBe(4);
  expect(pending()).toBe(0);
  const apply = vi.fn();
  await recovered.outbox.flush(apply);
  expect(apply).toHaveBeenCalledExactlyOnceWith('v2/session/', 1, [
    { kind: 'reserve', key, opId: 'upload', bytes: 4 },
    { kind: 'settle', key, opId: 'upload' },
  ]);
});

it('reserves a pinned move source only once, never lending the bytes to other writes', async () => {
  const { session, database, restart } = setup();
  const data = new Uint8Array(1024);
  const src = await session.put(key, data, data.length);
  const dst = key + '-dst';
  await expect(session.put(dst, data, data.length, {}, key, 'stale')).rejects.toThrow('Move source changed');
  const copied = await session.put(dst, data, data.length, {}, key, src!.version);
  expect(session.artifactBytes()).toBe(2048);
  const next = restart();
  await expect(next.put(key + '-another', data, data.length, {}, key, src!.version)).rejects.toMatchObject({
    status: 503,
  });
  await expect(next.put(key + '-chain', data, data.length, {}, dst, copied!.version)).rejects.toMatchObject({
    status: 503,
  });
  await expect(
    next.put(key + '-unrelated', new Uint8Array(limit - data.length), limit - data.length),
  ).rejects.toMatchObject({ status: 413 });
  await next.delete(key, src!.version, dst);
  expect(next.artifactBytes()).toBe(1024);
  expect(database.prepare('SELECT count(*) AS n FROM session_move_credits').get()).toEqual({ n: 0 });
});
