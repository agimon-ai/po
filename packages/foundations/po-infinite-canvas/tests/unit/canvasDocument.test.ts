import { describe, expect, it } from 'vitest';

import { CanvasDocumentError } from '../../src/dataTypes/CanvasDocumentError';
import {
  CANVAS_MAX_BYTES,
  CANVAS_MAX_EDGES,
  CANVAS_MAX_NODES,
  canvasEdgeKind,
  parseCanvasDocument,
  parseCanvasText,
  serializeCanvasDocument,
} from '../../src/schemas/canvasDocument';
import { isCanvasReferencePath } from '../../src/types/canvasBoard';

const board = () => ({
  version: 1,
  title: 'Checkout page map',
  viewport: { x: 0, y: 0, zoom: 1 },
  nodes: [
    { id: 'home', type: 'artifact', position: { x: 0, y: 0 }, label: 'Home', ref: { path: 'docs/home.md' } },
    {
      id: 's1',
      type: 'story',
      position: { x: 360, y: 0 },
      ref: {
        projectPath: 'packages/clients/po-web',
        storyPath: 'src/Checkout.stories.tsx',
        storyExport: 'Default',
        capture: 'artifact:renders/checkout.png',
      },
    },
    {
      id: 'f1',
      type: 'frame',
      position: { x: 0, y: 280 },
      ref: { path: 'artifact:frames/intro.mp4', timeSeconds: 2.5 },
    },
    { id: 'n1', type: 'note', position: { x: 360, y: 280 }, text: 'User confirms cart.' },
  ],
  edges: [
    { id: 'e1', source: 'home', target: 's1', label: 'Proceed', kind: 'link' },
    { id: 'e2', source: 'f1', target: 'n1' },
  ],
});

const refusal = (run: () => unknown, status: number) => {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(CanvasDocumentError);
    expect((error as CanvasDocumentError).status).toBe(status);
    return;
  }
  throw new Error('expected a refusal');
};

describe('canvas document schema', () => {
  it('preserves optional HTML viewport and capture without adding fields to older boards', () => {
    const input = board();
    expect(parseCanvasDocument(input)).toStrictEqual(input);
    const ref = { path: 'page.html', capture: 'artifact:phone.png', previewViewport: { width: 390, height: 844 } };
    Object.assign(input.nodes[0]!, { ref });
    expect(parseCanvasText(serializeCanvasDocument(input)).nodes[0]?.ref).toEqual(ref);
  });

  it.each([0, -1, 1.5, 8193, '390', undefined])('rejects invalid HTML viewport dimension %s', (value) => {
    for (const key of ['width', 'height']) {
      const input = board();
      Object.assign(input.nodes[0]!.ref!, { previewViewport: { width: 390, height: 844, [key]: value } });
      refusal(() => parseCanvasDocument(input), 400);
    }
  });

  it('accepts the documented board and returns a detached copy', () => {
    const input = board();
    const parsed = parseCanvasDocument(input);
    expect(parsed).toEqual(input);
    expect(parsed).not.toBe(input);
    expect(canvasEdgeKind(parsed.edges[0]!)).toBe('link');
    expect(canvasEdgeKind(parsed.edges[1]!)).toBe('link');
  });

  it('preserves unknown node types and extra keys round-trip', () => {
    const input = {
      ...board(),
      extra: { keep: true },
      nodes: [
        ...board().nodes,
        { id: 'p1', type: 'sheet-cell', position: { x: 1, y: 2 }, data: { cell: 'A1' }, future: [1, 2] },
      ],
      edges: [{ id: 'e1', source: 'home', target: 'p1', kind: 'sequence', weight: 3 }],
    };
    const text = serializeCanvasDocument(input);
    expect(text.endsWith('\n')).toBe(true);
    expect(parseCanvasText(text)).toEqual(input);
  });

  it('enforces node, edge and id rules', () => {
    refusal(() => parseCanvasDocument({ ...board(), version: 2 }), 400);
    refusal(() => parseCanvasDocument({ ...board(), nodes: [{ ...board().nodes[0], id: 'bad id' }] }), 400);
    refusal(() => parseCanvasDocument({ ...board(), nodes: [...board().nodes, board().nodes[0]] }), 400);
    refusal(() => parseCanvasDocument({ ...board(), edges: [{ id: 'e', source: 'home', target: 'nope' }] }), 400);
    refusal(() => parseCanvasDocument({ ...board(), edges: [...board().edges, board().edges[0]] }), 400);
    refusal(
      () => parseCanvasDocument({ ...board(), edges: [{ id: 'e', source: 'home', target: 's1', kind: 'x' }] }),
      400,
    );
    refusal(() => parseCanvasDocument({ ...board(), nodes: [{ ...board().nodes[3], type: 'Bad_Type' }] }), 400);
    refusal(() => parseCanvasDocument({ ...board(), nodes: [{ ...board().nodes[3], label: 'x'.repeat(201) }] }), 400);
    refusal(() => parseCanvasDocument({ ...board(), nodes: [{ ...board().nodes[3], text: 'x'.repeat(4001) }] }), 400);
    refusal(
      () =>
        parseCanvasDocument({
          ...board(),
          nodes: [{ id: 'a', type: 'artifact', position: { x: 0, y: 0 } }],
          edges: [],
        }),
      400,
    );
    refusal(
      () =>
        parseCanvasDocument({
          ...board(),
          nodes: [{ id: 's', type: 'story', position: { x: 0, y: 0 }, ref: { projectPath: 'a' } }],
          edges: [],
        }),
      400,
    );
    refusal(() => parseCanvasDocument({ ...board(), viewport: { x: 0, y: 0, zoom: Number.POSITIVE_INFINITY } }), 400);
    refusal(
      () =>
        parseCanvasDocument({
          ...board(),
          nodes: [{ id: 'n', type: 'note', position: { x: Number.NaN, y: 0 } }],
          edges: [],
        }),
      400,
    );
  });

  it('keeps comment threads and edge sides, and refuses threads on missing anchors', () => {
    const message = { author: 'person', body: 'Split this into two pages', createdAt: '2026-11-25T00:00:00.000Z' };
    const comment = (id: string, anchor: object) => ({ id, anchor, status: 'open', messages: [message] });
    const input = {
      ...board(),
      edges: [{ ...board().edges[0], sourceHandle: 'right', targetHandle: 'left' }, board().edges[1]],
      comments: [
        comment('c1', { kind: 'node', nodeId: 'home' }),
        comment('c2', { kind: 'edge', edgeId: 'e1' }),
        comment('c3', { kind: 'point', x: 10, y: 20, detachedFrom: 'Plan' }),
      ],
    };
    expect(parseCanvasText(serializeCanvasDocument(input))).toEqual(input);
    const withComments =
      (...comments: object[]) =>
      () =>
        parseCanvasDocument({ ...board(), comments });
    refusal(withComments(comment('c1', { kind: 'node', nodeId: 'gone' })), 400);
    refusal(withComments(comment('c1', { kind: 'edge', edgeId: 'gone' })), 400);
    refusal(withComments(comment('c1', { kind: 'point', x: Number.NaN, y: 0 })), 400);
    refusal(
      withComments(comment('c1', { kind: 'point', x: 0, y: 0 }), comment('c1', { kind: 'point', x: 1, y: 1 })),
      400,
    );
    refusal(withComments({ ...comment('c1', { kind: 'point', x: 0, y: 0 }), messages: [] }), 400);
    refusal(withComments({ ...comment('c1', { kind: 'point', x: 0, y: 0 }), status: 'done' }), 400);
    refusal(withComments(comment('c1', { kind: 'point', x: 0, y: 0, detachedFrom: 'x'.repeat(201) })), 400);
    refusal(
      withComments({
        ...comment('c1', { kind: 'point', x: 0, y: 0 }),
        messages: [{ ...message, body: 'x'.repeat(2001) }],
      }),
      400,
    );
    refusal(() => parseCanvasDocument({ ...board(), edges: [{ ...board().edges[0], sourceHandle: 'middle' }] }), 400);
  });
  it('caps node and edge counts, plugin data and file size', () => {
    const nodes = Array.from({ length: CANVAS_MAX_NODES + 1 }, (_, index) => ({
      id: `n${index}`,
      type: 'note',
      position: { x: 0, y: 0 },
    }));
    refusal(() => parseCanvasDocument({ version: 1, nodes, edges: [] }), 400);
    const edges = Array.from({ length: CANVAS_MAX_EDGES + 1 }, (_, index) => ({
      id: `e${index}`,
      source: 'n0',
      target: 'n1',
    }));
    refusal(() => parseCanvasDocument({ version: 1, nodes: nodes.slice(0, 2), edges }), 400);
    refusal(
      () =>
        parseCanvasDocument({
          version: 1,
          nodes: [{ id: 'n', type: 'x', position: { x: 0, y: 0 }, data: 'd'.repeat(17 * 1024) }],
          edges: [],
        }),
      413,
    );
    refusal(() => parseCanvasText(' '.repeat(CANVAS_MAX_BYTES + 1)), 413);
    refusal(() => parseCanvasText('{not json'), 400);
    const big = {
      version: 1,
      nodes: nodes.slice(0, 400).map((node) => ({ ...node, data: 'd'.repeat(3000) })),
      edges: [],
    };
    refusal(() => serializeCanvasDocument(big), 413);
  });

  it('admits only workspace-relative, artifact and space reference paths', () => {
    for (const ok of ['docs/home.md', 'artifact:frames/a.mp4', '@space:team_1/notes/a.md'])
      expect(isCanvasReferencePath(ok), ok).toBe(true);
    for (const bad of [
      '/etc/passwd',
      '../secret.md',
      'docs/../../x',
      'docs\\x.md',
      'file:///etc/passwd',
      'https://example.com/a.png',
      'C:/x',
      'docs/a\0.md',
      'artifact:../x',
      'artifact:/abs',
      '@space:/x',
      '@space:id',
      '@space:bad id/x',
      '',
      './a',
      'a//b',
    ])
      expect(isCanvasReferencePath(bad), JSON.stringify(bad)).toBe(false);
    refusal(
      () =>
        parseCanvasDocument({
          version: 1,
          nodes: [{ id: 'a', type: 'artifact', position: { x: 0, y: 0 }, ref: { path: '../x' } }],
          edges: [],
        }),
      400,
    );
  });
});
