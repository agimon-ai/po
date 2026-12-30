import { createHash } from 'node:crypto';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resolveAccountRows, type AccountAuthority } from '../src/composition/accountRows';
import { uploadSpaceFile } from '../src/composition/spaceUpload';

const key = 'v2/orgs/acme/shared/shelf/example';
const options = { createOnly: false, maxBytes: 1024 * 1024 };
const stream = (bytes: Uint8Array = new Uint8Array([1, 2, 3])) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
function fixture() {
  const files = new Map<string, { bytes: Uint8Array; customMetadata?: Record<string, string> }>();
  const put = vi.fn(
    async (
      name: string,
      data: ReadableStream<Uint8Array> | Uint8Array,
      opts?: { customMetadata?: Record<string, string>; onlyIf?: unknown },
    ) => {
      const bytes = data instanceof Uint8Array ? data.slice() : new Uint8Array(await new Response(data).arrayBuffer());
      files.set(name, { bytes, customMetadata: opts?.customMetadata });
      return { uploaded: new Date(42) };
    },
  );
  const bucket = {
    put,
    head: async (name: string) => (files.has(name) ? { ...files.get(name), version: '1', etag: 'old' } : null),
    list: async () => ({ objects: [] }),
    get: async (name: string) => ({ body: stream(files.get(name)!.bytes), version: '1' }),
    delete: async (names: string[]) => names.forEach((name) => files.delete(name)),
  } as unknown as Parameters<typeof uploadSpaceFile>[0];
  return { bucket, files, put };
}

describe('Space uploads', () => {
  beforeEach(() =>
    vi.stubGlobal(
      'FixedLengthStream',
      class extends TransformStream {
        constructor() {
          super();
        }
      },
    ),
  );
  afterEach(() => vi.unstubAllGlobals());
  it.each([undefined, 700000])(
    'publishes with metadata and an atomic create condition (length %s)',
    async (contentLength) => {
      const { bucket, files, put } = fixture();
      const bytes: Uint8Array = new Uint8Array(700000).fill(7);
      const sha256 = digest(bytes);
      expect(
        await uploadSpaceFile(bucket, key, stream(bytes), { ...options, contentLength, createOnly: true }),
      ).toEqual({ size: bytes.length, modifiedAt: 42, sha256 });
      expect([...files.keys()]).toEqual([key]);
      expect(digest(files.get(key)!.bytes)).toBe(sha256);
      expect(put.mock.calls.at(-1)?.[2]).toMatchObject({
        onlyIf: { etagDoesNotMatch: '*' },
        customMetadata: { sha256, orgId: 'acme' },
      });
      await expect(uploadSpaceFile(bucket, key, stream(), { ...options, createOnly: true })).rejects.toMatchObject({
        status: 409,
      });
    },
  );
  it('fails closed without v2 SHA metadata and streams historical v1 before ETag CAS', async () => {
    const { bucket, files, put } = fixture();
    const bytes: Uint8Array = new Uint8Array([9]);
    const expected = { ...options, expectedSha256: digest(bytes) };
    await expect(uploadSpaceFile(bucket, key, stream(), expected)).rejects.toMatchObject({ status: 404 });
    files.set(key, { bytes });
    await expect(uploadSpaceFile(bucket, key, stream(), expected)).rejects.toMatchObject({ status: 409 });
    expect(put).not.toHaveBeenCalled();
    files.set('space/users/example', { bytes });
    await uploadSpaceFile(bucket, 'space/users/example', stream(), expected);
    expect(put.mock.calls.at(-1)?.[2]?.onlyIf).toEqual({ etagMatches: 'old' });
  });
  it('checks the actual length before publication and removes staged data', async () => {
    const { bucket, files } = fixture();
    await expect(uploadSpaceFile(bucket, key, stream(), { ...options, contentLength: 4 })).rejects.toMatchObject({
      status: 400,
    });
    await expect(
      uploadSpaceFile(bucket, key, stream(), { ...options, contentLength: 2, maxBytes: 2 }),
    ).rejects.toMatchObject({ status: 413 });
    expect(files.size).toBe(0);
  });
  it('cleans temporary parts on oversize, abort, and commit conflicts', async () => {
    const { bucket, files, put } = fixture();
    await expect(uploadSpaceFile(bucket, key, stream(), { ...options, maxBytes: 2 })).rejects.toMatchObject({
      status: 413,
    });
    await expect(
      uploadSpaceFile(bucket, key, stream(), { ...options, signal: AbortSignal.abort() }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    const write = put.getMockImplementation()!;
    put.mockImplementation(async (...args) => (args[0] === key ? null! : write(...args)));
    await expect(uploadSpaceFile(bucket, key, stream(), { ...options, createOnly: true })).rejects.toMatchObject({
      status: 409,
    });
    expect(files.size).toBe(0);
  });
  it('preserves conflict status across account RPC', async () => {
    const authority = {
      accountUpload: async () => ({ status: 409, message: 'changed' }),
    } as unknown as AccountAuthority;
    const rows = resolveAccountRows(authority, 'person', 'personal', '/root');
    await expect(rows.writeSpaceStream!('/root/example', stream(), options)).rejects.toMatchObject({ status: 409 });
  });
});
