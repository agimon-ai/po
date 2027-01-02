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
  RouterProvider,
} from '@tanstack/react-router';
import { act, createElement, Fragment, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { OrgChartCanvas } from '../../src/web/features/orgChart/OrgChartCanvas';
import { OrgChartView } from '../../src/web/features/orgChart/OrgChartView';
import { organizationBindings, organizationNavigation } from '../../src/web/lib/organizationNavigation';
import { orgChartGraph, selectionSearch } from '../../src/web/lib/orgChartGraph';
import { CoordinationHostInventory } from '../../src/web/stores/coordinationStore';
import { applyWorkspacesSnapshot } from '../../src/web/stores/workspacesStore';

const flow = vi.hoisted(() => ({ centerOn: undefined as undefined | { x: number; y: number } }));

// React Flow measures the DOM, which jsdom never lays out; draw each card in place so its buttons are clickable.
vi.mock('@agimon-ai/po-web-components', async (original) => {
  const actual = await original<typeof import('@agimon-ai/po-web-components')>();
  return {
    ...actual,
    FlowGraph: (props: {
      nodes: { id: string }[];
      renderNode: (node: { id: string }) => ReactNode;
      centerOn?: { x: number; y: number };
    }) => {
      flow.centerOn = props.centerOn;
      return createElement(
        'div',
        null,
        props.nodes.map((node) => createElement(Fragment, { key: node.id }, props.renderNode(node))),
      );
    },
  };
});

const local = { id: 'local', name: 'Studio Mac' };
const platform = 'ws_platform';
const build = 'ws_build';
const boundary = 'Ship minor fixes without asking.';
const topology = (decisionBoundary: string | undefined, token: string): WorkspaceCoordination => ({
  revision: 1,
  homeSeat: { status: 'live', sessionId: 'home-seat', name: 'Hana' },
  workspaces: [
    {
      id: platform,
      name: 'Platform',
      available: true,
      seat: { status: 'live', sessionId: 'pia', name: 'Pia' },
      reporting: { status: 'implicit-home' },
      decisionBoundaryToken: token,
      ...(decisionBoundary === undefined ? {} : { decisionBoundary }),
    },
    {
      id: build,
      name: 'Build',
      available: true,
      seat: { status: 'live', sessionId: 'bo', name: 'Bo' },
      reporting: { status: 'approved', coordinatorWorkspaceId: platform },
    },
  ],
  reviews: [],
});

const text = () => document.body.textContent ?? '';
const buttons = (label: string) =>
  Array.from(document.querySelectorAll('button')).filter((node) => node.textContent?.trim() === label);
const button = (label: string) => buttons(label)[0]!;
const inspector = () => document.querySelector('[aria-label="Decision controls"]');
const peer = (label: string) =>
  Array.from(inspector()?.querySelectorAll('button') ?? []).find((node) => node.textContent?.trim().endsWith(label))!;
const typeInto = (node: HTMLTextAreaElement, value: string) => {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(node, value);
  node.dispatchEvent(new Event('input', { bubbles: true }));
};
const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 5)));

const openActionTarget = vi.fn();
const rootRoute = createRootRoute();
const chart = createRoute({
  getParentRoute: () => rootRoute,
  path: '/page/profiles',
  validateSearch: (search: Record<string, unknown>) => search,
  component: function Embedded() {
    const navigate = useNavigate();
    const query = useSearch({ strict: false });
    const search = query.chart ?? query;
    return createElement(
      CoordinationHostInventory,
      { value: [local] },
      createElement(OrgChartView, {
        openActionTarget,
        hosts: [local],
        sessionIds: [],
        search,
        onSearchChange: (next) => void navigate({ to: '/page/profiles', search: next }),
      }),
    );
  },
});
const session = createRoute({ getParentRoute: () => rootRoute, path: '/session/$sessionId' });
const roots: ReturnType<typeof createRoot>[] = [];
const cleanups: (() => void)[] = [];
const mount = async (url: string) => {
  const router = createRouter({
    routeTree: rootRoute.addChildren([chart, session]),
    history: createMemoryHistory({ initialEntries: [url] }),
  });
  const node = document.createElement('div');
  document.body.append(node);
  const root = createRoot(node);
  roots.push(root);
  await act(async () => root.render(createElement(RouterProvider, { router })));
  await settle();
  return router;
};
let wide = true;

beforeEach(() => {
  wide = true;
  flow.centerOn = undefined;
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
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: wide,
    media: query,
    addEventListener() {},
    removeEventListener() {},
  }));
  applyWorkspacesSnapshot({
    workspaces: [
      { id: platform, name: 'Platform', root: '/platform' },
      { id: build, name: 'Build', root: '/build' },
    ],
  });
});
afterEach(async () => {
  for (const root of roots.splice(0)) await act(async () => root.unmount());
  cleanups.splice(0).forEach((stop) => stop());
  setHubRevisions('', {});
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

const serve = (handler?: (path: string, init?: RequestInit) => Response | undefined) => {
  const wire = vi.fn(
    async (path: string, init?: RequestInit) => handler?.(path, init) ?? Response.json(topology(boundary, '"one"')),
  );
  cleanups.push(bindBrowserTransport({ fetch: wire, active: () => true }));
  return wire;
};
const patches = (wire: ReturnType<typeof serve>) => wire.mock.calls.filter(([, init]) => init?.method === 'PATCH');

it.each([true, false])('opens the embedded canvas at wide=%s', async (isWide) => {
  wide = isWide;
  serve();
  await mount('/page/profiles');
  expect(document.querySelector('[aria-label="Assistant hierarchy canvas"]')).not.toBeNull();
});

it('draws the explicit chart instead of the workspace canvas, and opens its lead', async () => {
  const explicit = topology(boundary, '"one"');
  explicit.workspaces[0]!.positions = [{ id: 'p1', title: 'Director', role: 'lead', filled: true, team: 1 }];
  explicit.workspaces[1]!.positions = [
    { id: 'p2', title: 'Manager', role: 'lead', reportsTo: 'p1', filled: false, team: 0 },
  ];
  serve(() => Response.json(explicit));
  const router = await mount('/page/profiles');
  expect(document.querySelector('[aria-label="Assistant hierarchy canvas"]')).toBeNull();
  const lines = document.querySelector('[aria-label="Reporting lines"]')!;
  expect(lines.textContent).toContain('2 positions, 1 vacant');
  expect(lines.querySelector('ul[aria-label="Reports to Director"]')?.textContent).toContain('Vacant');
  await act(async () => lines.querySelector<HTMLButtonElement>('button[aria-pressed]')!.click());
  expect(router.state.location.search).toMatchObject({ host: 'local', workspace: platform });
  expect(inspector()?.querySelector('h2')?.textContent).toBe('Director');
});

it('preserves list bookmarks and can switch back to canvas', async () => {
  serve();
  const router = await mount('/page/profiles?view=list');
  expect(document.querySelector('[aria-label="Assistant hierarchy canvas"]')).toBeNull();
  await act(async () => button('Canvas').click());
  expect(router.state.location.search).toMatchObject({ view: 'canvas' });
});

it('selects the seat named by the URL and pivots to a peer, updating the URL and centring on it', async () => {
  serve();
  const router = await mount('/page/profiles?host=local&workspace=' + platform);
  expect(inspector()?.textContent).toContain('Pia');
  expect(inspector()?.textContent).toContain(boundary);
  await act(async () => peer('Bo').click());
  expect(router.state.location.search).toMatchObject({ host: 'local', workspace: build, view: 'canvas' });
  expect(inspector()?.querySelector('h2')?.textContent).toBe('Bo');
  expect(flow.centerOn).toEqual(expect.objectContaining({ x: expect.any(Number), y: expect.any(Number) }));
  const card = Array.from(document.querySelectorAll('[aria-pressed="true"]')).find((node) =>
    node.textContent?.includes('Build'),
  );
  expect(card).toBeDefined();
});

it('asks before discarding an unsaved boundary draft when the selection changes', async () => {
  serve();
  const router = await mount('/page/profiles?host=local&workspace=' + platform);
  await act(async () => typeInto(inspector()!.querySelector('textarea')!, 'A new rule'));
  await act(async () => peer('Bo').click());
  expect(text()).toContain('You have unsaved decision boundary edits.');
  expect(router.state.location.search).toMatchObject({ workspace: platform });
  await act(async () => button('Keep editing').click());
  expect(text()).not.toContain('You have unsaved decision boundary edits.');
  expect(inspector()!.querySelector('textarea')!.value).toBe('A new rule');
  await act(async () => peer('Bo').click());
  await act(async () => button('Discard').click());
  expect(router.state.location.search).toMatchObject({ workspace: build });
});

it('clears after confirmation and undoes with the refreshed token', async () => {
  let current = topology(boundary, '"one"');
  const wire = serve((_path, init) => {
    if (init?.method === 'PATCH') {
      const body = JSON.parse(init.body as string) as { decisionBoundary: string | null };
      current = topology(body.decisionBoundary ?? undefined, body.decisionBoundary === null ? '"two"' : '"three"');
      return Response.json({ ok: true });
    }
    return Response.json(current);
  });
  await mount('/page/profiles?host=local&workspace=' + platform);
  await act(async () => button('Clear').click());
  expect(document.querySelector('blockquote')?.textContent).toBe(boundary);
  await act(async () => button('Clear boundary').click());
  await settle();
  expect(patches(wire)).toEqual([
    [
      '/api/workspaces/' + platform,
      expect.objectContaining({
        headers: expect.objectContaining({ 'If-Match': '"one"' }),
        body: '{"decisionBoundary":null}',
      }),
    ],
  ]);
  const status = Array.from(document.querySelectorAll('[role="status"]')).find((node) =>
    node.textContent?.includes('Decision boundary cleared.'),
  );
  expect(status).toBeDefined();
  expect(button('Undo').disabled).toBe(false);
  await act(async () => button('Undo').click());
  await settle();
  expect(patches(wire)[1]?.[1]).toMatchObject({
    headers: expect.objectContaining({ 'If-Match': '"two"' }),
    body: JSON.stringify({ decisionBoundary: boundary }),
  });
  expect(text()).not.toContain('Decision boundary cleared.');
  expect(inspector()!.querySelector('textarea')!.value).toBe(boundary);
});

it('disables Undo and offers a refresh when the clear could not reread the topology', async () => {
  let current = topology(boundary, '"one"');
  let failRead = false;
  const wire = serve((_path, init) => {
    // The host drops off right after the write, so the confirming reread never lands.
    if (failRead && init?.method !== 'PATCH') throw new TypeError('Network unreachable');
    if (init?.method === 'PATCH') {
      current = topology(undefined, '"two"');
      failRead = true;
      return Response.json({ ok: true });
    }
    return Response.json(current);
  });
  await mount('/page/profiles?host=local&workspace=' + platform);
  await act(async () => button('Clear').click());
  await act(async () => button('Clear boundary').click());
  await settle();
  expect(text()).toContain('Decision boundary cleared.');
  expect(button('Undo').disabled).toBe(true);
  expect(text()).toContain('Refresh to restore the previous boundary');
  failRead = false;
  await act(async () => buttons('Refresh topology').at(-1)!.click());
  await settle();
  expect(button('Undo').disabled).toBe(false);
  expect(patches(wire)).toHaveLength(1);
});

it('shows the 409 conflict alert and refreshes on request', async () => {
  const wire = serve((_path, init) =>
    init?.method === 'PATCH' ? Response.json({ error: 'Revision changed' }, { status: 409 }) : undefined,
  );
  await mount('/page/profiles?host=local&workspace=' + platform);
  await act(async () => typeInto(inspector()!.querySelector('textarea')!, 'Escalate everything'));
  await act(async () => button('Save boundary').click());
  await settle();
  expect(text()).toContain('This changed on Studio Mac. Refresh to review the latest before saving.');
  const reads = wire.mock.calls.length;
  await act(async () => button('Refresh topology').click());
  await settle();
  expect(wire.mock.calls.length).toBeGreaterThan(reads);
  expect(text()).not.toContain('This changed on Studio Mac.');
});

it('draws a position by its assistant, a sleeping one, and one that nobody fills', async () => {
  const seat = (id: string, positions: WorkspaceCoordination['workspaces'][number]['positions'], dormant = false) => ({
    id,
    name: id,
    available: true,
    seat: {
      status: dormant ? ('dormant' as const) : ('live' as const),
      sessionId: id + '-seat',
      name: 'Session title',
    },
    reporting: { status: 'implicit-home' as const },
    positions,
  });
  const coordination: WorkspaceCoordination = {
    revision: 1,
    homeSeat: { status: 'unassigned' },
    workspaces: [
      seat('Sales', [
        { id: 'p1', title: 'Director of Sales', filled: true, holderSessionId: 'Sales-seat', team: 2 },
        { id: 'p2', title: 'Closer', filled: false, team: 0 },
      ]),
      seat(
        'Finance',
        [
          { id: 'p3', title: 'Finance lead', filled: true, holderSessionId: 'Finance-seat', team: 0 },
          { id: 'p4', title: 'Clerk', filled: false, team: 0 },
          { id: 'p5', title: 'Buyer', filled: false, team: 0 },
        ],
        true,
      ),
    ],
    reviews: [],
  };
  const graph = orgChartGraph([
    {
      ...local,
      coverage: 'live' as const,
      coordination,
      workspaces: coordination.workspaces.map(({ id, name }) => ({ id, name })),
      sessions: [
        { id: 'Sales-seat', workspaceId: 'Sales', name: 'Mira', assistant: true },
        { id: 'Finance-seat', workspaceId: 'Finance', name: 'Noor', assistant: true, dormant: true },
      ],
    },
  ]);
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  roots.push(root);
  await act(async () => root.render(createElement(OrgChartCanvas, { graph, sessionIds: [], onSelect: vi.fn() })));
  const card = (name: string) =>
    Array.from(document.querySelectorAll('button, [role="button"]')).find((node) => node.textContent?.includes(name));
  expect(card('Mira')?.textContent).toContain('Director of Sales');
  expect(card('Noor')?.textContent).toContain('Finance lead');
  expect(card('Noor')?.textContent).toContain('Dormant');
  expect(card('Mira')?.textContent).not.toContain('Dormant');
  expect(text()).not.toContain('Session title');
  const vacancies = Array.from(document.querySelectorAll('[data-testid="org-vacancy"]'));
  expect(vacancies.map((node) => [node.textContent, node.getAttribute('title')])).toEqual([
    ['2 vacant', 'Clerk, Buyer'],
    ['Closer · Vacant', 'Closer'],
  ]);
});

it('keeps Home assistants independently selectable and resolves only visible profile links', async () => {
  const coordination: WorkspaceCoordination = {
    revision: 1,
    homeSeat: { status: 'live', sessionId: 'po', name: 'Po' },
    workspaces: [
      {
        kind: 'session',
        id: 'home',
        name: 'Home',
        available: true,
        reporting: { status: 'implicit-home' },
        seat: { status: 'unassigned' },
      },
    ],
    reviews: [],
  };
  const hosts = [
    {
      ...local,
      coverage: 'live' as const,
      coordination,
      workspaces: [{ id: 'home', name: 'Home' }],
      sessions: [
        { id: 'po', workspaceId: 'home', name: 'Po' },
        { id: 'notes', workspaceId: 'home', name: 'Po Notes', assistant: true, dormant: true },
        { id: 'chat', workspaceId: 'home', name: 'Po' },
      ],
    },
  ];
  const graph = orgChartGraph(hosts);
  const onSelect = vi.fn();
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  roots.push(root);
  await act(async () => root.render(createElement(OrgChartCanvas, { graph, sessionIds: ['po', 'notes'], onSelect })));
  const cards = document.querySelectorAll('button');
  expect(cards).toHaveLength(2);
  expect(cards[0]?.textContent).toContain('Home coordinator');
  expect(cards[1]?.textContent).toContain('Assistant · Dormant');
  const summary = { workspaceId: 'home', profile: { name: 'po' } };
  const bindings = organizationBindings(hosts, { po: { summary }, notes: { summary }, chat: { summary } });
  expect(bindings.map((entry) => entry.session)).toEqual(['po', 'notes']);
  for (const [index, session] of ['po', 'notes'].entries()) {
    await act(async () => cards[index]!.click());
    const selection = selectionSearch(graph, onSelect.mock.lastCall![0]);
    expect(selection.session).toBe(session);
    expect(organizationNavigation(selection, bindings)).toMatchObject({
      to: '/page/$pageId',
      params: { pageId: 'profiles' },
      search: { item: 'po', tab: 'organization', chart: { session } },
    });
  }
});

it.each([true, false])('opens only the exact request without writing, canResolve=%s', async (canResolve) => {
  const explicit = topology(boundary, 'one');
  const ref = {
    kind: 'approval' as const,
    sessionId: 'pia',
    title: 'Publish release notes?',
    id: 'publish',
    expectedRevision: 3,
    canResolve,
  };
  explicit.workspaces[0]!.positions = [
    {
      id: 'p1',
      title: 'Director',
      role: 'lead',
      filled: true,
      holderSessionId: 'pia',
      team: 0,
      progress: {
        coverage: 'complete',
        asOf: 1,
        timeZone: 'UTC',
        today: { completedTasks: 3, verifiedRoutineCredits: 2 },
        thisWeek: { completedTasks: 17, verifiedRoutineCredits: 8 },
        outstanding: {
          inProgress: 2,
          awaitingReturn: 1,
          overdue: 0,
          actionableBlockers: 1,
          delegationSummaries: [],
          actionRefs: [ref, { ...ref, kind: 'blocker', id: 'waiting', canResolve: false }],
        },
      },
    },
  ];
  const wire = serve(() => Response.json(explicit));
  await mount('/page/profiles');
  const lines = document.querySelector('[aria-label="Reporting lines"]')!;
  expect(lines.textContent).toContain('1 needs you');
  await act(async () => lines.querySelector<HTMLButtonElement>('button[aria-pressed]')!.click());
  await act(async () => button('Review request').click());
  expect(openActionTarget).toHaveBeenCalledExactlyOnceWith(ref);
  expect(wire.mock.calls.every(([, init]) => !init?.method || init.method === 'GET')).toBe(true);
  await act(async () => button('This week').click());
  expect(inspector()?.querySelector('dl')?.textContent).toBe('Completed tasks17Routine credits8');
});
