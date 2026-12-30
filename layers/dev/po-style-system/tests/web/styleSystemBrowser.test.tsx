/// <reference lib="dom" />
// @vitest-environment jsdom
import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { act, type ReactNode, useEffect } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({
  styleSystemCatalog: vi.fn(),
  mounts: 0,
  rescan: undefined as (() => void) | undefined,
}));
vi.mock('../../src/extensions/workspaces/sessions/(frontend)/_lib/previewApi', () => api);
vi.mock('../../src/extensions/workspaces/sessions/(frontend)/_components/StoryPreviewPanel', () => ({
  StoryPreviewPanel: (props: {
    chrome?: { moreActions: readonly { label: string; onSelect?: () => void }[]; footer?: ReactNode };
  }) => {
    api.rescan = props.chrome?.moreActions.find((action) => action.label === 'Scan for components again')?.onSelect;
    useEffect(() => {
      api.mounts += 1;
    }, []);
    return (
      <div data-testid="selected-preview">
        {props.chrome?.moreActions.map((action) => action.label).join(', ')}
        {props.chrome?.footer}
      </div>
    );
  },
}));

import {
  StyleSystemBrowser,
  styleSystemTab,
} from '../../src/extensions/workspaces/sessions/(frontend)/_components/StyleSystemBrowser';
import {
  authorSourceActionSlot,
  browserSelection,
  componentKeywords,
  componentMatchGroups,
  pickerIndex,
  thumbnailQueue,
  pickerResults,
  componentSearchIndex,
  componentDetail,
  searchComponentIndex,
  filteredComponents,
  forgetBrowserSelection,
  initialBrowserSelection,
  matchesQuery,
  rememberBrowserSelection,
  storyFolders,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/styleSystemBrowser';
import activity from '../../src/extensions/workspaces/sessions/(frontend)/activity-group/style-system.web';
import type { StyleSystemCatalogView } from '../../src/types/styleSystemCatalog';

const catalog: StyleSystemCatalogView = {
  projects: [
    {
      appPath: 'apps/web',
      configPath: 'apps/web/style-system.config.yaml',
      preset: 'web-app',
      settings: {},
      provenance: { presets: ['web-app'] },
    },
  ],
  components: [
    {
      title: 'Button',
      storyPath: 'packages/ui/Button.stories.tsx',
      tags: ['style-system'],
      shared: true,
      exports: [{ exportName: 'Disabled' }],
    },
    {
      title: 'Button',
      storyPath: 'apps/web/Button.stories.tsx',
      projectPath: 'apps/web',
      tags: ['web'],
      shared: false,
      exports: [{ exportName: 'Playground' }],
    },
  ],
  diagnostics: [],
  truncated: false,
};
afterEach(() => {
  forgetBrowserSelection('session');
  vi.clearAllMocks();
});

describe('Style system browser', () => {
  it('limits thumbnail loads and drops stale work without treating cancellation as failure', async () => {
    const enqueue = thumbnailQueue();
    const failed = vi.fn();
    const load = vi.fn(
      (signal: AbortSignal) =>
        new Promise<void>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason))),
    );
    const first = enqueue(load, failed);
    const second = enqueue(load, failed);
    const stale = enqueue(load, failed);
    const unavailable = vi.fn(async () => {
      throw new Error('Offline');
    });
    enqueue(unavailable, failed);
    expect(load).toHaveBeenCalledTimes(2);
    expect(unavailable).not.toHaveBeenCalled();
    stale();
    first();
    await vi.waitFor(() => expect(failed).toHaveBeenCalledTimes(1));
    expect(load).toHaveBeenCalledTimes(2);
    expect(unavailable).toHaveBeenCalledOnce();
    second();
  });
  it('pairs only complementary stories in one subsystem and directory, preserving exact rendering projects', () => {
    const web = {
      ...catalog.components[1]!,
      subsystem: { id: 'controls', label: 'Form controls', source: 'config' as const },
      platform: 'web' as const,
      componentStem: 'apps/web/Button',
    };
    const native = {
      ...web,
      platform: 'native' as const,
      projectPath: 'apps/mobile',
      storyPath: 'apps/web/Button.native.stories.tsx',
      tags: ['mobile'],
      exports: [{ exportName: 'Pressed' }],
    };
    const other = { ...web, componentStem: 'lib/Button', storyPath: 'lib/Button.stories.tsx' };
    const separate = {
      ...native,
      subsystem: { ...native.subsystem, id: 'other', label: 'Account' },
      storyPath: 'apps/web/Button.native.stories.jsx',
    };
    const index = pickerIndex([native, web, other, separate], 'Other');
    expect(index.scopes.map((s) => [s.label, s.count])).toEqual([
      ['Account', 1],
      ['Form controls', 2],
    ]);
    const selection = {
      ...initialBrowserSelection(),
      subsystemId: 'controls',
      query: 'FORM button MOBILE pressed apps/web',
    };
    rememberBrowserSelection('session', selection);
    const matches = pickerResults(index, browserSelection('session'));
    expect(matches.map((row) => row.stories)).toEqual([[web, native]]);
    expect(pickerResults(index, { ...selection, query: 'missing' })).toHaveLength(0);
    expect(pickerIndex([web, native, { ...web, storyPath: 'apps/web/Button.stories.jsx' }], 'Other').rows).toHaveLength(
      3,
    );
  });
  it('retains package group order when the first catalog entry does not match the query', () => {
    const components = [
      { ...catalog.components[0]!, title: 'Alpha', projectPath: 'packages/a' },
      { ...catalog.components[0]!, title: 'Beta matching', projectPath: 'packages/b' },
      { ...catalog.components[0]!, title: 'Gamma matching', projectPath: 'packages/a' },
    ];
    const matches = searchComponentIndex(componentSearchIndex(components), initialBrowserSelection(), 'matching');
    expect(matches.map((entry) => entry.component.title)).toEqual(['Gamma matching', 'Beta matching']);
  });
  it('filters by folder and every chosen tag without collapsing duplicate titles', () => {
    const selection = initialBrowserSelection();
    expect(filteredComponents(catalog, selection)).toHaveLength(2);
    expect(filteredComponents(catalog, { ...selection, folder: 'apps/web', tags: ['web'] })).toHaveLength(1);
    expect(filteredComponents(catalog, { ...selection, folder: 'apps/we' })).toHaveLength(0);
    expect(filteredComponents(catalog, { ...selection, tags: ['web', 'style-system'] })).toHaveLength(0);
    expect(
      catalog.components
        .filter((entry) => matchesQuery(componentKeywords(entry), 'BUTTON disabled'))
        .map((entry) => entry.storyPath),
    ).toEqual(['packages/ui/Button.stories.tsx']);
  });
  it('builds a compacted, depth-capped tree of story folders only', () => {
    const story = (storyPath: string) => ({ ...catalog.components[0]!, storyPath });
    const folders = storyFolders([
      story('packages/core/lib/src/components/A.stories.tsx'),
      story('packages/core/lib/src/components/B.stories.tsx'),
      story('packages/modes/x/src/a/b/c/d/e/C.stories.tsx'),
      story('packages/modes/y/D.stories.tsx'),
      story('Root.stories.tsx'),
    ]);
    expect(folders.map(({ path, depth, count }) => [path, depth, count])).toEqual([
      ['packages', 0, 4],
      ['packages/core', 1, 2],
      ['packages/core/lib', 2, 2],
      ['packages/core/lib/src/components', 3, 2],
      ['packages/modes', 1, 2],
      ['packages/modes/x', 2, 1],
      ['packages/modes/x/src/a/b/c/d/e', 3, 1],
      ['packages/modes/y', 2, 1],
    ]);
    expect(folders[3]!.label).toBe('src/components');
    expect(
      storyFolders(Array.from({ length: 8 }, (_, depth) => story(`${'d/'.repeat(depth + 1)}S.stories.tsx`))).map(
        (entry) => entry.depth,
      ),
    ).toEqual([0, 1, 2, 3, 4]);
  });
  it('opens one stable idle tab and retains session selection until close', () => {
    expect(activity.name).toBe('style system');
    expect(activity.marksBackgroundWork).toBe(false);
    expect(activity.activeSource?.isActive('session')).toBe(false);
    expect(styleSystemTab().id).toBe(styleSystemTab().id);
    // Sentence case, like the Conversation tab beside it.
    expect(styleSystemTab().label).toBe('Style system');
    rememberBrowserSelection('session', { ...initialBrowserSelection(), folder: 'apps' });
    expect(browserSelection('session').folder).toBe('apps');
    expect(browserSelection('other').folder).toBe('');
    styleSystemTab().onClose?.('session');
    expect(browserSelection('session').folder).toBe('');
  });
  it('does not mount a preview for catalog browsing or unassigned shared stories', () => {
    const props = slotPropsFixture({ sessionId: 'session' }).props;
    expect(renderToStaticMarkup(<StyleSystemBrowser {...props} initialCatalog={catalog} />)).not.toContain(
      'selected-preview',
    );
    rememberBrowserSelection('session', {
      ...initialBrowserSelection(),
      storyPath: catalog.components[0]!.storyPath,
      storyExport: 'Disabled',
    });
    const html = renderToStaticMarkup(<StyleSystemBrowser {...props} initialCatalog={catalog} />);
    expect(html).toContain('Choose a consuming project');
    expect(html).not.toContain('selected-preview');
    expect(api.styleSystemCatalog).not.toHaveBeenCalled();
  });
  it('counts in the singular for one, and offers Clear filters only when filters hide every story', () => {
    const props = slotPropsFixture({ sessionId: 'session' }).props;
    const one = { ...catalog, components: [catalog.components[1]!] };
    expect(renderToStaticMarkup(<StyleSystemBrowser {...props} initialCatalog={one} />)).toContain(
      'aria-label="1 component"',
    );
    rememberBrowserSelection('session', { ...initialBrowserSelection(), query: 'missing' });
    const hidden = renderToStaticMarkup(<StyleSystemBrowser {...props} initialCatalog={catalog} />);
    expect(hidden).toContain('No matching components');
    expect(hidden).toContain('Clear filters');
    expect(hidden).toContain('type="search"');
    forgetBrowserSelection('session');
    const empty = renderToStaticMarkup(
      <StyleSystemBrowser {...props} initialCatalog={{ ...catalog, components: [] }} />,
    );
    expect(empty).toContain('No stories found');
    expect(empty).not.toContain('Clear filters');
    expect(empty).toContain('Scan again');
    expect(empty).not.toContain('type="search"');
  });
  it('names a story file once when there is no package to name', () => {
    expect(componentDetail({ ...catalog.components[0]!, storyPath: 'Root.stories.tsx' })).toBe('Root.stories.tsx');
    expect(componentDetail(catalog.components[0]!)).toBe('ui · Button.stories.tsx');
    expect(componentDetail({ ...catalog.components[0]!, storyPath: 'packages/core/po-ui/src/A.stories.tsx' })).toBe(
      'po-ui · A.stories.tsx',
    );
    expect(componentDetail(catalog.components[1]!)).toBe('web · Button.stories.tsx');
  });
  it('mounts only the selected preview and shows Author for its explicit capability', () => {
    rememberBrowserSelection('session', {
      ...initialBrowserSelection(),
      storyPath: catalog.components[1]!.storyPath,
      storyExport: 'Playground',
      appPath: 'apps/web',
    });
    const props = slotPropsFixture({ sessionId: 'session' }).props;
    const open = renderToStaticMarkup(<StyleSystemBrowser {...props} initialCatalog={catalog} />);
    expect(open).toContain('selected-preview');
    // An open story offers the way back, and rescanning moves into More beside the preview's own Refresh.
    expect(open).toContain('All components');
    expect(open).toContain('Copy story path, Scan for components again');
    expect(open).not.toContain('aria-label="Scan for components again"');
    expect(renderToStaticMarkup(<StyleSystemBrowser {...props} initialCatalog={catalog} />)).not.toContain(
      'Author this story',
    );
    const action = { version: 1 as const, createTab: vi.fn() };
    const authorProps = {
      ...props,
      activeModes: [],
      slotData: () => [{ pluginId: 'author', id: 'author', order: 0, data: action }],
    } as unknown as typeof props;
    expect(renderToStaticMarkup(<StyleSystemBrowser {...authorProps} initialCatalog={catalog} />)).toContain(
      'Author this story',
    );
    expect(authorSourceActionSlot.parse?.({ version: 1, createTab: 'bad' })).toBeNull();
  });
});

describe('Style system browser recovery', () => {
  const domClient = 'react-dom/client';
  const mount = async (node: ReactNode) => {
    const { createRoot } = (await import(domClient)) as {
      createRoot(container: Element): { render(children: ReactNode): void; unmount(): void };
    };
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => root.render(node));
    return {
      container,
      click: async (label: string) => {
        const button = [...container.querySelectorAll('button')].find((entry) => entry.textContent === label);
        expect(button, label).toBeDefined();
        await act(async () => button!.click());
      },
      unmount: () => {
        act(() => root.unmount());
        container.remove();
      },
    };
  };
  const failure = { ok: false, error: "Couldn't scan for stories.", detail: 'ENOENT style-system.config.yaml' };

  it('retains scoped search across a paired preview and clears it with Escape or the clear button', async () => {
    const web = {
      ...catalog.components[1]!,
      subsystem: { id: 'controls', label: 'Form controls', source: 'config' as const },
      componentStem: 'apps/web/Button',
      platform: 'web' as const,
    };
    const native = {
      ...web,
      platform: 'native' as const,
      storyPath: 'apps/web/Button.native.stories.tsx',
      tags: ['mobile'],
    };
    rememberBrowserSelection('session', { ...initialBrowserSelection(), subsystemId: 'controls', query: 'mobile' });
    const { props } = slotPropsFixture({ sessionId: 'session' });
    const view = await mount(
      <StyleSystemBrowser
        {...props}
        initialCatalog={{ ...catalog, components: [native, web, catalog.components[0]!] }}
      />,
    );
    try {
      const input = () => view.container.querySelector('input[type="search"]') as HTMLInputElement;
      expect(view.container.querySelector('[role=status]')?.textContent).toBe('1 of 2');
      expect(view.container.textContent).toContain('Web · Native');
      await act(async () =>
        view.container.querySelector<HTMLButtonElement>('button[title="apps/web/Button.stories.tsx"]')!.click(),
      );
      expect(browserSelection('session').storyPath).toBe(web.storyPath);
      await view.click('All components');
      expect(input().value).toBe('mobile');
      await act(async () => {
        input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      });
      expect(browserSelection('session')).toMatchObject({ query: '', subsystemId: 'controls' });
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input(), 'absent');
        input().dispatchEvent(new Event('input', { bubbles: true }));
      });
      expect(view.container.textContent).toContain('No matching components');
      await act(async () => view.container.querySelector<HTMLButtonElement>('[aria-label="Clear search"]')!.click());
      expect(input().value).toBe('');
      await act(async () => view.container.querySelector<HTMLButtonElement>('[aria-label="Diagnostics"]')!.click());
      expect(view.container.textContent).toContain('No discovery issues');
    } finally {
      view.unmount();
    }
  });
  it('keeps the cards and the same preview through a failed rescan, and says so', async () => {
    rememberBrowserSelection('session', {
      ...initialBrowserSelection(),
      storyPath: catalog.components[1]!.storyPath,
      storyExport: 'Playground',
      appPath: 'apps/web',
    });
    api.mounts = 0;
    api.styleSystemCatalog.mockResolvedValueOnce(failure);
    const { props } = slotPropsFixture({ sessionId: 'session' });
    const view = await mount(<StyleSystemBrowser {...props} initialCatalog={catalog} />);
    try {
      expect(api.mounts).toBe(1);
      await act(async () => api.rescan!());
      expect(api.styleSystemCatalog).toHaveBeenCalledWith('session', { refresh: true });
      expect(view.container.querySelector('[role="alert"]')?.textContent).toContain("Couldn't scan for stories.");
      // The raw diagnostic stays closed behind Show details.
      expect(view.container.querySelector('details')?.open).toBe(false);
      expect(view.container.querySelector('[role="alert"] strong')?.textContent).not.toContain('ENOENT');
      expect(view.container.querySelector('[data-testid="selected-preview"]')).not.toBeNull();
      expect(api.mounts).toBe(1);
    } finally {
      view.unmount();
    }
  });

  it('loads the catalog when Try again follows a failed first load', async () => {
    api.styleSystemCatalog.mockResolvedValueOnce(failure).mockResolvedValueOnce({ ok: true, catalog });
    const { props } = slotPropsFixture({ sessionId: 'session' });
    const view = await mount(<StyleSystemBrowser {...props} />);
    try {
      expect(view.container.textContent).toContain("Couldn't scan for stories.");
      expect(view.container.textContent).not.toContain('Button');
      await view.click('Try again');
      expect(api.styleSystemCatalog).toHaveBeenLastCalledWith('session', { refresh: true });
      expect(view.container.textContent).not.toContain("Couldn't scan for stories.");
      expect(view.container.textContent).toContain('Button');
    } finally {
      view.unmount();
    }
  });

  it('keeps a rejected request hidden until Show details is opened', async () => {
    api.styleSystemCatalog.mockRejectedValueOnce(new Error('fetch failed: ECONNRESET'));
    const { props } = slotPropsFixture({ sessionId: 'session' });
    const view = await mount(<StyleSystemBrowser {...props} />);
    try {
      expect(view.container.textContent).toContain("Couldn't scan for stories.");
      const details = view.container.querySelector('details')!;
      expect(details.open).toBe(false);
      expect(details.querySelector('summary')?.textContent).toBe('Show details');
      await act(async () => details.querySelector('summary')!.click());
      expect(details.open).toBe(true);
      expect(details.querySelector('pre')?.textContent).toBe('fetch failed: ECONNRESET');
    } finally {
      view.unmount();
    }
  });
});

describe('indexed native component search', () => {
  const components = Array.from({ length: 80 }, (_, index) => ({
    ...catalog.components[index % 2]!,
    title: `Button ${index}`,
    storyPath: `${index % 2 ? 'apps/web' : 'packages/core/ui'}/Button${index}.stories.tsx`,
  }));
  const index = componentSearchIndex(components);
  it('keeps package-first catalog order and duplicate titles/paths distinct', () => {
    const matches = searchComponentIndex(index, initialBrowserSelection(), '');
    expect(matches.map((entry) => entry.component)).toEqual([
      ...components.filter((_, i) => i % 2 === 0),
      ...components.filter((_, i) => i % 2 === 1),
    ]);
    expect(componentMatchGroups(matches, 3).flatMap((group) => group.rows)).toHaveLength(3);
    let count = 3;
    while (count < matches.length) count += 3;
    expect(componentMatchGroups(matches, count).flatMap((group) => group.rows)).toEqual(
      matches.map((entry) => entry.component),
    );
    expect(matches.at(-1)?.component).toBe(components[79]);
  });
  it('orders groups by their first matching member, not their first unfiltered member', () => {
    const entries = [{ ...components[0]!, tags: ['excluded'] }, components[1]!, { ...components[2]!, tags: ['web'] }];
    const matches = searchComponentIndex(componentSearchIndex(entries), { folder: '', tags: ['web'] }, '');
    expect(matches.map((entry) => entry.component)).toEqual([entries[1], entries[2]]);
  });
  it('projects expensive export keywords only once per index, not per query', () => {
    const exports = vi.fn(() => [{ exportName: 'Playground', label: 'Default story' }]);
    const entry = {
      ...components[0]!,
      get exports() {
        return exports();
      },
    };
    const projected = componentSearchIndex([entry]);
    searchComponentIndex(projected, initialBrowserSelection(), 'default');
    searchComponentIndex(projected, initialBrowserSelection(), 'playground');
    expect(exports).toHaveBeenCalledOnce();
  });
  it('matches title/path/tags/export labels with AND terms and exact folder boundaries', () => {
    for (const query of ['', 'BUTTON disabled', 'WEB playground', 'missing']) {
      const selection = { ...initialBrowserSelection(), folder: 'apps/web', tags: ['web'] };
      const expected = filteredComponents({ ...catalog, components }, selection).filter((entry) =>
        matchesQuery(componentKeywords(entry), query),
      );
      expect(searchComponentIndex(index, selection, query).map((entry) => entry.component)).toEqual(expected);
    }
    expect(searchComponentIndex(index, { folder: 'apps/we', tags: [] }, '')).toEqual([]);
    expect(componentMatchGroups([], 3)).toEqual([]);
    expect(
      searchComponentIndex(componentSearchIndex([components[79]!]), initialBrowserSelection(), '')[0]?.component,
    ).toBe(components[79]);
  });
});

it('localizes discovery controls while preserving story titles and source paths', async () => {
  const { registerLocaleCatalog, setLocale, resetLocaleForTests } = await import('@agimon-ai/po-core/web');
  registerLocaleCatalog('zh-CN', {
    'styleSystem.ui.searchComponents': '搜索组件',
    'styleSystem.ui.chooseAComponent': '选择组件',
    'styleSystem.ui.filterComponents': '筛选组件',
  });
  setLocale('zh-CN');
  try {
    const props = slotPropsFixture({ sessionId: 'localized' }).props;
    const html = renderToStaticMarkup(<StyleSystemBrowser {...props} initialCatalog={catalog} />);
    expect(html).toContain('筛选组件');
    expect(html).toContain(catalog.components[0]!.storyPath);
    expect(catalog.components[0]!.exports[0]!.exportName).toBe('Disabled');
  } finally {
    resetLocaleForTests();
  }
});
