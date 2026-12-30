import { describe, expect, it, vi } from 'vitest';

import { boundedFileSource, rangedFileBlob, readMediaBytes, type FileRangeLoader } from '../../src/lib/fileDownload';

const signal = () => new AbortController().signal;
const response = (body: number[], headers: Record<string, string>, status = 200) =>
  new Response(status === 416 ? null : new Uint8Array(body), { status, headers });
const probe = (size = 4, type = 'image/png') =>
  response(
    [1],
    { 'content-range': `bytes 0-0/${size}`, 'content-length': '1', etag: '"v1"', 'content-type': type },
    206,
  );

describe('bounded file source', () => {
  it('probes once, then reads only version-checked ranges of that file', async () => {
    const load = vi.fn<FileRangeLoader>().mockResolvedValueOnce(probe());
    const source = await boundedFileSource('images/image.png', load, signal());
    expect(source).toMatchObject({ name: 'image.png', mimeType: 'image/png', size: 4 });
    expect(load).toHaveBeenLastCalledWith({ Range: 'bytes=0-0' }, expect.any(AbortSignal));
    load.mockResolvedValueOnce(response([2, 3], { 'content-range': 'bytes 1-2/4', etag: '"v1"' }, 206));
    await expect(source.read(1, 2, signal())).resolves.toEqual(new Uint8Array([2, 3]));
    expect(load).toHaveBeenLastCalledWith({ Range: 'bytes=1-2', 'If-Match': '"v1"' }, expect.any(AbortSignal));
    await expect(source.read(0, 1024 * 1024 + 1, signal())).rejects.toThrow('Invalid download range');
    await expect(source.read(3, 2, signal())).rejects.toThrow('Invalid download range');
  });

  it('rejects changed, short and non-range responses, a missing validator, and cancellation', async () => {
    const load = vi.fn<FileRangeLoader>().mockResolvedValueOnce(probe());
    const source = await boundedFileSource('a.png', load, signal());
    load.mockResolvedValueOnce(response([1], { 'content-range': 'bytes 0-0/4', etag: '"v2"' }, 206));
    await expect(source.read(0, 1, signal())).rejects.toThrow('changed');
    load.mockResolvedValueOnce(response([1], { 'content-range': 'bytes 0-1/4', etag: '"v1"' }, 206));
    await expect(source.read(0, 2, signal())).rejects.toThrow('incomplete');
    const cancelled = new AbortController();
    load.mockImplementationOnce(async () => {
      cancelled.abort();
      return response([1], { 'content-range': 'bytes 0-0/4', etag: '"v1"' }, 206);
    });
    await expect(source.read(0, 1, cancelled.signal)).rejects.toThrow('cancelled');
    load.mockResolvedValueOnce(response([1, 2, 3, 4], { 'content-length': '4', etag: '"v1"' }));
    await expect(boundedFileSource('a.png', load, signal())).rejects.toThrow('bounded downloads');
    load.mockResolvedValueOnce(response([1], { 'content-range': 'bytes 0-0/4' }, 206));
    await expect(boundedFileSource('a.png', load, signal())).rejects.toThrow('version validator');
  });

  it('accepts an empty file from either a zero-length body or an unsatisfiable range', async () => {
    const empty = await boundedFileSource(
      'empty.txt',
      async () => response([], { 'content-length': '0', etag: '"e"', 'content-type': 'text/plain' }),
      signal(),
    );
    expect(empty).toMatchObject({ size: 0, name: 'empty.txt', mimeType: 'text/plain' });
    const unsatisfiable = await boundedFileSource(
      'empty.bin',
      async () => response([], { 'content-range': 'bytes */0', etag: '"e"' }, 416),
      signal(),
    );
    expect(unsatisfiable).toMatchObject({ size: 0, mimeType: 'application/octet-stream' });
  });
});

describe('media bytes', () => {
  it('reads small previewable media whole and refuses oversized or unpreviewable files first', async () => {
    const load = vi.fn<FileRangeLoader>().mockResolvedValueOnce(probe(2));
    const source = await boundedFileSource('a.png', load, signal());
    load.mockResolvedValueOnce(response([7, 8], { 'content-range': 'bytes 0-1/2', etag: '"v1"' }, 206));
    expect(await readMediaBytes(source, 10, signal())).toEqual({
      bytes: new Uint8Array([7, 8]),
      mimeType: 'image/png',
    });
    await expect(readMediaBytes(source, 1, signal())).rejects.toThrow('too large');
    const html = await boundedFileSource('a.html', async () => probe(1, 'text/html'), signal());
    await expect(readMediaBytes(html, 10, signal())).rejects.toThrow('media type');
  });
});

describe('ranged file blob', () => {
  const part = (bytes: number[], start: number, total: number) =>
    response(
      bytes,
      {
        'content-range': `bytes ${start}-${start + bytes.length - 1}/${total}`,
        etag: `"v1"`,
        'content-type': 'video/mp4',
      },
      206,
    );

  it('gathers ranges of one version into a typed blob', async () => {
    const load = vi
      .fn<FileRangeLoader>()
      .mockResolvedValueOnce(part([1, 2], 0, 3))
      .mockResolvedValueOnce(part([3], 2, 3));
    const blob = await rangedFileBlob(load, 2, 10, signal());
    expect(blob.type).toBe('video/mp4');
    expect([...new Uint8Array(await blob.arrayBuffer())]).toEqual([1, 2, 3]);
    expect(load).toHaveBeenLastCalledWith({ range: 'bytes=2-3', 'if-match': `"v1"` }, expect.any(AbortSignal));
  });

  it('refuses a file past the cap, a full reply, and a short range', async () => {
    await expect(
      rangedFileBlob(vi.fn<FileRangeLoader>().mockResolvedValue(part([1, 2], 0, 11)), 2, 10, signal()),
    ).rejects.toThrow('too large');
    await expect(
      rangedFileBlob(vi.fn<FileRangeLoader>().mockResolvedValue(response([1], {})), 2, 10, signal()),
    ).rejects.toThrow('changed');
    const short = response([1], { 'content-range': 'bytes 0-1/3' }, 206);
    await expect(rangedFileBlob(vi.fn<FileRangeLoader>().mockResolvedValue(short), 2, 10, signal())).rejects.toThrow(
      'changed',
    );
  });
});
