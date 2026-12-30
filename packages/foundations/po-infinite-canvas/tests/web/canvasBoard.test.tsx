// @vitest-environment jsdom
import type { FlowGraphProps } from '@agimon-ai/po-web-components';
import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { CanvasBoardDocument, CanvasBoardNode } from '../../src/types/canvasBoard';

/*
 * The editable FlowGraph wraps React Flow, which needs layout jsdom does not
 * have. A stub draws each card through the real `renderNode` and keeps the
 * editable callbacks, so a test plays the gestures React Flow would report.
 */
const graph = vi.hoisted(() => ({ props: undefined as unknown }));
vi.mock('@agimon-ai/po-web-components', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agimon-ai/po-web-components')>();
  return {
    ...actual,
    FlowGraph: (props: FlowGraphProps<CanvasBoardNode> & { children?: ReactNode }) => {
      graph.props = props;
      const box = (id: string) => {
        const node = props.nodes.find((candidate) => candidate.id === id);
        return node && { ...node.position, width: node.width, height: node.height };
      };
      return createElement(
        'div',
        { 'data-testid': 'graph' },
        // React Flow's node wrapper: focusable, named by `data-id`.
        props.nodes.map((node) =>
          createElement(
            'div',
            { key: node.id, className: 'react-flow__node', 'data-id': node.id, tabIndex: 0 },
            props.renderNode(node),
          ),
        ),
        props.children,
        props.overlay?.({ zoom: 1, box }),
      );
    },
  };
});
vi.mock('@agimon-ai/po-web-security/browser', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agimon-ai/po-web-security/browser')>()),
  browserTransport: { fetch: vi.fn() },
}));
vi.mock('../../generated/client', () => ({ api: { session: vi.fn() } }));

import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';

import { CanvasApiError } from '../../src/dataTypes/CanvasApiError';
import { SAVING_HOLD_MS } from '../../src/extensions/workspaces/sessions/(frontend)/_components/CanvasBoard';
import { CanvasBoardPanel } from '../../src/extensions/workspaces/sessions/(frontend)/_components/CanvasBoardPanel';
import { type CanvasBoardApi } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/canvasBoardApi';
import { canvasChanges } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/canvasChangedStore';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
// Radix popovers measure their anchor; jsdom has no ResizeObserver.
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;

const SESSION = 'session-1';
const PATH = 'boards/checkout.canvas.json';

const BOARD: CanvasBoardDocument = {
  version: 1,
  title: 'Checkout',
  nodes: [
    { id: 'home', type: 'artifact', position: { x: 0, y: 0 }, label: 'Home', ref: { path: 'docs/home.md' } },
    { id: 'pay', type: 'artifact', position: { x: 400, y: 0 }, label: 'Pay', ref: { path: 'docs/pay.md' } },
    { id: 'idea', type: 'note', position: { x: 0, y: 300 }, text: 'Keep it short' },
  ],
  edges: [{ id: 'edge-1', source: 'home', target: 'pay', label: 'Proceed' }],
};

type Editable = NonNullable<FlowGraphProps<CanvasBoardNode>['editable']>;
const editable = (): Editable => {
  const props = graph.props as FlowGraphProps<CanvasBoardNode> | undefined;
  if (!props?.editable) throw new Error('The board did not render an editable graph.');
  return props.editable;
};

function fakeApi(): CanvasBoardApi & {
  read: ReturnType<typeof vi.fn>;
  write: ReturnType<typeof vi.fn>;
  create: ReturnType<typeof vi.fn>;
  previews: ReturnType<typeof vi.fn>;
} {
  let sha = 1;
  return {
    read: vi.fn(async () => ({ document: structuredClone(BOARD), sha256: `sha-${sha}`, writable: true })),
    write: vi.fn(async () => ({ sha256: `sha-${++sha}` })),
    create: vi.fn(async () => ({ sha256: `sha-${++sha}` })),
    previews: vi.fn(async (_path: string, ids: readonly string[]) =>
      Object.fromEntries(ids.map((id) => [id, { kind: 'text' as const, text: `About ${id}`, truncated: false }])),
    ),
  };
}

const flush = () => act(async () => new Promise((resolve) => setTimeout(resolve, 5)));
/** Past the header's spinner hold, so a finished save reads Saved. */
const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, SAVING_HOLD_MS + 20)));

let root: Root;
let host: HTMLDivElement;

async function mount(
  api: CanvasBoardApi,
  slotData: Record<string, unknown[]> = {},
  saveDelayMs = 0,
  loadMedia: (session: string, src: { path: string }) => Promise<{ url: string; dispose: () => void }> = vi.fn(
    async () => ({ url: 'blob:media', dispose: vi.fn() }),
  ),
  listArtifacts: (session: string) => Promise<{ path: string; modifiedAt: number }[]> = vi.fn(async () => []),
) {
  const fixture = slotPropsFixture({ sessionId: SESSION, slotData: slotData as never });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await act(async () =>
    root.render(
      createElement(CanvasBoardPanel, {
        ...fixture.props,
        source: { path: PATH },
        api,
        saveDelayMs,
        loadMedia,
        listArtifacts,
      }),
    ),
  );
  await flush();
  return fixture;
}

const text = () => host.textContent ?? '';
/** Thread popovers render in a portal beside the board, so read the whole page. */
const page = () => document.body.textContent ?? '';
const buttons = () => [...document.body.querySelectorAll('button')];
const button = (name: string) => {
  const found = buttons().find(
    (candidate) => candidate.getAttribute('aria-label') === name || candidate.textContent?.trim() === name,
  );
  if (!found) throw new Error(`No button named ${name}.`);
  return found;
};
async function typeArea(name: string, value: string) {
  const area = document.body.querySelector<HTMLTextAreaElement>(`textarea[aria-label="${name}"]`);
  if (!area) throw new Error(`No text area named ${name}.`);
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
  await act(async () => {
    setter?.call(area, value);
    area.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
/** A field by its accessible name: a visible <label for> or an aria-label. */
function field(name: string): HTMLInputElement {
  const inputs = [...host.querySelectorAll<HTMLInputElement>('input')];
  const found = inputs.find(
    (input) =>
      input.getAttribute('aria-label') === name ||
      [...(input.labels ?? [])].some((label) => label.textContent?.trim() === name),
  );
  if (!found) throw new Error(`No field named ${name}.`);
  return found;
}
async function type(name: string, value: string) {
  const input = field(name);
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  await act(async () => {
    setter?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
const click = (element: HTMLElement) => act(async () => element.click());
const press = (target: Element, init: KeyboardEventInit) =>
  act(async () => target.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, ...init })));
const card = (id: string) => {
  const found = host.querySelector<HTMLElement>(`.react-flow__node[data-id="${id}"]`);
  if (!found) throw new Error(`No card ${id}.`);
  return found;
};
const noteField = () => document.body.querySelector<HTMLTextAreaElement>('textarea[aria-label="Note text"]');
const openNoteField = () => {
  const found = noteField();
  if (!found) throw new Error('The note editor is not open.');
  return found;
};
const doubleClick = (element: Element) =>
  act(async () => element.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })));
const savedText = (api: ReturnType<typeof fakeApi>, id: string) =>
  (api.write.mock.calls.at(-1)?.[1] as CanvasBoardDocument | undefined)?.nodes.find((node) => node.id === id)?.text;

beforeEach(() => {
  canvasChanges.reset();
  graph.props = undefined;
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

describe('CanvasBoardPanel', () => {
  it('loads the board and asks for previews of referenced cards', async () => {
    const api = fakeApi();
    await mount(api);
    expect(api.read).toHaveBeenCalledWith(PATH, expect.any(AbortSignal));
    expect(api.previews).toHaveBeenCalledWith(PATH, ['home', 'pay'], expect.any(AbortSignal));
    expect(text()).toContain('Checkout');
    expect(text()).toContain('Saved');
    expect(text()).toContain('About home');
    expect(text()).toContain('Keep it short');
  });

  it('saves a move with the sha it last read', async () => {
    const api = fakeApi();
    await mount(api);
    await act(async () => editable().onNodesMove(['home'], [{ x: 40, y: 80 }]));
    await flush();
    expect(api.write).toHaveBeenCalledTimes(1);
    const [path, saved, expectedSha] = api.write.mock.calls[0] as [string, CanvasBoardDocument, string];
    expect(path).toBe(PATH);
    expect(expectedSha).toBe('sha-1');
    expect(saved.nodes.find((node) => node.id === 'home')?.position).toEqual({ x: 40, y: 80 });
    await settle();
    expect(text()).toContain('Saved');

    // A drag may stack cards on purpose: only size changes push neighbours away.
    await act(async () => editable().onNodesMove(['pay'], [{ x: 60, y: 90 }]));
    await flush();
    expect(api.write.mock.calls[1]?.[2]).toBe('sha-2');
    expect(
      (api.write.mock.calls[1]?.[1] as CanvasBoardDocument | undefined)?.nodes.map((node) => node.position),
    ).toEqual([
      { x: 40, y: 80 },
      { x: 60, y: 90 },
      { x: 0, y: 300 },
    ]);
  });

  it('saves pending edits at once from the status button, past the autosave pause', async () => {
    const api = fakeApi();
    await mount(api, {}, 60_000);
    await act(async () => editable().onNodesMove(['home'], [{ x: 40, y: 80 }]));
    expect(api.write).not.toHaveBeenCalled();
    await click(button('Unsaved'));
    await flush();
    expect(api.write).toHaveBeenCalledTimes(1);
    const saved = api.write.mock.calls[0]?.[1] as CanvasBoardDocument;
    expect(saved.nodes.find((node) => node.id === 'home')?.position).toEqual({ x: 40, y: 80 });
    // The spinner outlasts a write that took no time, and the button waits for it.
    expect(button('Saving').disabled).toBe(true);
    expect(host.querySelectorAll('.animate-spin')).toHaveLength(1);
    await settle();
    expect(button('Saved').disabled).toBe(false);
  });

  it('writes a clean board again when Saved is clicked, with the sha it last read', async () => {
    const api = fakeApi();
    await mount(api);
    await click(button('Saved'));
    await flush();
    expect(api.write).toHaveBeenCalledTimes(1);
    expect(api.write.mock.calls[0]?.[2]).toBe('sha-1');
    expect(text()).toContain('Saving');
  });

  it('connects two cards through the label and kind popover', async () => {
    const api = fakeApi();
    await mount(api);
    await act(async () => editable().onConnect('pay', 'idea', {}));
    expect(host.querySelector('form[aria-label="New connection"]')).not.toBeNull();
    await type('Connection label', 'Explains');
    await click(button('Sequence'));
    await click(button('Connect'));
    await flush();
    const saved = api.write.mock.calls[0]?.[1] as CanvasBoardDocument;
    expect(saved.edges.at(-1)).toEqual({
      id: 'edge-2',
      source: 'pay',
      target: 'idea',
      label: 'Explains',
      kind: 'sequence',
    });
    expect(host.querySelector('form[aria-label="New connection"]')).toBeNull();
  });

  it('dashes links, names every connector, and edits one in place on double-click', async () => {
    const api = fakeApi();
    await mount(api);
    const shown = (graph.props as FlowGraphProps<CanvasBoardNode>).edges[0];
    expect(shown).toEqual(
      expect.objectContaining({ tone: 'pending', ariaLabel: 'Link connector from Home to Pay, labelled Proceed' }),
    );
    await act(async () => editable().onEdgeDoubleClick?.('edge-1'));
    expect(host.querySelector('form[aria-label="Edit connection"]')).not.toBeNull();
    expect(field('Connection label').value).toBe('Proceed');
    await type('Connection label', 'Then pay');
    await click(button('Flow'));
    await click(button('Save'));
    await flush();
    const saved = api.write.mock.calls[0]?.[1] as CanvasBoardDocument;
    expect(saved.edges).toEqual([{ id: 'edge-1', source: 'home', target: 'pay', label: 'Then pay', kind: 'flow' }]);
    expect((graph.props as FlowGraphProps<CanvasBoardNode>).edges[0]?.tone).toBe('idle');
  });

  it('keeps loaded card images when another card is added, and releases only removed ones', async () => {
    const api = fakeApi();
    api.previews.mockImplementation(async (_path: string, ids: readonly string[]) =>
      Object.fromEntries(
        ids.map((id) => [
          id,
          { kind: 'image' as const, src: { scope: 'workspace' as const, path: `${id}.png` }, mimeType: 'image/png' },
        ]),
      ),
    );
    const disposers = new Map<string, ReturnType<typeof vi.fn>>();
    const loadMedia = vi.fn(async (_session: string, src: { path: string }) => {
      const dispose = vi.fn();
      disposers.set(src.path, dispose);
      return { url: `blob:${src.path}`, dispose };
    });
    await mount(api, {}, 0, loadMedia);
    expect(loadMedia).toHaveBeenCalledTimes(2);
    await click(button('Add artifact'));
    await type('Path', 'docs/cart.png');
    await click(button('Add'));
    await flush();
    expect(loadMedia.mock.calls.map((call) => call[1].path)).toEqual(['home.png', 'pay.png', 'artifact-1.png']);
    await act(async () => editable().onDeleteNodes(['pay']));
    await flush();
    expect(disposers.get('pay.png')).toHaveBeenCalledTimes(1);
    expect(disposers.get('home.png')).not.toHaveBeenCalled();
  });

  describe('Fit to preview', () => {
    const mediaApi = (board: CanvasBoardDocument = BOARD, writable = true) => {
      const api = fakeApi();
      api.read.mockImplementation(async () => ({ document: structuredClone(board), sha256: 'sha-1', writable }));
      api.previews.mockImplementation(async () => ({
        home: { kind: 'image', src: { scope: 'workspace', path: 'home.png' }, mimeType: 'image/png' },
        pay: { kind: 'video', src: { scope: 'workspace', path: 'pay.mp4' }, mimeType: 'video/mp4' },
      }));
      return api;
    };
    /** Plays the load event the browser fires once it knows the media's real dimensions. */
    const loadMediaSize = async () => {
      const image = card('home').querySelector('img');
      const video = card('pay').querySelector('video');
      if (!image || !video) throw new Error('The media cards did not render.');
      Object.defineProperties(image, { naturalWidth: { value: 100 }, naturalHeight: { value: 400 } });
      Object.defineProperties(video, { videoWidth: { value: 1600 }, videoHeight: { value: 900 } });
      await act(async () => {
        image.dispatchEvent(new Event('load'));
        video.dispatchEvent(new Event('loadedmetadata'));
      });
    };
    const fitButton = (title: string) =>
      buttons().find((candidate) => candidate.getAttribute('aria-label') === `Fit ${title} to preview`);

    it('saves nothing on load, then fits a tall image and a wide video, each undone in one step', async () => {
      const api = mediaApi();
      await mount(api);
      await loadMediaSize();
      await flush();
      expect(api.write).not.toHaveBeenCalled();

      expect(card('home').querySelector('img')?.classList.contains('object-contain')).toBe(true);
      await click(button('Fit Home to preview'));
      await flush();
      expect(api.write).toHaveBeenCalledTimes(1);
      let saved = api.write.mock.calls.at(-1)?.[1] as CanvasBoardDocument;
      // Four times taller than wide hits the 640px preview bound, plus the 56px header and footer.
      expect(saved.nodes[0]?.size).toEqual({ width: 280, height: 696 });
      // The note under Home moved clear in the same save; Pay, never covered, stayed.
      expect(saved.nodes[2]?.position).not.toEqual({ x: 0, y: 300 });
      expect(saved.nodes[1]?.position).toEqual({ x: 400, y: 0 });

      await click(button('Fit Pay to preview'));
      await flush();
      saved = api.write.mock.calls.at(-1)?.[1] as CanvasBoardDocument;
      expect(saved.nodes[1]?.size).toEqual({ width: 280, height: 158 + 56 });

      await click(button('Undo'));
      await flush();
      saved = api.write.mock.calls.at(-1)?.[1] as CanvasBoardDocument;
      expect(saved.nodes[1]).not.toHaveProperty('size');
      expect(saved.nodes[0]?.size).toEqual({ width: 280, height: 696 });
      await click(button('Undo'));
      await flush();
      saved = api.write.mock.calls.at(-1)?.[1] as CanvasBoardDocument;
      expect(saved.nodes).toEqual(BOARD.nodes);
    });

    it('recovers a tiny HTML card and reserves a body on manual resize without changing the reference', async () => {
      const ref = { path: 'mobile.html', previewViewport: { width: 390, height: 844 } };
      const board = {
        ...BOARD,
        nodes: BOARD.nodes.map((node) =>
          node.id === 'home' ? { ...node, ref, size: { width: 30, height: 12 } } : node,
        ),
      };
      const api = mediaApi(board);
      api.previews.mockImplementation(async () => ({ home: { kind: 'html', html: '<b>mobile</b>', truncated: true } }));
      await mount(api);
      await flush();
      expect(api.write).not.toHaveBeenCalled();
      expect(card('home').textContent).toContain('Truncated');
      const frame = card('home').querySelector('iframe');
      expect(frame?.style.width).toBe('390px');
      expect(frame?.style.height).toBe('844px');
      expect(frame?.tabIndex).toBe(-1);
      await click(button('Fit Home to preview'));
      await flush();
      const saved = () => api.write.mock.calls.at(-1)?.[1] as CanvasBoardDocument;
      expect(saved().nodes[0]?.size).toEqual({ width: 280, height: 606 + 56 });
      await act(async () =>
        editable().onNodesResize?.([{ id: 'home', position: { x: 0, y: 638 }, size: { width: 320, height: 24 } }]),
      );
      await flush();
      expect(saved().nodes[0]).toMatchObject({ ref, position: { x: 0, y: 526 }, size: { width: 320, height: 136 } });
      await click(button('Undo'));
      await flush();
      expect(saved().nodes[0]?.size).toEqual({ width: 280, height: 662 });
      await click(button('Undo'));
      await flush();
      expect(saved().nodes).toEqual(board.nodes);
    });

    it('refits sized images but not sized videos or read-only cards', async () => {
      const sized = { ...BOARD, nodes: BOARD.nodes.map((node) => ({ ...node, size: { width: 300, height: 300 } })) };
      await mount(mediaApi(sized));
      await loadMediaSize();
      expect(fitButton('Home')).toBeDefined();
      expect(fitButton('Pay')).toBeUndefined();
      await click(button('Fit Home to preview'));
      await flush();
      expect(card('home').querySelector('img')?.classList.contains('object-contain')).toBe(true);
      await act(async () => root.unmount());
      host.remove();

      await mount(mediaApi(BOARD, false));
      await loadMediaSize();
      expect(fitButton('Home')).toBeUndefined();
    });
  });

  it('refuses a malformed card path at once and warns, without blocking, on a workspace path the search misses', async () => {
    const fileExists = vi.fn(async (path: string) => path === 'docs/found.md');
    const api = { ...fakeApi(), fileExists };
    await mount(api);
    await click(button('Add artifact'));
    await type('Path', 'unknown:notes.md');
    expect(text()).toContain('Use a workspace path, artifact:<path>, or @space:<id>/<path>.');
    expect(button('Add').disabled).toBe(true);

    await type('Path', 'docs/missing.md');
    await click(button('Add'));
    await flush();
    expect(fileExists).toHaveBeenCalledWith('docs/missing.md', expect.any(AbortSignal));
    expect(text()).toContain('Po could not find this file in the workspace.');
    expect(api.write).not.toHaveBeenCalled();
    await click(button('Add anyway'));
    await flush();
    const saved = api.write.mock.calls.at(-1)?.[1] as CanvasBoardDocument;
    expect(saved.nodes.at(-1)?.ref).toEqual({ path: 'docs/missing.md' });

    // Artifact references skip the workspace search; the server checks them on save.
    await click(button('Add artifact'));
    await type('Path', 'artifact:screens/home.png');
    await click(button('Add'));
    await flush();
    expect(fileExists).toHaveBeenCalledTimes(1);
  });

  it('renames a card from its header or F2, and the board from its title', async () => {
    const api = fakeApi();
    await mount(api);
    const title = [...card('home').querySelectorAll('span')].find((span) => span.textContent === 'Home');
    if (!title) throw new Error('No Home title.');
    await doubleClick(title);
    await type('Card title', 'Landing');
    await press(field('Card title'), { key: 'Enter' });
    await flush();
    let saved = api.write.mock.calls.at(-1)?.[1] as CanvasBoardDocument;
    expect(saved.nodes.find((node) => node.id === 'home')?.label).toBe('Landing');

    await press(card('pay'), { key: 'F2' });
    await type('Card title', 'Checkout pay');
    await press(field('Card title'), { key: 'Escape' });
    await flush();
    expect(text()).toContain('Pay');

    const boardTitle = [...host.querySelectorAll('span')].find((span) => span.textContent === 'Checkout');
    if (!boardTitle) throw new Error('No board title.');
    await doubleClick(boardTitle);
    await type('Board title', 'Checkout flow');
    await press(field('Board title'), { key: 'Enter' });
    await flush();
    saved = api.write.mock.calls.at(-1)?.[1] as CanvasBoardDocument;
    expect(saved.title).toBe('Checkout flow');
  });
  it('deletes a card with its connections', async () => {
    const api = fakeApi();
    await mount(api);
    await act(async () => editable().onDeleteNodes(['pay']));
    await flush();
    const saved = api.write.mock.calls[0]?.[1] as CanvasBoardDocument;
    expect(saved.nodes.map((node) => node.id)).toEqual(['home', 'idea']);
    expect(saved.edges).toEqual([]);
  });

  it('deletes a connected card in one keypress, as React Flow reports it', async () => {
    const api = fakeApi();
    await mount(api);
    // The card and its connector arrive as two calls on one render's callbacks.
    await act(async () => {
      editable().onDeleteNodes(['pay']);
      editable().onDeleteEdges(['edge-1']);
    });
    await flush();
    const saved = api.write.mock.calls.at(-1)?.[1] as CanvasBoardDocument;
    expect(saved.nodes.map((node) => node.id)).toEqual(['home', 'idea']);
    expect(saved.edges).toEqual([]);
  });

  it('undoes a two-call delete as one step and redoes it, with comments still valid', async () => {
    const api = fakeApi();
    await mount(api);
    await act(async () => {
      editable().onDeleteNodes(['pay']);
      editable().onDeleteEdges(['edge-1']);
    });
    await flush();
    await click(button('Undo'));
    await flush();
    let saved = api.write.mock.calls.at(-1)?.[1] as CanvasBoardDocument;
    expect(saved.nodes.map((node) => node.id)).toEqual(['home', 'pay', 'idea']);
    expect(saved.edges.map((edge) => edge.id)).toEqual(['edge-1']);
    expect(button('Undo').disabled).toBe(true);

    await press(card('home'), { key: 'z', metaKey: true, shiftKey: true });
    await flush();
    saved = api.write.mock.calls.at(-1)?.[1] as CanvasBoardDocument;
    expect(saved.nodes.map((node) => node.id)).toEqual(['home', 'idea']);
    expect(saved.edges).toEqual([]);
  });

  it('leaves Cmd+Z to a text field being typed in', async () => {
    const api = fakeApi();
    await mount(api);
    await act(async () => editable().onNodesMove(['home'], [{ x: 9, y: 9 }]));
    await flush();
    await press(card('idea'), { key: 'Enter' });
    await press(openNoteField(), { key: 'z', metaKey: true });
    await flush();
    expect(api.write).toHaveBeenCalledTimes(1);
  });

  it('edits a note in place on double-click and saves on Cmd+Enter', async () => {
    const api = fakeApi();
    await mount(api);
    const sticky = card('idea').firstElementChild;
    if (!sticky) throw new Error('The note drew nothing.');
    await doubleClick(sticky);
    const field = openNoteField();
    expect(document.activeElement).toBe(field);
    expect([field.selectionStart, field.selectionEnd]).toEqual([13, 13]);
    expect(field.maxLength).toBe(4000);
    await typeArea('Note text', 'Keep it short\nand kind');
    await press(field, { key: 'Enter', metaKey: true });
    await flush();
    expect(noteField()).toBeNull();
    expect(document.activeElement).toBe(card('idea'));
    expect(savedText(api, 'idea')).toBe('Keep it short\nand kind');
  });

  it('puts the text back on Esc, keeps it when blanked, and saves on blur', async () => {
    const api = fakeApi();
    await mount(api);
    await press(card('idea'), { key: 'Enter' });
    await typeArea('Note text', 'Never mind');
    await press(openNoteField(), { key: 'Escape' });
    expect(noteField()).toBeNull();
    expect(text()).toContain('Keep it short');

    await press(card('idea'), { key: 'Enter' });
    await typeArea('Note text', '   ');
    await act(async () => openNoteField().blur());
    await flush();
    expect(api.write).not.toHaveBeenCalled();

    await press(card('idea'), { key: 'Enter' });
    await typeArea('Note text', 'Saved on blur');
    await act(async () => openNoteField().blur());
    await flush();
    expect(savedText(api, 'idea')).toBe('Saved on blur');

    // Enter on a card that is not a note opens nothing.
    await press(card('home'), { key: 'Enter' });
    expect(noteField()).toBeNull();
  });

  it('opens a new note with its text selected, so typing replaces it', async () => {
    const api = fakeApi();
    await mount(api);
    await click(button('Add note'));
    await flush();
    const field = openNoteField();
    expect(document.activeElement).toBe(field);
    expect([field.selectionStart, field.selectionEnd]).toEqual([0, 'New note'.length]);
  });

  it('raises the rose banner on a 409 and reloads only when asked', async () => {
    const api = fakeApi();
    api.write.mockRejectedValueOnce(new CanvasApiError({ message: 'Changed elsewhere.', status: 409 }));
    await mount(api);
    await act(async () => editable().onNodesMove(['home'], [{ x: 1, y: 1 }]));
    await flush();
    expect(text()).toContain('This board changed elsewhere.');
    expect(text()).toContain('Paused');

    // Edits wait behind the banner instead of overwriting.
    await act(async () => editable().onNodesMove(['home'], [{ x: 2, y: 2 }]));
    await flush();
    expect(api.write).toHaveBeenCalledTimes(1);

    await click(button('Reload board'));
    await flush();
    expect(api.read).toHaveBeenCalledTimes(2);
    expect(text()).not.toContain('This board changed elsewhere.');
  });

  it('saves my copy beside the board on a conflict, then reloads the original', async () => {
    const api = fakeApi();
    api.write.mockRejectedValueOnce(new CanvasApiError({ message: 'Changed elsewhere.', status: 409 }));
    api.create.mockRejectedValueOnce(new CanvasApiError({ message: 'Taken.', status: 409 }));
    await mount(api);
    await act(async () => editable().onNodesMove(['home'], [{ x: 1, y: 1 }]));
    await flush();
    await click(button('Save my copy'));
    await flush();
    expect(api.create.mock.calls.map(([path]) => path)).toEqual([
      'boards/checkout-copy.canvas.json',
      'boards/checkout-copy-2.canvas.json',
    ]);
    const copy = api.create.mock.calls.at(-1)?.[1] as CanvasBoardDocument;
    expect(copy.nodes[0]?.position).toEqual({ x: 1, y: 1 });
    expect(api.read).toHaveBeenCalledTimes(2);
    // No Author here to open it, so the header says where the copy went.
    expect(text()).toContain('Your copy was saved as checkout-copy-2.canvas.json.');
  });

  it('shows a real save failure in red words and retries the same edits', async () => {
    const api = fakeApi();
    api.write.mockRejectedValueOnce(new CanvasApiError({ message: 'The session went offline', status: 503 }));
    await mount(api);
    await act(async () => editable().onNodesMove(['home'], [{ x: 9, y: 9 }]));
    await flush();
    expect(text()).toContain('Not saved');
    expect(text()).toContain(
      'Po could not save your changes. The session had a problem. Try again in a moment. Your edits are still here.',
    );
    expect(text()).not.toContain('went offline');
    await click(button('Try again'));
    await flush();
    expect(api.write).toHaveBeenCalledTimes(2);
    const retried = api.write.mock.calls[1]?.[1] as CanvasBoardDocument | undefined;
    expect(retried?.nodes[0]?.position).toEqual({ x: 9, y: 9 });
    await settle();
    expect(text()).toContain('Saved');
  });

  it('retries opening a board that failed to load', async () => {
    const api = fakeApi();
    api.read.mockRejectedValueOnce(new CanvasApiError({ message: 'Disk unavailable.', status: 500 }));
    await mount(api);
    expect(text()).toContain('Po could not open this board. The session had a problem. Try again in a moment.');
    expect(text()).not.toContain('Disk unavailable');
    await click(button('Try again'));
    await flush();
    expect(api.read).toHaveBeenCalledTimes(2);
    expect(text()).toContain('Saved');
  });

  it('ignores its own save, reloads a clean board, and asks before dropping pending edits', async () => {
    const api = fakeApi();
    await mount(api);
    await act(async () => editable().onNodesMove(['home'], [{ x: 3, y: 3 }]));
    await flush();
    expect(api.write).toHaveBeenCalledTimes(1);

    await act(async () => canvasChanges.update(SESSION, () => ({ path: PATH, sha256: 'sha-2', sequence: 1 })));
    await flush();
    expect(api.read).toHaveBeenCalledTimes(1);

    await act(async () => canvasChanges.update(SESSION, () => ({ path: PATH, sha256: 'sha-9', sequence: 2 })));
    await flush();
    expect(api.read).toHaveBeenCalledTimes(2);

    await act(async () =>
      canvasChanges.update(SESSION, () => ({ path: 'boards/other.canvas.json', sha256: 'sha-x', sequence: 3 })),
    );
    await flush();
    expect(api.read).toHaveBeenCalledTimes(2);
  });

  it('shows the banner for a foreign save that lands while edits are unsaved', async () => {
    const api = fakeApi();
    await mount(api);
    let finish: (value: { sha256: string }) => void = () => undefined;
    api.write.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    await act(async () => editable().onNodesMove(['home'], [{ x: 4, y: 4 }]));
    await flush();
    // A second edit and someone else's save both arrive while the first save is in flight.
    await act(async () => editable().onNodesMove(['home'], [{ x: 5, y: 5 }]));
    await act(async () => canvasChanges.update(SESSION, () => ({ path: PATH, sha256: 'sha-7', sequence: 1 })));
    await act(async () => finish({ sha256: 'sha-2' }));
    await flush();
    expect(text()).toContain('This board changed elsewhere.');
    expect(api.read).toHaveBeenCalledTimes(1);
  });

  it('creates the file on the first edit of a board that does not exist yet', async () => {
    const api = fakeApi();
    api.read.mockRejectedValueOnce(new CanvasApiError({ message: 'Not found.', status: 404 }));
    await mount(api);
    expect(text()).toContain('Start your board');
    await click(button('Note'));
    await flush();
    expect(api.create).toHaveBeenCalledTimes(1);
    const created = api.create.mock.calls[0]?.[1] as CanvasBoardDocument;
    expect(created.nodes).toEqual([expect.objectContaining({ id: 'note-1', type: 'note', text: 'New note' })]);
  });

  it('adds an artifact card from the tool rail', async () => {
    const api = fakeApi();
    await mount(api);
    await click(button('Add artifact'));
    await type('Path', 'artifact:screens/cart.png');
    await type('Title (optional)', 'Cart');
    await click(button('Add'));
    await flush();
    const saved = api.write.mock.calls[0]?.[1] as CanvasBoardDocument;
    expect(saved.nodes.at(-1)).toEqual(
      expect.objectContaining({ id: 'artifact-1', label: 'Cart', ref: { path: 'artifact:screens/cart.png' } }),
    );
  });

  it('suggests session artifacts at once and workspace files once the person types', async () => {
    const api = { ...fakeApi(), searchFiles: vi.fn(async () => ['docs/checkout.md']), fileExists: vi.fn() };
    const listArtifacts = vi.fn(async () => [
      { path: 'artifact:screens/checkout.png', modifiedAt: 2 },
      { path: 'artifact:notes/brief.md', modifiedAt: 1 },
    ]);
    await mount(api, {}, 0, undefined, listArtifacts);
    await click(button('Add artifact'));
    await flush();
    const options = () => [...host.querySelectorAll('[role="option"]')].map((option) => option.getAttribute('title'));
    expect(options()).toEqual(['artifact:screens/checkout.png', 'artifact:notes/brief.md']);
    expect(api.searchFiles).not.toHaveBeenCalled();
    expect(field('Path').getAttribute('aria-expanded')).toBe('true');
    await type('Path', 'chec');
    await act(async () => new Promise((resolve) => setTimeout(resolve, 200)));
    expect(api.searchFiles).toHaveBeenCalledWith('chec', expect.any(AbortSignal));
    expect(options()).toEqual(['artifact:screens/checkout.png', 'docs/checkout.md']);
    // ArrowDown twice reaches the workspace file; Enter takes it, and Add skips the existence check.
    await press(field('Path'), { key: 'ArrowDown' });
    await press(field('Path'), { key: 'ArrowDown' });
    expect(field('Path').getAttribute('aria-activedescendant')).toBeTruthy();
    await press(field('Path'), { key: 'Enter' });
    expect(field('Path').value).toBe('docs/checkout.md');
    expect(host.querySelector('[role="listbox"]')).toBeNull();
    await click(button('Add'));
    await flush();
    expect(api.fileExists).not.toHaveBeenCalled();
    const saved = api.write.mock.calls[0]?.[1] as CanvasBoardDocument;
    expect(saved.nodes.at(-1)).toEqual(expect.objectContaining({ ref: { path: 'docs/checkout.md' } }));
  });

  it('closes the suggestions on the first Escape and the form on the second, and keeps typed paths when suggesting fails', async () => {
    const api = fakeApi();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await mount(
      api,
      {},
      0,
      undefined,
      vi.fn(async () => Promise.reject(new Error('offline'))),
    );
    await click(button('Add artifact'));
    await flush();
    expect(text()).toContain('No matching files. Paste a path to add it anyway.');
    await press(field('Path'), { key: 'Escape' });
    expect(text()).not.toContain('No matching files');
    expect(host.querySelector('form')).not.toBeNull();
    await press(field('Path'), { key: 'Escape' });
    expect(host.querySelector('form')).toBeNull();
    warn.mockRestore();
  });

  it('adds an artifact card for a Po reference dropped from Artifacts, and only from this session', async () => {
    const api = fakeApi();
    await mount(api);
    const canvas = host.querySelector<HTMLElement>('[data-testid="graph"]')!.parentElement!;
    const drop = (payload: string, types = ['application/x-po-reference']) =>
      act(async () => {
        for (const name of ['dragenter', 'dragover', 'drop']) {
          const event = new Event(name, { bubbles: true, cancelable: true });
          Object.assign(event, { clientX: 40, clientY: 40 });
          Object.defineProperty(event, 'dataTransfer', {
            value: { types, getData: () => payload, dropEffect: 'none' },
          });
          canvas.dispatchEvent(event);
        }
      });
    await drop(JSON.stringify({ sessionId: 'other', reference: 'artifact:a.png' }));
    await drop(JSON.stringify({ sessionId: SESSION, reference: 'unknown:a.png' }));
    await drop('not json');
    await drop(JSON.stringify({ sessionId: SESSION, reference: 'artifact:a.png' }), ['text/plain']);
    await flush();
    expect(api.write).not.toHaveBeenCalled();
    expect(text()).not.toContain('Drop to add a card');
    await drop(JSON.stringify({ sessionId: SESSION, reference: 'artifact:screens/cart.png' }));
    await flush();
    const saved = api.write.mock.calls[0]?.[1] as CanvasBoardDocument;
    expect(saved.nodes.at(-1)).toEqual(
      expect.objectContaining({ id: 'artifact-1', type: 'artifact', ref: { path: 'artifact:screens/cart.png' } }),
    );
  });
  it.each([
    ['artifact', ['Path', 'Title (optional)'], 'Path'],
    ['story', ['Project', 'Story file', 'Export', 'Title (optional)'], 'Project'],
    ['frame', ['Path', 'Time in seconds', 'Title (optional)'], 'Path'],
  ] as const)('labels every %s form field visibly and focuses the first', async (kind, names, first) => {
    const api = fakeApi();
    await mount(api);
    await click(button(`Add ${kind}`));
    const inputs = [...host.querySelectorAll<HTMLInputElement>('form input')];
    expect(inputs.map((input) => [...(input.labels ?? [])].map((label) => label.textContent?.trim()))).toEqual(
      names.map((name) => [name]),
    );
    for (const input of inputs) expect(input.getAttribute('aria-label')).toBeNull();
    expect(document.activeElement).toBe(field(first));
  });

  it('shows one loading cue and holds refresh while the board opens', async () => {
    const api = fakeApi();
    api.read.mockReturnValueOnce(new Promise(() => undefined));
    await mount(api);
    expect(text()).toContain('Opening board');
    expect(button('Refresh board').disabled).toBe(true);
    expect(host.querySelectorAll('.animate-spin')).toHaveLength(1);
  });

  it('opens a card in Author', async () => {
    const api = fakeApi();
    const tab = { id: 'author:docs/home.md' };
    const createTab = vi.fn(() => tab);
    const fixture = await mount(api, {
      'author.open-source': [{ pluginId: 'author', id: 'author', order: 0, data: { version: 1, createTab } }],
    });
    await click(button('Open Home in Author'));
    expect(createTab).toHaveBeenCalledWith({ sessionId: SESSION, path: 'docs/home.md' });
    expect(fixture.actions).toContainEqual({ action: 'openTransientTab', target: tab.id });
  });

  it('says so calmly when Author cannot open a card', async () => {
    const api = fakeApi();
    const createTab = vi.fn(() => {
      throw new Error('Absolute paths are refused.');
    });
    await mount(api, {
      'author.open-source': [{ pluginId: 'author', id: 'author', order: 0, data: { version: 1, createTab } }],
    });
    await click(button('Open Home in Author'));
    expect(text()).toContain('Po could not open this card in Author.');
    expect(text()).not.toContain('Absolute paths');
  });

  it('keeps the sides a connector was drawn between', async () => {
    const api = fakeApi();
    await mount(api);
    await act(async () => editable().onConnect('pay', 'idea', { source: 'bottom', target: 'right' }));
    await click(button('Connect'));
    await flush();
    const saved = api.write.mock.calls[0]?.[1] as CanvasBoardDocument;
    expect(saved.edges.at(-1)).toMatchObject({
      source: 'pay',
      target: 'idea',
      sourceHandle: 'bottom',
      targetHandle: 'right',
    });
  });

  it('places a comment, saves the board, and only then hands the thread to Po', async () => {
    const api = fakeApi();
    const fixture = await mount(api);
    const sent = () => fixture.actions.filter((entry) => entry.action === 'sendSessionFrame');
    await click(button('Comment'));
    expect(text()).toContain('Click a card, connector, or empty spot to comment.');
    await act(async () => editable().onPlace?.({ kind: 'node', id: 'pay' }));
    expect(editable().onPlace).toBeUndefined();
    api.write.mockImplementationOnce(async () => {
      expect(sent()).toHaveLength(0);
      return { sha256: 'sha-2' };
    });
    await typeArea('New comment', 'Split this');
    await click(button('Ask Po'));
    await flush();
    const saved = api.write.mock.calls[0]?.[1] as CanvasBoardDocument;
    expect(saved.comments).toEqual([
      {
        id: 'comment-1',
        anchor: { kind: 'node', nodeId: 'pay' },
        status: 'asked',
        messages: [{ author: 'person', body: 'Split this', createdAt: expect.any(String) }],
      },
    ]);
    expect(sent()).toEqual([
      {
        action: 'sendSessionFrame',
        target: SESSION,
        frame: {
          type: 'prompt',
          message: expect.stringContaining(
            'canvas.reply({ path: "boards/checkout.canvas.json", threadId: "comment-1", body })',
          ),
        },
      },
    ]);
    expect(page()).toContain('Waiting on Po. Replies appear here when ready.');
    expect(text()).toContain('1 thread');
  });

  it('never leaves a thread waiting on Po when its save fails', async () => {
    const api = fakeApi();
    const fixture = await mount(api);
    api.write.mockRejectedValueOnce(new CanvasApiError({ message: 'The session went offline', status: 503 }));
    await click(button('Comment'));
    await act(async () => editable().onPlace?.({ kind: 'point', x: 10.2, y: 20.7 }));
    await typeArea('New comment', 'Tidy up');
    await click(button('Ask Po'));
    await flush();
    expect(page()).toContain('Po could not save this comment. Try again.');
    expect(fixture.actions.some((entry) => entry.action === 'sendSessionFrame')).toBe(false);
    const latest = api.write.mock.calls.at(-1)?.[1] as CanvasBoardDocument;
    expect(latest.comments?.[0]).toMatchObject({ anchor: { kind: 'point', x: 10, y: 21 }, status: 'open' });
  });

  it('resolves a replied thread, hides its pin, and finds it again from the index', async () => {
    const api = fakeApi();
    const say = (author: 'person' | 'po', body: string) => ({ author, body, createdAt: '2026-11-25T00:00:00Z' });
    api.read.mockResolvedValueOnce({
      document: {
        ...structuredClone(BOARD),
        comments: [
          {
            id: 'comment-1',
            anchor: { kind: 'node', nodeId: 'pay' },
            status: 'replied',
            messages: [say('person', 'Split this'), say('po', 'Done: added Plan 2')],
          },
        ],
      },
      sha256: 'sha-1',
      writable: true,
    });
    await mount(api);
    expect(text()).toContain('1 thread');
    await click(button('On Pay: Po replied, 2 messages'));
    expect(page()).toContain('Done: added Plan 2');
    await click(button('Resolve'));
    await flush();
    const saved = api.write.mock.calls[0]?.[1] as CanvasBoardDocument;
    expect(saved.comments?.[0]?.status).toBe('resolved');
    expect(buttons().some((candidate) => candidate.getAttribute('aria-label')?.startsWith('On Pay'))).toBe(false);
    expect(text()).toContain('Comments');

    await click(button('Comments'));
    await click(button('Resolved'));
    await click(button('On PayResolvedDone: added Plan 2'));
    // The default artifact card is 280 wide, so its pin sits at the top-right corner of Pay at (400, 0).
    expect(editable().centerOn).toEqual({ x: 680, y: 0 });
    expect(button('On Pay: Resolved, 2 messages')).toBeDefined();
    expect(page()).toContain('Reopen');
  });
});
