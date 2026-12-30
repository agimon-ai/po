// @vitest-environment jsdom
import type { PluginMarketplaceCatalog } from '@agimon-ai/po-core/apiContracts';
import { EmptyState } from '@agimon-ai/po-web-components';
import { act, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type { PluginCatalogViewProps } from '../../src/web/features/plugins/PluginCatalogView';

const api = vi.hoisted(() => ({
  stepUp: vi.fn(),
  readOrgLibrary: vi.fn(),
  selfHost: false,
  listProviders: vi.fn(),
  hash: '',
  search: {} as Record<string, unknown>,
  navigate: vi.fn(),
  readCatalog: vi.fn(),
  readExternalPlugins: vi.fn(),
  readInstall: vi.fn(),
  startInstall: vi.fn(),
  readReviewedRuntime: vi.fn(),
  installReviewedRuntime: vi.fn(),
  readPresetSettings: vi.fn(),
  removePresetLayer: vi.fn(),
  listSettingsRepositories: vi.fn(
    async (): Promise<{ ok: true; repositories: readonly { id: string }[] } | { ok: false; error: string }> => ({
      ok: true,
      repositories: [],
    }),
  ),
  view: undefined as PluginCatalogViewProps | undefined,
  detailProps: undefined as import('../../src/web/features/plugins/PluginDetailView').PluginDetailViewProps | undefined,
  webPlugins: [] as { id: string; packageName?: string; tabs?: { id: string; label: string }[] }[],
  diagnostics: [] as { kind: 'conflict' | 'error'; pluginId: string; message: string }[],
  panels: [] as { id: string; pluginId: string; pluginPage?: string; label?: string; detail: string }[],
  sections: [] as {
    id: string;
    pluginId: string;
    label: string;
    detail: string;
    groups?: { signInProvider: string }[];
  }[],
  repositoryPanels: [] as {
    pluginId: string;
    pluginPage?: string;
    label: string;
    detail: string;
    component: unknown;
  }[],
}));
vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => api.navigate,
  useRouterState: ({ select }: { select: (state: { location: { hash: string } }) => unknown }) =>
    select({ location: { hash: api.hash } }),
  useSearch: () => api.search,
}));
vi.mock('@tanstack/react-store', () => ({
  useStore: (_store: unknown, select?: (state: unknown) => unknown) =>
    select
      ? select({
          order: ['workspace'],
          byId: { workspace: { id: 'workspace', root: '/workspace', name: 'Workspace' } },
        })
      : {},
}));
vi.mock('../../src/web/stores/workspacesStore', () => ({ workspacesStore: {}, workspaceHostLabelsStore: {} }));
vi.mock('../../src/web/stores/useWebPluginRegistry', () => ({ useWebPluginRegistry: () => 0 }));
vi.mock('../../src/web/lib/hostIdentity', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/web/lib/hostIdentity')>()),
  defaultHostId: () => undefined,
}));
vi.mock('../../src/web/lib/pluginMarketplaceApi', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/web/lib/pluginMarketplaceApi')>()),
  ...api,
}));
vi.mock('../../src/web/lib/settingsApi', () => api);
vi.mock('../../src/web/lib/authApi', () => api);
vi.mock('../../src/web/lib/pluginRegistry', () => {
  const registry = {
    installedWebPlugins: () => api.webPlugins,
    webPluginDiagnostics: () => api.diagnostics,
    pluginOnboarding: () => [],
    pluginSettingsSections: (scope: string) => (scope === 'host' ? api.sections : []),
    pluginSettingsPanels: () => api.panels,
    pluginRepositorySettingsPanels: (workspaceId: string) => (workspaceId === 'workspace' ? api.repositoryPanels : []),
  };
  return { webPluginRegistryForHost: () => registry };
});
vi.mock('../../src/web/components/ContributedSettings', () => ({
  ContributedSettings: ({ section }: { section: { label: string } }) => createElement('p', null, section.label),
}));
vi.mock('../../src/web/components/SettingsPanelHost', () => ({
  SettingsPanelHost: ({ panel }: { panel: { id: string } }) => createElement('p', null, panel.id),
}));
vi.mock('../../src/web/features/plugins/ExternalPluginPage', () => ({ ExternalPluginPage: () => null }));
vi.mock('../../src/web/lib/orgLibraryApi', () => ({ readOrgLibrary: api.readOrgLibrary }));
vi.mock('../../src/web/lib/selfHostShell', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/web/lib/selfHostShell')>()),
  isSelfHostShell: () => api.selfHost,
}));
vi.mock('../../src/web/features/plugins/OrgLibrary', () => ({
  OrgLibrary: () => createElement('p', null, 'Live org library'),
}));
vi.mock('../../src/web/features/plugins/PluginDetailView', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/web/features/plugins/PluginDetailView')>();
  return {
    PluginDetailView: (props: import('../../src/web/features/plugins/PluginDetailView').PluginDetailViewProps) => {
      api.detailProps = props;
      return api.hash ? createElement(original.PluginDetailView, props) : (props.settings ?? null);
    },
  };
});
vi.mock('../../src/web/features/plugins/PluginOnboarding', () => ({ PluginOnboarding: () => null }));
vi.mock('../../src/web/features/plugins/PluginsPageView', () => ({
  PluginsPageView: ({
    tab,
    onTabChange,
    installed,
    discover,
    presets,
    library,
  }: {
    tab: string;
    onTabChange: (next: string) => void;
    installed: ReactNode;
    discover: ReactNode;
    presets: ReactNode;
    library?: ReactNode;
  }) =>
    createElement(
      'div',
      null,
      createElement('button', { type: 'button', onClick: () => onTabChange('installed') }, 'Installed'),
      createElement('button', { type: 'button', onClick: () => onTabChange('discover') }, 'Discover'),
      createElement('button', { type: 'button', onClick: () => onTabChange('presets') }, 'Presets'),
      createElement('button', { type: 'button', onClick: () => onTabChange('library') }, 'Org library'),
      tab === 'library' ? library : tab === 'discover' ? discover : tab === 'presets' ? presets : installed,
    ),
}));
vi.mock('../../src/web/features/plugins/PluginCatalogView', () => ({
  ALL_CATEGORIES: 'All',
  CatalogSearch: () => null,
  MADE_BY_PO_CATEGORY: 'Made by Po',
  BUILTIN_CATEGORY: 'Built in',
  EXTERNAL_CATEGORY: 'External',
  PluginCatalogView: (props: PluginCatalogViewProps) => {
    api.view = props;
    return null;
  },
}));

import { PluginsPage } from '../../src/web/features/plugins/PluginsPage';

const layer = {
  id: 'team',
  name: 'Team',
  description: 'Team',
  category: 'productivity',
  icon: 'users',
  publisher: 'Po',
  tier: 'plugin' as const,
  packages: ['@agimon-ai/po-team'],
  installed: true,
  installable: false,
};
const presets = {
  defaultPreset: 'default',
  presets: [{ name: 'default', description: '', layers: [] }],
  alwaysIncluded: [],
  hash: 'hash',
  defaultHash: 'hash',
};
const roots: ReturnType<typeof createRoot>[] = [];

beforeEach(() => {
  vi.clearAllMocks();
  api.hash = '';
  api.readOrgLibrary.mockResolvedValue(null);
  api.selfHost = false;
  api.search = {};
  api.view = undefined;
  api.detailProps = undefined;
  api.webPlugins = [];
  api.diagnostics = [];
  api.panels = [];
  api.repositoryPanels = [];
  api.sections = [];
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  api.readExternalPlugins.mockResolvedValue({ ok: true, value: { domains: [], plugins: [] } });
  api.readPresetSettings.mockResolvedValue({ ok: true, presets });
});
afterEach(async () => {
  for (const root of roots.splice(0)) await act(async () => root.unmount());
  vi.useRealTimers();
});

it.each([
  { supportedScopes: ['host'] as const, scope: 'host', choices: ['host'] },
  { supportedScopes: undefined, scope: 'workspace:workspace', choices: ['host', 'workspace'] },
])('waits for supported scopes before reading presets ($scope)', async ({ supportedScopes, scope, choices }) => {
  let answer!: (value: { ok: true; value: PluginMarketplaceCatalog }) => void;
  api.readCatalog.mockReturnValue(
    new Promise((resolve) => {
      answer = resolve;
    }),
  );
  const root = createRoot(document.createElement('div'));
  roots.push(root);
  api.search = scope === 'host' ? {} : { scope: 'workspace' };
  await act(async () => root.render(createElement(PluginsPage, { workspaceId: 'workspace' })));
  expect(api.readPresetSettings).not.toHaveBeenCalled();
  expect(api.readExternalPlugins).not.toHaveBeenCalled();
  await act(async () =>
    answer({
      ok: true,
      value: {
        layers: [layer],
        ...(supportedScopes ? { supportedScopes: [...supportedScopes] } : {}),
      },
    }),
  );
  expect(api.readPresetSettings).toHaveBeenCalledExactlyOnceWith(scope);
  expect(api.view?.scopes.map((entry) => entry.kind)).toEqual(choices);
  expect(api.readExternalPlugins).toHaveBeenCalledWith(scope === 'host' ? undefined : 'workspace');
});

it.each([undefined, null, { release: 'invalid', organization: 'org' }, { release: 'a'.repeat(64) }])(
  'never falls through to legacy activation for malformed reviewed metadata %j',
  async (reviewedRuntime) => {
    api.readCatalog.mockResolvedValue({
      ok: true,
      value: { layers: [{ ...layer, reviewedRuntime }], supportedScopes: ['host'] },
    });
    const root = createRoot(document.createElement('div'));
    roots.push(root);
    await act(async () => root.render(createElement(PluginsPage)));
    await act(async () => api.view!.onTurnOn(api.view!.plugins[0]!));
    expect(api.startInstall).not.toHaveBeenCalled();
    expect(api.readReviewedRuntime).not.toHaveBeenCalled();
  },
);

it('opens fresh cloud review only for an authoritative marked host entry', async () => {
  const release = 'a'.repeat(64);
  api.readCatalog.mockResolvedValue({
    ok: true,
    value: { layers: [{ ...layer, reviewedRuntime: { release, organization: 'org-1' } }], supportedScopes: ['host'] },
  });
  api.readReviewedRuntime.mockResolvedValue({ ok: false, error: 'Cloud runtime installation is unavailable.' });
  const root = createRoot(document.createElement('div'));
  roots.push(root);
  await act(async () => root.render(createElement(PluginsPage)));
  await act(async () => api.view!.onTurnOn(api.view!.plugins[0]!));
  expect(api.startInstall).not.toHaveBeenCalled();
  expect(api.readReviewedRuntime).toHaveBeenCalledExactlyOnceWith(release);
  expect(api.installReviewedRuntime).not.toHaveBeenCalled();
});

it('does not treat an org installation as a workspace preset change', async () => {
  api.readCatalog.mockResolvedValue({
    ok: true,
    value: { layers: [{ ...layer, reviewedRuntime: { release: 'a'.repeat(64), organization: 'org-1' } }] },
  });
  const root = createRoot(document.createElement('div'));
  roots.push(root);
  api.search = { scope: 'workspace' };
  await act(async () => root.render(createElement(PluginsPage, { workspaceId: 'workspace' })));
  await act(async () => api.view!.onTurnOn(api.view!.plugins[0]!));
  expect(api.startInstall).not.toHaveBeenCalled();
  expect(api.readReviewedRuntime).not.toHaveBeenCalled();
});

it.each(['succeeded', 'failed', 'cancelled'] as const)(
  'handles a settled POST result without polling (%s)',
  async (state) => {
    vi.useFakeTimers();
    api.search = { scope: 'host' };
    api.readCatalog.mockResolvedValue({ ok: true, value: { layers: [layer], supportedScopes: ['host'] } });
    const root = createRoot(document.createElement('div'));
    roots.push(root);
    await act(async () => root.render(createElement(PluginsPage, { workspaceId: 'workspace' })));
    api.startInstall.mockResolvedValue({
      ok: true,
      value: {
        id: 'op',
        layer: layer.id,
        state,
        membershipCommitted: state === 'succeeded',
        conflict: state === 'failed',
      },
    });
    await act(async () => api.view!.onTurnOn(api.view!.plugins[0]!));
    expect(api.startInstall).toHaveBeenCalledWith({
      layer: layer.id,
      scope: 'host',
      name: 'default',
      expectedHash: 'hash',
    });
    expect(api.readPresetSettings).toHaveBeenCalledTimes(2);
    expect(api.view?.justTurnedOn?.id).toBe(state === 'succeeded' ? layer.id : undefined);
    await act(async () => vi.advanceTimersByTimeAsync(3000));
    expect(api.readInstall).not.toHaveBeenCalled();
  },
);

it('names the local host panel read-only from a workspace without treating it as a preset or exposing other panels', async () => {
  api.readCatalog.mockResolvedValue({ ok: true, value: { layers: [] } });
  api.webPlugins = [{ id: 'acme', packageName: '@example/acme' }];
  api.panels = [
    { id: 'connection', pluginId: 'acme', pluginPage: 'Acme', label: 'Connection', detail: 'Connect' },
    { id: 'host-only-sibling', pluginId: 'acme', label: 'Sibling', detail: '' },
  ];
  const container = document.createElement('div');
  const root = createRoot(container);
  roots.push(root);
  api.search = { scope: 'workspace' };
  await act(async () => root.render(createElement(PluginsPage, { workspaceId: 'workspace' })));
  const entry = api.view!.plugins.find((item) => item.name === 'Acme');
  expect(entry?.id).toBe('local:acme');
  await act(async () => api.view!.onTurnOn(entry!));
  expect(api.startInstall).not.toHaveBeenCalled();
  await act(async () => root.render(createElement(PluginsPage, { workspaceId: 'workspace', pluginId: entry!.id })));
  // At workspace scope the host panel is inherited: named in a read-only card, edited on the computer.
  expect(container.querySelector('[data-testid="plugin-inherited-settings"]')?.textContent).toContain('Connection');
  expect(container.textContent).toContain('Edit on');
  expect(container.textContent).not.toContain('Sibling');
  expect(container.textContent).not.toContain('connection');
});

it('lists a built-in package with only a schema editor and renders that editor on its own page', async () => {
  api.readCatalog.mockResolvedValue({
    ok: true,
    value: { layers: [], packageTiers: { '@agimon-ai/po-voice': 'mode' } },
  });
  api.webPlugins = [{ id: 'voice', packageName: '@agimon-ai/po-voice' }];
  api.sections = [{ id: 'voice', pluginId: 'voice', label: 'Voice', detail: 'Voice settings' }];
  const container = document.createElement('div');
  const root = createRoot(container);
  roots.push(root);
  await act(async () => root.render(createElement(PluginsPage)));
  expect(api.view?.plugins).toContainEqual(expect.objectContaining({ id: 'local:voice', category: 'Built in' }));
  await act(async () => root.render(createElement(PluginsPage, { pluginId: 'local:voice' })));
  expect(container.textContent).toContain('Voice');
});

it('shows repository controls only for the selected local workspace, never a paired computer or the host page', async () => {
  api.readCatalog.mockResolvedValue({ ok: true, value: { layers: [] } });
  api.webPlugins = [{ id: 'example-plugin', packageName: '@example/plugin' }];
  api.repositoryPanels = [
    {
      pluginId: 'example-plugin',
      pluginPage: 'Example',
      label: 'Git remote',
      detail: '',
      component: ({ repository }: { repository: { id: string } | null }) => createElement('p', null, repository?.id),
    },
  ];
  api.listSettingsRepositories.mockResolvedValue({ ok: true, repositories: [{ id: 'other' }, { id: 'workspace' }] });
  const container = document.createElement('div');
  const root = createRoot(container);
  roots.push(root);
  const show = (workspaceId?: string) =>
    act(async () => root.render(createElement(PluginsPage, { workspaceId, pluginId: 'local:example-plugin' })));
  api.search = { scope: 'workspace' };
  await show('workspace');
  expect(container.textContent).toContain('Git remoteworkspace');
  for (const other of ['other', '22222222-2222-4222-8222-222222222222/workspace', undefined]) {
    await show(other);
    expect(container.textContent).not.toContain('Git remote');
  }
});

it('shows a loading state for a repository panel until the repository list answers', async () => {
  let answer!: (found: { ok: true; repositories: readonly { id: string }[] }) => void;
  api.listSettingsRepositories.mockReturnValue(
    new Promise((resolve) => {
      answer = resolve;
    }),
  );
  api.readCatalog.mockResolvedValue({ ok: true, value: { layers: [layer] } });
  api.webPlugins = [{ id: 'team-plugin', packageName: '@agimon-ai/po-team' }];
  api.repositoryPanels = [
    {
      pluginId: 'team-plugin',
      label: 'Team',
      detail: '',
      component: ({ repository }: { repository: { id: string } | null }) =>
        createElement(EmptyState, { title: repository === null ? 'No repository picked' : repository.id }),
    },
  ];
  const container = document.createElement('div');
  const root = createRoot(container);
  roots.push(root);
  api.search = { scope: 'workspace' };
  await act(async () => root.render(createElement(PluginsPage, { workspaceId: 'workspace', pluginId: 'team' })));
  expect(container.querySelector('[role="status"]')?.textContent).toContain('Loading repository');
  expect(container.textContent).not.toContain('No repository picked');

  await act(async () => answer({ ok: true, repositories: [] }));
  expect(container.querySelector('[role="status"]')).toBeNull();
  expect(container.textContent).toContain('No repository picked');
});

it('opens the linked detail tab and preserves workspace when switching tabs', async () => {
  api.hash = 'settings';
  api.readCatalog.mockResolvedValue({ ok: true, value: { layers: [layer] } });
  const container = document.createElement('div');
  const root = createRoot(container);
  roots.push(root);
  await act(async () => root.render(createElement(PluginsPage, { workspaceId: 'workspace', pluginId: 'team' })));
  expect(container.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe('Settings');
  const presetsTab = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(
    (tab) => tab.textContent === 'Technical',
  )!;
  await act(async () => presetsTab.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 })));
  expect(api.navigate).toHaveBeenCalledWith(
    expect.objectContaining({ hash: 'technical', search: { workspace: 'workspace' } }),
  );
});

it('counts each missing provider once and leaves authenticated providers out', async () => {
  api.readCatalog.mockResolvedValue({
    ok: true,
    value: { layers: [], packageTiers: { '@agimon-ai/po-voice': 'mode' } },
  });
  api.webPlugins = [{ id: 'voice', packageName: '@agimon-ai/po-voice' }];
  api.sections = [
    {
      id: 'voice',
      pluginId: 'voice',
      label: 'Voice',
      detail: '',
      groups: ['a', 'a', 'b', 'c'].map((signInProvider) => ({ signInProvider })),
    },
  ];
  api.listProviders.mockResolvedValue({ providers: [{ id: 'c', authenticated: 'oauth' }] });
  const root = createRoot(document.createElement('div'));
  roots.push(root);
  await act(async () => root.render(createElement(PluginsPage)));
  expect(api.view?.plugins).toContainEqual(expect.objectContaining({ id: 'local:voice', attention: 2 }));
  api.view?.onOpen(api.view.plugins[0]!, 'settings');
  expect(api.navigate).toHaveBeenCalledWith(expect.objectContaining({ hash: 'settings' }));
});

it('keeps installed cards in Discover and gates the library on membership', async () => {
  api.readOrgLibrary.mockResolvedValue({ org: 'org-id', orgName: 'Example', offline: false });
  api.readCatalog.mockResolvedValue({
    ok: true,
    value: {
      layers: [layer, { ...layer, id: 'calendar', name: 'Calendar', installed: false, installable: true }],
    },
  });
  const container = document.createElement('div');
  const root = createRoot(container);
  roots.push(root);
  await act(async () => root.render(createElement(PluginsPage)));
  // Default tab is Installed, so only installed plugins appear.
  expect(api.view?.mode).toBe('installed');
  expect(api.view?.plugins.map((entry) => entry.id)).toEqual(['team']);

  const button = (label: string) =>
    [...container.querySelectorAll('button')].find((item) => item.textContent === label)!;
  await act(async () => button('Discover').click());
  expect(api.view?.mode).toBe('discover');
  expect(api.view?.plugins.map((entry) => entry.id)).toEqual(['team', 'calendar']);

  await act(async () => button('Org library').click());
  expect(container.textContent).toContain('Live org library');
  await act(async () => button('Installed').click());
  expect(container.textContent).not.toContain('Live org library');
  expect(api.view?.mode).toBe('installed');
});

it('retains all installed results in Discover and returns to Installed', async () => {
  api.readCatalog.mockResolvedValue({ ok: true, value: { layers: [layer] } });
  const container = document.createElement('div');
  const root = createRoot(container);
  roots.push(root);
  await act(async () => root.render(createElement(PluginsPage)));
  const discover = [...container.querySelectorAll('button')].find((item) => item.textContent === 'Discover')!;
  await act(async () => discover.click());
  expect(api.view?.mode).toBe('discover');
  expect(api.view?.plugins.map((item) => item.id)).toEqual(['team']);
  await act(async () => api.view?.onBrowseInstalled?.());
  expect(api.view?.mode).toBe('installed');
});

it('preserves URL search state across detail navigation and keeps workspace when scope is host', async () => {
  api.search = { tab: 'discover', q: 'tea', scope: 'host' };
  api.readCatalog.mockResolvedValue({
    ok: true,
    value: { layers: [{ ...layer, installed: false, installable: true }] },
  });
  const root = createRoot(document.createElement('div'));
  roots.push(root);
  await act(async () => root.render(createElement(PluginsPage, { workspaceId: 'workspace' })));
  expect(api.view?.mode).toBe('discover');
  expect(api.view?.scope.kind).toBe('host');

  api.view!.onOpen(api.view!.plugins[0]!);
  expect(api.navigate).toHaveBeenCalledWith(
    expect.objectContaining({
      to: '/plugins/$pluginId',
      params: { pluginId: 'team' },
      search: { workspace: 'workspace', tab: 'discover', q: 'tea' },
    }),
  );
});

it('passes runtime capability summaries and matched diagnostics to PluginDetailView', async () => {
  api.readCatalog.mockResolvedValue({ ok: true, value: { layers: [layer] } });
  api.webPlugins = [{ id: 'team-plugin', packageName: '@agimon-ai/po-team', tabs: [{ id: 'team', label: 'Team' }] }];
  api.diagnostics = [
    { kind: 'conflict', pluginId: 'team-plugin', message: 'Duplicate tab id' },
    { kind: 'error', pluginId: 'other-plugin', message: 'Unrelated warning' },
  ];
  const root = createRoot(document.createElement('div'));
  roots.push(root);
  await act(async () => root.render(createElement(PluginsPage, { pluginId: 'team' })));
  expect(api.detailProps?.adds).toEqual(['Tab: Team']);
  expect(api.detailProps?.diagnostics).toEqual([
    { kind: 'conflict', pluginId: 'team-plugin', message: 'Duplicate tab id' },
  ]);
});

it('shows only one scoped panel when a local plugin contributes both host and repository panels', async () => {
  api.readCatalog.mockResolvedValue({ ok: true, value: { layers: [] } });
  api.webPlugins = [{ id: 'team-plugin', packageName: '@example/team' }];
  api.panels = [{ id: 'host-team', pluginId: 'team-plugin', pluginPage: 'Team', detail: 'Host models' }];
  api.repositoryPanels = [
    {
      pluginId: 'team-plugin',
      pluginPage: 'Team',
      label: 'Repo models',
      detail: '',
      component: ({ repository }: { repository: { id: string } | null }) =>
        createElement('p', null, `repo:${repository?.id ?? 'none'}`),
    },
  ];
  api.listSettingsRepositories.mockResolvedValue({ ok: true, repositories: [{ id: 'workspace' }] });
  const container = document.createElement('div');
  const root = createRoot(container);
  roots.push(root);

  api.search = { scope: 'workspace' };
  await act(async () =>
    root.render(createElement(PluginsPage, { workspaceId: 'workspace', pluginId: 'local:team-plugin' })),
  );
  expect(container.textContent).toContain('Repo models');
  expect(container.textContent).not.toContain('host-team');

  api.search = {};
  await act(async () => root.render(createElement(PluginsPage, { pluginId: 'local:team-plugin' })));
  expect(container.textContent).toContain('host-team');
  expect(container.textContent).not.toContain('Repo models');
});

it.each([
  ['workspace', 'workspace'],
  ['lost', 'workspace'],
])('does not substitute host settings for %s with scope %s on a host-only catalog', async (workspaceId, scope) => {
  api.search = { scope };
  api.readCatalog.mockResolvedValue({ ok: true, value: { layers: [layer], supportedScopes: ['host'] } });
  const node = document.createElement('div');
  const root = createRoot(node);
  roots.push(root);
  await act(async () => root.render(createElement(PluginsPage, { workspaceId })));
  expect(node.textContent).toContain('is unavailable');
  expect(api.readPresetSettings).not.toHaveBeenCalled();
  expect(api.readExternalPlugins).not.toHaveBeenCalled();
});

it('does not widen a missing workspace to host before an explicit choice', async () => {
  api.readCatalog.mockResolvedValue({ ok: true, value: { layers: [layer] } });
  const node = document.createElement('div');
  const root = createRoot(node);
  roots.push(root);
  api.search = { scope: 'workspace' };
  await act(async () => root.render(createElement(PluginsPage, { workspaceId: 'lost', pluginId: layer.id })));
  expect(node.textContent).toContain('lost is unavailable');
  expect(api.readPresetSettings).not.toHaveBeenCalled();
  expect(api.readExternalPlugins).not.toHaveBeenCalled();
  await act(async () =>
    Array.from(node.querySelectorAll('button'))
      .find((x) => x.textContent?.startsWith('View '))!
      .click(),
  );
  expect(api.navigate).toHaveBeenCalledWith(expect.objectContaining({ search: { workspace: 'lost' } }));
});
it('locks overlapping writes and re-reads workspace membership on partial workspace success', async () => {
  api.hash = 'presets';
  api.readCatalog.mockResolvedValue({ ok: true, value: { layers: [layer] } });
  const entries = ['one', 'two', 'local'].map((name) => ({
    name,
    inherited: name !== 'local',
    description: '',
    layers: [{ name: layer.id, packages: layer.packages }],
  }));
  api.readPresetSettings.mockResolvedValueOnce({
    ok: true,
    presets: { ...presets, presets: entries, hostHash: 'h0', supportsExpectedHostHash: true },
  });
  let finish!: (result: unknown) => void;
  api.removePresetLayer
    .mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    )
    .mockResolvedValueOnce({ ok: true, presets: { ...presets, hash: 'h2' } })
    .mockResolvedValueOnce({ ok: false, conflict: true, error: 'Preset changed' });
  const node = document.createElement('div');
  const root = createRoot(node);
  roots.push(root);
  api.search = { scope: 'workspace' };
  await act(async () => root.render(createElement(PluginsPage, { workspaceId: 'workspace', pluginId: layer.id })));
  await act(async () => {
    api.detailProps!.onTurnOff();
    api.detailProps!.onTurnOff();
  });
  expect(api.removePresetLayer).toHaveBeenCalledTimes(1);
  expect(api.detailProps!.pending).toBe(true);
  await act(async () => finish({ ok: true, presets: { ...presets, hash: 'h1', hostHash: 'changed' } }));
  expect(api.removePresetLayer.mock.calls.map(([x]) => [x.name, x.scope, x.expectedHash, x.expectedHostHash])).toEqual([
    ['one', 'workspace:workspace', 'hash', 'h0'],
    ['two', 'workspace:workspace', 'h1', 'h0'],
    ['local', 'workspace:workspace', 'h2', undefined],
  ]);
  expect(api.readPresetSettings).toHaveBeenLastCalledWith('workspace:workspace');
  expect(api.detailProps!.plugin.inPresets).toEqual([]);
  expect(node.textContent).toContain('Removed from 2 of 3 presets. Preset changed');
  expect(api.detailProps!.pending).toBe(false);
});

it.each([true, undefined])('guards inherited default activation (support: %s)', async (supportsExpectedHostHash) => {
  api.readCatalog.mockResolvedValue({ ok: true, value: { layers: [layer] } });
  api.readPresetSettings.mockResolvedValueOnce({
    ok: true,
    presets: {
      ...presets,
      supportsExpectedHostHash,
      hostHash: 'host',
      defaultHash: 'host',
      presets: [{ ...presets.presets[0], inherited: true }],
    },
  });
  api.startInstall.mockResolvedValue({ ok: false, error: 'Rejected' });
  const node = document.createElement('div');
  const root = createRoot(node);
  roots.push(root);
  api.search = { scope: 'workspace' };
  await act(async () => root.render(createElement(PluginsPage, { workspaceId: 'workspace', pluginId: layer.id })));
  await act(async () => api.detailProps!.onTurnOn());
  if (supportsExpectedHostHash)
    expect(api.startInstall).toHaveBeenCalledExactlyOnceWith({
      layer: layer.id,
      name: 'default',
      scope: 'workspace:workspace',
      expectedHash: 'hash',
      expectedHostHash: 'host',
    });
  else {
    expect(api.startInstall).not.toHaveBeenCalled();
    expect(node.textContent).toContain('Update Po');
  }
});

it('discards a late workspace preset response after switching to host', async () => {
  api.readCatalog.mockResolvedValue({ ok: true, value: { layers: [layer] } });
  let finish!: (result: unknown) => void;
  api.readPresetSettings.mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  const root = createRoot(document.createElement('div'));
  roots.push(root);
  const render = () => act(async () => root.render(createElement(PluginsPage, { workspaceId: 'workspace' })));
  await render();
  api.search = { scope: 'host' };
  await render();
  await act(async () =>
    finish({ ok: true, presets: { ...presets, presets: [{ name: 'stale', layers: [{ name: layer.id }] }] } }),
  );
  expect(api.view!.scope.kind).toBe('host');
  expect(api.view!.plugins[0]!.inPresets).toEqual([]);
});

it.each([null, { org: 'id', orgName: 'Team', offline: true }, { org: '', orgName: 'Team', offline: false }])(
  'refuses unavailable library links without live membership: %j',
  async (snapshot) => {
    api.readOrgLibrary.mockResolvedValue(snapshot);
    api.readCatalog.mockResolvedValue({ ok: true, value: { layers: [layer] } });
    api.search = { tab: 'library' };
    const container = document.createElement('div');
    const root = createRoot(container);
    roots.push(root);
    await act(async () => root.render(createElement(PluginsPage)));
    expect(container.textContent).not.toContain('Live org library');
    expect(container.textContent).toContain('Organization library unavailable');
  },
);

it.each([
  { shell: 'desktop', selfHost: false, snapshot: { org: 'id', orgName: 'Team', offline: false }, library: false },
  { shell: 'Po Cloud', selfHost: true, snapshot: { org: 'id', orgName: 'Team', offline: false }, library: true },
  { shell: 'Po Cloud without an organization', selfHost: true, snapshot: null, library: false },
])(
  'opens $shell on Global only when it is the cloud shell with an organization',
  async ({ selfHost, snapshot, library }) => {
    api.selfHost = selfHost;
    api.readOrgLibrary.mockResolvedValue(snapshot);
    api.readCatalog.mockResolvedValue({ ok: true, value: { layers: [layer] } });
    const container = document.createElement('div');
    const root = createRoot(container);
    roots.push(root);
    await act(async () => root.render(createElement(PluginsPage, { workspaceId: 'workspace' })));
    if (library) expect(container.textContent).toContain('Live org library');
    else {
      expect(container.textContent).not.toContain('Live org library');
      expect(api.view?.scope.kind).toBe('host');
    }
  },
);

vi.mock('@agimon-ai/po-web-security/browser', async (original) => ({
  ...(await original<typeof import('@agimon-ai/po-web-security/browser')>()),
  fetchWithStepUp: api.stepUp,
}));

it.each([true, false])('only offers a hosted preset install with an admitted catalog (%s)', async (enabled) => {
  api.search = { tab: 'presets' };
  api.readCatalog.mockResolvedValue({
    ok: true,
    value: { layers: [], supportedScopes: ['host'], ...(enabled ? { sandboxPresetInstall: true } : {}) },
  });
  api.readPresetSettings.mockResolvedValue({
    ok: true,
    presets: { ...presets, presets: [...presets.presets, { name: 'work', description: '', layers: [] }] },
  });
  const node = document.createElement('div');
  document.body.append(node);
  const root = createRoot(node);
  roots.push(root);
  await act(async () => root.render(createElement(PluginsPage, {})));
  const forms = node.querySelectorAll('details form');
  expect(forms).toHaveLength(enabled ? 2 : 0);
  if (enabled) {
    const form = forms[1]!;
    form.querySelector<HTMLInputElement>('[name=plugin]')!.value = 'hello';
    form.querySelector<HTMLInputElement>('[name=version]')!.value = '1.2.3';
    api.stepUp.mockResolvedValueOnce(Response.json({ error: 'Preset changed.' }, { status: 409 }));
    await act(async () => form.querySelector<HTMLButtonElement>('button')!.click());
    expect(api.stepUp).toHaveBeenCalledExactlyOnceWith('/api/settings/runtime-plugins', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        action: 'install-preset',
        preset: 'work',
        expectedHash: 'hash',
        plugin: 'hello',
        version: '1.2.3',
      }),
    });
    expect(api.readPresetSettings).toHaveBeenCalledTimes(2);
    expect(node.textContent).toContain('Preset changed.');
    api.stepUp.mockResolvedValueOnce(
      Response.json({
        preset: 'work',
        hash: 'next',
        layer: 'sandbox-hello-gen',
        installed: { name: 'hello', version: '1.2.3', scope: 'registry', installGen: 'gen' },
      }),
    );
    await act(async () => form.querySelector<HTMLButtonElement>('button')!.click());
    expect(node.textContent).toContain('Added hello 1.2.3 to work.');
    expect(api.readPresetSettings).toHaveBeenCalledTimes(3);
  }
  expect(api.startInstall).not.toHaveBeenCalled();
  node.remove();
});
