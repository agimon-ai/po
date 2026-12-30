import { describe, expect, it } from 'vitest';

import { fitScale, renderBoardHtml, resolveExportSelection } from '../../src/services/canvasExport/renderBoardHtml';
import { edgeRoute, type CanvasBoardDocument } from '../../src/types/canvasBoard';

const board: CanvasBoardDocument = {
  version: 1,
  nodes: [
    { id: 'a', type: 'note', position: { x: 0, y: 0 }, text: '<script>alert(1)</script>' },
    {
      id: 'b',
      type: 'story',
      position: { x: 600, y: 0 },
      ref: { storyPath: 'src/Home.stories.tsx', storyExport: 'Default' },
    },
    { id: 'c', type: 'story', position: { x: 0, y: 1000 } },
  ],
  edges: [
    { id: 'e1', source: 'a', target: 'b', label: 'Go & see', kind: 'flow' },
    { id: 'e2', source: 'b', target: 'c', kind: 'sequence' },
  ],
};

describe('resolveExportSelection', () => {
  it('frames the padded cards, a node subset, or an area as given', () => {
    expect(resolveExportSelection(board, { padding: 40 }).bounds).toEqual({ x: -40, y: -40, width: 960, height: 1280 });
    const subset = resolveExportSelection(board, { nodeIds: ['b', 'a'], padding: 0 });
    expect(subset.nodes.map((node) => node.id)).toEqual(['b', 'a']);
    expect(subset.bounds).toEqual({ x: 0, y: 0, width: 880, height: 200 });
    const area = resolveExportSelection(board, { area: { x: 500, y: -10, width: 200, height: 50 }, padding: 40 });
    expect(area.nodes.map((node) => node.id)).toEqual(['b']);
    expect(area.bounds).toEqual({ x: 500, y: -10, width: 200, height: 50 });
  });

  it('refuses both selectors, unknown ids, and an empty board', () => {
    expect(() =>
      resolveExportSelection(board, { area: { x: 0, y: 0, width: 1, height: 1 }, nodeIds: ['a'], padding: 0 }),
    ).toThrow(/not both/u);
    expect(() => resolveExportSelection(board, { nodeIds: ['zz'], padding: 0 })).toThrow(/zz/u);
    expect(() => resolveExportSelection({ ...board, nodes: [] }, { padding: 0 })).toThrow(/no cards/u);
  });
});

describe('fitScale', () => {
  it('keeps the requested scale unless a side or the pixel budget is exceeded', () => {
    expect(fitScale({ x: 0, y: 0, width: 1000, height: 1000 }, 2)).toBe(2);
    expect(fitScale({ x: 0, y: 0, width: 10_000, height: 100 }, 1)).toBeCloseTo(0.8192);
    expect(fitScale({ x: 0, y: 0, width: 8000, height: 8000 }, 1) * 8000).toBeLessThanOrEqual(Math.sqrt(32_000_000));
  });
});

describe('renderBoardHtml', () => {
  it('escapes board text, locks the page down, and draws only edges between drawn cards', () => {
    const selection = resolveExportSelection(board, { nodeIds: ['a', 'b'], padding: 40 });
    const { html, width, height } = renderBoardHtml({
      document: board,
      selection,
      scale: 0.5,
      themeCss: '',
      content: new Map([['b', { image: 'data:image/png;base64,AAAA' }]]),
    });
    expect([width, height]).toEqual([480, 140]);
    expect(html).toContain("default-src 'none'");
    expect(html).not.toContain('<script');
    expect(html).toContain('&#60;script&#62;');
    expect(html).toContain('Go &#38; see');
    expect(html).toContain('src="data:image/png;base64,AAAA"');
    expect(html).toContain('src/Home.stories.tsx &#62; Default');
    expect(html.match(/marker-end/gu)).toHaveLength(1);
  });
});

describe('edgeRoute', () => {
  const boxes = new Map([
    ['a', { x: 0, y: 0, width: 100, height: 50 }],
    ['b', { x: 300, y: 200, width: 100, height: 50 }],
  ]);

  it('runs an elbow between facing sides, a straight line for a sequence, and nothing for a missing card', () => {
    expect(edgeRoute({ source: 'a', target: 'b' }, boxes)).toEqual([
      { x: 100, y: 25 },
      { x: 200, y: 25 },
      { x: 200, y: 225 },
      { x: 300, y: 225 },
    ]);
    expect(edgeRoute({ source: 'a', target: 'b', kind: 'sequence' }, boxes)).toEqual([
      { x: 100, y: 25 },
      { x: 300, y: 225 },
    ]);
    expect(edgeRoute({ source: 'a', target: 'b', sourceHandle: 'bottom', targetHandle: 'left' }, boxes)).toEqual([
      { x: 50, y: 50 },
      { x: 50, y: 225 },
      { x: 300, y: 225 },
    ]);
    expect(edgeRoute({ source: 'a', target: 'gone' }, boxes)).toBeUndefined();
  });

  it('dashes link connectors, including those with no kind, and draws flows solid', () => {
    const document: CanvasBoardDocument = {
      ...board,
      edges: [
        { id: 'e1', source: 'a', target: 'b', kind: 'flow' },
        { id: 'e2', source: 'b', target: 'c' },
        { id: 'e3', source: 'a', target: 'c', kind: 'link' },
      ],
    };
    const { html } = renderBoardHtml({
      document,
      selection: resolveExportSelection(document, { padding: 0 }),
      scale: 1,
      themeCss: '',
      content: new Map(),
    });
    expect(html.match(/<path class="link" d=/gu)).toHaveLength(2);
    expect(html.match(/<path d="[^"]*" marker-end/gu)).toHaveLength(1);
    expect(html).toContain('svg path.link { stroke-dasharray: 5 5; }');
  });
});
