import { bindSessionApiWorkspace } from '@agimon-ai/po-core/web';
import { beforeEach as beforeEachApiRoutes } from 'vitest';
beforeEachApiRoutes(() => bindSessionApiWorkspace(() => 'test-workspace'));
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

import { SessionAssetError, sessionAssetError } from '../../src/exports/types';
import { sealedHttpSession } from '../../src/web/lib/sealedSession';
import {
  loadParticipantAvatar,
  loadSessionAsset,
  loadSessionAttachment,
  uploadSessionAttachment,
} from '../../src/web/lib/sessionAsset';

const fetchSpy = vi.spyOn(sealedHttpSession, 'fetch');

afterEach(() => {
  vi.clearAllMocks();
});

afterAll(() => {
  vi.restoreAllMocks();
});

describe('loadParticipantAvatar', () => {
  it('reads a session-scoped participant picture through authenticated sealed transport', async () => {
    fetchSpy.mockResolvedValue(new Response('picture', { headers: { 'content-type': 'image/png' } }));
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:participant');
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const asset = await loadParticipantAvatar('s 1', 'u/owner');
    expect(fetchSpy).toHaveBeenCalledExactlyOnceWith(
      '/api/workspaces/test-workspace/sessions/s%201/plugins/profile/person/u%2Fowner/avatar',
      { cache: 'no-store', credentials: 'same-origin' },
    );
    expect(asset?.url).toBe('blob:participant');
    asset?.dispose();
    asset?.dispose();
    expect(revoke).toHaveBeenCalledExactlyOnceWith('blob:participant');
  });
  // Results are shared for the page, so each case below reads its own person.
  it.each([404, 403])('does not broaden a refused or absent picture read (%s)', async (status) => {
    fetchSpy.mockResolvedValue(new Response(null, { status }));
    if (status === 404) expect(await loadParticipantAvatar('s', `u-${status}`)).toBeNull();
    else await expect(loadParticipantAvatar('s', `u-${status}`)).rejects.toThrow('(403)');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
  it('rejects non-raster responses without making an object URL', async () => {
    fetchSpy.mockResolvedValue(new Response('<svg/>', { headers: { 'content-type': 'image/svg+xml' } }));
    const create = vi.spyOn(URL, 'createObjectURL');
    expect(await loadParticipantAvatar('s', 'u-svg')).toBeNull();
    expect(create).not.toHaveBeenCalled();
  });
  it('shares one read between rows while each row owns its own URL', async () => {
    fetchSpy.mockResolvedValue(new Response('picture', { headers: { 'content-type': 'image/png' } }));
    vi.spyOn(URL, 'createObjectURL').mockReturnValueOnce('blob:first').mockReturnValueOnce('blob:second');
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const [first, second] = await Promise.all([
      loadParticipantAvatar('s', 'u-shared'),
      loadParticipantAvatar('s', 'u-shared'),
    ]);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    first?.dispose();
    expect(revoke).toHaveBeenCalledExactlyOnceWith('blob:first');
    expect(second?.url).toBe('blob:second');
  });
  it('shares a missing picture too', async () => {
    fetchSpy.mockResolvedValue(new Response(null, { status: 404 }));
    expect(await loadParticipantAvatar('s', 'u-missing')).toBeNull();
    expect(await loadParticipantAvatar('s', 'u-missing')).toBeNull();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});

describe('loadSessionAsset', () => {
  it('fetches binary data through the sealed HTTP channel without caching', async () => {
    fetchSpy.mockResolvedValue(
      new Response(new Uint8Array([0, 1, 2]), { headers: { 'Content-Type': 'image/png; charset=binary' } }),
    );
    const createUrl = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:session-file');
    const revokeUrl = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

    const asset = await loadSessionAsset('s 1', 'docs/a b.png');

    expect(fetchSpy).toHaveBeenCalledWith('/api/workspaces/test-workspace/sessions/s%201/file?path=docs%2Fa%20b.png', {
      cache: 'no-store',
      credentials: 'same-origin',
    });
    expect(createUrl).toHaveBeenCalledWith(expect.any(Blob));
    expect(asset).toMatchObject({ url: 'blob:session-file', contentType: 'image/png' });

    asset.dispose();
    asset.dispose();
    expect(revokeUrl).toHaveBeenCalledTimes(1);
    expect(revokeUrl).toHaveBeenCalledWith('blob:session-file');
  });

  it.each(['@artifact:generated-images/plan #1 & review.png', 'artifact:generated-images/plan #1 & review.png'])(
    'fetches %s through the owning session artifact route, not the working directory',
    async (reference) => {
      fetchSpy.mockResolvedValue(new Response('image', { headers: { 'Content-Type': 'image/png' } }));
      vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:artifact');
      const revokeUrl = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
      const asset = await loadSessionAsset('s 1', reference);
      expect(fetchSpy).toHaveBeenCalledExactlyOnceWith(
        '/api/workspaces/test-workspace/sessions/s%201/plugins/artifacts/content?path=generated-images%2Fplan%20%231%20%26%20review.png&preview=image',
        { cache: 'no-store', credentials: 'same-origin' },
      );
      expect(asset.url).toBe('blob:artifact');
      asset.dispose();
      asset.dispose();
      expect(revokeUrl).toHaveBeenCalledExactlyOnceWith('blob:artifact');
    },
  );
  it('does not retry a refused artifact against a broader file route', async () => {
    fetchSpy.mockResolvedValue(new Response(null, { status: 403 }));
    const createUrl = vi.spyOn(URL, 'createObjectURL');
    await expect(loadSessionAsset('session', 'artifact:../another-session/image.png')).rejects.toThrow('(403)');
    expect(fetchSpy).toHaveBeenCalledExactlyOnceWith(
      '/api/workspaces/test-workspace/sessions/session/plugins/artifacts/content?path=..%2Fanother-session%2Fimage.png&preview=image',
      { cache: 'no-store', credentials: 'same-origin' },
    );
    expect(createUrl).not.toHaveBeenCalled();
  });
  it('does not create an object URL for an unsuccessful response', async () => {
    fetchSpy.mockResolvedValue(new Response(null, { status: 404 }));
    const createUrl = vi.spyOn(URL, 'createObjectURL');

    await expect(loadSessionAsset('session', 'missing.txt')).rejects.toThrow('could not be loaded (404)');
    expect(createUrl).not.toHaveBeenCalled();
  });
});

describe('ranged and classified session reads', () => {
  it('gathers a file refused whole (413) in ranges of one version', async () => {
    fetchSpy.mockResolvedValueOnce(new Response(null, { status: 413 })).mockResolvedValueOnce(
      new Response(new Uint8Array([1, 2, 3]), {
        status: 206,
        headers: { 'content-range': 'bytes 0-2/3', 'content-type': 'video/mp4', etag: '"v1"' },
      }),
    );
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:ranged');
    const asset = await loadSessionAsset('s', 'clip.mp4');
    expect(asset).toMatchObject({ url: 'blob:ranged', contentType: 'video/mp4' });
    expect(fetchSpy).toHaveBeenLastCalledWith('/api/workspaces/test-workspace/sessions/s/file?path=clip.mp4', {
      cache: 'no-store',
      credentials: 'same-origin',
      headers: { range: `bytes=0-${String(25 * 1024 * 1024 - 1)}` },
    });
  });

  it('names an attachment 404 as expired, without retry', async () => {
    fetchSpy.mockResolvedValue(new Response(null, { status: 404 }));
    await expect(loadSessionAttachment('s', '/tmp/a.png')).rejects.toMatchObject({
      kind: 'expired',
      retryable: false,
    });
    expect(fetchSpy).toHaveBeenCalledExactlyOnceWith(
      '/api/workspaces/test-workspace/sessions/s/attachments?path=%2Ftmp%2Fa.png',
      { cache: 'no-store', credentials: 'same-origin' },
    );
  });

  it('names a Space read on a disconnected host as offline, with retry', async () => {
    fetchSpy.mockRejectedValue(new Error('not connected'));
    await expect(loadSessionAsset('h/s', '@space:team/a.png')).rejects.toMatchObject({
      kind: 'offline',
      retryable: true,
    });
  });
});

describe('uploadSessionAttachment', () => {
  it('posts the raw file through the sealed HTTP channel and returns where it was stored', async () => {
    fetchSpy.mockResolvedValue(
      Response.json(
        { path: '/host/attachments/a b.pdf', name: 'a b.pdf', size: 4, mimeType: 'application/pdf' },
        { status: 201 },
      ),
    );
    const file = new File(['%PDF'], 'a b.pdf', { type: 'application/pdf' });

    await expect(uploadSessionAttachment('s 1', file)).resolves.toEqual({
      path: '/host/attachments/a b.pdf',
      mimeType: 'application/pdf',
      size: 4,
    });
    expect(fetchSpy).toHaveBeenCalledWith('/api/workspaces/test-workspace/sessions/s%201/attachments?name=a%20b.pdf', {
      method: 'POST',
      body: file,
      credentials: 'same-origin',
      headers: { 'content-type': 'application/pdf' },
    });
  });

  it('sends an untyped file as octet-stream and rejects an unsuccessful response', async () => {
    fetchSpy.mockResolvedValue(new Response(null, { status: 413 }));

    await expect(uploadSessionAttachment('s', new File(['x'], 'blob'))).rejects.toThrow('could not be uploaded (413)');
    expect(fetchSpy).toHaveBeenCalledWith(
      '/api/workspaces/test-workspace/sessions/s/attachments?name=blob',
      expect.objectContaining({ headers: { 'content-type': 'application/octet-stream' } }),
    );
  });
});

describe('SessionAssetError identity', () => {
  it('exposes Effect tagged error identity and retryable getter', () => {
    const offline = new SessionAssetError({ kind: 'offline', status: undefined, message: 'offline' });
    expect(offline).toBeInstanceOf(Error);
    expect(offline).toBeInstanceOf(SessionAssetError);
    expect(offline._tag).toBe('SessionAssetError');
    expect(offline.name).toBe('SessionAssetError');
    expect(offline.kind).toBe('offline');
    expect(offline.status).toBeUndefined();
    expect(offline.message).toBe('offline');
    expect(offline.retryable).toBe(true);

    const notFound = sessionAssetError('/api/sessions/s/file?path=a.png', 404);
    expect(notFound).toBeInstanceOf(SessionAssetError);
    expect(notFound._tag).toBe('SessionAssetError');
    expect(notFound.kind).toBe('not-found');
    expect(notFound.status).toBe(404);
    expect(notFound.retryable).toBe(false);
  });
});
