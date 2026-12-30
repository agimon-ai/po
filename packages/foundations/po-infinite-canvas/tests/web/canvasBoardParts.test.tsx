// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';

const transport = vi.hoisted(() => ({ fetch: vi.fn() }));
const client = vi.hoisted(() => ({
  document: vi.fn(),
  create: vi.fn(),
  write: vi.fn(),
  previews: vi.fn(),
  file: vi.fn(),
}));
vi.mock('@agimon-ai/po-web-security/browser', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agimon-ai/po-web-security/browser')>()),
  browserTransport: transport,
}));
vi.mock('../../generated/client', () => ({ api: { session: () => client } }));

import { bindSessionApiWorkspace } from '@agimon-ai/po-core/web';
import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';

import { CanvasApiError } from '../../src/dataTypes/CanvasApiError';
import {
  CanvasNodeCard,
  type CanvasNodeCardProps,
} from '../../src/extensions/workspaces/sessions/(frontend)/_components/CanvasNodeCard';
import { loadCanvasMedia, openInAuthor } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/authorBridge';
import {
  previewsInBatches,
  sessionCanvasApi,
  type CanvasBoardApi,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/canvasBoardApi';
import {
  addCanvasNode,
  boardCentre,
  commentPins,
  openablePath,
  setNoteText,
  viewportCentre,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/canvasBoardEdits';
import {
  canvasChangedChannel,
  canvasChanges,
  parseCanvasChange,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/canvasChangedStore';
import { formatTimecode } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/canvasView';
import { defaultNodeSize, type CanvasBoardDocument, type CanvasBoardNode } from '../../src/types/canvasBoard';
import { parseCanvasNodeTypeContribution } from '../../src/types/canvasNodeType';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

async function render(props: Partial<CanvasNodeCardProps> & { node: CanvasBoardNode }) {
  const host = document.createElement('div');
  const root = createRoot(host);
  await act(async () =>
    root.render(
      createElement(CanvasNodeCard, { title: props.node.label ?? props.node.id, width: 280, height: 200, ...props }),
    ),
  );
  const result = { host: host.cloneNode(true) as HTMLDivElement, text: host.textContent ?? '' };
  await act(async () => root.unmount());
  return result;
}

const artifact = (ref: CanvasBoardNode['ref'] = { path: 'docs/a.md' }): CanvasBoardNode => ({
  id: 'a',
  type: 'artifact',
  position: { x: 0, y: 0 },
  label: 'A',
  ref,
});

describe('CanvasNodeCard', () => {
  it('formats frame times', () => {
    expect(formatTimecode(0)).toBe('0:00');
    expect(formatTimecode(2.5)).toBe('0:02.5');
    expect(formatTimecode(65)).toBe('1:05');
  });

  it('scales the default HTML viewport to the observed body before graph zoom', async () => {
    const disconnect = vi.fn();
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(private readonly notify: (entries: { contentRect: { width: number; height: number } }[]) => void) {}
        observe() {
          this.notify([{ contentRect: { width: 640, height: 180 } }]);
        }
        disconnect = disconnect;
      },
    );
    try {
      const { host } = await render({
        node: artifact({}),
        preview: { kind: 'html', html: '<b>desktop</b>', truncated: false },
      });
      const frame = host.querySelector('iframe');
      expect(frame?.style.width).toBe('1280px');
      expect(frame?.style.height).toBe('720px');
      expect(frame?.style.transform).toContain('scale(0.25)');
      expect(frame?.classList.contains('pointer-events-none')).toBe(true);
      expect(disconnect).toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('draws every built-in preview kind', async () => {
    const src = { scope: 'workspace' as const, path: 'a.png' };
    expect(
      (
        await render({ node: artifact(), preview: { kind: 'image', src, mimeType: 'image/png' }, mediaUrl: 'blob:x' })
      ).host
        .querySelector('img')
        ?.getAttribute('src'),
    ).toBe('blob:x');
    expect(
      (await render({ node: artifact(), preview: { kind: 'image', src, mimeType: 'image/png' } })).host.querySelector(
        'img',
      ),
    ).toBeNull();
    expect(
      (
        await render({ node: artifact(), preview: { kind: 'video', src, mimeType: 'video/mp4' }, mediaUrl: 'blob:v' })
      ).host.querySelector('video'),
    ).not.toBeNull();
    expect(
      (await render({ node: artifact(), preview: { kind: 'pdf', src, mimeType: 'application/pdf' } })).text,
    ).toContain('PDF document');
    expect(
      (
        await render({ node: artifact(), preview: { kind: 'text', text: 'plain words', truncated: false } })
      ).host.querySelector('pre')?.textContent,
    ).toBe('plain words');
    expect(
      (
        await render({
          node: artifact(),
          preview: { kind: 'text', text: '# Heading', language: 'markdown', truncated: false },
        })
      ).text,
    ).toContain('Heading');
    expect(
      (
        await render({
          node: artifact(),
          preview: {
            kind: 'table',
            rows: [
              ['Plan', 'Seats'],
              ['Team', '10'],
            ],
            truncated: false,
          },
        })
      ).host.querySelectorAll('td'),
    ).toHaveLength(4);
    expect(
      (
        await render({ node: artifact(), preview: { kind: 'slides', titles: ['One', 'Two'], truncated: false } })
      ).host.querySelectorAll('li'),
    ).toHaveLength(2);
    expect(
      (await render({ node: artifact(), preview: { kind: 'html', html: '<b>x</b>', truncated: false } })).host
        .querySelector('iframe')
        ?.getAttribute('sandbox'),
    ).toBe('');
    expect((await render({ node: artifact(), preview: { kind: 'custom', type: 'chart', data: {} } })).text).toContain(
      'No viewer for chart cards',
    );
    expect(
      (await render({ node: artifact(), preview: { kind: 'unavailable', reason: 'Gone fishing.' } })).text,
    ).toContain('Gone fishing.');
    expect((await render({ node: artifact() })).host.querySelector('[aria-label="Loading A"]')).not.toBeNull();
  });

  it('labels frames, falls back for unknown types, and uses plugin views', async () => {
    const frame = { ...artifact({ path: 'f.png', timeSeconds: 2.5 }), type: 'frame' };
    const framed = await render({ node: frame, sequenceStep: 2, preview: { kind: 'unavailable', reason: 'x' } });
    expect(framed.host.querySelector('[aria-label="Step 2"]')).not.toBeNull();
    expect(framed.text).toContain('0:02.5');

    expect((await render({ node: { ...artifact(), type: 'mood-board' } })).text).toContain(
      'Po has no viewer for mood-board cards',
    );

    // A type without a view still shows the built-in preview the server answered, sandboxed as before.
    const file = { ...artifact({ path: 'mock.html' }), type: 'file' };
    const html = await render({ node: file, preview: { kind: 'html', html: '<p>hi</p>', truncated: false } });
    expect(html.host.querySelector('iframe')?.getAttribute('sandbox')).toBe('');
    expect(html.host.querySelector('iframe')?.getAttribute('srcdoc')).toBe('<p>hi</p>');
    expect(html.text).not.toContain('Po has no viewer');
    expect((await render({ node: file, preview: { kind: 'unavailable', reason: 'x' } })).text).toContain(
      'Po has no viewer for file cards',
    );
    const nodeType = {
      version: 1 as const,
      type: 'mood-board',
      label: 'Mood board',
      render: () => createElement('span', null, 'plugin body'),
    };
    const custom = await render({ node: { ...artifact(), type: 'mood-board' }, nodeType });
    expect(custom.text).toContain('plugin body');
    expect(custom.text).toContain('Mood board');

    const story = {
      ...artifact({ projectPath: 'web', storyPath: 'src/A.stories.tsx', storyExport: 'Default' }),
      type: 'story',
    };
    expect((await render({ node: story, onOpen: vi.fn() })).text).toContain('src/A.stories.tsx > Default');
    expect((await render({ node: { id: 'n', type: 'note', position: { x: 0, y: 0 }, text: 'Hello' } })).text).toBe(
      'Hello',
    );
  });
});

describe('canvas board edits', () => {
  const board: CanvasBoardDocument = {
    version: 1,
    nodes: [
      { id: 'a', type: 'artifact', position: { x: 0, y: 0 }, size: { width: 100, height: 100 }, ref: { path: 'a' } },
      { id: 'b', type: 'note', position: { x: 300, y: 100 } },
    ],
    edges: [],
  };

  it('reads the viewport centre and falls back to the board centre', () => {
    expect(viewportCentre('translate(100px, 50px) scale(2)', 400, 300)).toEqual({ x: 50, y: 50 });
    expect(viewportCentre('none', 400, 300)).toBeUndefined();
    expect(boardCentre(board)).toEqual({ x: 260, y: 120 });
    expect(boardCentre({ ...board, nodes: [] })).toEqual({ x: 0, y: 0 });
  });

  it('places new cards at the nearest spot that keeps clear of every card', () => {
    const boxOf = (node: CanvasBoardDocument['nodes'][number]) => ({
      ...node.position,
      ...(node.size ?? defaultNodeSize(node.type)),
    });
    const clear = (doc: CanvasBoardDocument) => {
      const [added, ...rest] = [...doc.nodes].reverse().map(boxOf);
      return rest.every(
        (box) =>
          added !== undefined &&
          (added.x >= box.x + box.width + 16 ||
            box.x >= added.x + added.width + 16 ||
            added.y >= box.y + box.height + 16 ||
            box.y >= added.y + added.height + 16),
      );
    };
    const first = addCanvasNode(board, { type: 'note', text: 'n' }, { x: 110, y: 70 });
    expect(first.id).toBe('note-1');
    // Centred on (110, 70) it would cover card a, so it drops just below a instead.
    expect(first.document.nodes.at(-1)?.position).toEqual({ x: 0, y: 120 });
    expect(clear(first.document)).toBe(true);
    const second = addCanvasNode(first.document, { type: 'note', label: ' Two ' }, { x: 110, y: 70 });
    expect(second.document.nodes.at(-1)).toEqual(expect.objectContaining({ id: 'note-2', label: 'Two' }));
    expect(clear(second.document)).toBe(true);
    // An empty spot keeps the card exactly centred.
    expect(addCanvasNode(board, { type: 'note' }, { x: 110, y: 1000 }).document.nodes.at(-1)?.position).toEqual({
      x: 0,
      y: 930,
    });
  });

  it('sets note text up to the file limit and leaves blank or unchanged text alone', () => {
    expect(setNoteText(board, 'b', 'x'.repeat(4005)).nodes[1]?.text).toHaveLength(4000);
    expect(setNoteText(board, 'b', '  \n ')).toBe(board);
    const once = setNoteText(board, 'b', 'Same');
    expect(setNoteText(once, 'b', 'Same')).toBe(once);
    expect(setNoteText(board, 'missing', 'Text')).toBe(board);
  });

  it('pins threads to card corners, connector midpoints and board points, side by side', () => {
    const box = (id: string) => (id === 'a' ? { x: 0, y: 0, width: 100, height: 100 } : undefined);
    const boxes = (id: string) => box(id) ?? (id === 'b' ? { x: 300, y: 0, width: 100, height: 100 } : undefined);
    const thread = (id: string, anchor: NonNullable<CanvasBoardDocument['comments']>[number]['anchor']) => ({
      id,
      anchor,
      status: 'open' as const,
      messages: [],
    });
    const pins = commentPins(
      [
        thread('c1', { kind: 'node', nodeId: 'a' }),
        thread('c2', { kind: 'node', nodeId: 'a' }),
        thread('c3', { kind: 'edge', edgeId: 'a-b' }),
        thread('c4', { kind: 'point', x: 5, y: 6 }),
        thread('c5', { kind: 'node', nodeId: 'gone' }),
        thread('c6', { kind: 'edge', edgeId: 'missing' }),
      ],
      [{ id: 'a-b', source: 'a', target: 'b' }],
      boxes,
    );
    expect(pins.map(({ comment, x, y, shift }) => [comment.id, x, y, shift])).toEqual([
      ['c1', 100, 0, { x: 20, y: -20 }],
      ['c2', 100, 0, { x: 20, y: 12 }],
      ['c3', 200, 50, { x: 0, y: -24 }],
      ['c4', 5, 6, { x: 0, y: 0 }],
    ]);
  });

  it('names the file Author opens', () => {
    const projectPath = 'packages/core/po-web-dashboard';
    const storyPath = 'src/web/features/onboarding/HostedOnboarding.stories.tsx';
    for (const storedPath of [storyPath, `${projectPath}/${storyPath}`]) {
      expect(
        openablePath({
          id: 's',
          type: 'story',
          position: { x: 0, y: 0 },
          ref: { projectPath, storyPath: storedPath },
        }),
      ).toBe(`${projectPath}/${storyPath}`);
    }
    expect(openablePath({ id: 'a', type: 'artifact', position: { x: 0, y: 0 }, ref: { path: 'docs/a.md' } })).toBe(
      'docs/a.md',
    );
    expect(openablePath({ id: 'n', type: 'note', position: { x: 0, y: 0 } })).toBeUndefined();
  });
});

describe('canvas board contracts', () => {
  it('admits node-type contributions by shape', () => {
    const render = () => null;
    expect(parseCanvasNodeTypeContribution({ version: 1, type: 'chart', label: 'Chart', render })).not.toBeNull();
    expect(parseCanvasNodeTypeContribution(null)).toBeNull();
    expect(parseCanvasNodeTypeContribution({ version: 2, type: 'chart', label: 'Chart', render })).toBeNull();
    expect(parseCanvasNodeTypeContribution({ version: 1, type: 'Chart', label: 'Chart', render })).toBeNull();
    expect(parseCanvasNodeTypeContribution({ version: 1, type: 'chart', label: '', render })).toBeNull();
    expect(parseCanvasNodeTypeContribution({ version: 1, type: 'chart', label: 'Chart' })).toBeNull();
  });

  it('parses change frames and counts them', () => {
    expect(parseCanvasChange({ path: 'a.canvas.json', sha256: 's' })).toEqual({ path: 'a.canvas.json', sha256: 's' });
    expect(parseCanvasChange({ path: 1 })).toBeNull();
    expect(parseCanvasChange('nope')).toBeNull();
    canvasChanges.reset();
    const channel = canvasChangedChannel as unknown as { apply(sessionId: string, payload: unknown): void };
    channel.apply('s1', { path: 'a', sha256: 'x' });
    channel.apply('s1', { path: 'a', sha256: 'x' });
    expect(canvasChanges.select(canvasChanges.store.state, 's1')).toEqual({ path: 'a', sha256: 'x', sequence: 2 });
  });
});

describe('canvas session API', () => {
  const ok = <T,>(data: T) => ({ ok: true, status: 200, data });
  const refused = (status: number, error = '') => ({ ok: false, status, error });

  it('maps each call to its route and turns refusals into statuses', async () => {
    const board = { version: 1, nodes: [], edges: [] };
    client.document.mockResolvedValueOnce(ok({ document: board, sha256: 's1', writable: true }));
    client.create.mockResolvedValueOnce(ok({ sha256: 's2' }));
    client.write.mockResolvedValueOnce(refused(409, 'Changed.'));
    client.previews.mockResolvedValueOnce(ok({ previews: { a: { kind: 'unavailable', reason: 'r' } } }));
    client.document.mockResolvedValueOnce(refused(404));
    const api = sessionCanvasApi('s');
    expect(await api.read('b.canvas.json')).toEqual({ document: board, sha256: 's1', writable: true });
    expect(await api.create('b.canvas.json', board as CanvasBoardDocument)).toEqual({ sha256: 's2' });
    await expect(api.write('b.canvas.json', board as CanvasBoardDocument, 's1')).rejects.toMatchObject({
      status: 409,
      message: 'Changed.',
    });
    expect(await api.previews('b.canvas.json', ['a'])).toEqual({ a: { kind: 'unavailable', reason: 'r' } });
    const missing = await api.read('c.canvas.json').catch((error: unknown) => error);
    expect(missing).toBeInstanceOf(CanvasApiError);
    expect(missing).toMatchObject({ status: 404, message: 'Could not open the board (404).' });
    expect(client.write).toHaveBeenCalledWith({
      body: { path: 'b.canvas.json', document: board, expectedSha256: 's1' },
      signal: undefined,
    });
  });

  it('asks for previews at most 50 at a time', async () => {
    const previews = vi.fn(async (_path: string, ids: readonly string[]) =>
      Object.fromEntries(ids.map((id) => [id, { kind: 'unavailable' as const, reason: id }])),
    );
    const ids = Array.from({ length: 120 }, (_, index) => `n${index}`);
    const merged = await previewsInBatches({ previews } as unknown as CanvasBoardApi, 'b', ids);
    expect(previews.mock.calls.map((call) => call[1].length)).toEqual([50, 50, 20]);
    expect(Object.keys(merged)).toHaveLength(120);
  });
});

describe('author bridge', () => {
  it('opens in Author only when the action is installed', () => {
    const createTab = vi.fn(() => ({ id: 't' }));
    const withAuthor = slotPropsFixture({
      sessionId: 's',
      slotData: {
        'author.open-source': [{ pluginId: 'author', id: 'author', order: 0, data: { version: 1, createTab } }],
      } as never,
    });
    expect(openInAuthor(withAuthor.props, 'docs/a.md')).toBe(true);
    expect(createTab).toHaveBeenCalledWith({ sessionId: 's', path: 'docs/a.md' });
    expect(openInAuthor(slotPropsFixture({ sessionId: 's' }).props, 'docs/a.md')).toBe(false);
    expect(openInAuthor(slotPropsFixture({ sessionId: null }).props, 'docs/a.md')).toBe(false);
    const broken = slotPropsFixture({
      sessionId: 's',
      slotData: { 'author.open-source': [{ pluginId: 'x', id: 'x', order: 0, data: { version: 2 } }] } as never,
    });
    expect(openInAuthor(broken.props, 'docs/a.md')).toBe(false);
  });

  it('loads workspace media from the host file route and artifacts from their route', async () => {
    bindSessionApiWorkspace(() => 'w');
    const created = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:made');
    const revoked = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    client.file.mockResolvedValueOnce({ ok: true, status: 200, response: new Response('img') });
    const media = await loadCanvasMedia('s', { scope: 'workspace', path: 'a.png' }, new AbortController().signal);
    expect(media.url).toBe('blob:made');
    media.dispose();
    media.dispose();
    expect(revoked).toHaveBeenCalledTimes(1);

    transport.fetch.mockResolvedValueOnce(new Response('bytes'));
    await loadCanvasMedia('s', { scope: 'artifacts', path: 'frames/a.png' }, new AbortController().signal);
    expect(String(transport.fetch.mock.calls[0]?.[0])).toContain('frames%2Fa.png');

    client.file.mockResolvedValueOnce({ ok: false, status: 404 });
    await expect(
      loadCanvasMedia('s', { scope: 'workspace', path: 'x.png' }, new AbortController().signal),
    ).rejects.toThrow('(404)');
    created.mockRestore();
    revoked.mockRestore();
  });
});
