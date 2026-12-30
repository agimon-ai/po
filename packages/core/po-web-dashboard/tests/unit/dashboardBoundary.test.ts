import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';

import { dashboardRouteFrom, useDashboardRoute } from '../../src/web/lib/dashboardRoute';
import { bindDashboardTranscriptWatcher, watchDashboardTranscript } from '../../src/web/lib/dashboardTranscript';
import {
  bindWebPluginCompositions,
  focusWorkspaceWebPlugins,
  refreshWebPluginCompositions,
  reloadWebTemplateDecision,
  retryWebPluginCompositions,
  webPluginMountState,
} from '../../src/web/lib/pluginCompositions';

it.each([
  ['/session/session-one/tools', 'session:session-one:tools::'],
  ['/settings/appearance?workspace=workspace-one', 'settings:::appearance:workspace-one'],
  ['/', 'home::::'],
  ['/page/calendar?workspace=workspace-one', 'page::::workspace-one'],
  ['/workspace/11111111-1111-4111-8111-111111111111%2Fsame', 'workspace::::11111111-1111-4111-8111-111111111111/same'],
])('reads the deepest canonical route from an application mounted at the root: %s', async (url, expected) => {
  function App() {
    const route = useDashboardRoute();
    return createElement(
      'output',
      null,
      [route.kind, route.sessionId, route.tabId, route.section, route.workspaceId].join(':'),
    );
  }
  const root = createRootRoute({ component: App });
  const routes = [
    createRoute({ getParentRoute: () => root, path: '/' }),
    createRoute({ getParentRoute: () => root, path: '/workspace/$workspaceId' }),
    createRoute({ getParentRoute: () => root, path: '/session/$sessionId/$tabId' }),
    createRoute({
      getParentRoute: () => root,
      path: '/page/$pageId',
      validateSearch: (search: Record<string, unknown>) => ({
        workspace: typeof search.workspace === 'string' ? search.workspace : undefined,
      }),
    }),
    createRoute({
      getParentRoute: () => root,
      path: '/settings/$section',
      validateSearch: (search: Record<string, unknown>) => ({
        workspace: typeof search.workspace === 'string' ? search.workspace : undefined,
      }),
    }),
  ];
  const router = createRouter({
    routeTree: root.addChildren(routes),
    history: createMemoryHistory({ initialEntries: [url] }),
  });
  await router.load();
  expect(renderToStaticMarkup(createElement(RouterProvider, { router }))).toContain(expected);
});

it('keeps the current route while the location has moved ahead of the matches', () => {
  // Closing Settings: the pathname already names the session, the leaf match is still Settings.
  expect(
    dashboardRouteFrom({
      location: { pathname: '/session/s2' },
      matches: [
        { routeId: '__root__', fullPath: '/' },
        { routeId: '/settings/$section', fullPath: '/settings/$section', params: { section: 'appearance' } },
      ],
    }),
  ).toEqual({ kind: 'settings', section: 'appearance' });
  expect(
    dashboardRouteFrom({ location: { pathname: '/settings/x' }, matches: [{ routeId: '__root__', fullPath: '/' }] })
      .kind,
  ).toBe('settings');
});

it("reads Po Cloud's Team pages as the host's organization page, with its tab as the section", () => {
  const team = (path: string) =>
    dashboardRouteFrom({ location: { pathname: path }, matches: [{ routeId: path, fullPath: path }] });
  expect(team('/organization')).toEqual({ kind: 'page', pageId: 'organization' });
  expect(team('/organization/members')).toEqual({ kind: 'page', pageId: 'organization', section: 'members' });
  expect(team('/organization/invitations')).toMatchObject({ pageId: 'organization', section: 'invitations' });
  expect(team('/organizations').kind).toBe('session');
});
it('keeps composition authority and transcript attachment at the host boundary', async () => {
  await expect(refreshWebPluginCompositions()).rejects.toThrow('has not started');
  await expect(retryWebPluginCompositions()).rejects.toThrow('has not started');
  await expect(focusWorkspaceWebPlugins('workspace')).rejects.toThrow('has not started');
  await expect(reloadWebTemplateDecision()).rejects.toThrow('has not started');
  expect(() => watchDashboardTranscript('session')).toThrow('has not started');
  const actions = {
    refresh: vi.fn().mockResolvedValue(undefined),
    retry: vi.fn().mockResolvedValue(undefined),
    focusWorkspace: vi.fn().mockResolvedValue(undefined),
    reloadTemplate: vi.fn().mockResolvedValue(undefined),
  };
  bindWebPluginCompositions(actions);
  await refreshWebPluginCompositions();
  await retryWebPluginCompositions();
  await focusWorkspaceWebPlugins('workspace');
  await reloadWebTemplateDecision();
  expect(actions.refresh).toHaveBeenCalledTimes(1);
  expect(actions.retry).toHaveBeenCalledTimes(1);
  expect(actions.focusWorkspace).toHaveBeenCalledWith('workspace');
  expect(actions.reloadTemplate).toHaveBeenCalledTimes(1);
  const close = vi.fn();
  const watch = vi.fn(() => close);
  bindDashboardTranscriptWatcher(watch);
  expect(watchDashboardTranscript('session')).toBe(close);
  expect(watch).toHaveBeenCalledWith('session');
});

it('reports readiness for each verified scope without starting transports or loading UI', () => {
  const mount = { scope: 'workspace' as const, workspaceId: 'workspace' };
  expect(webPluginMountState({ scope: 'host' }, { phase: 'idle', mounts: {} })).toEqual({
    phase: 'idle',
    error: undefined,
  });
  expect(webPluginMountState(mount, { phase: 'ready', mounts: { host: { phase: 'loading' } } })).toEqual({
    phase: 'loading',
  });
  expect(webPluginMountState(mount, { phase: 'loading', mounts: { host: { phase: 'ready' } } })).toEqual({
    phase: 'loading',
  });
  expect(webPluginMountState(mount, { phase: 'ready', mounts: {} })).toMatchObject({ phase: 'error' });
  const state = {
    phase: 'ready' as const,
    mounts: { host: { phase: 'ready' as const }, 'workspace:workspace': { phase: 'ready' as const } },
  };
  expect(webPluginMountState(mount, state)).toEqual({ phase: 'ready' });
  expect(webPluginMountState({ ...mount, scope: 'session', sessionId: 'session' }, state)).toEqual({
    phase: 'loading',
  });
  expect(
    webPluginMountState(
      { ...mount, scope: 'session', sessionId: 'session' },
      { ...state, mounts: { ...state.mounts, 'session:session': { phase: 'error', error: 'Refused signature' } } },
    ),
  ).toEqual({ phase: 'error', error: 'Refused signature' });
});

it('encodes qualified workspace ids once and decodes fresh history entries', async () => {
  const root = createRootRoute();
  const workspace = createRoute({ getParentRoute: () => root, path: '/workspace/$workspaceId' });
  const first = '11111111-1111-4111-8111-111111111111/same';
  const second = '22222222-2222-4222-8222-222222222222/same';
  const history = createMemoryHistory({ initialEntries: [`/workspace/${encodeURIComponent(first)}`] });
  const routeTree = root.addChildren([workspace]);
  const router = createRouter({ routeTree, history });
  await router.load();
  expect(router.state.matches.at(-1)?.params).toMatchObject({ workspaceId: first });
  const next = router.buildLocation({ to: '/workspace/$workspaceId', params: { workspaceId: second } });
  expect(next.pathname).toBe(`/workspace/${encodeURIComponent(second)}`);
  history.push(next.href);
  const reloaded = createRouter({ routeTree, history });
  await reloaded.load();
  expect(reloaded.state.matches.at(-1)?.params).toMatchObject({ workspaceId: second });
  history.back();
  const previous = createRouter({ routeTree, history });
  await previous.load();
  expect(previous.state.matches.at(-1)?.params).toMatchObject({ workspaceId: first });
});
