import type { WebPluginSlotProps } from '@agimon-ai/po-core/web';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';

import { PluginPage } from '../../src/web/components/PluginPage';
import { WorkspacePage, WorkspaceView } from '../../src/web/components/WorkspacePage';
import { webPluginCompositionStore } from '../../src/web/lib/pluginCompositions';
import {
  activateWebPluginHost,
  HOST_SLOTS,
  resetWebPlugins,
  webPluginRegistryForHost,
} from '../../src/web/lib/pluginRegistry';
import { sessionsStore } from '../../src/web/stores/sessionsStore';
import { resetWorkspaces, workspacesStore } from '../../src/web/stores/workspacesStore';

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => vi.fn(),
  useRouter: () => null,
  useSearch: () => undefined,
}));

afterEach(() => {
  resetWebPlugins();
  resetWorkspaces();
  webPluginCompositionStore.setState(() => ({ phase: 'idle', mounts: {} }));
});

it('renders only the chosen host workspace tiles without changing focused session state', () => {
  const host = '11111111-1111-4111-8111-111111111111';
  const otherHost = '22222222-2222-4222-8222-222222222222';
  const workspaceId = `${host}/product`;
  const body = (label: string) => (props: WebPluginSlotProps) =>
    createElement('p', null, `${label}:${props.workspaceId}`);
  webPluginRegistryForHost(host).installHostWebPlugins([
    {
      id: 'calendar',
      host: {
        fills: [
          {
            slot: HOST_SLOTS.dashboardTiles,
            id: 'calendar',
            data: { version: 1, title: 'Calendar', column: 'side', surfaces: ['workspace'] },
            component: body('host'),
          },
          { slot: HOST_SLOTS.page, id: 'calendar', component: body('global-page') },
        ],
      },
    },
  ]);
  webPluginRegistryForHost(host).installWorkspaceWebPlugins(workspaceId, [
    {
      id: 'product',
      workspace: {
        fills: [
          {
            slot: HOST_SLOTS.dashboardTiles,
            id: 'product',
            data: { version: 1, title: 'Product', column: 'main' },
            component: body('own'),
          },
          { slot: HOST_SLOTS.page, id: 'product-page', component: body('own-page') },
        ],
      },
    },
  ]);
  webPluginRegistryForHost(otherHost).installHostWebPlugins([
    {
      id: 'calendar',
      host: {
        fills: [
          {
            slot: HOST_SLOTS.dashboardTiles,
            id: 'calendar',
            data: { version: 1, title: 'Wrong host', surfaces: ['workspace'] },
            component: body('wrong'),
          },
        ],
      },
    },
  ]);
  activateWebPluginHost(otherHost);
  workspacesStore.setState(() => ({
    order: [workspaceId],
    byId: { [workspaceId]: { id: workspaceId, root: '/repo', name: 'Agiflow' } },
    selectedId: `${otherHost}/product`,
    hydrated: true,
  }));
  webPluginCompositionStore.setState(() => ({
    phase: 'ready',
    mounts: { host: { phase: 'ready' }, [`workspace:${workspaceId}`]: { phase: 'ready' } },
  }));
  const focusedBefore = sessionsStore.state.activeId;
  const markup = renderToStaticMarkup(createElement(WorkspacePage, { workspaceId }));
  expect(markup).toContain('Agiflow');
  expect(markup).toContain(`host:${workspaceId}`);
  expect(markup).toContain(`own:${workspaceId}`);
  expect(markup).toContain('data-dashboard-column="main"');
  expect(markup).toContain('data-dashboard-column="side"');
  expect(markup).not.toContain('Wrong host');
  expect(sessionsStore.state.activeId).toBe(focusedBefore);
  expect(workspacesStore.state.selectedId).toBe(`${otherHost}/product`);
  for (const [pageId, label] of [
    ['calendar', 'global-page'],
    ['product-page', 'own-page'],
  ] as const) {
    const page = renderToStaticMarkup(createElement(PluginPage, { pageId, sessionId: null, workspaceId }));
    expect(page).toContain(`${label}:${workspaceId}`);
    expect(page).not.toContain('This page is not available');
  }
});

it.each([
  ['loading', 'Loading workspace'],
  ['missing', 'Workspace not found'],
  ['unavailable', 'Workspace unavailable'],
  ['error', 'Workspace apps could not load'],
  ['ready', 'Nothing in this workspace yet'],
] as const)('names the %s state without displaying stale tiles', (state, message) => {
  const markup = renderToStaticMarkup(createElement(WorkspaceView, { title: 'Product', state }));
  expect(markup).toContain(message);
});

it('offers Show sessions for a missing workspace and Retry for apps that failed to load', () => {
  const missing = renderToStaticMarkup(
    createElement(WorkspaceView, { title: 'Product', state: 'missing', onShowSessions: () => undefined }),
  );
  expect(missing).toContain('Show sessions</button>');
  expect(missing).toContain('data-size="page"');

  const failed = renderToStaticMarkup(
    createElement(WorkspaceView, { title: 'Product', state: 'error', onRetry: () => undefined }),
  );
  expect(failed).toContain('role="alert"');
  expect(failed).toContain('Retry</button>');

  // Without a callback there is no button to press.
  expect(renderToStaticMarkup(createElement(WorkspaceView, { title: 'Product', state: 'missing' }))).not.toContain(
    '<button',
  );
});

it('shows loading rows for a missing page fill until the plugin composition settles', () => {
  const page = () => renderToStaticMarkup(createElement(PluginPage, { pageId: 'not-installed', sessionId: null }));
  webPluginCompositionStore.setState(() => ({ phase: 'loading', mounts: {} }));
  const loading = page();
  expect(loading).toContain('data-testid="plugin-page-loading"');
  expect(loading).toContain('role="status"');
  expect(loading).not.toContain('This page is not available');
  webPluginCompositionStore.setState(() => ({ phase: 'ready', mounts: { host: { phase: 'ready' } } }));
  const missing = page();
  expect(missing).toContain('This page is not available');
  expect(missing).not.toContain('plugin-page-loading');
  // A failed composition keeps the not-available state rather than loading forever.
  webPluginCompositionStore.setState(() => ({ phase: 'error', error: 'boom', mounts: {} }));
  expect(page()).toContain('This page is not available');
});
