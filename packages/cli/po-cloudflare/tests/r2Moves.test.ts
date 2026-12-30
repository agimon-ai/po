/// <reference types="@cloudflare/workers-types" />
import { afterEach, expect, it, vi } from 'vitest';

import { R2FileStore } from '../src/composition/r2FileStore';
import { SessionObjectMutations } from '../src/composition/sessionObjectMutations';
import { DestinationTaken } from '../src/dataTypes/doFileSystemErrors';
import { fileFixture } from './support/fileFixture';

const prefix = 'v2/orgs/o/workspaces/w/sessions/s/artifacts/';
const limit = 32 * 1024 * 1024;
const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const close of cleanup.splice(0)) close();
});

// All payloads are zero-filled. Stream the pinned size without retaining the payload in the bucket.
function setup() {
  const { storage, database } = fileFixture();
  cleanup.push(() => database.close());
  const objects = new Map<string, Pick<R2Object, 'key' | 'size' | 'version' | 'etag' | 'customMetadata'>>();
  let active = 0;
  let peak = 0;
  const put = vi.fn(async (key: string, value: Uint8Array | ReadableStream<Uint8Array>, options: R2PutOptions) => {
    let size = 0;
    if (value instanceof Uint8Array) size = value.byteLength;
    else {
      peak = Math.max(peak, ++active);
      await value.pipeTo(
        new WritableStream({
          write(chunk) {
            size += chunk.byteLength;
          },
        }),
      );
      active--;
    }
    const object = {
      key,
      size,
      version: crypto.randomUUID(),
      etag: String(size),
      customMetadata: options.customMetadata,
    };
    objects.set(key, object);
    return object;
  });
  const bucket = {
    head: async (key: string) => objects.get(key) ?? null,
    get: async (key: string) => {
      const obj = objects.get(key);
      if (!obj) return null;
      let remaining = obj.size;
      const chunk = new Uint8Array(Math.min(65536, remaining));
      return {
        ...obj,
        body: new ReadableStream({
          pull(controller) {
            if (!remaining) return controller.close();
            const bytes = chunk.subarray(0, remaining);
            remaining -= bytes.length;
            controller.enqueue(bytes);
          },
        }),
      };
    },
    list: async ({ prefix }: R2ListOptions) => ({
      objects: [...objects.values()].filter((obj) => obj.key.startsWith(prefix!)),
      truncated: false,
    }),
    put,
    delete: async (key: string) => {
      objects.delete(key);
    },
  } as unknown as R2Bucket;
  const schedule = vi.fn(async () => {});
  const restart = () => new SessionObjectMutations(storage, bucket, prefix, schedule);
  const session = restart();
  const seed = (name: string, size = 4) =>
    session.put(prefix + name, new Uint8Array(size), size, { customMetadata: { sha256: 'a'.repeat(64) } });
  const move = (mutations = session, from = 'a', to = 'b') =>
    new R2FileStore(bucket, '/root', prefix, storage, { mutations }).move('/root/' + from, '/root/' + to, true);
  return { bucket, objects, seed, move, session, put, schedule, restart, peak: () => peak };
}

it('streams a full-quota tree four at a time with unique reservation IDs', async () => {
  const { seed, move, session, peak, objects } = setup();
  for (let i = 0; i < 8; i++) await seed('a/' + i, limit / 8);
  await move();
  expect(peak()).toBe(4);
  expect(session.artifactBytes()).toBe(limit);
  expect(objects.size).toBe(8);
  expect(new Set([...objects.values()].map((obj) => obj.customMetadata?.opId)).size).toBe(8);
  await expect(seed('extra', 1)).rejects.toMatchObject({ status: 413 });
});

it('refuses to merge an exclusive move into a directory even without child collisions', async () => {
  const { seed, move, objects } = setup();
  await seed('a/file');
  await seed('b/other');
  await expect(move()).rejects.toBeInstanceOf(DestinationTaken);
  expect([...objects.keys()]).toEqual([prefix + 'a/file', prefix + 'b/other']);
});

it('retries a proven pre-dispatch failure but never repeats an unresolved PUT', async () => {
  const { seed, move, schedule, put, restart } = setup();
  await seed('a');
  schedule.mockRejectedValueOnce(new Error('alarm failed'));
  await expect(move()).rejects.toThrow('alarm failed');
  put.mockRejectedValueOnce(new Error('lost'));
  await expect(move(restart())).rejects.toThrow('lost');
  const recovered = restart();
  expect(await recovered.recover()).toBe(false);
  await expect(move(recovered)).rejects.toThrow('Unresolved');
  expect(put).toHaveBeenCalledTimes(2);
});

it('probes a lost response without deleting an identical-byte recreated source', async () => {
  const { seed, move, put, restart, objects } = setup();
  await seed('a');
  const publish = put.getMockImplementation()!;
  put.mockImplementationOnce(async (...args) => {
    await publish(...args);
    throw new Error('lost');
  });
  await expect(move()).rejects.toThrow('lost');
  const recovered = restart();
  expect(await recovered.recover()).toBe(true);
  const replacement = await seed('a');
  await move(recovered);
  expect(objects.get(prefix + 'a')).toBe(replacement);
  expect(recovered.artifactBytes()).toBe(8);
  expect(put).toHaveBeenCalledTimes(3);
});

it('releases move credit after deleting a 32 MiB source so the file can move back', async () => {
  const { seed, move, session, objects } = setup();
  await seed('a', limit);
  await move();
  await move(session, 'b', 'a');
  expect(objects.get(prefix + 'a')?.size).toBe(limit);
  expect(session.artifactBytes()).toBe(limit);
});

it('does not repeat an uncertain source delete or unquarantine the key on retry', async () => {
  const { seed, move, bucket, restart } = setup();
  await seed('a');
  const remove = vi.spyOn(bucket, 'delete').mockRejectedValueOnce(new Error('delete timeout'));
  await expect(move()).rejects.toThrow('delete timeout');
  const recovered = restart();
  expect(await recovered.recover()).toBe(false);
  await move(recovered);
  expect(remove).toHaveBeenCalledTimes(1);
  expect(recovered.artifactBytes()).toBe(4);
  expect(recovered.hidden(prefix + 'a')).toBe(true);
  await expect(seed('a')).rejects.toMatchObject({ status: 503 });
});

it('abandons stale pins after a proven pre-dispatch failure without moving a replacement', async () => {
  const { seed, move, schedule, objects } = setup();
  await seed('a');
  schedule.mockRejectedValueOnce(new Error('alarm failed'));
  await expect(move()).rejects.toThrow('alarm failed');
  const replacement = await seed('a');
  await expect(move()).rejects.toThrow('source changed');
  expect(objects.get(prefix + 'a')).toBe(replacement);
  expect(objects.has(prefix + 'b')).toBe(false);
  await move();
  expect(objects.has(prefix + 'a')).toBe(false);
});
