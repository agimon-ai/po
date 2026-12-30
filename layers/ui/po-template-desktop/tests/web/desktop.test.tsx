import { readFileSync } from 'node:fs';

import { currentLocale, defineWebPlugin, registerLocaleCatalog, setLocale } from '@agimon-ai/po-core/web';
import { ActivityIcon, FileIcon, TooltipProvider } from '@agimon-ai/po-web-components';
import { dashboardStateFor, installWebPlugins, resetWebPlugins } from '@agimon-ai/po-web-dashboard';
import { templateRailStub } from '@agimon-ai/po-web-dashboard/testing';
import { resetDashboardState } from '@agimon-ai/po-web-dashboard/testing';
import { ResponseOutputs } from '@agimon-ai/po-web-dashboard/views';
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { DesktopBar, ProfileAvatar } from '../../src/extensions/(frontend)/template/_components/DesktopBar';
import { DesktopDashboard } from '../../src/extensions/(frontend)/template/_components/DesktopDashboard';
import { DesktopMenu, openSessionRenameDialog } from '../../src/extensions/(frontend)/template/_components/DesktopMenu';
import { DesktopWidgets } from '../../src/extensions/(frontend)/template/_components/DesktopWidgets';
import { DesktopWindow } from '../../src/extensions/(frontend)/template/_components/DesktopWindow';
import { desktopTemplate } from '../../src/extensions/(frontend)/template/_lib/definition';
import { sessionTimeline } from '../../src/extensions/(frontend)/template/_lib/sessionTimeline';
import { EMPTY_LAYOUT } from '../../src/extensions/(frontend)/template/_lib/windowLayout';

const render = (node: ReactNode): string => renderToStaticMarkup(<TooltipProvider>{node}</TooltipProvider>);
const noop = (): void => undefined;

describe('DesktopWidgets', () => {
  it.each([false, true, undefined])('honours collapsible=%s without changing the saved layout', (collapsible) => {
    installWebPlugins([
      defineWebPlugin({
        id: 'decision',
        activityGroups: [
          {
            name: 'hidden',
            keys: '',
            activeSource: { subscribe: () => noop, isActive: () => false },
            visibility: { subscribe: () => noop, isVisible: () => false },
          },
          {
            name: 'decision',
            keys: '',
            collapsible,
            activeSource: { subscribe: () => noop, isActive: () => true },
          },
        ],
        fills: [{ slot: 'activity.decision', id: 'decision', component: () => <button>Approve request</button> }],
      }),
    ]);
    try {
      const view = (collapsed: readonly string[]) =>
        render(
          <DesktopWidgets
            layout={{ ...EMPTY_LAYOUT, collapsed }}
            activeId={null}
            editing={false}
            overlay={false}
            onEditingChange={noop}
            onRemove={noop}
            onAdd={noop}
            onToggleExpanded={noop}
          />,
        );
      const folded = view(['decision']);
      expect(folded).not.toContain('desktop-widget-hidden');
      expect(folded.includes('Approve request')).toBe(collapsible === false);
      expect(folded.includes('desktop-widget-toggle-decision')).toBe(collapsible !== false);
      expect(view([])).toContain('Approve request');
      expect(EMPTY_LAYOUT.collapsed).toEqual([]);
    } finally {
      resetWebPlugins();
    }
  });
});
describe('Desktop template', () => {
  it('is a contract-3 template drawn by the desktop', () => {
    expect(desktopTemplate.label).toBe('Desktop');
    expect(desktopTemplate.contractVersion).toBe(3);
    expect(desktopTemplate.app).toBe(DesktopDashboard);
  });
});

describe('DesktopBar', () => {
  const html = render(
    <DesktopBar
      menuOpen={false}
      menuTrigger={(button) => button}
      stacks={[
        {
          root: 'session:a',
          label: 'rail redesign',
          kind: 'tab',
          size: 2,
          focused: true,
          minimized: false,
          profile: { label: 'Ponytail', initials: 'PT' },
          running: true,
          waiting: 3,
          details: [],
        },
        { root: 'session:b', label: 'release', kind: 'session', size: 1, focused: false, minimized: true, details: [] },
      ]}
      waiting={2}
      faces={[
        { id: 'activity', label: 'Activity', icon: ActivityIcon, badge: 1 },
        { id: 'artifacts', label: 'Artifacts', icon: FileIcon, badge: 86 },
      ]}
      face="activity"
      railShown
      homeShown={false}
      onHome={noop}
      onStack={noop}
      onFace={noop}
    />,
  );

  it('has one button per stack with its profile and name, and a stack says it swaps', () => {
    expect(html).toContain('aria-label="rail redesign, running, 3 waiting for you, 2 windows stacked. Swap the stack"');
    expect(html).toContain('aria-label="release"');
    expect(html.match(/data-testid="desktop-bar-session:/g)).toHaveLength(2);
    expect(html).toContain('>PT</span>');
    expect(html).toContain('>RE</span>');
    expect(html).toContain('truncate text-sm font-medium">rail redesign</span>');
  });

  it('renders profile avatar images, profile initials, and unprofiled session initials', () => {
    const withImage = render(
      <ProfileAvatar
        profile={{ label: 'Ponytail', initials: 'PT', avatarUrl: 'https://example.test/pt.png' }}
        fallbackName="deploy"
        className="size-6"
      />,
    );
    expect(withImage).toContain('aria-label="Ponytail"');
    expect(withImage).toContain('>PT</span>');

    const withoutImage = render(
      <ProfileAvatar profile={{ label: 'Ada Lovelace', initials: '' }} fallbackName="deploy" className="size-6" />,
    );
    expect(withoutImage).toContain('aria-label="Ada Lovelace"');
    expect(withoutImage).toContain('>AL</span>');

    const unprofiledDeploy = render(<ProfileAvatar profile={undefined} fallbackName="deploy" className="size-6" />);
    expect(unprofiledDeploy).toContain('aria-label="deploy"');
    expect(unprofiledDeploy).toContain('>DE</span>');
    expect(unprofiledDeploy).not.toContain('<img');

    const unprofiledPo = render(<ProfileAvatar profile={undefined} fallbackName="Po" className="size-6" />);
    expect(unprofiledPo).toContain('aria-label="Po"');
    expect(unprofiledPo).toContain('>PO</span>');
    expect(unprofiledPo).not.toContain('<img');
  });

  it('draws an assistant session face as the shared circle with its mark, and an ordinary one as a circle', () => {
    const assistant = render(<ProfileAvatar profile={undefined} fallbackName="helper" className="size-6" assistant />);
    expect(assistant).toContain('data-shape="circle"');
    expect(assistant).toContain('aria-label="helper, assistant"');
    expect(assistant).toContain('data-testid="assistant-mark"');
    const coordinator = render(
      <ProfileAvatar profile={{ label: 'Lead', initials: 'LD' }} className="size-6" coordinator dormant />,
    );
    expect(coordinator).toContain('aria-label="Lead, coordinator assistant, dormant"');
    expect(coordinator).toContain('data-testid="agent-avatar-dormant"');
    const ordinary = render(<ProfileAvatar profile={undefined} fallbackName="deploy" className="size-6" />);
    expect(ordinary).not.toContain('assistant-mark');
    expect(ordinary).not.toContain('squircle');
  });

  it('shows a running ring and the waiting count only on the session that has them', () => {
    expect(html).toContain('data-testid="desktop-bar-running-session:a"');
    expect(html).not.toContain('desktop-bar-running-session:b');
    expect(html).toMatch(/data-testid="desktop-bar-waiting-session:a"[^>]*>3</);
    expect(html).not.toContain('desktop-bar-waiting-session:b');
  });

  it('labels the Po button, what waits and the rail tabs, and places the rail status spot', () => {
    expect(html).toContain('aria-label="Open the Po menu"');
    expect(html).toContain('aria-label="Show Home"');
    expect(html).toContain('2 waiting for you');
    expect(html).toContain('data-rail-status="desktop-action"');
    expect(html).toContain('aria-label="Hide Activity, 1 waiting for you"');
    expect(html).toContain('aria-label="Artifacts, 86 new"');
    expect(html).toContain('>86</span>');
  });

  it('puts the language switch at the bottom right, after the rail tabs and before the clock', () => {
    const language = html.indexOf('data-testid="desktop-language"');
    expect(language).toBeGreaterThan(html.indexOf('data-testid="desktop-face-artifacts"'));
    expect(language).toBeLessThan(html.indexOf('<time'));
    expect(html).toContain('aria-label="Language: English"');
  });

  it('translates the visible waiting count and output accessibility in the selected language', () => {
    const previous = currentLocale();
    const remove = registerLocaleCatalog('zh-CN', {
      'templateDesktop.bar.waitingForYou': '{count} 项等待你处理',
      'webDashboard.quiet.outputs.carousel': '轮播图',
    });
    try {
      setLocale('zh-CN');
      const waiting = render(
        <DesktopBar
          menuOpen={false}
          menuTrigger={(button) => button}
          stacks={[]}
          waiting={2}
          faces={[]}
          face="activity"
          railShown={false}
          homeShown={false}
          onHome={noop}
          onStack={noop}
          onFace={noop}
        />,
      );
      expect(waiting).toContain('2 项等待你处理');
      expect(waiting).not.toContain('waiting for you');
      const outputs = () =>
        render(<ResponseOutputs items={[{ id: 'first', title: 'First', content: <p>Output</p> }]} />);
      expect(outputs()).toContain('aria-roledescription="轮播图"');
      setLocale('en');
      expect(outputs()).toContain('aria-roledescription="carousel"');
    } finally {
      setLocale(previous);
      remove();
    }
  });

  it('counts what waits on the person on Activity in rose, and what is new elsewhere in jade', () => {
    expect(html).toMatch(/data-testid="desktop-face-badge-activity"[^>]*bg-po-magenta[^>]*>1</);
    expect(html).toMatch(/data-testid="desktop-face-badge-artifacts"[^>]*bg-po-green[^>]*>86</);
  });

  it('counts off-bar sessions on the Po button: waiting in rose on top, running in jade below', () => {
    expect(html).not.toContain('desktop-po-waiting');
    expect(html).not.toContain('desktop-po-running');
    const counted = render(
      <DesktopBar
        menuOpen={false}
        menuTrigger={(button) => button}
        stacks={[]}
        waiting={0}
        menuWaiting={2}
        menuRunning={12}
        faces={[]}
        face="activity"
        railShown={false}
        homeShown={false}
        onHome={noop}
        onStack={noop}
        onFace={noop}
      />,
    );
    expect(counted).toContain('aria-label="Open the Po menu, 2 waiting for you, 12 running"');
    expect(counted).toMatch(/data-testid="desktop-po-waiting"[^>]*bg-po-magenta[^>]*>2</);
    expect(counted).toMatch(/data-testid="desktop-po-running"[^>]*bg-po-green[^>]*>9\+</);
  });
});

describe('DesktopMenu', () => {
  const { rail } = templateRailStub();

  it('lists every session by workspace with its actions button, marks waiting ones, and tags the rail region', () => {
    const sessions = rail.workspaces.flatMap((workspace) => workspace.sessions);
    const html = render(<DesktopMenu rail={rail} onHome={noop} onClose={noop} />);
    for (const session of sessions) {
      expect(html).toContain(`data-testid="desktop-menu-session-${session.id}"`);
      expect(html).toContain(`data-testid="desktop-menu-session-actions-${session.id}"`);
    }
    expect(html).toContain('data-po-region="rail"');
    expect(html).not.toContain('>Open</span>');
    for (const workspace of rail.workspaces) {
      if (workspace.kind === 'session' || workspace.legacy || workspace.sessions.length === 0) continue;
      expect(html).toContain(`data-testid="desktop-workspace-actions-${workspace.id}"`);
    }
    // A workspace without sessions folds into the closed Other workspaces group, as in Advanced.
    expect(html).toContain('aria-label="Other workspaces, 1 without sessions"');
    expect(html).not.toContain('desktop-workspace-actions-notes');
    expect(html).not.toContain('No sessions yet');
    if (sessions.some((session) => session.awaitingInput)) expect(html).toContain('Waiting for you');
    expect(html).toContain('aria-label="Settings"');
  });

  it('heads the list as Sessions with the view and create menus', () => {
    const html = render(<DesktopMenu rail={rail} onHome={noop} onClose={noop} />);
    expect(html).toContain('>Sessions</h2>');
    expect(html).toContain('aria-label="View: Workspaces"');
    expect(html).toContain('data-testid="session-create-menu"');
  });

  it('orders the Sessions view by what needs the person, then latest change', () => {
    const [base] = rail.workspaces.flatMap((workspace) => workspace.sessions);
    const at = (id: string, lastActivityAt: number | undefined, awaitingInput = false) => ({
      session: { ...base!, id, lastActivityAt, awaitingInput, waitingCount: 0 },
    });
    const sections = sessionTimeline([at('old', 1), at('none', undefined), at('new', 3), at('ask', 2, true)]);
    expect(sections.map((section) => [section.key, section.data.map((item) => item.session.id)])).toEqual([
      ['needs', ['ask']],
      ['recent', ['new', 'old', 'none']],
    ]);
  });

  it('offers the one next step when there are no workspaces', () => {
    const html = render(<DesktopMenu rail={{ ...rail, workspaces: [] }} onHome={noop} onClose={noop} />);
    expect(html).toContain('Nothing here yet');
    expect(html).toContain('Add workspace');
    expect(html).toContain('data-slot="empty-state"');
    expect(html).toContain('Start a session without a folder');
  });
});

it('greets an empty desktop with one card that adds the first workspace', async () => {
  resetDashboardState();
  try {
    // SSR renders nothing until the router has resolved its first match.
    const root = createRootRoute({ component: Outlet });
    const router = createRouter({
      routeTree: root.addChildren([
        createRoute({ getParentRoute: () => root, path: '/', component: DesktopDashboard }),
      ]),
      history: createMemoryHistory({ initialEntries: ['/'] }),
    });
    await router.load();
    const html = render(<RouterProvider router={router} />);
    expect(html).toContain('data-slot="empty-state"');
    expect(html).toContain('No workspaces yet');
    expect(html).toContain('Add workspace');
    expect(html).not.toContain('data-testid="desktop-home-panel"');
    // First run keeps the desktop to that card: no right column, no rail tabs in the bar.
    expect(html).not.toContain('aria-label="Activity"');
    expect(html).not.toContain('data-testid="desktop-face-');
    expect(html).not.toContain('data-testid="desktop-rail-toggle"');
  } finally {
    resetDashboardState();
  }
});
it('opens the existing rename dialog for the requested window session', () => {
  resetDashboardState();
  try {
    openSessionRenameDialog('other-session', 'Seo');
    expect(dashboardStateFor<unknown>('desktop/menu-dialog', null).state).toEqual({
      mode: 'rename',
      sessionId: 'other-session',
      name: 'Seo',
    });
  } finally {
    resetDashboardState();
  }
});
describe('DesktopWindow', () => {
  const props = {
    title: 'rail redesign',
    rect: [0, 0, 50, 100] as const,
    layer: 0,
    minimized: false,
    maximized: false,
    stacked: 'alone' as const,
    narrow: false,
    desktop: { width: 1200, height: 800 },
    onFocus: noop,
    onClose: noop,
    onMinimize: noop,
    onToggleMaximize: noop,
    onPlace: noop,
    onResetPlace: noop,
    onSnapPreview: noop,
  };

  it('labels every control and opens its menu from the title', () => {
    const html = render(
      <DesktopWindow {...props} focused headerRegion="header">
        <p>Body</p>
      </DesktopWindow>,
    );
    for (const label of ['rail redesign window menu', 'Minimise', 'Maximise', 'Close']) {
      expect(html).toContain(`aria-label="${label}"`);
    }
    expect(html).toContain('data-po-region="header"');
    expect(html).toContain('left:0%;top:0%;width:50%;height:100%');
  });

  it('excludes portalled menu controls from title dragging and double-click maximise', () => {
    const source = readFileSync('src/extensions/(frontend)/template/_components/DesktopWindow.tsx', 'utf8');
    expect(source).toMatch(/<DropdownMenuContent\s+data-window-control/);
    expect(source.match(/closest\('button, \[data-window-control\]'\)/g)).toHaveLength(2);
  });
  it('fills the screen and drops maximise on a phone; hides when minimised', () => {
    const html = render(
      <DesktopWindow {...props} focused={false} narrow minimized>
        <p>Body</p>
      </DesktopWindow>,
    );
    expect(html).toContain('width:100%;height:100%');
    expect(html).not.toContain('aria-label="Maximise"');
    expect(html).toContain('invisible');
  });
});

it('forwards host inventories from the dashboard into the settings menu', () => {
  const dashboard = readFileSync('src/extensions/(frontend)/template/_components/DesktopDashboard.tsx', 'utf8');
  const settings = readFileSync('src/extensions/(frontend)/template/_components/DesktopSettings.tsx', 'utf8');
  expect(dashboard).toMatch(/<DesktopSettings\s+homeHosts=\{homeHosts\}/);
  expect(settings).toMatch(/<SettingsMenu\s+hosts=\{homeHosts\}/);
});

it('forwards the Cloud origin to every settings renderer, in all three templates', () => {
  // Each template renders the same settings pages; one that drops the flag shows machine-local copy on Cloud.
  // The pages themselves come from the shared SettingsSectionBody, so one forward covers them all.
  for (const file of [
    'src/extensions/(frontend)/template/_components/DesktopSettings.tsx',
    '../po-template-elegant/src/extensions/(frontend)/template/_components/ElegantSettings.tsx',
    '../po-template-advanced/src/extensions/(frontend)/template/_components/AdvancedSettings.tsx',
  ]) {
    const settings = readFileSync(file, 'utf8');
    for (const renderer of ['RepositoryWorkspace', 'SettingsSectionBody'])
      expect(settings, `${file} ${renderer}`).toMatch(
        new RegExp(`<${renderer}\\b[^>]*isSignedInWorkerOrigin=\\{isSignedInWorkerOrigin\\}`),
      );
  }
});

it('redirects moved repository settings bookmarks to workspace scope in every template while preserving host scope', () => {
  for (const file of [
    'src/extensions/(frontend)/template/_components/DesktopSettings.tsx',
    '../po-template-elegant/src/extensions/(frontend)/template/_components/ElegantSettings.tsx',
    '../po-template-advanced/src/extensions/(frontend)/template/_components/AdvancedSettings.tsx',
    '../po-template-3d/src/extensions/(frontend)/template/_components/StudioSettings.tsx',
  ]) {
    const settings = readFileSync(file, 'utf8');
    expect(settings, file).toMatch(
      /movedSettingsLayer\(section\)[\s\S]*?to: '\/plugins\/\$pluginId'[\s\S]*?workspace: workspaceId,[\s\S]*?workspace === 'repository' \? \{ scope: 'workspace' as const \} : \{\}/,
    );
  }
});

it('renders session group chips on DesktopMenu rows when non-empty and omits them when empty', () => {
  const base = templateRailStub().rail;
  const baseSession = base.workspaces[0]!.sessions[0]!;
  const rail = {
    ...base,
    workspaces: [
      {
        ...base.workspaces[0]!,
        sessions: [
          { ...baseSession, id: 'grouped', name: 'Grouped', groups: ['ops', 'qa'], canInteract: false },
          { ...baseSession, id: 'plain', name: 'Plain', groups: [], canInteract: true },
        ],
      },
    ],
  };
  const html = render(<DesktopMenu rail={rail} onHome={noop} onClose={noop} />);
  const groupedIdx = html.indexOf('data-testid="desktop-menu-session-grouped"');
  const plainIdx = html.indexOf('data-testid="desktop-menu-session-plain"');
  expect(groupedIdx).toBeGreaterThan(-1);
  expect(plainIdx).toBeGreaterThan(groupedIdx);
  expect(html.slice(groupedIdx, plainIdx)).toContain('data-testid="session-groups"');
  expect(html.slice(groupedIdx, plainIdx)).toContain('ops');
  expect(html.slice(plainIdx)).not.toContain('data-testid="session-groups"');
});

it('gates DesktopWindow Groups menu per-window on canInteract and renders when onGroups is provided', () => {
  const baseProps = {
    rect: [10, 10, 50, 60] as [number, number, number, number],
    layer: 1,
    focused: false,
    maximized: false,
    minimized: false,
    stacked: 'alone' as const,
    narrow: false,
    desktop: { width: 1280, height: 800 },
    onFocus: noop,
    onClose: noop,
    onMinimize: noop,
    onToggleMaximize: noop,
    onPlace: noop,
    onResetPlace: noop,
    onSnapPreview: noop,
  };
  const withGroups = render(
    <DesktopWindow {...baseProps} title="Background Session" onGroups={noop}>
      <p>Body</p>
    </DesktopWindow>,
  );
  expect(withGroups).toContain('aria-label="Background Session window menu"');

  const readOnly = render(
    <DesktopWindow {...baseProps} title="Read-only Session">
      <p>Body</p>
    </DesktopWindow>,
  );
  expect(readOnly).toContain('aria-label="Read-only Session window menu"');

  const windowSource = readFileSync('src/extensions/(frontend)/template/_components/DesktopWindow.tsx', 'utf8');
  expect(windowSource).toMatch(/onGroups === undefined \? null : \(/);
  const dashboard = readFileSync('src/extensions/(frontend)/template/_components/DesktopDashboard.tsx', 'utf8');
  expect(dashboard).toMatch(
    /canEditGroups\s*=\s*renameId !== undefined && sessionsById\[renameId\]\?\.canInteract === true/,
  );
  expect(dashboard).toMatch(/onGroups=\{canEditGroups \? \(\) => openSessionGroups\(renameId\) : undefined\}/);
});

describe('Desktop Home attention badges', () => {
  const bar = (homeAttentionCount?: number, homeShown = false) =>
    render(
      <DesktopBar
        menuOpen={false}
        menuTrigger={(button) => button}
        stacks={[]}
        waiting={0}
        faces={[]}
        face="activity"
        railShown={false}
        homeShown={homeShown}
        homeAttentionCount={homeAttentionCount}
        onHome={noop}
        onStack={noop}
        onFace={noop}
      />,
    );

  it('hides the Home bar badge at zero, displays rose count when nonzero, keeps it while Home is shown, and caps at 99+', () => {
    for (const emptyCount of [undefined, 0]) {
      const zeroHtml = bar(emptyCount, false);
      expect(zeroHtml).not.toContain('data-testid="desktop-home-attention"');
      expect(zeroHtml).toContain('aria-label="Show Home"');
    }

    const activeHtml = bar(4, false);
    expect(activeHtml).toMatch(/data-testid="desktop-home-attention"[^>]*bg-po-magenta[^>]*>4</);
    expect(activeHtml).toContain('aria-label="Show Home, 4 waiting for you"');

    const shownHtml = bar(4, true);
    expect(shownHtml).toMatch(/data-testid="desktop-home-attention"[^>]*bg-po-magenta[^>]*>4</);
    expect(shownHtml).toContain('aria-label="Back to your windows, 4 waiting for you"');

    const cappedHtml = bar(120, false);
    expect(cappedHtml).toMatch(/data-testid="desktop-home-attention"[^>]*>99\+</);
    expect(cappedHtml).toContain('aria-label="Show Home, 120 waiting for you"');
  });

  it('shows a rose NavTabBadge on desktop-menu-home only when homeAttentionCount is positive', () => {
    const base = templateRailStub().rail;
    const menuHome = (homeAttentionCount?: number) => {
      const html = render(<DesktopMenu rail={{ ...base, homeAttentionCount }} onHome={noop} onClose={noop} />);
      const start = html.indexOf('data-testid="desktop-menu-home"');
      const end = html.indexOf('</button>', start);
      return html.slice(start, end);
    };

    for (const emptyCount of [undefined, 0]) {
      const zeroHome = menuHome(emptyCount);
      expect(zeroHome).not.toContain('data-slot="nav-tab-badge"');
      expect(zeroHome).not.toContain('waiting for you');
    }

    const waitingHome = menuHome(5);
    expect(waitingHome).toContain('data-slot="nav-tab-badge"');
    expect(waitingHome).toContain('bg-po-magenta');
    expect(waitingHome).toContain('>5<');
    expect(waitingHome).toContain(', 5 waiting for you');
  });

  it('renders live home-attention counts from registered fills onto DesktopBar and forwards them to DesktopMenu', async () => {
    resetDashboardState();
    let count = 0;
    installWebPlugins([
      defineWebPlugin({
        id: 'attention-test',
        fills: [
          {
            slot: 'home-attention',
            id: 'attention-test',
            component: () => null,
            data: { subscribe: () => noop, getSnapshot: () => count },
          },
        ],
      }),
    ]);
    try {
      const root = createRootRoute({ component: Outlet });
      const router = createRouter({
        routeTree: root.addChildren([
          createRoute({ getParentRoute: () => root, path: '/', component: DesktopDashboard }),
        ]),
        history: createMemoryHistory({ initialEntries: ['/'] }),
      });
      await router.load();

      const zeroHtml = render(<RouterProvider router={router} />);
      expect(zeroHtml).not.toContain('data-testid="desktop-home-attention"');

      count = 4;
      const waitingHtml = render(<RouterProvider router={router} />);
      expect(waitingHtml).toContain('data-testid="desktop-home-attention"');
      expect(waitingHtml).toContain('>4<');
      expect(waitingHtml).toContain('4 waiting for you');

      const dashboard = readFileSync('src/extensions/(frontend)/template/_components/DesktopDashboard.tsx', 'utf8');
      expect(dashboard).toMatch(/rail=\{\{\s*\.\.\.rail,\s*homeAttentionCount\s*\}\}/);
    } finally {
      resetWebPlugins();
      resetDashboardState();
    }
  });
});
