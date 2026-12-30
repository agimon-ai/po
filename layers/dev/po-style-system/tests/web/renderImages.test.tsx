import type { WebPluginSlotProps } from '@agimon-ai/po-core/web';
import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const reviewClient = vi.hoisted(() => ({ items: [] as unknown[], readStoryFrame: vi.fn(), openStoryReview: vi.fn() }));
vi.mock('../../src/extensions/workspaces/sessions/(frontend)/_lib/storyReviewStore', () => ({
  useStoryReviews: () => ({ items: reviewClient.items, loading: false, error: null }),
  readStoryFrame: reviewClient.readStoryFrame,
}));
vi.mock('../../src/extensions/workspaces/sessions/(frontend)/_lib/storyReviewOverlay', () => ({
  openStoryReview: reviewClient.openStoryReview,
}));
const client = vi.hoisted(() => ({ renders: vi.fn(), render: vi.fn(), promoteRender: vi.fn() }));
vi.mock('@agimon-ai/po-core/web', async (original) => {
  const actual = await original<typeof import('@agimon-ai/po-core/web')>();
  return { ...actual, useT: () => actual.t };
});
vi.mock('../../generated/client', () => ({ styleSystemPreview: { session: () => client } }));
const hooks = vi.hoisted(() => ({
  state: [] as unknown[],
  refs: [] as { current: unknown }[],
  effects: [] as { deps?: readonly unknown[]; cleanup?: () => void }[],
  pending: [] as (() => void)[],
  stateIndex: 0,
  refIndex: 0,
  effectIndex: 0,
}));
vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  useState: (initial: unknown) => {
    const index = hooks.stateIndex++;
    if (!(index in hooks.state)) hooks.state[index] = initial;
    return [
      hooks.state[index],
      (value: unknown) => {
        hooks.state[index] = typeof value === 'function' ? value(hooks.state[index]) : value;
      },
    ];
  },
  useRef: (initial: unknown) => {
    const index = hooks.refIndex++;
    return (hooks.refs[index] ??= { current: initial });
  },
  useEffect: (effect: () => void | (() => void), deps?: readonly unknown[]) => {
    const index = hooks.effectIndex++;
    const previous = hooks.effects[index];
    if (
      previous &&
      deps &&
      previous.deps?.length === deps.length &&
      deps.every((value, i) => value === previous.deps![i])
    )
      return;
    hooks.pending.push(() => {
      previous?.cleanup?.();
      hooks.effects[index] = { deps, cleanup: effect() ?? undefined };
    });
  },
}));

import {
  RenderImagesActivity,
  RenderImagesPage,
  SavedRenderViewer,
  renderImageViewerTab,
} from '../../src/extensions/workspaces/sessions/(frontend)/_components/RenderImages';
import fill from '../../src/extensions/workspaces/sessions/(frontend)/fill/StyleSystem.activity.style-system.web';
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
const saved = (id: string) => ({ ...item(id), sessionId: 'session', data: 'cG5n', mimeType: 'image/png' });
const tick = async () => await new Promise((resolve) => setTimeout(resolve, 0));
let nextUrl = 0;
function render<T>(component: () => T): T {
  hooks.stateIndex = 0;
  hooks.refIndex = 0;
  hooks.effectIndex = 0;
  const tree = component();
  hooks.pending.splice(0).forEach((effect) => effect());
  return tree;
}
const page = (props: WebPluginSlotProps = slotPropsFixture({ sessionId: 'session' }).props) =>
  render(() => RenderImagesPage({ ...props, sessionId: props.sessionId! }));

beforeEach(() => {
  reviewClient.items = [];
  nextUrl = 0;
  vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:${++nextUrl}`);
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
  client.renders.mockResolvedValue({
    ok: true,
    data: { sessionId: 'session', items: [item('one')], nextCursor: null },
  });
  client.render.mockImplementation(async ({ query }: { query: { id: string } }) => ({
    ok: true,
    data: saved(query.id),
  }));
});
afterEach(() => {
  hooks.effects.forEach((effect) => effect.cleanup?.());
  hooks.state = [];
  hooks.refs = [];
  hooks.effects = [];
  hooks.pending = [];
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe('Activity screenshot containers', () => {
  it('fills Activity, restores images without a status event, and opens a session-bound static image panel', async () => {
    expect(fill.component).toBe(RenderImagesActivity);
    expect(RenderImagesActivity(slotPropsFixture({ sessionId: null }).props)).toBeNull();
    const fixture = slotPropsFixture({ sessionId: 'session' });
    expect(page(fixture.props).props.state).toBe('loading');
    await tick();
    const grid = page(fixture.props);
    expect(grid.props.images).toHaveLength(1);
    expect(grid.props.images[0].src).toMatch(/^blob:/u);
    grid.props.onOpen('one');
    expect(fixture.actions).toEqual([{ action: 'openTransientTab', target: 'style-system-render-session-one' }]);
    expect(client.promoteRender).not.toHaveBeenCalled();
    const tab = renderImageViewerTab('session', item('one'));
    const panel = tab.panel as (props: WebPluginSlotProps) => unknown;
    expect(panel(slotPropsFixture({ sessionId: 'other' }).props)).toBeNull();
    expect(panel(fixture.props)).toMatchObject({ type: SavedRenderViewer });
    expect(client.renders).toHaveBeenCalledWith(expect.objectContaining({ query: { limit: '6', cursor: '0' } }));
  });

  it('copies on first Author click, opens the validated source, and keeps failures retryable', async () => {
    const createTab = vi.fn(() => ({ id: 'author', label: 'Author', panel: () => null }));
    const fixture = slotPropsFixture({
      sessionId: 'session',
      slotData: {
        'author.open-source': [{ pluginId: 'author', id: 'author', order: 0, data: { version: 1, createTab } }],
      },
    });
    page(fixture.props);
    await tick();
    expect(client.promoteRender).not.toHaveBeenCalled();
    client.promoteRender.mockResolvedValueOnce({ ok: false, status: 500, error: 'Disk full' });
    page(fixture.props).props.onOpen('one');
    await tick();
    expect(page(fixture.props).props.error).toBe("This story image couldn't be opened in Author.");
    expect(fixture.actions).toEqual([]);
    client.promoteRender.mockResolvedValueOnce({
      ok: true,
      data: { sessionId: 'session', path: 'artifact:style-system-renders/button-one.png' },
    });
    page(fixture.props).props.onOpen('one');
    await tick();
    expect(client.promoteRender).toHaveBeenLastCalledWith({ body: { id: 'one' }, signal: expect.any(AbortSignal) });
    expect(createTab).toHaveBeenCalledExactlyOnceWith({
      sessionId: 'session',
      path: 'artifact:style-system-renders/button-one.png',
    });
    expect(fixture.actions).toEqual([{ action: 'openTransientTab', target: 'author' }]);
  });

  it.each([
    { sessionId: 'other', path: 'artifact:style-system-renders/button-one.png' },
    { sessionId: 'session', path: 'artifact:style-system-renders/button-other.png' },
    { sessionId: 'session', path: 'artifact:style-system-renders/../button-one.png' },
    { sessionId: 'session', path: '/outside/one.png' },
  ])('refuses a foreign promotion response %j', async (data) => {
    const createTab = vi.fn();
    const fixture = slotPropsFixture({
      sessionId: 'session',
      slotData: {
        'author.open-source': [{ pluginId: 'author', id: 'author', order: 0, data: { version: 1, createTab } }],
      },
    });
    page(fixture.props);
    await tick();
    client.promoteRender.mockResolvedValueOnce({ ok: true, data });
    page(fixture.props).props.onOpen('one');
    await tick();
    expect(page(fixture.props).props.state).toBe('error');
    expect(createTab).not.toHaveBeenCalled();
    expect(fixture.actions).toEqual([]);
  });

  it('remounts for the owning session status and loads older pages without hiding existing tiles', async () => {
    const props = slotPropsFixture({ sessionId: 'session' }).props;
    expect(RenderImagesActivity(props)!.key).not.toBe(
      RenderImagesActivity({ ...props, statuses: { 'style-system.renders': 'new' } })!.key,
    );
    expect(RenderImagesActivity(props)!.key).not.toBe(RenderImagesActivity({ ...props, sessionId: 'other' })!.key);
    client.renders
      .mockResolvedValueOnce({ ok: true, data: { sessionId: 'session', items: [item('one')], nextCursor: '6' } })
      .mockResolvedValueOnce({
        ok: true,
        data: { sessionId: 'session', items: [item('one'), item('two')], nextCursor: null },
      });
    page();
    await tick();
    page().props.onMore!();
    page();
    await tick();
    expect(page().props.images.map(({ id }: { id: string }) => id)).toEqual(['one', 'two']);
    expect(client.renders).toHaveBeenLastCalledWith(expect.objectContaining({ query: { limit: '6', cursor: '6' } }));
    expect(page().props.hasMore).toBe(false);
  });

  it('aborts obsolete loads and does not allocate image URLs for late responses', async () => {
    let complete!: (value: unknown) => void;
    client.renders.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    );
    page();
    const request = client.renders.mock.calls[0]![0] as { signal: AbortSignal };
    hooks.effects.forEach((effect) => effect.cleanup?.());
    expect(request.signal.aborted).toBe(true);
    complete({ ok: true, data: { sessionId: 'session', items: [item('one')], nextCursor: null } });
    await tick();
    expect(client.render).not.toHaveBeenCalled();
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  it('owns viewer URLs independently of grid cleanup and revokes them when closed', async () => {
    const image = item('one');
    render(() => SavedRenderViewer({ sessionId: 'session', image }));
    await tick();
    const viewer = render(() => SavedRenderViewer({ sessionId: 'session', image }));
    expect(viewer.props.state).toBe('ready');
    const url = viewer.props.image.src;
    expect(url).toMatch(/^blob:/u);
    expect(client.renders).not.toHaveBeenCalled();
    expect(client.render).toHaveBeenCalledWith(expect.objectContaining({ query: { id: 'one' } }));
    hooks.effects.forEach((effect) => effect.cleanup?.());
    expect(URL.revokeObjectURL).toHaveBeenCalledWith(url);
  });

  it('revokes grid URLs on unmount and retains valid tiles when a later page fails', async () => {
    client.renders
      .mockResolvedValueOnce({ ok: true, data: { sessionId: 'session', items: [item('one')], nextCursor: '6' } })
      .mockResolvedValueOnce({ ok: false, status: 503, error: 'Service unavailable' });
    page();
    await tick();
    const first = page();
    const url = first.props.images[0].src;
    first.props.onMore!();
    page();
    await tick();
    expect(page().props).toMatchObject({
      state: 'error',
      error: "Story image storage isn't available right now.",
      images: [expect.objectContaining({ id: 'one', src: url })],
    });
    hooks.effects.forEach((effect) => effect.cleanup?.());
    expect(URL.revokeObjectURL).toHaveBeenCalledWith(url);
  });
});

describe('friendly render errors', () => {
  const author = (createTab: () => unknown) =>
    slotPropsFixture({
      sessionId: 'session',
      slotData: {
        'author.open-source': [{ pluginId: 'author', id: 'author', order: 0, data: { version: 1, createTab } }],
      },
    }).props;
  const expectFriendly = (error: unknown, copy: string) => {
    expect(error).toBe(copy);
    expect(error).not.toMatch(/Disk full|socket|to retry\./u);
  };

  it('hides a rejected page request', async () => {
    client.renders.mockRejectedValueOnce(new Error('socket hang up'));
    page();
    await tick();
    expectFriendly(page().props.error, 'Story images could not be loaded.');
  });

  it('hides a rejected thumbnail request', async () => {
    client.render.mockRejectedValueOnce(new Error('socket hang up'));
    page();
    await tick();
    expectFriendly(page().props.error, 'This story image could not be loaded.');
  });

  it('hides a returned 413 behind its own copy', async () => {
    client.render.mockResolvedValueOnce({ ok: false, status: 413, error: 'Disk full' });
    page();
    await tick();
    expectFriendly(page().props.error, 'This story image is too large to show.');
  });

  it('hides malformed base64 behind the page copy', async () => {
    client.render.mockImplementationOnce(async ({ query }: { query: { id: string } }) => ({
      ok: true,
      data: { ...saved(query.id), data: '!!not base64!!' },
    }));
    page();
    await tick();
    expectFriendly(page().props.error, 'Story images could not be loaded.');
  });

  it('hides a rejected promotion', async () => {
    const props = author(vi.fn());
    page(props);
    await tick();
    client.promoteRender.mockRejectedValueOnce(new Error('socket hang up'));
    page(props).props.onOpen('one');
    await tick();
    expectFriendly(page(props).props.error, "This story image couldn't be opened in Author.");
  });

  it('maps a throwing Author handoff to the promote copy', async () => {
    const props = author(() => {
      throw new Error('Author exploded');
    });
    page(props);
    await tick();
    client.promoteRender.mockResolvedValueOnce({
      ok: true,
      data: { sessionId: 'session', path: 'artifact:style-system-renders/button-one.png' },
    });
    page(props).props.onOpen('one');
    await tick();
    expect(page(props).props.state).toBe('error');
    expectFriendly(page(props).props.error, "This story image couldn't be opened in Author.");
  });

  it('hides a rejected viewer read', async () => {
    client.render.mockRejectedValueOnce(new Error('socket hang up'));
    const image = item('one');
    render(() => SavedRenderViewer({ sessionId: 'session', image }));
    await tick();
    const viewer = render(() => SavedRenderViewer({ sessionId: 'session', image }));
    expect(viewer.props.state).toBe('error');
    expectFriendly(viewer.props.error, 'This story image could not be loaded.');
  });
});

describe('Try again recovers the failure on screen', () => {
  const author = () =>
    slotPropsFixture({
      sessionId: 'session',
      slotData: {
        'author.open-source': [
          {
            pluginId: 'author',
            id: 'author',
            order: 0,
            data: { version: 1, createTab: vi.fn(() => ({ id: 'author', label: 'Author', panel: () => null })) },
          },
        ],
      },
    }).props;
  const promoted = { ok: true, data: { sessionId: 'session', path: 'artifact:style-system-renders/button-one.png' } };

  it('reloads a failed first page', async () => {
    client.renders.mockRejectedValueOnce(new Error('socket hang up'));
    page();
    await tick();
    expect(page().props.state).toBe('error');
    page().props.onRetry();
    page();
    await tick();
    expect(page().props).toMatchObject({
      state: 'ready',
      error: undefined,
      images: [expect.objectContaining({ id: 'one' })],
    });
  });

  it('repairs a tile that failed on page two', async () => {
    client.renders
      .mockResolvedValueOnce({ ok: true, data: { sessionId: 'session', items: [item('one')], nextCursor: '6' } })
      .mockResolvedValue({ ok: true, data: { sessionId: 'session', items: [item('two')], nextCursor: null } });
    client.render.mockImplementation(async ({ query }: { query: { id: string } }) =>
      query.id === 'two' && client.render.mock.calls.length < 3
        ? { ok: false, status: 413, error: 'Too large' }
        : { ok: true, data: saved(query.id) },
    );
    page();
    await tick();
    page().props.onMore();
    page();
    await tick();
    expect(page().props.images[1]).toMatchObject({ id: 'two', src: undefined });
    page().props.onRetry();
    page();
    await tick();
    expect(page().props.state).toBe('ready');
    expect(page().props.images.map(({ id, src }: { id: string; src?: string }) => [id, Boolean(src)])).toEqual([
      ['one', true],
      ['two', true],
    ]);
  });

  it('repeats a failed copy to Author for the same image', async () => {
    const props = author();
    page(props);
    await tick();
    client.promoteRender.mockResolvedValueOnce({ ok: false, status: 500, error: 'Disk full' });
    page(props).props.onOpen('one');
    await tick();
    client.promoteRender.mockResolvedValueOnce(promoted);
    page(props).props.onRetry();
    await tick();
    expect(client.promoteRender).toHaveBeenCalledTimes(2);
    expect(client.promoteRender).toHaveBeenLastCalledWith({ body: { id: 'one' }, signal: expect.any(AbortSignal) });
    expect(client.renders).toHaveBeenCalledTimes(1);
  });

  it('retries the page, not the copy, once a later page request replaced the copy failure', async () => {
    const props = author();
    client.renders
      .mockResolvedValueOnce({ ok: true, data: { sessionId: 'session', items: [item('one')], nextCursor: '6' } })
      .mockRejectedValueOnce(new Error('socket hang up'))
      .mockResolvedValue({ ok: true, data: { sessionId: 'session', items: [item('two')], nextCursor: null } });
    page(props);
    await tick();
    client.promoteRender.mockResolvedValueOnce({ ok: false, status: 500, error: 'Disk full' });
    page(props).props.onOpen('one');
    await tick();
    page(props).props.onMore();
    page(props);
    await tick();
    expect(page(props).props.error).toBe('Story images could not be loaded.');
    page(props).props.onRetry();
    page(props);
    await tick();
    expect(client.promoteRender).toHaveBeenCalledTimes(1);
    expect(client.renders).toHaveBeenCalledTimes(3);
    expect(client.renders).toHaveBeenLastCalledWith(expect.objectContaining({ query: { limit: '6', cursor: '6' } }));
  });

  it('recovers a failed viewer read without an Author slot', async () => {
    client.render.mockRejectedValueOnce(new Error('socket hang up'));
    const image = item('one');
    render(() => SavedRenderViewer({ sessionId: 'session', image }));
    await tick();
    render(() => SavedRenderViewer({ sessionId: 'session', image })).props.onRetry();
    render(() => SavedRenderViewer({ sessionId: 'session', image }));
    await tick();
    const viewer = render(() => SavedRenderViewer({ sessionId: 'session', image }));
    expect(viewer.props.state).toBe('ready');
    expect(viewer.props.image.src).toMatch(/^blob:/u);
  });
});
it('separates reviewed artifacts from saved renders and retries missing evidence without building a new story', async () => {
  reviewClient.items = [
    {
      reviewId: 'review',
      artifactId: 'one',
      status: 'completed',
      findings: [],
      evaluations: [{ outcome: 'not-evaluable' }],
      provenance: {
        incompleteEvidence: [],
        resolvedColorScheme: 'light',
        frameManifest: [{ frameId: 'focus' }, { frameId: 'rest' }],
      },
    },
  ];
  reviewClient.readStoryFrame.mockResolvedValueOnce({ ok: false }).mockResolvedValue({ ok: true, data: 'saved' });
  page();
  await tick();
  page();
  await tick();
  const grid = page().props;
  expect(grid.images).toEqual([]);
  const gallery = grid.reviewGallery.props;
  expect(gallery.rows[0].status).toBe('Incomplete');
  expect(gallery.loaded.focus).toBeNull();
  gallery.onRetry();
  page();
  await tick();
  const retry = page().props.reviewGallery.props;
  expect(retry.loaded.focus).toBe('saved');
  retry.onSelect('rest');
  page().props.reviewGallery.props.onOpen();
  expect(reviewClient.openStoryReview).toHaveBeenCalledWith('session', 'review', 'rest');
  expect(client.renders).toHaveBeenCalledTimes(1);
});
it('hides stale captures and missing evidence without loading their frames', async () => {
  reviewClient.items = [
    { reviewId: 'old', artifactId: 'one', status: 'rendered', targetApprovalStatus: 'none', stale: true },
    { reviewId: 'missing', artifactId: 'lost', status: 'evidence-missing', stale: true },
  ];
  page();
  await tick();
  const grid = page().props;
  expect(grid.images).toEqual([]);
  expect(grid.reviewGallery).toBeUndefined();
  expect(reviewClient.readStoryFrame).not.toHaveBeenCalled();
});
it('keeps current unavailable evidence visible, and hides all captures when read access is revoked', async () => {
  const props = slotPropsFixture({ sessionId: 'session' }).props;
  reviewClient.items = [
    {
      reviewId: 'missing',
      artifactId: 'lost',
      status: 'evidence-missing',
      stale: false,
      provenance: { componentTitle: 'Invite', storyExport: 'Rest', resolvedColorScheme: 'light', frameManifest: [] },
    },
  ];
  page(props);
  await tick();
  const grid = page(props).props;
  expect(grid.images).toHaveLength(1);
  expect(grid.reviewGallery.props.rows).toMatchObject([{ name: 'Invite / Rest', status: 'Unavailable' }]);
  const denied = page({
    ...props,
    ownerLiveStatus: { connection: 'connected', authorization: 'denied', freshness: 'live', authGeneration: 'revoked' },
  }).props;
  expect(denied.images).toEqual([]);
  expect(denied.reviewGallery).toBeUndefined();
  expect(denied.state).toBe('error');
  expect(client.renders).toHaveBeenCalledTimes(1);
});
it('updates advisory status without treating an unreviewed standalone render as reviewed', async () => {
  const row = {
    artifactId: 'one',
    reviewId: 'id',
    status: 'rendered',
    targetApprovalStatus: 'none',
    provenance: { frameManifest: [], incompleteEvidence: [], resolvedColorScheme: 'dark' },
    findings: [],
    evaluations: [{ outcome: 'pass' }],
  };
  reviewClient.items = [row];
  page();
  await tick();
  expect(page().props.images).toHaveLength(1);
  for (const [status, label] of [
    ['queued', 'Reviewing'],
    ['completed', 'Advisory pass'],
    ['uncertain', 'Uncertain'],
    ['unavailable', 'Unavailable'],
  ] as const) {
    row.status = status;
    expect(page().props.reviewGallery.props.rows[0].status).toBe(label);
  }
  expect(client.renders).toHaveBeenCalledTimes(1);
});
