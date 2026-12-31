/// <reference types="node" />
import { createRequire } from 'node:module';

import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { releaseImportDom } = await vi.hoisted(() => import('../../../../../tests/support/radixDom'));
releaseImportDom();

const apiMocks = vi.hoisted(() => ({
  actions: vi.fn(),
  reveal: vi.fn(),
  share: vi.fn(),
  preview: vi.fn(),
  list: vi.fn(),
  move: vi.fn(),
}));

vi.mock('../../generated/client', () => ({
  api: {
    session: (sessionId: string) => ({
      list: (args?: unknown) => apiMocks.list(sessionId, args),
      preview: (args?: unknown) => apiMocks.preview(sessionId, args),
      actions: (args?: unknown) => apiMocks.actions(sessionId, args),
      reveal: (args?: unknown) => apiMocks.reveal(sessionId, args),
      share: (args?: unknown) => apiMocks.share(sessionId, args),
      move: (args?: unknown) => apiMocks.move(sessionId, args),
    }),
  },
}));

vi.mock('@agimon-ai/po-web-components', async (original) => {
  const actual = await original<typeof import('@agimon-ai/po-web-components')>();
  return {
    ...actual,
    Dialog: ({ open, children }: { open?: boolean; children?: import('react').ReactNode }) =>
      open ? <dialog open>{children}</dialog> : null,
    DialogContent: ({ children }: { children?: import('react').ReactNode }) => <div>{children}</div>,
    DialogHeader: ({ children }: { children?: import('react').ReactNode }) => <div>{children}</div>,
    DialogTitle: ({ children }: { children?: import('react').ReactNode }) => <h2>{children}</h2>,
    DialogBody: ({ children }: { children?: import('react').ReactNode }) => <div>{children}</div>,
    DialogDescription: ({ children }: { children?: import('react').ReactNode }) => <p>{children}</p>,
    DialogFooter: ({ children }: { children?: import('react').ReactNode }) => <div>{children}</div>,
  };
});

import { ArtifactPreviewPanel } from '../../src/extensions/workspaces/sessions/(frontend)/_components/ArtifactPreviewPanel';
import { ArtifactsFace } from '../../src/extensions/workspaces/sessions/(frontend)/_components/ArtifactsFace';

const requireFixture = createRequire(new URL('../../../../clients/po-web/package.json', import.meta.url));
const { JSDOM } = requireFixture('jsdom') as {
  JSDOM: new (html: string) => { window: Window & typeof globalThis };
};
import {
  artifactBrowse,
  artifacts,
  artifactsChannel,
  updateArtifactBrowse,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/artifactsStore';

let root: Root;
let closeDom: () => void;

beforeEach(() => {
  const dom = new JSDOM('<div id="root"></div>');
  closeDom = () => dom.window.close();
  for (const name of [
    'window',
    'document',
    'HTMLElement',
    'Element',
    'EventTarget',
    'SVGElement',
    'Node',
    'Event',
    'MouseEvent',
    'MutationObserver',
    'getComputedStyle',
  ] as const)
    vi.stubGlobal(name, dom.window[name]);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  root = createRoot(document.getElementById('root')!);
  apiMocks.list.mockImplementation(() => new Promise(() => {}));
  apiMocks.actions.mockResolvedValue({ ok: true, data: { reveal: true, share: true } });
  apiMocks.reveal.mockResolvedValue({ ok: true, data: { ok: true } });
  apiMocks.share.mockResolvedValue({
    ok: true,
    data: { url: 'https://remote.test/share/tok123', expiresAt: Date.now() + 600_000, maxDownloads: 3 },
  });
  apiMocks.preview.mockResolvedValue({
    ok: true,
    data: { path: 'report.md', content: '# Report', mimeType: 'text/markdown' },
  });
  updateArtifactBrowse('s1', (current) => ({ ...current, source: 'other' }));
});

afterEach(async () => {
  await act(async () => root.unmount());
  artifacts.reset();
  artifactBrowse.reset();
  closeDom();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

const flush = async () => {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
};

const faceProps = (sessionId: string) => slotPropsFixture({ sessionId }).props;

describe('web artifact actions (reveal and share)', () => {
  it('renders row action menu when reveal/share are available even with zero move targets, and omits it when unavailable', async () => {
    artifactsChannel.apply('s1', {
      items: [{ path: 'report.md', name: 'report.md', size: 12, modifiedAt: 100 }],
    });
    await act(async () => {
      root.render(<ArtifactsFace {...faceProps('s1')} />);
    });
    await flush();

    expect(document.querySelector('button[aria-label="Actions for report.md"]')).not.toBeNull();

    // Re-render with both actions disabled and no spaces -> no kebab menu rendered
    apiMocks.actions.mockResolvedValueOnce({ ok: true, data: { reveal: false, share: false } });
    artifactsChannel.apply('s2', {
      items: [{ path: 'report.md', name: 'report.md', size: 12, modifiedAt: 100 }],
    });
    updateArtifactBrowse('s2', (current) => ({ ...current, source: 'other' }));
    await act(async () => {
      root.render(<ArtifactsFace {...faceProps('s2')} />);
    });
    await flush();

    expect(document.querySelector('button[aria-label="Actions for report.md"]')).toBeNull();
  });

  it('drops stale /actions responses when switching sessions', async () => {
    let resolveFirst!: (value: unknown) => void;
    apiMocks.actions
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockResolvedValueOnce({ ok: true, data: { reveal: false, share: false } });

    artifactsChannel.apply('s1', { items: [{ path: 'a.md', name: 'a.md', size: 10, modifiedAt: 10 }] });
    artifactsChannel.apply('s2', { items: [{ path: 'b.md', name: 'b.md', size: 10, modifiedAt: 10 }] });
    updateArtifactBrowse('s2', (current) => ({ ...current, source: 'other' }));

    await act(async () => {
      root.render(<ArtifactsFace {...faceProps('s1')} />);
    });
    await act(async () => {
      root.render(<ArtifactsFace {...faceProps('s2')} />);
    });
    await flush();

    // First session resolves late with reveal/share true; s2 must ignore it.
    await act(async () => {
      resolveFirst({ ok: true, data: { reveal: true, share: true } });
      await Promise.resolve();
    });
    expect(document.querySelector('button[aria-label="Actions for b.md"]')).toBeNull();
  });

  it('reveals and shares from ArtifactPreviewPanel with pre-mint warning, sanitized errors, and scope gating', async () => {
    await act(async () => {
      root.render(<ArtifactPreviewPanel {...faceProps('s1')} sessionId="s1" path="report.md" scope="artifacts" />);
    });
    await flush();

    const findButton = (label: string) =>
      Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.includes(label));
    expect(findButton('Show in file browser')).toBeDefined();
    expect(findButton('Share temporary link')).toBeDefined();

    // Click reveal
    await act(async () => {
      findButton('Show in file browser')!.click();
    });
    await flush();
    expect(apiMocks.reveal).toHaveBeenCalledWith('s1', expect.objectContaining({ body: { path: 'report.md' } }));

    // Click share -> opens confirmation dialog BEFORE minting
    await act(async () => {
      findButton('Share temporary link')!.click();
    });
    await flush();
    expect(apiMocks.share).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain('Anyone with the link can download this file');

    // Simulate remote_off error first
    apiMocks.share.mockResolvedValueOnce({
      ok: false,
      status: 503,
      error: 'remote off',
      data: { code: 'remote_off' },
    });
    const createBtn = Array.from(document.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Create temporary link'),
    );
    expect(createBtn).toBeDefined();
    await act(async () => {
      createBtn!.click();
    });
    await flush();
    expect(document.body.textContent).toContain('Turn on Remote Access on the host to create a link.');

    // Retry succeeds and shows URL
    await act(async () => {
      createBtn!.click();
    });
    await flush();
    expect(document.body.textContent).toContain('https://remote.test/share/tok123');

    // Temporary and linked scopes must not show reveal or share actions
    await act(async () => {
      root.render(<ArtifactPreviewPanel {...faceProps('s1')} sessionId="s1" path="scratch.txt" scope="temporary" />);
    });
    await flush();
    expect(document.body.textContent).not.toContain('Show in file browser');
    expect(document.body.textContent).not.toContain('Share temporary link');
  });
});
