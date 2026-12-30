import { describe, expect, it, vi } from 'vitest';

vi.mock('../../generated/client', () => ({ api: { session: vi.fn() } }));

import { CanvasApiError } from '../../src/dataTypes/CanvasApiError';
import {
  saveBoardCopy,
  type CanvasBoardApi,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/canvasBoardApi';
import {
  applyBoardHistory,
  boardSnapshot,
  resizeCanvasNode,
  fitCanvasNodeToMedia,
  resizeCanvasNodes,
  snapshotChanged,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/canvasBoardEdits';
import { canvasFailureReason } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/canvasView';
import { parseCanvasDocument } from '../../src/schemas/canvasDocument';
import { removeNodes, type CanvasBoardDocument } from '../../src/types/canvasBoard';

const SAY = { author: 'person' as const, body: 'Look here', createdAt: '2026-11-25T00:00:00Z' };
const BOARD: CanvasBoardDocument = {
  version: 1,
  title: 'Checkout',
  nodes: [
    { id: 'home', type: 'note', position: { x: 0, y: 0 }, text: 'Home' },
    { id: 'pay', type: 'note', position: { x: 400, y: 0 }, text: 'Pay' },
  ],
  edges: [{ id: 'edge-1', source: 'home', target: 'pay' }],
  comments: [
    { id: 'c-node', anchor: { kind: 'node', nodeId: 'pay' }, status: 'open', messages: [SAY] },
    { id: 'c-edge', anchor: { kind: 'edge', edgeId: 'edge-1' }, status: 'open', messages: [SAY] },
  ],
};

describe('removeNodes', () => {
  it('drops the cards and their connectors, and keeps their threads valid', () => {
    const next = removeNodes(BOARD, ['pay']);
    expect(next.nodes.map((node) => node.id)).toEqual(['home']);
    expect(next.edges).toEqual([]);
    expect(next.comments).toHaveLength(2);
    expect(() => parseCanvasDocument(next)).not.toThrow();
  });
});

describe('applyBoardHistory', () => {
  it('restores the shapes but keeps live threads, detaching any on shapes the snapshot lacks', () => {
    const before = boardSnapshot({ ...BOARD, nodes: [BOARD.nodes[0]!], edges: [] });
    const restored = applyBoardHistory(BOARD, before);
    expect(restored.nodes.map((node) => node.id)).toEqual(['home']);
    expect(restored.edges).toEqual([]);
    expect(restored.comments?.map((comment) => comment.id)).toEqual(['c-node', 'c-edge']);
    expect(() => parseCanvasDocument(restored)).not.toThrow();
  });

  it('counts only title, card and connector changes as an undo step', () => {
    expect(snapshotChanged(BOARD, { ...BOARD, comments: [] })).toBe(false);
    expect(snapshotChanged(BOARD, { ...BOARD, title: 'Other' })).toBe(true);
  });
});

describe('saveBoardCopy', () => {
  const api = (taken: number) => {
    let calls = 0;
    const create = vi.fn(async () => {
      calls += 1;
      if (calls <= taken) throw new CanvasApiError({ message: 'Taken.', status: 409 });
      return { sha256: 'sha' };
    });
    return { create } as unknown as CanvasBoardApi & { create: typeof create };
  };

  it('skips taken names and stops after twenty', async () => {
    await expect(saveBoardCopy(api(1), 'boards/a.canvas.json', BOARD)).resolves.toBe('boards/a-copy-2.canvas.json');
    await expect(saveBoardCopy(api(99), 'boards/a.canvas.json', BOARD)).rejects.toMatchObject({ status: 409 });
  });

  it('gives up at once on any other failure', async () => {
    const failing = { create: vi.fn(async () => Promise.reject(new CanvasApiError({ message: 'No.', status: 403 }))) };
    await expect(saveBoardCopy(failing as unknown as CanvasBoardApi, 'a.canvas.json', BOARD)).rejects.toMatchObject({
      status: 403,
    });
    expect(failing.create).toHaveBeenCalledTimes(1);
  });
});

describe('canvasFailureReason', () => {
  const t = (key: string) => key.split('.').at(-1) ?? key;
  it.each([
    [403, 'failureForbidden'],
    [404, 'failureMissing'],
    [413, 'failureTooLarge'],
    [422, 'failureInvalid'],
    [503, 'failureServer'],
    [undefined, 'failureNetwork'],
    [429, 'failureNetwork'],
    [418, 'failureOther'],
  ] as const)('maps %s to %s, never to server text', (status, key) => {
    expect(canvasFailureReason(status, t)).toBe(key);
  });
});

it('resizes only the target card and tracks size, reset, and title in history', () => {
  const size = { width: 220, height: 150 };
  const resized = resizeCanvasNode(BOARD, 'home', size);
  expect(resized.nodes[0]).toEqual({ ...BOARD.nodes[0], size });
  expect(resized.nodes[1]).toBe(BOARD.nodes[1]);
  expect(resizeCanvasNode(resized, 'home', { ...size })).toBe(resized);
  expect(resizeCanvasNode(resized, 'missing', size)).toBe(resized);
  const reset = resizeCanvasNode(resized, 'home', undefined);
  expect(reset.nodes[0]).not.toHaveProperty('size');
  const titled = { ...reset, title: 'New title' };
  expect(snapshotChanged(reset, titled)).toBe(true);
  const undone = applyBoardHistory(titled, boardSnapshot(resized));
  expect(undone).toMatchObject({ title: BOARD.title, nodes: resized.nodes });
  expect(applyBoardHistory(undone, boardSnapshot(titled))).toEqual(titled);
});

it('moves a card a resize newly covers, and one undo restores both', () => {
  const grown = resizeCanvasNodes(BOARD, [{ id: 'home', size: { width: 500, height: 140 }, position: { x: 0, y: 0 } }]);
  expect(grown.nodes[0]).toMatchObject({ size: { width: 500, height: 140 } });
  expect(grown.nodes[1]?.position).not.toEqual(BOARD.nodes[1]?.position);
  expect(applyBoardHistory(grown, boardSnapshot(BOARD)).nodes).toEqual(BOARD.nodes);
  expect(resizeCanvasNodes(BOARD, [{ id: 'home', size: undefined, position: { x: 0, y: 0 } }])).toBe(BOARD);
});

it('moves a card without pushing neighbours when its size stays the same', () => {
  const onTop = { ...BOARD.nodes[1]?.position } as { x: number; y: number };
  const moved = resizeCanvasNodes(BOARD, [{ id: 'home', size: BOARD.nodes[0]?.size, position: onTop }]);
  expect(moved.nodes[0]?.position).toEqual(onTop);
  expect(moved.nodes[1]).toBe(BOARD.nodes[1]);
});

it('fits a card still pointing at the measured reference, to a bounded height', () => {
  const ref = { path: 'shot.png' };
  const board: CanvasBoardDocument = {
    ...BOARD,
    nodes: [{ id: 'shot', type: 'image', position: { x: 0, y: 0 }, ref }],
  };
  expect(fitCanvasNodeToMedia(board, 'shot', ref, { width: 1000, height: 500 }).nodes[0]?.size).toEqual({
    width: 280,
    height: 140 + 56,
  });
  expect(fitCanvasNodeToMedia(board, 'shot', ref, { width: 1000, height: 1 }).nodes[0]?.size?.height).toBe(80 + 56);
  expect(fitCanvasNodeToMedia(board, 'shot', { path: 'other.png' }, { width: 10, height: 10 })).toBe(board);
  expect(fitCanvasNodeToMedia(board, 'shot', { path: 'shot.png', capture: 'x' }, { width: 10, height: 10 })).toBe(
    board,
  );
  expect(fitCanvasNodeToMedia(board, 'shot', ref, { width: 0, height: 10 })).toBe(board);
  const sized = resizeCanvasNode(board, 'shot', { width: 300, height: 300 });
  const fitted = fitCanvasNodeToMedia(sized, 'shot', ref, { width: 10, height: 10 });
  expect(fitted.nodes[0]?.size).toEqual({ width: 300, height: 356 });
  expect(fitCanvasNodeToMedia(fitted, 'shot', ref, { width: 10, height: 10 })).toBe(fitted);
  expect(
    fitCanvasNodeToMedia(
      sized,
      'shot',
      { ...ref, previewViewport: { width: 390, height: 844 } },
      { width: 390, height: 844 },
    ),
  ).toBe(sized);
});
