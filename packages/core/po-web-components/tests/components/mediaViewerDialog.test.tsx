import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { MediaViewerDialog, PanZoom } from '../../src/components/MediaViewerDialog';
import type { MarkdownMedia } from '../../src/lib/markdownMedia';

// PanZoom is called as a function so its handlers can be driven without a DOM.
const hooks = vi.hoisted(() => ({ states: [] as unknown[], refs: [] as { current: unknown }[], state: 0, ref: 0 }));
vi.mock('react', async (original) => {
  const react = await original<typeof import('react')>();
  return {
    ...react,
    useState: (initial: unknown) => {
      const index = hooks.state++;
      if (!(index in hooks.states)) hooks.states[index] = initial;
      return [
        hooks.states[index],
        (next: unknown) => {
          hooks.states[index] =
            typeof next === 'function' ? (next as (value: unknown) => unknown)(hooks.states[index]) : next;
        },
      ];
    },
    useRef: (initial: unknown) => (hooks.refs[hooks.ref++] ??= { current: initial }),
    // useT reads the i18n store; without a catalog it returns the English fallback.
    useSyncExternalStore: (_subscribe: unknown, read: () => unknown) => read(),
    useCallback: (callback: unknown) => callback,
  };
});

type Props = Record<string, unknown> & { children?: ReactNode };

function find(node: ReactNode, match: (props: Props) => boolean): ReactElement<Props> {
  const stack: ReactNode[] = [node];
  while (stack.length > 0) {
    const current = stack.pop();
    if (Array.isArray(current)) stack.push(...(current as ReactNode[]));
    else if (isValidElement<Props>(current)) {
      if (match(current.props)) return current;
      stack.push(current.props.children);
    }
  }
  throw new Error('element not found');
}

function text(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(text).join('');
  return isValidElement<Props>(node) ? text(node.props.children) : '';
}

const media: MarkdownMedia = { kind: 'image', title: 'Chart', url: 'blob:chart', sourcePath: 'charts/c01.png' };

const render = () => {
  hooks.state = 0;
  hooks.ref = 0;
  return PanZoom({ media });
};
const canvas = () => find(render(), (props) => props['data-testid'] === 'media-viewer-canvas');
const call = (element: ReactElement<Props>, name: string, event: unknown) =>
  (element.props[name] as (event: unknown) => void)(event);
const view = () => hooks.states[0] as { zoom: number; x: number; y: number };

beforeEach(() => {
  hooks.states = [];
  hooks.refs = [];
});

describe('PanZoom', () => {
  it('starts fitted and names the source', () => {
    const tree = render();
    expect(view()).toEqual({ zoom: 1, x: 0, y: 0 });
    expect(text(tree)).toContain('100%');
    expect(text(tree)).toContain('charts/c01.png');
  });

  it('zooms around the pointer and keeps the point under it fixed', () => {
    render();
    hooks.refs[0]!.current = { getBoundingClientRect: () => ({ left: 0, top: 0, width: 200, height: 100 }) };
    call(canvas(), 'onWheel', { deltaY: -1, clientX: 150, clientY: 50 });
    expect(view().zoom).toBeCloseTo(1.15);
    // 50px right of centre stays put: x = 50 - 50 * 1.15.
    expect(view().x).toBeCloseTo(-7.5);
    call(canvas(), 'onWheel', { deltaY: 1, clientX: 150, clientY: 50 });
    expect(view().zoom).toBeCloseTo(1);
  });

  it('pans with a primary drag only, and stops when released', () => {
    const setPointerCapture = vi.fn();
    call(canvas(), 'onPointerDown', { button: 2, clientX: 0, clientY: 0 });
    call(canvas(), 'onPointerMove', { clientX: 30, clientY: 30 });
    expect(view()).toMatchObject({ x: 0, y: 0 });
    call(canvas(), 'onPointerDown', {
      button: 0,
      clientX: 0,
      clientY: 0,
      pointerId: 1,
      currentTarget: { setPointerCapture },
    });
    call(canvas(), 'onPointerMove', { clientX: 10, clientY: 5 });
    expect(view()).toMatchObject({ x: 10, y: 5 });
    expect(setPointerCapture).toHaveBeenCalledWith(1);
    call(canvas(), 'onPointerUp', {});
    call(canvas(), 'onPointerMove', { clientX: 99, clientY: 99 });
    expect(view()).toMatchObject({ x: 10, y: 5 });
    call(canvas(), 'onPointerDown', {
      button: 0,
      clientX: 0,
      clientY: 0,
      pointerId: 2,
      currentTarget: { setPointerCapture },
    });
    call(canvas(), 'onPointerCancel', {});
    call(canvas(), 'onPointerMove', { clientX: 99, clientY: 99 });
    expect(view()).toMatchObject({ x: 10, y: 5 });
  });

  it('answers plus, minus and 0 from the keyboard and leaves other keys alone', () => {
    const key = (name: string) => {
      const preventDefault = vi.fn();
      call(canvas(), 'onKeyDown', { key: name, preventDefault });
      return preventDefault;
    };
    expect(key('+')).toHaveBeenCalled();
    expect(view().zoom).toBeCloseTo(1.5);
    key('=');
    expect(view().zoom).toBeCloseTo(2.25);
    key('-');
    expect(view().zoom).toBeCloseTo(1.5);
    key('0');
    expect(view()).toEqual({ zoom: 1, x: 0, y: 0 });
    expect(key('a')).not.toHaveBeenCalled();
  });

  it('clamps footer zoom and fits again', () => {
    const button = (label: string) =>
      find(render(), (props) => props['aria-label'] === label || props.children === label);
    for (let step = 0; step < 10; step += 1) call(button('Zoom in'), 'onClick', {});
    expect(view().zoom).toBe(8);
    for (let step = 0; step < 20; step += 1) call(button('Zoom out'), 'onClick', {});
    expect(view().zoom).toBe(0.25);
    call(button('Fit'), 'onClick', {});
    expect(view().zoom).toBe(1);
    const image = find(render(), (props) => props.src === 'blob:chart');
    expect((image.props.style as { transform: string }).transform).toContain('scale(1)');
  });
});

describe('MediaViewerDialog', () => {
  it('is closed without media and reports a dismissal once', () => {
    const onClose = vi.fn();
    const closed = MediaViewerDialog({ media: undefined, onClose }) as ReactElement<Props>;
    expect(closed.props.open).toBe(false);
    expect(closed.props.children).toBeNull();
    const open = MediaViewerDialog({ media, onClose, review: <p>review</p> }) as ReactElement<Props>;
    expect(open.props.open).toBe(true);
    // The review action sits in the viewer's footer; the body stays pan and zoom.
    const viewer = find(open, (props) => props.media !== undefined);
    expect(viewer.type).toBe(PanZoom);
    expect(text(viewer.props.action as ReactNode)).toBe('review');
    call(open, 'onOpenChange', true);
    expect(onClose).not.toHaveBeenCalled();
    call(open, 'onOpenChange', false);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('is pan and zoom when no review action is installed', () => {
    const open = MediaViewerDialog({ media: { ...media, kind: 'mermaid' }, onClose: () => {} });
    expect(find(open, (props) => props.media !== undefined).type).toBe(PanZoom);
    expect(text(open)).toContain('Mermaid diagram');
  });
});
