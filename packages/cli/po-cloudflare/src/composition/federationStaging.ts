import { r2Id } from './r2Keys';

export interface StagedBody {
  digest: string;
  openStream(): Promise<ReadableStream<Uint8Array>>;
  cleanup(): Promise<void>;
}

/** Only called after durable replay admission. Never tee an upload into an unbounded queue. */
export async function stageFederationBody(request: Request, bucket: R2Bucket, org: string): Promise<StagedBody> {
  const length = request.headers.get('content-length');
  if (!length || !/^[0-9]+$/.test(length) || Number(length) > 32 * 1024 * 1024 || (!request.body && Number(length)))
    throw new Error('Invalid upload length');
  const key = 'v2/orgs/' + r2Id(org) + '/tmp/' + crypto.randomUUID();
  const fixed = new FixedLengthStream(Number(length));
  const hash = new crypto.DigestStream('SHA-256');
  const writer = hash.getWriter();
  const stream =
    request.body ??
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.close();
      },
    });
  const cleanup = () => bucket.delete(key);
  const abort = new AbortController();
  const put = bucket.put(key, fixed.readable);
  const pump = stream
    .pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        async transform(chunk, controller) {
          await writer.write(chunk);
          controller.enqueue(chunk);
        },
        async flush() {
          await writer.close();
        },
      }),
    )
    .pipeTo(fixed.writable, { signal: abort.signal });
  try {
    const [object, , digest] = await Promise.all([put, pump, hash.digest]);
    if (!object || object.size !== Number(length)) throw new Error('Incomplete staged upload');
    return {
      digest: btoa(String.fromCharCode(...new Uint8Array(digest)))
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, ''),
      async openStream() {
        const current = await bucket.get(key);
        if (!current || current.version !== object.version) throw new Error('Staged upload changed');
        return current.body;
      },
      cleanup,
    };
  } catch (error) {
    abort.abort();
    await Promise.allSettled([pump, put, writer.abort()]);
    await cleanup();
    throw error;
  }
}
