// @vitest-environment jsdom
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AuthorTextView } from '../../src/extensions/workspaces/sessions/(frontend)/_components/AuthorTextView';
import {
  authorMarkdownFormat,
  rebaseTextRange,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/authorMarkdownText';
import type { AuthorAnnotationCandidate } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/authorViewportTypes';
import * as workspace from '../../src/extensions/workspaces/sessions/(frontend)/_lib/authorWorkspaceStore';

const hooks = vi.hoisted(() => ({
  refs: [] as unknown[],
  states: [] as unknown[],
  setters: [] as ReturnType<typeof vi.fn>[],
  effects: [] as (() => void | (() => void))[],
}));
vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  useSyncExternalStore: (_subscribe: unknown, snapshot: () => unknown) => snapshot(),
  useState: (initial: unknown) => {
    const setter = vi.fn();
    hooks.setters.push(setter);
    return [hooks.states.length ? hooks.states.shift() : initial, setter];
  },
  useRef: (current: unknown) => ({ current: hooks.refs.length ? hooks.refs.shift() : current }),
  useCallback: <T>(callback: T) => callback,
  useEffect: (effect: () => void | (() => void)) => hooks.effects.push(effect),
}));

type Handler = (event?: unknown) => void;
type Props = { children?: ReactNode; 'data-testid'?: string; onPointerUp?: Handler };
function nodes(node: ReactNode): ReactElement<Props>[] {
  if (Array.isArray(node)) return node.flatMap(nodes);
  if (!isValidElement<Props>(node)) return [];
  return [node, ...nodes(node.props.children)];
}

const SOURCE = '# Plan\n\nHello **world**.';
const bounds = { left: 0, top: 0, width: 800, height: 400 };
const started = { pointerId: 1, x: 0, y: 0, left: 0, top: 0, width: 0, height: 0 };

function page(html = '<h1>Plan</h1><p>Hello <strong>world</strong>.</p><button>Copy</button>') {
  const article = window.document.createElement('article');
  article.innerHTML = html;
  window.document.body.replaceChildren(article);
  return article;
}

function render(
  activeTool: 'select' | 'mark' | 'comment',
  article: HTMLElement | null,
  box?: typeof started,
  options: { preview?: boolean; editor?: unknown; candidate?: AuthorAnnotationCandidate; content?: string } = {},
) {
  const document = workspace.putAuthorDocument('s', {
    path: 'doc.md',
    kind: 'markdown',
    content: options.content ?? SOURCE,
  });
  hooks.refs = [{ getBoundingClientRect: () => bounds }, options.editor ?? null, article];
  hooks.states = [box, undefined];
  hooks.effects = [];
  const tree = nodes(
    AuthorTextView({
      sessionId: 's',
      document,
      preview: options.preview ?? true,
      activeTool,
      displayedRegions: [],
      candidate: options.candidate,
    }),
  );
  const handler = (testId: string) => tree.find((node) => node.props['data-testid'] === testId)?.props.onPointerUp;
  return {
    tree,
    article: tree.find((node) => node.type === 'article')?.props.onPointerUp,
    overlay: handler('author-text-overlay'),
  };
}

const pointer = (clientX: number, clientY: number) => ({
  pointerId: 1,
  clientX,
  clientY,
  currentTarget: { getBoundingClientRect: () => bounds },
});
const candidate = () => workspace.authorDocumentAnnotations('s', 'doc.md').candidate;

beforeEach(() => {
  window.DOMRect ??= class {
    constructor(
      public left: number,
      public top: number,
      public width: number,
      public height: number,
    ) {}
    get right() {
      return this.left + this.width;
    }
    get bottom() {
      return this.top + this.height;
    }
  } as unknown as typeof DOMRect;
});
afterEach(() => {
  hooks.setters = [];
  workspace.authorWorkspace.reset();
  vi.restoreAllMocks();
});

describe('marking the Markdown reading view', () => {
  it('turns selected rendered text into a source text range', () => {
    const article = page();
    const range = window.document.createRange();
    range.selectNodeContents(article.querySelector('strong')!);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    render('select', article).article!();
    expect(candidate()).toMatchObject({
      mode: 'region',
      quote: 'world',
      anchor: { kind: 'text-range', startOffset: 16, endOffset: 21, startLine: 3, endLine: 3 },
    });
  });

  it('comments on the clicked paragraph and ignores clicks outside the text', () => {
    const article = page();
    const paragraph = article.querySelector('p')!;
    window.document.elementsFromPoint = vi.fn(() => [paragraph]);
    const view = render('comment', article, started);
    expect(view.overlay).toBeDefined();
    view.overlay!(pointer(10, 10));
    expect(candidate()).toMatchObject({ mode: 'point', quote: 'Hello **world**.' });
    workspace.setAuthorRegionCandidate('s', 'doc.md', undefined);
    window.document.elementsFromPoint = vi.fn(() => []);
    render('comment', article, started).overlay!(pointer(10, 10));
    expect(candidate()).toBeUndefined();
  });

  it('marks the text a dragged region covers, skipping controls', () => {
    const article = page();
    Range.prototype.getClientRects = vi.fn(
      () => [{ left: 0, right: 50, top: 0, bottom: 20 }] as unknown as DOMRectList,
    );
    render('mark', article, started).overlay!(pointer(100, 100));
    expect(candidate()).toMatchObject({ mode: 'region', quote: 'Plan\n\nHello **world**.' });
  });

  it('explains a region with no text or no source', () => {
    const article = page();
    Range.prototype.getClientRects = vi.fn(() => [] as unknown as DOMRectList);
    render('mark', article, started).overlay!(pointer(100, 100));
    expect(hooks.setters[1]).toHaveBeenCalledWith('Drag over some text to mark it.');
    hooks.setters = [];
    const generated = page('<p>Not in the file</p>');
    window.document.elementsFromPoint = vi.fn(() => [generated.querySelector('p')!]);
    render('comment', generated, started).overlay!(pointer(10, 10));
    expect(hooks.setters[1]).toHaveBeenCalledWith(expect.stringContaining('no source text'));
    expect(candidate()).toBeUndefined();
  });

  it('highlights saved notes and the passage being marked, with their numbers', () => {
    const article = page();
    Range.prototype.getClientRects = vi.fn(() => [{ left: 5, top: 9 }] as unknown as DOMRectList);
    const range = (from: number, to: number) =>
      ({ kind: 'text-range', startOffset: from, endOffset: to, startLine: 1, endLine: 1 }) as const;
    render('select', article, undefined, {
      candidate: {
        documentPath: 'doc.md',
        revision: 0,
        anchor: range(16, 21),
        viewport: { width: 1, height: 1 },
        createdAt: 1,
      },
    });
    hooks.effects.forEach((effect) => effect());
    expect(hooks.setters[2]).toHaveBeenCalledWith([expect.objectContaining({ label: '•' })]);
  });
});

describe('marking the source editor', () => {
  const editor = (from: number, to: number) => ({
    setMarkedRanges: vi.fn(),
    resolveViewportRegion: vi.fn(() => ({ from, to, text: '', startLine: 1, endLine: 1 })),
  });

  it('marks the dragged stretch with Region and the clicked line with Comment', () => {
    render('mark', null, started, { preview: false, editor: editor(2, 6) }).overlay!(pointer(100, 20));
    expect(candidate()).toMatchObject({ mode: 'region', quote: 'Plan' });
    render('comment', null, started, { preview: false, editor: editor(12, 12) }).overlay!(pointer(5, 5));
    expect(candidate()).toMatchObject({ mode: 'point', quote: 'Hello **world**.', anchor: { startLine: 3 } });
  });

  it('explains a click on a blank line or a drag over nothing', () => {
    render('comment', null, started, { preview: false, editor: editor(7, 7) }).overlay!(pointer(5, 5));
    expect(hooks.setters[1]).toHaveBeenCalledWith('Click a line with text to comment on it.');
    hooks.setters = [];
    const missing = { setMarkedRanges: vi.fn(), resolveViewportRegion: vi.fn(() => null) };
    render('mark', null, started, { preview: false, editor: missing }).overlay!(pointer(100, 20));
    expect(hooks.setters[1]).toHaveBeenCalledWith('Drag over some text to mark it.');
    expect(candidate()).toBeUndefined();
  });
});

describe('Markdown formatting and note rebasing', () => {
  it.each([
    ['unwraps selected bold markup', 'a **b** c', 2, 7, 'bold', { from: 2, to: 7, insert: 'b' }],
    ['unwraps bold around the selection', 'a **b** c', 4, 5, 'bold', { from: 2, to: 7, insert: 'b' }],
    ['turns a list item into a heading', '- item', 0, 0, 'heading', { from: 0, to: 6, insert: '## item' }],
    ['removes a heading', '## item', 0, 0, 'heading', { from: 0, to: 7, insert: 'item' }],
    ['lists every written line', 'a\n\nb', 0, 4, 'list', { from: 0, to: 4, insert: '- a\n\n- b' }],
    ['removes list markers', '- a\n1. b', 0, 8, 'list', { from: 0, to: 8, insert: 'a\nb' }],
  ] as const)('%s', (_name, content, from, to, format, expected) => {
    expect(authorMarkdownFormat(content, from, to, format)).toMatchObject(expected);
  });

  it.each([
    ['typing after the note leaves it alone', 'one two', 'one two!', [4, 7], [4, 7]],
    ['typing before the note moves it', 'one two', 'my one two', [4, 7], [7, 10]],
    ['typing just before the note stays outside', 'one two', 'one xtwo', [4, 7], [5, 8]],
    ['deleting the noted text collapses it', 'one two', 'one ', [4, 7], [4, 4]],
  ] as const)('%s', (_name, before, after, [start, end], [nextStart, nextEnd]) => {
    expect(rebaseTextRange(before, after, start, end)).toEqual({ start: nextStart, end: nextEnd });
  });
});
