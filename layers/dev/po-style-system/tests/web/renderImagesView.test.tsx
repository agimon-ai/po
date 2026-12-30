vi.mock('@agimon-ai/po-core/web', async (original) => {
  const actual = await original<typeof import('@agimon-ai/po-core/web')>();
  return { ...actual, useT: () => actual.t };
});
import { Children, isValidElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

import {
  RenderImagesGrid,
  RenderImageViewer,
} from '../../src/extensions/workspaces/sessions/(frontend)/_components/RenderImagesView';
import {
  readRenderImage,
  readRenderImagesPage,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/renderImages';
import type { RenderImageMetadata } from '../../src/types/renderImages';

const item = (id: string): RenderImageMetadata => ({
  id,
  label: `Button ${id}`,
  createdAt: '2026-10-19T00:00:00Z',
  byteLength: 68,
  width: 320,
  height: 180,
  componentName: 'Components/Button',
  appPath: 'packages/ui',
});
const saved = (id: string, sessionId = 'session') => ({
  ...item(id),
  sessionId,
  data: 'cG5n',
  mimeType: 'image/png' as const,
});
const signal = new AbortController().signal;

function propsFor(node: ReactNode, testId: string): { onClick: () => void } | undefined {
  for (const child of Children.toArray(node)) {
    if (!isValidElement<Record<string, unknown>>(child)) continue;
    if (child.props['data-testid'] === testId) return child.props as unknown as { onClick: () => void };
    const found = propsFor(child.props.children as ReactNode, testId);
    if (found) return found;
  }
  return undefined;
}

function retryOf(node: ReactNode): (() => void) | undefined {
  for (const child of Children.toArray(node)) {
    if (!isValidElement<Record<string, unknown>>(child)) continue;
    const action = child.props.action as { label: string; onAction: () => void } | undefined;
    if (action?.label === 'Try again') return action.onAction;
    const found = retryOf(child.props.children as ReactNode);
    if (found) return found;
  }
  return undefined;
}

describe('saved story image presentation', () => {
  it('locks thumbnails during promotion and only offers pagination with a callback', () => {
    const html = renderToStaticMarkup(
      <RenderImagesGrid images={[item('busy')]} state="ready" promoting hasMore onOpen={vi.fn()} />,
    );
    expect(html).toContain('Opening in Author');
    expect(html).toContain('aria-busy="true"');
    expect(html).toMatch(/<button[^>]*disabled=""/);
    expect(html).not.toContain('Load more');
  });
  it('shows a calm empty card and retains every supplied page', () => {
    const onBrowse = vi.fn();
    const emptyTree = RenderImagesGrid({ images: [], state: 'ready', onOpen: vi.fn(), onBrowse });
    const empty = renderToStaticMarkup(emptyTree);
    expect(empty).toContain('No renders yet');
    expect(empty).toContain('Browse stories');
    propsFor(emptyTree, 'browse-stories')!.onClick();
    expect(onBrowse).toHaveBeenCalledTimes(1);
    expect(empty).not.toContain('role="alert"');
    const onOpen = vi.fn();
    const images = Array.from({ length: 8 }, (_, i) => ({ ...item(String(i)), src: 'data:image/png;base64,cG5n' }));
    const tree = RenderImagesGrid({ images, state: 'ready', onOpen });
    const html = renderToStaticMarkup(tree);
    expect(html.match(/data-testid="render-thumbnail-/gu)).toHaveLength(8);
    expect(html).toContain('object-contain');
    expect(html).toContain('aria-label="Open Button 7"');
    propsFor(tree, 'render-thumbnail-7')!.onClick();
    expect(onOpen).toHaveBeenCalledWith('7');
  });

  it('retains Load more when the current page disappeared but older renders remain', () => {
    const html = renderToStaticMarkup(
      <RenderImagesGrid images={[]} state="ready" hasMore onMore={vi.fn()} onOpen={vi.fn()} />,
    );
    expect(html).toContain('Load more');
    expect(html).not.toContain('Idle');
  });

  it('shows both gallery failures as inline alerts with retry actions', () => {
    const html = renderToStaticMarkup(
      <RenderImagesGrid images={[]} state="error" onRetryReviews={vi.fn()} onRetry={vi.fn()} onOpen={vi.fn()} />,
    );
    expect(html.match(/data-size="inline"/g)).toHaveLength(2);
    expect(html.match(/role="alert"/g)).toHaveLength(2);
    expect(html.match(/Try again/g)).toHaveLength(2);
  });

  it('shows unavailable captures and a real error without hiding valid captures', () => {
    const html = renderToStaticMarkup(
      <RenderImagesGrid
        images={[{ ...item('good'), src: 'blob:good' }, item('missing')]}
        state="error"
        error="Read failed"
        onOpen={vi.fn()}
      />,
    );
    expect(html).toContain('blob:good');
    expect(html).toContain('Image unavailable');
    expect(html).toContain('role="alert"');
    const viewer = renderToStaticMarkup(
      <RenderImageViewer image={{ ...item('good'), src: 'blob:good' }} state="ready" />,
    );
    expect(viewer).toContain('Saved story render, read only.');
    expect(viewer).not.toContain('iframe');
  });

  it('offers Try again in the grid and the viewer only when a retry is wired', () => {
    const onRetry = vi.fn();
    const grid = RenderImagesGrid({ images: [], state: 'error', error: 'Read failed', onOpen: vi.fn(), onRetry });
    retryOf(grid)!();
    const viewer = RenderImageViewer({ image: item('gone'), state: 'error', error: 'Read failed', onRetry });
    retryOf(viewer)!();
    expect(onRetry).toHaveBeenCalledTimes(2);
    expect(retryOf(RenderImagesGrid({ images: [], state: 'error', onOpen: vi.fn() }))).toBeUndefined();
  });

  it('offers Open in Author in place of the read-only footer only when Author is wired', () => {
    const image = { ...item('good'), src: 'blob:good' };
    const onOpenInAuthor = vi.fn();
    const tree = RenderImageViewer({ image, state: 'ready', onOpenInAuthor });
    const html = renderToStaticMarkup(tree);
    expect(html).toContain('Open in Author');
    expect(html).not.toContain('Saved story render, read only.');
    const button = Children.toArray(tree.props.children as ReactNode).find(
      (child) => isValidElement<{ children?: unknown }>(child) && child.props.children === 'Open in Author',
    ) as { props: { onClick: () => void } };
    button.props.onClick();
    expect(onOpenInAuthor).toHaveBeenCalledOnce();
    expect(renderToStaticMarkup(<RenderImageViewer image={image} state="ready" />)).not.toContain('Open in Author');
  });
});

describe('saved story image reads', () => {
  it('loads six recent renders, skips404 and preserves unavailable captures beside successful reads', async () => {
    const renders = vi.fn(async () => ({
      ok: true as const,
      data: { sessionId: 'session', items: [item('gone'), item('bad'), item('good')], nextCursor: '6' },
    }));
    const render = vi.fn(async ({ query }: { query: { id: string } }) =>
      query.id === 'gone'
        ? { ok: false as const, status: 404, error: 'Missing' }
        : query.id === 'bad'
          ? { ok: false as const, status: 413, error: 'Too large' }
          : { ok: true as const, data: saved(query.id) },
    );
    const page = await readRenderImagesPage({ renders, render }, 'session', '0', signal);
    expect(renders).toHaveBeenCalledWith({ query: { limit: '6', cursor: '0' }, signal });
    expect(page.images.map(({ id }) => id)).toEqual(['bad', 'good']);
    expect(page.images[0]).not.toHaveProperty('data');
    expect(page).toMatchObject({ nextCursor: '6', error: 'This story image is too large to show.' });
  });

  it('rejects foreign histories, foreign image sessions and mismatched capture identities', async () => {
    const renders = vi.fn(async () => ({
      ok: true as const,
      data: { sessionId: 'other', items: [item('good')], nextCursor: null },
    }));
    const render = vi.fn(async () => ({ ok: true as const, data: saved('good') }));
    await expect(readRenderImagesPage({ renders, render }, 'session', '0', signal)).rejects.toThrow('another session');
    expect(render).not.toHaveBeenCalled();
    renders.mockResolvedValue({ ok: true, data: { sessionId: 'session', items: [item('good')], nextCursor: null } });
    render.mockResolvedValue({ ok: true, data: saved('good', 'other') });
    await expect(readRenderImagesPage({ renders, render }, 'session', '0', signal)).rejects.toThrow('another session');
    render.mockResolvedValue({ ok: true, data: saved('different') });
    await expect(readRenderImage({ renders, render }, 'session', 'good', signal)).rejects.toThrow('capture');
  });

  it('accepts the owning host answering a host-qualified session with its local id', async () => {
    const host = '0f3c2a1e-1111-4222-8333-944455556666';
    const renders = vi.fn(async () => ({
      ok: true as const,
      data: { sessionId: 'session', items: [item('good')], nextCursor: null },
    }));
    const render = vi.fn(async () => ({ ok: true as const, data: saved('good') }));
    const page = await readRenderImagesPage({ renders, render }, `${host}/session`, '0', signal);
    expect(page.images.map(({ id }) => id)).toEqual(['good']);
    await expect(readRenderImagesPage({ renders, render }, `${host}/other`, '0', signal)).rejects.toThrow(
      'another session',
    );
  });
  it('reads a bounded page concurrently and retains history order', async () => {
    const complete: Record<string, (value: { ok: true; data: ReturnType<typeof saved> }) => void> = {};
    const renders = vi.fn(async () => ({
      ok: true as const,
      data: { sessionId: 'session', items: [item('one'), item('two')], nextCursor: null },
    }));
    const render = vi.fn(
      ({ query }: { query: { id: string } }) =>
        new Promise<{ ok: true; data: ReturnType<typeof saved> }>((resolve) => {
          complete[query.id] = resolve;
        }),
    );
    const pending = readRenderImagesPage({ renders, render }, 'session', '0', signal);
    await vi.waitFor(() => expect(render).toHaveBeenCalledTimes(2));
    complete.two!({ ok: true, data: saved('two') });
    complete.one!({ ok: true, data: saved('one') });
    expect((await pending).images.map(({ id }) => id)).toEqual(['one', 'two']);
    render.mockClear();
    renders.mockResolvedValue({
      ok: true,
      data: { sessionId: 'session', items: Array.from({ length: 7 }, (_, i) => item(String(i))), nextCursor: null },
    });
    await expect(readRenderImagesPage({ renders, render }, 'session', '0', signal)).rejects.toThrow('limit');
    expect(render).not.toHaveBeenCalled();
  });

  it('does not publish a response after the request was cancelled', async () => {
    const controller = new AbortController();
    const render = vi.fn(async () => {
      controller.abort();
      return { ok: true as const, data: saved('good') };
    });
    await expect(readRenderImage({ renders: vi.fn(), render }, 'session', 'good', controller.signal)).rejects.toThrow(
      'cancelled',
    );
  });
});
