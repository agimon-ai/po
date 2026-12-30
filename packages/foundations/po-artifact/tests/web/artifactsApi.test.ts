import { beforeEach, describe, expect, it, vi } from 'vitest';

const calls = vi.hoisted(() => ({ list: vi.fn(), preview: vi.fn(), content: vi.fn(), session: vi.fn() }));
vi.mock('../../generated/client', () => ({
  api: {
    session: (id: string) => {
      calls.session(id);
      return calls;
    },
  },
}));

import {
  artifactBlob,
  fetchArtifactPreview,
  fetchArtifacts,
  loadArtifactImage,
  refreshArtifacts,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/artifactsApi';
import { artifacts, artifactsChannel } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/artifactsStore';

const item = { path: 'brief.md', name: 'brief.md', size: 100, modifiedAt: 1 };

beforeEach(() => {
  vi.clearAllMocks();
  artifacts.reset();
});

describe('artifact session transport', () => {
  it('refreshes only the requested session', async () => {
    calls.list.mockResolvedValueOnce({ ok: true, data: { items: [item] } });
    const controller = new AbortController();
    await refreshArtifacts('s1', controller.signal);
    expect(calls.session).toHaveBeenCalledWith('s1');
    expect(calls.list).toHaveBeenCalledWith({ signal: controller.signal });
    expect(artifacts.select(artifacts.store.state, 's1')).toEqual({ items: [item], loaded: true });
    expect(artifacts.select(artifacts.store.state, 's2').loaded).toBe(false);
  });

  it('does not restore stale inventory over a newer live snapshot', async () => {
    let finish!: (value: unknown) => void;
    calls.list.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const request = refreshArtifacts('s1', new AbortController().signal);
    artifactsChannel.apply('s1', { items: [] });
    finish({ ok: true, data: { items: [item] } });
    await request;
    expect(artifacts.select(artifacts.store.state, 's1').items).toEqual([]);
  });

  it('refetches after a live invalidation and clears even a racing frame on denial', async () => {
    const signal = new AbortController().signal;
    calls.list
      .mockResolvedValueOnce({ ok: true, data: { items: [] } })
      .mockResolvedValueOnce({ ok: true, data: { items: [item] } });
    const reading = refreshArtifacts('s1', signal, true);
    artifactsChannel.apply('s1', { items: [] });
    await reading;
    expect(calls.list).toHaveBeenCalledTimes(2);
    expect(artifacts.store.state.s1?.items).toEqual([item]);
    calls.list.mockResolvedValueOnce({ ok: false, status: 401 });
    const revoked = refreshArtifacts('s1', signal, true);
    artifactsChannel.apply('s1', { items: [item] });
    await revoked;
    expect(artifacts.store.state.s1?.items).toEqual([]);
  });

  it('does not publish an aborted session request', async () => {
    const controller = new AbortController();
    calls.list.mockResolvedValueOnce({ ok: true, data: { items: [item] } });
    const request = refreshArtifacts('s1', controller.signal);
    controller.abort();
    await request;
    expect(artifacts.select(artifacts.store.state, 's1').loaded).toBe(false);
  });

  it.each([
    [{ ok: false, status: 0, error: 'fetch failed' }, 'offline'],
    [{ ok: false, status: 403, error: 'Forbidden' }, 'denied'],
    [{ ok: false, status: 500, error: '/Users/x/secret: EACCES' }, 'failed'],
    [{ ok: true, status: 200, data: { items: [item], error: '/Users/x/secret: EACCES' } }, 'failed'],
  ])('classifies a failed refresh without keeping server text: %j', async (response, errorState) => {
    artifactsChannel.apply('s1', { items: [item] });
    calls.list.mockResolvedValueOnce(response);
    await refreshArtifacts('s1', new AbortController().signal);
    const state = artifacts.select(artifacts.store.state, 's1');
    expect(state).toEqual({ items: errorState === 'denied' ? [] : [item], loaded: true, errorState });
    expect(JSON.stringify(state)).not.toContain('/Users/x');
  });

  it('marks a thrown refresh failed and keeps previous documents', async () => {
    artifactsChannel.apply('s1', { items: [item] });
    calls.list.mockRejectedValueOnce(new Error('/Users/x/secret'));
    await refreshArtifacts('s1', new AbortController().signal);
    expect(artifacts.select(artifacts.store.state, 's1')).toEqual({
      items: [item],
      loaded: true,
      errorState: 'failed',
    });
  });

  it('passes only relative artifact paths to preview and rejects missing documents', async () => {
    const controller = new AbortController();
    calls.preview.mockResolvedValueOnce({ ok: false, error: 'Artifact not found' });
    await expect(fetchArtifactPreview('s1', 'reports/brief.md', controller.signal)).rejects.toThrow(
      'Artifact not found',
    );
    expect(calls.preview).toHaveBeenCalledWith({ query: { path: 'reports/brief.md' }, signal: controller.signal });
    calls.preview.mockResolvedValueOnce({ ok: true, data: {} });
    await expect(fetchArtifactPreview('s1', 'reports/brief.md', controller.signal)).rejects.toThrow('no artifact');
  });

  it('loads media bytes through the generated raw endpoint instead of an unsealed URL', async () => {
    const controller = new AbortController();
    calls.content.mockResolvedValueOnce({
      ok: true,
      response: new Response('image bytes', { headers: { 'Content-Type': 'image/png' } }),
    });
    const blob = await artifactBlob('s1', 'images/figure.png', controller.signal);
    expect(blob.type).toBe('image/png');
    expect(calls.content).toHaveBeenCalledWith({
      query: { preview: 'image', path: 'images/figure.png' },
      signal: controller.signal,
    });
  });

  it('resolves nested Markdown assets through artifact transport and releases the object URL', async () => {
    const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:artifact-image');
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    try {
      calls.content.mockResolvedValueOnce({
        ok: true,
        response: new Response('image bytes', { headers: { 'Content-Type': 'image/png' } }),
      });
      const image = await loadArtifactImage('s1', 'reports/brief.md', '../images/figure.png');
      expect(calls.content).toHaveBeenCalledWith({ query: { preview: 'image', path: 'images/figure.png' } });
      expect(image.url).toBe('blob:artifact-image');
      image.dispose();
      expect(revoke).toHaveBeenCalledWith('blob:artifact-image');
      expect(create).toHaveBeenCalledOnce();
    } finally {
      create.mockRestore();
      revoke.mockRestore();
    }
  });

  it('keeps temporary listing, Markdown images and byte transport on the explicit session scope', async () => {
    const controller = new AbortController();
    calls.list.mockResolvedValueOnce({ ok: true, data: { items: [item], temporaryRoot: '/tmp/session-one' } });
    expect(await fetchArtifacts('s1', controller.signal, 'temporary')).toEqual({
      items: [item],
      temporaryRoot: '/tmp/session-one',
    });
    expect(calls.list).toHaveBeenCalledWith({ query: { scope: 'temporary' }, signal: controller.signal });
    calls.preview.mockResolvedValueOnce({
      ok: true,
      data: { path: 'brief.md', content: '# Temp', mimeType: 'text/markdown' },
    });
    await fetchArtifactPreview('s1', 'brief.md', controller.signal, 'temporary');
    expect(calls.preview).toHaveBeenCalledWith({
      query: { path: 'brief.md', scope: 'temporary' },
      signal: controller.signal,
    });
    const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:temporary-image');
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    try {
      calls.content.mockResolvedValueOnce({
        ok: true,
        response: new Response('image', { headers: { 'Content-Type': 'image/png' } }),
      });
      const image = await loadArtifactImage('s1', 'reports/brief.md', '../images/figure.png', 'temporary');
      expect(calls.content).toHaveBeenCalledWith({
        query: { preview: 'image', path: 'images/figure.png', scope: 'temporary' },
      });
      image.dispose();
      expect(revoke).toHaveBeenCalledWith('blob:temporary-image');
    } finally {
      create.mockRestore();
      revoke.mockRestore();
    }
    expect(artifacts.select(artifacts.store.state, 's1').items).toEqual([]);
  });

  it('falls back to authenticated range requests through the session client when a video is over the cap', async () => {
    calls.content.mockResolvedValueOnce({ ok: false, status: 413, error: 'too large' });
    calls.content.mockImplementation(async ({ headers }: { headers?: Record<string, string> }) => ({
      ok: true,
      response: new Response('0123456789', {
        status: 206,
        headers: {
          'Content-Type': 'video/mp4',
          'Content-Range': `bytes 0-9/10`,
          'Content-Length': '10',
          ETag: '"v1"',
          'Accept-Ranges': 'bytes',
        },
      }),
      headers,
    }));
    const controller = new AbortController();
    const blob = await artifactBlob('s1', 'computer-use/run.mp4', controller.signal, 'temporary');
    expect(await blob.text()).toBe('0123456789');
    const ranged = calls.content.mock.calls[1]?.[0] as { query: unknown; headers: Record<string, string> };
    expect(ranged.query).toEqual({ path: 'computer-use/run.mp4', scope: 'temporary' });
    expect(new Headers(ranged.headers).get('range')).toMatch(/^bytes=0-/u);
  });

  it('rejects external assets before any transport request', async () => {
    await expect(loadArtifactImage('s1', 'reports/brief.md', 'https://example.com/figure.png')).rejects.toThrow(
      'relative path',
    );
    expect(calls.content).not.toHaveBeenCalled();
  });
});
