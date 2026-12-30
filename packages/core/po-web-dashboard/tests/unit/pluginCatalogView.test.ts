// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';

import { ScopeSwitch } from '../../src/web/components/ScopeSwitch';
import {
  OrgLibraryView,
  type OrgLibraryItem,
  type OrgLibraryViewProps,
} from '../../src/web/features/plugins/OrgLibraryView';
import {
  ALL_CATEGORIES,
  BUILTIN_CATEGORY,
  MADE_BY_PO_CATEGORY,
  CatalogSearch,
  EXTERNAL_CATEGORY,
  PluginCatalogView,
  type PluginCatalogViewProps,
} from '../../src/web/features/plugins/PluginCatalogView';
import { PluginMark } from '../../src/web/features/plugins/PluginMark';
import { PluginsPageView } from '../../src/web/features/plugins/PluginsPageView';

const scope: PluginCatalogViewProps['scope'] = { kind: 'host', host: 'This computer', label: 'This computer' };

function catalog(overrides: Partial<PluginCatalogViewProps>) {
  const props: PluginCatalogViewProps = {
    plugins: [],
    categories: ['Writing'],
    category: ALL_CATEGORIES,
    onCategoryChange: () => undefined,
    query: '',
    onQueryChange: () => undefined,
    scope,
    scopes: [scope],
    onScopeChange: () => undefined,
    destination: 'Joins Everyday (host default)',
    status: 'ready',
    onOpen: () => undefined,
    onInstall: () => undefined,
    onTurnOn: () => undefined,
    ...overrides,
  };
  return createElement(PluginCatalogView, props);
}
function render(overrides: Partial<PluginCatalogViewProps>) {
  return renderToStaticMarkup(catalog(overrides));
}
it('opens Home from the plugin name and Settings only from the attention action', async () => {
  const plugin: PluginCatalogViewProps['plugins'][number] = {
    id: 'example',
    name: 'Example',
    description: '',
    category: 'Writing',
    icon: 'puzzle',
    publisher: 'Po',
    source: 'po',
    install: 'installed',
    setup: 'needs-setup',
    inPresets: ['Everyday'],
    attention: 1,
  };
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  const root = createRoot(host);
  const onOpen = vi.fn();
  try {
    await act(async () => root.render(catalog({ plugins: [plugin], onOpen })));
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Example"]')!.click());
    await act(async () =>
      host.querySelector<HTMLButtonElement>('button[aria-label="1 item needs attention in Example"]')!.click(),
    );
    expect(onOpen.mock.calls).toEqual([[plugin], [plugin, 'settings']]);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it('offers only a detail page for an installed local plugin', () => {
  const markup = render({
    category: BUILTIN_CATEGORY,
    plugins: [
      {
        id: 'local:acme',
        localPluginId: 'acme',
        name: 'Acme',
        description: '',
        category: 'Local plugins',
        icon: 'puzzle',
        publisher: '',
        source: 'po',
        install: 'installed',
        setup: 'none',
        inPresets: [],
      },
    ],
  });
  expect(markup).toContain('aria-label="Acme"');
  expect(markup).toContain('Built in');
  expect(markup).not.toContain('Turn on</button>');
  expect(markup).not.toContain('Install</button>');
});

it.each([0, 1, 2])('shows an independently accessible attention action for %d items', (attention) => {
  const markup = render({
    plugins: [
      {
        id: 'example',
        name: 'Example',
        description: '',
        category: 'Writing',
        icon: 'puzzle',
        publisher: 'Po',
        source: 'po',
        install: 'installed',
        setup: 'needs-setup',
        inPresets: ['Everyday'],
        attention,
      },
    ],
  });
  expect(markup).toContain('aria-label="Example"');
  if (attention === 0) expect(markup).not.toContain('attention in Example');
  else
    expect(markup).toContain(`aria-label="${attention === 1 ? '1 item needs' : '2 items need'} attention in Example"`);
});
it('tells an empty catalog apart from a search or category that hides every plugin', () => {
  const empty = render({});
  expect(empty).toContain('No plugins yet');
  expect(empty).not.toContain('No plugins match');
  expect(empty).not.toContain('Clear search');

  const search = render({ query: 'voice' });
  expect(search).toContain('No plugins match');
  expect(search).toContain('Nothing matches &quot;voice&quot;');
  expect(search).toContain('Clear search</button>');

  const category = render({ category: 'Writing' });
  expect(category).toContain('Nothing in this category yet');
  expect(category).toContain('Show all plugins</button>');
});

it('locks installs during a write without reporting a disconnected host', () => {
  const plugins: PluginCatalogViewProps['plugins'] = [
    {
      id: 'example',
      name: 'Example',
      description: '',
      category: 'Writing',
      icon: 'puzzle',
      publisher: 'Po',
      source: 'po',
      install: 'available',
      setup: 'none',
      inPresets: [],
    },
  ];
  const pending = render({ plugins, pending: true });
  expect(pending).not.toContain('Install</button>');
  expect(pending).toContain('Example');
  expect(pending).not.toContain('answering right now');
  expect(render({ plugins, offline: true })).toContain('answering right now');
});

it('offers Retry when the list failed to load', () => {
  const markup = render({ status: 'error', error: 'Host offline', onRetry: () => undefined });
  expect(markup).toContain('role="alert"');
  expect(markup).toContain('Host offline');
  expect(markup).toContain('Retry</button>');
});

it("draws a plugin's logo before its own mark, and its mark before the generic icon", () => {
  const AcmeLogo = () => createElement('svg', { 'data-acme': '' });
  const draw = (props: Parameters<typeof PluginMark>[0]) => renderToStaticMarkup(createElement(PluginMark, props));

  const logo = draw({ icon: 'puzzle', logo: '/acme.svg', mark: AcmeLogo });
  expect(logo).toContain('src="/acme.svg"');
  expect(logo).not.toContain('data-acme');

  const mark = draw({ icon: 'puzzle', mark: AcmeLogo });
  expect(mark).toContain('data-acme');
  expect(mark).toContain('text-po-green');

  const icon = draw({ icon: 'puzzle' });
  expect(icon).not.toContain('data-acme');
  expect(icon).toContain('text-po-green');
});

it('groups Installed plugins by operational state when unfiltered and flattens when searching', () => {
  const plugins = [
    {
      id: 'needs-check',
      name: 'Image maker',
      description: 'Generate images',
      category: 'media',
      icon: 'puzzle' as const,
      publisher: 'Po',
      source: 'po' as const,
      install: 'installed' as const,
      setup: 'needs-setup' as const,
      inPresets: ['Everyday'],
      attention: 1,
    },
    {
      id: 'active-one',
      name: 'Schedule',
      description: 'Reminders',
      category: 'automation',
      icon: 'puzzle' as const,
      publisher: 'Po',
      source: 'po' as const,
      install: 'installed' as const,
      setup: 'ready' as const,
      inPresets: ['Everyday'],
    },
    {
      id: 'off-one',
      name: 'Canvas',
      description: 'Boards',
      category: 'design',
      icon: 'puzzle' as const,
      publisher: 'Po',
      source: 'po' as const,
      install: 'installed' as const,
      setup: 'none' as const,
      inPresets: [],
    },
    {
      id: 'local:team',
      localPluginId: 'team',
      name: 'Team',
      description: 'Built-in team',
      category: 'Local plugins',
      icon: 'puzzle' as const,
      publisher: '',
      source: 'po' as const,
      install: 'installed' as const,
      setup: 'none' as const,
      inPresets: [],
    },
  ];
  const grouped = render({ mode: 'installed', plugins, categories: ['media', 'automation'] });
  expect(grouped).toContain('Needs attention');
  expect(grouped).toContain('On in This computer · 1');
  expect(grouped).toContain('Off · 1');
  expect(grouped).toContain('Default · 1');
  expect(grouped).toContain('Team');
  expect(grouped).not.toContain('Built in');
  expect(grouped).not.toContain('Installing');
  expect(grouped).toContain('Schedule');
  expect(grouped).toContain('Canvas');
  expect(grouped).not.toContain(EXTERNAL_CATEGORY);

  const searched = render({ mode: 'installed', plugins, query: 'image', categories: ['media'] });
  expect(searched).not.toContain('Needs attention');
  expect(searched).toContain('Image maker');
});

it('reads On and Off against the chosen preset and offers the preset chooser', () => {
  const entry = (id: string, inPresets: string[]) => ({
    id,
    name: id,
    description: '',
    category: 'design',
    icon: 'puzzle' as const,
    publisher: 'Po',
    source: 'po' as const,
    install: 'installed' as const,
    setup: 'none' as const,
    inPresets,
  });
  const plugins = [entry('Alpha', ['Everyday']), entry('Beta', ['Review'])];
  const presetOptions = [
    { name: 'Everyday', isDefault: true },
    { name: 'Review', isDefault: false },
  ];
  const markup = render({
    mode: 'installed',
    plugins,
    presetOptions,
    preset: 'Review',
    onPresetChange: () => undefined,
    onPresets: () => undefined,
  });
  expect(markup).toContain('On in Review · 1');
  expect(markup).toContain('Off · 1');
  expect(markup).toContain('data-testid="plugins-preset"');
  expect(markup).not.toContain('>Presets</button>');
});

it('shows the Installed empty state with a Discover plugins action', () => {
  const markup = render({ mode: 'installed', plugins: [], onBrowseDiscover: () => undefined });
  expect(markup).toContain('No plugins installed');
  expect(markup).toContain('Discover plugins</button>');
});

it('shows the Discover empty state with See installed once everything is installed', () => {
  const markup = render({ mode: 'discover', plugins: [], onBrowseInstalled: () => undefined });
  expect(markup).toContain('Nothing new to add');
  expect(markup).toContain('See installed</button>');
  // Without anything installed, an empty Discover still reads as an empty catalog.
  expect(render({ mode: 'discover', plugins: [] })).toContain('No plugins yet');
});

it('keeps error state mutually exclusive from cards', () => {
  const markup = render({
    status: 'error',
    error: 'Timeout',
    plugins: [
      {
        id: 'stale',
        name: 'Stale plugin',
        description: 'Should not render with error',
        category: 'Writing',
        icon: 'puzzle',
        publisher: 'Po',
        source: 'po',
        install: 'installed',
        setup: 'none',
        inPresets: [],
      },
    ],
  });
  expect(markup).toContain('Timeout');
  expect(markup).not.toContain('Stale plugin');
});

it('renders PluginsPageView with two tabs, installed count, attention sr-only text, and hides scope switch on library tab', () => {
  const scopeSwitch = createElement(ScopeSwitch, {
    scope,
    scopes: [scope, { kind: 'workspace', host: 'This computer', label: 'sample-site' }],
    onScopeChange: () => undefined,
  });
  const onInstalled = renderToStaticMarkup(
    createElement(PluginsPageView, {
      tab: 'installed',
      onTabChange: () => undefined,
      installedCount: 5,
      installedAttention: 2,
      scopeSwitch,
      installed: createElement('div', null, 'installed-body'),
      discover: createElement('div', null, 'discover-body'),
      presets: createElement('div', null, 'presets-body'),
      library: createElement('div', null, 'library-body'),
    }),
  );
  expect(onInstalled).toContain('Installed');
  expect(onInstalled).toContain('>5<');
  expect(onInstalled).toContain('2 to check');
  expect(onInstalled).toContain('Discover');
  expect(onInstalled).not.toContain('Presets');
  expect(onInstalled).not.toContain('Org library');
  expect(onInstalled).toContain('aria-label="Viewing"');
  expect(onInstalled).toContain('>Viewing</span>');
  expect(onInstalled).toMatch(/<button[^>]*aria-pressed="true"[^>]*>This computer<[/]button>/);
  expect(onInstalled).toMatch(/<button[^>]*aria-pressed="false"[^>]*>sample-site<[/]button>/);

  const onLibrary = renderToStaticMarkup(
    createElement(PluginsPageView, {
      tab: 'library',
      onTabChange: () => undefined,
      scopeSwitch,
      installed: createElement('div', null, 'installed-body'),
      discover: createElement('div', null, 'discover-body'),
      presets: createElement('div', null, 'presets-body'),
      library: createElement('div', null, 'library-body'),
    }),
  );
  expect(onLibrary).toContain('library-body');
  expect(onLibrary).not.toContain('aria-label="Viewing"');
});

it('provides a standalone header and switcher when OrgLibraryView is embedded', () => {
  const sample: OrgLibraryItem = {
    id: 'team-feedback',
    name: 'Team feedback',
    version: '1.2.0',
    enabled: true,
    desktop: false,
  };
  const noop = () => undefined;
  const baseProps: OrgLibraryViewProps = {
    role: 'owner',
    orgName: 'Acme',
    environment: 'desktop',
    tab: 'org',
    onTabChange: noop,
    state: 'ready',
    releases: [sample],
    review: null,
    selected: sample,
    archive: sample,
    query: '',
    onQueryChange: noop,
    uploadContent: null,
    onReview: noop,
    onClose: noop,
    onConfirm: noop,
    onRetry: noop,
    onProvenance: noop,
    embedded: true,
  };
  const ready = renderToStaticMarkup(createElement(OrgLibraryView, baseProps));
  expect(ready).toContain('Acme library');
  expect(ready).toContain('Org library</button>');
  expect(ready).toContain('My plugins</button>');

  const signedOut = renderToStaticMarkup(createElement(OrgLibraryView, { ...baseProps, state: 'signed-out' }));
  expect(signedOut).not.toContain('Team feedback');
  expect(signedOut).toContain('Sign in with Po to see the plugins your organization shares.');
});
it('keeps installed entries on Discover and replaces the hero and shelf when searching', async () => {
  const plugins: PluginCatalogViewProps['plugins'] = Array.from({ length: 9 }, (_, index) => ({
    id: index === 0 ? 'image-gen' : String(index),
    name: index === 0 ? 'Image maker' : 'Plugin ' + index,
    description: 'Description',
    source: 'po',
    category: 'creative',
    publisher: 'Po',
    install: 'installed',
    inPresets: ['copilot'],
    icon: 'image',
    setup: 'ready',
  }));
  const onCategoryChange = vi.fn();
  const onOpen = vi.fn();
  const onPresets = vi.fn();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    await act(async () => root.render(catalog({ plugins, onOpen, onCategoryChange, searchInHeader: true })));
    expect(host.querySelectorAll('button[aria-label^="Plugin "]')).toHaveLength(6);
    expect(host.querySelector('input')).toBeNull();
    for (const name of ['View plugin', 'See all', 'Creative', 'Productivity', 'Development', 'Other'])
      await act(async () => [...host.querySelectorAll('button')].find((b) => b.textContent.startsWith(name))!.click());
    expect(onOpen).toHaveBeenCalledWith(plugins[0]);
    expect(onCategoryChange.mock.calls.flat()).toEqual([
      MADE_BY_PO_CATEGORY,
      'creative',
      'productivity',
      'development',
      'other',
    ]);
    await act(async () => root.render(catalog({ plugins, query: 'Plugin' })));
    expect(host.textContent).toContain('Search results');
    expect(host.textContent).not.toContain('Featured plugin');
    expect(host.textContent).not.toContain('Made by Po');
    await act(async () => root.render(catalog({ plugins, mode: 'installed', onPresets })));
    await act(async () => [...host.querySelectorAll('button')].find((b) => b.textContent === 'Presets')!.click());
    expect(onPresets).toHaveBeenCalledOnce();
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
it('places the controlled search in the template header', () => {
  const markup = renderToStaticMarkup(
    createElement(PluginsPageView, {
      tab: 'discover',
      onTabChange: vi.fn(),
      search: createElement(CatalogSearch, { query: 'video', onQueryChange: vi.fn() }),
      renderPageHeader: ({ actions }) => createElement('header', null, actions),
      installed: null,
      discover: null,
      presets: null,
    }),
  );
  expect(markup).toContain('value="video"');
});
