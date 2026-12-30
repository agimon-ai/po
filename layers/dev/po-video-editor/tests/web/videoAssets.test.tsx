import { browserTransport } from '@agimon-ai/po-web-security/browser';
// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  CopyPathButton,
  VideoImportFlow,
  VideoProjectBar,
} from '../../src/extensions/workspaces/sessions/(frontend)/fill/_components/VideoAssets';
import { mapTransportKey } from '../../src/extensions/workspaces/sessions/(frontend)/fill/_lib/transportKeys';
import {
  basenameOf,
  listSessionArtifactMedia,
  parseArtifactDrop,
  searchWorkspaceMedia,
} from '../../src/extensions/workspaces/sessions/(frontend)/fill/_lib/videoAssetsApi';
import { filterMediaCandidates } from '../../src/extensions/workspaces/sessions/(frontend)/fill/_lib/videoFilter';
import { searchRepositoryVideos } from '../../src/extensions/workspaces/sessions/(frontend)/fill/_lib/videoProjectsApi';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('VideoAssets import flow, filter, transport keys, and drop parsing', () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it('parses same-session media drops and rejects foreign-session or non-media payloads', () => {
    expect(parseArtifactDrop(JSON.stringify({ sessionId: 's1', reference: 'artifact:hero.png' }), 's1')).toEqual({
      kind: 'accept',
      source: 'artifact:hero.png',
      targetName: 'hero.png',
    });
    expect(parseArtifactDrop(JSON.stringify({ sessionId: 's2', reference: 'artifact:hero.png' }), 's1')).toEqual({
      kind: 'foreign',
    });
    expect(parseArtifactDrop(JSON.stringify({ sessionId: 's1', reference: 'temporary:hero.png' }), 's1')).toEqual({
      kind: 'ignore',
    });
    expect(parseArtifactDrop(JSON.stringify({ sessionId: 's1', reference: 'artifact:page.svg' }), 's1')).toEqual({
      kind: 'ignore',
    });
    expect(parseArtifactDrop('not-json', 's1')).toEqual({ kind: 'ignore' });
  });

  it('filters full media candidates before capping', () => {
    const items = Array.from({ length: 12 }, (_, idx) => ({
      path: `img-${idx}.png`,
      name: idx === 11 ? 'special-hero.png' : `img-${idx}.png`,
    }));
    const full = filterMediaCandidates(items, '', 8);
    expect(full.items).toHaveLength(8);
    expect(full.truncated).toBe(true);
    const late = filterMediaCandidates([...items, { path: '.hidden.png' }, { path: 'noext' }], 'special', 8);
    expect(late.items).toHaveLength(1);
    expect(late.items[0]?.path).toBe('img-11.png');
  });

  it('maps keyboard transport keys and ignores modifiers and interactive controls', () => {
    const stage = document.createElement('div');
    const button = document.createElement('button');
    const input = document.createElement('input');
    const key = (k: string, extra: Partial<{ shiftKey: boolean; ctrlKey: boolean; target: EventTarget }> = {}) => ({
      key: k,
      shiftKey: extra.shiftKey ?? false,
      ctrlKey: extra.ctrlKey ?? false,
      metaKey: false,
      altKey: false,
      target: extra.target ?? stage,
    });
    expect(mapTransportKey(key(' '), 12)).toEqual({ type: 'togglePlay' });
    expect(mapTransportKey(key('k'), 12)).toEqual({ type: 'togglePlay' });
    expect(mapTransportKey(key('ArrowLeft'), 12)).toEqual({ type: 'seekBy', delta: -1 });
    expect(mapTransportKey(key('ArrowLeft', { shiftKey: true }), 12)).toEqual({ type: 'seekBy', delta: -5 });
    expect(mapTransportKey(key('ArrowRight'), 12)).toEqual({ type: 'seekBy', delta: 1 });
    expect(mapTransportKey(key('ArrowRight', { shiftKey: true }), 12)).toEqual({ type: 'seekBy', delta: 5 });
    expect(mapTransportKey(key(' ', { target: { isContentEditable: true } as unknown as EventTarget }), 12)).toBeNull();
    expect(mapTransportKey(key('m'), 12)).toEqual({ type: 'toggleMute' });
    expect(mapTransportKey(key('Home'), 12)).toEqual({ type: 'seekTo', time: 0 });
    expect(mapTransportKey(key('End'), 12)).toEqual({ type: 'seekTo', time: 12 });
    expect(mapTransportKey(key('x'), 12)).toBeNull();
    expect(mapTransportKey(key(' ', { ctrlKey: true }), 12)).toBeNull();
    expect(mapTransportKey(key(' ', { target: button }), 12)).toBeNull();
    expect(mapTransportKey(key('ArrowRight', { target: input }), 12)).toBeNull();
  });

  it('renders picker with per-source error isolation, copying, conflict with suggestion, and error states', async () => {
    const onSelect = vi.fn();
    const onConfirm = vi.fn();
    const onClose = vi.fn();
    await act(async () =>
      root.render(
        <VideoImportFlow
          compositionPath="artifact:videos/demo/demo.hyperframes.html"
          flow={{
            step: 'picker',
            query: '',
            artifactItems: [
              { source: 'artifact:hero.png', path: 'hero.png', name: 'hero.png', scope: 'artifact', size: 1024 },
            ],
            workspaceItems: [],
            workspaceError: 'Search timed out',
          }}
          onSelectCandidate={onSelect}
          onClose={onClose}
        />,
      ),
    );
    expect(document.body.textContent).toContain('hero.png');
    expect(document.body.textContent).toContain('Search timed out');

    await act(async () =>
      root.render(
        <VideoImportFlow
          compositionPath="artifact:videos/demo/demo.hyperframes.html"
          flow={{ step: 'copying', source: 'artifact:hero.png', targetName: 'hero.png' }}
        />,
      ),
    );
    expect(document.body.textContent).toContain('Copying');

    await act(async () =>
      root.render(
        <VideoImportFlow
          compositionPath="artifact:videos/demo/demo.hyperframes.html"
          flow={{ step: 'conflict', source: 'artifact:hero.png', targetName: 'hero.png', suggestedName: 'hero-2.png' }}
          onConfirmImport={onConfirm}
          onClose={onClose}
        />,
      ),
    );
    const suggestedBtn = [...document.body.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('hero-2.png'),
    );
    await act(async () => suggestedBtn?.click());
    expect(onConfirm).toHaveBeenCalledWith('artifact:hero.png', 'hero-2.png');

    await act(async () =>
      root.render(
        <VideoImportFlow
          compositionPath="artifact:videos/demo/demo.hyperframes.html"
          flow={{ step: 'error', message: 'Unsupported file type' }}
          onClose={onClose}
        />,
      ),
    );
    expect(document.body.textContent).toContain('Unsupported file type');
  });

  it('offers safe exit when 409 conflict has no suggestedName and supports idempotent retry on lost response', async () => {
    const onConfirm = vi.fn();
    const onClose = vi.fn();
    await act(async () =>
      root.render(
        <VideoImportFlow
          compositionPath="artifact:videos/demo/demo.hyperframes.html"
          flow={{ step: 'conflict', source: 'artifact:hero.png', targetName: 'hero.png' }}
          onConfirmImport={onConfirm}
          onClose={onClose}
        />,
      ),
    );
    expect(document.body.textContent).toContain('hero.png');
    const cancelBtn = [...document.body.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Cancel');
    expect(cancelBtn).toBeDefined();

    await act(async () =>
      root.render(
        <VideoImportFlow
          compositionPath="artifact:videos/demo/demo.hyperframes.html"
          flow={{ step: 'lost_response', source: 'artifact:hero.png', targetName: 'hero.png' }}
          onConfirmImport={onConfirm}
          onClose={onClose}
        />,
      ),
    );
    const retryBtn = [...document.body.querySelectorAll('button')].find((b) => b.textContent?.includes('Retry'));
    expect(retryBtn).toBeDefined();
    await act(async () => retryBtn?.click());
    expect(onConfirm).toHaveBeenCalledWith('artifact:hero.png', 'hero.png');
  });

  it('renders project bar with assets drawer, CopyPathButton feedback, and already_in_project receipt', async () => {
    const onToggle = vi.fn();
    const onOpenAdd = vi.fn();
    await act(async () =>
      root.render(
        <>
          <VideoProjectBar
            compositionPath="artifact:videos/demo/demo.hyperframes.html"
            assets={[
              {
                name: 'hero.png',
                href: 'assets/hero.png',
                path: 'artifact:videos/demo/assets/hero.png',
                kind: 'image',
                size: 2048,
                updatedAt: '2026-12-06T00:00:00Z',
              },
            ]}
            assetsTruncated
            drawerOpen
            onToggleDrawer={onToggle}
            onOpenAddArtifact={onOpenAdd}
          />
          <CopyPathButton value="assets/hero.png" />
        </>,
      ),
    );
    expect(container.textContent).toContain('Assets (1)');
    expect(container.textContent).toContain('assets/hero.png');

    // CopyPathButton copied and failed feedback.
    const writeText = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('denied'));
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const copyBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('Copy path'));
    await act(async () => copyBtn?.click());
    expect(container.textContent).toContain('Copied');
    await act(async () => copyBtn?.click());
    expect(container.textContent).toContain('Copy failed');

    // Project bar loading, error, and empty drawer states.
    await act(async () =>
      root.render(
        <VideoProjectBar
          compositionPath="artifact:videos/demo/demo.hyperframes.html"
          assets={[]}
          assetsLoading
          drawerOpen
          onToggleDrawer={onToggle}
          onOpenAddArtifact={onOpenAdd}
        />,
      ),
    );
    expect(container.textContent).toContain('Loading project assets');
    await act(async () =>
      root.render(
        <VideoProjectBar
          compositionPath="artifact:videos/demo/demo.hyperframes.html"
          assets={[]}
          assetsError="offline"
          drawerOpen
          onToggleDrawer={onToggle}
          onOpenAddArtifact={onOpenAdd}
        />,
      ),
    );
    expect(container.textContent).toContain('offline');

    // Picker keyboard navigation and candidate selection.
    const onSelect = vi.fn();
    const onQuery = vi.fn();
    await act(async () =>
      root.render(
        <VideoImportFlow
          compositionPath="artifact:videos/demo/demo.hyperframes.html"
          flow={{
            step: 'picker',
            query: '',
            artifactItems: [{ source: 'artifact:a.png', path: 'a.png', name: 'a.png', scope: 'artifact', size: 100 }],
            workspaceItems: [{ source: 'media/b.mp4', path: 'media/b.mp4', name: 'b.mp4', scope: 'workspace' }],
            artifactError: 'art err',
            workspaceLoading: true,
          }}
          onQueryChange={onQuery}
          onSelectCandidate={onSelect}
        />,
      ),
    );
    const searchInput = document.body.querySelector('input[role="combobox"]') as HTMLInputElement | null;
    if (searchInput) {
      await act(async () => {
        searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
        searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
        searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      });
    }
    const option = document.body.querySelector('[role="option"]') as HTMLElement | null;
    await act(async () => option?.click());
    expect(onSelect).toHaveBeenCalled();

    const onAskPoToPlace = vi.fn();
    await act(async () =>
      root.render(
        <VideoImportFlow
          compositionPath="artifact:videos/demo/demo.hyperframes.html"
          flow={{
            step: 'receipt',
            result: {
              status: 'already_in_project',
              name: 'hero.png',
              href: 'assets/hero.png',
              path: 'artifact:videos/demo/assets/hero.png',
              source: 'artifact:videos/demo/assets/hero.png',
              kind: 'image',
              size: 2048,
            },
          }}
          onAskPoToPlace={onAskPoToPlace}
        />,
      ),
    );
    expect(document.body.textContent).toContain('assets/hero.png');
    const askBtn = [...document.body.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Ask Po to place'),
    );
    expect(askBtn).toBeDefined();
    await act(async () => askBtn?.click());
    expect(onAskPoToPlace).toHaveBeenCalledWith({ href: 'assets/hero.png', name: 'hero.png' });
  });

  it('lists session artifact media, searches workspace media, and searches repository videos', async () => {
    const { bindSessionApiWorkspace } = await import('@agimon-ai/po-core/web');
    bindSessionApiWorkspace(() => 'w1');
    const fetchSpy = vi.spyOn(browserTransport, 'fetch');
    fetchSpy.mockResolvedValueOnce(
      Response.json({
        items: [
          { path: 'older.png', size: 100, modifiedAt: 1 },
          { path: 'newer.mp4', size: 200, modifiedAt: 2 },
          { path: 'skip.svg', size: 50, modifiedAt: 3 },
        ],
      }),
    );
    const artifacts = await listSessionArtifactMedia('s1');
    expect(artifacts.ok).toBe(true);
    if (artifacts.ok) expect(artifacts.items.map((i) => i.name)).toEqual(['newer.mp4', 'older.png']);

    fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({ error: 'nope' }), { status: 500 }));
    const artFail = await listSessionArtifactMedia('s1');
    expect(artFail.ok).toBe(false);

    fetchSpy.mockResolvedValueOnce(Response.json({ files: ['media/a.png', 'media/', 'readme.md'] }));
    const ws = await searchWorkspaceMedia('s1', 'a');
    expect(ws.ok).toBe(true);
    if (ws.ok) expect(ws.items.map((i) => i.path)).toEqual(['media/a.png']);

    fetchSpy.mockRejectedValueOnce(new Error('offline'));
    const wsErr = await searchWorkspaceMedia('s1', 'a');
    expect(wsErr.ok).toBe(false);

    fetchSpy.mockResolvedValueOnce(
      Response.json({
        files: [
          'videos/a/a.hyperframes.html',
          'videos/a/a.hyperframes.html',
          'videos/a/a.hyperframes.html/',
          'videos/a/a.hyperframes.html.bak',
        ],
      }),
    );
    const repo = await searchRepositoryVideos('s1');
    expect(repo.ok).toBe(true);
    if (repo.ok) expect(repo.items.map((i) => i.path)).toEqual(['videos/a/a.hyperframes.html']);

    fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({ error: 'down' }), { status: 503 }));
    const repoFail = await searchRepositoryVideos('s1');
    expect(repoFail.ok).toBe(false);

    expect(basenameOf('artifact:sub/hero.png')).toBe('hero.png');
    expect(basenameOf('hero.png')).toBe('hero.png');
    fetchSpy.mockRestore();
  });
});
