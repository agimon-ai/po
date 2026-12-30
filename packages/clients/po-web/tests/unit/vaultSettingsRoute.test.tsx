// @vitest-environment jsdom
import { defineSlot, defineWebPlugin, type SettingsPanelProps } from '@agimon-ai/po-core/web';
import {
  applySessionsSnapshot,
  applySessionInteractions,
  applyWorkspacesSnapshot,
  resetSessions,
  resetWorkspaces,
  installSettingsReturnObserver,
  resetSettingsReturn,
  resetWebPlugins,
  settingsReturnStore,
  webPluginRegistryForHost,
} from '@agimon-ai/po-web-dashboard';
import { SettingsPanelHost, SettingsMenu, SettingsScopeBar } from '@agimon-ai/po-web-dashboard/views';
import { bindBrowserTransport } from '@agimon-ai/po-web-security/browser';
import {
  createRootRoute,
  createRoute,
  RouterProvider,
  createMemoryHistory,
  createRouter,
  RouterContextProvider,
} from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { FunctionComponent } from 'react';
import { afterEach, expect, it, vi } from 'vitest';

import { routeTree } from '../../src/web/routes/routeTree';

const host = '11111111-1111-4111-8111-111111111111';
afterEach(() => {
  cleanup();
  resetSessions();
  resetWorkspaces();
  resetWebPlugins();
  resetSettingsReturn();
});

it('replaces legacy Settings URLs on the same computer without losing the session origin', async () => {
  const history = createMemoryHistory({ initialEntries: ['/session/a/files'] });
  const router = createRouter({ routeTree, history });
  await router.load();
  const stop = installSettingsReturnObserver(router);
  try {
    await router.navigate({
      to: '/settings/$section',
      params: { section: host + '/environment' },
      search: { workspace: 'ws', environmentId: 'work' },
      hash: 'region',
    });
    await waitFor(() => expect(history.location.pathname).toBe('/settings/' + host + '%2Fvault'));
    expect(history.location.search).toBe('?workspace=ws&environmentId=work');
    expect(history.location.hash).toBe('#region');
    expect(settingsReturnStore.state).toEqual({ origin: { kind: 'session', sessionId: 'a', tab: 'files' } });
    history.back();
    expect(history.location.pathname).toBe('/session/a/files');
  } finally {
    stop();
  }
});

it('selects Global on cloud and Host only for the connected Desktop route', async () => {
  const history = createMemoryHistory({ initialEntries: ['/settings/providers'] });
  const router = createRouter({ routeTree, history });
  await router.load();
  webPluginRegistryForHost(host).installHostWebPlugins([
    { id: 'vault', host: { settingsPanels: [{ id: 'vault', label: 'Vault', detail: '', component: () => null }] } },
  ]);
  const hosts = [
    { id: 'local', name: 'This host' },
    { id: host, name: 'Studio Mac' },
  ];
  const menu = (active: string) => (
    <RouterContextProvider router={router}>
      <SettingsScopeBar hosts={hosts} active={active} isSignedInWorkerOrigin />
      <SettingsMenu hosts={hosts} active={active} workspace="general" isSignedInWorkerOrigin />
    </RouterContextProvider>
  );
  const { rerender } = render(menu('providers'));
  const scope = screen.getByTestId('settings-scope');
  expect(scope.dataset.scope).toBe('global');
  expect(scope.textContent).toContain('Cloud settings');
  expect(screen.getByTestId('settings-section-providers').getAttribute('href')).toBe('/settings/providers');
  rerender(menu(host + '/vault'));
  expect(scope.dataset.scope).toBe('host');
  expect(scope.textContent).toContain('Studio Mac');
  expect(screen.getByTestId('settings-section-' + host + '/vault').getAttribute('href')).toBe(
    '/settings/' + host + '%2Fvault',
  );
  expect(screen.queryByTestId('settings-section-providers')).toBeNull();
});

it('filters the host directory and restores its Vault link and scroll position on return', async () => {
  const history = createMemoryHistory({ initialEntries: ['/settings/providers'] });
  const router = createRouter({ routeTree, history });
  await router.load();
  webPluginRegistryForHost(host).installWebPlugins([
    defineWebPlugin({
      id: 'vault',
      settingsPanels: [{ id: 'vault', label: 'Vault & environments', detail: 'Sign-ins', component: () => null }],
    }),
  ]);
  const hosts = [
    { id: 'local', name: 'This host' },
    { id: host, name: 'Studio Mac' },
  ];
  const menu = (active: string) => (
    <RouterContextProvider router={router}>
      <SettingsScopeBar hosts={hosts} active={active} />
      <SettingsMenu hosts={hosts} active={active} workspace="general" />
    </RouterContextProvider>
  );
  const origin = host + '/providers';
  const { rerender } = render(menu(origin));
  // The search and the host choice live in the top bar; the menu lists what they select.
  const input = screen.getByTestId('settings-search');
  fireEvent.change(input, { target: { value: 'missing' } });
  expect(screen.getByRole('status').textContent).toContain('No matches');
  fireEvent.change(input, { target: { value: 'ENVIRON' } });
  const link = screen.getByTestId('settings-section-' + host + '/vault');
  expect(screen.getByTestId('settings-scope').textContent).toContain('Studio Mac');
  expect(screen.getByTestId('settings-scope').getAttribute('data-scope')).toBe('host');
  expect(link.textContent).toBe('Vault & environments');
  expect(link.getAttribute('href')).toBe('/settings/' + host + '%2Fvault');
  const nav = screen.getByTestId('settings-menu');
  nav.scrollTop = 41;
  fireEvent.click(link);
  rerender(menu(host + '/vault'));
  nav.scrollTop = 0;
  rerender(menu(origin));
  expect(document.activeElement).toBe(link);
  expect(nav.scrollTop).toBe(41);
  fireEvent.change(input, { target: { value: '' } });
});

function bindVaultTransport() {
  return bindBrowserTransport(
    {
      active: () => false,
      fetch: async (path) => {
        if (path === '/api/plugins/vault/entries?environmentId=work')
          return Response.json({
            environmentId: 'work',
            protection: 'file',
            account: false,
            canManageVault: true,
            entries: [
              {
                namespace: 'reports',
                key: 'WORK_TOKEN',
                revision: 1,
                updatedAt: 123,
                shared: false,
                holder: 'device',
                sourceId: 'work',
              },
            ],
          });
        if (path === '/api/plugins/environment/grants') return Response.json({ grants: [] });
        if (path.startsWith('/api/plugins/environment/settings/')) return Response.json({ settings: [] });
        if (path === '/api/plugins/environment/' || path === '/api/plugins/environment')
          return Response.json({
            revision: 1,
            defaultId: 'default',
            profiles: [
              { id: 'default', key: 'default', label: 'Default' },
              { id: 'work', key: 'work', label: 'Studio environment' },
            ],
          });
        return new Response(null, { status: 404 });
      },
    },
    host,
  );
}

it.each(['both', 'no environment', 'no accounts'])('opens the selected Vault scope with %s fills', async (fills) => {
  const { VaultSettingsPanel } = await vi.importActual<{ VaultSettingsPanel: FunctionComponent<SettingsPanelProps> }>(
    '../../../../foundations/po-vault/src/extensions/(frontend)/setting/_components/VaultSettingsPanel',
  );
  const { EnvironmentPanel } = await vi.importActual<{ EnvironmentPanel: FunctionComponent<unknown> }>(
    '../../../../foundations/po-environment/src/extensions/(frontend)/setting/_components/EnvironmentPanel',
  );
  const workspace = host + '/repo';
  const sessionId = host + '/start';
  const history = createMemoryHistory({ initialEntries: ['/session/' + encodeURIComponent(sessionId)] });
  const root = createRootRoute();
  const settings = createRoute({
    getParentRoute: () => root,
    path: '/settings/$section',
    validateSearch: (search) => ({ workspace: search.workspace, environmentId: search.environmentId }),
    component: () => <SettingsPanelHost panel={registry.pluginSettingsPanels()[0]!} />,
  });
  const session = createRoute({ getParentRoute: () => root, path: '/session/$sessionId' });
  const router = createRouter({ routeTree: root.addChildren([settings, session]), history });
  await router.load();
  const stop = installSettingsReturnObserver(router);
  let retainedRead!: () => Promise<Response>;
  const slot = 'vault.accounts';
  const registry = webPluginRegistryForHost(host);
  registry.installWebPlugins([
    defineWebPlugin({
      id: 'vault',
      slots: [defineSlot({ slot }), defineSlot({ slot: 'vault.environment' })],
      settingsPanels: [
        {
          id: 'vault',
          label: 'Vault & environments',
          detail: '',
          component: VaultSettingsPanel,
        },
      ],
    }),
    defineWebPlugin({
      id: 'environment',
      fills:
        fills === 'no environment'
          ? []
          : [{ slot: 'vault.environment', id: 'environment', component: EnvironmentPanel }],
    }),
    defineWebPlugin({
      id: 'mcp',
      fills:
        fills === 'no accounts'
          ? []
          : [
              {
                slot,
                id: 'accounts',
                component: (props) => {
                  if ('readCatalog' in props && typeof props.readCatalog === 'function') {
                    retainedRead = props.readCatalog as () => Promise<Response>;
                  }
                  return <span>Bound accounts</span>;
                },
              },
            ],
    }),
  ]);
  applyWorkspacesSnapshot({ workspaces: [{ id: 'repo', name: 'Project', root: '/repo' }] }, host);
  applySessionsSnapshot(
    {
      sessions: [
        { id: 'start', workspaceId: 'repo', createdAt: '1' },
        { id: 'other', workspaceId: 'repo', createdAt: '2' },
      ],
    },
    host,
  );
  applySessionInteractions({ [sessionId]: true, [host + '/other']: true }, host);
  const release = bindVaultTransport();
  try {
    await router.navigate({
      to: '/settings/$section',
      params: { section: host + '/vault' },
      search: { workspace, environmentId: 'work' },
      resetScroll: false,
    });
    render(<RouterProvider router={router} />);
    expect(await screen.findByText(/WORK_TOKEN/)).toBeTruthy();
    expect(screen.getByText('Vault & environments')).toBeTruthy();
    if (fills !== 'no environment') {
      expect(await screen.findByText('Studio environment')).toBeTruthy();
      expect(screen.getByRole('tab', { name: 'Secrets (1)', selected: true })).toBeTruthy();
    }
    if (fills !== 'both') {
      expect(screen.queryByText('Bound accounts')).toBeNull();
      return;
    }
    expect(await screen.findByText('Bound accounts')).toBeTruthy();
    const sections = screen.getByRole('tablist', { name: 'Vault sections' });
    fireEvent.keyDown(screen.getByRole('tab', { name: 'Settings' }), { key: 'Enter' });
    expect(screen.queryByText(/WORK_TOKEN/)).toBeNull();
    expect(screen.queryByText('Bound accounts')).toBeNull();
    fireEvent.keyDown(screen.getByRole('tab', { name: /Secrets/ }), { key: 'Enter' });
    expect(await screen.findByText('Bound accounts')).toBeTruthy();
    expect(screen.getByRole('tablist', { name: 'Vault sections' })).toBe(sections);
    act(() => applySessionInteractions({ [host + '/other']: true }, host));
    await waitFor(() => expect(screen.queryByText('Bound accounts')).toBeNull());
    act(() => applySessionInteractions({ [sessionId]: true }, host));
    expect(await screen.findByText('Bound accounts')).toBeTruthy();
    act(() => resetSettingsReturn());
    await expect(retainedRead()).rejects.toThrow('Settings origin lost');
    await waitFor(() => expect(screen.queryByText('Bound accounts')).toBeNull());
  } finally {
    release();
    stop();
  }
});
