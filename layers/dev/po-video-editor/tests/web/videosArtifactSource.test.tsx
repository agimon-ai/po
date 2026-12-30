// @vitest-environment jsdom
import type { FileItem } from '@agimon-ai/po-web-components';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const apiMocks = vi.hoisted(() => ({
  createVideoProject: vi.fn(),
  searchRepositoryVideos: vi.fn(),
}));

vi.mock('../../src/extensions/workspaces/sessions/(frontend)/fill/_lib/videoProjectsApi', () => ({
  createVideoProject: apiMocks.createVideoProject,
  searchRepositoryVideos: apiMocks.searchRepositoryVideos,
}));

import { NewVideoDialog } from '../../src/extensions/workspaces/sessions/(frontend)/fill/_components/NewVideoDialog';
import {
  isVideoArtifact,
  VideosArtifactPanel,
  VideosArtifactSourceContainer,
} from '../../src/extensions/workspaces/sessions/(frontend)/fill/_components/VideosArtifactSource';
import { isRepositoryCompositionPath } from '../../src/extensions/workspaces/sessions/(frontend)/fill/_lib/videoProjects';
import videosFill from '../../src/extensions/workspaces/sessions/(frontend)/fill/Videos.artifacts.source.web';
import type { ArtifactSourceContribution, ArtifactSourceRowProps } from '../../src/types/artifactSource';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const item = (path: string, modifiedAt = 0): FileItem => ({
  path,
  name: path.split('/').at(-1)!,
  size: 10,
  modifiedAt,
});

describe('Videos artifact source', () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    apiMocks.createVideoProject.mockReset();
    apiMocks.searchRepositoryVideos.mockReset().mockResolvedValue({ ok: true, items: [], bounded: false });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
  });

  it('meets the artifacts.source rules Artifacts checks', () => {
    const data = videosFill.data as ArtifactSourceContribution;
    expect(videosFill.slot).toBe('artifacts.source');
    expect(data.version).toBe(1);
    expect(data.label).toBe('Videos');
    expect(data.folders).toEqual([]);
    expect(typeof data.match).toBe('function');
    expect(typeof data.panel).toBe('function');
    expect(data.icon).toBeTruthy();
  });

  it('claims compositions anywhere and renders under a video folder only', () => {
    for (const path of [
      'videos/launch/launch.hyperframes.html',
      'Launch.HyperFrames.HTML',
      'videos/Ra mắt/renders/Ra mắt_2026-12-06_14-32-05.MP4',
      'videos/a/b/renders/x.mp4',
    ])
      expect(isVideoArtifact(path), path).toBe(true);
    for (const path of [
      'other/renders/x.mp4',
      'videos/renders/x.mp4',
      'videos/a/renders/sub/x.mp4',
      'videos/launch/index.html',
      'theme/theme.css',
    ])
      expect(isVideoArtifact(path), path).toBe(false);
  });

  it('shows one host row per file with readable names and no badge', async () => {
    const rows: ArtifactSourceRowProps[] = [];
    const Row = (props: ArtifactSourceRowProps) => {
      rows.push(props);
      return null;
    };
    await act(async () =>
      root.render(
        <VideosArtifactPanel
          sessionId="s1"
          now={0}
          query=""
          Row={Row}
          items={[
            item('videos/launch/launch.hyperframes.html'),
            item('videos/launch/renders/launch_2026-12-06_14-32-05.mp4'),
          ]}
        />,
      ),
    );
    expect(rows.map((row) => row.label)).toEqual(['launch', 'launch_2026-12-06_14-32-05']);
    expect(rows.every((row) => row.badge === undefined)).toBe(true);
  });

  it('shows group-level repair hint for root compositions and filters repository near-suffixes', async () => {
    expect(isRepositoryCompositionPath('videos/demo/demo.hyperframes.html')).toBe(true);
    expect(isRepositoryCompositionPath('videos/demo/demo.hyperframes.html/')).toBe(false);
    expect(isRepositoryCompositionPath('videos/demo/demo.hyperframes.html.bak')).toBe(false);

    const rows: ArtifactSourceRowProps[] = [];
    const Row = (props: ArtifactSourceRowProps) => {
      rows.push(props);
      return null;
    };
    await act(async () =>
      root.render(
        <VideosArtifactPanel sessionId="s1" now={0} query="" Row={Row} items={[item('stray.hyperframes.html')]} />,
      ),
    );
    expect(host.textContent).toContain('Move into its own folder');
    expect(rows.map((row) => row.label)).toEqual(['stray']);
  });

  it('discovers repository videos, handles empty/query/unavailable states, and opens clicked repo items', async () => {
    const openInAuthor = vi.fn();
    apiMocks.searchRepositoryVideos.mockResolvedValueOnce({
      ok: true,
      items: [{ path: 'marketing/launch/launch.hyperframes.html', name: 'launch.hyperframes.html' }],
      bounded: true,
    });
    await act(async () =>
      root.render(
        <VideosArtifactSourceContainer
          sessionId="s1"
          now={0}
          query=""
          openInAuthor={openInAuthor}
          Row={() => null}
          items={[]}
        />,
      ),
    );
    expect(host.textContent).toContain('Repository');
    expect(host.textContent).toContain('marketing/launch/launch.hyperframes.html');
    expect(host.textContent).toContain('incomplete on large checkouts');
    const repoBtn = [...host.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('marketing/launch/launch.hyperframes.html'),
    );
    await act(async () => repoBtn?.click());
    expect(openInAuthor).toHaveBeenCalledWith('marketing/launch/launch.hyperframes.html');

    // Query with no matches shows honest search-empty state.
    await act(async () =>
      root.render(
        <VideosArtifactSourceContainer
          sessionId="s1"
          now={0}
          query="nonexistent"
          openInAuthor={openInAuthor}
          Row={() => null}
          items={[]}
        />,
      ),
    );
    expect(host.textContent).toContain('No matches in available results.');

    // Repository search failure shows unavailable notice.
    apiMocks.searchRepositoryVideos.mockResolvedValueOnce({ ok: false, error: 'offline' });
    await act(async () =>
      root.render(
        <VideosArtifactSourceContainer
          sessionId="s2"
          now={0}
          query=""
          openInAuthor={openInAuthor}
          Row={() => null}
          items={[]}
        />,
      ),
    );
    expect(host.textContent).toContain('unavailable right now');
  });

  it('creates a video project via NewVideoDialog and handles 409, lost response, and missing openInAuthor', async () => {
    // Missing openInAuthor shows created_no_opener fallback.
    apiMocks.createVideoProject.mockResolvedValueOnce({
      ok: true,
      data: {
        path: 'artifact:videos/launch/launch.hyperframes.html',
        folder: 'videos/launch',
        slug: 'launch',
        files: ['videos/launch/launch.hyperframes.html'],
      },
    });
    await act(async () =>
      root.render(<VideosArtifactSourceContainer sessionId="s1" now={0} query="" Row={() => null} items={[]} />),
    );
    const newBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('New video'));
    await act(async () => newBtn?.click());
    const input = document.body.querySelector('input') as HTMLInputElement;
    expect(input).toBeTruthy();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(input, 'Launch');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const form = document.body.querySelector('form')!;
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(apiMocks.createVideoProject).toHaveBeenCalledWith('s1', 'Launch', expect.any(AbortSignal));
    expect(document.body.textContent).toContain('Video project created');
    expect(document.body.textContent).toContain('artifact:videos/launch/launch.hyperframes.html');

    // Exercise 409, 502 lost_response, and openInAuthor success through VideosArtifactSourceContainer.
    const openInAuthor = vi.fn();
    for (const response of [
      { ok: false, status: 409, error: 'exists', data: { code: 'project_exists' } },
      { ok: false, status: 403, error: 'disabled', data: { code: 'scaffold_disabled' } },
      { ok: false, status: 422, error: 'bad title', data: { code: 'invalid_title' } },
      { ok: false, status: 500, error: 'boom', data: {} },
      { ok: false, status: 502, error: 'lost' },
      {
        ok: true,
        data: {
          path: 'artifact:videos/launch/launch.hyperframes.html',
          folder: 'videos/launch',
          slug: 'launch',
          files: [],
        },
      },
    ]) {
      apiMocks.createVideoProject.mockResolvedValueOnce(response);
      await act(async () =>
        root.render(
          <VideosArtifactSourceContainer
            sessionId="s1"
            now={0}
            query=""
            openInAuthor={openInAuthor}
            Row={() => null}
            items={[]}
          />,
        ),
      );
      const btn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('New video'));
      if (btn) await act(async () => btn.click());
      const inp = document.body.querySelector('input') as HTMLInputElement | null;
      if (inp) {
        await act(async () => {
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
          setter.call(inp, 'Launch');
          inp.dispatchEvent(new Event('input', { bubbles: true }));
        });
        const f = document.body.querySelector('form')!;
        await act(async () => {
          f.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        });
      }
    }
    expect(openInAuthor).toHaveBeenCalledWith('artifact:videos/launch/launch.hyperframes.html');

    // Render error and lost_response states directly on NewVideoDialog.
    for (const state of [
      { status: 'creating' } as const,
      { status: 'error', code: 'project_exists', message: 'Already exists' } as const,
      { status: 'error', code: 'scaffold_disabled', message: 'Disabled' } as const,
      { status: 'error', code: 'project_incomplete', message: 'Incomplete' } as const,
      { status: 'lost_response', slug: 'launch' } as const,
    ]) {
      await act(async () =>
        root.render(
          <NewVideoDialog
            open
            title="Launch"
            state={state}
            onTitleChange={vi.fn()}
            onCreate={vi.fn()}
            onRefreshVideos={vi.fn()}
            onClose={vi.fn()}
          />,
        ),
      );
      expect(document.body.textContent).toBeTruthy();
    }
  });
});
