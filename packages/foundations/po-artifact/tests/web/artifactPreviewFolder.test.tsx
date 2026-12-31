/// <reference types="node" />
import { createRequire } from 'node:module';

import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { releaseImportDom } = await vi.hoisted(() => import('../../../../../tests/support/radixDom'));
releaseImportDom();

const fetchArtifactPreview = vi.hoisted(() => vi.fn());
vi.mock('../../src/extensions/workspaces/sessions/(frontend)/_lib/artifactsApi', async (original) => ({
  ...(await original<object>()),
  fetchArtifactPreview,
}));

const { ArtifactPreviewPanel } =
  await import('../../src/extensions/workspaces/sessions/(frontend)/_components/ArtifactPreviewPanel');
const { ArtifactReadError } = await import('../../src/dataTypes/artifactPreviewErrors');
const { artifacts } = await import('../../src/extensions/workspaces/sessions/(frontend)/_lib/artifactsStore');

const requireFixture = createRequire(new URL('../../../../clients/po-web/package.json', import.meta.url));
const { JSDOM } = requireFixture('jsdom') as { JSDOM: new (html: string) => { window: Window & typeof globalThis } };
const file = (path: string) => ({ path, name: path.split('/').at(-1)!, size: 1, modifiedAt: 1 });
let root: Root;
let close: () => void;

beforeEach(() => {
  const dom = new JSDOM('<div id="root"></div>');
  close = () => dom.window.close();
  for (const name of [
    'window',
    'document',
    'HTMLElement',
    'Element',
    'EventTarget',
    'Node',
    'MutationObserver',
    'getComputedStyle',
  ] as const)
    vi.stubGlobal(name, dom.window[name]);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  root = createRoot(document.getElementById('root')!);
  fetchArtifactPreview.mockReset();
});
afterEach(async () => {
  await act(async () => root.unmount());
  artifacts.reset();
  close();
  vi.unstubAllGlobals();
});

async function show(path: string) {
  const { props } = slotPropsFixture({ sessionId: 's1' });
  await act(async () => root.render(<ArtifactPreviewPanel {...props} sessionId="s1" path={path} />));
  await act(async () => {});
  return document.body.textContent ?? '';
}

describe('artifact preview of a folder link', () => {
  it('names a listed folder calmly and lists its files at once, without reading it', async () => {
    artifacts.update('s1', () => ({
      items: [file('canvas/approved/a.png'), file('canvas/approved/b.md'), file('brief.md')],
      loaded: true,
    }));
    const text = await show('canvas/approved/');
    expect(text).toContain('This is a folder');
    expect(text).toContain('approved holds 2 files.');
    expect(text).not.toMatch(/no longer exists/u);
    expect(document.querySelector('[role="alert"]')).toBeNull();
    expect(fetchArtifactPreview).not.toHaveBeenCalled();
    expect([...document.querySelectorAll('button')].some((entry) => entry.textContent === 'Show files')).toBe(false);
    expect(document.body.textContent).toContain('a.png');
    expect(document.body.textContent).toContain('b.md');
  });

  it('opens an approval folder link with every file listed', async () => {
    artifacts.update('s1', () => ({
      items: [file('approvals/x/report.html'), file('approvals/x/summary.md')],
      loaded: true,
    }));
    const text = await show('approvals/x/');
    expect(text).toContain('report.html');
    expect(text).toContain('summary.md');
  });

  it('asks the server about an unlisted path and says missing, not deleted', async () => {
    artifacts.update('s1', () => ({ items: [], loaded: true }));
    fetchArtifactPreview.mockRejectedValue(
      new ArtifactReadError({ message: 'The artifact no longer exists.', status: 404 }),
    );
    const text = await show('gone.md');
    expect(fetchArtifactPreview).toHaveBeenCalledWith('s1', 'gone.md', expect.anything(), 'artifacts');
    expect(text).toContain('File not found');
    expect(text).not.toMatch(/no longer exists/u);
  });

  it('shows a real failure as an alert with Try again', async () => {
    artifacts.update('s1', () => ({ items: [], loaded: true }));
    fetchArtifactPreview.mockRejectedValue(new ArtifactReadError({ message: 'boom', status: 500 }));
    const text = await show('brief.md');
    expect(text).toContain("Couldn't load this file");
    expect(document.querySelector('[role="alert"]')).not.toBeNull();
    expect([...document.querySelectorAll('button')].some((entry) => entry.textContent === 'Try again')).toBe(true);
  });
});
