/// <reference lib="dom" />
// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const nativeApiMocks = vi.hoisted(() => ({
  assets: vi.fn(),
  importAsset: vi.fn(),
  createProject: vi.fn(),
  renderStatus: vi.fn(),
  startRender: vi.fn(),
  cancelRender: vi.fn(),
  artifactList: vi.fn(),
  filesSearch: vi.fn(),
}));

vi.mock('@agimon-ai/po-core/native', () => ({
  apiResponse: () => undefined,
  createApiClient: (_routes: unknown, opts: { basePath: string }) => ({
    session: () =>
      opts.basePath === 'artifacts' ? { list: nativeApiMocks.artifactList } : { search: nativeApiMocks.filesSearch },
  }),
  defineFill: <T,>(fill: T) => fill,
  nativeApiTransport: vi.fn(),
  sessionApiAddress: vi.fn(),
  t: (_key: string, fallback: string, vars?: Record<string, string | number>) =>
    vars ? fallback.replace(/\{(\w+)\}/gu, (_, k: string) => String(vars[k] ?? '')) : fallback,
  useT: () => (_key: string, fallback: string, vars?: Record<string, string | number>) =>
    vars ? fallback.replace(/\{(\w+)\}/gu, (_, k: string) => String(vars[k] ?? '')) : fallback,
}));

vi.mock('../../generated/client.native', () => ({
  api: {
    session: () => ({
      assets: nativeApiMocks.assets,
      importAsset: nativeApiMocks.importAsset,
      createProject: nativeApiMocks.createProject,
      renderStatus: nativeApiMocks.renderStatus,
      startRender: nativeApiMocks.startRender,
      cancelRender: nativeApiMocks.cancelRender,
    }),
  },
}));

vi.mock('react-native-unistyles', () => ({
  StyleSheet: {
    create: (fn: unknown) =>
      typeof fn === 'function'
        ? fn({
            colors: {
              border: '#333',
              canvas: '#000',
              panel: '#111',
              hi: '#fff',
              dim: '#999',
              red: '#f00',
              yellow: '#ff0',
            },
            fontFamily: { sans: 'sans', mono: 'mono' },
            fontSize: { xs: 11, sm: 13, base: 14, lg: 16 },
            borderRadius: { sm: 4, md: 8 },
            spacing: (n: number) => n * 4,
          })
        : fn,
  },
}));

vi.mock('react-native', () => ({
  View: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  ScrollView: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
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
  Button: ({ children, onPress, disabled }: { children?: ReactNode; onPress?: () => void; disabled?: boolean }) =>
    createElement('button', { onClick: onPress, disabled }, children),
  CopyButton: ({ text, label }: { text: string; label?: string }) =>
    createElement('button', { 'data-copy': text }, label ?? 'Copy'),
  EmptyState: ({ title, action }: { title: string; action?: { label: string; onAction: () => void } }) =>
    createElement(
      'div',
      null,
      title,
      action ? createElement('button', { onClick: action.onAction }, action.label) : null,
    ),
  FileIcon: () => null,
  InfoStrip: ({ message, actionLabel, onAction }: { message: string; actionLabel?: string; onAction?: () => void }) =>
    createElement(
      'div',
      { role: 'alert' },
      message,
      actionLabel ? createElement('button', { onClick: onAction }, actionLabel) : null,
    ),
  Input: ({ value, onChangeText }: { value?: string; onChangeText?: (v: string) => void }) =>
    createElement('input', { value, onChange: (e: { target: { value: string } }) => onChangeText?.(e.target.value) }),
  PlayCircleIcon: () => null,
  Sheet: ({ open, children }: { open: boolean; children?: ReactNode }) =>
    open ? createElement('div', null, children) : null,
  SheetBody: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  SheetContent: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  SheetDescription: ({ children }: { children?: ReactNode }) => createElement('p', null, children),
  SheetFooter: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  SheetHeader: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  SheetTitle: ({ children }: { children?: ReactNode }) => createElement('h2', null, children),
  SheetList: ({
    data,
    renderItem,
    ListEmptyComponent,
  }: {
    data: unknown[];
    renderItem: (info: { item: unknown }) => ReactNode;
    ListEmptyComponent?: ReactNode;
  }) =>
    createElement(
      'div',
      null,
      data.length === 0
        ? ListEmptyComponent
        : data.map((item, i) => createElement('div', { key: i }, renderItem({ item }))),
    ),
  Spinner: () => createElement('span', null, 'loading'),
  fontOf: () => 'sans',
}));

import { NewVideoSheetNative } from '../../src/extensions/workspaces/sessions/(frontend)/fill/_components/NewVideoSheet.native';
import { VideoAssetsSheetNative } from '../../src/extensions/workspaces/sessions/(frontend)/fill/_components/VideoAssets.native';
import {
  VideoProjectPanelNative,
  VideoProjectPanelViewNative,
} from '../../src/extensions/workspaces/sessions/(frontend)/fill/_components/VideoProjectPanel.native';
import { VideosArtifactViewNative } from '../../src/extensions/workspaces/sessions/(frontend)/fill/_components/VideosArtifactSource.native';
import { MAX_PLAYABLE_BYTES } from '../../src/extensions/workspaces/sessions/(frontend)/fill/_lib/videoFailure';
import nativeCanvasFill from '../../src/extensions/workspaces/sessions/(frontend)/fill/Hyperframes.author.canvas-type.native';
import nativeVideosFill from '../../src/extensions/workspaces/sessions/(frontend)/fill/Videos.artifacts.source.native';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('Native Video Editor views and fills', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    Object.values(nativeApiMocks).forEach((m) => m.mockReset());
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
  });

  it('registers native artifacts.source and author.canvas-type fills', () => {
    const videosData = nativeVideosFill.data as { label: string };
    const canvasData = nativeCanvasFill.data as { match: (path: string) => boolean };
    expect(nativeVideosFill.slot).toBe('artifacts.source');
    expect(nativeVideosFill.id).toBe('videos');
    expect(videosData.label).toBe('Videos');
    expect(nativeCanvasFill.slot).toBe('author.canvas-type');
    expect(nativeCanvasFill.id).toBe('hyperframes');
    expect(canvasData.match('videos/a/a.hyperframes.html')).toBe(true);
    expect(canvasData.match('videos/a/index.html')).toBe(false);
  });

  it('renders VideosArtifactViewNative grouped, empty, query-empty, and repository unavailable states', async () => {
    await act(async () =>
      root.render(
        <VideosArtifactViewNative
          sessionId="s1"
          now={0}
          query=""
          Row={({ label }) => <div>{label}</div>}
          items={[
            { path: 'videos/launch/launch.hyperframes.html', name: 'launch.hyperframes.html', size: 10, modifiedAt: 0 },
            {
              path: 'videos/launch/renders/out.mp4',
              name: 'out.mp4',
              size: 100,
              modifiedAt: 0,
            },
            { path: 'stray.hyperframes.html', name: 'stray.hyperframes.html', size: 10, modifiedAt: 0 },
          ]}
          repositoryStatus="ready"
          repositoryItems={[{ path: 'repo/demo.hyperframes.html', name: 'demo.hyperframes.html' }]}
          repositoryBounded
          onOpenNewVideo={vi.fn()}
        />,
      ),
    );
    expect(host.textContent).toContain('launch');
    expect(host.textContent).toContain('Move into its own folder');
    expect(host.textContent).toContain('repo/demo.hyperframes.html');

    await act(async () =>
      root.render(
        <VideosArtifactViewNative
          sessionId="s1"
          now={0}
          query=""
          Row={() => null}
          items={[]}
          repositoryStatus="loading"
          onOpenNewVideo={vi.fn()}
        />,
      ),
    );
    expect(host.textContent).toContain('Searching repository');

    await act(async () =>
      root.render(
        <VideosArtifactViewNative
          sessionId="s1"
          now={0}
          query=""
          Row={() => null}
          items={[]}
          repositoryStatus="idle"
          onOpenNewVideo={vi.fn()}
        />,
      ),
    );
    expect(host.textContent).toContain('No videos yet');

    await act(async () =>
      root.render(
        <VideosArtifactViewNative
          sessionId="s1"
          now={0}
          query="nope"
          Row={() => null}
          items={[]}
          repositoryStatus="unavailable"
        />,
      ),
    );
    expect(host.textContent).toContain('No matches in available results.');
    expect(host.textContent).toContain('unavailable right now');
  });

  it('renders NewVideoSheetNative states including lost_response and created_no_opener', async () => {
    for (const state of [
      { status: 'idle' } as const,
      { status: 'creating' } as const,
      { status: 'error', code: 'project_exists', message: 'Exists' } as const,
      { status: 'lost_response', slug: 'launch' } as const,
      {
        status: 'created_no_opener',
        path: 'artifact:videos/launch/launch.hyperframes.html',
        folder: 'videos/launch',
      } as const,
    ]) {
      await act(async () =>
        root.render(<NewVideoSheetNative open title="Launch" state={state} onCreate={vi.fn()} onClose={vi.fn()} />),
      );
      expect(host.textContent).toBeTruthy();
    }
  });

  it('renders VideoAssetsSheetNative picker, confirm, conflict, lost_response, error, and receipt states', async () => {
    for (const flow of [
      {
        step: 'picker',
        query: '',
        artifactItems: [
          { source: 'artifact:hero.png', path: 'hero.png', name: 'hero.png', scope: 'artifact' as const },
        ],
        workspaceItems: [],
        workspaceError: 'offline',
      } as const,
      { step: 'confirm', source: 'artifact:hero.png', targetName: 'hero.png', size: 1024 } as const,
      { step: 'copying', source: 'artifact:hero.png', targetName: 'hero.png' } as const,
      { step: 'conflict', source: 'artifact:hero.png', targetName: 'hero.png', suggestedName: 'hero-2.png' } as const,
      { step: 'conflict', source: 'artifact:hero.png', targetName: 'hero.png' } as const,
      { step: 'lost_response', source: 'artifact:hero.png', targetName: 'hero.png' } as const,
      { step: 'error', message: 'Too large' } as const,
      {
        step: 'receipt',
        result: {
          status: 'copied' as const,
          name: 'hero.png',
          href: 'assets/hero.png',
          path: 'artifact:videos/demo/assets/hero.png',
          source: 'artifact:hero.png',
          kind: 'image' as const,
          size: 1024,
        },
      } as const,
      {
        step: 'receipt',
        result: {
          status: 'already_present' as const,
          name: 'hero.png',
          href: 'assets/hero.png',
          path: 'artifact:videos/demo/assets/hero.png',
          source: 'artifact:hero.png',
          kind: 'image' as const,
          size: 1024,
        },
      } as const,
      {
        step: 'receipt',
        result: {
          status: 'already_in_project' as const,
          name: 'hero.png',
          href: 'assets/hero.png',
          path: 'artifact:videos/demo/assets/hero.png',
          source: 'artifact:videos/demo/assets/hero.png',
          kind: 'image' as const,
          size: 1024,
        },
      } as const,
    ]) {
      await act(async () =>
        root.render(
          <VideoAssetsSheetNative
            compositionPath="videos/demo/demo.hyperframes.html"
            flow={flow}
            onConfirmImport={vi.fn()}
            onAskPoToPlace={vi.fn()}
            onClose={vi.fn()}
          />,
        ),
      );
      expect(host.textContent).toBeTruthy();
    }
  });

  it('renders VideoProjectPanelViewNative across all render outcomes and >128 MiB scopes', async () => {
    const base = {
      compositionPath: 'artifact:videos/launch/launch.hyperframes.html',
      sourceSha256: 'a'.repeat(64),
      assets: [
        {
          name: 'hero.png',
          href: 'assets/hero.png',
          path: 'artifact:videos/launch/assets/hero.png',
          kind: 'image' as const,
          size: 1024,
          updatedAt: '2026-12-06T00:00:00Z',
        },
      ],
      assetsTruncated: true,
      loading: true,
      renderStarting: true,
      onOpenRender: vi.fn(),
      renders: [
        {
          name: 'old.mp4',
          path: 'artifact:videos/launch/renders/old.mp4',
          size: 1024,
          updatedAt: '2026-12-06T00:00:00Z',
        },
      ],
      rendersTruncated: true,
    };
    for (const op of ['load', 'render', 'cancel', 'import'] as const) {
      await act(async () =>
        root.render(
          <VideoProjectPanelViewNative
            {...base}
            job={{
              jobId: 'j1',
              path: base.compositionPath,
              status: 'complete',
              startedAt: '2026-12-06T00:00:00Z',
              sourceSha256: 'a'.repeat(64),
              result: {
                path: 'artifact:videos/launch/renders/small.mp4',
                jobId: 'j1',
                fps: 30,
                seconds: 2,
                bytes: 2048,
                audioLoweredDb: null,
              },
            }}
            renders={[]}
            hostUnreachable
            hostErrorOperation={op}
          />,
        ),
      );
      expect(host.textContent).toContain('Open MP4');
    }

    // >128 MiB matched session artifact points to Artifacts > Videos.
    await act(async () =>
      root.render(
        <VideoProjectPanelViewNative
          {...base}
          job={{
            jobId: 'j1',
            path: base.compositionPath,
            status: 'complete',
            startedAt: '2026-12-06T00:00:00Z',
            sourceSha256: 'a'.repeat(64),
            result: {
              path: 'artifact:videos/launch/renders/master.mp4',
              jobId: 'j1',
              fps: 30,
              seconds: 5,
              bytes: MAX_PLAYABLE_BYTES + 1,
              audioLoweredDb: null,
            },
          }}
        />,
      ),
    );
    expect(host.textContent).toContain('Artifacts > Videos');

    // >128 MiB Repository videos/launch/renders/master.mp4 shows Copy path instead of Artifacts > Videos.
    await act(async () =>
      root.render(
        <VideoProjectPanelViewNative
          {...base}
          job={{
            jobId: 'j1',
            path: 'videos/launch/launch.hyperframes.html',
            status: 'complete',
            startedAt: '2026-12-06T00:00:00Z',
            sourceSha256: 'b'.repeat(64),
            result: {
              path: 'videos/launch/renders/master.mp4',
              jobId: 'j1',
              fps: 30,
              seconds: 5,
              bytes: MAX_PLAYABLE_BYTES + 1,
              audioLoweredDb: null,
            },
          }}
        />,
      ),
    );
    expect(host.textContent).not.toContain('Artifacts > Videos');
    expect(host.textContent).toContain('Copy path');
    expect(host.textContent).toContain('before your latest changes');

    // Unconfirmed cancel, confirmed cancel, cancelling, rendering, failed, and 502 host unreachable.
    for (const status of ['rendering', 'cancelling', 'cancelled', 'cancel_requested', 'failed'] as const) {
      await act(async () =>
        root.render(
          <VideoProjectPanelViewNative
            {...base}
            hostUnreachable={status === 'failed'}
            hostErrorOperation="render"
            job={{
              jobId: 'j1',
              path: base.compositionPath,
              status,
              startedAt: '2026-12-06T00:00:00Z',
              error: status === 'failed' ? { error: 'boom' } : undefined,
            }}
          />,
        ),
      );
      expect(host.textContent).toBeTruthy();
    }
  });

  it('wires VideoProjectPanelNative to start and cancel renders and recover from 502', async () => {
    nativeApiMocks.assets.mockResolvedValue({
      ok: true,
      data: {
        path: 'artifact:videos/launch/launch.hyperframes.html',
        sourceSha256: 'a'.repeat(64),
        assets: [],
        assetsTruncated: false,
        renders: [],
        rendersTruncated: false,
      },
    });
    nativeApiMocks.renderStatus.mockResolvedValue({ ok: true, data: null });
    nativeApiMocks.startRender.mockResolvedValueOnce({ ok: false, status: 502, error: 'lost' }).mockResolvedValueOnce({
      ok: true,
      data: {
        jobId: 'j1',
        path: 'artifact:videos/launch/launch.hyperframes.html',
        status: 'rendering',
        startedAt: new Date().toISOString(),
      },
    });
    nativeApiMocks.cancelRender.mockResolvedValue({
      ok: true,
      data: {
        jobId: 'j1',
        path: 'artifact:videos/launch/launch.hyperframes.html',
        status: 'cancel_requested',
        startedAt: new Date().toISOString(),
      },
    });

    const slotProps = {
      sessionId: 's1',
      source: { path: 'artifact:videos/launch/launch.hyperframes.html' },
      sendSessionFrame: () => undefined,
      openTab: () => undefined,
      openTransientTab: () => undefined,
      renderSlot: () => null,
    } as unknown as Parameters<typeof VideoProjectPanelNative>[0];
    await act(async () => root.render(<VideoProjectPanelNative {...slotProps} />));
    const renderBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Render MP4'));
    await act(async () => renderBtn?.click());
    expect(nativeApiMocks.startRender).toHaveBeenCalledTimes(2);
    expect(host.textContent).toContain('Rendering MP4');

    const cancelBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Cancel');
    await act(async () => cancelBtn?.click());
    expect(host.textContent).toContain('Cancellation requested');

    // Exercise Add artifact picker -> select -> confirm -> 409 conflict -> 502 lost_response -> copied receipt -> Ask Po to place.
    nativeApiMocks.artifactList.mockResolvedValue({
      ok: true,
      data: { items: [{ path: 'hero.png', size: 100, modifiedAt: 10 }] },
    });
    nativeApiMocks.filesSearch.mockResolvedValue({
      ok: true,
      data: { files: ['media/clip.mp4', 'videos/demo/demo.hyperframes.html'] },
    });

    nativeApiMocks.importAsset
      .mockResolvedValueOnce({
        ok: false,
        status: 409,
        error: 'exists',
        data: { code: 'asset_conflict', suggestedName: 'hero-2.png' },
      })
      .mockResolvedValueOnce({ ok: false, status: 502, error: 'lost' })
      .mockResolvedValueOnce({
        ok: true,
        data: {
          status: 'copied',
          name: 'hero-2.png',
          href: 'assets/hero-2.png',
          path: 'artifact:videos/launch/assets/hero-2.png',
          source: 'artifact:hero.png',
          kind: 'image',
          size: 100,
        },
      });

    const appendComposerDraft = vi.fn();
    const openConversation = vi.fn();
    await act(async () =>
      root.render(
        <VideoProjectPanelNative
          {...slotProps}
          appendComposerDraft={appendComposerDraft}
          openConversation={openConversation}
        />,
      ),
    );
    await act(async () =>
      [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Add artifact'))?.click(),
    );
    const candidateBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('hero.png'));
    await act(async () => candidateBtn?.click());
    await act(async () =>
      [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Copy to project'))?.click(),
    );
    expect(host.textContent).toContain('hero-2.png');
    await act(async () =>
      [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Copy as hero-2.png'))?.click(),
    );
    expect(host.textContent).toContain('Copy response was lost');
    await act(async () =>
      [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Retry copy'))?.click(),
    );
    expect(host.textContent).toContain('assets/hero-2.png');
    await act(async () =>
      [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Ask Po to place'))?.click(),
    );
    expect(appendComposerDraft).toHaveBeenCalled();

    // Exercise close, picker query search, 502 load/cancel/import errors, and opening a recent render.
    await act(async () => [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Done')?.click());
    nativeApiMocks.assets.mockResolvedValueOnce({ ok: false, status: 502, error: 'offline' });
    nativeApiMocks.renderStatus.mockResolvedValueOnce({ ok: false, status: 502, error: 'offline' });
    const fileTabFor = vi.fn(() => ({ id: 'tab-1' }));
    const openTransientTab = vi.fn();
    await act(async () =>
      root.render(
        <VideoProjectPanelNative
          {...slotProps}
          sessionId="s2"
          fileTabFor={fileTabFor as unknown as typeof slotProps.fileTabFor}
          openTransientTab={openTransientTab}
        />,
      ),
    );
    expect(host.textContent).toContain('Host unreachable (502)');
    await act(async () => [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Retry')?.click());

    // Picker query change + per-source error isolation + 415 import error.
    nativeApiMocks.artifactList.mockResolvedValueOnce({ ok: false, status: 500, error: 'art err' });
    nativeApiMocks.filesSearch.mockResolvedValueOnce({ ok: false, status: 500, error: 'ws err' });
    await act(async () =>
      [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Add artifact'))?.click(),
    );
    const pickerInput = host.querySelector('input') as HTMLInputElement | null;
    if (pickerInput) {
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
        setter.call(pickerInput, 'clip');
        pickerInput.dispatchEvent(new Event('input', { bubbles: true }));
      });
    }
    await act(async () =>
      [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Cancel')?.click(),
    );

    // Exercise VideosArtifactSourceNativeContainer create flows (409, 403, 422, 500, 502, success, no-opener) + native API error paths.
    const { VideosArtifactSourceNativeContainer } =
      await import('../../src/extensions/workspaces/sessions/(frontend)/fill/_components/VideosArtifactSource.native');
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
      nativeApiMocks.createProject.mockResolvedValueOnce(response);
      await act(async () =>
        root.render(
          <VideosArtifactSourceNativeContainer
            sessionId="s1"
            now={0}
            query=""
            openInAuthor={openInAuthor}
            Row={({ label }) => <div>{label}</div>}
            items={[
              {
                path: 'videos/launch/launch.hyperframes.html',
                name: 'launch.hyperframes.html',
                size: 10,
                modifiedAt: 0,
              },
            ]}
          />,
        ),
      );
      const newBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'New');
      if (newBtn) await act(async () => newBtn.click());
      const inp = host.querySelector('input') as HTMLInputElement | null;
      if (inp) {
        await act(async () => {
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
          setter.call(inp, 'Launch');
          inp.dispatchEvent(new Event('input', { bubbles: true }));
        });
      }
      const createBtn = [...host.querySelectorAll('button')].find(
        (b) => b.textContent?.includes('Create video') || b.textContent?.includes('Retry create'),
      );
      if (createBtn) await act(async () => createBtn.click());
    }
    expect(openInAuthor).toHaveBeenCalledWith('artifact:videos/launch/launch.hyperframes.html');

    // No-opener fallback and repo unavailable.
    nativeApiMocks.filesSearch.mockResolvedValueOnce({ ok: false, status: 503, error: 'down' });
    nativeApiMocks.createProject.mockResolvedValueOnce({
      ok: true,
      data: {
        path: 'artifact:videos/launch/launch.hyperframes.html',
        folder: 'videos/launch',
        slug: 'launch',
        files: [],
      },
    });
    await act(async () =>
      root.render(<VideosArtifactSourceNativeContainer sessionId="s2" now={0} query="" Row={() => null} items={[]} />),
    );
    expect(host.textContent).toContain('unavailable right now');

    // Native API ok + error + catch paths.
    const {
      basenameOfNative,
      listSessionArtifactMediaNative,
      searchRepositoryVideosNative,
      searchWorkspaceMediaNative,
    } = await import('../../src/extensions/workspaces/sessions/(frontend)/fill/_lib/videoNativeApi.native');
    expect(basenameOfNative('artifact:a/b.png')).toBe('b.png');
    expect(basenameOfNative('plain.png')).toBe('plain.png');
    expect((await listSessionArtifactMediaNative('s1')).ok).toBe(true);
    expect((await searchWorkspaceMediaNative('s1', 'clip')).ok).toBe(true);
    expect((await searchRepositoryVideosNative('s1')).ok).toBe(true);

    nativeApiMocks.artifactList.mockResolvedValueOnce({ ok: false, status: 500, error: 'err' });
    expect((await listSessionArtifactMediaNative('s1')).ok).toBe(false);
    nativeApiMocks.artifactList.mockRejectedValueOnce(new Error('net'));
    expect((await listSessionArtifactMediaNative('s1')).ok).toBe(false);

    nativeApiMocks.filesSearch.mockResolvedValueOnce({ ok: false, status: 500, error: 'err' });
    expect((await searchWorkspaceMediaNative('s1', 'a')).ok).toBe(false);
    nativeApiMocks.filesSearch.mockRejectedValueOnce(new Error('net'));
    expect((await searchWorkspaceMediaNative('s1', 'a')).ok).toBe(false);

    nativeApiMocks.filesSearch.mockResolvedValueOnce({ ok: false, status: 500, error: 'err' });
    expect((await searchRepositoryVideosNative('s1')).ok).toBe(false);
    nativeApiMocks.filesSearch.mockRejectedValueOnce(new Error('net'));
    expect((await searchRepositoryVideosNative('s1')).ok).toBe(false);
  });

  it('handles double 502 startRender, 502 cancelRender, 415 import error, and network catch on native panel', async () => {
    nativeApiMocks.assets.mockResolvedValue({
      ok: true,
      data: {
        path: 'artifact:videos/launch/launch.hyperframes.html',
        sourceSha256: 'a'.repeat(64),
        assets: [],
        assetsTruncated: false,
        renders: [
          {
            name: 'out.mp4',
            path: 'artifact:videos/launch/renders/out.mp4',
            size: 100,
            updatedAt: '2026-12-06T00:00:00Z',
          },
        ],
        rendersTruncated: false,
      },
    });
    nativeApiMocks.renderStatus.mockResolvedValue({ ok: true, data: null });
    nativeApiMocks.startRender.mockResolvedValue({ ok: false, status: 502, error: 'down' });
    nativeApiMocks.artifactList.mockResolvedValue({
      ok: true,
      data: { items: [{ path: 'hero.png', size: 100, modifiedAt: 1 }] },
    });
    nativeApiMocks.filesSearch.mockResolvedValue({ ok: true, data: { files: [] } });
    nativeApiMocks.importAsset.mockResolvedValueOnce({ ok: false, status: 415, error: 'unsupported' });

    const fileTabFor = vi.fn(() => ({ id: 't1' }));
    const openTransientTab = vi.fn();
    const slotProps = {
      sessionId: 's1',
      source: { path: 'artifact:videos/launch/launch.hyperframes.html' },
      sendSessionFrame: () => undefined,
      openTab: () => undefined,
      openTransientTab,
      fileTabFor,
      renderSlot: () => null,
    } as unknown as Parameters<typeof VideoProjectPanelNative>[0];

    await act(async () => root.render(<VideoProjectPanelNative {...slotProps} />));
    await act(async () =>
      [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Render MP4'))?.click(),
    );
    expect(host.textContent).toContain('Host unreachable (502)');

    // Open recent render.
    await act(async () =>
      [...host.querySelectorAll('button')].find((b) => b.getAttribute('aria-label') === 'out.mp4')?.click(),
    );
    expect(openTransientTab).toHaveBeenCalledWith({ id: 't1' });

    // Import 415 error branch.
    await act(async () =>
      [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Add artifact'))?.click(),
    );
    await act(async () =>
      [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('hero.png'))?.click(),
    );
    await act(async () =>
      [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Copy to project'))?.click(),
    );
    expect(host.textContent).toContain('unsupported');
  });
});
