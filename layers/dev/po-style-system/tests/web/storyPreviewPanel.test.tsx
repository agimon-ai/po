vi.mock('@agimon-ai/po-core/web', async (original) => {
  const actual = await original<typeof import('@agimon-ai/po-core/web')>();
  return { ...actual, useT: () => actual.t };
});
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({
  exportPreviewImage: vi.fn(),
  buildPreview: vi.fn(),
  disposePreview: vi.fn(),
  storyMetadata: vi.fn(),
}));

const hooks = vi.hoisted(() => ({
  state: [] as unknown[],
  refs: [] as { current: unknown }[],
  effects: [] as { deps?: readonly unknown[]; cleanup?: () => void }[],
  stateIndex: 0,
  refIndex: 0,
  effectIndex: 0,
  pending: [] as (() => void)[],
}));

vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  useState: (initial: unknown) => {
    const index = hooks.stateIndex++;
    if (!(index in hooks.state)) hooks.state[index] = initial;
    return [hooks.state[index], (value: unknown) => (hooks.state[index] = value)];
  },
  useRef: (initial: unknown) => {
    const index = hooks.refIndex++;
    hooks.refs[index] ??= { current: initial };
    return hooks.refs[index];
  },
  useMemo: (factory: () => unknown) => factory(),
  useCallback: (callback: unknown) => callback,
  useEffect: (effect: () => void | (() => void), deps?: readonly unknown[]) => {
    const index = hooks.effectIndex++;
    const previous = hooks.effects[index];
    const changed =
      previous === undefined || deps === undefined || previous.deps?.some((value, item) => value !== deps[item]);
    if (!changed) return;
    hooks.pending.push(() => {
      previous?.cleanup?.();
      hooks.effects[index] = { deps, cleanup: effect() ?? undefined };
    });
  },
}));

vi.mock('../../src/extensions/workspaces/sessions/(frontend)/_lib/previewApi', () => ({
  buildPreview: api.buildPreview,
  disposePreview: api.disposePreview,
  exportPreviewImage: api.exportPreviewImage,
  storyMetadata: api.storyMetadata,
}));

import { EmptyState } from '@agimon-ai/po-web-components';

import { ShowDetails } from '../../src/extensions/workspaces/sessions/(frontend)/_components/ShowDetails';
import { StoryPreviewPanel } from '../../src/extensions/workspaces/sessions/(frontend)/_components/StoryPreviewPanel';

function render(
  activeTool: 'select' | 'mark',
  props: Partial<Parameters<typeof StoryPreviewPanel>[0]> = {},
): ReturnType<typeof StoryPreviewPanel> {
  hooks.stateIndex = 0;
  hooks.refIndex = 0;
  hooks.effectIndex = 0;
  const tree = StoryPreviewPanel({
    sessionId: 'session',
    activeTool,
    onAnnotationCandidate: vi.fn(),
    ...props,
  } as unknown as Parameters<typeof StoryPreviewPanel>[0]);
  const pending = hooks.pending.splice(0);
  pending.forEach((effect) => effect());
  return tree;
}

const tick = async () => await new Promise((resolve) => setTimeout(resolve, 0));

afterEach(() => {
  hooks.state = [];
  hooks.refs = [];
  hooks.effects = [];
  hooks.pending = [];
  vi.clearAllMocks();
});

describe('StoryPreviewPanel annotation export', () => {
  it('retries a failed automatic export while the annotation tool remains active', async () => {
    api.exportPreviewImage.mockResolvedValueOnce({ ok: false, error: 'render failed' }).mockResolvedValueOnce({
      ok: true,
      image: {
        data: 'aW1hZ2U=',
        mimeType: 'image/png',
        captureId: 'capture',
        width: 320,
        height: 180,
        storyPath: 'Button.stories.tsx',
        storyExport: 'Primary',
        buildRevision: 'sha',
        sources: [],
      },
    });
    render('select');
    const preview = { handle: 'preview', html: '', storyPath: 'Button.stories.tsx', storyExport: 'Primary' };
    const request = { appPath: '.', storyPath: 'Button.stories.tsx', storyExport: 'Primary' };
    hooks.state[5] = preview;
    hooks.state[6] = request;
    hooks.refs[2]!.current = preview;
    hooks.refs[3]!.current = request;

    render('mark');
    await tick();
    expect(api.exportPreviewImage).toHaveBeenCalledOnce();

    render('mark');
    await tick();
    expect(api.exportPreviewImage).toHaveBeenCalledTimes(2);
    expect(hooks.state[7]).toMatchObject({ captureId: 'capture' });
  });
});

const seed = { appPath: 'apps/web', storyPath: 'packages/ui/Button.stories.tsx', storyExport: 'Primary' };
const metadata = {
  ok: true,
  metadata: { ...seed, exports: [{ exportName: 'Playground' }, { exportName: 'Primary' }] },
};
const snapshotImage = {
  data: 'aW1hZ2U=',
  mimeType: 'image/png',
  captureId: 'snapshot',
  width: 320,
  height: 180,
  storyPath: seed.storyPath,
  storyExport: seed.storyExport,
  sourceSha256: 'sha',
};

describe('selected story previews', () => {
  it('preserves the explicit consuming project and exact export', async () => {
    api.storyMetadata.mockResolvedValue(metadata);
    api.buildPreview.mockResolvedValue({
      ok: true,
      preview: { ...seed, handle: 'selected', html: '<html/>', sourceSha256: 'sha' },
    });
    render('select', { seed });
    expect(api.storyMetadata).toHaveBeenCalledWith('session', { storyPath: seed.storyPath, appPath: seed.appPath });
    expect(api.buildPreview).not.toHaveBeenCalled();
    await tick();
    render('select', { seed });
    await tick();
    expect(api.buildPreview).toHaveBeenCalledWith('session', seed);
    expect(hooks.state[5]).toMatchObject({ handle: 'selected', storyExport: 'Primary' });
  });

  it('rejects a vanished requested export instead of silently building Playground', async () => {
    api.storyMetadata.mockResolvedValue({
      ...metadata,
      metadata: { ...metadata.metadata, exports: [{ exportName: 'Playground' }] },
    });
    render('select', { seed });
    await tick();
    render('select', { seed });
    expect(api.buildPreview).not.toHaveBeenCalled();
    expect(hooks.state[2]).toBe('');
  });

  it('uses the image API without an HTML build for snapshot configurations', async () => {
    const snapshotSeed = { ...seed, snapshot: true };
    api.storyMetadata.mockResolvedValue(metadata);
    api.exportPreviewImage.mockResolvedValue({ ok: true, image: snapshotImage });
    render('select', { seed: snapshotSeed });
    await tick();
    render('select', { seed: snapshotSeed });
    await tick();
    expect(api.buildPreview).not.toHaveBeenCalled();
    expect(api.exportPreviewImage).toHaveBeenCalledWith('session', seed);
    // snapshotImage is the 19th useState; `failure` and `metadataAttempt` sit before it.
    expect(hooks.state[18]).toMatchObject({ captureId: 'snapshot' });
  });

  it('disposes a successful build that arrives after the panel closes', async () => {
    let complete: ((value: unknown) => void) | undefined;
    api.storyMetadata.mockResolvedValue(metadata);
    api.buildPreview.mockReturnValue(
      new Promise((resolve) => {
        complete = resolve;
      }),
    );
    render('select', { seed });
    await tick();
    render('select', { seed });
    hooks.effects.forEach((effect) => effect.cleanup?.());
    complete?.({ ok: true, preview: { handle: 'late', html: '', ...seed } });
    await tick();
    expect(api.disposePreview).toHaveBeenCalledWith('session', 'late');
    expect(hooks.state[5]).toBeUndefined();
  });
});

type TreeNode = { type?: unknown; props?: Record<string, unknown> & { children?: unknown } };

function findByTestId(node: unknown, testId: string): TreeNode | undefined {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findByTestId(child, testId);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  if (typeof node !== 'object' || node === null) return undefined;
  const element = node as TreeNode;
  if (element.props?.['data-testid'] === testId) return element;
  return findByTestId(element.props?.children, testId);
}

function findByType(node: unknown, type: unknown): TreeNode | undefined {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findByType(child, type);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  if (typeof node !== 'object' || node === null) return undefined;
  const element = node as TreeNode;
  if (element.type === type) return element;
  return findByType(element.props?.children, type);
}

function hasText(node: unknown, text: string): boolean {
  if (typeof node === 'string') return node.includes(text);
  if (Array.isArray(node)) return node.some((child) => hasText(child, text));
  if (typeof node !== 'object' || node === null) return false;
  return hasText((node as TreeNode).props?.children, text);
}

describe('StoryPreviewPanel tab chrome', () => {
  const chrome = { toolbarStart: null, moreActions: [] };

  it('reads a failed build in red as an alert, not a quiet status', async () => {
    api.storyMetadata.mockResolvedValue(metadata);
    api.buildPreview.mockResolvedValue({ ok: false, error: 'Vite exploded' });
    render('select', { seed, chrome });
    await tick();
    render('select', { seed, chrome });
    await tick();
    const status = findByType(render('select', { seed, chrome }), 'output');
    expect(status?.props?.role).toBe('alert');
    expect(String(status?.props?.className)).toContain('text-po-red');
  });

  it('offers Try again after a failed read and build, with the diagnostic only behind Show details', async () => {
    api.storyMetadata.mockResolvedValueOnce({
      ok: false,
      error: "Couldn't read this story.",
      detail: "ENOENT: no such file or directory, open 'Button.stories.tsx'",
    });
    render('select', { seed, chrome });
    await tick();
    let tree = render('select', { seed, chrome });
    let problem = findByType(tree, EmptyState);
    expect(problem?.props?.title).toBe("Couldn't read this story.");
    expect(findByType(problem, ShowDetails)?.props?.detail).toContain('ENOENT');
    expect(hasText(tree, 'ENOENT')).toBe(false);

    api.storyMetadata.mockResolvedValue(metadata);
    api.buildPreview.mockResolvedValueOnce({ ok: false, error: 'Vite exploded' });
    const retry = problem?.props?.action as { label: string; onAction: () => void };
    expect(retry.label).toBe('Try again');
    retry.onAction();
    render('select', { seed, chrome });
    await tick();
    render('select', { seed, chrome });
    await tick();
    expect(api.storyMetadata).toHaveBeenCalledTimes(2);
    tree = render('select', { seed, chrome });
    problem = findByType(tree, EmptyState);
    expect(problem?.props?.title).toBe('Vite exploded');

    (problem?.props?.action as { onAction: () => void } | undefined)?.onAction();
    expect(api.buildPreview).toHaveBeenCalledTimes(2);
    await tick();
  });

  it('clears a failed read when the person switches stories', async () => {
    api.storyMetadata.mockResolvedValueOnce({ ok: false, error: "Couldn't read this story.", detail: 'ENOENT' });
    render('select', { seed, chrome });
    await tick();
    expect(findByType(render('select', { seed, chrome }), EmptyState)).toBeDefined();
    api.storyMetadata.mockResolvedValue(metadata);
    const other = { ...seed, storyPath: 'packages/ui/Card.stories.tsx' };
    render('select', { seed: other, chrome });
    expect(findByType(render('select', { seed: other, chrome }), EmptyState)).toBeUndefined();
    await tick();
  });

  /** Builds the story inside the Browser chrome and returns the rendered tree. */
  async function built(props: Partial<Parameters<typeof StoryPreviewPanel>[0]> = {}) {
    api.storyMetadata.mockResolvedValue(metadata);
    api.buildPreview.mockResolvedValue({
      ok: true,
      preview: { ...seed, handle: 'built', html: '<html/>', sourceSha256: 'sha' },
    });
    render('select', { seed, chrome, ...props });
    await tick();
    render('select', { seed, chrome, ...props });
    await tick();
    return render('select', { seed, chrome, ...props });
  }

  it('keeps the old preview after a failed Refresh, with the diagnostic behind Show details in the header', async () => {
    let tree = await built();
    expect(findByType(tree, 'iframe')).toBeDefined();
    api.buildPreview.mockRejectedValueOnce(new Error('socket hang up'));
    const refresh = findByTestId(tree, 'never') ?? findRefresh(tree);
    (refresh!.props!.onClick as () => void)();
    await tick();
    tree = render('select', { seed, chrome });
    expect(findByType(tree, 'iframe')).toBeDefined();
    expect(findByType(tree, EmptyState)).toBeUndefined();
    expect(hasText(findByType(tree, 'output'), 'The preview did not build.')).toBe(true);
    expect(hasText(tree, 'socket hang up')).toBe(false);
    expect(findByType(tree, ShowDetails)?.props?.detail).toBe('socket hang up');
  });

  it('keeps the draft after a failed send, and sending again works', async () => {
    const submitCapture = vi.fn().mockRejectedValueOnce(new Error('composer closed')).mockResolvedValue(undefined);
    await built({ submitCapture });
    // A prepared annotation image, so sending reuses it instead of rendering a new one.
    hooks.state[7] = snapshotImage;
    hooks.state[10] = 'Make it bigger';
    const submit = () =>
      (
        findByType(render('select', { seed, chrome, submitCapture }), 'form')!.props!.onSubmit as (
          event: unknown,
        ) => void
      )({ preventDefault: () => undefined });
    submit();
    await tick();
    expect(hasText(render('select', { seed, chrome, submitCapture }), "Couldn't send your feedback.")).toBe(true);
    expect(hooks.state[10]).toBe('Make it bigger');
    // The hook stub re-runs the auto-build each render, and a finished build drops the prepared image.
    hooks.state[7] = snapshotImage;
    submit();
    await tick();
    expect(submitCapture).toHaveBeenCalledTimes(2);
    expect(hooks.state[10]).toBe('');
  });

  function findRefresh(node: unknown): TreeNode | undefined {
    if (Array.isArray(node)) {
      for (const child of node) {
        const found = findRefresh(child);
        if (found !== undefined) return found;
      }
      return undefined;
    }
    if (typeof node !== 'object' || node === null) return undefined;
    const element = node as TreeNode;
    if (element.props?.['aria-label'] === 'Refresh preview') return element;
    return findRefresh(element.props?.children);
  }
  it('leaves the frozen-image marking flow to a host footer', async () => {
    api.storyMetadata.mockResolvedValue(metadata);
    const bare = render('select', { seed, chrome, onAnnotationCandidate: undefined });
    expect(hasText(bare, 'Prepare annotation')).toBe(true);
    const hosted = render('select', {
      seed,
      chrome: { ...chrome, footer: 'Author footer' },
      onAnnotationCandidate: undefined,
    });
    expect(hasText(hosted, 'Prepare annotation')).toBe(false);
    expect(hasText(hosted, 'Author footer')).toBe(true);
    await tick();
  });
});
describe('StoryPreviewPanel live HTML marking', () => {
  const builtPreview = {
    handle: 'live',
    html: '<!doctype html><html><head></head><body><button>Buy</button></body></html>',
    storyPath: 'packages/ui/Button.stories.tsx',
    storyExport: 'Primary',
    sourceSha256: 'sha-build',
  };
  const builtRequest = { appPath: 'apps/web', storyPath: builtPreview.storyPath, storyExport: 'Primary' };
  const png = 'data:image/png;base64,aW1hZ2U=';
  let host: EventTarget;
  let frameWindow: { postMessage: ReturnType<typeof vi.fn> };
  type CandidateHandler = NonNullable<Parameters<typeof StoryPreviewPanel>[0]['onAnnotationCandidate']>;
  let onAnnotationCandidate: ReturnType<typeof vi.fn<CandidateHandler>>;

  function liveRender(tool: 'select' | 'mark' | 'pan' | 'comment') {
    return render(tool as 'mark', { htmlAnnotations: true, onAnnotationCandidate });
  }

  function pointer(x: number, y: number) {
    return {
      pointerId: 1,
      clientX: x,
      clientY: y,
      currentTarget: {
        getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }),
        setPointerCapture: vi.fn(),
      },
    };
  }

  function message(data: unknown, origin: string, source: unknown): void {
    host.dispatchEvent(Object.assign(new Event('message'), { data, origin, source }));
  }

  function inspected(id: number, extra: Record<string, unknown> = {}) {
    return {
      type: 'po-author-html:inspected',
      id,
      view: { scrollX: 0, scrollY: 120, width: 400, height: 200 },
      element: { selector: 'body > button', tag: 'button' },
      quote: 'Buy',
      ...extra,
    };
  }

  /** Builds the live preview, then drags a region from (10%, 10%) to (50%, 60%) of the frame. */
  function markRegion(): void {
    liveRender('select');
    hooks.state[5] = builtPreview;
    hooks.state[6] = builtRequest;
    hooks.refs[2]!.current = builtPreview;
    hooks.refs[3]!.current = builtRequest;
    liveRender('mark');
    hooks.refs[11]!.current = { contentWindow: frameWindow, clientWidth: 400, clientHeight: 200 };
    const down = findByTestId(liveRender('mark'), 'style-system-author-annotation-overlay');
    (down!.props!.onPointerDown as (event: unknown) => void)(pointer(10, 10));
    const up = findByTestId(liveRender('mark'), 'style-system-author-annotation-overlay');
    (up!.props!.onPointerUp as (event: unknown) => void)(pointer(50, 60));
  }

  beforeEach(() => {
    host = new EventTarget();
    vi.stubGlobal('window', host);
    frameWindow = { postMessage: vi.fn() };
    onAnnotationCandidate = vi.fn<CandidateHandler>();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('keeps the sandboxed live frame mounted with the inspect bridge while marking', () => {
    liveRender('select');
    hooks.state[5] = builtPreview;
    hooks.state[6] = builtRequest;
    liveRender('select');
    const selectTree = liveRender('select');
    const selectFrame = findByType(findByTestId(selectTree, 'style-system-live-preview'), 'iframe');
    expect(findByTestId(selectTree, 'style-system-author-annotation-overlay')).toBeUndefined();
    expect(findByTestId(liveRender('pan'), 'style-system-author-annotation-overlay')).toBeUndefined();

    const markTree = liveRender('mark');
    const frame = findByType(findByTestId(markTree, 'style-system-live-preview'), 'iframe');
    expect(frame?.props).toMatchObject({ sandbox: 'allow-scripts', referrerPolicy: 'no-referrer' });
    expect(String(frame?.props?.srcDoc)).toContain('Content-Security-Policy');
    expect(String(frame?.props?.srcDoc)).toContain('po-author-html:');
    expect(frame?.props?.srcDoc).toBe(selectFrame?.props?.srcDoc);
    expect(findByTestId(markTree, 'style-system-author-annotation-overlay')).toBeDefined();
    expect(api.exportPreviewImage).not.toHaveBeenCalled();
  });

  it('ignores foreign replies and emits the frame capture with element, quote, scroll, and build provenance', async () => {
    markRegion();
    expect(frameWindow.postMessage).toHaveBeenCalledOnce();
    const [request, targetOrigin] = frameWindow.postMessage.mock.calls[0]!;
    expect(targetOrigin).toBe('*');
    expect(request).toMatchObject({
      type: 'po-author-html:inspect',
      rect: { x: 40, y: 20, width: 160, height: 100 },
      captureImage: true,
    });
    const id = (request as { id: number }).id;

    message(inspected(id, { image: png, quote: 'forged' }), 'null', { postMessage: vi.fn() });
    message(inspected(id, { image: png, quote: 'forged' }), 'https://evil.example', frameWindow);
    message(inspected(id + 1, { image: png, quote: 'stale' }), 'null', frameWindow);
    await tick();
    expect(onAnnotationCandidate).not.toHaveBeenCalled();

    message(inspected(id, { image: png, storyPath: 'forged.stories.tsx' }), 'null', frameWindow);
    await tick();
    expect(onAnnotationCandidate).toHaveBeenCalledOnce();
    const candidate = onAnnotationCandidate.mock.calls[0]![0];
    expect(candidate).toMatchObject({
      mode: 'region',
      rect: { x: 0.1, y: 0.1 },
      element: { selector: 'body > button', tag: 'button' },
      quote: 'Buy',
      scroll: { x: 0, y: 120 },
      preview: {
        version: 1,
        provider: 'style-system',
        projectPath: 'apps/web',
        storyPath: builtPreview.storyPath,
        storyExport: 'Primary',
        buildRevision: 'sha-build',
        viewport: { width: 400, height: 200 },
        sources: [{ path: builtPreview.storyPath, sha256: 'sha-build' }],
      },
    });
    expect(candidate.evidence).toBeInstanceOf(Blob);
    expect(candidate.evidence.type).toBe('image/png');
    expect(api.exportPreviewImage).not.toHaveBeenCalled();
  });

  it('keeps frame evidence and falls back to a server render labelled with its own provenance', async () => {
    api.exportPreviewImage.mockResolvedValue({
      ok: true,
      image: {
        ...snapshotImage,
        storyPath: builtPreview.storyPath,
        width: 800,
        height: 600,
        sourceSha256: 'sha-saved',
      },
    });
    markRegion();
    const id = (frameWindow.postMessage.mock.calls[0]![0] as { id: number }).id;
    message(inspected(id), 'null', frameWindow);
    await tick();
    await tick();
    expect(api.exportPreviewImage).toHaveBeenCalledWith('session', builtRequest);
    expect(onAnnotationCandidate.mock.calls[0]![0]).toMatchObject({
      element: { selector: 'body > button', tag: 'button' },
      quote: 'Buy',
      scroll: { x: 0, y: 120 },
      // The render reflects the current saved source, so it never carries the older build's revision.
      preview: {
        buildRevision: 'sha-saved',
        viewport: { width: 800, height: 600 },
        sources: [{ path: builtPreview.storyPath, sha256: 'sha-saved' }],
      },
    });
  });

  it('falls back to a server render after the 4 second inspect timeout', async () => {
    vi.useFakeTimers();
    api.exportPreviewImage.mockResolvedValue({ ok: true, image: snapshotImage });
    markRegion();
    await vi.advanceTimersByTimeAsync(3999);
    expect(api.exportPreviewImage).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(api.exportPreviewImage).toHaveBeenCalledOnce();
    await vi.runAllTimersAsync();
    const candidate = onAnnotationCandidate.mock.calls[0]![0];
    expect(candidate).toMatchObject({ mode: 'region', preview: { storyPath: builtPreview.storyPath } });
    expect(candidate.element).toBeUndefined();
    expect(candidate.scroll).toBeUndefined();
  });

  it('never emits a mark without evidence', async () => {
    api.exportPreviewImage.mockResolvedValue({ ok: false, error: 'render failed' });
    markRegion();
    const id = (frameWindow.postMessage.mock.calls[0]![0] as { id: number }).id;
    message(inspected(id), 'null', frameWindow);
    await tick();
    await tick();
    expect(api.exportPreviewImage).toHaveBeenCalledOnce();
    expect(onAnnotationCandidate).not.toHaveBeenCalled();
  });

  it('shows friendly copy when the host rejects a mark', async () => {
    onAnnotationCandidate.mockImplementation(() => {
      throw new Error('composer closed');
    });
    markRegion();
    const id = (frameWindow.postMessage.mock.calls[0]![0] as { id: number }).id;
    message(inspected(id, { image: png }), 'null', frameWindow);
    await tick();
    // `status` is the 12th useState.
    expect(hooks.state[11]).toBe("Couldn't add that mark.");
  });

  it('drops an in-flight mark when the preview handle changes', async () => {
    markRegion();
    const id = (frameWindow.postMessage.mock.calls[0]![0] as { id: number }).id;
    const rebuilt = { ...builtPreview, handle: 'rebuilt' };
    hooks.state[5] = rebuilt;
    hooks.refs[2]!.current = rebuilt;
    liveRender('mark');
    message(inspected(id, { image: png }), 'null', frameWindow);
    await tick();
    expect(onAnnotationCandidate).not.toHaveBeenCalled();
    expect(api.exportPreviewImage).not.toHaveBeenCalled();
  });

  it('keeps the frozen render path for snapshot configurations', async () => {
    const snapshotSeed = { ...seed, snapshot: true };
    api.storyMetadata.mockResolvedValue(metadata);
    api.exportPreviewImage.mockResolvedValue({ ok: true, image: snapshotImage });
    render('select', { seed: snapshotSeed, htmlAnnotations: true });
    await tick();
    render('select', { seed: snapshotSeed, htmlAnnotations: true });
    await tick();
    const tree = render('mark', { seed: snapshotSeed, htmlAnnotations: true });
    await tick();
    expect(findByTestId(tree, 'style-system-live-preview')).toBeUndefined();
    expect(api.buildPreview).not.toHaveBeenCalled();
  });
});
