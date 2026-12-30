// @vitest-environment jsdom
import type { WorkspaceCoordination } from '@agimon-ai/po-core/apiContracts';
import { setHubRevisions } from '@agimon-ai/po-core/web';
import { bindBrowserTransport } from '@agimon-ai/po-web-security/browser';
import {
  useNavigate,
  useSearch,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router';
import { act, createElement, Fragment } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import {
  OrganizationChartLink,
  OrganizationChartStatus,
  useChartRemovalReturn,
} from '../../src/web/components/OrganizationChartLink';
import { WorkspaceCoordinationSummary } from '../../src/web/components/WorkspaceCoordinationSummary';
import { OrgChartView } from '../../src/web/features/orgChart/OrgChartView';
import { HomePage } from '../../src/web/features/session/HomePage';
import { setDefaultHostId } from '../../src/web/lib/hostIdentity';
import { CoordinationHostInventory } from '../../src/web/stores/coordinationStore';
import { OrganizationBindings } from '../../src/web/stores/organizationBindingsStore';
import { applyWorkspacesSnapshot } from '../../src/web/stores/workspacesStore';

const local = { id: 'local', name: 'Studio Mac' };
const laptop = { id: '22222222-2222-4222-8222-222222222222', name: 'Work Laptop' };
const coordinator = 'ws_platform';
const fixture: WorkspaceCoordination = {
  revision: 1,
  homeSeat: { status: 'unassigned' },
  workspaces: [
    {
      id: coordinator,
      name: 'Platform',
      available: true,
      seat: { status: 'unassigned' },
      reporting: { status: 'implicit-home' },
    },
  ],
  reviews: [
    {
      coordinatorWorkspaceId: coordinator,
      root: '/platform',
      pinnedMemberIds: ['ws_build'],
      proposedMemberIds: ['ws_build'],
      unavailableWorkspaceIds: [],
      approvePreview: [{ workspaceId: 'ws_build', status: 'active', coordinatorWorkspaceId: coordinator }],
      clearPreview: [{ workspaceId: 'ws_build', status: 'implicit-home' }],
      permittedActions: { approve: true, clear: true },
      reviewToken: '"one"',
    },
  ],
};
const text = () => document.body.textContent ?? '';
const button = (label: string) =>
  Array.from(document.querySelectorAll('button')).find((node) => node.textContent?.trim() === label)!;
const rootRoute = createRootRoute({
  component: () =>
    createElement(
      CoordinationHostInventory,
      { value: [local, laptop] },
      createElement(
        OrganizationBindings.Provider,
        {
          value: [
            {
              host: 'local',
              workspace: coordinator,
              session: 's1',
              review: coordinator,
              profile: { pageId: 'profiles', item: 'po' },
            },
          ],
        },
        createElement(Fragment, null, createElement(OrganizationChartStatus), createElement(Outlet)),
      ),
    ),
});
const home = createRoute({
  getParentRoute: () => rootRoute,
  path: '/',
  component: () => createElement(HomePage, { hosts: [local, laptop] }),
});
const workspace = createRoute({
  getParentRoute: () => rootRoute,
  path: '/workspace/$workspaceId',
  component: () => createElement(WorkspaceCoordinationSummary, { workspaceId: coordinator }),
});
const chart = createRoute({
  getParentRoute: () => rootRoute,
  path: '/page/$pageId',
  component: function Embedded() {
    const navigate = useNavigate();
    const query = useSearch({ strict: false });
    const search = query.chart ?? query;
    return createElement(
      CoordinationHostInventory,
      { value: [local] },
      createElement(OrgChartView, {
        hosts: [local],
        sessionIds: [],
        search,
        onSearchChange: (next) => void navigate({ to: '/page/$pageId', params: { pageId: 'profiles' }, search: next }),
      }),
    );
  },
});
const removal = createRoute({
  getParentRoute: () => rootRoute,
  path: '/removal',
  component: function Removal() {
    const review = useChartRemovalReturn(coordinator);
    return createElement(
      Fragment,
      null,
      createElement(
        OrganizationChartLink,
        {
          search: { host: 'local', workspace: coordinator, review: coordinator },
          onClick: review.remember,
        },
        'Review removal',
      ),
      createElement('button', { onClick: review.cancel }, 'Cancel removal'),
      createElement('output', null, review.status ?? 'closed'),
    );
  },
});
const roots: ReturnType<typeof createRoot>[] = [];
const cleanups: (() => void)[] = [];
const mount = async (url = '/page/profiles') => {
  const router = createRouter({
    routeTree: rootRoute.addChildren([home, workspace, chart, removal]),
    history: createMemoryHistory({ initialEntries: [url] }),
  });
  const node = document.createElement('div');
  document.body.append(node);
  const root = createRoot(node);
  roots.push(root);
  await act(async () => root.render(createElement(RouterProvider, { router })));
  return router;
};

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('scrollTo', () => undefined);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  applyWorkspacesSnapshot({ workspaces: [{ id: coordinator, name: 'Platform', root: '/platform' }] });
});
afterEach(async () => {
  for (const root of roots.splice(0)) await act(async () => root.unmount());
  cleanups.splice(0).forEach((stop) => stop());
  setHubRevisions('', {});
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

it('rejects a chart selection outside the active profile host', async () => {
  cleanups.push(bindBrowserTransport({ fetch: async () => Response.json(fixture), active: () => true }));
  await mount('/page/profiles?host=' + laptop.id);
  expect(text()).toContain('Selected host is unavailable');
});

it('cancels clear without a write and confirms only the reviewed pin, then rereads', async () => {
  let current = fixture;
  const wire = vi.fn(async (_path: string, init?: RequestInit) => {
    if (init?.method === 'PATCH') {
      current = { ...fixture, reviews: [] };
      return Response.json({ ok: true });
    }
    return Response.json(current);
  });
  cleanups.push(bindBrowserTransport({ fetch: wire, active: () => true }));
  await mount(`/page/profiles?host=local&workspace=${coordinator}&review=${coordinator}`);
  const writeCalls = () => wire.mock.calls.filter(([, init]) => init?.method === 'PATCH');
  await act(async () => button('Clear repository approval').click());
  expect(text()).toContain('ws_build · Reports to Home');
  await act(async () => button('Cancel').click());
  expect(writeCalls()).toEqual([]);
  await act(async () => button('Clear repository approval').click());
  await act(async () => button('Confirm clear approval').click());
  expect(writeCalls()).toEqual([
    [
      `/api/workspaces/${coordinator}`,
      expect.objectContaining({
        headers: { 'Content-Type': 'application/json', 'If-Match': '"one"' },
        body: '{"coordination":null}',
      }),
    ],
  ]);
  expect(wire.mock.calls.at(-1)?.[0]).toBe('/api/workspace-coordination');
  expect(text()).toContain('Repository approval cleared.');
  expect(text()).toContain('Platform');
});

it.each([409, 412])('requires a fresh review and confirmation after a %i conflict', async (status) => {
  const tokens: (string | null)[] = [];
  const wire = async (_path: string, init?: RequestInit) => {
    if (init?.method === 'PATCH') {
      tokens.push(new Headers(init.headers).get('If-Match'));
      return Response.json({ error: 'Outcome changed.' }, { status });
    }
    return Response.json({
      ...fixture,
      reviews: fixture.reviews.map((row) => ({ ...row, reviewToken: tokens.length ? '"two"' : '"one"' })),
    });
  };
  cleanups.push(bindBrowserTransport({ fetch: wire, active: () => true }));
  await mount(`/page/profiles?host=local&workspace=${coordinator}&review=${coordinator}`);
  const click = async (label: string) => act(async () => button(label).click());
  await click('Clear repository approval');
  await click('Confirm clear approval');
  await click('Refresh diff');
  expect(tokens).toEqual(['"one"']);
  await click('Clear repository approval');
  await click('Confirm clear approval');
  expect(tokens).toEqual(['"one"', '"two"']);
});
it('drops review data when a revision-triggered reread denies access', async () => {
  let response = fixture;
  let status = 200;
  cleanups.push(bindBrowserTransport({ fetch: async () => Response.json(response, { status }), active: () => true }));
  await mount(`/page/profiles?host=local&workspace=${coordinator}&review=${coordinator}`);
  expect(text()).toContain('/platform');
  response = { ...fixture, reviews: [] };
  status = 403;
  await act(async () => setHubRevisions('', { 'host:workspace-coordination': 2 }));
  expect(text()).not.toContain('/platform');
  expect(button('Clear repository approval')).toBeUndefined();
  expect(text()).toContain('You do not have access');
});

const anchor = (label: string) =>
  Array.from(document.querySelectorAll<HTMLAnchorElement>('a')).find((node) => node.textContent?.trim() === label)!;

it('shows live reviews and paused links and restores Home review focus on Back', async () => {
  const data: WorkspaceCoordination = {
    ...fixture,
    workspaces: fixture.workspaces.map((row) => ({ ...row, reporting: { status: 'suspended' } })),
    reviews: fixture.reviews.map((review) => ({ ...review, proposedMemberIds: ['new-member'] })),
  };
  let response = Response.json(data);
  cleanups.push(bindBrowserTransport({ fetch: async () => response.clone(), active: () => true }));
  const router = await mount('/');
  const rail = document.body;
  expect(rail?.textContent).toContain('Reviews: 1. Paused reporting links: 1.');
  await act(async () => anchor('Review change').click());
  expect(router.state.location.search).toMatchObject({
    item: 'po',
    tab: 'organization',
    chart: { host: 'local', workspace: coordinator, review: coordinator },
  });
  expect(text()).toContain('Review on Studio Mac');
  await act(async () => router.history.back());
  expect(anchor('Review change')).toBe(document.activeElement);
  response = Response.json({}, { status: 403 });
  await act(async () => setHubRevisions('', { 'host:workspace-coordination': 2 }));
  expect(rail?.textContent).not.toContain('Paused reporting links');
});

it('selects the workspace from its reporting tile and restores its trigger on Back', async () => {
  cleanups.push(bindBrowserTransport({ fetch: async () => Response.json(fixture), active: () => true }));
  const router = await mount(`/workspace/${coordinator}`);
  await act(async () => anchor('View in organization canvas').click());
  expect(router.state.location.search).toMatchObject({
    item: 'po',
    tab: 'organization',
    chart: { host: 'local', workspace: coordinator, view: 'canvas' },
  });
  expect(document.querySelector('[aria-label="Assistant hierarchy canvas"]')).not.toBeNull();
  await act(async () => router.history.back());
  expect(anchor('View in organization canvas')).toBe(document.activeElement);
});

it('refreshes removal only on the original entry and consumes the return once', async () => {
  let data = fixture;
  cleanups.push(bindBrowserTransport({ fetch: async () => Response.json(data), active: () => true }));
  const router = await mount('/removal');
  const status = () => document.querySelector('output')?.textContent;
  await act(async () => anchor('Review removal').click());
  await act(async () => router.navigate({ to: '/removal' }));
  expect(status()).toBe('closed');
  await act(async () => router.history.back());
  await act(async () => router.history.back());
  expect(status()).toBe('blocked');
  await act(async () => anchor('Review removal').click());
  data = { ...fixture, reviews: [] };
  await act(async () => router.history.back());
  expect(status()).toBe('ready');
  await act(async () => button('Cancel removal').click());
  await act(async () => router.history.forward());
  await act(async () => router.history.back());
  expect(status()).toBe('closed');
});

it('does not arm a removal return on modified clicks or reopen on a different host', async () => {
  cleanups.push(bindBrowserTransport({ fetch: async () => Response.json(fixture), active: () => true }));
  const router = await mount('/removal');
  const link = anchor('Review removal');
  document.addEventListener('click', (event) => event.preventDefault(), { once: true });
  await act(async () => {
    link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, metaKey: true }));
  });
  expect(router.state.location.pathname).toBe('/removal');
  await act(async () => router.navigate({ to: '/' }));
  await act(async () => router.history.back());
  expect(document.querySelector('output')?.textContent).toBe('closed');
  await act(async () => anchor('Review removal').click());
  cleanups.push(() => setDefaultHostId(undefined));
  setDefaultHostId(laptop.id);
  await act(async () => router.history.back());
  expect(document.querySelector('output')?.textContent).toBe('closed');
});

it('ignores a late refresh after cancellation', async () => {
  let finish!: (response: Response) => void;
  const pending = new Promise<Response>((resolve) => {
    finish = resolve;
  });
  let delay = false;
  cleanups.push(
    bindBrowserTransport({ fetch: async () => (delay ? pending : Response.json(fixture)), active: () => true }),
  );
  const router = await mount('/removal');
  await act(async () => anchor('Review removal').click());
  delay = true;
  await act(async () => router.history.back());
  expect(document.querySelector('output')?.textContent).toBe('checking');
  await act(async () => button('Cancel removal').click());
  await act(async () => finish(Response.json({ ...fixture, reviews: [] })));
  expect(document.querySelector('output')?.textContent).toBe('closed');
});
