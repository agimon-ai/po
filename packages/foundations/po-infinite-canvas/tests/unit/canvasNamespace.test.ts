import type { PoCodemodeRun } from '@agimon-ai/po-core/codemode';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { CanvasFileError } from '../../src/dataTypes/CanvasFileError';
import { createCanvasNamespace, mutateCanvas } from '../../src/services/canvasNamespace';
import type { CanvasOutline } from '../../src/services/canvasNamespace/type';
import { createCanvasService } from '../../src/services/canvasService';
import type { PoInfiniteCanvasService } from '../../src/services/canvasService/type';
import { boxesOverlap, nodeBox, sequenceChains, type CanvasBoardDocument } from '../../src/types/canvasBoard';
import { SESSION_ID, board, canvasFixture, statusOf } from '../helpers/canvasFixture';

type Fixture = Awaited<ReturnType<typeof canvasFixture>>;
type Result<K extends keyof PoInfiniteCanvasService> = Awaited<ReturnType<PoInfiniteCanvasService[K]>>;
type Saved = Result<'create'>;
/** What each member answers, as the handlers in canvasNamespace/index.ts shape it; inputs stay unchecked on purpose. */
interface Members {
  create(input: unknown): Promise<Saved>;
  read(input: unknown): Promise<Result<'read'>>;
  outline(input: unknown): Promise<Saved & CanvasOutline>;
  addNodes(input: unknown): Promise<Saved & { ids: string[] }>;
  updateNode(input: unknown): Promise<Saved>;
  removeNodes(input: unknown): Promise<Saved & { removedEdges: string[] }>;
  connect(input: unknown): Promise<Saved & { id: string }>;
  disconnect(input: unknown): Promise<Saved & { removed: string[] }>;
  preview(input: unknown): Promise<Result<'previews'>>;
  reply(input: unknown): Promise<Saved>;
  exportImage(
    input: unknown,
  ): Promise<{ width: number; warnings?: string[]; images?: { data: string; mimeType: string }[] }>;
}
let fixture: Fixture;
let service: PoInfiniteCanvasService;
let available: boolean;

beforeEach(async () => {
  fixture = await canvasFixture();
  service = createCanvasService({
    invocation: { runExit: Effect.runPromiseExit },
    logger: fixture.logger,
    files: fixture.files,
    author: () => undefined,
  });
  available = true;
});
afterEach(async () => {
  await fixture.dispose();
});

function bind(overrides: Partial<PoCodemodeRun> = {}, target = service) {
  const cleanups: (() => void)[] = [];
  const controller = new AbortController();
  const namespace = createCanvasNamespace({
    sessionId: SESSION_ID,
    service: target,
    assertAvailable: () => {
      if (!available) throw new Error('gone');
    },
  });
  const members = namespace.bind({
    sessionId: SESSION_ID,
    signal: controller.signal,
    onDispose: (cleanup) => void cleanups.push(cleanup as () => void),
    ...overrides,
  } as PoCodemodeRun) as unknown as Members;
  return { namespace, members, controller, dispose: () => cleanups.forEach((cleanup) => cleanup()) };
}

const path = 'artifact:boards/map.canvas.json';

describe('canvas namespace', () => {
  it('counts code points and allows extension fields outside closed patch keys', async () => {
    const { members } = bind();
    const title = '🌲'.repeat(200);
    await members.create({ path, title, extra: true });
    await members.addNodes({ path, nodes: [{ type: 'note', id: 'n', label: undefined }] });
    await members.updateNode({ path, id: 'n', extra: true, patch: { ref: { plugin: true }, label: title } });
    const { document } = await members.read({ path });
    expect(document.nodes[0]).toMatchObject({ label: title, ref: { plugin: true } });
    await expect(members.updateNode({ path, id: 'n', patch: { label: title + 'a' } })).rejects.toThrow(TypeError);
  });

  it('declares every member, refuses another session, abort, disposal and bad input', async () => {
    const { namespace, members, controller, dispose } = bind();
    const names = Object.keys(members);
    expect(names).toEqual([
      'create',
      'read',
      'outline',
      'addNodes',
      'updateNode',
      'removeNodes',
      'connect',
      'disconnect',
      'preview',
      'reply',
      'exportImage',
    ]);
    for (const name of names) expect(namespace.declarations).toContain(`  ${name}(`);
    expect(Object.getPrototypeOf(members)).toBeNull();
    expect(namespace.summary.length).toBeLessThanOrEqual(600);
    expect(() => bind({ sessionId: 'other' })).toThrow('another session');
    await expect(members.read({})).rejects.toThrow(TypeError);
    await expect(members.addNodes({ path, nodes: [{ type: 'Bad Type' }] })).rejects.toThrow('/nodes/0/type');
    available = false;
    await expect(members.read({ path })).rejects.toThrow('gone');
    available = true;
    dispose();
    await expect(members.read({ path })).rejects.toThrow('disposed');
    const second = bind();
    second.controller.abort(new Error('aborted run'));
    await expect(second.members.read({ path })).rejects.toThrow('aborted run');
    controller.abort();
  });

  it('exports through the service and hands the PNG to image() as images', async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString('base64');
    const exporting = createCanvasService({
      invocation: { runExit: Effect.runPromiseExit },
      logger: fixture.logger,
      files: fixture.files,
      author: () => undefined,
      capture: () => ({ abiVersion: 1, captureHtml: async () => ({ png }) }),
    });
    const { members } = bind({}, exporting);
    await members.create({ path, document: board() });
    await expect(members.exportImage({ path, scale: 9 })).rejects.toThrow(TypeError);
    await expect(members.exportImage({ path, extraField: 'nope' })).rejects.toThrow(TypeError);
    const result = await members.exportImage({ path });
    expect(result.images).toEqual([{ data: png, mimeType: 'image/png' }]);
    expect(result.warnings).toBeUndefined();
  });

  it('builds a storyboard: create, auto-placed nodes, sequences, outline', async () => {
    const { members } = bind();
    const created = await members.create({ path, title: 'Storyboard' });
    expect(created.path).toBe(path);
    const first = await members.addNodes({
      path,
      nodes: [{ type: 'note', text: 'Anchor', position: { x: 100, y: 50 }, size: { width: 100, height: 100 } }],
    });
    const added = await members.addNodes({
      path,
      nodes: Array.from({ length: 5 }, (_, index) => ({ type: 'frame', ref: { path: `artifact:f${index}.png` } })),
    });
    expect(first.ids).toEqual(['note-1']);
    expect(added.ids).toEqual(['frame-1', 'frame-2', 'frame-3', 'frame-4', 'frame-5']);
    const { document } = await members.read({ path });
    const positions = document.nodes.slice(1).map((node: { position: unknown }) => node.position);
    expect(positions).toEqual([
      { x: 240, y: 50 },
      { x: 560, y: 50 },
      { x: 880, y: 50 },
      { x: 1200, y: 50 },
      { x: 240, y: 290 },
    ]);
    for (const [source, target] of [
      ['frame-1', 'frame-2'],
      ['frame-2', 'frame-3'],
      ['frame-4', 'frame-5'],
    ])
      await members.connect({ path, source, target, kind: 'sequence' });
    const link = await members.connect({ path, source: 'note-1', target: 'frame-1', label: 'Opens' });
    const outline = await members.outline({ path });
    expect(outline.sequences).toEqual([
      ['frame-1', 'frame-2', 'frame-3'],
      ['frame-4', 'frame-5'],
    ]);
    expect(outline.edges.find((edge: { id: string }) => edge.id === link.id)).toEqual({
      id: link.id,
      source: 'note-1',
      target: 'frame-1',
      label: 'Opens',
      kind: 'link',
    });
    expect(outline.nodes[0]).toEqual({ id: 'note-1', type: 'note' });
    expect(await statusOf(members.connect({ path, source: 'note-1', target: 'nope' }))).toBe(404);
    expect(await statusOf(members.connect({ path, id: link.id, source: 'note-1', target: 'frame-2' }))).toBe(409);
    expect(await statusOf(members.addNodes({ path, nodes: [{ id: 'note-1', type: 'note' }] }))).toBe(409);
  });

  it('places a mixed batch by real sizes, clear of every card, keeping explicit positions and input order', async () => {
    const { members } = bind();
    await members.create({ path, document: board() });
    const added = await members.addNodes({
      path,
      nodes: [
        { id: 'small', type: 'note', text: 'Unsized' },
        { id: 'big', type: 'frame', ref: { path: 'artifact:big.png' }, size: { width: 600, height: 400 } },
        { id: 'pinned', type: 'note', position: { x: 560, y: 0 } },
        { id: 'after', type: 'artifact', ref: { path: 'docs/after.md' } },
      ],
    });
    expect(added.ids).toEqual(['small', 'big', 'pinned', 'after']);
    const { document } = await members.read({ path });
    const nodes = document.nodes as CanvasBoardDocument['nodes'];
    expect(nodes.find((node) => node.id === 'pinned')?.position).toEqual({ x: 560, y: 0 });
    const boxes = nodes.map(nodeBox);
    for (const [index, box] of boxes.entries())
      for (const other of boxes.slice(index + 1)) expect(boxesOverlap(box, other, 0)).toBe(false);
  });

  it('puts an auto-placed card right of a pinned card that fills the search area, never on it', async () => {
    const { members } = bind();
    await members.create({ path, document: board() });
    const wall = { x: -4000, y: -4000, width: 9000, height: 9000 };
    const added = await members.addNodes({
      path,
      nodes: [
        { id: 'auto', type: 'note', text: 'Placed' },
        {
          id: 'wall',
          type: 'frame',
          ref: { path: 'artifact:wall.png' },
          position: { x: wall.x, y: wall.y },
          size: { width: wall.width, height: wall.height },
        },
      ],
    });
    expect(added.ids).toEqual(['auto', 'wall']);
    const { document } = await members.read({ path });
    const nodes = document.nodes as CanvasBoardDocument['nodes'];
    expect(nodes.find((node) => node.id === 'wall')?.position).toEqual({ x: wall.x, y: wall.y });
    const auto = nodes.find((node) => node.id === 'auto');
    if (!auto) throw new Error('auto card missing');
    expect(boxesOverlap(nodeBox(auto), wall, 0)).toBe(false);
  });

  it('moves a card a size patch newly covers, and leaves a position-only patch alone', async () => {
    const { members } = bind();
    await members.create({ path, document: board() });
    await members.updateNode({ path, id: 'a', patch: { size: { width: 400, height: 200 } } });
    let { document } = await members.read({ path });
    expect(document.nodes[0]).toMatchObject({ position: { x: 0, y: 0 }, size: { width: 400, height: 200 } });
    const moved = document.nodes[1].position;
    expect(moved).not.toEqual({ x: 300, y: 0 });
    expect(boxesOverlap(nodeBox(document.nodes[0]), nodeBox(document.nodes[1]), 0)).toBe(false);

    await members.updateNode({ path, id: 'a', patch: { position: moved } });
    ({ document } = await members.read({ path }));
    expect(document.nodes[1].position).toEqual(moved);
  });

  it('updates, disconnects and removes nodes with their edges', async () => {
    const { members } = bind();
    await members.create({ path, document: board() });
    await members.updateNode({ path, id: 'a', patch: { label: 'Home', position: { x: 5, y: 5 } } });
    await members.updateNode({ path, id: 'n', patch: { text: null, label: 'Empty' } });
    let { document } = await members.read({ path });
    expect(document.nodes[0]).toMatchObject({ label: 'Home', position: { x: 5, y: 5 } });
    expect(document.nodes[1].text).toBeUndefined();
    expect(await statusOf(members.updateNode({ path, id: 'zz', patch: { label: 'x' } }))).toBe(404);
    await expect(members.updateNode({ path, id: 'a', patch: { color: 'red' } })).rejects.toThrow(TypeError);

    await members.connect({ path, id: 'e2', source: 'n', target: 'a', kind: 'flow' });
    expect((await members.disconnect({ path, source: 'n', target: 'a' })).removed).toEqual(['e2']);
    expect(await statusOf(members.disconnect({ path, source: 'n' }))).toBe(400);
    await members.addNodes({ path, nodes: [{ id: 'c', type: 'note' }] });
    await members.connect({ path, id: 'e3', source: 'c', target: 'n' });
    const removed = await members.removeNodes({ path, ids: ['n'] });
    expect(removed.removedEdges).toEqual(['e', 'e3']);
    ({ document } = await members.read({ path }));
    expect(document.nodes.map((node: { id: string }) => node.id)).toEqual(['a', 'c']);
    expect(document.edges).toEqual([]);
    expect(await statusOf(members.removeNodes({ path, ids: ['n'] }))).toBe(404);
    expect((await members.disconnect({ path, ids: ['none'] })).removed).toEqual([]);
    expect((await members.preview({ path, nodeIds: ['a'] })).a).toMatchObject({ kind: 'unavailable' });
  });

  it('outlines open threads, lets Po reply, and moves threads off removed cards and connectors', async () => {
    const { members } = bind();
    const message = { author: 'person', body: 'Split this into two pages', createdAt: '2026-11-25T00:00:00.000Z' };
    await members.create({
      path,
      document: {
        ...board(),
        comments: [
          { id: 'c1', anchor: { kind: 'node', nodeId: 'n' }, status: 'asked', messages: [message] },
          { id: 'c2', anchor: { kind: 'edge', edgeId: 'e' }, status: 'open', messages: [message] },
          { id: 'c3', anchor: { kind: 'point', x: 1, y: 2 }, status: 'resolved', messages: [message] },
        ],
      },
    });
    expect((await members.outline({ path })).comments.map((comment: { id: string }) => comment.id)).toEqual([
      'c1',
      'c2',
    ]);

    await members.reply({ path, threadId: 'c1', body: 'Done: added Plan 2 and linked it' });
    await members.reply({ path, threadId: 'c2', body: 'Closed as asked', resolve: true });
    const threads = async () => (await members.read({ path })).document.comments ?? [];
    let [asked, closed] = await threads();
    expect(asked?.status).toBe('replied');
    expect(asked?.messages[1]).toMatchObject({ author: 'po', body: 'Done: added Plan 2 and linked it' });
    expect(Number.isNaN(Date.parse(asked?.messages[1]?.createdAt ?? ''))).toBe(false);
    expect(closed?.status).toBe('resolved');
    expect(await statusOf(members.reply({ path, threadId: 'nope', body: 'x' }))).toBe(404);
    await expect(members.reply({ path, threadId: 'c1', body: '' })).rejects.toThrow(TypeError);

    // Removing the note takes edge e with it; both threads keep their messages on a board point.
    await members.removeNodes({ path, ids: ['n'] });
    [asked, closed] = await threads();
    expect(asked?.anchor).toEqual({ kind: 'point', x: 300, y: 0, detachedFrom: 'n' });
    expect(closed?.anchor).toEqual({ kind: 'point', x: 150, y: 0, detachedFrom: 'Next' });
    expect(asked?.messages).toHaveLength(2);
  });
  it('fails an explicit stale expectedSha256 with 409 and retries an implicit conflict once', async () => {
    const { members } = bind();
    const created = await members.create({ path, document: board() });
    await members.updateNode({ path, id: 'a', patch: { label: 'Moved on' } });
    const stale = members.updateNode({ path, id: 'a', patch: { label: 'Mine' }, expectedSha256: created.sha256 });
    await expect(stale).rejects.toThrow('changed since expectedSha256');
    expect(await statusOf(members.removeNodes({ path, ids: ['a'], expectedSha256: created.sha256 }))).toBe(409);

    // A writer that lands between this edit's read and its save, once.
    let interrupts = 1;
    let elsewhere = 0;
    const racing: PoInfiniteCanvasService = {
      ...service,
      async write(target, document, expected, signal) {
        if (interrupts-- > 0) {
          const current = await service.read(target);
          await service.write(target, { ...current.document, title: `Elsewhere ${elsewhere++}` }, current.sha256);
        }
        return service.write(target, document, expected, signal);
      },
    };
    const retried = bind({}, racing).members;
    await retried.updateNode({ path, id: 'a', patch: { label: 'After retry' } });
    const { document } = await members.read({ path });
    expect(document.title).toBe('Elsewhere 0');
    expect(document.nodes[0].label).toBe('After retry');

    interrupts = 2;
    expect(await statusOf(retried.updateNode({ path, id: 'a', patch: { label: 'Twice' } }))).toBe(409);
    interrupts = 1;
    const current = await members.read({ path });
    expect(
      await statusOf(
        retried.updateNode({ path, id: 'a', patch: { label: 'Explicit' }, expectedSha256: current.sha256 }),
      ),
    ).toBe(409);
  });

  it('merges independent properties but never overwrites another writer or deletes their new edge', async () => {
    const { members } = bind();
    await members.create({ path, document: board() });
    const race = (interrupt: () => Promise<unknown>) => {
      let once = true;
      return bind(
        {},
        {
          ...service,
          async write(...args) {
            if (once) {
              once = false;
              await interrupt();
            }
            return service.write(...args);
          },
        },
      ).members;
    };
    const patch = (text: string) => ({ path, id: 'n', patch: { text } });
    const position = { x: 720, y: 250 };
    await race(() => members.updateNode({ path, id: 'n', patch: { position } })).updateNode(patch('First'));
    expect((await members.read({ path })).document.nodes[1]).toMatchObject({ position, text: 'First' });
    const edits = race(() => members.updateNode(patch('Human')));
    expect(await statusOf(edits.updateNode(patch('Agent')))).toBe(409);
    expect((await members.read({ path })).document.nodes[1]?.text).toBe('Human');
    const removal = race(() => members.connect({ path, source: 'n', target: 'a' }));
    expect(await statusOf(removal.removeNodes({ path, ids: ['n'] }))).toBe(409);
    expect((await members.read({ path })).document.edges).toHaveLength(2);
    const stale = race(() => members.removeNodes({ path, ids: ['n'] }));
    expect(await statusOf(stale.updateNode(patch('Lost')))).toBe(409);
  });

  it('passes non-conflict failures straight through', async () => {
    await expect(
      mutateCanvas(service, 'missing.canvas.json', undefined, undefined, () => undefined),
    ).rejects.toBeInstanceOf(CanvasFileError);
  });
});

describe('sequence chains', () => {
  const edge = (id: string, source: string, target: string, kind: 'sequence' | 'link' = 'sequence') => ({
    id,
    source,
    target,
    kind,
  });
  it('splits branches and cycles so every sequence edge appears in exactly one chain', () => {
    expect(
      sequenceChains([
        edge('1', 'a', 'b'),
        edge('2', 'b', 'c'),
        edge('3', 'b', 'd'),
        edge('4', 'x', 'y', 'link'),
        edge('5', 'p', 'q'),
        edge('6', 'q', 'p'),
      ]),
    ).toEqual([
      ['a', 'b', 'c'],
      ['b', 'd'],
      ['p', 'q'],
      ['q', 'p'],
    ]);
  });
});
