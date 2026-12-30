/// <reference lib="dom" />
// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const calls = vi.hoisted(() => ({ session: vi.fn(), boards: vi.fn(), create: vi.fn() }));
vi.mock('../../generated/client.native', () => ({ api: { session: calls.session } }));
vi.mock('react-native-unistyles', () => ({
  StyleSheet: {
    create: (fn: unknown) =>
      typeof fn === 'function'
        ? fn({
            colors: {},
            fontFamily: { sans: 'sans', mono: 'mono' },
            fontSize: { xs: 11, sm: 13, base: 14 },
            borderRadius: { sm: 4, md: 8 },
            spacing: (n: number) => n * 4,
          })
        : fn,
  },
}));
vi.mock('react-native', () => ({
  View: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  Text: ({ children }: { children?: ReactNode }) => createElement('span', null, children),
  Pressable: (props: Record<string, unknown>) =>
    createElement(
      'button',
      {
        'aria-label': props.accessibilityLabel as string | undefined,
        onClick: props.onPress as (() => void) | undefined,
      },
      props.children as ReactNode,
    ),
}));
vi.mock('@agimon-ai/po-native-components', () => ({
  Badge: ({ children }: { children?: ReactNode }) => createElement('span', { 'data-badge': 'true' }, children),
  Button: ({
    children,
    onPress,
    accessibilityLabel,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    accessibilityLabel?: string;
  }) => createElement('button', { 'aria-label': accessibilityLabel, onClick: onPress }, children),
  EmptyState: ({ title }: { title: string }) => createElement('div', null, title),
  InfoStrip: ({ message, actionLabel, onAction }: { message: string; actionLabel?: string; onAction?: () => void }) =>
    createElement(
      'div',
      { role: 'alert' },
      message,
      actionLabel ? createElement('button', { onClick: onAction }, actionLabel) : null,
    ),
  PlusIcon: () => null,
  fontOf: () => 'sans',
}));

import {
  CanvasBoardsPanelNative,
  NewCanvasActionNative,
  sessionCanvasBoardsNativeApi,
} from '../../src/extensions/workspaces/sessions/(frontend)/_components/CanvasBoardsSource.native';

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.clearAllMocks();
});

const Group = ({ title, meta, children }: { title: string; meta?: string; children: ReactNode }) =>
  createElement(
    'section',
    { 'data-group': title, 'data-meta': meta },
    createElement('h3', null, title, meta ? ` (${meta})` : ''),
    children,
  );
const Row = ({ label, badge }: { label: string; badge?: ReactNode }) =>
  createElement('div', { 'data-row': label }, label, badge);
const Tile = () => null;

describe('CanvasBoardsSource.native', () => {
  it('uses the session boards route and retries create only on name collisions', async () => {
    calls.session.mockReturnValue({ boards: calls.boards, create: calls.create });
    const api = sessionCanvasBoardsNativeApi('owner-session');
    const signal = new AbortController().signal;
    calls.boards.mockResolvedValue({ ok: true, data: { boards: ['repo/a.canvas.json'] } });
    await expect(api.workspaceBoards(signal)).resolves.toEqual(['repo/a.canvas.json']);
    expect(calls.session).toHaveBeenCalledWith('owner-session');
    expect(calls.boards).toHaveBeenCalledWith({ signal });
    calls.boards.mockResolvedValueOnce({ ok: false, status: 503 });
    await expect(api.workspaceBoards()).rejects.toMatchObject({ status: 503, message: 'Could not list boards (503).' });

    const path = 'artifact:boards/untitled-board-2.canvas.json';
    calls.create.mockResolvedValueOnce({ ok: false, status: 409 }).mockResolvedValueOnce({ ok: true, data: { path } });
    await expect(api.newBoard(signal)).resolves.toBe(path);
    expect(calls.create.mock.calls.map(([request]) => request.body.path)).toEqual([
      'artifact:boards/untitled-board.canvas.json',
      path,
    ]);
    calls.create.mockResolvedValueOnce({ ok: false, status: 503 });
    await expect(api.newBoard(signal)).rejects.toMatchObject({ status: 503 });
    expect(calls.create).toHaveBeenCalledTimes(3);
  });
  it('renders This session, Temporary scratch (Read-only), and isolates Repository search failure with Retry', async () => {
    const workspaceBoards = vi
      .fn()
      .mockRejectedValueOnce(new Error('search down'))
      .mockResolvedValueOnce(['docs/architecture.canvas.json']);
    const api = { workspaceBoards, newBoard: vi.fn() };
    const openInAuthor = vi.fn();

    const items = [
      { path: 'boards/flow.canvas.json', name: 'flow.canvas.json', size: 100, modifiedAt: 2000 },
      { path: 'temporary:ux-journey.canvas.json', name: 'ux-journey.canvas.json', size: 80, modifiedAt: 3000 },
    ];

    await act(async () => {
      root.render(
        createElement(CanvasBoardsPanelNative, {
          sessionId: 's1',
          items,
          now: 4000,
          query: '',
          openInAuthor,
          Group,
          Tile,
          Row,
          api,
        }),
      );
    });

    // Session & Temporary scratch stay visible even when Repository search fails
    expect(host.querySelector('[data-group="This session"]')?.getAttribute('data-meta')).toBe('1');
    expect(host.querySelector('[data-group="Temporary scratch"]')?.getAttribute('data-meta')).toBe('1');
    expect(host.textContent).toContain('Read-only');
    expect(host.textContent).toContain("Couldn't list the repository's boards");

    const retryBtn = [...host.querySelectorAll('button')].find((b) => b.textContent === 'Retry');
    expect(retryBtn).toBeTruthy();
    await act(async () => retryBtn!.click());

    expect(host.querySelector('[data-group="Repository"]')?.getAttribute('data-meta')).toBe('1');
    const repoBtn = [...host.querySelectorAll('button')].find((b) => b.getAttribute('aria-label') === 'architecture');
    expect(repoBtn).toBeTruthy();
    await act(async () => repoBtn!.click());
    expect(openInAuthor).toHaveBeenCalledWith('docs/architecture.canvas.json');
  });

  it('creates a new canvas board and surfaces errors cleanly', async () => {
    const newBoard = vi
      .fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce('artifact:canvas/untitled-board-2.canvas.json');
    const openInAuthor = vi.fn();
    await act(async () => {
      root.render(
        createElement(NewCanvasActionNative, {
          sessionId: 's1',
          openInAuthor,
          api: { workspaceBoards: vi.fn(), newBoard },
        }),
      );
    });
    const btn = host.querySelector('button[aria-label="New canvas"]') as HTMLButtonElement;
    await act(async () => btn.click());
    expect(host.textContent).toContain('offline');
    expect(openInAuthor).not.toHaveBeenCalled();

    await act(async () => btn.click());
    expect(openInAuthor).toHaveBeenCalledWith('artifact:canvas/untitled-board-2.canvas.json');
  });
});
