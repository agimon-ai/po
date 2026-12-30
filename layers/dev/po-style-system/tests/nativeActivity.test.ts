import fs from 'node:fs';

import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { describe, expect, it, vi } from 'vitest';

const transport = vi.hoisted(() => vi.fn());
vi.mock('@agimon-ai/po-core/native', async (original) => ({
  ...(await original<typeof import('@agimon-ai/po-core/native')>()),
  nativeApiTransport: transport,
  sessionApiAddress: (sessionId: string) => ({ scope: 'session' as const, workspaceId: 'workspace', sessionId }),
}));

vi.mock('@agimon-ai/po-native-components', () => ({ PaletteIcon: () => null }));

vi.mock('../src/extensions/workspaces/sessions/(frontend)/_components/StyleSystemBrowser.native', () => ({
  styleSystemTab: () => ({ id: 'style-system', label: 'Style system', panel: () => null }),
}));
vi.mock('../src/extensions/workspaces/sessions/(frontend)/_components/ActivityGallery.native', () => ({
  ActivityGallery: () => null,
}));
vi.mock('../src/extensions/workspaces/sessions/(frontend)/_components/RenderImagesView.native', () => ({
  RenderImagesGrid: () => null,
  RenderImageViewer: () => null,
}));

import { styleSystemPreview as imagesApi } from '../generated/client.native';
import {
  RenderImagesActivity,
  SavedRenderViewer,
  renderImageViewerTab,
} from '../src/extensions/workspaces/sessions/(frontend)/_components/RenderImages.native';
import {
  buildPreview,
  disposePreview,
  errorMessage,
  storyMetadata,
} from '../src/extensions/workspaces/sessions/(frontend)/_lib/previewApi.native';
import {
  isolatedPreviewHtml,
  normalizedAnnotationRect,
} from '../src/extensions/workspaces/sessions/(frontend)/_lib/previewFrame';
import group from '../src/extensions/workspaces/sessions/(frontend)/activity-group/style-system.native';
import fill from '../src/extensions/workspaces/sessions/(frontend)/fill/StyleSystem.activity.style-system.native';
import { routes } from '../src/types/apiRoutes';

describe('native style-system Activity', () => {
  it('calls finite preview routes through the bound native transport', async () => {
    transport.mockResolvedValue(
      new Response(JSON.stringify({ ok: true, handle: 'preview', html: '<html />' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    const request = { appPath: 'app', storyPath: 'Button.stories.tsx', storyExport: 'Playground' };
    const result = await buildPreview('session', request);
    expect(result.ok).toBe(true);
    expect(transport).toHaveBeenLastCalledWith(
      '/api/workspaces/workspace/sessions/session/plugins/style-system-preview/build',
      expect.objectContaining({ method: 'POST', body: JSON.stringify(request) }),
    );
    transport.mockResolvedValue(new Response(JSON.stringify({ disposed: true }), { status: 200 }));
    await disposePreview('session', 'preview');
    expect(transport).toHaveBeenLastCalledWith(
      '/api/workspaces/workspace/sessions/session/plugins/style-system-preview/artifact',
      expect.objectContaining({ method: 'DELETE', body: JSON.stringify({ handle: 'preview' }) }),
    );
    transport.mockResolvedValue(new Response(JSON.stringify({ error: 'Story missing' }), { status: 404 }));
    expect(await storyMetadata('session', { storyPath: request.storyPath })).toEqual({
      ok: false,
      error: "Couldn't read this story.",
      detail: 'Story missing',
    });
  });

  it('gives preview failures operation copy and keeps the server text as detail', () => {
    expect(errorMessage({ status: 0, error: 'fetch failed' }, 'Fallback')).toEqual({
      ok: false,
      error: 'The preview service is unreachable.',
      detail: 'fetch failed',
    });
    expect(errorMessage({ status: 400, error: 'Unexpected token' }, 'Fallback')).toEqual({
      ok: false,
      error: 'Fallback',
      detail: 'Unexpected token',
    });
    expect(errorMessage({ status: 400, error: '' }, 'Fallback')).toEqual({
      ok: false,
      error: 'Fallback',
      detail: 'The preview service answered 400.',
    });
  });

  it('reads saved screenshots through finite native GET routes without building a story', async () => {
    transport.mockResolvedValue(
      new Response(JSON.stringify({ sessionId: 'session', items: [], nextCursor: null }), { status: 200 }),
    );
    await imagesApi.session('session').renders({ query: { limit: '6', cursor: '0' } });
    expect(transport).toHaveBeenLastCalledWith(
      '/api/workspaces/workspace/sessions/session/plugins/style-system-preview/renders?limit=6&cursor=0',
      expect.objectContaining({ method: 'GET' }),
    );
    transport.mockResolvedValue(new Response(JSON.stringify({ sessionId: 'session', id: 'saved' }), { status: 200 }));
    await imagesApi.session('session').render({ query: { id: 'saved' } });
    expect(transport).toHaveBeenLastCalledWith(
      '/api/workspaces/workspace/sessions/session/plugins/style-system-preview/render?id=saved',
      expect.objectContaining({ method: 'GET' }),
    );
  });

  it('retains exact route metadata without loading a browser SDK', () => {
    expect(routes).toEqual({
      list: { method: 'GET', path: '/reviews', response: undefined },
      detail: { method: 'GET', path: '/reviews/:id', response: undefined },
      frame: { method: 'GET', path: '/reviews/:id/frames/:frameId', raw: true },
      requests: { method: 'POST', path: '/reviews/:id/requests', response: undefined },
      dispositions: { method: 'POST', path: '/reviews/:id/dispositions', response: undefined },
      rerun: { method: 'POST', path: '/reviews/:id/rerun', response: undefined },
      catalog: { method: 'POST', path: '/catalog', response: undefined },
      metadata: { method: 'POST', path: '/metadata', response: undefined },
      build: { method: 'POST', path: '/build', response: undefined },
      image: { method: 'POST', path: '/image', response: undefined },
      dispose: { method: 'DELETE', path: '/artifact', response: undefined },
      renders: { method: 'GET', path: '/renders', response: undefined },
      render: { method: 'GET', path: '/render', query: ['id', 'offset', 'count', 'sourceSha256'], response: undefined },
      promoteRender: { method: 'POST', path: '/render/promote', response: undefined },
      thumbnail: {
        method: 'GET',
        path: '/thumbnail',
        query: ['storyPath', 'appPath', 'exportName', 'theme'],
        raw: true,
      },
    });
  });

  it('reuses isolated HTML and normalized phone annotation geometry', () => {
    expect(isolatedPreviewHtml('<html><head></head><body>Story</body></html>')).toContain("connect-src 'none'");
    expect(normalizedAnnotationRect({ x: 0.8, y: 0.9 }, { x: 0.2, y: 0.3 })).toEqual({
      x: 0.2,
      y: 0.3,
      width: 0.6000000000000001,
      height: 0.6000000000000001,
    });
  });
  it('preserves browser navigation and binds the image Activity body without an idle placeholder', () => {
    expect(group.name).toBe('style system');
    expect(group.marksBackgroundWork).toBe(false);
    expect(group.activeSource?.isActive('session')).toBe(false);
    expect(group.order).toBeUndefined();
    expect(fill.slot).toBe('activity.style system');
    expect(fill.component).toBe(RenderImagesActivity);
    expect(RenderImagesActivity(slotPropsFixture({ sessionId: null }).props)).toBeNull();
    const props = slotPropsFixture({ sessionId: 'session' }).props;
    expect(RenderImagesActivity(props)!.key).not.toBe(
      RenderImagesActivity({ ...props, statuses: { 'style-system.renders': 'new' } })!.key,
    );
    const image = {
      id: 'saved',
      label: 'Button',
      createdAt: '2026-10-19T00:00:00Z',
      byteLength: 68,
      width: 320,
      height: 180,
      componentName: 'Components/Button',
      appPath: 'packages/ui',
    };
    const tab = renderImageViewerTab('session', image);
    const panel = tab.panel as (slotProps: typeof props) => unknown;
    expect(panel(slotPropsFixture({ sessionId: 'other' }).props)).toBeNull();
    expect(panel(props)).toMatchObject({ type: SavedRenderViewer });
  });

  it('publishes native browser and genuine host preview entrypoints without DOM imports', () => {
    const output = fs.readFileSync(new URL('../dist/extensions/native.mjs', import.meta.url), 'utf8');
    expect(output).toContain('activity.style system');
    expect(output).toContain('renderStoryPreview');
    expect(output).not.toMatch(
      /@agimon-ai\/po-core\/web|po-web-security\/browser|po-web-components["']|document\.|<iframe/u,
    );
    const manifest = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    expect(manifest.poNative.client).toBe('./dist/extensions/native.mjs');
    expect(manifest.exports['./extensions/native'].import).toBe(manifest.poNative.client);
    expect(manifest.exports['./extensions/native']).toEqual({ import: manifest.poNative.client });
    expect(output).toContain('contextActionsFor');
    expect(output).toContain('attachComposerCapture');
    expect(output).toContain('onResponderRelease');
  });
});
