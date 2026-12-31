/// <reference types="node" />
import { createRequire } from 'node:module';

import { FileBrowser, type FileBrowserProps } from '@agimon-ai/po-web-components';
import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The session folder as the server would list it; until a test fills it, reads never answer and leave the store alone.
const { releaseImportDom } = await vi.hoisted(() => import('../../../../../tests/support/radixDom'));
releaseImportDom();

const folder = vi.hoisted(() => ({ items: undefined as unknown[] | undefined, reads: 0 }));
vi.mock('../../generated/client', () => ({
  api: {
    session: () => ({
      list: (request: { query?: unknown }) => {
        if (request.query !== undefined || folder.items === undefined) return new Promise(() => {});
        folder.reads += 1;
        return Promise.resolve({ ok: true, data: { items: folder.items } });
      },
    }),
  },
}));

import { ArtifactsFace } from '../../src/extensions/workspaces/sessions/(frontend)/_components/ArtifactsFace';
import { ArtifactSourcesView } from '../../src/extensions/workspaces/sessions/(frontend)/_components/ArtifactSourcesView';
import {
  artifactBrowse,
  artifacts,
  artifactsChannel,
  DEFAULT_ARTIFACT_BROWSE,
  updateArtifactBrowse,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/artifactsStore';

const requireFixture = createRequire(new URL('../../../../clients/po-web/package.json', import.meta.url));
const { JSDOM } = requireFixture('jsdom') as {
  JSDOM: new (html: string) => { window: Window & typeof globalThis };
};
const items = Array.from({ length: 80 }, (_, index) => ({
  path: `notes/file-${index}.md`,
  name: `file-${index}.md`,
  size: 1,
  modifiedAt: index,
}));
let root: Root;
let close: () => void;
let scrolled: string[];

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
  scrolled = [];
  dom.window.HTMLElement.prototype.scrollIntoView = function (
    this: HTMLElement,
    options?: boolean | ScrollIntoViewOptions,
  ) {
    expect(options).toEqual({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
    scrolled.push(this.dataset.filePath!);
  };
  root = createRoot(document.getElementById('root')!);
  // These cases exercise the Files catch-all; first use otherwise opens Recent.
  updateArtifactBrowse('s1', (current) => ({ ...current, source: 'other' }));
});
afterEach(async () => {
  await act(async () => root.unmount());
  artifacts.reset();
  artifactBrowse.reset();
  folder.items = undefined;
  close();
  vi.unstubAllGlobals();
});

function props(layout: 'tree' | 'grid'): FileBrowserProps {
  return {
    label: 'Artifacts',
    emptyDescription: 'Nothing yet.',
    items,
    now: 100,
    layout,
    openPath: items[60]!.path,
    onLayoutChange: vi.fn(),
    query: '',
    onQueryChange: vi.fn(),
    searchOpen: false,
    onSearchOpenChange: vi.fn(),
    filters: DEFAULT_ARTIFACT_BROWSE.filters,
    onFiltersChange: vi.fn(),
    sort: 'modified',
    direction: 'desc',
    onSortChange: vi.fn(),
    expanded: new Set(['notes']),
    onToggleFolder: vi.fn(),
    onOpen: vi.fn(),
  };
}

describe('revealing the selected artifact (DOM lifecycle, not layout)', () => {
  it.each(['grid', 'tree'] as const)(
    'reveals on %s remount and tab selection, not inventory updates, without taking focus',
    async (layout) => {
      const input = props(layout);
      await act(async () => root.render(<FileBrowser {...input} />));
      expect(scrolled).toEqual([input.openPath]);
      const focused = document.querySelector('button')!;
      focused.focus();
      await act(async () => root.render(<FileBrowser {...input} items={[...items]} now={200} />));
      expect(scrolled).toEqual([input.openPath]);
      const next = { ...input, openPath: items[20]!.path };
      await act(async () => root.render(<FileBrowser {...next} />));
      expect(scrolled).toEqual([input.openPath, next.openPath]);
      expect(document.activeElement).toBe(focused);
      await act(async () => root.render(null));
      await act(async () => root.render(<FileBrowser {...next} />));
      expect(scrolled).toEqual([input.openPath, next.openPath, next.openPath]);
    },
  );

  it('waits for loading and filtered-out rows without clearing the person’s filters', async () => {
    const input = props('grid');
    await act(async () => root.render(<FileBrowser {...input} loading items={[]} />));
    await act(async () => root.render(<FileBrowser {...input} query="missing" />));
    expect(scrolled).toEqual([]);
    expect(document.body.textContent).toContain('No files match');
    await act(async () => root.render(<FileBrowser {...input} />));
    expect(scrolled).toEqual([input.openPath]);
    expect(input.onQueryChange).not.toHaveBeenCalled();
    expect(input.onFiltersChange).not.toHaveBeenCalled();
  });

  it('follows the current Author document when the face returns and releases its focus subscription', async () => {
    artifactsChannel.apply('s1', { items });
    let active = `artifact:${items[60]!.path}`;
    let notify: (path: string | undefined) => void = () => undefined;
    const release = vi.fn();
    const watchFocusedPath = vi.fn((_sessionId: string, listener: typeof notify) => {
      notify = listener;
      listener(active);
      return release;
    });
    const fixture = slotPropsFixture({
      slotData: {
        'author.open-source': [
          {
            pluginId: 'author',
            id: 'author',
            order: 0,
            data: { version: 1, createTab: vi.fn(), watchFocusedPath },
          },
        ],
      },
    });
    await act(async () => root.render(<ArtifactsFace {...fixture.props} />));
    expect(document.querySelector('[aria-current="true"]')?.getAttribute('data-file-path')).toBe(items[60]!.path);
    expect(scrolled.at(-1)).toBe(items[60]!.path);
    expect(artifactBrowse.store.state.s1?.expanded).toContain('notes');
    await act(async () => notify(`artifact:${items[20]!.path}`));
    expect(document.querySelector('[aria-current="true"]')?.getAttribute('data-file-path')).toBe(items[20]!.path);
    await act(async () => root.render(null));
    expect(release).toHaveBeenCalledTimes(1);
    active = `artifact:${items[40]!.path}`;
    await act(async () => root.render(<ArtifactsFace {...fixture.props} />));
    expect(document.querySelector('[aria-current="true"]')?.getAttribute('data-file-path')).toBe(items[40]!.path);
    expect(scrolled.at(-1)).toBe(items[40]!.path);
    await act(async () => updateArtifactBrowse('s1', (current) => ({ ...current, query: 'missing' })));
    expect(document.body.textContent).toContain('No files match');
    await act(async () => notify(`artifact:${items[10]!.path}`));
    expect(artifactBrowse.store.state.s1?.query).toBe('missing');
    expect(watchFocusedPath).toHaveBeenCalledWith('s1', expect.any(Function));
  });

  it('reads the folder on every open, so files written outside a tool call appear', async () => {
    const brief = { path: 'brief.md', name: 'brief.md', size: 1, modifiedAt: 1 };
    folder.items = [brief];
    await act(async () => root.render(<ArtifactsFace {...slotPropsFixture().props} />));
    expect(document.querySelector('[data-file-path="brief.md"]')).not.toBeNull();
    await act(async () => root.render(null));
    folder.items = [{ path: 'report.md', name: 'report.md', size: 1, modifiedAt: 2 }, brief];
    await act(async () => root.render(<ArtifactsFace {...slotPropsFixture().props} />));
    expect(document.querySelector('[data-file-path="report.md"]')).not.toBeNull();
    expect(folder.reads).toBe(2);
  });

  it('drags a session file as a Po reference', async () => {
    folder.items = [{ path: 'brief.md', name: 'brief.md', size: 1, modifiedAt: 1 }];
    await act(async () => root.render(<ArtifactsFace {...slotPropsFixture().props} />));
    const row = document.querySelector<HTMLElement>('[data-file-path="brief.md"]')!;
    expect(row.getAttribute('draggable')).toBe('true');
    expect(dragStart(row)).toEqual({
      'application/x-po-reference': JSON.stringify({ sessionId: 's1', reference: 'artifact:brief.md' }),
      'text/plain': '@artifact:brief.md',
    });
  });
});

/** Fires dragstart on `element` and returns the data the handler set. */
function dragStart(element: HTMLElement): Record<string, string> {
  const data: Record<string, string> = {};
  const event = new window.Event('dragstart', { bubbles: true });
  Object.defineProperty(event, 'dataTransfer', {
    value: { setData: (type: string, value: string) => (data[type] = value), effectAllowed: 'none' },
  });
  element.dispatchEvent(event);
  return data;
}

describe('empty artifact sources', () => {
  const host = {
    now: 0,
    isFresh: () => false,
    open: vi.fn(),
    renderThumbnail: () => null,
    renderActions: () => null,
  };
  const view = (query: string, openKey: string | null, onQueryChange = vi.fn()) => (
    <ArtifactSourcesView
      sessionId="s1"
      sections={[{ key: 'plans', label: 'Plans', icon: () => null, items: [], panel: () => null }]}
      openKey={openKey}
      onOpenKeyChange={vi.fn()}
      query={query}
      onQueryChange={onQueryChange}
      host={host}
      renderCatchAll={() => null}
    />
  );

  it('names the open source when it has nothing yet, and guides Recent', async () => {
    await act(async () => root.render(view('', 'plans')));
    expect(document.body.textContent).toContain('Nothing in Plans yet');
    await act(async () => root.render(view('', null)));
    expect(document.body.textContent).toContain('Files Po makes in this session show up here.');
    expect(document.body.textContent).not.toContain('Clear search');
  });

  it('offers to clear a search that hides every file', async () => {
    const onQueryChange = vi.fn();
    await act(async () => root.render(view('missing', null, onQueryChange)));
    expect(document.body.textContent).toContain('No files match your search');
    const clear = [...document.querySelectorAll('button')].find((button) => button.textContent === 'Clear search');
    await act(async () => clear!.click());
    expect(onQueryChange).toHaveBeenCalledWith('');
  });

  it('makes Recent tiles draggable only when the host gives drag data', async () => {
    const item = { path: 'brief.md', name: 'brief.md', size: 1, modifiedAt: 1 };
    const sections = [{ key: 'other', label: 'Files', icon: () => null, items: [item] }];
    const render = (dragData?: () => Record<string, string>) =>
      act(async () =>
        root.render(
          <ArtifactSourcesView
            sessionId="s1"
            sections={sections}
            openKey={null}
            onOpenKeyChange={vi.fn()}
            query=""
            onQueryChange={vi.fn()}
            host={{ ...host, ...(dragData ? { dragData } : {}) }}
            renderCatchAll={() => null}
          />,
        ),
      );
    await render();
    const tile = () => document.querySelector<HTMLElement>('button[aria-label^="brief.md"]')!;
    expect(tile().hasAttribute('draggable')).toBe(false);
    await render(() => ({ 'text/plain': '@artifact:brief.md' }));
    expect(dragStart(tile())).toEqual({ 'text/plain': '@artifact:brief.md' });
  });
});
