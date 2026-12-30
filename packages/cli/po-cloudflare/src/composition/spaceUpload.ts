import { createHash } from 'virtual:po-worker-crypto';

import { R2PutConflict, SpaceUploadError } from '../dataTypes/spaceUploadErrors';
import { COMPUTER_MAX_FILE_BYTES } from './computerFileStore';
import { defaultEdgeLogger } from './edgeLogger';
import type { R2Mutations } from './r2FileStore';
import { r2StreamMetadata } from './r2Keys';

export interface SpaceUploadOptions {
  contentLength?: number;
  maxBytes: number;
  createOnly: boolean;
  expectedSha256?: string;
  signal?: AbortSignal;
}
export interface SpaceUploadResult {
  size: number;
  modifiedAt: number;
  sha256: string;
}
export type SpaceStreamWriter = (
  target: string,
  body: ReadableStream<Uint8Array>,
  options: SpaceUploadOptions,
) => Promise<SpaceUploadResult>;

export async function firstVisible(bucket: R2Bucket, prefix: string, mutations?: R2Mutations) {
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ prefix, limit: cursor ? 128 : 1, ...(cursor && { cursor }) });
    for (const obj of page.objects) if (!mutations || !(await mutations.hidden(obj.key))) return obj;
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return undefined;
}

async function condition(
  bucket: R2Bucket,
  key: string,
  { createOnly, expectedSha256, signal }: SpaceUploadOptions,
  mutations?: R2Mutations,
) {
  const current = (await mutations?.hidden(key)) ? null : await bucket.head(key);
  if (!current && (await firstVisible(bucket, key + '/', mutations)))
    throw new SpaceUploadError({ status: 409, message: 'Destination is a directory' });
  if (createOnly && current) throw new SpaceUploadError({ status: 409, message: 'File already exists' });
  if (expectedSha256 !== undefined) {
    if (!current) throw new SpaceUploadError({ status: 404, message: 'File not found' });
    let digest = current.customMetadata?.sha256;
    if (!key.startsWith('v2/')) {
      const previous = await bucket.get(key);
      if (!previous || previous.version !== current.version) {
        await previous?.body.cancel();
        throw new SpaceUploadError({ status: 409, message: 'File changed' });
      }
      const hash = createHash('sha256');
      await previous.body.pipeTo(
        new WritableStream({
          write(chunk) {
            hash.update(chunk);
          },
        }),
        { signal },
      );
      digest = hash.digest('hex');
    }
    if (!digest || digest !== expectedSha256) throw new SpaceUploadError({ status: 409, message: 'File changed' });
    return { etagMatches: current.etag };
  }
  return createOnly ? { etagDoesNotMatch: '*' } : undefined;
}

// R2 requires a known size. Drain or cancel both ends before deleting temporary objects.
export async function putStream(
  bucket: R2Bucket,
  key: string,
  size: number,
  body: ReadableStream<Uint8Array>,
  options: R2PutOptions,
  signal?: AbortSignal,
  mutations?: R2Mutations,
) {
  const fixed = new FixedLengthStream(size);
  const stop = new AbortController();
  const pump = body.pipeTo(fixed.writable, { signal: signal ? AbortSignal.any([signal, stop.signal]) : stop.signal });
  const put = (
    mutations ? mutations.put(key, fixed.readable, size, options) : bucket.put(key, fixed.readable, options)
  ).then((object) => {
    if (!object) throw new R2PutConflict({ status: 409, message: 'File changed' });
    return object;
  });
  try {
    const [object] = await Promise.all([put, pump]);
    return object;
  } finally {
    stop.abort();
    if (!fixed.readable.locked)
      await fixed.readable.cancel().catch(() => defaultEdgeLogger.warn('Upload stream cancellation failed.'));
    await Promise.allSettled([pump, put]);
  }
}

export async function uploadSpaceFile(
  bucket: R2Bucket,
  key: string,
  body: ReadableStream<Uint8Array>,
  options: SpaceUploadOptions,
  mutations?: R2Mutations,
): Promise<SpaceUploadResult> {
  const { contentLength, signal } = options;
  signal?.throwIfAborted();
  const limit = Math.min(options.maxBytes, COMPUTER_MAX_FILE_BYTES);
  if (!Number.isSafeInteger(limit) || (contentLength ?? 0) > limit)
    throw new SpaceUploadError({ status: 413, message: 'File too large' });
  if (contentLength !== undefined && (!Number.isSafeInteger(contentLength) || contentLength < 0))
    throw new SpaceUploadError({ status: 400, message: 'Invalid upload length' });
  const onlyIf = await condition(bucket, key, options, mutations);
  const prefix = key.startsWith('v2/') ? key.split('/').slice(0, 3).join('/') + '/' : '';
  const temp = prefix + 'tmp/' + crypto.randomUUID();
  const keys: string[] = [];
  const hash = createHash('sha256');
  let size = 0;
  function measure(chunk: Uint8Array) {
    size += chunk.byteLength;
    if (size > limit) throw new SpaceUploadError({ status: 413, message: 'File too large' });
    if (contentLength !== undefined && size > contentLength)
      throw new SpaceUploadError({ status: 400, message: 'Invalid upload length' });
    hash.update(chunk);
  }
  try {
    if (contentLength !== undefined) {
      keys.push(temp);
      const measured = body.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            measure(chunk);
            controller.enqueue(chunk);
          },
        }),
      );
      await putStream(bucket, temp, contentLength, measured, {}, signal);
      if (size !== contentLength) throw new SpaceUploadError({ status: 400, message: 'Invalid upload length' });
    } else {
      // Chunked HTTP uploads have no length to pass to FixedLengthStream until EOF.
      const buffer = new Uint8Array(512 * 1024);
      let used = 0;
      async function flush() {
        const part = temp + '-' + keys.length;
        keys.push(part);
        await bucket.put(part, buffer.subarray(0, used));
        used = 0;
      }
      await body.pipeTo(
        new WritableStream<Uint8Array>({
          async write(chunk) {
            measure(chunk);
            while (chunk.length) {
              const n = Math.min(buffer.length - used, chunk.length);
              buffer.set(chunk.subarray(0, n), used);
              used += n;
              chunk = chunk.subarray(n);
              if (used === buffer.length) await flush();
            }
          },
          async close() {
            if (used) await flush();
          },
        }),
        { signal },
      );
    }
    signal?.throwIfAborted();
    const sha256 = hash.digest('hex');
    const customMetadata = r2StreamMetadata(key, sha256);
    let index = 0;
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    const staged = new ReadableStream<Uint8Array>({
      async pull(controller) {
        while (reader || index < keys.length) {
          if (!reader) {
            const part = await bucket.get(keys[index++]);
            if (!part) throw new Error('Missing staged upload');
            reader = part.body.getReader();
          }
          const next = await reader.read();
          if (!next.done) return controller.enqueue(next.value);
          reader = undefined;
        }
        controller.close();
      },
      cancel: () => reader?.cancel(),
    });
    const result = await putStream(bucket, key, size, staged, { onlyIf, customMetadata, sha256 }, signal, mutations);
    return { size, modifiedAt: result.uploaded.getTime(), sha256 };
  } finally {
    if (keys.length) await bucket.delete(keys);
  }
}
