/// <reference lib="dom" />
// @vitest-environment jsdom
import type { WebPluginSlotProps } from '@agimon-ai/po-core/native';
import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { act, createElement, type ReactNode } from 'react';
import { expect, it, vi } from 'vitest';

type GestureEvent = { nativeEvent: { locationX: number; locationY: number } };
interface HostProps {
  children?: ReactNode;
  accessibilityLabel?: string;
  onValueChange?: (value: string) => void;
  onChangeText?: (value: string) => void;
  onResponderGrant?: (event: GestureEvent) => void;
  onResponderMove?: (event: GestureEvent) => void;
  onResponderRelease?: (event: GestureEvent) => void;
  onResponderTerminate?: () => void;
  onLayout?: (event: { nativeEvent: { layout: { width: number; height: number } } }) => void;
  onPress?: () => void;
  accessibilityRole?: string;
  numberOfLines?: number;
  style?: unknown;
  tone?: string;
  label?: string;
  title?: ReactNode;
}
const calls = vi.hoisted(() => ({
  text: vi.fn<(props: HostProps) => void>(),
  frame: undefined as HostProps | undefined,
  outer: undefined as HostProps | undefined,
  badges: [] as HostProps[],
  spinners: [] as HostProps[],
  tool: undefined as HostProps | undefined,
  feedback: undefined as HostProps | undefined,
  buttons: new Map<string, HostProps>(),
  rows: new Map<unknown, HostProps>(),
}));
vi.mock('react-native', () => ({
  View: (props: HostProps) => {
    if (props.onResponderGrant) calls.frame = props;
    else if (props.onLayout) calls.outer = props;
    return createElement('div', null, props.children);
  },
  Text: (props: HostProps) => {
    calls.text(props);
    return createElement('span', null, props.children);
  },
  Image: () => null,
  Share: {},
}));
// Styles resolve against a theme whose tokens are their own names, so a test can read which colour a style uses.
vi.mock('react-native-unistyles', () => {
  const token = new Proxy({}, { get: (_, key) => String(key) });
  const theme = {
    colors: token,
    spacing: (value: number) => value * 4,
    borderRadius: token,
    fontFamily: token,
    fontSize: token,
    lineHeight: token,
    fontWeight: token,
  };
  return {
    StyleSheet: {
      create: (factory: (value: typeof theme) => unknown) => factory(theme),
      hairlineWidth: 1,
    },
  };
});
vi.mock('@agimon-ai/po-native-components', () => {
  const Host = (props: HostProps) => createElement('div', null, props.children);
  return {
    Badge: (props: HostProps) => {
      calls.badges.push(props);
      return createElement('div', null, props.children);
    },
    Button: (props: HostProps) => {
      if (typeof props.children === 'string') calls.buttons.set(props.children, props);
      if (props.accessibilityLabel) calls.buttons.set(props.accessibilityLabel, props);
      return createElement('div', null, props.children);
    },
    CloseIcon: Host,
    CopyButton: Host,
    DownloadIcon: Host,
    EditIcon: Host,
    fontOf: () => '',
    ImageIcon: Host,
    Input: Host,
    KebabIcon: Host,
    Label: Host,
    ListRow: (props: HostProps) => {
      calls.rows.set(props.title, props);
      return createElement('div', null, props.title);
    },
    SegmentedControl: (props: HostProps) => {
      if (props.accessibilityLabel === 'Mark tool') calls.tool = props;
      return null;
    },
    Sheet: Host,
    SheetBody: Host,
    SheetContent: Host,
    SheetHeader: Host,
    SheetTitle: Host,
    Spinner: (props: HostProps) => {
      calls.spinners.push(props);
      return null;
    },
    Textarea: (props: HostProps) => {
      calls.feedback = props;
      return null;
    },
  };
});
vi.mock('../src/extensions/workspaces/sessions/(frontend)/_lib/previewApi.native', () => ({
  storyMetadata: vi.fn().mockResolvedValue({
    ok: true,
    metadata: {
      appPath: 'app',
      storyPath: 'Story.stories.tsx',
      exports: [{ exportName: 'Playground' }],
    },
  }),
  exportPreviewImage: vi.fn().mockResolvedValue({
    ok: true,
    image: { mimeType: 'image/png', data: '', width: 100, height: 100 },
  }),
  buildPreview: vi.fn(),
  disposePreview: vi.fn(),
}));

import {
  containedImageRect,
  markLabel,
  StoryPreviewPanel,
} from '../src/extensions/workspaces/sessions/(frontend)/_components/StoryPreviewPanel.native';
import {
  buildPreview,
  exportPreviewImage,
  storyMetadata,
} from '../src/extensions/workspaces/sessions/(frontend)/_lib/previewApi.native';

const domClient = 'react-dom/client';
const {
  createRoot,
}: {
  createRoot(container: Element): {
    render(children: ReactNode): void;
    unmount(): void;
  };
} = await import(domClient);

it('reuses committed marks during feedback and draft updates and updates them after a new mark', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const root = createRoot(document.createElement('div'));
  const point = (x: number, y: number): GestureEvent => ({
    nativeEvent: { locationX: x, locationY: y },
  });
  const badgeRenders = () => calls.text.mock.calls.filter(([props]) => typeof props.children === 'number').length;
  try {
    await act(async () =>
      root.render(
        createElement(StoryPreviewPanel, {
          ...slotPropsFixture({ sessionId: 'session' }).props,
          seed: {
            appPath: 'app',
            storyPath: 'Story.stories.tsx',
            snapshot: true,
          },
        }),
      ),
    );
    await act(async () =>
      calls.outer!.onLayout!({
        nativeEvent: { layout: { width: 100, height: 100 } },
      }),
    );
    await act(async () => calls.tool!.onValueChange!('point'));
    await act(async () => calls.frame!.onResponderGrant!(point(0.1, 0.1)));
    await act(async () => calls.frame!.onResponderRelease!(point(0.2, 0.2)));
    expect(badgeRenders()).toBe(1);
    await act(async () => calls.feedback!.onChangeText!('Feedback'));
    expect(badgeRenders()).toBe(1);
    await act(async () => calls.tool!.onValueChange!('draw'));
    await act(async () => calls.frame!.onResponderGrant!(point(0.3, 0.3)));
    await act(async () => calls.frame!.onResponderMove!(point(0.4, 0.4)));
    await act(async () => calls.frame!.onResponderMove!(point(0.5, 0.5)));
    expect(badgeRenders()).toBe(1);
    await act(async () => calls.frame!.onResponderTerminate!());
    expect(badgeRenders()).toBe(1);
    await act(async () => calls.frame!.onResponderGrant!(point(0.3, 0.3)));
    await act(async () => calls.frame!.onResponderMove!(point(0.4, 0.4)));
    await act(async () => calls.frame!.onResponderRelease!(point(0.4, 0.4)));
    // The marks array changes, so both committed badges render again.
    expect(badgeRenders()).toBe(3);
  } finally {
    await act(async () => root.unmount());
  }
});

type Handle = NonNullable<Parameters<NonNullable<StoryPreviewRequest['onInspectReady']>>[0]>;
type StoryPreviewRequest = Parameters<NonNullable<WebPluginSlotProps['renderStoryPreview']>>[0];
const point = (x: number, y: number): GestureEvent => ({
  nativeEvent: { locationX: x, locationY: y },
});

async function renderLive(options: { ready?: boolean; handle?: Handle }) {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  calls.frame = undefined;
  calls.buttons.clear();
  vi.mocked(exportPreviewImage).mockClear();
  vi.mocked(buildPreview).mockResolvedValueOnce({
    ok: true,
    preview: {
      handle: 'preview-1',
      html: '<p>Save</p>',
      storyPath: 'Story.stories.tsx',
      storyExport: 'Playground',
      sourceSha256: 'b'.repeat(64),
    },
  });
  const requests: StoryPreviewRequest[] = [];
  const submitCapture = vi.fn<NonNullable<WebPluginSlotProps['submitCapture']>>().mockResolvedValue(undefined);
  const root = createRoot(document.createElement('div'));
  await act(async () =>
    root.render(
      createElement(StoryPreviewPanel, {
        ...slotPropsFixture({ sessionId: 'session' }).props,
        renderStoryPreview: (request) => {
          requests.push(request);
          return null;
        },
        submitCapture,
        seed: { appPath: 'app', storyPath: 'Story.stories.tsx' },
      }),
    ),
  );
  if (options.ready !== false) await act(async () => requests.at(-1)!.onInspectReady!(options.handle));
  return { root, requests, submitCapture };
}

it('marks the live story, reading its element, text, scroll, and exact frame, and sends them with provenance', async () => {
  const handle = {
    inspect: vi.fn<Handle['inspect']>().mockResolvedValue({
      view: { scrollX: 0, scrollY: 40, width: 200, height: 100 },
      element: { selector: 'main > button.primary', tag: 'button' },
      quote: 'Save',
    }),
    capture: vi.fn<Handle['capture']>().mockResolvedValue({ data: 'bGl2ZQ==', mimeType: 'image/png' }),
  };
  const { root, requests, submitCapture } = await renderLive({ handle });
  try {
    expect(requests.at(-1)!.html).not.toContain('__poInspect');
    await act(async () => calls.tool!.onValueChange!('region'));
    // The live WebView stays mounted: no frozen render is requested for marking.
    expect(exportPreviewImage).not.toHaveBeenCalled();
    await act(async () =>
      calls.frame!.onLayout!({
        nativeEvent: { layout: { width: 200, height: 100 } },
      }),
    );
    await act(async () => calls.frame!.onResponderGrant!(point(20, 10)));
    await act(async () => calls.frame!.onResponderMove!(point(120, 60)));
    await act(async () => calls.frame!.onResponderRelease!(point(120, 60)));
    expect(handle.inspect).toHaveBeenCalledWith({ x: 20, y: 10, width: 100, height: 50 }, expect.any(AbortSignal));
    expect(handle.capture).toHaveBeenCalledTimes(1);
    // The person's mark chip is rose and names the element by tag and quoted text.
    expect(calls.badges.at(-1)).toMatchObject({
      tone: 'magenta',
      children: '1 Region <button> “Save”',
    });
    expect(calls.badges.some((badge) => badge.tone === 'yellow')).toBe(false);
    await act(async () => calls.feedback!.onChangeText!('Make it bigger'));
    await act(async () => calls.buttons.get('Send to Po')!.onPress!());
    expect(exportPreviewImage).not.toHaveBeenCalled();
    expect(submitCapture).toHaveBeenCalledTimes(1);
    const capture = submitCapture.mock.calls[0]![0];
    expect(capture).toMatchObject({ data: 'bGl2ZQ==', mimeType: 'image/png' });
    expect(capture.context.content.split('\n')).toEqual([
      'Edit the underlying story or component source, never the generated preview HTML.',
      'Project: app',
      'Story: Story.stories.tsx#Playground',
      `Story source sha256: ${'b'.repeat(64)}`,
      'Live frame captured from the running story preview at mark time.',
      'Mark 1: region x=0.100, y=0.100, width=0.500, height=0.500',
      '  Element: main > button.primary (button)',
      '  Text: "Save"',
      '  Scroll: x=0, y=40',
      'Attached image: frame of mark 1',
      'Feedback: Make it bigger',
      'After editing, rebuild this preview before treating it as visually verified.',
    ]);
  } finally {
    await act(async () => root.unmount());
  }
});

it('fences a live mark that is still reading when the panel unmounts', async () => {
  let resolve: (value: Awaited<ReturnType<Handle['inspect']>>) => void = () => undefined;
  const handle = {
    inspect: vi.fn<Handle['inspect']>(() => new Promise((done) => (resolve = done))),
    capture: vi.fn<Handle['capture']>().mockResolvedValue({ data: 'bGl2ZQ==', mimeType: 'image/png' }),
  };
  const { root } = await renderLive({ handle });
  await act(async () => calls.tool!.onValueChange!('point'));
  await act(async () => calls.frame!.onResponderGrant!(point(10, 10)));
  await act(async () => calls.frame!.onResponderRelease!(point(10, 10)));
  const signal = handle.inspect.mock.calls[0]![1]!;
  expect(signal.aborted).toBe(false);
  await act(async () => root.unmount());
  expect(signal.aborted).toBe(true);
  const badges = calls.text.mock.calls.length;
  await act(async () => resolve({ view: { scrollX: 0, scrollY: 0, width: 1, height: 1 } }));
  expect(handle.capture).not.toHaveBeenCalled();
  expect(calls.text.mock.calls.length).toBe(badges);
});

it('falls back to a frozen render when the host never offers a live inspect handle', async () => {
  const { root, requests } = await renderLive({ ready: false });
  try {
    expect(requests.at(-1)!.onInspectReady).toBeTypeOf('function');
    await act(async () => calls.tool!.onValueChange!('point'));
    expect(exportPreviewImage).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
  }
});

it('fits a contained image inside its frame, centred on the spare axis', () => {
  expect(containedImageRect({ width: 400, height: 400 }, { width: 200, height: 100 })).toEqual({
    left: 0,
    top: 100,
    width: 400,
    height: 200,
  });
  expect(containedImageRect({ width: 400, height: 360 }, { width: 100, height: 200 })).toEqual({
    left: 110,
    top: 0,
    width: 180,
    height: 360,
  });
  expect(containedImageRect({ width: 0, height: 360 }, { width: 100, height: 200 })).toEqual({
    left: 0,
    top: 0,
    width: 0,
    height: 0,
  });
});

it('labels live marks by tag and quote, and falls back to the selector tail without a quote', () => {
  const element = { selector: 'main > form > button.primary', tag: 'button' };
  expect(markLabel({ ordinal: 2, kind: 'Point' })).toBe('2 Point');
  expect(markLabel({ ordinal: 2, kind: 'Point', element, quote: 'Save' })).toBe('2 Point <button> “Save”');
  expect(markLabel({ ordinal: 2, kind: 'Point', element })).toBe('2 Point <button> button.primary');
  expect(markLabel({ ordinal: 1, kind: 'Region', element, quote: 'x'.repeat(40) })).toBe(
    `1 Region <button> “${'x'.repeat(23)}…”`,
  );
});

it('binds snapshot marking to the contained image, so marks map to image coordinates, not the frame', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  calls.frame = undefined;
  calls.outer = undefined;
  vi.mocked(exportPreviewImage).mockResolvedValueOnce({
    ok: true,
    image: {
      mimeType: 'image/png',
      data: 'aW1n',
      width: 200,
      height: 100,
      captureId: 'capture',
      storyPath: 'Story.stories.tsx',
      storyExport: 'Playground',
      sourceSha256: 'c'.repeat(64),
    },
  } as Awaited<ReturnType<typeof exportPreviewImage>>);
  const submitCapture = vi.fn<NonNullable<WebPluginSlotProps['submitCapture']>>().mockResolvedValue(undefined);
  const root = createRoot(document.createElement('div'));
  try {
    await act(async () =>
      root.render(
        createElement(StoryPreviewPanel, {
          ...slotPropsFixture({ sessionId: 'session' }).props,
          submitCapture,
          seed: {
            appPath: 'app',
            storyPath: 'Story.stories.tsx',
            snapshot: true,
          },
        }),
      ),
    );
    // No responder exists until the frame is measured: touches never land on the letterbox.
    expect(calls.frame).toBeUndefined();
    await act(async () =>
      calls.outer!.onLayout!({
        nativeEvent: { layout: { width: 400, height: 400 } },
      }),
    );
    expect(calls.frame!.style).toContainEqual({
      left: 0,
      top: 100,
      width: 400,
      height: 200,
    });
    await act(async () => calls.tool!.onValueChange!('point'));
    // The responder's own layout is the contained image, 400 by 200, not the 400 by 400 frame.
    await act(async () =>
      calls.frame!.onLayout!({
        nativeEvent: { layout: { width: 400, height: 200 } },
      }),
    );
    await act(async () => calls.frame!.onResponderGrant!(point(100, 150)));
    await act(async () => calls.frame!.onResponderRelease!(point(100, 150)));
    await act(async () => calls.feedback!.onChangeText!('Here'));
    await act(async () => calls.buttons.get('Send to Po')!.onPress!());
    expect(submitCapture.mock.calls[0]![0].context.content).toContain('Mark 1: point at x=0.250, y=0.750');
  } finally {
    await act(async () => root.unmount());
  }
});

it('keeps one live frame per mark and sends the latest remaining one, naming it', async () => {
  let frames = 0;
  const handle = {
    inspect: vi.fn<Handle['inspect']>().mockResolvedValue({
      view: { scrollX: 0, scrollY: 0, width: 200, height: 100 },
    }),
    capture: vi.fn<Handle['capture']>(async () => ({
      data: `frame-${++frames}`,
      mimeType: 'image/png' as const,
    })),
  };
  const { root, submitCapture } = await renderLive({ handle });
  try {
    await act(async () => calls.tool!.onValueChange!('point'));
    await act(async () =>
      calls.frame!.onLayout!({
        nativeEvent: { layout: { width: 200, height: 100 } },
      }),
    );
    for (const x of [20, 60]) {
      await act(async () => calls.frame!.onResponderGrant!(point(x, 10)));
      await act(async () => calls.frame!.onResponderRelease!(point(x, 10)));
    }
    expect(handle.capture).toHaveBeenCalledTimes(2);
    await act(async () => calls.buttons.get('Remove mark 2')!.onPress!());
    await act(async () => calls.feedback!.onChangeText!('Fix it'));
    await act(async () => calls.buttons.get('Send to Po')!.onPress!());
    expect(submitCapture).toHaveBeenCalledTimes(1);
    const capture = submitCapture.mock.calls[0]![0];
    expect(capture.data).toBe('frame-1');
    expect(capture.context.content).toContain('Mark 1: point at x=0.100, y=0.100');
    expect(capture.context.content).not.toContain('Mark 2');
    expect(capture.context.content).toContain('Attached image: frame of mark 1');
  } finally {
    await act(async () => root.unmount());
  }
});

it('shows a spinner while building, then a friendly red failure with details that rebuilds on Try again', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  calls.buttons.clear();
  calls.spinners = [];
  calls.text.mockClear();
  let fail: (reason: Error) => void = () => undefined;
  vi.mocked(storyMetadata).mockImplementationOnce(() => new Promise((_, reject) => (fail = reject)));
  const root = createRoot(document.createElement('div'));
  const alerts = () =>
    calls.text.mock.calls.map(([props]) => props).filter((props) => props.accessibilityRole === 'alert');
  try {
    await act(async () =>
      root.render(
        createElement(StoryPreviewPanel, {
          ...slotPropsFixture({ sessionId: 'session' }).props,
          seed: {
            appPath: 'app',
            storyPath: 'Story.stories.tsx',
            snapshot: true,
          },
        }),
      ),
    );
    expect(calls.spinners.at(-1)).toMatchObject({
      label: 'Loading story metadata…',
    });
    expect(alerts()).toEqual([]);
    calls.spinners = [];
    await act(async () => fail(new Error('Build exploded')));
    expect(calls.spinners).toEqual([]);
    const alert = alerts().at(-1)!;
    expect(alert.children).toBe("Couldn't read this story.");
    expect(alert.style).toContainEqual({ color: 'red' });
    // The raw error stays behind Show details until asked for.
    const shown = () => calls.text.mock.calls.map(([props]) => props.children);
    expect(shown()).not.toContain('Build exploded');
    await act(async () => calls.buttons.get('Show details')!.onPress!());
    expect(shown()).toContain('Build exploded');
    const builds = vi.mocked(storyMetadata).mock.calls.length;
    const retry = calls.buttons.get('Try again')!;
    calls.buttons.clear();
    calls.text.mockClear();
    await act(async () => retry.onPress!());
    expect(vi.mocked(storyMetadata).mock.calls.length).toBe(builds + 1);
    const status = calls.text.mock.calls.map(([props]) => props).findLast((props) => props.numberOfLines === 2)!;
    expect(status).toMatchObject({
      children: 'Built from saved source',
      accessibilityRole: undefined,
    });
    expect(status.style).not.toContainEqual({ color: 'red' });
    // A built preview offers Refresh again, not Try again.
    expect(calls.buttons.has('Refresh')).toBe(true);
  } finally {
    await act(async () => root.unmount());
  }
});

it('leaves marking to a host footer and asks to save in rose, not yellow', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const chrome = { header: null, theme: '', moreActions: [], footer: createElement('span', null, 'Author footer') };
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    calls.tool = undefined;
    calls.buttons.clear();
    const seed = { appPath: 'app', storyPath: 'Story.stories.tsx', snapshot: true };
    const props = slotPropsFixture({ sessionId: 'session' }).props;
    await act(async () => root.render(createElement(StoryPreviewPanel, { ...props, seed, chrome })));
    // Built and ready, yet the tab offers no mark tools or composer of its own.
    expect(calls.buttons.has('Refresh')).toBe(true);
    expect(calls.tool).toBeUndefined();
    expect(calls.buttons.has('Send to Po')).toBe(false);
    // More (Scan again, Copy story path) moves beside Refresh instead of vanishing with the composer.
    expect(calls.buttons.has('More preview actions')).toBe(true);
    expect(container.textContent).toContain('Author footer');
    calls.text.mockClear();
    const source = { path: 'Story.stories.tsx', hasUnsavedChanges: true };
    await act(async () =>
      root.render(createElement(StoryPreviewPanel, { ...props, seed: { ...seed, source }, chrome })),
    );
    const status = calls.text.mock.calls.map(([entry]) => entry).findLast((entry) => entry.numberOfLines === 2)!;
    expect(status.children).toBe('Save changes to preview');
    expect(status.style).toContainEqual({ color: 'magenta' });
  } finally {
    await act(async () => root.unmount());
  }
});

it('attaches what the person sees from More, and keeps More reachable after a failed build', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const props = slotPropsFixture({ sessionId: 'session' }).props;
  const attachComposerCapture = vi.fn();
  const chrome = { header: null, theme: '', moreActions: [], footer: createElement('span', null, 'Author footer') };
  const built = createRoot(document.createElement('div'));
  const failed = createRoot(document.createElement('div'));
  try {
    calls.buttons.clear();
    calls.rows.clear();
    const seed = { appPath: 'app', storyPath: 'Story.stories.tsx', snapshot: true };
    await act(async () =>
      built.render(createElement(StoryPreviewPanel, { ...props, attachComposerCapture, seed, chrome })),
    );
    await act(async () => calls.buttons.get('More preview actions')!.onPress!());
    await act(async () => calls.rows.get('Attach image to composer')!.onPress!());
    expect(attachComposerCapture).toHaveBeenCalledWith(
      expect.objectContaining({
        mimeType: 'image/png',
        context: expect.objectContaining({ kind: 'author-capture', source: 'style-system' }),
      }),
    );
    // A failed build has no composer or Author footer to hold More, so it sits beside Try again.
    calls.buttons.clear();
    vi.mocked(storyMetadata).mockRejectedValueOnce(new Error('Build exploded'));
    await act(async () =>
      failed.render(createElement(StoryPreviewPanel, { ...props, seed, chrome: { ...chrome, footer: undefined } })),
    );
    expect(calls.buttons.has('Try again')).toBe(true);
    expect(calls.buttons.has('More preview actions')).toBe(true);
  } finally {
    await act(async () => built.unmount());
    await act(async () => failed.unmount());
  }
});
