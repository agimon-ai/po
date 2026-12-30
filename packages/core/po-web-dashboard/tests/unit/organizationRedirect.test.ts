// @vitest-environment jsdom
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';

import { OrganizationRedirect } from '../../src/web/components/OrganizationRedirect';
import { OrganizationBindings } from '../../src/web/stores/organizationBindingsStore';

const bindings = ['po', 'other'].map((item) => ({
  host: 'local',
  workspace: 'home',
  session: item,
  profile: { pageId: 'profiles', item },
}));
let visible = bindings;
const ChartPage = () =>
  createElement(OrganizationRedirect, {
    renderChart: (host: string) => createElement('div', { 'data-testid': 'chart' }, host),
  });
const rootRoute = createRootRoute({
  component: () => createElement(OrganizationBindings.Provider, { value: visible }, createElement(Outlet)),
});
const routeTree = rootRoute.addChildren([
  createRoute({ getParentRoute: () => rootRoute, path: '/' }),
  createRoute({ getParentRoute: () => rootRoute, path: '/org-chart', component: ChartPage }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: '/page/$pageId',
    component: () => createElement('div', null, 'Profile'),
  }),
]);
let root: ReturnType<typeof createRoot>;
async function visit(url: string, profiles = bindings) {
  visible = profiles;
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('scrollTo', () => undefined);
  const router = createRouter({ routeTree, history: createMemoryHistory({ initialEntries: ['/', url] }) });
  root = createRoot(document.body.appendChild(document.createElement('div')));
  await act(async () => root.render(createElement(RouterProvider, { router })));
  return router;
}
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

it('replaces the bookmark and preserves the exact authorized selection and Back history', async () => {
  const router = await visit('/org-chart?session=po&workspace=home&view=canvas');
  expect(router.state.location.pathname).toBe('/page/profiles');
  expect(router.state.location.search).toEqual({
    item: 'po',
    tab: 'organization',
    chart: { host: 'local', workspace: 'home', session: 'po', view: 'canvas' },
  });
  await act(async () => router.history.back());
  expect(router.state.location.pathname).toBe('/');
});
it('offers choices instead of silently opening the first profile', async () => {
  const router = await visit('/org-chart?workspace=home');
  expect(router.state.location.pathname).toBe('/org-chart');
  expect(document.body.textContent).toContain('Choose a profile');
  expect(document.querySelectorAll('a[href^="/page/"]')).toHaveLength(2);
  expect(document.body.textContent).not.toContain('home');
});
it('opens the whole chart, once per host, when the link names nobody', async () => {
  const router = await visit('/org-chart?view=canvas');
  expect(router.state.location.pathname).toBe('/org-chart');
  expect([...document.querySelectorAll('[data-testid="chart"]')].map((node) => node.textContent)).toEqual(['local']);
  expect(document.body.textContent).not.toContain('Choose a profile');
});
it('refuses unknown targets without exposing unrelated profiles', async () => {
  await visit('/org-chart?session=missing');
  expect(document.body.textContent).toContain('No accessible profile');
  expect(document.querySelectorAll('a[href^="/page/"]')).toHaveLength(0);
});

it('opens Profiles without a selection from an empty chart', async () => {
  const router = await visit('/org-chart?view=canvas', []);
  expect(document.body.textContent).toContain('No assistants to show yet');
  const link = document.querySelector<HTMLAnchorElement>('a[href="/page/profiles"]');
  expect(link?.textContent).toBe('Open Profiles');
  await act(async () => link!.click());
  expect(router.state.location.pathname).toBe('/page/profiles');
  expect(router.state.location.search).toEqual({});
});

it.each(['session', 'workspace', 'review', 'host'])(
  'keeps unavailable %s bookmarks scoped on an empty chart',
  async (key) => {
    await visit('/org-chart?' + key + '=missing', []);
    expect(document.body.textContent).toContain('No accessible profile');
    expect(document.querySelector('a[href^="/page/"]')).toBeNull();
  },
);
