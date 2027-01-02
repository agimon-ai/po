import type { WebPluginSlotProps } from '@agimon-ai/po-core/web';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { DashboardTileGrid, type DashboardTileView } from '../../src/web/components/DashboardTileGrid';
import { HomeActivity } from '../../src/web/components/HomeActivity';
import { HomeView, openHomeTarget, useHomeAttentionCount } from '../../src/web/components/HomePage';
import {
  activateWebPluginSession,
  HOST_SLOTS,
  installHostWebPlugins,
  installSessionWebPlugins,
  resetWebPlugins,
  webPluginRegistryForHost,
} from '../../src/web/lib/pluginRegistry';
import { settingsSectionGroups, settingsSection } from '../../src/web/lib/settingsSections';
import type { SetupStatus } from '../../src/web/lib/setupChecklist';
import { HomePage } from '../../src/web/routes/HomePage';
import { railSummaries } from '../../src/web/stores/railSummaryStore';
import { applySessionInteractions, applySessionsSnapshot, resetSessions } from '../../src/web/stores/sessionsStore';
import { resetTransientTabs, transientTabsOf, transientTabsStore } from '../../src/web/stores/transientTabsStore';
import { dockTabFor, setDockOpen, setDockTab, uiStore } from '../../src/web/stores/uiStore';
import { useOpenSettings } from '../../src/web/stores/usePluginSlotProps';
import { setWorkspaceHostLabel } from '../../src/web/stores/workspacesStore';

const PENDING: SetupStatus = { model: null, person: null };
const setup = vi.hoisted(() => ({
  status: null as SetupStatus | null,
  navigate: vi.fn(),
  search: {} as { tab?: string },
}));

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => setup.navigate,
  useRouter: () => null,
  useRouterState: () => undefined,
  useSearch: ({ select }: { select: (search: { tab?: string }) => unknown }) => select(setup.search),
}));
vi.mock('../../src/web/stores/firstRunStore', () => ({
  useSetupStatus: () => setup.status ?? PENDING,
}));

const card =
  (label: string) =>
  ({ openPage }: WebPluginSlotProps) =>
    createElement('p', { 'data-open': openPage === undefined ? 'no' : 'yes' }, label);

/** Only po-home may declare its slots; other plugins fill them. */
const poHome = { id: 'po-home', host: { slots: [{ slot: 'po-home.tab' }, { slot: 'po-home.grid' }] } };

/** Each cell's metadata precedes its content and ends at the next cell, even for full-card markup. */
function cells(markup: string) {
  return markup.split('data-tile-id=').slice(1);
}

afterEach(() => {
  resetWebPlugins();
  resetSessions();
  setup.status = null;
  setup.search = {};
});

it('forwards the provider anchor without losing the settings workspace', () => {
  let openSettings: ReturnType<typeof useOpenSettings> | undefined;
  function Probe() {
    openSettings = useOpenSettings(undefined, 'test-workspace');
    return null;
  }
  renderToStaticMarkup(createElement(Probe));
  openSettings?.('providers', { anchor: 'chat-models', providerId: 'fixture' });
  expect(setup.navigate).toHaveBeenCalledWith({
    to: '/settings/$section',
    params: { section: 'providers' },
    search: { workspace: 'test-workspace' },
    hash: 'chat-models',
  });
});

describe('Home setup checklist', () => {
  const DAY = 24 * 60 * 60 * 1000;
  const session = (id: string, ageDays: number) => {
    const at = new Date(Date.now() - ageDays * DAY).toISOString();
    return {
      id,
      name: id,
      cwd: '/repo',
      createdAt: at,
      updatedAt: at,
      phase: 'idle',
      phaseSince: at,
      attach: 'attached',
      pendingMessageCount: 0,
      everPrompted: true,
      awaitingInput: false,
    };
  };
  const connected: SetupStatus = {
    model: { provider: 'Claude' },
    person: { name: '', synced: false },
  };

  it('delivers a qualified exact intent only to the matching admitted Home approval fill', () => {
    const intent = {
      hostId: desk,
      sessionId: desk + '/build',
      workspaceId: desk + '/outback',
      requestId: 'B',
      revision: 3,
    };
    const received: unknown[] = [];
    for (const host of hosts) {
      applySessionsSnapshot({ sessions: [{ ...session('build', 1), workspaceId: 'outback' }] }, host.id);
      applySessionInteractions({ [host.id + '/build']: true }, host.id);
      webPluginRegistryForHost(host.id).installHostWebPlugins(
        ['approval', 'calendar'].map((id) => ({
          id,
          host: {
            fills: [
              {
                slot: HOST_SLOTS.homeAttention,
                id: 'approval',
                component: (props: WebPluginSlotProps) => {
                  if ('requestIntent' in props) received.push([host.id, id, props.requestIntent]);
                  return null;
                },
              },
            ],
          },
        })),
      );
    }
    renderToStaticMarkup(
      createElement(HomePage, {
        requestIntent: intent,
        hosts: hosts.map((host) => ({ ...host, admittedPluginIds: ['approval', 'calendar'] })),
      }),
    );
    expect(received).toEqual([
      [desk, 'approval', { sessionId: 'build', workspaceId: 'outback', requestId: 'B', revision: 3 }],
    ]);
  });

  it.each([
    ['user_feedback', 'ask-user', 'feedback'],
    ['blocker', 'blocker', 'blocker-decisions'],
  ] as const)('delivers %s to its exact fill and host', (kind, plugin, fill) => {
    const intent = {
      kind,
      hostId: desk,
      sessionId: desk + '/build',
      workspaceId: desk + '/outback',
      requestId: 'B',
      revision: 3,
    };
    const received: unknown[] = [];
    for (const host of hosts) {
      applySessionsSnapshot({ sessions: [{ ...session('build', 1), workspaceId: 'outback' }] }, host.id);
      applySessionInteractions({ [host.id + '/build']: true }, host.id);
      webPluginRegistryForHost(host.id).installHostWebPlugins(
        [plugin, 'calendar'].map((id) => ({
          id,
          host: {
            fills: [
              {
                slot: HOST_SLOTS.homeAttention,
                id: fill,
                component: (props: WebPluginSlotProps) => {
                  if ('requestIntent' in props) received.push([host.id, id, props.requestIntent]);
                  return null;
                },
              },
            ],
          },
        })),
      );
    }
    renderToStaticMarkup(
      createElement(HomePage, {
        requestIntent: intent,
        hosts: hosts.map((host) => ({ ...host, admittedPluginIds: [plugin, 'calendar'] })),
      }),
    );
    expect(received).toEqual([
      [desk, plugin, { sessionId: 'build', workspaceId: 'outback', requestId: 'B', revision: 3 }],
    ]);
  });

  it('counts only visible summary pointers and distinguishes partial coverage from an empty inbox', () => {
    const summary = {
      hostMode: 'team' as const,
      activeActorIds: [],
      presentActorIds: [],
      attention: [{ kind: 'reply' as const, mentionId: 'm', messageId: 'opaque-target', createdAt: 1 }],
    };
    try {
      applySessionsSnapshot({ sessions: [session('room', 1), session('offline', 1)] });
      railSummaries.setState(
        () =>
          new Map([
            ['room', summary],
            ['removed', summary],
          ]),
      );
      const html = renderToStaticMarkup(createElement(HomePage));
      function Count() {
        return String(useHomeAttentionCount());
      }
      expect(renderToStaticMarkup(createElement(Count))).toBe('1');
      expect(html).toContain('Mentions and replies · 1');
      expect(html).toContain('Direct reply');
      expect(html).toContain('Only sessions with available summaries');
      expect(html).not.toContain('opaque-target');
      applySessionsSnapshot({ sessions: [session('room', 1)] });
      railSummaries.setState(() => new Map([['room', { ...summary, attention: [] }]]));
      expect(renderToStaticMarkup(createElement(HomePage))).toContain('No new mentions or direct replies.');
    } finally {
      railSummaries.setState(() => new Map());
    }
  });

  it('puts the Home title, summary and actions in one supplied navigation row', () => {
    const html = renderToStaticMarkup(
      createElement(HomePage, {
        renderPageHeader: ({ title, navigation, actions }) =>
          createElement('header', null, createElement('h1', null, title), navigation, actions),
      }),
    );
    expect(html).toMatch(/<header><h1>Home<\/h1><p[^>]*>.*?<\/header>/s);
    expect(html.match(/<h1[ >]/g)).toHaveLength(1);
  });

  it('asks for a model in place of the old provider card, whatever the age', () => {
    applySessionsSnapshot({ sessions: [session('coordinator', 30)] });
    setup.status = { ...connected, model: 'missing' };
    const markup = renderToStaticMarkup(createElement(HomePage));
    expect(markup).toContain('data-testid="setup-checklist"');
    expect(markup).toContain('data-testid="setup-connect"');
    expect(markup).not.toContain('setup-checklist-hide');
    expect(markup).not.toContain('home-provider-ask');
  });

  it('keeps optional lines for three days after first use, then goes', () => {
    setup.status = connected;
    applySessionsSnapshot({ sessions: [session('coordinator', 2)] });
    expect(renderToStaticMarkup(createElement(HomePage))).toContain('Finish setting up · 1 of 2 done');
    applySessionsSnapshot({ sessions: [session('coordinator', 4)] });
    expect(renderToStaticMarkup(createElement(HomePage))).not.toContain('setup-checklist');
  });

  it('dates first use from this computer, not an older session on another', () => {
    setup.status = connected;
    applySessionsSnapshot({ sessions: [session('coordinator', 1), session(`${desk}/old`, 40)] });
    expect(renderToStaticMarkup(createElement(HomePage))).toContain('setup-checklist');
  });

  it('goes once every line is done, and waits while anything is still being read', () => {
    applySessionsSnapshot({ sessions: [session('coordinator', 0)] });
    setup.status = { ...connected, person: { name: 'Alex', synced: false } };
    expect(renderToStaticMarkup(createElement(HomePage))).not.toContain('setup-checklist');
    setup.status = { ...connected, person: null };
    expect(renderToStaticMarkup(createElement(HomePage))).not.toContain('setup-checklist');
  });
});

describe('HomePage', () => {
  const selectedTab = () =>
    /<button[^>]*aria-selected="true"[^>]*>([^<]*)/.exec(renderToStaticMarkup(createElement(HomePage)))?.[1];

  it('opens the tab its address names, and rests on Today for a tab that is gone', () => {
    expect(selectedTab()).toBe('Today');
    setup.search = { tab: 'local.removed' };
    expect(selectedTab()).toBe('Today');
  });

  it('puts a grid tile in the tab it names, and on Today when it names none or one that is missing', () => {
    const tile = (id: string, tab?: string) => ({
      slot: 'po-home.grid',
      id,
      data: { version: 1, title: id, ...(tab === undefined ? {} : { tab }) },
      component: card(`${id} body`),
    });
    installHostWebPlugins([
      poHome,
      {
        id: 'people',
        host: {
          fills: [
            { slot: 'po-home.tab', id: 'team', data: { version: 1, title: 'Team' } },
            { slot: 'po-home.tab', id: 'unused', data: { version: 1, title: 'Unused' } },
            tile('Placed', 'people.team'),
            tile('Loose'),
            tile('Stray', 'people.missing'),
          ],
        },
      },
    ]);
    const today = renderToStaticMarkup(createElement(HomePage));
    expect(today).toContain('Loose body');
    expect(today).toContain('Stray body');
    expect(today).not.toContain('Placed body');
    expect(today).not.toContain('Unused');

    setup.search = { tab: 'plugin:people.team' };
    expect(selectedTab()).toBe('Team');
    const team = renderToStaticMarkup(createElement(HomePage));
    expect(team).toContain('Placed body');
    expect(team).not.toContain('Loose body');
  });

  it('lends grid tiles the organization chart, and nothing else', () => {
    const lent = (name: string) => (props: object) =>
      createElement('p', null, `${name}:${'renderOrganizationChart' in props}`);
    installHostWebPlugins([
      poHome,
      {
        id: 'people',
        host: {
          fills: [
            { slot: 'po-home.grid', id: 'chart', data: { version: 1, title: 'Chart' }, component: lent('grid') },
            {
              slot: HOST_SLOTS.dashboardTiles,
              id: 'other',
              data: { version: 1, title: 'Other' },
              component: lent('tile'),
            },
          ],
        },
      },
    ]);
    const markup = renderToStaticMarkup(createElement(HomePage));
    expect(markup).toContain('grid:true');
    expect(markup).toContain('tile:false');
  });

  it('maps legacy column hints to sizes in slot order and gives every card openPage', () => {
    installHostWebPlugins([
      {
        id: 'calendar',
        host: {
          fills: [
            {
              slot: HOST_SLOTS.homeApps,
              id: 'calendar',
              order: 2,
              data: { column: 'main' },
              component: card('Calendar'),
            },
          ],
        },
      },
      {
        id: 'agiflow',
        host: { fills: [{ slot: HOST_SLOTS.homeApps, id: 'agiflow', order: 1, component: card('Agiflow') }] },
      },
      {
        id: 'unsendbox',
        host: {
          fills: [
            { slot: HOST_SLOTS.homeApps, id: 'unsendbox', data: { column: 'side' }, component: card('Unsendbox') },
          ],
        },
      },
    ]);
    const markup = renderToStaticMarkup(createElement(HomePage));
    const entries = cells(markup);
    expect(entries).toHaveLength(3);
    expect(entries[0]).toContain('Agiflow');
    expect(entries[0]).toContain('data-tile-size="wide"');
    expect(entries[1]).toContain('Calendar');
    expect(entries[2]).toContain('Unsendbox');
    expect(entries[2]).toContain('data-tile-size="small"');
    expect(markup).not.toContain('data-open="no"');
    // Only Home's own Today panel is framed while nothing waits; legacy cards keep their own frame.
    expect(markup.match(/data-slot="panel"/g)).toHaveLength(1);
    expect(markup).not.toContain('Waiting on you');
    // A main card sits under the timeline, a side card in the column after it.
    expect(markup.indexOf('Agiflow')).toBeGreaterThan(markup.indexOf('Nothing yet today'));
    expect(markup.indexOf('Unsendbox')).toBeGreaterThan(markup.indexOf('Agiflow'));
  });

  it('frames tiles once, defaults their size to small, and hides dual-published legacy cards', () => {
    installHostWebPlugins([
      {
        id: 'calendar',
        host: {
          fills: [
            { slot: HOST_SLOTS.homeApps, id: 'legacy', component: card('Old calendar') },
            {
              slot: HOST_SLOTS.dashboardTiles,
              id: 'tile',
              data: { version: 1, title: 'Calendar', open: { kind: 'page', id: 'calendar' } },
              component: card('Body only'),
            },
          ],
        },
      },
    ]);
    const markup = renderToStaticMarkup(createElement(HomePage));
    expect(markup).toContain('Body only');
    expect(markup).toContain('data-tile-size="small"');
    expect(markup).toContain('aria-label="Open Calendar"');
    expect(markup).not.toContain('Old calendar');
    expect(markup.match(/data-slot="panel"/g)).toHaveLength(2);
  });

  it('invites a first session and keeps a single host free of filters and badges', () => {
    const markup = renderToStaticMarkup(createElement(HomePage, { hosts: [{ id: 'local', name: 'This host' }] }));
    expect(markup).toContain('Start a session and Po will keep track of it here.');
    expect(markup).toContain('Nothing yet today');
    expect(markup).not.toContain('Filter by host');
    expect(markup).not.toContain('This host');
  });

  it('lists sessions newest first in the rail’s words and asks about what waits on the person', () => {
    const at = (minute: number) => new Date(new Date().setHours(0, minute, 0, 0)).toISOString();
    const summary = (id: string, extra: Record<string, unknown>) => ({
      id,
      name: id,
      cwd: '/repo',
      createdAt: at(1),
      updatedAt: at(2),
      phase: 'idle',
      phaseSince: at(1),
      attach: 'attached',
      pendingMessageCount: 0,
      everPrompted: true,
      awaitingInput: false,
      ...extra,
    });
    applySessionsSnapshot({
      sessions: [
        summary('ios', { updatedAt: at(5), lastSettledAt: at(5), git: { branch: 'main', dirty: false } }),
        summary('asking', { updatedAt: at(4), awaitingInput: true }),
      ],
    });
    const markup = renderToStaticMarkup(createElement(HomePage));
    expect(markup.indexOf('ios')).toBeLessThan(markup.indexOf('Waiting for your input'));
    expect(markup).toContain('Done');
    expect(markup).toContain('>main<');
    expect(markup).toContain('Waiting on you');
    expect(markup).toContain('Po finished one thing today. 1 question would like your eye, whenever you are ready.');
  });

  it('ignores a focused session’s fills: Home belongs to no session', () => {
    installSessionWebPlugins('focused', [
      { id: 'session-only', session: { fills: [{ slot: HOST_SLOTS.homeApps, id: 'late', component: card('Late') }] } },
    ]);
    activateWebPluginSession('focused');
    const markup = renderToStaticMarkup(createElement(HomePage));
    expect(markup).not.toContain('Late');
    expect(markup).toContain('Nothing yet today');
  });

  it('renders every named span without dense packing or reordered DOM', () => {
    const tiles: DashboardTileView[] = ['small', 'wide', 'tall', 'large'].map((size) => ({
      id: size,
      size: size as DashboardTileView['size'],
      title: size,
      body: size,
    }));
    const markup = renderToStaticMarkup(createElement(DashboardTileGrid, { tiles }));
    expect(cells(markup).map((entry) => entry.match(/data-tile-size="([^"]+)"/)?.[1])).toEqual([
      'small',
      'wide',
      'tall',
      'large',
    ]);
    expect(markup).toContain('row-span-2');
    expect(markup).toContain('@min-[340px]:col-span-2');
    expect(markup).toContain('@min-[960px]:grid-cols-4');
    expect(markup).not.toContain('dense');
    expect(markup).not.toContain('aria-label="Open');
  });

  it('stacks main tiles separately from the side column without imposing empty cell heights', () => {
    const tiles: DashboardTileView[] = [
      { id: 'agiflow', title: 'Agiflow', column: 'main', body: 'No queues yet' },
      { id: 'calendar', title: 'Calendar', column: 'side', body: 'Nothing scheduled' },
      { id: 'unsendbox', title: 'Unsendbox', column: 'main', body: 'Choose a mailbox' },
    ];
    const markup = renderToStaticMarkup(createElement(HomeView, { tiles }));
    expect(markup).toContain('@min-[768px]:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]');
    const [main, side] = markup.split('data-dashboard-column="main"')[1]!.split('data-dashboard-column="side"');
    expect(main).toContain('Agiflow');
    expect(main).toContain('Unsendbox');
    expect(main).not.toContain('Calendar');
    expect(side).toContain('Calendar');
    expect(markup).not.toContain('auto-rows-');
    expect(markup).not.toContain('h-full');
    const single = renderToStaticMarkup(
      createElement(HomeView, { tiles: tiles.filter((tile) => tile.column === 'main') }),
    );
    expect(single).not.toContain('grid-cols-[minmax');
    expect(single).not.toContain('data-dashboard-column="side"');
  });

  it('lets the same pure view render a Workspace heading and its empty state', () => {
    const markup = renderToStaticMarkup(
      createElement(HomeView, {
        title: 'Agiflow',
        tiles: [],
        emptyTitle: 'No workspace apps yet',
        emptyDescription: 'Apps for Agiflow appear here.',
      }),
    );
    expect(markup).toContain('aria-label="Agiflow"');
    expect(markup).toContain('No workspace apps yet');
    expect(markup).not.toContain('Nothing on Home yet');
  });
});

const desk = '11111111-1111-4111-8111-111111111111';
const studio = '22222222-2222-4222-8222-222222222222';
const hosts = [
  { id: desk, name: 'Desk', admittedPluginIds: ['tasks', 'calendar'] },
  { id: studio, name: 'Studio', admittedPluginIds: ['tasks', 'calendar'] },
];

describe('multi-host Home and settings', () => {
  it('fails closed without shell admission and offers Open on host instead of rendering code', () => {
    webPluginRegistryForHost(desk).installHostWebPlugins([
      {
        id: 'unknown',
        host: {
          fills: [
            {
              slot: HOST_SLOTS.dashboardTiles,
              id: 'unknown',
              data: { version: 1, title: 'Unknown' },
              component: card('Never execute this'),
            },
          ],
        },
      },
    ]);
    const markup = renderToStaticMarkup(
      createElement(HomePage, { hosts: [{ id: desk, name: 'Desk', openOnHostUrl: 'https://desk.example/home' }] }),
    );
    expect(markup).not.toContain('Never execute this');
    expect(markup).toContain('Open on Desk');
    expect(markup).toContain('href="https://desk.example/home"');
  });
  it('shows both hosts by default, tags their tiles, and never joins host-scoped data', () => {
    for (const host of hosts) {
      setWorkspaceHostLabel(host.id, host.name);
      webPluginRegistryForHost(host.id).installHostWebPlugins([
        {
          id: 'tasks',
          host: {
            fills: [
              {
                slot: HOST_SLOTS.dashboardTiles,
                id: 'tasks',
                data: { version: 1, title: 'Tasks', dataScope: 'host', combinesComputers: true },
                component: card(host.name + ' tasks'),
              },
            ],
          },
        },
      ]);
    }
    const markup = renderToStaticMarkup(createElement(HomePage, { hosts }));
    expect(cells(markup)).toHaveLength(2);
    expect(markup).toContain('Desk tasks');
    expect(markup).toContain('Studio tasks');
    expect(markup).toContain('Filter by host');
    expect(markup).toContain('All locations');
    expect(markup).not.toContain('Filters Home only');
    expect(markup).not.toContain('Opening a workspace or session keeps its own host context.');
    for (const host of hosts) setWorkspaceHostLabel(host.id, undefined);
  });

  it('omits redundant local host badges, uses This Mac on macOS, and shows a calm offline status with Retry', () => {
    const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { platform: 'MacIntel', userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)' },
    });
    try {
      const retry = vi.fn();
      const markup = renderToStaticMarkup(
        createElement(HomeView, {
          hostInventory: {
            status: 'available',
            retry,
            hosts: [
              { id: 'local', name: 'This host', connectivity: 'connected', admittedPluginIds: [] },
              { id: 'cloud', name: 'Po Cloud', connectivity: 'offline', admittedPluginIds: [] },
            ],
          },
          tiles: [
            { id: 'local-tile', hostId: 'local', size: 'small', body: createElement('p', null, 'Local card') },
            { id: 'cloud-tile', hostId: 'cloud', size: 'small', body: createElement('p', null, 'Cloud card') },
          ],
        }),
      );
      expect(markup).toContain('All locations');
      expect(markup).not.toContain('This host');
      expect(markup).not.toContain('Filters Home only');
      expect(markup).not.toContain('Connected');
      expect(markup).toContain('Po Cloud is offline');
      expect(markup).toContain('Retry');

      const localOffline = renderToStaticMarkup(
        createElement(HomeView, {
          hostInventory: {
            status: 'available',
            retry,
            hosts: [
              { id: 'local', name: 'This host', connectivity: 'offline', admittedPluginIds: [] },
              { id: 'cloud', name: 'Po Cloud', connectivity: 'connected', admittedPluginIds: [] },
            ],
          },
          tiles: [],
        }),
      );
      expect(localOffline).toContain('This Mac is offline');
      expect(localOffline).not.toContain('This host');
    } finally {
      if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator);
      else Reflect.deleteProperty(globalThis, 'navigator');
    }
  });

  it('joins explicitly shared tiles before filtering', () => {
    for (const host of hosts)
      webPluginRegistryForHost(host.id).installHostWebPlugins([
        {
          id: 'calendar',
          host: {
            fills: [
              {
                slot: HOST_SLOTS.dashboardTiles,
                id: 'calendar',
                data: { version: 1, title: 'Calendar', combinesComputers: true },
                component: card('Shared calendar'),
              },
            ],
          },
        },
      ]);
    const markup = renderToStaticMarkup(createElement(HomePage, { hosts }));
    expect(cells(markup)).toHaveLength(1);
    expect(markup).toContain('Desk');
  });

  it('groups built-in and contributed settings by supplying host and keeps Global separate', () => {
    webPluginRegistryForHost(studio).installHostWebPlugins([
      {
        id: 'notes',
        host: { settingsSections: [{ id: 'notes', label: 'Notes', detail: 'Studio notes', fields: [] }] },
      },
    ]);
    const groups = settingsSectionGroups(hosts, false);
    expect(groups.map((group) => group.label)).toEqual(['Global', 'Host', 'This browser']);
    const hostGroup = (hostId?: string) =>
      settingsSectionGroups(hosts, false, 'general', { hostId }).find((group) => group.id === 'host');
    expect(hostGroup()?.hosts?.map(({ label }) => label)).toEqual(['Desk', 'Studio']);
    expect(hostGroup()?.sections.every((section) => section.hostId === desk)).toBe(true);
    expect(hostGroup(studio)?.sections.find((section) => section.id === studio + '/notes')).toBeDefined();
    expect(settingsSection(studio + '/notes')?.label).toBe('Notes');
    expect(groups[2]?.sections.map(({ id }) => id)).toEqual(['appearance', 'language', 'notifications']);
    expect(groups[0]?.sections[0]?.readOnly).toBe(true);
    expect(
      settingsSectionGroups(hosts, true)[0]?.sections.find((section) => section.id === 'account-preferences')?.readOnly,
    ).toBe(false);
  });

  it("lists this host's global page under Global and leaves another host's with that host", () => {
    const person = {
      id: 'person',
      label: 'My profile',
      detail: 'Yours',
      menuGroup: 'global' as const,
      component: () => null,
    };
    installHostWebPlugins([{ id: 'profile', host: { settingsPanels: [person] } }]);
    webPluginRegistryForHost(studio).installHostWebPlugins([{ id: 'profile', host: { settingsPanels: [person] } }]);
    const all = [{ id: 'local', name: 'This host' }, ...hosts.slice(1)];
    const ids = (id: string, hostId?: string) =>
      settingsSectionGroups(all, false, 'general', { hostId })
        .find((group) => group.id === id)
        ?.sections.map((section) => section.id);
    expect(ids('host')).not.toContain('person');
    expect(ids('host', studio)).toContain(studio + '/person');
    expect(ids('global')).toEqual(['person', 'account-preferences']);
  });
});

it('groups cockpit host keys without treating them as canonical host ids', () => {
  const groups = settingsSectionGroups(
    [
      { id: 'local', name: 'Local fixture' },
      { id: 'remote', name: 'Remote fixture' },
    ],
    false,
  );
  expect(groups.map((group) => group.label)).toEqual(['Global', 'Host', 'Workspace', 'This browser']);
  expect(groups[1]?.sections.some((section) => section.id === 'providers')).toBe(true);
  const remote = settingsSectionGroups(
    [
      { id: 'local', name: 'Local fixture' },
      { id: 'remote', name: 'Remote fixture' },
    ],
    false,
    'general',
    { hostId: 'remote' },
  );
  expect(remote.find((group) => group.id === 'host')?.sections).toEqual([]);
  expect(remote.some((group) => group.id === 'workspace')).toBe(false);
});

it('keeps local contributions visible alongside a remote host with no admitted plugins', () => {
  installHostWebPlugins([
    {
      id: 'local-calendar',
      host: { fills: [{ slot: HOST_SLOTS.homeApps, id: 'calendar', component: card('Own calendar') }] },
    },
  ]);
  const markup = renderToStaticMarkup(
    createElement(HomePage, {
      hosts: [
        { id: 'local', name: 'This host', admittedPluginIds: ['local-calendar'] },
        { id: 'remote', name: 'Other host', admittedPluginIds: [], openOnHostUrl: 'https://other.example' },
      ],
    }),
  );
  expect(markup).toContain('Own calendar');
  expect(markup).toContain('Open on Other host');
  expect(markup).toContain('https://other.example');
});

it('pages a busy Today timeline eight rows at a time', () => {
  const activity = Array.from({ length: 19 }, (_, index) => ({
    id: `row-${String(index)}`,
    at: '09:00',
    name: `Row ${String(index)}`,
    outcome: 'Finished',
    tone: 'green' as const,
  }));
  const markup = renderToStaticMarkup(
    createElement(HomeActivity, { summary: 'Busy', activity, waiting: [], coverage: '' }),
  );
  expect(markup.match(/<li /g)).toHaveLength(8);
  expect(markup).toContain('Row 7');
  expect(markup).not.toContain('Row 8<');
  expect(markup).toContain('1–8 of 19');
  expect(markup).toMatch(/<button[^>]*disabled=""[^>]*>Newer<\/button>/);
  expect(markup).not.toMatch(/<button[^>]*disabled=""[^>]*>Older<\/button>/);
});

it('opens the matching activity group transient tab when a Home target specifies a destination', () => {
  resetWebPlugins();
  resetTransientTabs();
  installSessionWebPlugins('s-team', [
    {
      id: 'team',
      activityGroups: [
        {
          name: 'agents',
          label: 'Agents',
          keys: 'a',
          transientTab: () => ({ id: 'subagents', label: 'Agents', panel: () => null }),
        },
      ],
    },
  ]);
  activateWebPluginSession('s-team');
  const navigate = vi.fn();

  openHomeTarget({ sessionId: 's-team', destination: 'agents' }, navigate);

  expect(transientTabsOf(transientTabsStore.state, 's-team').map((t) => t.id)).toEqual(['subagents']);
  expect(navigate).toHaveBeenCalledWith({
    to: '/session/$sessionId/$tabId',
    params: { sessionId: 's-team', tabId: 'subagents' },
  });

  // Unknown destinations fall back to opening the session's Activity dock.
  setDockOpen(false);
  setDockTab('s-team', 'files');
  navigate.mockClear();
  openHomeTarget({ sessionId: 's-team', destination: 'unknown' }, navigate);
  expect(uiStore.state.dockOpen).toBe(true);
  expect(dockTabFor(uiStore.state, 's-team')).toBe('activity');
  expect(navigate).toHaveBeenCalledWith({ to: '/session/$sessionId', params: { sessionId: 's-team' } });

  resetTransientTabs();
  resetWebPlugins();
});

it('renders the operational Home sequence ahead of other dashboard tiles', () => {
  const html = renderToStaticMarkup(
    createElement(HomeActivity, {
      operations: true,
      setup: 'Onboarding',
      beforeToday: 'Objectives',
      summary: 'Completed',
      coverage: 'Checked',
      lead: 'Review',
      blockers: 'Recovering',
      health: 'Team health',
      activity: [],
      waiting: [],
      aside: 'Other tiles',
    }),
  );
  expect(html).toMatch(
    /Onboarding.*Completed.*Checked.*Review.*Recovering.*Team health.*Objectives.*Today.*<aside.*Other tiles/u,
  );
});

it('routes operational fills above Today with host-bound methods and only the authorized health source', async () => {
  const reads = await import('../../src/web/stores/useHomeReads');
  const counts = { completed: 0, decision: 0, blocked: 0, running: 0, queued: 0, paused: 0, failure: 1 };
  const source = 'operational-health';
  const spy = vi.spyOn(reads, 'useHomeReads').mockReturnValue({
    '': {
      loading: false,
      updatedAt: 123,
      snapshot: {
        version: 1,
        observedAt: '2026-04-01T09:45:00Z',
        sources: [
          { source, coverage: 'ready', counts },
          { source: 'private', coverage: 'ready', counts },
        ],
        counts,
        items: [],
        total: 1,
      },
    },
  });
  try {
    installHostWebPlugins([
      {
        id: 'health',
        host: {
          channels: [{ channel: source, parse: () => null, apply: () => {}, drop: () => {} }],
          fills: [
            { slot: HOST_SLOTS.home, id: 'source', data: { version: 1, label: 'Health', source } },
            {
              slot: HOST_SLOTS.dashboardTiles,
              id: 'health',
              data: { version: 1, title: 'Health', homeSection: 'health' },
              component: (props: WebPluginSlotProps) =>
                props.homeSnapshot?.sources.map((s) => s.source).join(',') ?? 'Missing',
            },
            {
              slot: HOST_SLOTS.dashboardTiles,
              id: 'blockers',
              data: { version: 1, title: 'Blockers', homeSection: 'blockers' },
              component: ({ homeInvoke, homeRevision }) =>
                homeInvoke && homeRevision === 123 ? 'Recovery' : 'Missing',
            },
          ],
        },
      },
    ]);
    const html = renderToStaticMarkup(createElement(HomePage));
    expect(html).toMatch(/1 objective at risk.*Recovery.*operational-health.*Today/u);
    expect(html).not.toContain('operational-health,private');
  } finally {
    spy.mockRestore();
  }
});
