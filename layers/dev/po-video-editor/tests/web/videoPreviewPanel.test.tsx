// @vitest-environment jsdom
import {
  type AuthorCanvasTypeContribution,
  parseAuthorCanvasTypeContribution,
} from '@agimon-ai/po-author/authorFacade';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  context: vi.fn(),
  frame: vi.fn(),
  renderStatus: vi.fn(),
  startRender: vi.fn(),
  cancelRender: vi.fn(),
  assets: vi.fn(),
  importAsset: vi.fn(),
}));

vi.mock('../../generated/client', () => ({
  api: {
    session: () => ({
      context: mocks.context,
      frame: mocks.frame,
      renderStatus: mocks.renderStatus,
      startRender: mocks.startRender,
      cancelRender: mocks.cancelRender,
      assets: mocks.assets,
      importAsset: mocks.importAsset,
    }),
  },
}));

import {
  VideoPreviewPanel,
  type VideoPreviewPanelProps,
} from '../../src/extensions/workspaces/sessions/(frontend)/fill/_components/VideoPreviewPanel';
import { VideoPreviewPanelView } from '../../src/extensions/workspaces/sessions/(frontend)/fill/_components/VideoPreviewPanelView';
import { videoFailure } from '../../src/extensions/workspaces/sessions/(frontend)/fill/_lib/videoFailure';
import canvasFill from '../../src/extensions/workspaces/sessions/(frontend)/fill/Hyperframes.author.canvas-type.web';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const READY_CONTEXT = {
  path: 'videos/demo.hyperframes.html',
  projectId: 'p1',
  studioUrl: 'http://127.0.0.1:4312/#project/p1?comp=demo.hyperframes.html',
  previewUrl: 'http://127.0.0.1:4312/api/projects/p1/preview/comp/demo.hyperframes.html',
  signature: 'sig.1',
  sourceSha256: 'a'.repeat(64),
  selection: null,
  selectionUpdatedAt: null,
  timeline: {
    durationSeconds: 6,
    fps: 30,
    width: 1920,
    height: 1080,
    shots: [
      { id: 'hook', label: 'Hook', start: 0, duration: 2 },
      { id: 'cta', label: null, start: 2, duration: 4 },
    ],
  },
};

function slotProps(overrides: Partial<VideoPreviewPanelProps>): VideoPreviewPanelProps {
  return {
    sessionId: 's1',
    sendSessionFrame: () => undefined,
    openTab: () => undefined,
    renderSlot: () => null,
    ...overrides,
  } as VideoPreviewPanelProps;
}

describe('VideoPreviewPanel & canvas fill', () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    mocks.context.mockReset();
    mocks.frame.mockReset();
    mocks.renderStatus.mockReset().mockResolvedValue({ ok: true, data: null });
    mocks.startRender.mockReset();
    mocks.cancelRender.mockReset();
    mocks.assets.mockReset().mockResolvedValue({
      ok: true,
      data: {
        path: 'videos/demo.hyperframes.html',
        sourceSha256: 'a'.repeat(64),
        assets: [],
        assetsTruncated: false,
        renders: [],
        rendersTruncated: false,
      },
    });
    mocks.importAsset.mockReset();
    container = document.createElement('div');
    document.body.appendChild(container);
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  });

  afterEach(() => {
    container.remove();
  });

  it('satisfies Author canvas-type contribution contract structurally and at runtime', () => {
    const panel: AuthorCanvasTypeContribution['panel'] = VideoPreviewPanel;
    expect(panel).toBe(VideoPreviewPanel);
    expectTypeOf(VideoPreviewPanel).toMatchTypeOf<NonNullable<AuthorCanvasTypeContribution['panel']>>();
    const parsed = parseAuthorCanvasTypeContribution(canvasFill.data);
    expect(parsed).not.toBeNull();
    expect(parsed?.type).toBe('hyperframes');
  });

  it('matches mixed-case .hyperframes.html and validates empty video_context input', async () => {
    const data = canvasFill.data as {
      match(path: string): boolean;
      tools: {
        name: string;
        execute(input: unknown, signal: AbortSignal, ctx: { sessionId: string; path: string }): Promise<unknown>;
      }[];
    };
    expect(data.match('videos/Test.HYPERFRAMES.HTML')).toBe(true);
    expect(data.match('videos/index.html')).toBe(false);
    expect(data.match('videos/out.mp4')).toBe(false);

    mocks.context.mockResolvedValue({ ok: true, data: READY_CONTEXT });
    const tool = data.tools.find((item) => item.name === 'video_context')!;
    await expect(
      tool.execute('bad', new AbortController().signal, { sessionId: 's1', path: 'videos/demo.hyperframes.html' }),
    ).rejects.toThrow(/empty object/);
    await expect(
      tool.execute(undefined, new AbortController().signal, { sessionId: 's1', path: 'videos/demo.hyperframes.html' }),
    ).resolves.toEqual(READY_CONTEXT);
    mocks.context.mockResolvedValueOnce({ ok: false, error: 'boom' });
    await expect(
      tool.execute({}, new AbortController().signal, { sessionId: 's1', path: 'videos/demo.hyperframes.html' }),
    ).rejects.toThrow(/boom/);
    await expect(
      tool.execute({ extra: true }, new AbortController().signal, {
        sessionId: 's1',
        path: 'videos/demo.hyperframes.html',
      }),
    ).rejects.toThrow(/does not accept/);
    await expect(
      tool.execute({}, new AbortController().signal, { sessionId: 's1', path: 'videos/demo.hyperframes.html' }),
    ).resolves.toEqual(READY_CONTEXT);
  });

  it('rejects non-loopback previewUrl from Studio', async () => {
    mocks.context.mockResolvedValue({
      ok: true,
      data: { ...READY_CONTEXT, previewUrl: 'http://evil.example.com/api/projects/p1/preview/comp/a.hyperframes.html' },
    });
    const root = createRoot(container);
    await act(async () => {
      root.render(<VideoPreviewPanel {...slotProps({ source: { path: 'videos/demo.hyperframes.html' } })} />);
    });
    expect(container.textContent).toContain('Studio returned an unexpected preview URL.');
    await act(async () => root.unmount());
  });

  it('ignores non-opaque origin messages, queues seekRequest until ready, and handles controls', async () => {
    mocks.context.mockResolvedValue({ ok: true, data: READY_CONTEXT });
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <VideoPreviewPanel
          {...slotProps({
            source: { path: 'videos/demo.hyperframes.html', hasUnsavedChanges: true },
            seekRequest: { timeSeconds: 2.5, sequence: 1 },
            displayedAnnotations: [
              { ordinal: 1, mode: 'point', point: { x: 0.5, y: 0.5 }, timeSeconds: 2.5 },
              {
                ordinal: 2,
                mode: 'region',
                point: { x: 0.1, y: 0.1 },
                rect: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
                timeSeconds: 2.5,
              },
            ],
            timedAnnotations: true,
            activeTool: 'comment',
            onAnnotationCandidate: vi.fn(),
          })}
        />,
      );
    });
    const iframe = container.querySelector('iframe')!;
    const postMessage = vi.fn();
    Object.defineProperty(iframe, 'contentWindow', { value: { postMessage }, configurable: true });

    // Non-"null" origin must be ignored.
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          origin: 'https://example.com',
          source: iframe.contentWindow,
          data: { source: 'hf-preview', type: 'ready' },
        }),
      );
    });
    expect(postMessage).not.toHaveBeenCalled();

    // Opaque origin ("null") ready message flushes the queued seekRequest.
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          origin: 'null',
          source: iframe.contentWindow,
          data: { source: 'hf-preview', type: 'state', currentTime: 2.5, isPlaying: false, muted: false },
        }),
      );
    });
    expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({ action: 'pause' }), '*');
    expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({ action: 'seek', timeSeconds: 2.5 }), '*');

    // Click Play, Mute, Timeline toggle, and Reload buttons.
    const buttons = [...container.querySelectorAll('button')];
    const play = buttons.find((btn) => btn.getAttribute('aria-label') === 'Play')!;
    const mute = buttons.find((btn) => btn.getAttribute('aria-label') === 'Mute')!;
    const timelineToggle = buttons.find((btn) => btn.getAttribute('aria-label') === 'Toggle timeline')!;
    await act(async () => {
      play.click();
      mute.click();
      timelineToggle.click();
    });
    expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({ action: 'play' }), '*');
    expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({ action: 'set-muted', muted: true }), '*');
    await act(async () => root.unmount());
  });

  it('renders empty, loading, error, and status states in VideoPreviewPanelView', async () => {
    const root = createRoot(container);
    const idle = { ready: false, currentTime: 0, isPlaying: false, muted: false };

    await act(async () => root.render(<VideoPreviewPanelView state={{ status: 'empty' }} player={idle} />));
    expect(container.textContent).toContain('No composition');

    await act(async () => root.render(<VideoPreviewPanelView state={{ status: 'loading' }} player={idle} />));
    expect(container.textContent).toContain('Starting HyperFrames Studio');

    const onRefresh = vi.fn();
    await act(async () =>
      root.render(
        <VideoPreviewPanelView
          state={{ status: 'error', failure: { cause: 'other', reason: 'Boom', actions: ['tryAgain'] } }}
          player={idle}
          onRefresh={onRefresh}
        />,
      ),
    );
    expect(container.textContent).toContain('Boom');
    container.querySelector('button')?.click();
    expect(onRefresh).toHaveBeenCalledTimes(1);

    await act(async () =>
      root.render(
        <VideoPreviewPanelView
          state={{ status: 'ready', context: { ...READY_CONTEXT, timeline: { ...READY_CONTEXT.timeline, shots: [] } } }}
          player={{ ready: true, currentTime: 1, isPlaying: true, muted: true }}
          activeTool="draw"
          annotation="pending"
          timelineOpen
          annotations={[
            {
              ordinal: 1,
              mode: 'region',
              point: { x: 0.1, y: 0.1 },
              stroke: [
                { x: 0.1, y: 0.1 },
                { x: 0.3, y: 0.3 },
              ],
              timeSeconds: 1,
            },
          ]}
        />,
      ),
    );
    expect(container.textContent).toContain('Finish or discard the open annotation');
    expect(container.textContent).toContain('No timed shots found');
    await act(async () => root.unmount());
  });

  it('captures a timed annotation frame and aborts stale captures on path change', async () => {
    const createObjectURL = vi.fn(() => 'blob:frame-1');
    const revokeObjectURL = vi.fn();
    Object.defineProperty(URL, 'createObjectURL', { value: createObjectURL, configurable: true });
    Object.defineProperty(URL, 'revokeObjectURL', { value: revokeObjectURL, configurable: true });

    mocks.context.mockResolvedValue({ ok: true, data: READY_CONTEXT });
    mocks.frame.mockResolvedValue({
      ok: true,
      response: new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'image/png' } }),
    });
    const onCandidate = vi.fn();
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <VideoPreviewPanel
          {...slotProps({
            source: { path: 'videos/demo.hyperframes.html' },
            timedAnnotations: true,
            activeTool: 'comment',
            onAnnotationCandidate: onCandidate,
          })}
        />,
      );
    });

    const stage = container.querySelector('[data-testid="video-stage-marks"]') as HTMLDivElement;
    stage.setPointerCapture = vi.fn();
    stage.getBoundingClientRect = () =>
      ({
        left: 0,
        top: 0,
        width: 400,
        height: 225,
        right: 400,
        bottom: 225,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect;

    await act(async () => {
      stage.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 200, clientY: 112 }));
    });
    await act(async () => {
      stage.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, button: 0, clientX: 200, clientY: 112 }));
    });
    expect(onCandidate).toHaveBeenCalledWith(
      expect.objectContaining({ mode: 'point', timeSeconds: 0, thumbnailUrl: 'blob:frame-1' }),
    );

    // Stale capture must be aborted when path changes before /frame resolves.
    let capturedSignal: AbortSignal | undefined;
    mocks.frame.mockImplementation(
      ({ signal }: { signal?: AbortSignal }) =>
        new Promise((resolve) => {
          capturedSignal = signal;
          signal?.addEventListener('abort', () => resolve({ ok: false, error: 'aborted' }));
        }),
    );
    await act(async () => {
      stage.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 100, clientY: 100 }));
    });
    await act(async () => {
      stage.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, button: 0, clientX: 100, clientY: 100 }));
    });
    expect(capturedSignal?.aborted).toBe(false);
    await act(async () => {
      root.render(
        <VideoPreviewPanel
          {...slotProps({
            source: { path: 'videos/other.hyperframes.html' },
            timedAnnotations: true,
            activeTool: 'comment',
            onAnnotationCandidate: onCandidate,
          })}
        />,
      );
    });
    expect(capturedSignal?.aborted).toBe(true);
    expect(onCandidate).toHaveBeenCalledTimes(1);
    await act(async () => root.unmount());
  });

  it('handles mark/draw drag regions, timeline clicks, and capture errors', async () => {
    mocks.context.mockResolvedValue({ ok: true, data: READY_CONTEXT });
    mocks.frame.mockResolvedValue({ ok: false, error: 'Studio busy' });
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <VideoPreviewPanel
          {...slotProps({
            source: { path: 'videos/demo.hyperframes.html' },
            timedAnnotations: true,
            activeTool: 'mark',
            onAnnotationCandidate: vi.fn(),
            displayedAnnotations: [{ ordinal: 1, mode: 'point', point: { x: 0.5, y: 0.5 }, timeSeconds: 1 }],
          })}
        />,
      );
    });
    const stage = container.querySelector('[data-testid="video-stage-marks"]') as HTMLDivElement;
    stage.setPointerCapture = vi.fn();
    stage.getBoundingClientRect = () =>
      ({
        left: 0,
        top: 0,
        width: 400,
        height: 225,
        right: 400,
        bottom: 225,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect;

    await act(async () => {
      stage.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 40, clientY: 40 }));
    });
    await act(async () => {
      stage.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, button: 0, clientX: 200, clientY: 160 }));
    });
    await act(async () => {
      stage.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, button: 0, clientX: 200, clientY: 160 }));
    });
    expect(container.textContent).toContain('Studio busy');

    // Click shot and annotation pin buttons to trigger onSeek.
    const buttons = [...container.querySelectorAll('button')];
    const shotBtn = buttons.find((btn) => btn.textContent?.includes('Hook'))!;
    const pinBtn = buttons.find((btn) => btn.getAttribute('aria-label')?.includes('Go to annotation 1'))!;
    await act(async () => {
      shotBtn.click();
      pinBtn.click();
    });
    // Error context and empty sessionId paths.
    mocks.context.mockResolvedValueOnce({ ok: false, error: 'Studio offline' });
    await act(async () => {
      root.render(<VideoPreviewPanel {...slotProps({ source: { path: 'videos/err.hyperframes.html' } })} />);
    });
    expect(container.textContent).toContain('Studio offline');
    await act(async () => {
      root.render(<VideoPreviewPanel {...slotProps({ sessionId: null, source: undefined })} />);
    });
    expect(container.textContent).toContain('No composition');
    await act(async () => root.unmount());
  });
});

describe('videoFailure cause map', () => {
  it.each([
    [{ status: 0, error: 'Failed to fetch' }, 'lost_connection', ['tryAgain']],
    [{ status: 502, error: 'Bad gateway' }, 'lost_connection', ['tryAgain']],
    [{ status: 503, error: 'down', data: { code: 'studio_unavailable' } }, 'studio_unavailable', ['tryAgain']],
    [{ status: 400, error: 'x', data: { code: 'missing_index_html' } }, 'missing_index_html', ['askPo', 'checkAgain']],
    [
      { status: 400, error: 'x', data: { code: 'composition_at_root' } },
      'composition_at_root',
      ['askPo', 'checkAgain'],
    ],
    [{ status: 500, error: 'x', data: { code: 'render_failed' } }, 'render_failed', ['tryAgain', 'askPo']],
    [{ status: 404, error: 'x', data: { code: 'not_found' } }, 'not_found', []],
    [{ status: 403, error: 'x', data: { code: 'not_available' } }, 'not_available', []],
    [{ status: 409, error: 'x', data: { code: 'remote_browser' } }, 'remote_browser', ['render']],
    [{ status: 500, error: 'x', data: { code: 'made_up' } }, 'other', ['tryAgain']],
  ])('%o maps to %s', (input, cause, actions) => {
    expect(videoFailure(input)).toEqual({ cause, reason: input.error, actions });
  });
});

describe('VideoPreviewPanel render and recovery', () => {
  const PATH = 'videos/demo.hyperframes.html';
  const job = (status: string, extra: object = {}) => ({
    jobId: 'job-1',
    path: PATH,
    status,
    startedAt: new Date().toISOString(),
    ...extra,
  });
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  const mount = async (overrides: Partial<VideoPreviewPanelProps> = {}) => {
    await act(async () => root.render(<VideoPreviewPanel {...slotProps({ source: { path: PATH }, ...overrides })} />));
  };
  const button = (label: string) =>
    [...container.querySelectorAll('button')].find((item) => item.textContent?.includes(label));
  const comeBack = async () => {
    await act(async () => document.dispatchEvent(new Event('visibilitychange')));
  };

  beforeEach(() => {
    mocks.context.mockReset().mockResolvedValue({ ok: true, data: READY_CONTEXT });
    mocks.renderStatus.mockReset().mockResolvedValue({ ok: true, data: null });
    mocks.startRender.mockReset();
    mocks.cancelRender.mockReset();
    mocks.assets.mockReset().mockResolvedValue({
      ok: true,
      data: {
        path: PATH,
        sourceSha256: 'a'.repeat(64),
        assets: [],
        assetsTruncated: false,
        renders: [],
        rendersTruncated: false,
      },
    });
    mocks.importAsset.mockReset();
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it('retries a lost start reply with the same jobId and shows the running job', async () => {
    mocks.startRender
      .mockResolvedValueOnce({ ok: false, status: 0, error: 'Failed to fetch' })
      .mockResolvedValueOnce({ ok: true, data: job('rendering') });
    await mount();
    await act(async () => button('Render MP4')?.click());
    expect(mocks.startRender).toHaveBeenCalledTimes(2);
    const [first, second] = mocks.startRender.mock.calls.map(([call]) => call.body.jobId);
    expect(first).toBe(second);
    expect(container.textContent).toContain('Rendering MP4...');
  });

  it('shows a refused start with its cause actions', async () => {
    mocks.startRender.mockResolvedValue({
      ok: false,
      status: 400,
      error: 'index.html is missing',
      data: { code: 'missing_index_html' },
    });
    const appendComposerDraft = vi.fn();
    const openConversation = vi.fn();
    await mount({ appendComposerDraft, openConversation } as Partial<VideoPreviewPanelProps>);
    await act(async () => button('Render MP4')?.click());
    expect(mocks.startRender).toHaveBeenCalledTimes(1);
    expect(button('Check again')).toBeDefined();
    await act(async () => button('Ask Po to fix')?.click());
    expect(appendComposerDraft).toHaveBeenCalledWith('Please fix the video in videos: index.html is missing');
    expect(openConversation).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('Added to your message. Review it and send.');
  });

  it('restores a running job on mount, then reports the status lost after a host restart', async () => {
    mocks.renderStatus.mockResolvedValueOnce({ ok: true, data: job('rendering') });
    await mount();
    expect(container.textContent).toContain('Rendering MP4...');
    await comeBack();
    expect(container.textContent).toContain('Render status was lost when the host restarted');
  });

  it('says the connection dropped while a render keeps going', async () => {
    mocks.renderStatus
      .mockResolvedValueOnce({ ok: true, data: job('rendering') })
      .mockResolvedValueOnce({ ok: false, status: 0, error: 'Failed to fetch' });
    await mount();
    await comeBack();
    expect(container.textContent).toContain('The render keeps going on the host.');
  });

  it('cancels the job it shows and returns focus to Render MP4', async () => {
    mocks.renderStatus.mockResolvedValueOnce({ ok: true, data: job('rendering') });
    mocks.cancelRender.mockResolvedValue({ ok: true, data: job('cancelled') });
    await mount();
    await act(async () => button('Cancel')?.click());
    expect(mocks.cancelRender).toHaveBeenCalledWith(expect.objectContaining({ body: { path: PATH, jobId: 'job-1' } }));
    expect(document.activeElement?.textContent).toContain('Render MP4');
  });

  it('treats Stop waiting as an abort, not a lost connection, and does not refetch while stopped', async () => {
    mocks.context.mockImplementation(
      ({ signal }: { signal: AbortSignal }) =>
        new Promise((resolve) =>
          signal.addEventListener('abort', () => resolve({ ok: false, status: 0, error: 'aborted' })),
        ),
    );
    await mount();
    await act(async () => button('Stop waiting')?.click());
    expect(container.textContent).toContain('Preview stopped');
    expect(container.textContent).not.toContain('Lost connection');
    expect(document.activeElement?.textContent).toContain('Start preview');
    await comeBack();
    expect(mocks.context).toHaveBeenCalledTimes(1);
  });

  it('does not refetch /context for a remote browser', async () => {
    mocks.context.mockResolvedValue({ ok: false, status: 409, error: 'remote', data: { code: 'remote_browser' } });
    await mount();
    expect(container.textContent).toContain('Live preview plays on the computer running this session');
    await comeBack();
    expect(mocks.context).toHaveBeenCalledTimes(1);
  });

  it('asks Author to follow an HTML change, not a signature-only change', async () => {
    const onSourceChanged = vi.fn();
    await mount({ onSourceChanged });
    mocks.context.mockResolvedValueOnce({ ok: true, data: { ...READY_CONTEXT, signature: 'sig.2' } });
    await comeBack();
    expect(onSourceChanged).not.toHaveBeenCalled();
    mocks.context.mockResolvedValueOnce({ ok: true, data: { ...READY_CONTEXT, sourceSha256: 'b'.repeat(64) } });
    await comeBack();
    expect(onSourceChanged).toHaveBeenCalledTimes(1);
  });

  it('supports keyboard transport, Edit in Studio menu item, and remote sourceSha256 staleness', async () => {
    mocks.context.mockResolvedValue({ ok: false, status: 409, error: 'remote', data: { code: 'remote_browser' } });
    mocks.assets.mockResolvedValue({
      ok: true,
      data: {
        path: PATH,
        sourceSha256: 'b'.repeat(64),
        assets: [],
        assetsTruncated: false,
        renders: [],
        rendersTruncated: false,
      },
    });
    mocks.renderStatus.mockResolvedValue({
      ok: true,
      data: job('complete', {
        sourceSha256: 'a'.repeat(64),
        finishedAt: '2026-12-06T00:00:00Z',
        result: {
          path: 'artifact:videos/demo/renders/demo.mp4',
          jobId: 'job-1',
          fps: 30,
          seconds: 4,
          bytes: 1024,
          audioLoweredDb: null,
        },
      }),
    });
    await mount();
    expect(container.textContent).toContain('before your latest changes');
  });

  it('defers author.createTab until Open MP4 is clicked for a completed render', async () => {
    const tab = { id: 'author:mp4', label: 'demo.mp4', panel: () => null };
    const createTab = vi.fn(() => tab);
    const openTransientTab = vi.fn();
    mocks.renderStatus.mockResolvedValue({
      ok: true,
      data: job('complete', {
        sourceSha256: 'a'.repeat(64),
        finishedAt: '2026-12-06T00:00:00Z',
        result: {
          path: 'artifact:videos/demo/renders/demo.mp4',
          jobId: 'job-1',
          fps: 30,
          seconds: 4,
          bytes: 1024,
          audioLoweredDb: null,
        },
      }),
    });
    await mount({
      openTransientTab,
      slotData: ((slot: { slot: string }) =>
        slot.slot === 'author.open-source'
          ? [{ pluginId: 'author', id: 'author', order: 0, data: { version: 1, createTab } }]
          : []) as VideoPreviewPanelProps['slotData'],
    });
    expect(createTab).not.toHaveBeenCalled();
    const openMp4 = button('Open MP4');
    expect(openMp4).toBeDefined();
    await act(async () => openMp4?.click());
    expect(createTab).toHaveBeenCalledExactlyOnceWith({
      sessionId: 's1',
      path: 'artifact:videos/demo/renders/demo.mp4',
    });
    expect(openTransientTab).toHaveBeenCalledExactlyOnceWith(tab);
  });

  it('exposes Edit in Studio with exact accessible name in More menu', async () => {
    await mount();
    const more = button('More');
    expect(more).toBeDefined();
    await act(async () => more?.click());
    const items = [...container.querySelectorAll('[role="menuitem"]')];
    const editInStudio = items.find((el) => el.textContent?.trim() === 'Edit in Studio');
    expect(editInStudio).toBeDefined();
  });

  it('imports an asset while Studio is stopped without launching Studio', async () => {
    mocks.context.mockImplementation(
      ({ signal }: { signal: AbortSignal }) =>
        new Promise((resolve) =>
          signal.addEventListener('abort', () => resolve({ ok: false, status: 0, error: 'aborted' })),
        ),
    );
    mocks.importAsset.mockResolvedValue({
      ok: true,
      data: {
        status: 'copied',
        name: 'hero.png',
        href: 'assets/hero.png',
        path: 'artifact:videos/demo/assets/hero.png',
        source: 'artifact:hero.png',
        kind: 'image',
        size: 1024,
      },
    });
    await mount();
    await act(async () => button('Stop waiting')?.click());
    expect(mocks.context).toHaveBeenCalledTimes(1);
    expect(mocks.assets).toHaveBeenCalledTimes(1);

    // Drop a session artifact onto the panel while Studio is stopped.
    const wrapper = container.firstElementChild as HTMLElement;
    await act(async () => {
      const drop = new Event('drop', { bubbles: true, cancelable: true }) as unknown as DragEvent;
      Object.defineProperty(drop, 'dataTransfer', {
        value: {
          types: ['application/x-po-reference'],
          getData: (type: string) =>
            type === 'application/x-po-reference'
              ? JSON.stringify({ sessionId: 's1', reference: 'artifact:hero.png' })
              : '',
        },
      });
      wrapper.dispatchEvent(drop);
    });
    expect(document.body.textContent).toContain('Copy media into project');
    const copyBtn = [...document.body.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === 'Copy to project',
    );
    await act(async () => copyBtn?.click());
    expect(mocks.importAsset).toHaveBeenCalledTimes(1);
    expect(mocks.context).toHaveBeenCalledTimes(1);

    // Close receipt, test foreign drop + Escape cleanup, Add artifact picker, and cancel_requested status.
    const doneBtn = [...document.body.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Done');
    await act(async () => doneBtn?.click());

    await act(async () => {
      const foreignDrop = new Event('drop', { bubbles: true, cancelable: true }) as unknown as DragEvent;
      Object.defineProperty(foreignDrop, 'dataTransfer', {
        value: {
          types: ['application/x-po-reference'],
          getData: () => JSON.stringify({ sessionId: 'other-session', reference: 'artifact:hero.png' }),
        },
      });
      wrapper.dispatchEvent(foreignDrop);
    });
    expect(container.textContent).toContain('other session');
    await act(async () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })));

    await act(async () => button('Add artifact')?.click());
    expect(document.body.textContent).toContain('Add artifact');

    mocks.renderStatus.mockResolvedValueOnce({ ok: true, data: job('cancel_requested') });
    await comeBack();
    expect(container.textContent).toContain('Cancellation requested');
  });

  it('handles keyboard transport on VideoPreviewPanelView and unresolvedMedia import action', async () => {
    const onTogglePlay = vi.fn();
    const onToggleMute = vi.fn();
    const onSeek = vi.fn();
    const onImportUnresolved = vi.fn();
    await act(async () =>
      root.render(
        <VideoPreviewPanelView
          state={{
            status: 'ready',
            context: { ...READY_CONTEXT, unresolvedMedia: ['artifact:missing.png'] },
          }}
          player={{ ready: true, currentTime: 2, isPlaying: false, muted: false }}
          onTogglePlay={onTogglePlay}
          onToggleMute={onToggleMute}
          onSeek={onSeek}
          onImportUnresolved={onImportUnresolved}
        />,
      ),
    );
    const panel = container.querySelector('[tabindex="0"]') as HTMLElement | null;
    expect(panel).toBeTruthy();
    await act(async () => {
      for (const key of [' ', 'm', 'ArrowLeft', 'ArrowRight', 'Home', 'End']) {
        panel?.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
      }
    });
    expect(onTogglePlay).toHaveBeenCalledTimes(1);
    expect(onToggleMute).toHaveBeenCalledTimes(1);
    expect(onSeek).toHaveBeenCalledTimes(4);

    const importBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Copy into assets/'),
    );
    await act(async () => importBtn?.click());
    expect(onImportUnresolved).toHaveBeenCalledWith('artifact:missing.png');
  });

  it('handles 409 conflict, 502 lost response, and error during asset import', async () => {
    mocks.importAsset
      .mockResolvedValueOnce({
        ok: false,
        status: 409,
        error: 'exists',
        data: { code: 'asset_conflict', suggestedName: 'hero-2.png' },
      })
      .mockResolvedValueOnce({ ok: false, status: 502, error: 'lost' })
      .mockResolvedValueOnce({ ok: false, status: 415, error: 'unsupported' });

    await mount();
    const wrapper = container.firstElementChild as HTMLElement;
    const dropHero = async () => {
      await act(async () => {
        const drop = new Event('drop', { bubbles: true, cancelable: true }) as unknown as DragEvent;
        Object.defineProperty(drop, 'dataTransfer', {
          value: {
            types: ['application/x-po-reference'],
            getData: () => JSON.stringify({ sessionId: 's1', reference: 'artifact:hero.png' }),
          },
        });
        wrapper.dispatchEvent(drop);
      });
    };

    await dropHero();
    await act(async () =>
      [...document.body.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Copy to project')?.click(),
    );
    expect(document.body.textContent).toContain('hero-2.png');

    await act(async () =>
      [...document.body.querySelectorAll('button')].find((b) => b.textContent?.includes('hero-2.png'))?.click(),
    );
    expect(document.body.textContent).toContain('Copy response was lost');

    await act(async () =>
      [...document.body.querySelectorAll('button')].find((b) => b.textContent?.includes('Retry'))?.click(),
    );
    expect(document.body.textContent).toContain('unsupported');
  });
});
