import { DropdownMenuItem, TooltipProvider } from '@agimon-ai/po-web-components';
import {
  railSummaries,
  dashboardStateFor,
  sessionsStore,
  type WorkspaceAdmissionDraft,
} from '@agimon-ai/po-web-dashboard';
// @vitest-environment jsdom
import { railSession, templateRailStub } from '@agimon-ai/po-web-dashboard/testing';
import { resetDashboardState } from '@agimon-ai/po-web-dashboard/testing';
import { act, Children, isValidElement, type ReactElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  ElegantAddWorkspaceDialog,
  ElegantAddWorkspaceDialogView,
} from '../../src/extensions/(frontend)/template/_components/ElegantAddWorkspaceDialog';
import { ElegantLayout } from '../../src/extensions/(frontend)/template/_components/ElegantLayout';
import { ElegantRail, ElegantSessionList } from '../../src/extensions/(frontend)/template/_components/ElegantRail';
import { ElegantSessionCard } from '../../src/extensions/(frontend)/template/_components/ElegantSessionCard';
import { ElegantWorkspaceGroup } from '../../src/extensions/(frontend)/template/_components/ElegantWorkspaceGroup';
import type { LayoutProps } from '../../src/extensions/(frontend)/template/_types/layout';

// The hub has answered unless a test says otherwise, so an empty rail reads as no sessions.
beforeEach(() => sessionsStore.setState((state) => ({ ...state, hydrated: true })));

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

/** The markup of one card, so an assertion cannot pass on a sibling's output. */
function card(markup: string, id: string): string {
  const start = markup.indexOf(`data-testid="session-card-${id}"`);
  expect(start).toBeGreaterThan(-1);
  const next = markup.indexOf('data-testid="session-card-', start + 1);
  return markup.slice(start, next === -1 ? undefined : next);
}

function rootChildren(rail: LayoutProps['rail']): ReactElement[] {
  const tree = ElegantLayout(props(rail)) as ReactElement<{ children: ReactNode }>;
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

/** The rail's own controls; it holds no hooks, so its element tree can be walked without rendering. */
function railNodes(rail: LayoutProps['rail']) {
  return actionNodes(ElegantRail({ rail, onClose: () => undefined }));
}
describe('Elegant rail', () => {
  it('marks the branding header', () => {
    const header = railNodes(templateRailStub().rail).find((node) => node.props['data-testid'] === 'rail-header');
    expect(header?.props).toMatchObject({ 'data-po-session-rail-header': '' });
  });

  it('hides role controls without the shared session hint, even when a scope label is supplied', async () => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    resetDashboardState();
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    const actions = { ...templateRailStub().rail.actions, setSessionRole: vi.fn(async () => undefined) };
    try {
      for (const coordinatorEligible of [true, false, undefined]) {
        dashboardStateFor('rail/session/shared-role/mode', 'menu').setState(() => 'menu');
        await act(async () =>
          root.render(
            <TooltipProvider>
              <ElegantSessionCard
                session={railSession({ id: 'shared-role', coordinatorEligible })}
                actions={actions}
                coordinates="Home"
              />
            </TooltipProvider>,
          ),
        );
        const change = document.querySelector<HTMLElement>('[data-testid="session-change-role-shared-role"]');
        const menu = document.querySelector('[data-testid="session-menu-list-shared-role"]');
        expect(menu?.textContent).toMatch(/^Session/);
        expect(change !== null).toBe(coordinatorEligible === true);
        if (change) {
          await act(async () => change.click());
          const choices = document.querySelectorAll<HTMLElement>('[role="radiogroup"] [role="radio"]');
          expect(choices).toHaveLength(3);
          expect(choices[0]?.getAttribute('aria-checked')).toBe('true');
          await act(async () => choices[1]?.click());
          expect(choices[1]?.getAttribute('aria-checked')).toBe('true');
          expect(actions.setSessionRole).not.toHaveBeenCalled();
        }
      }
    } finally {
      await act(async () => root.unmount());
      container.remove();
      resetDashboardState();
    }
  });

  it('offers Add assistant whatever the coordinator hint and preserves qualified action routing', async () => {
    const addCoordinator = vi.fn(async () => undefined);
    const { rail } = templateRailStub({ actions: { addCoordinator } });
    const workspace = { ...rail.workspaces[0]!, id: '11111111-1111-1111-1111-111111111111/workspace' };
    const nodes = (canAddCoordinator: boolean | undefined) => {
      let captured: ReturnType<typeof actionNodes> = [];
      function Capture() {
        captured = actionNodes(
          ElegantWorkspaceGroup({ workspace: { ...workspace, canAddCoordinator }, actions: rail.actions }),
        );
        return null;
      }
      renderToStaticMarkup(<Capture />);
      return captured;
    };
    for (const hint of [false, undefined])
      expect(
        nodes(hint).some((node) => node.props['data-testid'] === `workspace-add-coordinator-${workspace.id}`),
      ).toBe(true);
    const add = nodes(true).find((node) => node.props['data-testid'] === `workspace-add-coordinator-${workspace.id}`)!;
    add.props.onSelect!();
    await Promise.resolve();
    expect(addCoordinator).toHaveBeenCalledExactlyOnceWith(workspace.id);
  });

  it('offers a Home assistant per computer and hides it when hints are absent', () => {
    const hostId = '11111111-1111-1111-1111-111111111111';
    const addCoordinator = vi.fn(async () => undefined);
    const { rail } = templateRailStub({ actions: { addCoordinator } });
    expect(railNodes(rail).some((node) => node.props['data-testid'] === 'coordinator-create')).toBe(false);
    const nodes = railNodes({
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
            <ElegantSessionList rail={rail} />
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
  it('renders folder workspace headings and avatar-led tiles with the branch, never the cwd', () => {
    const markup = renderToStaticMarkup(<ElegantRail rail={templateRailStub().rail} onClose={() => undefined} />);

    expect(markup).toContain('data-testid="workspace-group-po"');
    expect(markup).toContain('>Sessions</h2>');
    // A workspace without sessions folds into the closed Workspaces without sessions group, as in Advanced.
    expect(markup).not.toContain('data-testid="workspace-group-notes"');
    expect(markup).toContain('aria-label="1 workspaces without sessions"');
    expect(markup).not.toContain('No sessions yet');
    expect(markup).toContain('data-testid="mobile-sessions-close"');

    const active = card(markup, 'rail');
    expect(active).toContain('data-testid="session-avatar"');
    expect(active).toContain('rounded-xl');
    expect(active).toMatch(/main<\/span><span[^>]*>modified/u);
    expect(active).not.toContain('/Users/dev/workspace/po&lt;');

    const child = card(markup, 'rail-worktree');
    expect(child).toContain('data-nested="true"');
    expect(child).toContain('feature/rail');
    expect(child).toContain('RE');
    expect(markup).toContain('data-testid="pending-session-setup"');
    const workflow = card(markup, 'rail-workflow');
    expect(workflow).toContain('data-nested="true"');
    expect(card(markup, 'rail-workflow-failed')).toContain('data-testid="session-awaiting-input"');
    expect(markup).toContain('data-testid="settings-open"');
    expect(markup).toContain('data-testid="session-create-menu"');
    expect(markup).not.toContain('data-testid="add-workspace-open"');
  });

  it('lists each agent once, working ones first, and opens the session they are on', () => {
    const fixture = templateRailStub();
    const markup = renderToStaticMarkup(<ElegantRail rail={fixture.rail} onClose={() => undefined} />);
    expect(markup).toContain('>Active assistants</h2>');
    const order = ['ponytail', 'reviewer', 'po'].map((key) => markup.indexOf(`data-testid="rail-team-${key}"`));
    expect(order.every((index) => index > -1)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(markup).toContain('aria-label="Ponytail, working"');
    expect(markup).toContain('aria-label="Reviewer, free"');
    expect(markup.match(/data-testid="rail-team-/gu)).toHaveLength(3);
  });

  it('keeps remote access in the rail header, and creation and settings together at the foot', () => {
    const markup = renderToStaticMarkup(<ElegantRail rail={templateRailStub().rail} onClose={() => undefined} />);
    const actionIndex = markup.indexOf('data-rail-status="elegant-action"');
    expect(actionIndex).toBeGreaterThan(-1);
    expect(actionIndex).toBeLessThan(markup.indexOf('data-testid="rail-team"'));
    expect(markup).not.toContain('data-rail-status="elegant-banner"');
    const footerOrder = ['data-testid="session-create-menu"', 'data-testid="settings-open"'].map((marker) =>
      markup.indexOf(marker),
    );
    expect(footerOrder.every((index) => index > markup.indexOf('data-testid="rail-team"'))).toBe(true);
    expect(footerOrder).toEqual([...footerOrder].sort((a, b) => a - b));
    expect(markup).not.toContain('rail-search-open');
  });

  it('reserves header and footer space outside scrolling sessions, with compact remote access in the header', () => {
    const container = document.createElement('div');
    container.innerHTML = renderToStaticMarkup(
      <ElegantRail rail={templateRailStub().rail} onClose={() => undefined} />,
    );
    const header = container.querySelector('[data-testid="rail-header"]')!;
    const scroll = container.querySelector('[data-testid="rail-scroll-content"]')!;
    const footer = container.querySelector('[data-testid="rail-footer"]')!;
    expect(header.classList.contains('shrink-0')).toBe(true);
    expect(header.querySelector('[data-rail-status="elegant-action"]')).not.toBeNull();
    const language = header.querySelector('[data-testid="rail-language"]');
    expect(language?.getAttribute('aria-label')).toBe('Language: English');
    expect(header.querySelector('[data-rail-status="elegant-action"]')!.nextElementSibling).toBe(language);
    expect(header.querySelector('[data-rail-status="elegant-banner"]')).toBeNull();
    expect(header.nextElementSibling).toBe(scroll);
    expect(scroll.classList.contains('min-h-0')).toBe(true);
    expect(scroll.classList.contains('flex-1')).toBe(true);
    expect(scroll.classList.contains('overflow-y-auto')).toBe(true);
    expect(scroll.querySelector('[data-testid="session-card-rail"]')).not.toBeNull();
    expect(scroll.nextElementSibling).toBe(footer);
    expect(footer.classList.contains('shrink-0')).toBe(true);
    expect(footer.classList.contains('sticky')).toBe(false);
    expect(footer.querySelector('[data-rail-status]')).toBeNull();
    expect(footer.querySelector('[data-testid="settings-open"]')).not.toBeNull();
  });

  it('offers creation only through the title menu and hides unsupported session creation on old hosts', () => {
    const fixture = templateRailStub();
    const nodes = railNodes(fixture.rail);
    const trigger = nodes.find((node) => node.props['data-testid'] === 'session-create-menu')!;
    expect(trigger.props.onClick).toBeUndefined();
    expect(fixture.actions).toEqual([]);
    const items = nodes.filter((node) => node.type === DropdownMenuItem);
    expect(items.map((item) => item.props.children)).toEqual([
      'Create workspace',
      'Create session without a workspace',
    ]);
    items.forEach((item) => item.props.onSelect!());
    expect(fixture.actions).toEqual([
      { action: 'openAddWorkspace', args: [] },
      { action: 'createGeneralSession', args: [] },
    ]);

    const legacy = templateRailStub({ actions: { createGeneralSession: undefined } });
    const fallback = railNodes(legacy.rail).filter((node) => node.type === DropdownMenuItem);
    expect(fallback.map((item) => item.props.children)).toEqual(['Create workspace']);
    fallback[0]!.props.onSelect!();
    expect(legacy.actions).toEqual([{ action: 'openAddWorkspace', args: [] }]);
  });

  it('groups mixed standalone and workspace rows without a per-card visibility line', () => {
    const base = templateRailStub().rail.workspaces[0]!;
    const sessions = [railSession({ id: 'team-sync' }), railSession({ id: 'mine' })];
    const original = railSummaries.state;
    const summary = { hostMode: 'team' as const, activeActorIds: ['me'], presentActorIds: [], attention: [] };
    try {
      for (const kind of ['session', base.kind] as const) {
        const render = () =>
          renderToStaticMarkup(
            <ElegantRail
              rail={templateRailStub({ workspaces: [{ ...base, kind, sessions }] }).rail}
              onClose={() => undefined}
            />,
          );
        for (const grants of [[], ['reader']]) {
          railSummaries.setState(() => new Map(sessions.map(({ id }) => [id, { ...summary, grantActorIds: grants }])));
          expect(render()).not.toMatch(/>Personal<|>Shared<|Private to you/);
        }
        railSummaries.setState((current) => new Map(current).set('mine', { ...summary, grantActorIds: [] }));
        const html = render();
        expect(html).toMatch(/>Personal<.*session-card-mine.*>Shared<.*session-card-team-sync/s);
        expect(html).not.toContain('1 active');
        expect(html).not.toContain('Private to you');
      }
    } finally {
      railSummaries.setState(() => original);
    }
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
    const markup = renderToStaticMarkup(
      <ElegantRail
        rail={templateRailStub({ workspaces: [internal, { ...source, sessions: [] }] }).rail}
        onClose={() => undefined}
      />,
    );
    expect(markup).toContain('data-testid="session-group-internal"');
    expect(markup).toContain('Weekend plans');
    expect(markup).not.toContain('/private/backing-root');
    expect(markup).not.toContain('Internal workspace');
    expect(markup).not.toContain('Workspace unavailable');
    expect(markup).not.toContain('workspace-new-session-internal');
    expect(markup).not.toContain('workspace-menu-internal');
    expect(markup).not.toContain('workspace-delete-dialog-internal');
    // The session-less workspace folds into Workspaces without sessions, closed by default.
    expect(markup).toContain('aria-label="1 workspaces without sessions"');
    expect(markup).not.toContain('workspace-new-session-po');

    const empty = renderToStaticMarkup(
      <ElegantRail
        rail={templateRailStub({ workspaces: [{ ...internal, sessions: [] }] }).rail}
        onClose={() => undefined}
      />,
    );
    expect(empty).not.toContain('session-group-internal');
    expect(empty).toContain('Start a session to work with Po. No workspace needed.');
    expect(empty).toContain('data-testid="session-create-menu"');
  });

  it('keeps the add-workspace dialog outside the drawer so it opens while the drawer is closed', () => {
    const open = rootChildren(templateRailStub({ addWorkspace: { suggestedPaths: [] } }).rail);
    expect(open.some((child) => child.type === ElegantAddWorkspaceDialog)).toBe(true);
    expect(rootChildren(templateRailStub().rail).some((child) => child.type === ElegantAddWorkspaceDialog)).toBe(false);
  });

  it('shows a loading state until the first session list, then the empty card', () => {
    const rail = templateRailStub({ workspaces: [] }).rail;
    sessionsStore.setState((state) => ({ ...state, hydrated: false }));
    const loading = renderToStaticMarkup(<ElegantRail rail={rail} onClose={() => undefined} />);
    expect(loading).toContain('data-testid="rail-loading"');
    expect(loading).toContain('role="status"');
    expect(loading).toContain('Loading sessions');
    expect(loading).not.toContain('data-testid="rail-empty"');
    sessionsStore.setState((state) => ({ ...state, hydrated: true }));
    const loaded = renderToStaticMarkup(<ElegantRail rail={rail} onClose={() => undefined} />);
    expect(loaded).not.toContain('data-testid="rail-loading"');
    expect(loaded).toContain('data-testid="rail-empty"');
  });

  it('shows an empty-rail call to action', () => {
    const empty = renderToStaticMarkup(
      <ElegantRail rail={templateRailStub({ workspaces: [] }).rail} onClose={() => undefined} />,
    );
    expect(empty).toContain('data-testid="session-create-menu"');
    expect(empty).toContain('aria-haspopup="menu"');
    expect(empty).toContain('Start a session to work with Po. No workspace needed.');
    expect(empty).toContain('data-testid="rail-empty-new-session"');
  });

  it('keeps the empty card while only idle workspaces exist, and its New session starts a general session', async () => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    resetDashboardState();
    const fixture = templateRailStub();
    const idleOnly = { ...fixture.rail, workspaces: [{ ...fixture.rail.workspaces[0]!, sessions: [] }] };
    const markup = renderToStaticMarkup(<ElegantRail rail={idleOnly} onClose={() => undefined} />);
    expect(markup).toContain('aria-label="1 workspaces without sessions"');
    expect(markup).toContain('data-testid="rail-empty"');
    expect(markup).toContain('Start a session to work with Po. No workspace needed.');
    const withoutGeneral = { ...idleOnly, actions: { ...idleOnly.actions, createGeneralSession: undefined } };
    const guidance = renderToStaticMarkup(<ElegantRail rail={withoutGeneral} onClose={() => undefined} />);
    expect(guidance).toContain('data-testid="rail-empty"');
    expect(guidance).not.toContain('data-testid="rail-empty-new-session"');
    expect(renderToStaticMarkup(<ElegantRail rail={fixture.rail} onClose={() => undefined} />)).not.toContain(
      'data-testid="rail-empty"',
    );

    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <TooltipProvider>
            <ElegantSessionList rail={idleOnly} />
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

  it('leads with a Home row that is marked only while Home is shown', () => {
    const away = renderToStaticMarkup(<ElegantRail rail={templateRailStub().rail} onClose={() => undefined} />);
    expect(away).toContain('data-testid="home-open"');
    expect(away).not.toMatch(/data-testid="home-open" aria-current="page"/u);
    const home = renderToStaticMarkup(
      <ElegantRail rail={templateRailStub({ homeActive: true }).rail} onClose={() => undefined} />,
    );
    expect(home).toMatch(/data-testid="home-open" aria-current="page"/u);
  });
});

// Keep production controls and semantics while exposing portalled content to the node renderer.
vi.mock('@agimon-ai/po-web-components', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agimon-ai/po-web-components')>()),
  DialogContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

describe('workspace admission presentation', () => {
  const rootPath = '/root';
  const draft: WorkspaceAdmissionDraft = {
    name: '',
    nameEdited: false,
    path: rootPath,
    instructions: 'Manual draft',
    pending: false,
    error: '',
    discovering: false,
    discoveryPath: rootPath,
    checked: ['Build', 'Review', 'Plan'],
    results: [],
    discovery: {
      root: rootPath,
      declarations: [
        { name: 'Build', instructions: 'Build things' },
        { name: 'Review', workspaceId: 'review' },
        { name: 'Plan' },
      ],
    },
  };
  function admission(state: WorkspaceAdmissionDraft, onRetry?: () => void): string {
    return renderToStaticMarkup(
      <TooltipProvider>
        <ElegantAddWorkspaceDialogView
          suggestedPaths={[]}
          actions={templateRailStub().rail.actions}
          draft={state}
          updateDraft={() => {}}
          {...(onRetry ? { onRetry } : {})}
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
  it('supports manual unsupported servers and blocks submission during discovery', () => {
    const manual = admission({ ...draft, discovery: { unsupported: true } });
    expect(manual.indexOf('add-workspace-root')).toBeLessThan(manual.indexOf('add-workspace-name'));
    expect(manual).toContain('Manual draft');
    const markup = admission({ ...draft, discovery: undefined, discovering: true });
    expect(markup.match(/<button[^>]*data-testid="add-workspace-confirm"[^>]*>/u)?.[0]).toContain('disabled=""');
    expect(markup).not.toContain('add-workspace-name');
  });
  it('offers Try again and the manual form after a failed discovery, so the folder can still be added', () => {
    const failed = { ...draft, discovery: { error: 'bad config' } };
    const markup = admission(failed, () => {});
    expect(markup).toContain('bad config');
    expect(markup).toContain('data-testid="add-workspace-retry"');
    expect(markup).toContain('add-workspace-name');
    expect(markup.match(/<button[^>]*data-testid="add-workspace-confirm"[^>]*>/u)?.[0]).not.toContain('disabled=""');
    // Without a retry handler the button stays away rather than doing nothing.
    expect(admission(failed)).not.toContain('add-workspace-retry');
  });
  it('re-reads the same folder on Try again and still adds it by hand', async () => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    resetDashboardState();
    const discoverWorkspaces = vi.fn(async () => ({ error: 'bad config' }));
    const addWorkspace = vi.fn(async () => undefined);
    const actions = { ...templateRailStub().rail.actions, discoverWorkspaces, addWorkspace };
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    // Past the 120ms discovery debounce.
    const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 150)));
    const click = (testId: string) =>
      act(async () => document.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`)?.click());
    try {
      await act(async () =>
        root.render(
          <TooltipProvider>
            <ElegantAddWorkspaceDialog suggestedPaths={[rootPath]} actions={actions} />
          </TooltipProvider>,
        ),
      );
      await settle();
      expect(discoverWorkspaces).toHaveBeenCalledTimes(1);
      await click('add-workspace-retry');
      await settle();
      expect(discoverWorkspaces).toHaveBeenNthCalledWith(2, rootPath);
      await click('add-workspace-confirm');
      expect(addWorkspace).toHaveBeenCalledWith({ name: 'root', path: rootPath });
    } finally {
      await act(async () => root.unmount());
      container.remove();
      resetDashboardState();
    }
  });

  it('renders session group chips when non-empty and omits them when empty, even for view-only sessions', () => {
    const grouped = railSession({ id: 'grouped', name: 'Grouped', groups: ['ops', 'qa'], canInteract: false });
    const plain = railSession({ id: 'plain', name: 'Plain', groups: [], canInteract: true });
    const rail = templateRailStub({
      workspaces: [{ ...templateRailStub().rail.workspaces[0]!, sessions: [grouped, plain] }],
    }).rail;
    const html = renderToStaticMarkup(
      <TooltipProvider>
        <ElegantSessionCard session={grouped} actions={rail.actions} />
        <ElegantSessionCard session={plain} actions={rail.actions} />
      </TooltipProvider>,
    );
    expect(card(html, 'grouped')).toContain('data-testid="session-groups"');
    expect(card(html, 'grouped')).toContain('ops');
    expect(card(html, 'grouped')).toContain('qa');
    expect(card(html, 'plain')).not.toContain('data-testid="session-groups"');
  });

  it('moves pinned sessions into the top Pinned section using ElegantSessionCard without duplicating them below', () => {
    const pinned = railSession({ id: 'pinned-1', name: 'Release', pinned: true, pinEligible: true });
    const plain = railSession({ id: 'plain-1', name: 'Plain', pinned: false, pinEligible: true });
    const stub = templateRailStub({
      workspaces: [{ ...templateRailStub().rail.workspaces[0]!, name: 'Alpha', sessions: [pinned, plain] }],
    });
    const rail = {
      ...stub.rail,
      pinnedSessions: [{ session: pinned, workspaceName: 'Alpha' }],
    };
    const html = renderToStaticMarkup(
      <TooltipProvider>
        <ElegantSessionList rail={rail} />
      </TooltipProvider>,
    );
    expect(html).toContain('data-testid="pinned-sessions-section"');
    expect(html.indexOf('data-testid="pinned-sessions-section"')).toBeLessThan(
      html.indexOf('data-testid="session-card-pinned-1"'),
    );
    expect(html.indexOf('data-testid="session-card-pinned-1"')).toBeLessThan(
      html.indexOf('data-testid="session-card-plain-1"'),
    );
    expect(html.match(/data-testid="session-card-pinned-1"/g)).toHaveLength(1);

    const emptyHtml = renderToStaticMarkup(
      <TooltipProvider>
        <ElegantSessionList rail={{ ...stub.rail, pinnedSessions: [] }} />
      </TooltipProvider>,
    );
    expect(emptyHtml).not.toContain('data-testid="pinned-sessions-section"');
  });

  it('pairs the amber avatar dot with a text status and accessible job details', () => {
    const { rail } = templateRailStub();
    const row = railSession({ id: 'build', status: 'background · 4m', backgroundJobs: ['Build', 'Test'] });
    const html = renderToStaticMarkup(
      <TooltipProvider>
        <ElegantSessionCard session={row} actions={rail.actions} />
      </TooltipProvider>,
    );
    expect(html).toContain('bg-po-yellow');
    expect(html).toContain('text-po-yellow');
    expect(html).toContain('background · 4m');
    expect(html).toContain('title="Background jobs (2): Build, Test"');
    expect(html).toContain('class="sr-only">Background jobs (2): Build, Test');
  });

  it("counts a paused session's folded work and keeps its waiting step folded", () => {
    const stub = templateRailStub();
    const pausedOwner = {
      ...stub.rail.workspaces[0]!.sessions[0]!,
      id: 'wf-paused',
      name: 'Release pipeline',
      status: 'workflow paused · migrate',
      statusTone: 'paused' as const,
      running: false,
      awaitingInput: false,
    };
    const waitingStep = {
      ...stub.rail.workspaces[0]!.sessions[0]!,
      id: 'step-wait',
      name: 'approve · deploy',
      active: false,
      nested: true,
      parentId: 'wf-paused',
      provenance: 'workflow',
      status: 'waiting for approval',
      awaitingInput: true,
      waitingCount: 1,
    };
    const runningStep = {
      ...stub.rail.workspaces[0]!.sessions[0]!,
      id: 'step-run',
      name: 'build · release',
      active: false,
      nested: true,
      parentId: 'wf-paused',
      provenance: 'workflow',
      status: 'running',
      running: true,
    };
    const rail = {
      ...stub.rail,
      workspaces: [
        {
          ...stub.rail.workspaces[0]!,
          sessions: [pausedOwner, waitingStep, runningStep],
        },
      ],
    };
    const html = renderToStaticMarkup(
      <TooltipProvider>
        <ElegantSessionList rail={rail} />
      </TooltipProvider>,
    );
    expect(html).toContain('data-testid="session-work-toggle-wf-paused"');
    expect(html).toContain('2 sub sessions');
    expect(html).toContain('1 running');
    expect(html).toContain('1 waiting');
    expect(html).toContain('text-po-blue');
    expect(html).not.toContain('data-testid="session-card-step-wait"');
    expect(html).not.toContain('data-testid="session-card-step-run"');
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

    // Collapsed: no descendant leaks into the lower workspace list.
    const collapsedHtml = renderToStaticMarkup(
      <TooltipProvider>
        <ElegantSessionList rail={rail} />
      </TooltipProvider>,
    );
    expect(collapsedHtml.match(/data-testid="session-card-coord-1"/g)).toHaveLength(1);
    expect(collapsedHtml).not.toContain('data-testid="session-card-step-direct"');
    expect(collapsedHtml).not.toContain('data-testid="session-card-step-grandchild"');
    expect(collapsedHtml).not.toContain('data-testid="session-card-via-step-child"');
    expect(collapsedHtml).not.toContain('data-testid="session-card-direct-fork"');
    expect(collapsedHtml).toContain('data-testid="session-work-toggle-coord-1"');

    // Expanded: folded descendants render once inside Pinned before the lower workspace group.
    dashboardStateFor<readonly string[]>('rail/workflow-steps-expanded', []).setState(() => ['coord-1']);
    const expandedHtml = renderToStaticMarkup(
      <TooltipProvider>
        <ElegantSessionList rail={rail} />
      </TooltipProvider>,
    );
    const workspacePos = expandedHtml.indexOf('data-testid="workspace-group-ws-alpha"');
    expect(workspacePos).toBeGreaterThan(-1);
    for (const id of ['coord-1', 'step-direct', 'step-grandchild', 'via-step-child', 'direct-fork']) {
      const token = `data-testid="session-card-${id}"`;
      expect(expandedHtml.match(new RegExp(token, 'g'))).toHaveLength(1);
      expect(expandedHtml.indexOf(token)).toBeLessThan(workspacePos);
    }
  });

  it('pins workspace and Home coordinators once with role treatment and without a false empty state when alone', () => {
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
    const plain = railSession({ id: 'plain-1', name: 'Plain', pinEligible: true });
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
    const html = renderToStaticMarkup(
      <TooltipProvider>
        <ElegantSessionList rail={rail} />
      </TooltipProvider>,
    );
    const pinnedPos = html.indexOf('data-testid="pinned-sessions-section"');
    const alphaPos = html.indexOf('data-testid="workspace-group-ws-alpha"');
    expect(pinnedPos).toBeGreaterThan(-1);
    expect(alphaPos).toBeGreaterThan(pinnedPos);
    expect(html.match(/data-testid="session-card-ws-coord"/g)).toHaveLength(1);
    expect(html.match(/data-testid="session-card-home-coord"/g)).toHaveLength(1);
    expect(html.indexOf('data-testid="session-card-ws-coord"')).toBeLessThan(alphaPos);
    expect(html.indexOf('data-testid="session-card-home-coord"')).toBeLessThan(alphaPos);
    expect(card(html, 'ws-coord')).toContain('class="sr-only">Coordinator<');
    expect(card(html, 'ws-coord')).toContain('data-testid="session-menu-ws-coord"');
    expect(card(html, 'home-coord')).toContain('class="sr-only">Coordinator<');
    expect(card(html, 'home-coord')).toContain('data-testid="session-menu-home-coord"');
    expect(html).not.toContain('data-testid="session-group-ws-home"');

    // Pinning the only session in the rail must not render a false empty state.
    const soloStub = templateRailStub({
      workspaces: [{ ...base, id: 'ws-alpha', name: 'Alpha', sessions: [wsCoord] }],
    });
    const soloHtml = renderToStaticMarkup(
      <TooltipProvider>
        <ElegantSessionList
          rail={{ ...soloStub.rail, pinnedSessions: [{ session: wsCoord, workspaceName: 'Alpha' }] }}
        />
      </TooltipProvider>,
    );
    expect(soloHtml).toContain('data-testid="pinned-sessions-section"');
    expect(soloHtml.match(/data-testid="session-card-ws-coord"/g)).toHaveLength(1);
    expect(soloHtml).not.toContain('data-testid="rail-empty"');
  });

  it('shows a rose NavTabBadge on Home only when homeAttentionCount is positive, active or inactive', () => {
    const stub = templateRailStub().rail;
    const renderHome = (homeAttentionCount: number | undefined, homeActive: boolean) =>
      renderToStaticMarkup(
        <TooltipProvider>
          <ElegantRail rail={{ ...stub, homeAttentionCount, homeActive }} onClose={() => undefined} />
        </TooltipProvider>,
      );

    for (const emptyCount of [undefined, 0]) {
      const html = renderHome(emptyCount, false);
      const start = html.indexOf('data-testid="home-open"');
      const end = html.indexOf('</button>', start);
      const homeHtml = html.slice(start, end);
      expect(homeHtml).not.toContain('data-slot="nav-tab-badge"');
      expect(homeHtml).not.toContain('waiting for you');
    }

    for (const homeActive of [false, true]) {
      const html = renderHome(3, homeActive);
      const start = html.indexOf('data-testid="home-open"');
      const end = html.indexOf('</button>', start);
      const homeHtml = html.slice(start, end);
      expect(homeHtml).toContain('data-slot="nav-tab-badge"');
      expect(homeHtml).toContain('bg-po-magenta');
      expect(homeHtml).toContain('>3<');
      expect(homeHtml).toContain(', 3 waiting for you');
      expect(homeHtml.includes('aria-current="page"')).toBe(homeActive);
      expect(homeHtml.includes('text-po-green')).toBe(homeActive);
    }
  });

  it('uses profile avatars then profile initials then session or conversation initials without mascot fallbacks', () => {
    resetDashboardState();
    const base = templateRailStub().rail.workspaces[0]!;
    const stub = templateRailStub({
      workspaces: [
        {
          ...base,
          id: 'home',
          kind: 'session',
          name: 'Home',
          sessions: [
            railSession({
              id: 'conv-img',
              name: 'Design sync',
              profile: { name: 'ponytail', label: 'Ponytail', initials: 'PT', avatarUrl: '/avatars/ponytail.png' },
            }),
            railSession({
              id: 'conv-no-img',
              name: 'Architecture notes',
              profile: { name: 'architect', label: 'Ada Lovelace', initials: 'AL' },
            }),
            railSession({
              id: 'conv-plain',
              name: 'Plan a quiet weekend',
            }),
            railSession({
              id: 'conv-po',
              name: 'Po',
            }),
          ],
        },
        {
          ...base,
          id: 'ws-po',
          name: 'po-studio',
          sessions: [
            railSession({
              id: 'ws-img',
              name: 'ui',
              profile: { name: 'caveman', label: 'Caveman', initials: 'CM', avatarUrl: '/avatars/caveman.png' },
            }),
            railSession({
              id: 'ws-no-img',
              name: 'review',
              profile: { name: 'reviewer', label: 'Code Reviewer', initials: 'CR' },
            }),
            railSession({
              id: 'ws-deploy',
              name: 'deploy',
            }),
            railSession({
              id: 'ws-untitled',
              name: '',
            }),
          ],
        },
      ],
    });

    const html = renderToStaticMarkup(
      <TooltipProvider>
        <ElegantSessionList rail={stub.rail} />
      </TooltipProvider>,
    );

    const convImg = card(html, 'conv-img');
    expect(convImg).toContain('>Ponytail<');
    expect(convImg).toContain('>PT<');

    const convNoImg = card(html, 'conv-no-img');
    expect(convNoImg).toContain('>Ada Lovelace<');
    expect(convNoImg).toContain('>AL<');
    expect(convNoImg).not.toContain('<img');
    expect(convNoImg).not.toContain('crew/');

    const convPlain = card(html, 'conv-plain');
    expect(convPlain).toContain('aria-label="Plan a quiet weekend"');
    expect(convPlain).toContain('>PA<');
    expect(convPlain).not.toContain('<img');
    expect(convPlain).not.toContain('crew/');

    const convPo = card(html, 'conv-po');
    expect(convPo).toContain('aria-label="Po"');
    expect(convPo).toContain('>PO<');
    expect(convPo).not.toContain('<img');
    expect(convPo).not.toContain('crew/');

    const wsImg = card(html, 'ws-img');
    expect(wsImg).toContain('>Caveman<');
    expect(wsImg).toContain('>CM<');

    const wsNoImg = card(html, 'ws-no-img');
    expect(wsNoImg).toContain('>Code Reviewer<');
    expect(wsNoImg).toContain('>CR<');
    expect(wsNoImg).not.toContain('<img');

    const wsDeploy = card(html, 'ws-deploy');
    expect(wsDeploy).toContain('aria-label="deploy"');
    expect(wsDeploy).toContain('>DE<');
    expect(wsDeploy).not.toContain('<img');
    expect(wsDeploy).not.toContain('crew/');

    const wsUntitled = card(html, 'ws-untitled');
    expect(wsUntitled).toContain('aria-label="Untitled"');
    expect(wsUntitled).toContain('>UN<');
    expect(wsUntitled).not.toContain('<img');
  });

  it('falls back to conversation or session initials and updates aria-label when a profile is cleared', async () => {
    resetDashboardState();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const base = templateRailStub().rail.workspaces[0]!;
    const makeRail = (withProfile: boolean) =>
      templateRailStub({
        workspaces: [
          {
            ...base,
            id: 'home',
            kind: 'session',
            name: 'Home',
            sessions: [
              railSession({
                id: 'conv-clear',
                name: 'Po',
                ...(withProfile
                  ? {
                      profile: {
                        name: 'ponytail',
                        label: 'Ponytail',
                        initials: 'PT',
                        avatarUrl: 'data:image/gif;base64,R0lGODlhAQABAAAAACw=',
                      },
                    }
                  : {}),
              }),
            ],
          },
          {
            ...base,
            id: 'ws-po',
            name: 'po-studio',
            sessions: [
              railSession({
                id: 'ws-clear',
                name: 'deploy',
                ...(withProfile
                  ? {
                      profile: {
                        name: 'caveman',
                        label: 'Caveman',
                        initials: 'CM',
                        avatarUrl: 'data:image/gif;base64,R0lGODlhAQABAAAAACw=',
                      },
                    }
                  : {}),
              }),
            ],
          },
        ],
      }).rail;

    try {
      await act(async () => {
        root.render(
          <TooltipProvider>
            <ElegantSessionList rail={makeRail(true)} />
          </TooltipProvider>,
        );
      });

      const convAvatarBefore = container.querySelector(
        '[data-testid="session-card-conv-clear"] [data-testid="session-avatar"]',
      );
      const wsAvatarBefore = container.querySelector(
        '[data-testid="session-card-ws-clear"] [data-testid="session-avatar"]',
      );
      expect(convAvatarBefore?.textContent).toBe('PO');
      expect(wsAvatarBefore?.textContent).toBe('DE');
      const portraits = container.querySelectorAll('[data-testid="session-status"] > [aria-hidden="true"]');
      expect(
        Array.from(portraits, (portrait) => portrait.nextElementSibling?.textContent ?? '').sort((a, b) =>
          a.localeCompare(b),
        ),
      ).toEqual(['Caveman', 'Ponytail']);

      await act(async () => {
        root.render(
          <TooltipProvider>
            <ElegantSessionList rail={makeRail(false)} />
          </TooltipProvider>,
        );
      });

      const convAvatarAfter = container.querySelector(
        '[data-testid="session-card-conv-clear"] [data-testid="session-avatar"]',
      );
      const wsAvatarAfter = container.querySelector(
        '[data-testid="session-card-ws-clear"] [data-testid="session-avatar"]',
      );
      expect(convAvatarAfter?.getAttribute('aria-label')).toBe('Po');
      expect(convAvatarAfter?.textContent).toBe('PO');
      expect(convAvatarAfter?.querySelector('img')).toBeNull();

      expect(wsAvatarAfter?.getAttribute('aria-label')).toBe('deploy');
      expect(wsAvatarAfter?.textContent).toBe('DE');
      expect(wsAvatarAfter?.querySelector('img')).toBeNull();
    } finally {
      await act(async () => root.unmount());
      container.remove();
      resetDashboardState();
    }
  });

  it('renders independent voicePresence without hiding idle status', () => {
    const live = railSession({
      id: 'live-1',
      name: 'Voice Session',
      voicePresence: { mode: 'live', state: 'connecting' },
    });
    const plain = railSession({ id: 'plain-voice', name: 'Quiet Session' });
    const base = templateRailStub().rail.workspaces[0]!;
    const html = renderToStaticMarkup(
      <TooltipProvider>
        <ElegantSessionList rail={templateRailStub({ workspaces: [{ ...base, sessions: [live, plain] }] }).rail} />
      </TooltipProvider>,
    );
    const liveCard = card(html, 'live-1');
    expect(liveCard).toContain('data-testid="session-voice-presence"');
    expect(liveCard).toContain('data-voice-mode="live"');
    expect(liveCard).toContain('data-voice-state="connecting"');
    expect(liveCard).toContain('Live · connecting');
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
          <ElegantSessionList rail={rail} />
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
