/** A file the host saves through bounded, version-checked range reads. */
export interface BoundedFileSource {
  name: string;
  mimeType: string;
  size: number;
  signal: AbortSignal;
  read: (offset: number, count: number, signal: AbortSignal) => Promise<Uint8Array>;
}

/** One ranged read of the file's content route; the owner turns transport failures into errors. */
export type FileRangeLoader = (headers: Record<string, string>, signal: AbortSignal) => Promise<Response>;

const CHUNK_BYTES = 1024 * 1024;

/** Probes the file once, then reads only ranges of that version; a change mid-download fails instead of mixing. */
export async function boundedFileSource(
  path: string,
  load: FileRangeLoader,
  signal: AbortSignal,
): Promise<BoundedFileSource> {
  const probe = await load({ Range: 'bytes=0-0' }, signal);
  const range = /^bytes 0-0\/(\d+)$/u.exec(probe.headers.get('content-range') ?? '');
  const empty =
    (probe.status === 416 && probe.headers.get('content-range') === 'bytes */0') ||
    (probe.status === 200 && probe.headers.get('content-length') === '0');
  if (!empty && (probe.status !== 206 || !range)) throw new Error('This file does not support bounded downloads.');
  const size = empty ? 0 : Number(range![1]);
  if (!Number.isSafeInteger(size) || size < 0) throw new Error('Invalid file size.');
  if ((await probe.arrayBuffer()).byteLength !== (empty ? 0 : 1)) throw new Error('Invalid file response.');
  if (signal.aborted) throw new Error('Download cancelled.');
  const version = probe.headers.get('etag');
  if (!version) throw new Error('The file has no version validator.');
  return {
    name: path.split('/').at(-1) ?? 'file',
    mimeType: probe.headers.get('content-type')?.split(';')[0]?.trim() || 'application/octet-stream',
    size,
    signal,
    read: async (offset, count, signal) => {
      if (
        !Number.isSafeInteger(offset) ||
        !Number.isSafeInteger(count) ||
        offset < 0 ||
        count < 1 ||
        count > CHUNK_BYTES ||
        offset + count > size
      )
        throw new Error('Invalid download range.');
      const end = offset + count - 1;
      const response = await load({ Range: `bytes=${offset}-${end}`, 'If-Match': version }, signal);
      if (
        response.status !== 206 ||
        response.headers.get('etag') !== version ||
        response.headers.get('content-range') !== `bytes ${offset}-${end}/${size}`
      )
        throw new Error('The file changed or its range response is invalid.');
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (signal.aborted) throw new Error('Download cancelled.');
      if (bytes.byteLength !== count) throw new Error('The file response is incomplete.');
      return bytes;
    },
  };
}

/** The whole of a small media file, refused past `maxBytes` or for a type the host cannot preview. */
export async function readMediaBytes(
  source: BoundedFileSource,
  maxBytes: number,
  signal: AbortSignal,
): Promise<{ bytes: Uint8Array; mimeType: string }> {
  if (source.size > maxBytes) throw new Error('This media is too large to preview.');
  const mimeType = source.mimeType.toLowerCase();
  if (!/^(?:image\/[a-z0-9.+-]+|audio\/[a-z0-9.+-]+|video\/[a-z0-9.+-]+|application\/pdf)$/u.test(mimeType))
    throw new Error('This media type cannot be previewed.');
  const bytes = new Uint8Array(source.size);
  for (let offset = 0; offset < source.size; offset += CHUNK_BYTES)
    bytes.set(await source.read(offset, Math.min(CHUNK_BYTES, source.size - offset), signal), offset);
  return { bytes, mimeType };
}

/**
 * A file past the single-read cap, gathered in ranges of one version and refused past `maxBytes`.
 * The loader throws for a refused read; a changed or short range fails instead of mixing versions.
 */
export async function rangedFileBlob(
  load: FileRangeLoader,
  chunkBytes: number,
  maxBytes: number,
  signal: AbortSignal,
): Promise<Blob> {
  const parts: Blob[] = [];
  let offset = 0;
  let size = 1;
  let version: string | undefined;
  let type = '';
  while (offset < size) {
    const part = await load(
      { range: `bytes=${offset}-${offset + chunkBytes - 1}`, ...(version ? { 'if-match': version } : {}) },
      signal,
    );
    const match = /^bytes (\d+)-(\d+)\/(\d+)$/u.exec(part.headers.get('content-range') ?? '');
    if (part.status !== 206 || !match || Number(match[1]) !== offset)
      throw new Error('This file changed while loading.');
    size = Number(match[3]);
    if (size > maxBytes) throw new Error('This file is too large to load.');
    version ??= part.headers.get('etag') ?? undefined;
    type ||= part.headers.get('content-type') ?? '';
    const blob = await part.blob();
    if (blob.size !== Number(match[2]) - offset + 1) throw new Error('This file changed while loading.');
    parts.push(blob);
    offset += blob.size;
  }
  return new Blob(parts, { type });
}
