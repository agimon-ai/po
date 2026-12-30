import { bindNativeByteCodec } from '@agimon-ai/po-core/native';
import { afterEach, describe, expect, it, vi } from 'vitest';

const transport = vi.hoisted(() => ({
  list: vi.fn(),
  preview: vi.fn(),
  content: vi.fn(),
  session: vi.fn(),
  move: vi.fn(),
}));
// The bounded reads are pure helpers; the rest of the native component library needs React Native.
vi.mock('@agimon-ai/po-native-components', () => import('@agimon-ai/po-web-components/text'));
vi.mock('../generated/client.native', () => ({
  api: {
    session: (id: string) => {
      transport.session(id);
      return transport;
    },
  },
}));

import {
  fetchArtifactMedia,
  fetchArtifactPreview,
  fetchArtifacts,
  moveArtifactToSpace,
  prepareArtifactSave,
} from '../src/extensions/workspaces/sessions/(frontend)/_lib/artifactsApi.native';

afterEach(() => vi.resetAllMocks());
const signal = () => new AbortController().signal;
const response = (body: number[], headers: Record<string, string>, status = 200) => ({
  ok: true,
  status,
  response: new Response(new Uint8Array(body), { status, headers }),
});

function probe(size = 4) {
  return response(
    [1],
    { 'content-range': `bytes 0-0/${size}`, 'content-length': '1', etag: '"v1"', 'content-type': 'image/png' },
    206,
  );
}

describe('native artifact transport', () => {
  it('previews admitted 5 MiB media without an oversized sealed response', async () => {
    const bytes = new Uint8Array(5 * 1024 * 1024).fill(123);
    transport.content.mockImplementation(async ({ headers }: { headers?: Record<string, string> }) => {
      const range = /^bytes=(\d+)-(\d+)$/u.exec(headers?.Range ?? '');
      const start = range ? Number(range[1]) : 0;
      const end = range ? Number(range[2]) : bytes.length - 1;
      const body = bytes.slice(start, end + 1);
      // Native responses encode bytes in the JSON envelope, then encrypt/base64 that envelope.
      const wireSize = 4 * Math.ceil(JSON.stringify({ body: Buffer.from(body).toString('base64') }).length / 3);
      if (wireSize > 8 * 1024 * 1024) throw new Error('Sealed response exceeds 8 MiB.');
      return response(
        [...body],
        {
          'content-type': 'image/png',
          'content-length': String(body.length),
          etag: '"large"',
          ...(range ? { 'content-range': `bytes ${start}-${end}/${bytes.length}` } : {}),
        },
        range ? 206 : 200,
      );
    });
    await expect(fetchArtifactMedia('one', 'large.png', signal())).resolves.toEqual({
      data: Buffer.from(bytes).toString('base64'),
      mimeType: 'image/png',
    });
    expect(transport.content).toHaveBeenCalledTimes(6);
  });
  it('does not request more media ranges after cancellation', async () => {
    const controller = new AbortController();
    transport.content.mockResolvedValueOnce(probe(3 * 1024 * 1024));
    transport.content.mockImplementationOnce(async () => {
      controller.abort();
      return response(
        [...new Uint8Array(1024 * 1024)],
        {
          'content-range': `bytes 0-${1024 * 1024 - 1}/${3 * 1024 * 1024}`,
          etag: '"v1"',
        },
        206,
      );
    });
    await expect(fetchArtifactMedia('one', 'image.png', controller.signal)).rejects.toThrow('cancelled');
    expect(transport.content).toHaveBeenCalledTimes(2);
  });

  it('uses session-owned generated API calls and rejects malformed inventories and previews', async () => {
    transport.list.mockResolvedValue({ ok: true, data: { items: [] } });
    await expect(fetchArtifacts('one', signal())).resolves.toEqual({ items: [] });
    expect(transport.session).toHaveBeenCalledWith('one');
    transport.list.mockResolvedValue({ ok: true, data: { items: [{ path: '/escape' }] } });
    await expect(fetchArtifacts('one', signal())).rejects.toThrow('invalid artifact list');
    transport.preview.mockResolvedValue({
      ok: true,
      data: { path: 'brief.md', content: '# Brief', mimeType: 'text/markdown' },
    });
    await expect(fetchArtifactPreview('one', 'brief.md', signal())).resolves.toMatchObject({ content: '# Brief' });
    expect(transport.preview).toHaveBeenCalledWith(expect.objectContaining({ query: { path: 'brief.md' } }));
    transport.preview.mockResolvedValue({ ok: false, error: 'Missing artifact' });
    await expect(fetchArtifactPreview('one', 'missing.md', signal())).rejects.toThrow('Missing artifact');
  });

  it.each([
    [[], ''],
    [[1], 'AQ=='],
    [[1, 2], 'AQI='],
    [[1, 2, 3], 'AQID'],
    [[255, 254, 253, 252], '//79/A=='],
  ])('encodes bounded media bytes %j without browser or Node globals', async (bytes, encoded) => {
    if (bytes.length) {
      transport.content.mockResolvedValueOnce(probe(bytes.length));
      transport.content.mockResolvedValueOnce(
        response(
          bytes,
          {
            'content-range': `bytes 0-${bytes.length - 1}/${bytes.length}`,
            etag: '"v1"',
          },
          206,
        ),
      );
    } else
      transport.content.mockResolvedValueOnce(
        response([], {
          'content-length': '0',
          etag: '"empty"',
          'content-type': 'image/png',
        }),
      );
    await expect(fetchArtifactMedia('one', 'image.png', signal())).resolves.toEqual({
      data: encoded,
      mimeType: 'image/png',
    });
  });

  it('rejects oversized or unknown totals before requesting media chunks and validates MIME', async () => {
    transport.content.mockResolvedValueOnce(probe(5 * 1024 * 1024 + 1));
    await expect(fetchArtifactMedia('one', 'image.png', signal())).rejects.toThrow('too large');
    expect(transport.content).toHaveBeenCalledTimes(1);
    transport.content.mockResolvedValueOnce(response([1], { 'content-type': 'image/png' }));
    await expect(fetchArtifactMedia('one', 'image.png', signal())).rejects.toThrow('bounded downloads');
    transport.content.mockResolvedValueOnce(
      response(
        [1],
        {
          'content-range': 'bytes 0-0/1',
          etag: '"v1"',
          'content-type': 'text/html',
        },
        206,
      ),
    );
    await expect(fetchArtifactMedia('one', 'image.png', signal())).rejects.toThrow('media type');
  });

  it('hands the native saver bounded version-checked reads, never an arbitrary project file URL', async () => {
    transport.content.mockResolvedValueOnce(probe());
    const request = await prepareArtifactSave('one', 'images/image.png', signal());
    expect(request.name).toBe('image.png');
    expect(request.size).toBe(4);
    expect(transport.content).toHaveBeenLastCalledWith(
      expect.objectContaining({ query: { path: 'images/image.png' }, headers: { Range: 'bytes=0-0' } }),
    );
    transport.content.mockResolvedValueOnce(response([2, 3], { 'content-range': 'bytes 1-2/4', etag: '"v1"' }, 206));
    await expect(request.read(1, 2, signal())).resolves.toEqual(new Uint8Array([2, 3]));
    expect(transport.content).toHaveBeenLastCalledWith(
      expect.objectContaining({ headers: { Range: 'bytes=1-2', 'If-Match': '"v1"' } }),
    );
    await expect(request.read(0, 1024 * 1024 + 1, signal())).rejects.toThrow('Invalid download range');
  });

  it('rejects changed, short, or non-range responses and cancellation', async () => {
    transport.content.mockResolvedValueOnce(probe());
    const request = await prepareArtifactSave('one', 'image.png', signal());
    transport.content.mockResolvedValueOnce(response([1], { 'content-range': 'bytes 0-0/4', etag: '"v2"' }, 206));
    await expect(request.read(0, 1, signal())).rejects.toThrow('changed');
    transport.content.mockResolvedValueOnce(response([1], { 'content-range': 'bytes 0-1/4', etag: '"v1"' }, 206));
    await expect(request.read(0, 2, signal())).rejects.toThrow('incomplete');
    transport.content.mockResolvedValueOnce(response([1, 2, 3, 4], { 'content-length': '4', etag: '"v1"' }));
    await expect(prepareArtifactSave('one', 'image.png', signal())).rejects.toThrow('bounded downloads');
    const controller = new AbortController();
    controller.abort();
    await expect(request.read(0, 1, controller.signal)).rejects.toThrow('cancelled');
  });

  it('keeps temporary list, media and version-checked save calls scoped to their session', async () => {
    transport.list.mockResolvedValueOnce({ ok: true, data: { items: [], temporaryRoot: '/tmp/session-one' } });
    expect(await fetchArtifacts('one', signal(), 'temporary')).toEqual({
      items: [],
      temporaryRoot: '/tmp/session-one',
    });
    expect(transport.list).toHaveBeenCalledWith(expect.objectContaining({ query: { scope: 'temporary' } }));
    transport.content.mockResolvedValueOnce(probe(1));
    transport.content.mockResolvedValueOnce(response([1], { 'content-range': 'bytes 0-0/1', etag: '"v1"' }, 206));
    await fetchArtifactMedia('one', 'image.png', signal(), 'temporary');
    expect(transport.content).toHaveBeenLastCalledWith(
      expect.objectContaining({ query: { preview: 'image', path: 'image.png', scope: 'temporary' } }),
    );
    transport.content.mockResolvedValueOnce(probe());
    const request = await prepareArtifactSave('one', 'image.png', signal(), 'temporary');
    transport.content.mockResolvedValueOnce(response([2], { 'content-range': 'bytes 1-1/4', etag: '"v1"' }, 206));
    expect(await request.read(1, 1, signal())).toEqual(new Uint8Array([2]));
    expect(transport.content).toHaveBeenLastCalledWith(
      expect.objectContaining({
        query: { path: 'image.png', scope: 'temporary' },
        headers: { Range: 'bytes=1-1', 'If-Match': '"v1"' },
      }),
    );
  });

  it('supports an empty artifact download using a validated zero-byte response', async () => {
    transport.content.mockResolvedValueOnce(
      response([], { 'content-length': '0', etag: '"empty"', 'content-type': 'text/plain' }),
    );
    const request = await prepareArtifactSave('one', 'empty.txt', signal());
    expect(request.size).toBe(0);
    expect(request.name).toBe('empty.txt');
  });
});

// Node tests supply bytes through the same host capability as native compositions.
bindNativeByteCodec({
  encode: (bytes, urlSafe) => Buffer.from(bytes).toString(urlSafe ? 'base64url' : 'base64'),
  decode: (text) => new Uint8Array(Buffer.from(text, 'base64')),
});

it('moves into the named space and preserves move refusal and partial results', async () => {
  transport.move.mockResolvedValue({
    ok: false,
    status: 409,
    error: 'Personal already has a file with this name. Rename one first.',
  });
  await expect(moveArtifactToSpace('one', 'brief.md')).rejects.toThrow(
    'Personal already has a file with this name. Rename one first.',
  );
  expect(transport.move).toHaveBeenLastCalledWith({ body: { path: 'brief.md' } });
  transport.move.mockResolvedValue({
    ok: true,
    data: { path: 'brief.md', reference: '@space:team/brief.md', partial: 'Source retained' },
  });
  await expect(moveArtifactToSpace('one', 'brief.md', 'team')).resolves.toMatchObject({ partial: 'Source retained' });
  expect(transport.move).toHaveBeenLastCalledWith({ body: { path: 'brief.md', space: 'team' } });
});
