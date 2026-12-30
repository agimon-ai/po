import { describe, expect, expectTypeOf, it } from 'vitest';

import {
  buildCanvasView,
  commentTitle,
  connectNodes,
  connectTargets,
  previewSummary,
  relabelNode,
  relationAnnouncement,
  relationChip,
  relationSpoken,
  relationSummary,
  removeEdge,
  threadPrompt,
  updateEdge,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/canvasView';
import type { CanvasDocument } from '../../src/schemas/canvasDocument';
import {
  addComment,
  boardBounds,
  nearestFreeSpot,
  resolveNodeOverlaps,
  canvasNodeTitle,
  detachComments,
  removeComment,
  updateComment,
  type CanvasBoardDocument,
} from '../../src/types/canvasBoard';

const at = (x: number) => ({ x, y: 0 });

const pageMap: CanvasDocument = {
  version: 1,
  title: 'Checkout',
  nodes: [
    {
      id: 'home',
      type: 'story',
      position: at(0),
      label: 'Home',
      ref: { projectPath: 'app', storyPath: 'Home.stories.tsx' },
    },
    { id: 'pay', type: 'frame', position: at(600), label: 'Payment', ref: { path: 'shots/pay.png' } },
    { id: 'cart', type: 'artifact', position: at(300), label: 'Checkout', ref: { path: 'docs/cart.md' } },
    { id: 'idea', type: 'note', position: at(900), text: '\nTry Apple Pay\nlater' },
    { id: 'help', type: 'artifact', position: at(1200), ref: { path: 'artifact:help/faq.md' } },
    { id: 'faq', type: 'artifact', position: at(1500), label: 'FAQ', ref: { path: 'docs/faq.md' } },
  ],
  edges: [
    { id: 'e1', source: 'home', target: 'cart', label: 'Buy', kind: 'sequence' },
    { id: 'e2', source: 'cart', target: 'pay', kind: 'sequence' },
    { id: 'e3', source: 'help', target: 'faq', kind: 'flow' },
    { id: 'e4', source: 'pay', target: 'home', label: 'Done' },
  ],
};

describe('canvasView', () => {
  it('keeps the shared board types in step with the schema', () => {
    expectTypeOf<CanvasDocument>().toExtend<CanvasBoardDocument>();
    expectTypeOf<CanvasBoardDocument>().toExtend<CanvasDocument>();
  });

  const view = buildCanvasView(pageMap);

  it('collects outgoing and incoming relations per node', () => {
    expect(view.nodes.cart?.incoming).toEqual([
      { edgeId: 'e1', kind: 'sequence', label: 'Buy', nodeId: 'home', title: 'Home' },
    ]);
    expect(view.nodes.cart?.outgoing).toEqual([{ edgeId: 'e2', kind: 'sequence', nodeId: 'pay', title: 'Payment' }]);
    expect(view.nodes.pay?.outgoing[0]).toMatchObject({ kind: 'link', label: 'Done', nodeId: 'home' });
  });

  it('groups connected components in reading order and keeps loose nodes last', () => {
    expect(view.groups.map((group) => [group.nodeIds, group.edgeCount, group.isolated])).toEqual([
      [['home', 'cart', 'pay'], 3, false],
      [['help', 'faq'], 1, false],
      [['idea'], 0, true],
    ]);
    expect(view.groups[0]?.summary).toBe('Home → Checkout → Payment');
    expect(view.groups[1]?.summary).toBe('faq.md → FAQ');
  });

  it('numbers sequence chains with the label leaving each step', () => {
    expect(view.sequences).toEqual([
      {
        number: 1,
        summary: 'Home → Checkout → Payment',
        steps: [
          { nodeId: 'home', title: 'Home', edgeId: 'e1', label: 'Buy' },
          { nodeId: 'cart', title: 'Checkout', edgeId: 'e2' },
          { nodeId: 'pay', title: 'Payment' },
        ],
      },
    ]);
  });

  it('orders a pure cycle from its earliest board node', () => {
    const cycle = buildCanvasView({
      version: 1,
      nodes: [
        { id: 'b', type: 'note', position: at(0), text: 'B' },
        { id: 'a', type: 'note', position: at(1), text: 'A' },
      ],
      edges: [
        { id: 'x', source: 'a', target: 'b' },
        { id: 'y', source: 'b', target: 'a' },
      ],
    });
    expect(cycle.groups[0]?.nodeIds).toEqual(['b', 'a']);
    expect(cycle.title).toBe('Untitled board');
  });

  it('titles nodes from label, story, path, note text, then id', () => {
    expect(
      canvasNodeTitle({ id: 's', type: 'story', position: at(0), ref: { storyExport: 'Empty', storyPath: 'a/B.tsx' } }),
    ).toBe('Empty');
    expect(canvasNodeTitle({ id: 's', type: 'story', position: at(0), ref: { storyPath: 'a/B.tsx' } })).toBe('B.tsx');
    expect(canvasNodeTitle({ id: 'p', type: 'artifact', position: at(0), ref: { path: '@space:team/x/y.png' } })).toBe(
      'y.png',
    );
    expect(view.nodes.idea?.title).toBe('Try Apple Pay');
    expect(canvasNodeTitle({ id: 'bare', type: 'widget', position: at(0) })).toBe('bare');
  });

  it('bounds cards by stored size, else the default for their type', () => {
    expect(boardBounds([])).toBeUndefined();
    expect(
      boardBounds([
        { type: 'note', position: { x: -100, y: -50 } },
        { type: 'story', position: { x: 300, y: 0 }, size: { width: 400, height: 300 } },
      ]),
    ).toEqual({ x: -100, y: -50, width: 800, height: 350 });
  });

  it('moves only the cards a resize newly overlaps, nearest free spot first', () => {
    const card = (id: string, x: number, y = 0, size = { width: 100, height: 100 }) => ({
      id,
      type: 'artifact',
      position: { x, y },
      size,
    });
    const before = [card('a', 0), card('b', 120), card('c', 0, 0)];
    // a grows over b; c already sat on a, so that stack stays.
    const after = [card('a', 0, 0, { width: 200, height: 100 }), card('b', 120), card('c', 0, 0)];
    const resolved = resolveNodeOverlaps(before, after, ['a']);
    expect(resolved.map((node) => [node.id, node.position])).toEqual([
      ['a', { x: 0, y: 0 }],
      ['b', { x: 120, y: -120 }],
      ['c', { x: 0, y: 0 }],
    ]);
    expect(resolveNodeOverlaps(before, after, ['a'])).toEqual(resolved);
    expect(resolveNodeOverlaps(before, before, ['a'])).toBe(before);
    // A board with no free spot in range puts the card just right of every card.
    const wall = card('a', -1000, -1000, { width: 2400, height: 2400 });
    const crowded = resolveNodeOverlaps([card('a', 0), card('b', 120)], [wall, card('b', 120)], ['a']);
    expect(crowded[1]?.position).toEqual({ x: 1416, y: 0 });
    expect(
      nearestFreeSpot({ x: 0, y: 0 }, { width: 10, height: 10 }, [{ ...wall.position, ...wall.size }]),
    ).toBeUndefined();
  });
  it('writes readable chips, summaries, and spoken relationships', () => {
    expect(relationSummary(['A', 'B', 'C', 'D', 'E', 'F'])).toBe('A → B → C → D +2 more');
    const [buy] = view.nodes.cart?.incoming ?? [];
    const [next] = view.nodes.cart?.outgoing ?? [];
    if (!buy || !next) throw new Error('missing relation');
    expect(relationChip(next, 'outgoing')).toBe('→ Payment');
    expect(relationChip({ ...next, label: 'Pay' }, 'outgoing')).toBe('→ Pay → Payment');
    expect(relationChip(buy, 'incoming')).toBe('← Home (Buy)');
    expect(relationChip({ ...buy, label: undefined }, 'incoming')).toBe('← Home');
    expect(relationSpoken(buy, 'incoming')).toBe('Comes from Home, labelled Buy');
    expect(relationSpoken(next, 'outgoing')).toBe('Leads to Payment');
    if (!view.nodes.cart || !view.nodes.idea) throw new Error('missing node');
    expect(relationAnnouncement(view.nodes.cart)).toBe(
      'Checkout, artifact. leads to Payment. comes from Home, labelled Buy.',
    );
    expect(relationAnnouncement(view.nodes.idea)).toBe('Try Apple Pay, note. not connected.');
  });

  it('summarises every preview kind', () => {
    const node = pageMap.nodes[3];
    if (!node) throw new Error('missing node');
    expect(previewSummary(node).excerpt).toBe('later');
    expect(previewSummary({ ...node, text: 'Try Apple Pay' })).toEqual({});
    expect(
      previewSummary(
        { ...node, label: 'Help centre' },
        { kind: 'text', text: '# Help centre\nAnswers for orders.', truncated: false },
      ),
    ).toEqual({ excerpt: 'Answers for orders.' });
    expect(
      previewSummary(
        { ...node, label: 'Help (beta)' },
        { kind: 'text', text: 'Help (beta): read me', truncated: false },
      ).excerpt,
    ).toBe('read me');
    expect(previewSummary({ ...node, text: undefined })).toEqual({});
    expect(
      previewSummary(node, {
        kind: 'video',
        src: { scope: 'artifacts', path: 'v.mp4' },
        mimeType: 'video/mp4',
        timeSeconds: 4,
      }),
    ).toEqual({ media: { scope: 'artifacts', path: 'v.mp4', kind: 'video', timeSeconds: 4 } });
    expect(
      previewSummary(node, { kind: 'image', src: { scope: 'workspace', path: 'a.png' }, mimeType: 'image/png' }),
    ).toEqual({
      media: { scope: 'workspace', path: 'a.png', kind: 'image' },
    });
    expect(previewSummary(node, { kind: 'text', text: 'x'.repeat(300), truncated: true }).excerpt).toHaveLength(160);
    expect(previewSummary(node, { kind: 'text', text: '# Help\n## More\nBody #1', truncated: false }).excerpt).toBe(
      'Help More Body #1',
    );
    expect(previewSummary(node, { kind: 'table', rows: [['a', 'b'], ['c']], truncated: false }).excerpt).toBe(
      'a, b; c',
    );
    expect(previewSummary(node, { kind: 'slides', titles: ['One', 'Two'], truncated: false }).excerpt).toBe('One, Two');
    expect(previewSummary(node, { kind: 'html', html: '<h1>Hi</h1><p>there</p>', truncated: false }).excerpt).toBe(
      'Hi there',
    );
    expect(previewSummary(node, { kind: 'custom', type: 'sheet', data: {} }).excerpt).toBe('sheet');
    expect(previewSummary(node, { kind: 'unavailable', reason: 'Missing file' })).toEqual({
      unavailable: 'Missing file',
    });
  });

  it('edits relationships without touching positions or unknown keys', () => {
    const base = { ...pageMap, nodes: pageMap.nodes.map((node) => ({ ...node, extra: 1 })) } as CanvasDocument;
    const renamed = relabelNode(base, 'cart', '  Basket ');
    expect(renamed.nodes[2]).toEqual({ ...base.nodes[2], label: 'Basket' });
    expect(relabelNode(base, 'cart', ' ').nodes[2]).not.toHaveProperty('label');
    const linked = connectNodes(base, { source: 'idea', target: 'pay', label: ' Later ', kind: 'flow' });
    expect(linked.edges.at(-1)).toEqual({ id: 'edge-1', source: 'idea', target: 'pay', label: 'Later', kind: 'flow' });
    const twice = connectNodes(linked, { source: 'idea', target: 'home', kind: 'link' });
    expect(twice.edges.at(-1)).toEqual({ id: 'edge-2', source: 'idea', target: 'home' });
    expect(removeEdge(twice, 'e4').edges.map((edge) => edge.id)).toEqual(['e1', 'e2', 'e3', 'edge-1', 'edge-2']);
    expect(twice.nodes).toBe(base.nodes);
    expect(connectTargets(view, 'cart').map((node) => node.id)).toEqual(['home', 'pay', 'idea', 'help', 'faq']);
  });

  it('keeps comment threads through replies, resolution and removed anchors', () => {
    const say = (body: string, author: 'person' | 'po' = 'person') => ({
      author,
      body,
      createdAt: '2026-11-25T00:00:00Z',
    });
    const first = addComment(pageMap, { kind: 'node', nodeId: 'pay' }, say('Split this'));
    const second = addComment(first.document, { kind: 'edge', edgeId: 'e1' }, say('Rename'), 'asked');
    expect([first.id, second.id]).toEqual(['comment-1', 'comment-2']);
    const replied = updateComment(second.document, 'comment-1', { status: 'replied', message: say('Done', 'po') });
    expect(replied.comments?.[0]).toMatchObject({
      status: 'replied',
      messages: [{ body: 'Split this' }, { body: 'Done' }],
    });
    expect(updateComment(replied, 'nope', { status: 'resolved' })).toBe(replied);

    // Removing the Payment card moves its thread to where the card sat; e1 survives, so its thread stays put.
    expect(detachComments(replied, ['pay']).comments?.map((comment) => comment.anchor)).toEqual([
      { kind: 'point', x: 600, y: 0, detachedFrom: 'Payment' },
      { kind: 'edge', edgeId: 'e1' },
    ]);
    expect(removeEdge(replied, 'e1').comments?.[1]?.anchor).toEqual({
      kind: 'point',
      x: 150,
      y: 0,
      detachedFrom: 'Buy',
    });
    expect(detachComments(replied, ['faq'])).toBe(replied);
    expect(removeComment(replied, 'comment-1').comments?.map((comment) => comment.id)).toEqual(['comment-2']);
    expect(addComment(removeComment(replied, 'comment-1'), { kind: 'point', x: 0, y: 0 }, say('Again')).id).toBe(
      'comment-1',
    );
  });

  it('names where a thread hangs and builds the prompt Ask Po sends', () => {
    expect(commentTitle(pageMap, { kind: 'node', nodeId: 'pay' })).toBe('On Payment');
    expect(commentTitle(pageMap, { kind: 'edge', edgeId: 'e1' })).toBe('On Buy');
    expect(commentTitle(pageMap, { kind: 'edge', edgeId: 'e2' })).toBe('On Checkout to Payment');
    expect(commentTitle(pageMap, { kind: 'point', x: 1, y: 2 })).toBe('Board note');
    expect(commentTitle(pageMap, { kind: 'point', x: 1, y: 2, detachedFrom: 'Plan' })).toBe('Was on Plan');
    expect(commentTitle(pageMap, { kind: 'node', nodeId: 'gone' })).toBe('On gone');

    const say = (body: string, author: 'person' | 'po') => ({ author, body, createdAt: '2026-11-25T00:00:00Z' });
    const onCard = addComment(pageMap, { kind: 'node', nodeId: 'pay' }, say('Split this', 'person'), 'asked');
    const answered = updateComment(onCard.document, onCard.id, { message: say('Which half?', 'po') });
    expect(threadPrompt(answered, onCard.id, 'artifact:maps/checkout.canvas.json')).toBe(
      [
        'Comment thread comment-1 on the board artifact:maps/checkout.canvas.json, on the card "Payment" (node pay):',
        '',
        'Person: Split this',
        'Po: Which half?',
        '',
        'Do what the thread asks on the board, then answer in the thread with canvas.reply({ path: "artifact:maps/checkout.canvas.json", threadId: "comment-1", body }).',
      ].join('\n'),
    );
    const left = addComment(
      pageMap,
      { kind: 'point', x: 10.4, y: 20.6, detachedFrom: 'Plan' },
      say('Bring it back', 'person'),
    );
    expect(threadPrompt(left.document, left.id, 'b.canvas.json')).toContain(
      'on the board point (10, 21), where "Plan" was before it was removed:',
    );
    const onEdge = addComment(pageMap, { kind: 'edge', edgeId: 'e2' }, say('Label it', 'person'));
    expect(threadPrompt(onEdge.document, onEdge.id, 'b.canvas.json')).toContain(
      'on the connector "Checkout to Payment" (edge e2):',
    );
    expect(threadPrompt(pageMap, 'missing', 'b.canvas.json')).toBeUndefined();
  });

  it('edits a connector label and kind in place, keeping its id, sides and threads', () => {
    const drawn = connectNodes(pageMap, { source: 'idea', target: 'faq', label: 'Ask', sourceHandle: 'right' });
    const { document: commented } = addComment(
      drawn,
      { kind: 'edge', edgeId: 'edge-1' },
      { author: 'person', body: 'Why?', createdAt: '2026-01-01T00:00:00.000Z' },
    );
    const flowed = updateEdge(commented, 'edge-1', { label: ' Answer ', kind: 'flow' });
    expect(flowed.edges.at(-1)).toEqual({
      id: 'edge-1',
      source: 'idea',
      target: 'faq',
      label: 'Answer',
      kind: 'flow',
      sourceHandle: 'right',
    });
    expect(flowed.comments).toBe(commented.comments);
    expect(updateEdge(flowed, 'edge-1', { kind: 'link' }).edges.at(-1)).toEqual({
      id: 'edge-1',
      source: 'idea',
      target: 'faq',
      label: 'Answer',
      sourceHandle: 'right',
    });
    expect(updateEdge(flowed, 'edge-1', { label: ' ' }).edges.at(-1)).not.toHaveProperty('label');
  });

  it('keeps the sides a new connector was drawn between', () => {
    const next = connectNodes(pageMap, { source: 'idea', target: 'faq', sourceHandle: 'right', targetHandle: 'top' });
    expect(next.edges.at(-1)).toEqual({
      id: 'edge-1',
      source: 'idea',
      target: 'faq',
      sourceHandle: 'right',
      targetHandle: 'top',
    });
  });
});

it('translates computed board copy without changing document data or the agent prompt', () => {
  const translate = (key: string, _fallback: string, vars?: Readonly<Record<string, string | number>>) =>
    `${key}:${JSON.stringify(vars ?? {})}`;
  const board: CanvasDocument = {
    ...pageMap,
    title: '',
    comments: [
      {
        id: 'thread',
        status: 'open',
        anchor: { kind: 'node', nodeId: 'home' },
        messages: [{ author: 'person', body: 'Keep this text', createdAt: '2026-01-01T00:00:00Z' }],
      },
    ],
  };
  const before = JSON.stringify(board);
  const prompt = threadPrompt(board, 'thread', 'board.canvas.json');
  const translated = buildCanvasView(board, translate);
  expect(translated.title).toBe('infiniteCanvas.ui.untitledBoard:{}');
  expect(translated.nodes.home?.title).toBe('Home');
  expect(commentTitle(board, { kind: 'node', nodeId: 'home' }, translate)).toContain('"target":"Home"');
  expect(relationAnnouncement(translated.nodes.home!, translate)).toContain('infiniteCanvas.ui.outgoingRelations');
  expect(threadPrompt(board, 'thread', 'board.canvas.json')).toBe(prompt);
  expect(JSON.stringify(board)).toBe(before);
});
