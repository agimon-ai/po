import { bindSessionApiWorkspace } from '@agimon-ai/po-core/web';
import { beforeEach as beforeEachApiRoutes } from 'vitest';
beforeEachApiRoutes(() => bindSessionApiWorkspace(() => 'test-workspace'));
import { browserTransport } from '@agimon-ai/po-web-security/browser';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { loadAuthorMedia } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/authorMedia';

vi.mock('@agimon-ai/po-web-security/browser', () => ({ browserTransport: { fetch: vi.fn() } }));
vi.mock('@agimon-ai/po-web-components', async (original) => ({
  ...(await original<typeof import('@agimon-ai/po-web-components')>()),
  svgImageUrl: vi.fn((markup: string) => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(markup)}`),
}));
afterEach(() => vi.restoreAllMocks());

describe('Author remote media', () => {
  it.each(['image/gif', 'video/mp4'])('uses decrypted %s bytes instead of a raw API URL', async (type) => {
    const bytes = new Uint8Array([1, 2, 3]);
    vi.mocked(browserTransport.fetch).mockResolvedValue(new Response(bytes, { headers: { 'content-type': type } }));
    const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:review');
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const signal = new AbortController().signal;
    const asset = await loadAuthorMedia('/api/workspaces/test-workspace/sessions/s/file?path=review', signal);
    expect(browserTransport.fetch).toHaveBeenCalledWith('/api/workspaces/test-workspace/sessions/s/file?path=review', {
      signal,
      cache: 'no-store',
    });
    const blob = create.mock.calls[0]![0] as Blob;
    expect(blob.type).toBe(type);
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(bytes);
    expect(asset.url).toBe('blob:review');
    asset.dispose();
    asset.dispose();
    expect(revoke).toHaveBeenCalledExactlyOnceWith('blob:review');
  });

  it('does not create a URL for failed or cancelled delivery', async () => {
    const create = vi.spyOn(URL, 'createObjectURL');
    const controller = new AbortController();
    vi.mocked(browserTransport.fetch).mockResolvedValue(new Response('', { status: 403 }));
    await expect(loadAuthorMedia('/asset', controller.signal)).rejects.toThrow('403');
    controller.abort();
    vi.mocked(browserTransport.fetch).mockResolvedValue(new Response('bytes'));
    await expect(loadAuthorMedia('/asset', controller.signal)).rejects.toThrow();
    expect(create).not.toHaveBeenCalled();
  });

  it('returns an SVG as a sized data URL, so a capture canvas is never tainted', async () => {
    const create = vi.spyOn(URL, 'createObjectURL');
    vi.mocked(browserTransport.fetch).mockResolvedValue(
      new Response('<svg width="100%"/>', { headers: { 'content-type': 'image/svg+xml' } }),
    );
    const asset = await loadAuthorMedia('/chart.svg', new AbortController().signal);
    expect(asset.url).toBe(`data:image/svg+xml;charset=utf-8,${encodeURIComponent('<svg width="100%"/>')}`);
    asset.dispose();
    expect(create).not.toHaveBeenCalled();
  });

  it('falls back to ranged reads when a large video returns 413', async () => {
    vi.mocked(browserTransport.fetch)
      .mockResolvedValueOnce(new Response('', { status: 413 }))
      .mockResolvedValueOnce(
        new Response(new Uint8Array([1, 2]), {
          status: 206,
          headers: { 'content-type': 'video/mp4', 'content-range': 'bytes 0-1/4', etag: '"v1"' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(new Uint8Array([3, 4]), {
          status: 206,
          headers: { 'content-type': 'video/mp4', 'content-range': 'bytes 2-3/4', etag: '"v1"' },
        }),
      );
    const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:large-video');
    const asset = await loadAuthorMedia(
      '/api/workspaces/test-workspace/sessions/s/plugins/artifacts/content?path=clip.mp4',
      new AbortController().signal,
    );
    const blob = create.mock.calls[0]![0] as Blob;
    expect(blob.type).toBe('video/mp4');
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3, 4]));
    expect(asset.url).toBe('blob:large-video');
  });
});
