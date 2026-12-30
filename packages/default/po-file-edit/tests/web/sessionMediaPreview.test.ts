import { bindSessionApiWorkspace } from '@agimon-ai/po-core/web';
import { beforeEach as beforeEachApiRoutes } from 'vitest';
beforeEachApiRoutes(() => bindSessionApiWorkspace(() => 'test-workspace'));
import { browserTransport } from '@agimon-ai/po-web-security/browser';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  loadMarkdownImage,
  SessionMediaPreview,
} from '../../src/extensions/workspaces/sessions/(frontend)/_components/SessionMediaPreview';

const hooks = vi.hoisted(() => ({
  set: vi.fn(),
  cleanup: undefined as undefined | (() => void),
}));
vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  useState: () => [undefined, hooks.set],
  useEffect: (effect: () => () => void) => {
    hooks.cleanup = effect();
  },
}));
// This suite calls the component with mocked hooks to inspect transport cleanup.
vi.mock('@agimon-ai/po-core/web', async (original) => {
  const core = await original<typeof import('@agimon-ai/po-core/web')>();
  return { ...core, useT: () => core.t };
});
vi.mock('@agimon-ai/po-web-security/browser', () => ({ browserTransport: { fetch: vi.fn() } }));
afterEach(() => {
  hooks.cleanup?.();
  hooks.cleanup = undefined;
  vi.restoreAllMocks();
  hooks.set.mockClear();
});

describe('remote file media preview', () => {
  it.each(['image/gif', 'video/mp4'])('fetches %s through the sealed transport and revokes the URL', async (type) => {
    vi.mocked(browserTransport.fetch).mockResolvedValue(new Response('media', { headers: { 'content-type': type } }));
    const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:media');
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    SessionMediaPreview({ src: '/api/workspaces/test-workspace/sessions/s/file?path=clip', path: 'clip' });
    await vi.waitFor(() =>
      expect(hooks.set).toHaveBeenCalledWith({
        source: '/api/workspaces/test-workspace/sessions/s/file?path=clip',
        url: 'blob:media',
        contentType: type,
      }),
    );
    expect(browserTransport.fetch).toHaveBeenCalledWith(
      '/api/workspaces/test-workspace/sessions/s/file?path=clip',
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect((create.mock.calls[0]![0] as Blob).type).toBe(type);
    hooks.cleanup?.();
    hooks.cleanup = undefined;
    expect(revoke).toHaveBeenCalledWith('blob:media');
  });

  it('reports rejected delivery instead of handing an API URL to the browser', async () => {
    vi.mocked(browserTransport.fetch).mockResolvedValue(new Response('', { status: 403 }));
    const create = vi.spyOn(URL, 'createObjectURL');
    SessionMediaPreview({ src: '/api/file', path: 'clip.mp4' });
    await vi.waitFor(() =>
      expect(hooks.set).toHaveBeenCalledWith({ source: '/api/file', error: 'Media could not be loaded (403).' }),
    );
    expect(create).not.toHaveBeenCalled();
  });

  it('discards a response arriving after unmount', async () => {
    let resolve!: (value: Response) => void;
    vi.mocked(browserTransport.fetch).mockReturnValue(
      new Promise((done) => {
        resolve = done;
      }),
    );
    const create = vi.spyOn(URL, 'createObjectURL');
    SessionMediaPreview({ src: '/api/file', path: 'clip.mp4' });
    hooks.cleanup?.();
    resolve(new Response('media'));
    await new Promise((done) => setTimeout(done, 0));
    expect(create).not.toHaveBeenCalled();
    expect(hooks.set).not.toHaveBeenCalled();
  });
});

it('loads markdown images relative to the document and preserves absolute paths', async () => {
  vi.mocked(browserTransport.fetch).mockImplementation(async () => new Response('image'));
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:image');
  const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  for (const [image, expected] of [
    ['../pic.png', 'docs/../pic.png'],
    ['/cwd/pic.png', '/cwd/pic.png'],
  ]) {
    const asset = await loadMarkdownImage('s', 'docs/readme.md', image!);
    const url = new URL(vi.mocked(browserTransport.fetch).mock.calls.at(-1)![0] as string, 'http://localhost');
    expect(url.searchParams.get('path')).toBe(expected);
    asset.dispose();
  }
  expect(revoke).toHaveBeenCalledTimes(2);
});
