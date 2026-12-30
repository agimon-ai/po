/// <reference types="node" />
import { createRequire } from 'node:module';

import type { WebPluginSlotProps } from '@agimon-ai/po-core/web';
import { renderPlugin } from '@agimon-ai/po-web-dashboard/testing';
import { act, createElement, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ArtifactMoveAction } from '../../src/extensions/workspaces/sessions/(frontend)/_components/ArtifactMoveAction';
import {
  ArtifactMoveNoticeBar,
  ArtifactPreviewPanel,
  useArtifactMove,
} from '../../src/extensions/workspaces/sessions/(frontend)/_components/ArtifactPreviewPanel';
import { moveArtifactToSpace } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/artifactsApi';
import { artifactMoveNotice, artifacts } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/artifactsStore';
import { artifactTabId } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/artifactView';

const { move, list, session } = vi.hoisted(() => ({ move: vi.fn(), list: vi.fn(), session: vi.fn() }));
vi.mock('../../generated/client', () => ({ api: { session } }));
const requireFixture = createRequire(new URL('../../../../clients/po-web/package.json', import.meta.url));
const { JSDOM } = requireFixture('jsdom') as {
  JSDOM: new (html: string) => { window: Window & typeof globalThis };
};
const item = { path: 'brief.md', name: 'brief.md', size: 2, modifiedAt: 100 };
const spaces = [
  { id: 'personal', label: 'Personal' },
  { id: 'team', label: 'Team' },
];
const props = {
  sessionId: 's1',
  openTransientTab: vi.fn(),
  closeTransientTab: vi.fn(),
  slotData: () => [],
} as unknown as WebPluginSlotProps;

beforeEach(() => {
  vi.clearAllMocks();
  artifacts.reset();
  artifactMoveNotice.reset();
  session.mockReturnValue({ move, list });
});

describe('moving a session file into a space', () => {
  it('keeps the server name clash message, names the space, and returns partial move details', async () => {
    move.mockResolvedValueOnce({ ok: false, status: 409, error: 'Team already has a file with this name.' });
    await expect(moveArtifactToSpace('s1', item.path, 'team')).rejects.toThrow(
      'Team already has a file with this name.',
    );
    expect(move).toHaveBeenLastCalledWith({ body: { path: item.path, space: 'team' } });
    move.mockResolvedValueOnce({
      ok: true,
      data: { path: item.path, reference: '@space:personal/brief.md', partial: 'kept' },
    });
    expect((await moveArtifactToSpace('s1', item.path)).partial).toBe('kept');
    expect(move).toHaveBeenLastCalledWith({ body: { path: item.path } });
  });

  it('marks only the pressed destination as moving, names the file and offers each space', () => {
    const result = renderPlugin(ArtifactMoveAction, {
      label: 'brief.md',
      spaces,
      pendingSpace: 'team',
      error: 'Refused.',
      onMove: () => {},
    });
    expect(result.html).toContain('disabled');
    expect(result.includes('brief.md will be available in every session.')).toBe(true);
    expect(result.includes('Links to it from this session stop working.')).toBe(true);
    expect(result.includes('Moving...')).toBe(true);
    expect(result.includes('Move to Personal')).toBe(true);
    expect(result.includes('Refused.')).toBe(true);
    const single = renderPlugin(ArtifactMoveAction, { spaces: spaces.slice(0, 1), onMove: () => {} });
    expect(single.includes('Move to Personal')).toBe(true);
    expect(renderPlugin(ArtifactMoveAction, { spaces, onMove: () => {} }).includes('Move to a space')).toBe(true);
  });

  it('offers moves only for listed session files while a space is available', () => {
    artifacts.update('s1', () => ({ loaded: true, items: [item], spaces }));
    for (const scope of ['artifacts', 'temporary'] as const) {
      const result = renderPlugin(ArtifactPreviewPanel, { ...props, sessionId: 's1', path: item.path, scope });
      expect(result.error).toBeUndefined();
      expect(result.html.includes('Move to a space')).toBe(scope === 'artifacts');
    }
    artifacts.update('s1', () => ({ loaded: true, items: [item] }));
    const without = renderPlugin(ArtifactPreviewPanel, { ...props, sessionId: 's1', path: item.path });
    expect(without.html).not.toContain('Move to');
  });

  it.each([false, true])(
    'sends one request for a double press and shows the notice before the refresh answers (partial %s)',
    async (partial) => {
      const dom = new JSDOM('<div id="root"></div>');
      for (const name of ['window', 'document', 'HTMLElement', 'Node'] as const) vi.stubGlobal(name, dom.window[name]);
      vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
      artifacts.update('s1', () => ({ loaded: true, items: [item], spaces }));
      // The refresh never answers, so anything shown came from the move itself.
      list.mockReturnValue(new Promise(() => {}));
      move.mockResolvedValue({
        ok: true,
        data: { path: item.path, reference: '@space:team/brief.md', ...(partial ? { partial: 'kept' } : {}) },
      });
      const openPage = vi.fn();
      const movement: { current?: ReturnType<typeof useArtifactMove> } = {};
      function Probe() {
        const current = useArtifactMove(props);
        useEffect(() => {
          movement.current = current;
        });
        return createElement(ArtifactMoveNoticeBar, { sessionId: 's1', openPage });
      }
      const root = createRoot(dom.window.document.getElementById('root')!);
      try {
        await act(async () => root.render(createElement(Probe)));
        await act(async () => {
          void movement.current!.move(item.path, 'team');
          void movement.current!.move(item.path, 'team');
        });
        expect(move).toHaveBeenCalledTimes(1);
        expect(list).toHaveBeenCalled();
        const text = dom.window.document.body.textContent ?? '';
        expect(text).toContain(partial ? 'brief.md is in Team. The session copy was kept.' : 'Moved brief.md to Team.');
        expect(vi.mocked(props.closeTransientTab).mock.calls.length > 0).toBe(!partial);
        if (!partial) expect(props.closeTransientTab).toHaveBeenCalledWith(artifactTabId('s1', item.path));
        const [openInSpace, dismiss] = [...dom.window.document.querySelectorAll('button')];
        await act(async () => openInSpace!.click());
        expect(openPage).toHaveBeenCalledWith('space', '@space:team/brief.md');
        await act(async () => dismiss!.click());
        expect(dom.window.document.body.textContent).toBe('');
      } finally {
        act(() => root.unmount());
        dom.window.close();
        vi.unstubAllGlobals();
      }
    },
  );
});
