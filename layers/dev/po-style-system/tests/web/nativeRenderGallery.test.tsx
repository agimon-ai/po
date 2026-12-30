/// <reference lib="dom" />
// @vitest-environment jsdom
import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { act, createElement, type ReactNode } from 'react';
import { beforeEach, expect, it, vi } from 'vitest';

const reviewClient = vi.hoisted(() => ({ items: [] as unknown[], readStoryFrame: vi.fn(), openStoryReview: vi.fn() }));
vi.mock('../../src/extensions/workspaces/sessions/(frontend)/_lib/storyReviewStore.native', () => ({
  useStoryReviews: () => ({ items: reviewClient.items, loading: false, error: null }),
  readStoryFrame: reviewClient.readStoryFrame,
}));
vi.mock('../../src/extensions/workspaces/sessions/(frontend)/_lib/storyReviewOverlay', () => ({
  openStoryReview: reviewClient.openStoryReview,
}));
const client = vi.hoisted(() => ({ renders: vi.fn(), render: vi.fn(), promoteRender: vi.fn() }));
vi.mock('../../generated/client.native', () => ({ styleSystemPreview: { session: () => client } }));
vi.mock('react-native-unistyles', () => ({ StyleSheet: { create: () => ({}) } }));
vi.mock('react-native', () => {
  const Host = ({ children }: { children?: ReactNode }) => createElement('div', null, children);
  return {
    View: Host,
    Text: Host,
    ScrollView: Host,
    Image: () => null,
    Pressable: ({
      children,
      onPress,
      accessibilityLabel,
      disabled,
    }: {
      children?: ReactNode;
      onPress: () => void;
      accessibilityLabel?: string;
      disabled?: boolean;
    }) => createElement('button', { onClick: onPress, disabled, 'aria-label': accessibilityLabel }, children),
    FlatList: ({
      data,
      renderItem,
      ListHeaderComponent,
      ListFooterComponent,
      ListEmptyComponent,
    }: {
      data: { id: string }[];
      renderItem: (props: { item: { id: string } }) => ReactNode;
      ListHeaderComponent: ReactNode;
      ListFooterComponent: ReactNode;
      ListEmptyComponent: ReactNode;
    }) =>
      createElement(
        'section',
        { 'data-list': true },
        ListHeaderComponent,
        data.length
          ? data.map((item) => createElement('div', { key: item.id }, renderItem({ item })))
          : ListEmptyComponent,
        ListFooterComponent,
      ),
  };
});
vi.mock('@agimon-ai/po-native-components', () => ({
  PaletteIcon: () => null,
  fontOf: () => '',
  Spinner: () => null,
  ImageIcon: () => null,
  EmptyState: ({
    title,
    description,
    testID,
    action,
  }: {
    title: ReactNode;
    description?: ReactNode;
    testID?: string;
    action?: { label: string; onAction: () => void };
  }) =>
    createElement(
      'div',
      { 'data-testid': testID },
      title,
      description,
      action ? createElement('button', { onClick: action.onAction }, action.label) : null,
    ),
  Button: ({ children, onPress, disabled }: { children?: ReactNode; onPress: () => void; disabled?: boolean }) =>
    createElement('button', { onClick: onPress, disabled }, children),
}));
import {
  RenderImagesPage,
  renderImagesGalleryTab,
  renderImageViewerTab,
  SavedRenderViewer,
} from '../../src/extensions/workspaces/sessions/(frontend)/_components/RenderImages.native';
const domClient = 'react-dom/client';
const { createRoot }: { createRoot(container: Element): { render(children: ReactNode): void; unmount(): void } } =
  await import(domClient);
const localSessionId = 'session';
const artifactPath = 'artifact:style-system-renders/button-one.png';
const pageError = 'Page failed';
const copyError = 'Disk full';
const item = (id: string) => ({
  id,
  label: `Render ${id}`,
  createdAt: '',
  byteLength: 24,
  width: 100,
  height: 100,
  componentName: 'Button',
  appPath: 'ui',
});

beforeEach(() => {
  reviewClient.items = [];
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.resetAllMocks();
  client.renders.mockResolvedValue({
    ok: true,
    data: { sessionId: localSessionId, items: [item('one')], nextCursor: null },
  });
  client.render.mockImplementation(async ({ query }: { query: { id: string } }) => ({
    ok: true,
    data: {
      ...item(query.id),
      sessionId: localSessionId,
      mimeType: 'image/png',
      data: 'A'.repeat(32),
      offset: 0,
      sourceSha256: 'a'.repeat(64),
    },
  }));
});
it('guards session tabs and keeps the full saved PNG viewer', () => {
  const props = slotPropsFixture({ sessionId: localSessionId }).props;
  const tab = renderImagesGalleryTab(localSessionId);
  const panel = tab.panel as (input: typeof props) => unknown;
  expect(panel({ ...props, sessionId: 'other' })).toBeNull();
  expect(panel(props)).toMatchObject({ type: RenderImagesPage, props: { gallery: true, sessionId: localSessionId } });
  const viewer = renderImageViewerTab(localSessionId, item('one')).panel as typeof panel;
  expect(viewer({ ...props, sessionId: 'other' })).toBeNull();
  expect(viewer(props)).toMatchObject({ type: SavedRenderViewer });
});

it('shows the compact empty card when the session has no saved renders', async () => {
  client.renders.mockResolvedValue({ ok: true, data: { sessionId: localSessionId, items: [], nextCursor: null } });
  const container = document.createElement('div');
  const root = createRoot(container);
  const props = slotPropsFixture({ sessionId: localSessionId }).props;
  try {
    await act(async () => root.render(<RenderImagesPage {...props} sessionId={localSessionId} gallery />));
    const empty = container.querySelector('[data-testid="render-gallery-empty"]');
    expect(empty?.textContent).toContain('No saved renders yet');
    expect(empty?.textContent).toContain('A story screenshot will appear here after it is rendered.');
  } finally {
    await act(async () => root.unmount());
  }
});

it('requests six at a time, retries the failed cursor, dedupes, preserves loaded tiles, and aborts on unmount', async () => {
  const container = document.createElement('div');
  const root = createRoot(container);
  const props = slotPropsFixture({ sessionId: localSessionId }).props;
  client.renders
    .mockResolvedValueOnce({
      ok: true,
      data: { sessionId: localSessionId, items: Array.from({ length: 6 }, (_, i) => item(String(i))), nextCursor: '6' },
    })
    .mockRejectedValueOnce(new Error(pageError))
    .mockResolvedValueOnce({
      ok: true,
      data: { sessionId: localSessionId, items: [item('5'), item('6')], nextCursor: null },
    });
  const click = async (label: string) => {
    const button = Array.from(container.querySelectorAll('button')).find((button) => button.textContent === label)!;
    await act(async () => button.click());
  };
  try {
    await act(async () => root.render(<RenderImagesPage {...props} sessionId={localSessionId} gallery />));
    expect(container.querySelectorAll('section')).toHaveLength(1);
    expect(container.textContent).toContain('Render 0');
    await click('Load more renders');
    expect(container.textContent).toContain('Story images could not be loaded.');
    expect(container.textContent).not.toContain(pageError);
    expect(container.textContent).toContain('Render 0');
    expect(container.textContent).not.toContain('Retry');
    await click('Try again');
    expect(container.textContent).not.toContain('Story images could not be loaded.');
    expect(container.textContent!.match(/Render 5/g)).toHaveLength(1);
    expect(container.textContent).toContain('Render 6');
    expect(client.renders.mock.calls.map(([input]) => input.query)).toEqual([
      { limit: '6', cursor: '0' },
      { limit: '6', cursor: '6' },
      { limit: '6', cursor: '6' },
    ]);
    expect(client.render.mock.calls[0]![0].query).toMatchObject({ offset: '0', count: expect.any(String) });
  } finally {
    await act(async () => root.unmount());
  }
  expect(client.renders.mock.calls.at(-1)![0].signal.aborted).toBe(true);
});

it('keeps Activity at its first page and opens the session gallery instead of accumulating tiles', async () => {
  client.renders.mockResolvedValue({
    ok: true,
    data: { sessionId: localSessionId, items: [item('preview')], nextCursor: '6' },
  });
  const { props } = slotPropsFixture({ sessionId: localSessionId });
  const openTransientTab = vi.fn();
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(<RenderImagesPage {...props} openTransientTab={openTransientTab} sessionId={localSessionId} />),
    );
    expect(container.querySelectorAll('section')).toHaveLength(0);
    await act(async () => container.querySelector('button')!.click());
    expect(openTransientTab).toHaveBeenCalledWith(
      expect.objectContaining({ id: renderImageViewerTab(localSessionId, item('preview')).id }),
    );
    expect(client.promoteRender).not.toHaveBeenCalled();
    const button = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'View all renders',
    )!;
    await act(async () => button.click());
    expect(client.renders).toHaveBeenCalledTimes(1);
    expect(openTransientTab).toHaveBeenCalledWith(
      expect.objectContaining({ id: renderImagesGalleryTab(localSessionId).id, label: 'Saved renders' }),
    );
  } finally {
    await act(async () => root.unmount());
  }
});

it.each([false, true])(
  'opens saved renders in Author with gallery=%s, preserves the host, and retries copy failures',
  async (gallery) => {
    const sessionId = '0f3c2a1e-1111-4222-8333-944455556666/session';
    const createTab = vi.fn(() => ({ id: 'author', label: 'Author', panel: () => null }));
    const { props } = slotPropsFixture({
      sessionId,
      slotData: {
        'author.open-source': [{ pluginId: 'author', id: 'author', order: 0, data: { version: 1, createTab } }],
      },
    });
    const openTransientTab = vi.fn();
    const container = document.createElement('div');
    const root = createRoot(container);
    const click = async () => {
      await act(async () =>
        container.querySelector<HTMLButtonElement>('button[aria-label="Open Render one"]')!.click(),
      );
    };
    try {
      await act(async () =>
        root.render(
          <RenderImagesPage {...props} sessionId={sessionId} gallery={gallery} openTransientTab={openTransientTab} />,
        ),
      );
      expect(client.promoteRender).not.toHaveBeenCalled();
      client.promoteRender.mockResolvedValueOnce({ ok: false, status: 500, error: copyError });
      await click();
      expect(container.textContent).toContain("This story image couldn't be opened in Author.");
      expect(container.textContent).not.toMatch(/Disk full|to retry\./u);
      expect(createTab).not.toHaveBeenCalled();
      expect(openTransientTab).not.toHaveBeenCalled();
      client.promoteRender.mockResolvedValueOnce({
        ok: true,
        data: { sessionId: localSessionId, path: artifactPath },
      });
      const retry = Array.from(container.querySelectorAll('button')).find((b) => b.textContent === 'Try again')!;
      await act(async () => retry.click());
      expect(client.renders).toHaveBeenCalledTimes(1);
      expect(client.promoteRender).toHaveBeenLastCalledWith({ body: { id: 'one' }, signal: expect.any(AbortSignal) });
      expect(createTab).toHaveBeenCalledExactlyOnceWith({
        sessionId,
        path: artifactPath,
      });
      expect(openTransientTab).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 'author' }));
      expect(container.textContent).not.toContain("couldn't be opened in Author");
    } finally {
      await act(async () => root.unmount());
    }
  },
);

it('locks Author promotion and cancels on unmount without publishing late tabs', async () => {
  const createTab = vi.fn(() => ({ id: 'author', label: 'Author', panel: () => null }));
  const { props } = slotPropsFixture({
    sessionId: localSessionId,
    slotData: {
      'author.open-source': [{ pluginId: 'author', id: 'author', order: 0, data: { version: 1, createTab } }],
    },
  });
  const pending: { signal: AbortSignal; complete: (value: unknown) => void }[] = [];
  client.promoteRender.mockImplementation(
    ({ signal }: { signal: AbortSignal }) => new Promise((complete) => pending.push({ signal, complete })),
  );
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () => root.render(<RenderImagesPage {...props} sessionId={localSessionId} />));
    await act(async () => container.querySelector('button')!.click());
    await act(async () => container.querySelector('button')!.click());
    expect(pending).toHaveLength(1);
    expect(pending[0]!.signal.aborted).toBe(false);
    expect(container.querySelector<HTMLButtonElement>('button')?.disabled).toBe(true);
  } finally {
    await act(async () => root.unmount());
  }
  expect(pending[0]!.signal.aborted).toBe(true);
  await act(async () => {
    for (const request of pending)
      request.complete({
        ok: true,
        data: { sessionId: localSessionId, path: artifactPath },
      });
  });
  expect(createTab).not.toHaveBeenCalled();
});

it('maps a throwing Author handoff and a rejected viewer read to friendly copy', async () => {
  const { props } = slotPropsFixture({
    sessionId: localSessionId,
    slotData: {
      'author.open-source': [
        {
          pluginId: 'author',
          id: 'author',
          order: 0,
          data: {
            version: 1,
            createTab: () => {
              throw new Error('Author exploded');
            },
          },
        },
      ],
    },
  });
  client.promoteRender.mockResolvedValueOnce({ ok: true, data: { sessionId: localSessionId, path: artifactPath } });
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () => root.render(<RenderImagesPage {...props} sessionId={localSessionId} gallery />));
    await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="Open Render one"]')!.click());
    expect(container.textContent).toContain("This story image couldn't be opened in Author.");
    expect(container.textContent).not.toContain('Author exploded');
    client.render.mockRejectedValueOnce(new Error('socket hang up'));
    await act(async () => root.render(<SavedRenderViewer sessionId={localSessionId} image={item('one')} />));
    expect(container.textContent).toContain('This story image could not be loaded.');
    expect(container.textContent).not.toContain('socket hang up');
  } finally {
    await act(async () => root.unmount());
  }
});
it('groups saved frames in Activity and opens the selected frame on the owning host', async () => {
  reviewClient.items = [
    {
      reviewId: 'review',
      artifactId: 'one',
      status: 'completed',
      findings: [{}, {}],
      provenance: {
        subsystemId: 'Members',
        resolvedColorScheme: 'dark',
        frameManifest: [
          { frameId: 'a', label: 'Rest' },
          { frameId: 'b', label: 'Pressed' },
        ],
      },
    },
  ];
  reviewClient.readStoryFrame.mockResolvedValue({ ok: true, data: 'data:image/png;base64,AA==' });
  const container = document.createElement('div');
  const root = createRoot(container);
  const sessionId = 'host/session';
  const props = slotPropsFixture({ sessionId }).props;
  const press = async (label: string) =>
    act(async () => {
      Array.from(container.querySelectorAll('button'))
        .find((button) => button.textContent?.includes(label))!
        .click();
    });
  try {
    await act(async () => root.render(<RenderImagesPage {...props} sessionId={sessionId} />));
    expect(container.textContent).toContain('2 findings');
    expect(container.textContent).toContain('Members');
    expect(reviewClient.readStoryFrame).toHaveBeenCalledTimes(2);
    await press('Pressed');
    await press('Open review');
    expect(reviewClient.openStoryReview).toHaveBeenCalledWith(sessionId, 'review', 'b');
    await press('2 findings');
    expect(container.textContent).not.toContain('Open review');
    expect(client.promoteRender).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
  }
});
