import { DropdownMenuItem, TooltipProvider } from '@agimon-ai/po-web-components';
import { dashboardStateFor, railSummaries, type WorkspaceAdmissionDraft } from '@agimon-ai/po-web-dashboard';
// @vitest-environment jsdom
import { railSession, templateRailStub } from '@agimon-ai/po-web-dashboard/testing';
import { resetDashboardState } from '@agimon-ai/po-web-dashboard/testing';
import { act, Children, isValidElement, type ReactElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

import {
  AdvancedAddWorkspaceDialog,
  AdvancedAddWorkspaceDialogView,
} from '../../src/extensions/(frontend)/template/_components/AdvancedAddWorkspaceDialog';
import { AdvancedLayout } from '../../src/extensions/(frontend)/template/_components/AdvancedLayout';
import { AdvancedSessionList } from '../../src/extensions/(frontend)/template/_components/AdvancedRail';
import { AdvancedWorkspaceGroup } from '../../src/extensions/(frontend)/template/_components/AdvancedWorkspaceGroup';
import type { LayoutProps } from '../../src/extensions/(frontend)/template/_types/layout';

function props(rail: LayoutProps['rail']): LayoutProps {
  return {
    view: 'conversation',
    navigationOpen: false,
    desktopActivityOpen: false,
    mobileActivityOpen: false,
    onNavigationOpenChange: () => {},
    onDesktopActivityOpenChange: () => {},
    onMobileActivityOpenChange: () => {},
    rail,
    slots: {
      header: () => <header>Header</header>,
      notices: null,
      content: <article>Conversation</article>,
      composer: null,
      controls: null,
      activity: null,
    },
  };
}

function render(rail: LayoutProps['rail']): string {
  return renderToStaticMarkup(
    <TooltipProvider>
      <AdvancedLayout {...props(rail)} />
    </TooltipProvider>,
  );
}

/** The markup of one card, so an assertion cannot pass on a sibling's output. */
function card(markup: string, id: string): string {
  const start = markup.indexOf(`data-testid="session-card-${id}"`);
  expect(start).toBeGreaterThan(-1);
  const next = markup.indexOf('data-testid="session-card-', start + 1);
  return markup.slice(start, next === -1 ? undefined : next);
}

function rootChildren(rail: LayoutProps['rail']): ReactElement[] {
  const tree = AdvancedLayout(props(rail)) as ReactElement<{ children: ReactNode }>;
  return Children.toArray(tree.props.children).filter(isValidElement);
}

function actionNodes(
  node: ReactNode,
): ReactElement<{ children?: ReactNode; 'data-testid'?: string; onSelect?: () => void; onClick?: () => void }>[] {
  return Children.toArray(node).flatMap((child) => {
    if (
      !isValidElement<{ children?: ReactNode; 'data-testid'?: string; onSelect?: () => void; onClick?: () => void }>(
        child,
      )
    )
      return [];
    return [child, ...actionNodes(child.props.children)];
  });
}

function sessionListNodes(rail: LayoutProps['rail']) {
  let nodes: ReturnType<typeof actionNodes> = [];
  function Capture() {
    nodes = actionNodes(AdvancedSessionList({ rail }));
    return null;
  }
  renderToStaticMarkup(<Capture />);
  return nodes;
}

it('groups only known mixed audiences in Advanced', () => {
  const { rail } = templateRailStub();
  const original = railSummaries.state;
  const sessions = [railSession({ id: 'shared' }), railSession({ id: 'mine' })];
  const render = () =>
    renderToStaticMarkup(
      <TooltipProvider>
        <AdvancedWorkspaceGroup workspace={{ ...rail.workspaces[0]!, sessions }} actions={rail.actions} />
      </TooltipProvider>,
    );
  const summary = { hostMode: 'team' as const, activeActorIds: [], presentActorIds: [], attention: [] };
  try {
    for (const grantActorIds of [undefined, [], ['reader']]) {
      railSummaries.setState(
        () =>
          new Map([
            ['mine', { ...summary, grantActorIds: [] }],
            ['shared', { ...summary, grantActorIds }],
          ]),
      );
      const html = render();
      if (grantActorIds?.length) expect(html).toMatch(/Personal.*session-card-mine.*Shared.*session-card-shared/);
      else expect(html).not.toMatch(/Personal|Shared/);
    }
  } finally {
    railSummaries.setState(() => original);
  }
});
function workspaceNodes(
  workspace: LayoutProps['rail']['workspaces'][number],
  actions: LayoutProps['rail']['actions'],
  readOnly = false,
) {
  let nodes: ReturnType<typeof actionNodes> = [];
  function Capture() {
    nodes = actionNodes(AdvancedWorkspaceGroup({ workspace, actions, readOnly }));
    return null;
  }
  renderToStaticMarkup(<Capture />);
  return nodes;
}

describe('Advanced rail', () => {
  it('offers Add assistant on editable workspaces whatever the coordinator hint, and forwards ownership', async () => {
    const addCoordinator = vi.fn(async () => undefined);
    const fixture = templateRailStub({ actions: { addCoordinator } });
    const workspace: LayoutProps['rail']['workspaces'][number] = {
      ...fixture.rail.workspaces[0]!,
      id: '11111111-1111-1111-1111-111111111111/workspace',
      canAddCoordinator: true,
      sessions: [],
    };
    const addItem = (scope = workspace, readOnly = false) =>
      workspaceNodes(scope, fixture.rail.actions, readOnly).find(
        (node) => node.props['data-testid'] === `workspace-add-coordinator-${scope.id}`,
      );
    addItem()!.props.onSelect!();
    await Promise.resolve();
    expect(addCoordinator).toHaveBeenLastCalledWith(workspace.id);
    expect(addItem({ ...workspace, canAddCoordinator: false })).toBeDefined();
    expect(addItem({ ...workspace, canAddCoordinator: undefined })).toBeDefined();
    expect(addItem(workspace, true)).toBeUndefined();
  });
  it('creates a local Home assistant whether or not Home already has a coordinator', () => {
    const addCoordinator = vi.fn(async () => undefined);
    const fixture = templateRailStub({ actions: { addCoordinator } });
    const rail = { ...fixture.rail, coordinatorHosts: [{ label: 'This computer', coordinated: false }] };
    expect(sessionListNodes(fixture.rail).some((node) => node.props['data-testid'] === 'coordinator-create')).toBe(
      false,
    );
    const item = sessionListNodes(rail).find((node) => node.props['data-testid'] === 'coordinator-create');
    expect(item).toBeDefined();
    item!.props.onSelect!();
    expect(addCoordinator).toHaveBeenCalledExactlyOnceWith(undefined, undefined);
    const workspace = fixture.rail.workspaces[0]!;
    const coordinated = {
      ...rail,
      coordinatorHosts: [{ label: 'This computer', coordinated: true }],
      workspaces: [
        { ...workspace, kind: 'session' as const, sessions: [railSession({ id: 'home-guide', coordinator: true })] },
      ],
    };
    expect(sessionListNodes(coordinated).some((node) => node.props['data-testid'] === 'coordinator-create')).toBe(true);
  });
  it('offers home creation per computer and forwards the explicitly chosen Cloud host', () => {
    const hostId = '11111111-1111-1111-1111-111111111111';
    const addCoordinator = vi.fn(async () => undefined);
    const { rail } = templateRailStub({ actions: { addCoordinator } });
    const nodes = sessionListNodes({
      ...rail,
      coordinatorHosts: [
        { label: 'This computer', coordinated: true },
        { hostId, label: 'Po Cloud', coordinated: false },
      ],
    });
    expect(nodes.some((node) => node.props['data-testid'] === 'coordinator-create')).toBe(true);
    const item = nodes.find((node) => node.props['data-testid'] === `coordinator-create-${hostId}`)!;
    expect(item.props.children).toBe('Create assistant on Po Cloud');
    item.props.onSelect!();
    expect(addCoordinator).toHaveBeenCalledExactlyOnceWith(undefined, hostId);
  });

  it('reveals a delayed active row once, without taking focus or repeating after updates and remounts', async () => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    resetDashboardState();
    const scrollIntoView = vi.fn();
    const previousScroll = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = scrollIntoView;
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    const fixture = templateRailStub();
    const show = (rail: LayoutProps['rail']) =>
      act(async () => {
        root.render(
          <TooltipProvider>
            <AdvancedSessionList rail={rail} />
          </TooltipProvider>,
        );
      });
    try {
      await show({ ...fixture.rail, workspaces: [] });
      expect(scrollIntoView).not.toHaveBeenCalled();
      await show({
        ...fixture.rail,
        workspaces: fixture.rail.workspaces.map((workspace) => ({
          ...workspace,
          sessions: workspace.sessions.map((session) => ({ ...session, active: false })),
        })),
      });
      expect(scrollIntoView).not.toHaveBeenCalled();
      const focus = document.activeElement;
      await show(fixture.rail);
      expect(scrollIntoView).toHaveBeenCalledExactlyOnceWith({
        block: 'center',
        inline: 'nearest',
        behavior: 'instant',
      });
      expect(scrollIntoView.mock.instances[0]).toBe(container.querySelector('[data-active="true"]'));
      expect(document.activeElement).toBe(focus);
      await show({ ...fixture.rail, workspaces: [...fixture.rail.workspaces] });
      await act(async () => root.render(null));
      await show(fixture.rail);
      expect(scrollIntoView).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => root.unmount());
      container.remove();
      HTMLElement.prototype.scrollIntoView = previousScroll;
      resetDashboardState();
    }
  });
  it('renders workspaces with flat headings, avatars, and branches in place of the cwd', () => {
    const markup = render(templateRailStub().rail);

    expect(markup).toContain('aria-label="Po"');
    expect(markup).toContain('src="/favicon.svg"');
    expect(markup).not.toContain('aria-label="PO"');
    expect(markup).not.toContain('♟');
    expect(markup).toContain('data-testid="workspace-group-po"');
    // A workspace without sessions folds into the closed Other workspaces group.
    expect(markup).not.toContain('data-testid="workspace-group-notes"');
    expect(markup).toContain('aria-label="Other workspaces, 1 without sessions"');
    expect(markup).not.toContain('No sessions yet');
    expect(markup).toContain('data-testid="workspace-new-session-po"');
    expect(markup).not.toMatch(/workspace-group-po[^>]*>\s*<div class="[^"]*border border-po-border/u);

    const active = card(markup, 'rail');
    expect(active).toContain('data-active="true"');
    expect(active).toContain('data-testid="session-open-rail"');
    expect(active).toContain('data-testid="session-avatar"');
    // The avatar trails the detail lines, so the text edge matches cards without one.
    expect(active.indexOf('data-testid="session-avatar"')).toBeGreaterThan(
      active.indexOf('data-testid="session-branch"'),
    );
    expect(active).toMatch(/main<\/span><span[^>]*>modified/u);
    expect(active).toContain('press 1 to focus');
    expect(active).not.toContain('/Users/dev/workspace/po');

    const child = card(markup, 'rail-worktree');
    expect(child).toContain('data-nested="true"');
    expect(child).toContain('feature/rail');
    expect(child).not.toContain('modified');
    expect(child).toContain('RE');
    expect(markup).toContain('data-testid="pending-session-setup"');

    const workflow = card(markup, 'rail-workflow');
    expect(workflow).toContain('data-nested="true"');
    expect(workflow).toContain('workflow · build › edit token.ts · 4m');
    expect(card(markup, 'rail-workflow-failed')).toContain('data-testid="session-awaiting-input"');
  });

  it('places the rail status spots, the settings control, and an empty-rail add button', () => {
    const off = render(templateRailStub({ workspaces: [] }).rail);
    expect(off).not.toContain('data-testid="add-workspace-open"');
    expect(off).toContain('data-testid="session-create-menu"');
    expect(off).toContain('aria-haspopup="menu"');
    expect(off).toContain('Start a session to work with Po. No workspace needed.');
    expect(off).toContain('data-testid="rail-empty-new-session"');
    expect(off).toContain('data-testid="settings-open"');
    expect(off).toContain('data-rail-status="advanced-action"');
    // The language switch sits right after remote access in the header, before the phone close button.
    const header = off.slice(
      off.indexOf('data-po-session-rail-header'),
      off.indexOf('data-testid="mobile-sessions-close"'),
    );
    expect(header.indexOf('data-testid="rail-language"')).toBeGreaterThan(
      header.indexOf('data-rail-status="advanced-action"'),
    );
    expect(header).toContain('aria-label="Language: English"');
    expect(off).toContain('data-rail-status="advanced-banner"');
  });

  it('offers the Po Cloud entry only when Po Desktop exposes its cloud bridge', () => {
    expect(render(templateRailStub().rail)).not.toContain('data-testid="cloud-open"');
    document.documentElement.dataset.poPlatform = 'desktop';
    document.documentElement.dataset.poCloud = 'true';
    try {
      expect(render(templateRailStub().rail)).toContain('data-testid="cloud-open"');
    } finally {
      delete document.documentElement.dataset.poPlatform;
      delete document.documentElement.dataset.poCloud;
    }
  });

  it('hides Po Cloud on a self-hosted Worker shell, which answers the rail hub routes', () => {
    const managed = [
      'data-testid="settings-open"',
      'data-testid="session-create-menu"',
      'data-testid="workspace-new-session-',
      'data-testid="workspace-menu-',
      'data-testid="session-menu-',
    ];
    const local = render(templateRailStub().rail);
    for (const entry of managed) expect(local, entry).toContain(entry);
    document.documentElement.dataset.poPlatform = 'self-host';
    document.documentElement.dataset.poCloud = 'true';
    try {
      const selfHosted = render(templateRailStub().rail);
      for (const entry of managed) expect(selfHosted, entry).toContain(entry);
      expect(selfHosted).not.toContain('data-testid="cloud-open"');
    } finally {
      delete document.documentElement.dataset.poPlatform;
      delete document.documentElement.dataset.poCloud;
    }
  });

  it('leads with a Home row that is marked only while Home is shown', () => {
    const away = render(templateRailStub().rail);
    expect(away).toContain('data-testid="home-open"');
    expect(away).not.toMatch(/data-testid="home-open" aria-current="page"/u);
    expect(away.indexOf('data-testid="home-open"')).toBeLessThan(away.indexOf('>Sessions</h2>'));
    expect(render(templateRailStub({ homeActive: true }).rail)).toMatch(/data-testid="home-open" aria-current="page"/u);
  });
  it('shows awaiting input and a restart error on the card', () => {
    const markup = render(
      templateRailStub({
        workspaces: [
          {
            id: 'one',
            name: 'one',
            root: '/one',
            available: true,
            legacy: false,
            sessions: [
              railSession({ id: 'a', awaitingInput: true, status: 'waiting for your input', error: 'no hub' }),
            ],
          },
        ],
      }).rail,
    );
    expect(card(markup, 'a')).toContain('data-testid="session-awaiting-input"');
    expect(card(markup, 'a')).toContain('data-testid="session-error"');
  });

  it('offers creation only through the title menu and hides unsupported session creation on old hosts', () => {
    const fixture = templateRailStub();
    const nodes = sessionListNodes(fixture.rail);
    const trigger = nodes.find((node) => node.props['data-testid'] === 'session-create-menu')!;
    expect(trigger.props.onClick).toBeUndefined();
    expect(fixture.actions).toEqual([]);
    const items = nodes.filter(
      (node) => node.type === DropdownMenuItem && !node.props['data-testid']?.startsWith('session-view-'),
    );
    expect(items.map((item) => item.props.children)).toEqual(['Create workspace', 'Create session']);
    items.forEach((item) => item.props.onSelect!());
    expect(fixture.actions).toEqual([
      { action: 'openAddWorkspace', args: [] },
      { action: 'createGeneralSession', args: [] },
    ]);

    const legacy = templateRailStub({ actions: { createGeneralSession: undefined } });
    const fallback = sessionListNodes(legacy.rail).filter(
      (node) => node.type === DropdownMenuItem && !node.props['data-testid']?.startsWith('session-view-'),
    );
    expect(fallback.map((item) => item.props.children)).toEqual(['Create workspace']);
    fallback[0]!.props.onSelect!();
    expect(legacy.actions).toEqual([{ action: 'openAddWorkspace', args: [] }]);
  });

  it('renders internal sessions without workspace chrome, including an unavailable backing workspace', () => {
    const source = templateRailStub().rail.workspaces[0]!;
    const internal = {
      ...source,
      id: 'internal',
      kind: 'session' as const,
      name: 'Internal workspace',
      root: '/private/backing-root',
      available: false,
      sessions: [railSession({ id: 'general', name: 'Weekend plans' })],
    };
    const markup = render(templateRailStub({ workspaces: [internal, { ...source, sessions: [] }] }).rail);
    expect(markup).toContain('data-testid="session-group-internal"');
    expect(markup).toContain('Weekend plans');
    expect(markup).not.toContain('/private/backing-root');
    expect(markup).not.toContain('Internal workspace');
    expect(markup).not.toContain('Workspace unavailable');
    expect(markup).not.toContain('workspace-new-session-internal');
    expect(markup).not.toContain('workspace-menu-internal');
    expect(markup).not.toContain('workspace-delete-dialog-internal');
    expect(markup).toContain('aria-label="Other workspaces, 1 without sessions"');

    const empty = render(templateRailStub({ workspaces: [{ ...internal, sessions: [] }] }).rail);
    expect(empty).not.toContain('session-group-internal');
    expect(empty).toContain('Start a session to work with Po. No workspace needed.');
    expect(empty).toContain('data-testid="session-create-menu"');
  });

  it('keeps the empty card while only idle workspaces exist, and its New session starts a general session', async () => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    resetDashboardState();
    const fixture = templateRailStub();
    const idleOnly = { ...fixture.rail, workspaces: [{ ...fixture.rail.workspaces[0]!, sessions: [] }] };
    const markup = render(idleOnly);
    expect(markup).toContain('aria-label="Other workspaces, 1 without sessions"');
    expect(markup).toContain('data-testid="rail-empty"');
    expect(markup).toContain('Start a session to work with Po. No workspace needed.');
    const guidance = render({ ...idleOnly, actions: { ...idleOnly.actions, createGeneralSession: undefined } });
    expect(guidance).toContain('data-testid="rail-empty"');
    expect(guidance).not.toContain('data-testid="rail-empty-new-session"');
    expect(render(fixture.rail)).not.toContain('data-testid="rail-empty"');

    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <TooltipProvider>
            <AdvancedSessionList rail={idleOnly} />
          </TooltipProvider>,
        ),
      );
      await act(async () =>
        container.querySelector<HTMLButtonElement>('[data-testid="rail-empty-new-session"]')!.click(),
      );
      expect(fixture.actions).toEqual([{ action: 'createGeneralSession', args: [] }]);
    } finally {
      await act(async () => root.unmount());
      container.remove();
      resetDashboardState();
    }
  });

  it('opens the folded workspaces and the Sessions view from the choices the browser kept', () => {
    resetDashboardState();
    localStorage.setItem('po.other-workspaces-open', 'true');
    try {
      const fixture = templateRailStub();
      const [po, notes] = fixture.rail.workspaces;
      const rail = {
        ...fixture.rail,
        workspaces: [
          {
            ...po!,
            sessions: [
              railSession({ id: 'old', name: 'Old', lastActivityAt: 1 }),
              railSession({ id: 'new', name: 'New', lastActivityAt: 3 }),
              railSession({ id: 'ask', name: 'Ask', awaitingInput: true, lastActivityAt: 2 }),
            ],
          },
          notes!,
        ],
      };
      const grouped = render(rail);
      // The compact row keeps its create and menu controls but drops the path.
      expect(grouped).toContain(`data-testid="workspace-new-session-${notes!.id}"`);
      expect(grouped).toContain(`data-testid="workspace-menu-${notes!.id}"`);
      expect(grouped).not.toContain(`>${notes!.root}</p>`);

      resetDashboardState();
      localStorage.setItem('po.session-view', 'sessions');
      const flat = render(rail);
      expect(flat).not.toContain('data-testid="workspace-group-');
      expect(flat).not.toContain('Other workspaces');
      expect(flat).toContain('aria-label="View: Sessions"');
      expect(flat.indexOf('Needs you')).toBeLessThan(flat.indexOf('Recent'));
      const order = ['ask', 'new', 'old'].map((id) => flat.indexOf(`data-testid="session-card-${id}"`));
      expect(order).toEqual([...order].sort((a, b) => a - b));
      expect(card(flat, 'new')).toContain(`data-testid="session-workspace"`);
      expect(card(flat, 'new')).toContain(po!.name);
    } finally {
      localStorage.clear();
      resetDashboardState();
    }
  });

  it('opens the add-workspace dialog at the layout root, outside the rail', () => {
    const open = rootChildren(templateRailStub({ addWorkspace: { suggestedPaths: [] } }).rail);
    expect(open.some((child) => child.type === AdvancedAddWorkspaceDialog)).toBe(true);
    const closed = rootChildren(templateRailStub().rail);
    expect(closed.some((child) => child.type === AdvancedAddWorkspaceDialog)).toBe(false);
  });
});

// Keep production controls and semantics while exposing portalled content to the node renderer.
vi.mock('@agimon-ai/po-web-components', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agimon-ai/po-web-components')>()),
  DialogContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

describe('workspace admission presentation', () => {
  const draft: WorkspaceAdmissionDraft = {
    name: '',
    nameEdited: false,
    path: '/root',
    instructions: 'Manual draft',
    pending: false,
    error: '',
    discovering: false,
    discoveryPath: '/root',
    checked: ['Build', 'Review', 'Plan'],
    results: [],
    discovery: {
      root: '/root',
      declarations: [
        { name: 'Build', instructions: 'Build things' },
        { name: 'Review', workspaceId: 'review' },
        { name: 'Plan' },
      ],
    },
  };
  function admission(state: WorkspaceAdmissionDraft): string {
    return renderToStaticMarkup(
      <TooltipProvider>
        <AdvancedAddWorkspaceDialogView
          suggestedPaths={[]}
          actions={templateRailStub().rail.actions}
          draft={state}
          updateDraft={() => {}}
        />
      </TooltipProvider>,
    );
  }
  it('orders folder before declarations, hides manual controls, and counts only selected new rows', () => {
    const markup = admission({ ...draft, checked: ['Build', 'Review'] });
    expect(markup.indexOf('add-workspace-root')).toBeLessThan(markup.indexOf('Workspaces'));
    expect(markup).not.toContain('add-workspace-name');
    expect(markup).not.toContain('add-workspace-instructions');
    expect(markup).toContain('Add 1 workspace');
    expect(markup.match(/<button[^>]*id="add-workspace-declaration-1"[^>]*>/u)?.[0]).toContain('disabled=""');
    expect(markup).toContain('Added');
  });
  it('keeps errors inline and failed rows checked', () => {
    const markup = admission({
      ...draft,
      results: [
        { name: 'Build', workspaceId: 'build' },
        { name: 'Plan', error: 'Retry this item' },
      ],
    });
    expect(markup).toContain('Retry this item');
    expect(markup.match(/<button[^>]*id="add-workspace-declaration-2"[^>]*>/u)?.[0]).toContain('aria-checked="true"');
    expect(markup).toContain('Add 1 workspace');
  });
  it('supports manual unsupported servers and blocks submission during discovery or errors', () => {
    const manual = admission({ ...draft, discovery: { unsupported: true } });
    expect(manual.indexOf('add-workspace-root')).toBeLessThan(manual.indexOf('add-workspace-name'));
    expect(manual).toContain('Manual draft');
    for (const state of [
      { ...draft, discovery: undefined, discovering: true },
      { ...draft, discovery: { error: 'bad config' } },
    ]) {
      const markup = admission(state);
      expect(markup.match(/<button[^>]*data-testid="add-workspace-confirm"[^>]*>/u)?.[0]).toContain('disabled=""');
      expect(markup).not.toContain('add-workspace-name');
    }
  });
});

describe('Advanced rail pinned sessions', () => {
  it('moves pinned sessions into the top Pinned section using AdvancedSessionCard without duplicating them below', () => {
    const pinned = railSession({ id: 'pinned-1', name: 'Deploy', pinned: true, pinEligible: true });
    const plain = railSession({ id: 'plain-1', name: 'Scratch', pinned: false, pinEligible: true });
    const stub = templateRailStub({
      workspaces: [{ ...templateRailStub().rail.workspaces[0]!, name: 'Alpha', sessions: [pinned, plain] }],
    });
    const html = render({
      ...stub.rail,
      pinnedSessions: [{ session: pinned, workspaceName: 'Alpha' }],
    });
    expect(html).toContain('data-testid="pinned-sessions-section"');
    expect(html.indexOf('data-testid="pinned-sessions-section"')).toBeLessThan(
      html.indexOf('data-testid="session-card-pinned-1"'),
    );
    expect(html.indexOf('data-testid="session-card-pinned-1"')).toBeLessThan(
      html.indexOf('data-testid="session-card-plain-1"'),
    );
    expect(html.match(/data-testid="session-card-pinned-1"/g)).toHaveLength(1);

    const emptyHtml = render({ ...stub.rail, pinnedSessions: [] });
    expect(emptyHtml).not.toContain('data-testid="pinned-sessions-section"');
  });

  it('keeps folded workflow descendants owned by a pinned coordinator without stranding them below', () => {
    resetDashboardState();
    const coord = railSession({
      id: 'coord-1',
      name: 'Alpha Coordinator',
      coordinator: true,
      coordinatorEligible: true,
      pinned: true,
      pinEligible: true,
    });
    const directStep = railSession({
      id: 'step-direct',
      name: 'build step',
      nested: true,
      parentId: 'coord-1',
      provenance: 'workflow',
      running: true,
    });
    const stepGrandchild = railSession({
      id: 'step-grandchild',
      name: 'inspect grandchild',
      nested: true,
      parentId: 'step-direct',
      provenance: 'fork',
    });
    const viaStepChild = railSession({
      id: 'via-step-child',
      name: 'reparented worktree',
      nested: true,
      parentId: 'coord-1',
      provenance: 'worktree',
      viaWorkflowStep: true,
    });
    const directFork = railSession({
      id: 'direct-fork',
      name: 'ordinary fork',
      nested: true,
      parentId: 'coord-1',
      provenance: 'fork',
    });
    const stub = templateRailStub({
      workspaces: [
        {
          ...templateRailStub().rail.workspaces[0]!,
          id: 'ws-alpha',
          name: 'Alpha',
          sessions: [coord, directStep, stepGrandchild, viaStepChild, directFork, railSession({ id: 'plain' })],
        },
      ],
    });
    const rail = {
      ...stub.rail,
      pinnedSessions: [{ session: coord, workspaceName: 'Alpha' }],
    };

    const collapsedHtml = render(rail);
    expect(collapsedHtml.match(/data-testid="session-card-coord-1"/g)).toHaveLength(1);
    expect(collapsedHtml).not.toContain('data-testid="session-card-step-direct"');
    expect(collapsedHtml).not.toContain('data-testid="session-card-step-grandchild"');
    expect(collapsedHtml).not.toContain('data-testid="session-card-via-step-child"');
    expect(collapsedHtml).not.toContain('data-testid="session-card-direct-fork"');
    expect(collapsedHtml).toContain('data-testid="session-work-toggle-coord-1"');

    dashboardStateFor<readonly string[]>('rail/workflow-steps-expanded', []).setState(() => ['coord-1']);
    const expandedHtml = render(rail);
    const workspacePos = expandedHtml.indexOf('data-testid="workspace-group-ws-alpha"');
    expect(workspacePos).toBeGreaterThan(-1);
    for (const id of ['coord-1', 'step-direct', 'step-grandchild', 'via-step-child', 'direct-fork']) {
      const token = `data-testid="session-card-${id}"`;
      expect(expandedHtml.match(new RegExp(token, 'g'))).toHaveLength(1);
      expect(expandedHtml.indexOf(token)).toBeLessThan(workspacePos);
    }
  });

  it('pins workspace and Home coordinators once across workspaces and sessions views without a false empty state when alone', () => {
    resetDashboardState();
    const wsCoord = railSession({
      id: 'ws-coord',
      name: 'Alpha Lead',
      coordinator: true,
      coordinatorEligible: true,
      pinned: true,
      pinEligible: true,
    });
    const homeCoord = railSession({
      id: 'home-coord',
      name: 'Home Lead',
      coordinator: true,
      coordinatorEligible: true,
      pinned: true,
      pinEligible: true,
    });
    const plain = railSession({ id: 'plain-1', name: 'Scratch', pinEligible: true });
    const base = templateRailStub().rail.workspaces[0]!;
    const stub = templateRailStub({
      workspaces: [
        { ...base, id: 'ws-home', kind: 'session', name: 'Home', sessions: [homeCoord] },
        { ...base, id: 'ws-alpha', name: 'Alpha', sessions: [wsCoord, plain] },
      ],
    });
    const rail = {
      ...stub.rail,
      pinnedSessions: [{ session: homeCoord }, { session: wsCoord, workspaceName: 'Alpha' }],
    };

    for (const view of ['workspaces', 'sessions'] as const) {
      dashboardStateFor<'workspaces' | 'sessions'>('rail/session-view', 'workspaces').setState(() => view);
      const html = render(rail);
      expect(html).toContain('data-testid="pinned-sessions-section"');
      expect(html.match(/data-testid="session-card-ws-coord"/g)).toHaveLength(1);
      expect(html.match(/data-testid="session-card-home-coord"/g)).toHaveLength(1);
      expect(html.indexOf('data-testid="session-card-ws-coord"')).toBeLessThan(
        html.indexOf('data-testid="session-card-plain-1"'),
      );
      expect(card(html, 'ws-coord')).toContain('aria-label="Alpha Lead, coordinator assistant"');
      expect(card(html, 'ws-coord')).toContain('>Alpha<');
      expect(card(html, 'ws-coord')).toContain('data-testid="session-workspace"');
      expect(card(html, 'ws-coord')).toContain('data-testid="session-menu-ws-coord"');
      expect(card(html, 'home-coord')).toContain('aria-label="Home Lead, coordinator assistant"');
      expect(card(html, 'home-coord')).not.toContain('data-testid="session-workspace"');
      expect(card(html, 'home-coord')).toContain('data-testid="session-menu-home-coord"');
    }

    // Pinning the only session must not render a false empty state in either view.
    const soloStub = templateRailStub({
      workspaces: [{ ...base, id: 'ws-alpha', name: 'Alpha', sessions: [wsCoord] }],
    });
    const soloRail = { ...soloStub.rail, pinnedSessions: [{ session: wsCoord, workspaceName: 'Alpha' }] };
    for (const view of ['workspaces', 'sessions'] as const) {
      dashboardStateFor<'workspaces' | 'sessions'>('rail/session-view', 'workspaces').setState(() => view);
      const soloHtml = render(soloRail);
      expect(soloHtml).toContain('data-testid="pinned-sessions-section"');
      expect(soloHtml.match(/data-testid="session-card-ws-coord"/g)).toHaveLength(1);
      expect(soloHtml).not.toContain('data-testid="rail-empty"');
    }
  });

  it('renders independent voicePresence without hiding idle status or faking running state', () => {
    const live = railSession({
      id: 'live-1',
      name: 'Voice Session',
      voicePresence: { mode: 'live', state: 'active' },
    });
    const muted = railSession({
      id: 'daily-1',
      name: 'Daily Session',
      voicePresence: { mode: 'daily', state: 'muted' },
    });
    const plain = railSession({ id: 'plain-voice', name: 'Quiet Session' });
    const base = templateRailStub().rail.workspaces[0]!;
    const html = render(templateRailStub({ workspaces: [{ ...base, sessions: [live, muted, plain] }] }).rail);
    const liveCard = card(html, 'live-1');
    expect(liveCard).toContain('data-testid="session-voice-presence"');
    expect(liveCard).toContain('data-voice-mode="live"');
    expect(liveCard).toContain('data-voice-state="active"');
    expect(liveCard).toContain('Live · active');
    const mutedCard = card(html, 'daily-1');
    expect(mutedCard).toContain('data-voice-mode="daily"');
    expect(mutedCard).toContain('data-voice-state="muted"');
    expect(mutedCard).toContain('Daily · muted');
    expect(card(html, 'plain-voice')).not.toContain('data-testid="session-voice-presence"');
  });
});

it("opens and closes a session's work with its one toggle, whatever the work is doing", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  resetDashboardState();
  // jsdom has no scrollIntoView, which the rail calls for the open session.
  const previousScroll = HTMLElement.prototype.scrollIntoView;
  HTMLElement.prototype.scrollIntoView = () => undefined;
  const base = templateRailStub();
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const show = (step: Partial<ReturnType<typeof railSession>>) => {
    const rail = {
      ...base.rail,
      workspaces: [
        {
          ...base.rail.workspaces[0]!,
          sessions: [
            railSession({ id: 'owner', name: 'Nell' }),
            railSession({
              id: 'step',
              nested: true,
              parentId: 'owner',
              provenance: 'workflow',
              workflowStep: { runId: 'r1', workflow: 'Blog writing', job: 'draft', step: 'review' },
              ...step,
            }),
          ],
        },
      ],
    };
    return act(async () =>
      root.render(
        <TooltipProvider>
          <AdvancedSessionList rail={rail} />
        </TooltipProvider>,
      ),
    );
  };
  const toggle = () => container.querySelector<HTMLButtonElement>('[data-testid="session-work-toggle-owner"]')!;
  const step = () => container.querySelector('[data-testid="session-card-step"]');
  try {
    await show({ running: true });
    expect(toggle().textContent).toContain('1 workflow');
    expect(toggle().getAttribute('aria-expanded')).toBe('false');
    expect(step()).toBeNull();
    // A step that starts waiting, or that is the open session, says so on the toggle and never opens it.
    await show({ awaitingInput: true, waitingCount: 1, active: true });
    expect(toggle().textContent).toContain('1 waiting');
    expect(step()).toBeNull();
    await act(async () => toggle().click());
    expect(toggle().getAttribute('aria-expanded')).toBe('true');
    expect(step()?.textContent).toContain('Blog writing');
    expect(step()?.textContent).toContain('review');
    // It closes again even while the step still waits, and stays closed through the next update.
    await act(async () => toggle().click());
    expect(step()).toBeNull();
    await show({ awaitingInput: true, waitingCount: 2, active: true });
    expect(toggle().getAttribute('aria-expanded')).toBe('false');
    expect(step()).toBeNull();
  } finally {
    await act(async () => root.unmount());
    container.remove();
    HTMLElement.prototype.scrollIntoView = previousScroll;
    resetDashboardState();
  }
});
