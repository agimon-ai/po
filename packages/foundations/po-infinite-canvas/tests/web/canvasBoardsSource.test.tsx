// @vitest-environment jsdom
import type { FileItem } from '@agimon-ai/po-web-components';
import { act, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';

const client = vi.hoisted(() => ({ files: vi.fn(), newBoard: vi.fn() }));
vi.mock('@agimon-ai/po-web-security/browser', () => ({ browserTransport: { fetch: vi.fn() } }));
vi.mock('../../generated/client', () => ({ api: { session: () => client } }));

import { CanvasApiError } from '../../src/dataTypes/CanvasApiError';
import {
  CanvasBoardsPanel,
  NewCanvasAction,
} from '../../src/extensions/workspaces/sessions/(frontend)/_components/CanvasBoardsSource';
import {
  sessionCanvasBoardsApi,
  type CanvasBoardsApi,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/canvasBoardApi';
import { boardName, workspaceBoards } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/canvasBoardList';
import { canvasBoardsEmpty } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/canvasBoardsEmptyStore';
import { canvasChanges } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/canvasChangedStore';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

async function render(node: ReactNode) {
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(node));
  return container;
}

const Group = ({ title, children }: { title: string; children: ReactNode }) =>
  createElement('section', { 'aria-label': title }, children);
const Row = ({ label }: { item: FileItem; label: string }) => createElement('span', null, label);

describe('workspaceBoards', () => {
  it('keeps board files matching the search, sorted, with name and folder', () => {
    const paths = ['b/Launch.canvas.json', 'notes.md', 'a/page-map.canvas.json', 'root.canvas.json'];
    expect(workspaceBoards(paths, '').map((board) => board.path)).toEqual([
      'a/page-map.canvas.json',
      'b/Launch.canvas.json',
      'root.canvas.json',
    ]);
    expect(workspaceBoards(paths, ' launch ')).toEqual([{ path: 'b/Launch.canvas.json', name: 'Launch', folder: 'b' }]);
    expect(workspaceBoards(paths, 'root')[0]?.folder).toBe('');
  });

  it('names a temporary board without its prefix', () => {
    expect(boardName('temporary:map.canvas.json')).toBe('map');
    expect(boardName('temporary:canvas/ux-plugins.canvas.json')).toBe('ux-plugins');
  });
});

describe('sessionCanvasBoardsApi', () => {
  it('searches the host for board files and starts boards in the configured folder', async () => {
    client.files.mockResolvedValue({ ok: true, data: { files: ['a.canvas.json', 'a.canvas.json.bak'] } });
    client.newBoard.mockResolvedValue({ ok: true, data: { path: 'artifact:canvas/untitled-board.canvas.json' } });
    const api = sessionCanvasBoardsApi('s1');
    await expect(api.workspaceBoards()).resolves.toEqual(['a.canvas.json']);
    expect(client.files).toHaveBeenCalledWith(expect.objectContaining({ query: { q: '.canvas.json' } }));
    await expect(api.newBoard()).resolves.toBe('artifact:canvas/untitled-board.canvas.json');
    expect(client.newBoard).toHaveBeenCalledWith(expect.objectContaining({ body: {} }));
  });
});

describe('CanvasBoardsPanel', () => {
  const api = (boards: string[]): CanvasBoardsApi => ({
    workspaceBoards: vi.fn(async () => boards),
    newBoard: vi.fn(),
  });
  const props = {
    sessionId: 's1',
    now: 0,
    query: '',
    Group,
    Tile: () => null,
    Row,
  };

  it('lists session boards through Row and opens repository boards in Author', async () => {
    const openInAuthor = vi.fn();
    const items = [{ path: 'canvas/flow.canvas.json', name: 'flow.canvas.json', size: 1, modifiedAt: 0 }];
    const view = await render(
      createElement(CanvasBoardsPanel, { ...props, items, openInAuthor, api: api(['docs/map.canvas.json']) }),
    );
    expect(view.querySelector('section[aria-label="This session"]')?.textContent).toBe('flow');
    const board = view.querySelector<HTMLButtonElement>('button[aria-label="map, in docs"]');
    await act(async () => board?.click());
    expect(openInAuthor).toHaveBeenCalledWith('docs/map.canvas.json');
  });

  it('says how to start when there are no boards, and skips the repository without Author', async () => {
    const empty = await render(
      createElement(CanvasBoardsPanel, { ...props, items: [], openInAuthor: vi.fn(), api: api([]) }),
    );
    const startText = 'No boards yetA board maps pages and storyboards on one canvas.New canvas';
    expect(empty.textContent).toBe(startText);
    // The section header's New steps back while the empty state offers it.
    expect(canvasBoardsEmpty.select(canvasBoardsEmpty.store.state, props.sessionId)).toBe(true);
    const noAuthor = api(['docs/map.canvas.json']);
    const bare = await render(createElement(CanvasBoardsPanel, { ...props, items: [], api: noAuthor }));
    expect(bare.textContent).toBe(startText);
    expect(noAuthor.workspaceBoards).not.toHaveBeenCalled();
  });

  it('shows a calm, translated failure without the raw server text, and retries', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const failing: CanvasBoardsApi = {
      workspaceBoards: vi
        .fn()
        .mockRejectedValueOnce(new CanvasApiError({ message: 'The session files route answered 503.', status: 503 }))
        .mockResolvedValueOnce([]),
      newBoard: vi.fn(),
    };
    const view = await render(
      createElement(CanvasBoardsPanel, {
        ...props,
        items: [{ path: 'canvas/flow.canvas.json', name: 'flow.canvas.json', size: 1, modifiedAt: 0 }],
        openInAuthor: vi.fn(),
        api: failing,
      }),
    );
    const alert = view.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain('The workspace search is unavailable right now.');
    expect(view.textContent).not.toContain('503');
    const retry = [...view.querySelectorAll('button')].find((button) => button.textContent === 'Try again');
    await act(async () => retry?.click());
    expect(failing.workspaceBoards).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });
  it('ignores temporary: board change notifications when updating repository boards', async () => {
    canvasChanges.reset();
    const view = await render(
      createElement(CanvasBoardsPanel, {
        ...props,
        items: [],
        openInAuthor: vi.fn(),
        api: api(['docs/a.canvas.json']),
      }),
    );
    await act(async () =>
      canvasChanges.update('s1', () => ({ path: 'temporary:mindmap.canvas.json', sha256: 'sha-1', sequence: 1 })),
    );
    await act(async () =>
      canvasChanges.update('s1', () => ({ path: 'docs/b.canvas.json', sha256: 'sha-2', sequence: 2 })),
    );
    const labels = [...view.querySelectorAll('button')].map((node) => node.getAttribute('aria-label'));
    expect(labels).toContain('b, in docs');
    expect(labels.some((label) => label?.includes('mindmap'))).toBe(false);
    canvasChanges.reset();
  });
});

describe('NewCanvasAction', () => {
  it('opens the new board, and keeps a failure beside the button', async () => {
    const openInAuthor = vi.fn();
    const newBoard = vi
      .fn()
      .mockResolvedValueOnce('artifact:canvas/untitled-board.canvas.json')
      .mockRejectedValueOnce(new Error('canvas.directory is outside the workspace.'));
    const view = await render(
      createElement(NewCanvasAction, { sessionId: 's1', openInAuthor, api: { workspaceBoards: vi.fn(), newBoard } }),
    );
    const button = () => [...view.querySelectorAll('button')].find((node) => node.textContent?.includes('New canvas'));
    await act(async () => button()?.click());
    expect(openInAuthor).toHaveBeenCalledWith('artifact:canvas/untitled-board.canvas.json');
    await act(async () => button()?.click());
    expect(view.querySelector('[role="alert"]')?.textContent).toContain('canvas.directory is outside the workspace.');
  });
});
