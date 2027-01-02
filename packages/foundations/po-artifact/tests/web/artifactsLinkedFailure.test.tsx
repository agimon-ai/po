/// <reference types="node" />
import { createRequire } from 'node:module';

import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { releaseImportDom } = await vi.hoisted(() => import('../../../../../tests/support/radixDom'));
releaseImportDom();

const api = vi.hoisted(() => ({ refreshArtifacts: vi.fn(), fetchArtifacts: vi.fn() }));
vi.mock('../../src/extensions/workspaces/sessions/(frontend)/_lib/artifactsApi', async (original) => ({
  ...(await original<object>()),
  ...api,
}));

const { ArtifactsFace } = await import('../../src/extensions/workspaces/sessions/(frontend)/_components/ArtifactsFace');
const { ArtifactReadError } = await import('../../src/dataTypes/artifactPreviewErrors');
const { artifacts, artifactBrowse, DEFAULT_ARTIFACT_BROWSE } =
  await import('../../src/extensions/workspaces/sessions/(frontend)/_lib/artifactsStore');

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
  api.refreshArtifacts.mockReset().mockResolvedValue(undefined);
  api.fetchArtifacts.mockReset();
});
afterEach(async () => {
  await act(async () => root.unmount());
  artifacts.reset();
  artifactBrowse.reset();
  close();
  vi.unstubAllGlobals();
});

const INCOMPLETE = 'Too many files to show them all. Search only covers the files listed here.';

describe('the incomplete-list notice', () => {
  it.each([
    { own: true, linked: false, shown: true },
    { own: false, linked: true, shown: true },
    { own: false, linked: false, shown: false },
  ])('own $own, linked $linked: shown $shown', async ({ own, linked, shown }) => {
    artifacts.update('s1', () => ({
      items: [file('notes.md')],
      loaded: true,
      ...(own ? { truncated: true as const } : {}),
    }));
    api.fetchArtifacts.mockResolvedValue({ items: [], linked: [], ...(linked ? { truncated: true } : {}) });
    const { props } = slotPropsFixture({ sessionId: 's1' });
    await act(async () => root.render(<ArtifactsFace {...props} sessionId="s1" />));
    await act(async () => {});

    expect(document.body.textContent?.includes(INCOMPLETE)).toBe(shown);
  });
});

describe('a failed linked list beside own files (R3A1)', () => {
  it('keeps own files, retries only the linked list, and shows Linked once it loads', async () => {
    artifacts.update('s1', () => ({ items: [file('notes.md')], loaded: true }));
    // Linked was the last source picked, so it opens as soon as it has files.
    artifactBrowse.update((records) => ({ ...records, s1: { ...DEFAULT_ARTIFACT_BROWSE, source: 'linked' } }));
    api.fetchArtifacts
      .mockRejectedValueOnce(new ArtifactReadError({ message: 'boom', status: 500 }))
      .mockResolvedValueOnce({ items: [file('s_blog/launch-post.md')], linked: [{ id: 's_blog', name: 'Blog' }] });
    const { props } = slotPropsFixture({ sessionId: 's1' });
    await act(async () => root.render(<ArtifactsFace {...props} sessionId="s1" />));
    await act(async () => {});

    expect(document.body.textContent).toContain("Files from linked sessions didn't load");
    expect(document.body.textContent).toContain('notes.md');
    const refreshes = api.refreshArtifacts.mock.calls.length;
    expect(api.fetchArtifacts).toHaveBeenCalledTimes(1);

    const retry = [...document.querySelectorAll('output button')].find((button) => button.textContent === 'Try again')!;
    await act(async () => (retry as HTMLButtonElement).click());
    await act(async () => {});

    expect(api.fetchArtifacts).toHaveBeenCalledTimes(2);
    expect(api.fetchArtifacts).toHaveBeenLastCalledWith('s1', expect.anything(), 'linked');
    expect(api.refreshArtifacts).toHaveBeenCalledTimes(refreshes);
    expect(document.body.textContent).not.toContain("Files from linked sessions didn't load");
    expect(document.body.textContent).toContain('Linked');
    // The child session's folder, named for the session.
    expect(document.body.textContent).toContain('Blog');
  });
});
