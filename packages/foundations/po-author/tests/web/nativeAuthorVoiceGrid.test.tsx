// @vitest-environment jsdom
import {
  act,
  createElement,
  isValidElement,
  useImperativeHandle,
  type ComponentProps,
  type ReactNode,
  type Ref,
} from 'react';
import { createRoot } from 'react-dom/client';
import type { ScrollViewProps, ViewProps } from 'react-native';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const native = vi.hoisted(() => ({
  frame: [30, 100, 320, 480],
  bounds: new Map<string, number[]>(),
  deferred: false,
  pending: [] as (() => void)[],
  layout: undefined as (() => void) | undefined,
  reader: undefined as ScrollViewProps | undefined,
}));
vi.mock('react-native', () => {
  type Measure = { measureInWindow: (callback: (...bounds: number[]) => void) => void };
  const node = ({
    children,
    ref,
    onLayout,
    selectable,
    collapsable,
  }: {
    children?: ReactNode;
    ref?: Ref<Measure>;
    onLayout?: ViewProps['onLayout'];
    selectable?: boolean;
    collapsable?: boolean;
  }) => {
    const isFrame = collapsable === false && !Array.isArray(children);
    // The actual grid frame has an overlay sibling. Fragment cards have two Text children.
    const cardText =
      Array.isArray(children) && isValidElement<{ children?: ReactNode }>(children[1])
        ? children[1].props.children
        : undefined;
    const text = typeof children === 'string' ? children : typeof cardText === 'string' ? cardText : '';
    useImperativeHandle(
      ref,
      () => ({
        measureInWindow: (callback) => {
          const bounds = native.bounds.get(text) ?? (selectable ? [46, 116, 200, 24] : native.frame);
          const run = () => callback(...bounds);
          if (native.deferred) native.pending.push(run);
          else run();
        },
      }),
      [text, selectable],
    );
    if (collapsable === false && !selectable && onLayout)
      native.layout = () => onLayout({} as Parameters<NonNullable<ViewProps['onLayout']>>[0]);
    return createElement('div', { 'data-frame': isFrame || undefined }, children);
  };
  return {
    View: node,
    Text: node,
    Pressable: node,
    Image: () => createElement('img', { alt: 'document' }),
    ScrollView: (props: ScrollViewProps) => {
      native.reader = props;
      return createElement('div', null, props.children);
    },
    useWindowDimensions: () => ({ width: 402, height: 852 }),
  };
});
vi.mock('react-native-unistyles', () => ({ StyleSheet: { create: () => ({}) } }));
vi.mock('@agimon-ai/po-native-components', () => ({ fontOf: (font: string) => font }));

import { AuthorVoiceGrid } from '../../src/extensions/workspaces/sessions/(frontend)/_components/AuthorVoiceGrid.native';

type Props = ComponentProps<typeof AuthorVoiceGrid>;
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const change = vi.fn<NonNullable<Props['onGridLayoutChange']>>();
const textBody: Props['body'] = { kind: 'text', text: 'A😀\n\nlast line' };
async function render(props: Partial<Props> = {}) {
  await act(async () =>
    root.render(createElement(AuthorVoiceGrid, { body: textBody, onGridLayoutChange: change, ...props })),
  );
}
function layouts() {
  return change.mock.calls.flatMap(([layout]) => (layout ? [layout] : []));
}
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  native.frame = [30, 100, 320, 480];
  native.bounds.clear();
  native.bounds.set('A😀', [46, 116, 200, 72]);
  native.bounds.set('last line', [46, 220, 200, 24]);
  native.deferred = false;
  native.pending = [];
  change.mockClear();
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

it('measures whole canonical source lines with exact UTF-16 ranges, not wrapped-line guesses', async () => {
  await render();
  expect(layouts().at(-1)).toEqual({
    viewport: { width: 320, height: 480 },
    targets: [
      { bounds: { x: 16, y: 16, width: 200, height: 72 }, textRange: { startOffset: 0, endOffset: 3 } },
      { bounds: { x: 16, y: 120, width: 200, height: 24 }, textRange: { startOffset: 5, endOffset: 14 } },
    ],
  });
  expect(host.textContent).toContain('ABCDEFGH12345678');
});
it('invalidates synchronously on scroll and restores only after fresh measurement', async () => {
  await render();
  act(() => native.reader?.onScroll?.({} as Parameters<NonNullable<ScrollViewProps['onScroll']>>[0]));
  expect(change.mock.lastCall).toEqual([undefined]);
  native.bounds.set('A😀', [46, 90, 200, 72]);
  await act(async () =>
    native.reader?.onScrollEndDrag?.({} as Parameters<NonNullable<ScrollViewProps['onScrollEndDrag']>>[0]),
  );
  expect(layouts().at(-1)?.targets).toHaveLength(1);
  expect(layouts().at(-1)?.targets[0]?.textRange).toEqual({ startOffset: 5, endOffset: 14 });
});
it.each([
  [-1, 100, 320, 480],
  [30, 400, 320, 480],
  [30, 100, 0, 480],
  [30, 100, NaN, 480],
])('rejects clipped or invalid measured window frames %j', async (...frame) => {
  native.frame = frame;
  await render();
  expect(layouts()).toEqual([]);
});
it('rejects a surface clipped by its real ancestor scroll frame', async () => {
  await render({ clippingRef: { current: { measureInWindow: (callback) => callback(30, 120, 320, 460) } } });
  expect(layouts()).toEqual([]);
});
it('does not publish overlapping targets or blank source lines', async () => {
  native.bounds.set('last line', [46, 116, 200, 24]);
  await render();
  expect(layouts()).toEqual([]);
  await render({ body: { kind: 'text', text: '\n  \n' } });
  expect(layouts()).toEqual([]);
});
it('rejects pending measurements after source replacement and unmount', async () => {
  native.deferred = true;
  await render();
  await render({ body: { kind: 'text', text: 'replacement' } });
  const old = native.pending.splice(0);
  await act(async () => root.render(null));
  await act(async () => old.forEach((run) => run()));
  expect(layouts()).toEqual([]);
});
it('uses fitted image viewport transforms and requires intrinsic dimensions', async () => {
  const viewport = { width: 320, height: 480, zoom: 2, originX: -90, originY: -40 };
  const body: Props['body'] = {
    kind: 'image',
    uri: 'image.png',
    aspectRatio: 2 / 3,
    naturalWidth: 1600,
    naturalHeight: 2400,
  };
  await render({ body, viewport });
  expect(layouts().at(-1)).toEqual({ viewport, targets: [] });
  change.mockClear();
  await render({ body: { ...body, naturalWidth: undefined }, viewport });
  expect(layouts()).toEqual([]);
  await render({ body, viewport: { ...viewport, width: 1600, height: 2400 } });
  expect(layouts()).toEqual([]);
});
it('keeps axes outside the document capture boundary', async () => {
  let captured: ReactNode;
  await render({
    renderContent: (children) => {
      captured = children;
      return createElement('section', { 'data-capture': true }, children);
    },
  });
  expect(captured).toBeDefined();
  expect(host.querySelector('section')?.textContent).toBe('A😀 last line');
  expect(host.querySelector('section')?.textContent).not.toContain('ABCDEFGH');
});
it('uses actual unique fragment IDs and excludes blank or missing-location fragments', async () => {
  native.bounds.set('Quarter', [46, 116, 288, 60]);
  native.bounds.set('12400', [46, 190, 288, 60]);
  await render({
    body: {
      kind: 'structured',
      format: 'csv',
      fragments: [
        { id: 'header-real-id', kind: 'cell', location: '0,0', text: 'Quarter' },
        { id: 'amount-real-id', kind: 'cell', location: '1,1', text: '12400' },
        { id: 'blank', kind: 'cell', location: '2,0', text: ' ' },
        { id: 'missing-location', kind: 'cell', location: '', text: 'Unavailable' },
      ],
    },
  });
  expect(layouts().at(-1)?.targets).toEqual([
    { fragmentId: 'header-real-id', bounds: { x: 16, y: 16, width: 288, height: 60 } },
    { fragmentId: 'amount-real-id', bounds: { x: 16, y: 90, width: 288, height: 60 } },
  ]);
});
it('rejects older in-flight measurements when current source geometry is verified', async () => {
  native.deferred = true;
  await render();
  const old = native.pending.splice(0);
  await render({ body: { kind: 'text', text: 'replacement' } });
  await act(async () => native.pending.splice(0).forEach((run) => run()));
  expect(layouts().at(-1)?.targets[0]?.textRange).toEqual({ startOffset: 0, endOffset: 11 });
  const calls = change.mock.calls.length;
  await act(async () => old.forEach((run) => run()));
  expect(change).toHaveBeenCalledTimes(calls);
});
it('ignores queued layout events from a replaced source and never restores during scrolling', async () => {
  await render();
  const oldLayout = native.layout;
  await render({ body: { kind: 'text', text: 'replacement' } });
  const count = change.mock.calls.length;
  await act(async () => oldLayout?.());
  expect(change).toHaveBeenCalledTimes(count);
  act(() => native.reader?.onScroll?.({} as Parameters<NonNullable<ScrollViewProps['onScroll']>>[0]));
  await act(async () => native.layout?.());
  expect(change.mock.lastCall).toEqual([undefined]);
});
