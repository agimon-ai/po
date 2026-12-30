import { describe, expect, it, vi } from 'vitest';

import { VideoEditorError } from '../../src/dataTypes/VideoEditorError';
import { createVideoEditorApi } from '../../src/services/videoEditorApi';
import type { PoVideoEditorService } from '../../src/services/videoEditorService/contract';
import type { VideoRenderJob } from '../../src/types/videoEditor';

const JOB_ID = '0f8e2c1a-7b6d-4e5f-9a8b-1c2d3e4f5a6b';
const LOCAL = { 'x-po-api-caller-locality': 'local', 'x-po-api-caller-step-up': 'not-required' };

function local(url: string, init: RequestInit = {}): Request {
  return new Request(url, { ...init, headers: { ...LOCAL, ...(init.headers as Record<string, string>) } });
}

function makeService() {
  const job: VideoRenderJob = {
    jobId: JOB_ID,
    path: 'artifact:promo/a.hyperframes.html',
    status: 'rendering',
    startedAt: '2026-12-06T00:00:00.000Z',
  };
  return {
    status: () => ({ sessionId: 'sess-1', state: 'ready' as const, studios: [] }),
    context: vi.fn(async ({ path }: { path: string }) => ({
      path,
      projectId: 'p1',
      studioUrl: 'http://127.0.0.1:4312/#project/p1',
      previewUrl: 'http://127.0.0.1:4312/api/projects/p1/preview/comp/a.hyperframes.html',
      signature: 'sig.1',
      sourceSha256: 'a'.repeat(64),
      selection: null,
      selectionUpdatedAt: null,
      timeline: { durationSeconds: 4, fps: 30, width: 1920, height: 1080, shots: [] },
    })),
    frame: vi.fn(async ({ timeSeconds }: { timeSeconds: number }) => {
      if (!Number.isFinite(timeSeconds) || timeSeconds < 0)
        throw new VideoEditorError({
          status: 400,
          message: 'timeSeconds must be a finite number of seconds, zero or more.',
        });
      return { data: new Uint8Array([1, 2, 3]), contentType: 'image/png' as const };
    }),
    startRender: vi.fn(async () => job),
    renderStatus: vi.fn(async () => job),
    cancelRender: vi.fn(async () => ({ ...job, status: 'cancelling' as const })),
    createProject: vi.fn(async ({ title }: { title: string }) => ({
      path: `artifact:videos/${title.toLowerCase()}/${title.toLowerCase()}.hyperframes.html`,
      folder: `videos/${title.toLowerCase()}`,
      slug: title.toLowerCase(),
      files: [`artifact:videos/${title.toLowerCase()}/${title.toLowerCase()}.hyperframes.html`],
    })),
    listAssets: vi.fn(async ({ path }: { path: string }) => ({
      path,
      sourceSha256: 'a'.repeat(64),
      assets: [],
      assetsTruncated: false,
      renders: [],
      rendersTruncated: false,
    })),
    importAsset: vi.fn(async ({ path, source, targetName }: { path: string; source: string; targetName?: string }) => ({
      status: 'copied' as const,
      name: targetName ?? 'hero.png',
      href: `assets/${targetName ?? 'hero.png'}`,
      path: `${path.slice(0, path.lastIndexOf('/') + 1)}assets/${targetName ?? 'hero.png'}`,
      source,
      kind: 'image' as const,
      size: 128,
    })),
  } satisfies Pick<
    PoVideoEditorService,
    | 'status'
    | 'context'
    | 'frame'
    | 'startRender'
    | 'renderStatus'
    | 'cancelRender'
    | 'createProject'
    | 'listAssets'
    | 'importAsset'
  >;
}

describe('videoEditorApi', () => {
  it('enforces session isolation and uncached JSON/PNG responses', async () => {
    const service = makeService();
    const api = createVideoEditorApi(service);

    const wrong = api.start({ scope: 'session', sessionId: 'other', onNotice: () => undefined });
    const wrongRes = await wrong.fetch(local('http://local/context?path=a.hyperframes.html'));
    expect(wrongRes.status).toBe(404);
    expect(wrongRes.headers.get('cache-control')).toBe('no-store');

    const right = api.start({ scope: 'session', sessionId: 'sess-1', onNotice: () => undefined });
    const ctxRes = await right.fetch(local('http://local/context?path=a.hyperframes.html'));
    expect(ctxRes.status).toBe(200);
    expect(ctxRes.headers.get('cache-control')).toBe('no-store');
    expect(((await ctxRes.json()) as { path: string }).path).toBe('a.hyperframes.html');

    // t=0 is valid.
    const zeroRes = await right.fetch(local('http://local/frame?path=a.hyperframes.html&t=0'));
    expect(zeroRes.status).toBe(200);
    expect(zeroRes.headers.get('content-type')).toBe('image/png');
    expect(zeroRes.headers.get('cache-control')).toBe('no-store');

    // Blank or absent t must be rejected with 400.
    expect((await right.fetch(local('http://local/frame?path=a.hyperframes.html&t='))).status).toBe(400);
    expect((await right.fetch(local('http://local/frame?path=a.hyperframes.html&t=%20'))).status).toBe(400);
    expect((await right.fetch(local('http://local/frame?path=a.hyperframes.html'))).status).toBe(400);

    // Unknown route returns 404, unexpected error returns 503.
    expect((await right.fetch(local('http://local/unknown'))).status).toBe(404);
    service.context.mockRejectedValueOnce(new Error('unexpected boom'));
    const boom = await right.fetch(local('http://local/context?path=a.hyperframes.html'));
    expect(boom.status).toBe(503);
    expect(await boom.json()).toEqual({ error: 'The video editor could not answer.' });

    right.close();
    await expect(right.fetch(local('http://local/context?path=a.hyperframes.html'))).rejects.toThrow();
  });

  it('plays live preview only for a caller on the host', async () => {
    const service = makeService();
    const api = createVideoEditorApi(service).start({
      scope: 'session',
      sessionId: 'sess-1',
      onNotice: () => undefined,
    });
    for (const url of [
      'http://local/context?path=a.hyperframes.html',
      'http://local/frame?path=a.hyperframes.html&t=0',
    ]) {
      const res = await api.fetch(new Request(url));
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ code: 'remote_browser' });
    }
    expect(service.context).not.toHaveBeenCalled();
    expect(service.frame).not.toHaveBeenCalled();
    // Render status is host-owned, so any device may read it.
    expect((await api.fetch(new Request('http://local/render?path=artifact:promo/a.hyperframes.html'))).status).toBe(
      200,
    );
  });

  it('starts, reads and cancels a render with strict bodies and service error codes', async () => {
    const service = makeService();
    const api = createVideoEditorApi(service).start({
      scope: 'session',
      sessionId: 'sess-1',
      onNotice: () => undefined,
    });
    const body = JSON.stringify({ path: 'artifact:promo/a.hyperframes.html', jobId: JOB_ID });

    const started = await api.fetch(new Request('http://local/render', { method: 'POST', body }));
    expect(started.status).toBe(200);
    expect(started.headers.get('cache-control')).toBe('no-store');
    expect(service.startRender).toHaveBeenCalledWith(
      { path: 'artifact:promo/a.hyperframes.html', jobId: JOB_ID },
      expect.any(AbortSignal),
    );

    const status = await api.fetch(new Request('http://local/render?path=artifact:promo/a.hyperframes.html'));
    expect(((await status.json()) as VideoRenderJob).status).toBe('rendering');

    const cancelled = await api.fetch(new Request('http://local/render/cancel', { method: 'POST', body }));
    expect(((await cancelled.json()) as VideoRenderJob).status).toBe('cancelling');

    for (const bad of [
      'not json',
      '[]',
      JSON.stringify({ path: 'a', jobId: JOB_ID, extra: 1 }),
      JSON.stringify({ path: 1, jobId: JOB_ID }),
      'x'.repeat(5_000),
    ])
      expect((await api.fetch(new Request('http://local/render', { method: 'POST', body: bad }))).status).toBe(400);

    service.startRender.mockRejectedValueOnce(
      new VideoEditorError({ status: 400, message: 'Studio opens the whole folder.', code: 'composition_at_root' }),
    );
    const refused = await api.fetch(new Request('http://local/render', { method: 'POST', body }));
    expect(refused.status).toBe(400);
    expect(await refused.json()).toEqual({ error: 'Studio opens the whole folder.', code: 'composition_at_root' });
  });

  it('lists and imports assets for remote callers without local gating and forwards suggestedName on 409', async () => {
    const service = makeService();
    const api = createVideoEditorApi(service).start({
      scope: 'session',
      sessionId: 'sess-1',
      onNotice: () => undefined,
    });

    const listRes = await api.fetch(
      new Request('http://local/assets?path=artifact:videos/launch/launch.hyperframes.html'),
    );
    expect(listRes.status).toBe(200);
    expect(listRes.headers.get('cache-control')).toBe('no-store');
    expect(service.listAssets).toHaveBeenCalledWith(
      { path: 'artifact:videos/launch/launch.hyperframes.html' },
      expect.any(AbortSignal),
    );

    const importBody = JSON.stringify({
      path: 'artifact:videos/launch/launch.hyperframes.html',
      source: 'artifact:hero.png',
      targetName: 'hero-2.png',
    });
    const importRes = await api.fetch(new Request('http://local/assets/import', { method: 'POST', body: importBody }));
    expect(importRes.status).toBe(200);
    expect(importRes.headers.get('cache-control')).toBe('no-store');
    expect(service.importAsset).toHaveBeenCalledWith(
      { path: 'artifact:videos/launch/launch.hyperframes.html', source: 'artifact:hero.png', targetName: 'hero-2.png' },
      expect.any(AbortSignal),
    );

    service.importAsset.mockRejectedValueOnce(
      new VideoEditorError({
        status: 409,
        message: 'assets/hero.png already exists with different content.',
        code: 'asset_conflict',
        suggestedName: 'hero-2.png',
      }),
    );
    const conflictRes = await api.fetch(
      new Request('http://local/assets/import', { method: 'POST', body: importBody }),
    );
    expect(conflictRes.status).toBe(409);
    expect(await conflictRes.json()).toEqual({
      error: 'assets/hero.png already exists with different content.',
      code: 'asset_conflict',
      suggestedName: 'hero-2.png',
    });

    for (const bad of [
      JSON.stringify({ path: 'a', source: 'b', extra: 1 }),
      JSON.stringify({ path: 'a', source: 123 }),
      JSON.stringify({ path: 'a', source: 'b', targetName: 42 }),
    ]) {
      expect((await api.fetch(new Request('http://local/assets/import', { method: 'POST', body: bad }))).status).toBe(
        400,
      );
    }

    const created = await api.fetch(
      new Request('http://local/projects', { method: 'POST', body: JSON.stringify({ title: 'Launch' }) }),
    );
    expect(created.status).toBe(200);
    expect(created.headers.get('cache-control')).toBe('no-store');
    expect(service.createProject).toHaveBeenCalledWith({ title: 'Launch' }, expect.any(AbortSignal));
    expect(
      (await api.fetch(new Request('http://local/projects', { method: 'POST', body: JSON.stringify({ title: 123 }) })))
        .status,
    ).toBe(400);
  });
});
