import type { WebPluginSlotProps } from '@agimon-ai/po-core/web';
import { createElement, isValidElement, type FunctionComponent, type ReactElement, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  AuthorDocumentPanel,
  authorOpenSourceAction,
} from '../../src/extensions/workspaces/sessions/(frontend)/_components/AuthorDocumentPanel';
import { AuthorMediaReviewPanel } from '../../src/extensions/workspaces/sessions/(frontend)/_components/AuthorMediaReviewPanel';
import { AuthorMediaView } from '../../src/extensions/workspaces/sessions/(frontend)/_components/AuthorMediaView';
import { AuthorVideoControls } from '../../src/extensions/workspaces/sessions/(frontend)/_components/AuthorVideoControls';
import { multiRegionCaptureProvider } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/authorCapture';
import { authorMarkdownMediaDocument } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/authorMarkdownMedia';
import * as workspace from '../../src/extensions/workspaces/sessions/(frontend)/_lib/authorWorkspaceStore';
import { AuthorFeedbackControls } from '../../src/extensions/workspaces/sessions/(frontend)/dock/_components/AuthorFeedbackControls';
import { AuthorPanel } from '../../src/extensions/workspaces/sessions/(frontend)/dock/_components/AuthorPanel';
import { AuthorRegionDrafts } from '../../src/extensions/workspaces/sessions/(frontend)/dock/_components/AuthorRegionDrafts';
import { AuthorRequestLog } from '../../src/extensions/workspaces/sessions/(frontend)/dock/_components/AuthorRequestLog';
import { AuthorToolPalette } from '../../src/extensions/workspaces/sessions/(frontend)/dock/_components/AuthorToolPalette';

vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  useSyncExternalStore: (_subscribe: unknown, snapshot: () => unknown) => snapshot(),
  useCallback: (callback: unknown) => callback,
  useState: (value: unknown) => [value, vi.fn()],
  useRef: (current: unknown) => ({ current }),
  useEffect: () => undefined,
  useLayoutEffect: () => undefined,
}));
vi.mock('@tanstack/react-store', () => ({
  useStore: (store: { state: unknown }, selector: (state: unknown) => unknown) => selector(store.state),
}));
vi.mock('../../src/extensions/workspaces/sessions/(frontend)/_lib/authorCapture', async (original) => ({
  ...(await original<typeof import('../../src/extensions/workspaces/sessions/(frontend)/_lib/authorCapture')>()),
  multiRegionCaptureProvider: vi.fn(() => ({
    capture: vi.fn(async () => ({ data: 'aW1hZ2U=', mimeType: 'image/png' })),
  })),
}));
vi.mock('../../src/extensions/workspaces/sessions/(frontend)/_lib/authorMarkdownMedia', () => ({
  authorMarkdownMediaDocument: vi.fn(),
}));
type Props = {
  children?: ReactNode;
  onClick?: () => void | Promise<void>;
  disabled?: boolean;
  className?: string;
  'aria-pressed'?: boolean;
  'data-testid'?: string;
};
function nodes(node: ReactNode): ReactElement<Props>[] {
  if (Array.isArray(node)) return node.flatMap(nodes);
  if (!isValidElement<Props>(node)) return [];
  const children =
    node.type === AuthorFeedbackControls
      ? AuthorFeedbackControls(node.props as Parameters<typeof AuthorFeedbackControls>[0])
      : node.props.children;
  return [node, ...nodes(children)];
}
function setup() {
  workspace.putAuthorDocument('s', { path: 'clip.mp4', kind: 'video', sourceSha256: 'sha' });
  workspace.focusAuthorDocument('s', 'clip.mp4');
  workspace.setAuthorRegionCandidate('s', 'clip.mp4', {
    documentPath: 'clip.mp4',
    revision: 0,
    sourceSha256: 'sha',
    anchor: { kind: 'video-time-rect', timeSeconds: 1.234, rect: { x: 0, y: 0, width: 0.5, height: 0.5 } },
    viewport: { width: 800, height: 600 },
    createdAt: 1,
  });
  workspace.commitAuthorRegion('s', 'clip.mp4', 'Brighten this frame');
  return {
    sessionId: 's',
    activeModes: ['author'],
    statuses: {},
    attachComposerCapture: vi.fn(),
    submitCapture: vi.fn(async () => undefined),
    openTab: vi.fn(),
    renderSlot: vi.fn(() => null),
  } as unknown as WebPluginSlotProps;
}
afterEach(() => {
  workspace.authorWorkspace.reset();
  vi.clearAllMocks();
});

describe('Author annotation sidebar', () => {
  it('opens conversation images without an embedded tools sidebar and uses the Author dock', async () => {
    const props = setup();
    const input = { path: 'markdown-media/picture.png', kind: 'image', sourceSha256: 'sha' } as const;
    vi.mocked(authorMarkdownMediaDocument).mockResolvedValue(input);
    const openTransientTab = vi.fn<WebPluginSlotProps['openTransientTab']>();
    const onClose = vi.fn();
    const action = AuthorMediaReviewPanel({
      ...props,
      media: { kind: 'image', title: 'Picture', url: 'blob:picture' },
      openTransientTab,
      onClose,
    });
    await nodes(action).find((node) => node.props.onClick)?.props.onClick!();
    await vi.waitFor(() => expect(openTransientTab).toHaveBeenCalledOnce());
    expect(onClose).toHaveBeenCalledOnce();
    const tab = openTransientTab.mock.calls[0]![0];
    const panel = (tab.panel as FunctionComponent<WebPluginSlotProps>)(props) as ReactElement<
      { path: string } & WebPluginSlotProps
    >;
    const render = () => (panel.type as FunctionComponent<typeof panel.props>)(panel.props) as ReactNode;
    const canvas = render();
    expect(nodes(canvas).some((node) => node.type === 'aside' || node.type === AuthorToolPalette)).toBe(false);
    const footer = nodes(canvas).find((node) => node.props.className?.includes('sm:hidden'));
    expect(nodes(footer).some((node) => node.type === AuthorFeedbackControls)).toBe(true);
    workspace.focusAuthorDocument('s', input.path);
    expect(nodes(AuthorPanel(props)).filter((node) => node.type === AuthorToolPalette)).toHaveLength(1);
    workspace.setAuthorToolMode('s', input.path, 'mark');
    const media = nodes(render()).find((node) => node.type === AuthorMediaView);
    expect(media?.props).toMatchObject({ activeTool: 'mark', document: expect.objectContaining(input) });
  });
  it.each([undefined, [], ['voice'], ['author']])('shows the dock with mode selection %j', (activeModes) => {
    const props = { ...setup(), activeModes };
    expect(nodes(AuthorPanel(props)).some((node) => node.props['data-testid'] === 'author-panel')).toBe(true);
  });

  it('offers an embedded preview toggle for focused story source', () => {
    const props = setup();
    workspace.putAuthorDocument('s', { path: 'Button.stories.tsx', kind: 'story-preview', sourceSha256: 'sha' });
    workspace.focusAuthorDocument('s', 'Button.stories.tsx');
    workspace.reviseAuthorDocument('s', 'Button.stories.tsx', 'unsaved story source');
    const supportsSource = vi.fn(() => true);
    const createTab = vi.fn();
    props.slotData = vi.fn(
      () =>
        [
          {
            pluginId: 'style-system',
            id: 'story-preview',
            data: {
              version: 1,
              label: 'Preview',
              supportsSource,
              embeddedPanel: () => null,
              createTab,
            },
          },
        ] as never,
    ) as unknown as WebPluginSlotProps['slotData'];

    const element = AuthorDocumentPanel({ ...props, path: 'Button.stories.tsx' } as WebPluginSlotProps & {
      path: string;
    });
    const controls = nodes(element);
    const toggle = controls.find((node) => node.props['data-testid'] === 'author-story-preview-toggle');

    expect(toggle?.props.children).toBe('Preview');
    expect(toggle?.props['aria-pressed']).toBe(false);
    expect(controls.find((node) => node.props['data-testid'] === 'author-save')?.props.children).toBe('Save');
    expect(supportsSource).toHaveBeenCalledWith({
      path: 'Button.stories.tsx',
      kind: 'story-preview',
      hasUnsavedChanges: true,
      revision: 0,
      sourceSha256: 'sha',
    });
    expect(createTab).not.toHaveBeenCalled();
  });

  it('opens the handed-off exact project and export in the embedded preview', () => {
    const props = setup();
    const path = 'Button.stories.tsx';
    workspace.putAuthorDocument('s', { path, kind: 'story-preview', sourceSha256: 'sha' });
    const preview = { appPath: 'apps/native', storyExport: 'Disabled', snapshot: true };
    authorOpenSourceAction.createTab({ sessionId: 's', path, preview });
    const embeddedPanel = () => null;
    props.slotData = (() => [
      {
        pluginId: 'style-system',
        id: 'preview',
        data: {
          version: 1,
          label: 'Preview',
          createTab: vi.fn(),
          embeddedPanel,
        },
      },
    ]) as unknown as WebPluginSlotProps['slotData'];
    const element = AuthorDocumentPanel({ ...props, path });
    const controls = nodes(element);
    expect(
      controls.find((node) => node.props['data-testid'] === 'author-story-preview-toggle')?.props['aria-pressed'],
    ).toBe(true);
    const embedded = controls.find((node) => node.type === embeddedPanel);
    expect(embedded).toBeDefined();
    expect((embedded?.props as { source?: { preview?: unknown } } | undefined)?.source?.preview).toEqual(preview);
  });

  it("opens a matching plugin canvas type's panel by default, ahead of any preview action", () => {
    const props = setup();
    const path = 'promo.scene.html';
    workspace.putAuthorDocument('s', { path, kind: 'html', sourceSha256: 'sha' });
    workspace.focusAuthorDocument('s', path);
    const CanvasPanel = () => null;
    const embeddedPanel = () => null;
    const fills: Record<string, unknown[]> = {
      'author.canvas-type': [
        {
          pluginId: 'scenes',
          id: 'scene',
          data: {
            version: 1,
            type: 'scene',
            match: (p: string) => p.endsWith('.scene.html'),
            tools: [],
            panel: CanvasPanel,
          },
        },
      ],
      'author.preview-action': [
        { pluginId: 'other', id: 'preview', data: { version: 1, label: 'Preview', createTab: vi.fn(), embeddedPanel } },
      ],
    };
    props.slotData = ((slot: { slot: string }) => fills[slot.slot] ?? []) as unknown as WebPluginSlotProps['slotData'];
    const controls = nodes(AuthorDocumentPanel({ ...props, path }));
    const toggle = controls.find((node) => node.props['data-testid'] === 'author-story-preview-toggle');

    expect(toggle?.props['aria-pressed']).toBe(true);
    expect(toggle?.props.children).toBe('Source');
    expect(controls.find((node) => node.type === CanvasPanel)?.props).toMatchObject({ source: { path, kind: 'html' } });
    expect(controls.some((node) => node.type === embeddedPanel)).toBe(false);
    // The canvas panel's toggle is the only Source switch, so Author's own HTML toggle stays hidden.
    expect(controls.some((node) => node.props['data-testid'] === 'author-html-toggle')).toBe(false);
  });

  it("shows only the open document's requests, and every request when no document is open", () => {
    const props = setup();
    const region = workspace.authorDocumentAnnotations('s', 'clip.mp4').annotations[0]!;
    for (const [id, documentPath] of [
      ['clip-request', 'clip.mp4'],
      ['other-request', 'other.png'],
    ] as const) {
      workspace.putAuthorRequest('s', {
        id,
        documentPath,
        requestText: 'change',
        regions: [{ ...region, documentPath }],
        status: 'REQUESTED',
        createdAt: 1,
        updatedAt: 1,
        revision: 0,
      });
    }
    const logged = () =>
      (
        nodes(AuthorPanel(props)).find((node) => node.type === AuthorRequestLog)!.props as unknown as {
          requests: { id: string }[];
        }
      ).requests.map(({ id }) => id);
    expect(logged()).toEqual(['clip-request']);
    workspace.releaseAuthorDocumentFocus('s', workspace.authorSessionWorkspace('s').focusedDocument!.generation);
    expect(logged()).toEqual(['clip-request', 'other-request']);
  });
  it('shows one empty card instead of an empty request log when no document is open', () => {
    const props = setup();
    expect(nodes(AuthorPanel(props)).some((node) => node.props['data-testid'] === 'author-panel-empty')).toBe(false);
    workspace.releaseAuthorDocumentFocus('s', workspace.authorSessionWorkspace('s').focusedDocument!.generation);
    const rendered = nodes(AuthorPanel(props));
    expect(rendered.some((node) => node.props['data-testid'] === 'author-panel-empty')).toBe(true);
    expect(rendered.some((node) => node.type === AuthorRequestLog)).toBe(false);
  });
  it('submits annotations asynchronously without navigation or changing the composer', async () => {
    const props = setup();
    const controls = nodes(AuthorPanel(props));
    expect(props.renderSlot).toHaveBeenCalledWith('author.preview-provider');
    const review = controls.find((node) => node.props['data-testid'] === 'author-attach-capture')!;
    expect(review.props.disabled).toBe(false);
    expect(review.props.className).toContain('min-h-11');
    await review.props.onClick!();
    expect(multiRegionCaptureProvider).toHaveBeenCalledOnce();
    expect(props.submitCapture).toHaveBeenCalledWith(
      expect.objectContaining({
        data: 'aW1hZ2U=',
        mimeType: 'image/png',
        context: expect.objectContaining({ kind: 'author-capture' }),
      }),
    );
    expect(props.attachComposerCapture).not.toHaveBeenCalled();
    expect(props.openTab).not.toHaveBeenCalled();
    expect(workspace.authorSessionWorkspace('s').requests).toEqual([]);
  });

  it('blocks submission until the current candidate is added or discarded', () => {
    const props = setup();
    workspace.setAuthorRegionCandidate(
      's',
      'clip.mp4',
      workspace.authorDocumentAnnotations('s', 'clip.mp4').annotations[0],
    );
    const review = nodes(AuthorPanel(props)).find((node) => node.props['data-testid'] === 'author-attach-capture')!;
    expect(review.props.disabled).toBe(true);
    void review.props.onClick!();
    expect(multiRegionCaptureProvider).not.toHaveBeenCalled();
    const drafts = nodes(
      AuthorRegionDrafts({
        sessionId: 's',
        path: 'clip.mp4',
        drafts: workspace.authorDocumentAnnotations('s', 'clip.mp4'),
      }),
    );
    void drafts.find((node) => node.props.children === 'Discard annotation')!.props.onClick!();
    expect(workspace.authorDocumentAnnotations('s', 'clip.mp4').candidate).toBeUndefined();
    expect(workspace.authorDocumentAnnotations('s', 'clip.mp4').annotations).toHaveLength(1);
  });

  it('offers timestamp navigation and disables it while a selection is pending', () => {
    setup();
    const seek = vi.spyOn(workspace, 'seekAuthorVideo');
    const drafts = () =>
      nodes(
        AuthorRegionDrafts({
          sessionId: 's',
          path: 'clip.mp4',
          drafts: workspace.authorDocumentAnnotations('s', 'clip.mp4'),
        }),
      );
    const timestamp = drafts().find((node) => node.props.children === 'Go to 1.234s')!;
    expect(timestamp.props.children).toBe('Go to 1.234s');
    expect(timestamp.props.disabled).toBe(false);
    void timestamp.props.onClick!();
    expect(seek).toHaveBeenCalledWith('s', 'clip.mp4', 1.234);
    workspace.setAuthorRegionCandidate(
      's',
      'clip.mp4',
      workspace.authorDocumentAnnotations('s', 'clip.mp4').annotations[0],
    );
    expect(drafts().find((node) => node.props.children === 'Go to 1.234s')!.props.disabled).toBe(true);
    seek.mockRestore();
  });

  it('uses readable 44px targets for palette and draft actions', () => {
    setup();
    const controls = [
      ...nodes(AuthorToolPalette({ sessionId: 's', path: 'clip.mp4', kind: 'video', activeTool: 'mark' })),
      ...nodes(
        AuthorRegionDrafts({
          sessionId: 's',
          path: 'clip.mp4',
          drafts: workspace.authorDocumentAnnotations('s', 'clip.mp4'),
        }),
      ),
    ].filter((node) => node.props.onClick);
    expect(controls.length).toBeGreaterThan(0);
    for (const control of controls) {
      expect(control.props.className).toContain('min-h-11');
      expect(control.props.className).toContain('min-w-11');
      expect(control.props.className).toContain('text-base');
    }
  });
  it('keeps drafts when submission fails and handles the rejection', async () => {
    const props = setup();
    vi.mocked(props.submitCapture!).mockRejectedValueOnce(new Error('Disconnected'));
    const submit = nodes(AuthorPanel(props)).find((node) => node.props['data-testid'] === 'author-attach-capture')!;
    await submit.props.onClick!();
    expect(workspace.authorDocumentAnnotations('s', 'clip.mp4').annotations).toHaveLength(1);
    expect(props.openTab).not.toHaveBeenCalled();
  });

  it('disables submission when the host has not loaded the new contract', async () => {
    const props = { ...setup(), submitCapture: undefined };
    const submit = nodes(AuthorPanel(props)).find((node) => node.props['data-testid'] === 'author-attach-capture')!;
    expect(submit.props.disabled).toBe(true);
    await submit.props.onClick!();
    expect(multiRegionCaptureProvider).not.toHaveBeenCalled();
  });

  it('shows host activity only for focused REQUESTED or CHANGING work', () => {
    const renderSessionActivity = vi.fn(() =>
      createElement('div', { 'data-testid': 'host-session-activity' }, 'working'),
    );
    const props = { ...setup(), renderSessionActivity };
    const region = workspace.authorDocumentAnnotations('s', 'clip.mp4').annotations[0]!;
    workspace.putAuthorRequest('s', {
      id: 'other',
      documentPath: 'other.png',
      requestText: 'change',
      regions: [region],
      status: 'CHANGING',
      createdAt: 1,
      updatedAt: 1,
      revision: 0,
    });
    const footer = () =>
      nodes(AuthorPanel(props)).find((node) => node.props['data-testid'] === 'author-session-activity');
    expect(footer()).toBeUndefined();
    expect(renderSessionActivity).not.toHaveBeenCalled();
    workspace.putAuthorRequest('s', {
      id: 'focused',
      documentPath: 'clip.mp4',
      requestText: 'change',
      regions: [region],
      status: 'COMPLETE',
      createdAt: 1,
      updatedAt: 1,
      revision: 0,
    });
    expect(footer()).toBeUndefined();
    for (const status of ['REQUESTED', 'CHANGING'] as const) {
      workspace.updateAuthorRequest('s', 'focused', (record) => ({ ...record, status }));
      expect(footer()?.props.className).toContain('shrink-0');
      expect(footer()?.props.className).toContain('border-t');
    }
    workspace.releaseAuthorDocumentFocus('s', workspace.authorSessionWorkspace('s').focusedDocument!.generation);
    expect(footer()).toBeUndefined();
  });

  it('switches the dock to the Author tab when Annotate this frame is clicked on a video', () => {
    const openDockFace = vi.fn();
    const props = { ...setup(), openDockFace };
    workspace.putAuthorDocument('s', { path: 'clip.mp4', kind: 'video', mediaUrl: 'blob:clip' });
    const panel = AuthorDocumentPanel({ ...props, path: 'clip.mp4' } as WebPluginSlotProps & { path: string });
    const media = nodes(panel).find((node) => node.type === AuthorMediaView) as ReactElement<
      Parameters<typeof AuthorMediaView>[0]
    >;
    expect(media).toBeDefined();
    const mediaTree = nodes(AuthorMediaView(media.props));
    const controls = mediaTree.find((node) => node.type === AuthorVideoControls) as ReactElement<
      Parameters<typeof AuthorVideoControls>[0]
    >;
    controls.props.onAnnotate();
    expect(workspace.authorSessionWorkspace('s').toolsByDocument['clip.mp4']).toBe('mark');
    expect(openDockFace).toHaveBeenCalledExactlyOnceWith('authoring');
  });
});
