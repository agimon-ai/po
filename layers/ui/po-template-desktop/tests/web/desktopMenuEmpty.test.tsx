import { TooltipProvider } from '@agimon-ai/po-web-components';
import { dashboardStateFor, railSummaries } from '@agimon-ai/po-web-dashboard';
// @vitest-environment jsdom
import { railSession, templateRailStub } from '@agimon-ai/po-web-dashboard/testing';
import { resetDashboardState } from '@agimon-ai/po-web-dashboard/testing';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { DesktopMenu } from '../../src/extensions/(frontend)/template/_components/DesktopMenu';

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  resetDashboardState();
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  resetDashboardState();
});

const button = (label: string) =>
  [...container.querySelectorAll('button')].find((entry) => entry.textContent === label);

it('offers Add workspace and a folderless session from the empty menu, closing the menu after each', async () => {
  const fixture = templateRailStub();
  const onClose = vi.fn();
  await act(async () =>
    root.render(
      <TooltipProvider>
        <DesktopMenu rail={{ ...fixture.rail, workspaces: [] }} onHome={() => undefined} onClose={onClose} />
      </TooltipProvider>,
    ),
  );
  expect(container.textContent).toContain('Nothing here yet');
  await act(async () => button('Add workspace')!.click());
  await act(async () => button('Start a session without a folder')!.click());
  expect(fixture.actions).toEqual([
    { action: 'openAddWorkspace', args: [] },
    { action: 'createGeneralSession', args: [] },
  ]);
  expect(onClose).toHaveBeenCalledTimes(2);
});

it('clears a search that matches no session', async () => {
  const { rail } = templateRailStub();
  await act(async () =>
    root.render(
      <TooltipProvider>
        <DesktopMenu rail={rail} onHome={() => undefined} onClose={() => undefined} />
      </TooltipProvider>,
    ),
  );
  const input = container.querySelector<HTMLInputElement>('input[aria-label="Search sessions or groups"]')!;
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  await act(async () => {
    setValue.call(input, 'zzz-nothing');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const noMatch = container.querySelector('[data-testid="desktop-menu-no-match"]');
  expect(noMatch?.textContent).toContain('No session matches “zzz-nothing”');
  await act(async () =>
    container.querySelector<HTMLButtonElement>('[data-testid="desktop-menu-clear-search"]')!.click(),
  );
  expect(input.value).toBe('');
  expect(container.querySelector('[data-testid="desktop-menu-no-match"]')).toBeNull();
  const firstSession = rail.workspaces.flatMap((workspace) => workspace.sessions)[0]!;
  expect(container.querySelector(`[data-testid="desktop-menu-session-${firstSession.id}"]`)).not.toBeNull();
});

it('matches NFC-normalized group names across workspaces, folded workflow steps, and hosts with coarse-pointer targets', async () => {
  const fixture = templateRailStub();
  const hostA = '11111111-1111-4111-8111-111111111111';
  const hostB = '22222222-2222-4222-8222-222222222222';
  const parentStep = railSession({
    id: `${hostA}/wf-parent`,
    name: 'deploy pipeline',
    groups: ['infra'],
  });
  const childStep = railSession({
    id: `${hostA}/wf-step`,
    name: 'lint step',
    groups: ['caf\u00e9'],
    parentId: `${hostA}/wf-parent`,
    provenance: 'workflow',
  });
  const hostASession = railSession({
    id: `${hostA}/alpha`,
    name: 'alpha review',
    groups: ['review'],
  });
  const hostBSession = railSession({
    id: `${hostB}/beta`,
    name: 'beta work',
    groups: ['review'],
  });
  const baseWs = fixture.rail.workspaces[0]!;
  const rail = {
    ...fixture.rail,
    workspaces: [
      {
        ...baseWs,
        id: `${hostA}/ws-1`,
        name: 'Studio Repo',
        active: true,
        host: { id: hostA, label: 'Studio Mac', online: true },
        sessions: [parentStep, childStep, hostASession],
      },
      {
        ...baseWs,
        id: `${hostB}/ws-2`,
        name: 'Travel Repo',
        active: false,
        host: { id: hostB, label: 'Travel Mac', online: true },
        sessions: [hostBSession],
      },
    ],
  };

  await act(async () =>
    root.render(
      <TooltipProvider>
        <DesktopMenu rail={rail} onHome={() => undefined} onClose={() => undefined} />
      </TooltipProvider>,
    ),
  );

  // Coarse-pointer 44x44 sizing on kebab trigger and non-overlapping sibling padding.
  const rowBtn = container.querySelector<HTMLButtonElement>(`[data-testid="desktop-menu-session-${hostA}/alpha"]`)!;
  const kebabBtn = container.querySelector<HTMLButtonElement>(
    `[data-testid="desktop-menu-session-actions-${hostA}/alpha"]`,
  )!;
  expect(rowBtn.className).toContain('[@media(pointer:coarse)]:pr-14');
  expect(kebabBtn.className).toContain('[@media(pointer:coarse)]:min-h-11');
  expect(kebabBtn.className).toContain('[@media(pointer:coarse)]:min-w-11');

  const input = container.querySelector<HTMLInputElement>('input[aria-label="Search sessions or groups"]')!;
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;

  // Decomposed Unicode query matches composed group on a folded workflow child and keeps parent row visible.
  await act(async () => {
    setValue.call(input, 'cafe\u0301');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(container.querySelector(`[data-testid="desktop-menu-session-${hostA}/wf-parent"]`)).not.toBeNull();
  expect(container.querySelector(`[data-testid="desktop-menu-session-${hostA}/alpha"]`)).toBeNull();

  // Duplicate group name matches sessions on both hosts without dropping either host's workspace.
  await act(async () => {
    setValue.call(input, 'review');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(container.querySelector(`[data-testid="desktop-menu-session-${hostA}/alpha"]`)).not.toBeNull();
  expect(container.querySelector(`[data-testid="desktop-menu-session-${hostB}/beta"]`)).not.toBeNull();
  expect(container.textContent).toContain('Studio Repo');
  expect(container.textContent).toContain('Travel Repo');
});

it('moves pinned sessions to the top Pinned section when search is empty and searches them normally when filtering', async () => {
  const fixture = templateRailStub();
  const pinned = railSession({ id: 'pinned-1', name: 'Deploy', pinned: true, pinEligible: true });
  const plain = railSession({ id: 'plain-1', name: 'Other', pinned: false, pinEligible: true });
  const onClose = vi.fn();
  const rail = {
    ...fixture.rail,
    workspaces: [{ ...fixture.rail.workspaces[0]!, name: 'Alpha', sessions: [pinned, plain] }],
    pinnedSessions: [{ session: pinned, workspaceName: 'Alpha' }],
  };

  await act(async () =>
    root.render(
      <TooltipProvider>
        <DesktopMenu rail={rail} onHome={() => undefined} onClose={onClose} />
      </TooltipProvider>,
    ),
  );

  const pinnedSection = container.querySelector('[data-testid="pinned-sessions-section"]');
  expect(pinnedSection).not.toBeNull();
  expect(pinnedSection?.querySelector('[data-testid="desktop-menu-session-pinned-1"]')).not.toBeNull();
  expect(container.querySelectorAll('[data-testid="desktop-menu-session-pinned-1"]')).toHaveLength(1);

  await act(async () => {
    container.querySelector<HTMLButtonElement>('[data-testid="desktop-menu-session-pinned-1"]')?.click();
  });
  expect(fixture.actions).toContainEqual({ action: 'openSession', args: ['pinned-1'] });
  expect(onClose).toHaveBeenCalledTimes(1);

  const input = container.querySelector<HTMLInputElement>('input[aria-label="Search sessions or groups"]')!;
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  await act(async () => {
    setValue.call(input, 'Deploy');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(container.querySelector('[data-testid="pinned-sessions-section"]')).toBeNull();
  expect(container.querySelectorAll('[data-testid="desktop-menu-session-pinned-1"]')).toHaveLength(1);
});

it('renders paused workflow with static blue icon (no spinner) and a count of its folded work', async () => {
  const fixture = templateRailStub();
  const pausedOwner = {
    ...fixture.rail.workspaces[0]!.sessions[0]!,
    id: 'wf-paused',
    name: 'Release pipeline',
    status: 'workflow paused · migrate',
    statusTone: 'paused' as const,
    running: false,
    awaitingInput: false,
  };
  const stepA = {
    ...fixture.rail.workspaces[0]!.sessions[0]!,
    id: 'step-a',
    name: 'approve · deploy',
    nested: true,
    parentId: 'wf-paused',
    provenance: 'workflow',
    status: 'waiting for approval',
    awaitingInput: true,
    waitingCount: 1,
  };
  const stepB = {
    ...fixture.rail.workspaces[0]!.sessions[0]!,
    id: 'step-b',
    name: 'build · release',
    nested: true,
    parentId: 'wf-paused',
    provenance: 'workflow',
    status: 'running',
    running: true,
  };
  const rail = {
    ...fixture.rail,
    workspaces: [{ ...fixture.rail.workspaces[0]!, sessions: [pausedOwner, stepA, stepB] }],
  };
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <TooltipProvider>
          <DesktopMenu rail={rail} onHome={() => undefined} onClose={() => undefined} />
        </TooltipProvider>,
      ),
    );
    const ownerRow = container.querySelector('[data-testid="desktop-menu-session-wf-paused"]')!;
    const toggle = container.querySelector('[data-testid="session-work-toggle-wf-paused"]')!;
    expect(toggle.textContent).toContain('2 sub sessions');
    expect(toggle.textContent).toContain('1 waiting');
    expect(ownerRow.innerHTML).toContain('bg-po-tint-blue');
    expect(ownerRow.innerHTML).not.toContain('animate-spin');
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

it('keeps folded workflow descendants owned by a pinned coordinator without stranding them below', async () => {
  const fixture = templateRailStub();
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
  const rail = {
    ...fixture.rail,
    workspaces: [
      {
        ...fixture.rail.workspaces[0]!,
        id: 'ws-alpha',
        name: 'Alpha',
        sessions: [coord, directStep, stepGrandchild, viaStepChild, directFork],
      },
    ],
    pinnedSessions: [{ session: coord, workspaceName: 'Alpha' }],
  };

  await act(async () =>
    root.render(
      <TooltipProvider>
        <DesktopMenu rail={rail} onHome={() => undefined} onClose={() => undefined} />
      </TooltipProvider>,
    ),
  );
  const pinnedSection = container.querySelector('[data-testid="pinned-sessions-section"]')!;
  expect(pinnedSection.querySelector('[data-testid="desktop-menu-session-coord-1"]')).not.toBeNull();
  expect(container.querySelector('[data-testid="desktop-menu-session-step-direct"]')).toBeNull();
  expect(container.querySelector('[data-testid="desktop-menu-session-step-grandchild"]')).toBeNull();
  expect(container.querySelector('[data-testid="desktop-menu-session-via-step-child"]')).toBeNull();
  expect(container.querySelector('[data-testid="desktop-menu-session-direct-fork"]')).toBeNull();

  await act(async () => {
    dashboardStateFor<readonly string[]>('rail/workflow-steps-expanded', []).setState(() => ['coord-1']);
  });
  for (const id of ['coord-1', 'step-direct', 'step-grandchild', 'via-step-child', 'direct-fork']) {
    expect(container.querySelectorAll(`[data-testid="desktop-menu-session-${id}"]`)).toHaveLength(1);
    expect(pinnedSection.querySelector(`[data-testid="desktop-menu-session-${id}"]`)).not.toBeNull();
  }

  // Searching for a deeper folded descendant brings in its pinned Coordinator owner even though Pinned hides during search.
  const search = container.querySelector<HTMLInputElement>('input[aria-label="Search sessions or groups"]')!;
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    setter.call(search, 'reparented worktree');
    search.dispatchEvent(new Event('input', { bubbles: true }));
    search.dispatchEvent(new Event('change', { bubbles: true }));
  });
  expect(container.querySelector('[data-testid="pinned-sessions-section"]')).toBeNull();
  expect(container.querySelectorAll('[data-testid="desktop-menu-session-coord-1"]')).toHaveLength(1);
  expect(container.querySelectorAll('[data-testid="desktop-menu-session-via-step-child"]')).toHaveLength(1);
});

it('pins workspace and Home coordinators across views without a false empty state and searches by name or group', async () => {
  const fixture = templateRailStub();
  const base = fixture.rail.workspaces[0]!;
  const wsCoord = railSession({
    id: 'ws-coord',
    name: 'Release Lead',
    coordinator: true,
    coordinatorEligible: true,
    groups: ['ops'],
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
  const rail = {
    ...fixture.rail,
    workspaces: [
      { ...base, id: 'ws-home', kind: 'session' as const, name: 'Home', sessions: [homeCoord] },
      { ...base, id: 'ws-alpha', name: 'Alpha', sessions: [wsCoord, plain] },
    ],
    pinnedSessions: [{ session: homeCoord }, { session: wsCoord, workspaceName: 'Alpha' }],
  };

  for (const view of ['workspaces', 'sessions'] as const) {
    await act(async () => {
      dashboardStateFor<'workspaces' | 'sessions'>('rail/session-view', 'workspaces').setState(() => view);
      root.render(
        <TooltipProvider>
          <DesktopMenu rail={rail} onHome={() => undefined} onClose={() => undefined} />
        </TooltipProvider>,
      );
    });
    const pinnedSection = container.querySelector('[data-testid="pinned-sessions-section"]')!;
    expect(pinnedSection).not.toBeNull();
    expect(pinnedSection.querySelector('[data-testid="desktop-menu-session-ws-coord"]')).not.toBeNull();
    expect(pinnedSection.querySelector('[data-testid="desktop-menu-session-home-coord"]')).not.toBeNull();
    expect(container.querySelectorAll('[data-testid="desktop-menu-session-ws-coord"]')).toHaveLength(1);
    expect(container.querySelectorAll('[data-testid="desktop-menu-session-home-coord"]')).toHaveLength(1);
    expect(container.querySelector('[data-testid="desktop-menu-session-actions-ws-coord"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="desktop-menu-session-actions-home-coord"]')).not.toBeNull();
    expect(pinnedSection.querySelector('[data-testid="desktop-menu-session-home-coord"]')?.textContent).not.toContain(
      'Alpha',
    );
  }

  // Search by name and by group hides Pinned, shows one Coordinator match, and clearing restores Pinned.
  const input = container.querySelector<HTMLInputElement>('input[aria-label="Search sessions or groups"]')!;
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  for (const term of ['Release Lead', 'ops']) {
    await act(async () => {
      setValue.call(input, term);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(container.querySelector('[data-testid="pinned-sessions-section"]')).toBeNull();
    expect(container.querySelectorAll('[data-testid="desktop-menu-session-ws-coord"]')).toHaveLength(1);
  }
  await act(async () => {
    setValue.call(input, '');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(container.querySelector('[data-testid="pinned-sessions-section"]')).not.toBeNull();
  expect(container.querySelectorAll('[data-testid="desktop-menu-session-ws-coord"]')).toHaveLength(1);

  // Pinning the only session must not render a false empty state.
  const soloRail = {
    ...fixture.rail,
    workspaces: [{ ...base, id: 'ws-alpha', name: 'Alpha', sessions: [wsCoord] }],
    pinnedSessions: [{ session: wsCoord, workspaceName: 'Alpha' }],
  };
  await act(async () =>
    root.render(
      <TooltipProvider>
        <DesktopMenu rail={soloRail} onHome={() => undefined} onClose={() => undefined} />
      </TooltipProvider>,
    ),
  );
  expect(container.querySelector('[data-testid="pinned-sessions-section"]')).not.toBeNull();
  expect(container.textContent).not.toContain('Nothing here yet');
});

it('marks assistant and coordinator rows in the menu and leaves an ordinary session unbadged', async () => {
  const fixture = templateRailStub();
  const baseWs = fixture.rail.workspaces[0]!;
  const rail = {
    ...fixture.rail,
    workspaces: [
      {
        ...baseWs,
        sessions: [
          railSession({ id: 'unassigned', name: 'skydive', status: 'idle' }),
          railSession({ id: 'plain', name: 'plain chat', profile: { name: 'tuck', label: 'Tuck', initials: 'TU' } }),
          railSession({ id: 'helper', name: 'helper', assistant: true }),
          railSession({ id: 'lead', name: 'lead', assistant: true, coordinator: true }),
        ],
      },
    ],
  };
  await act(async () =>
    root.render(
      <TooltipProvider>
        <DesktopMenu rail={rail} onHome={() => undefined} onClose={() => undefined} />
      </TooltipProvider>,
    ),
  );
  const row = (id: string) => container.querySelector(`[data-testid="desktop-menu-session-${id}"]`);
  expect(row('plain')?.querySelector('[data-testid="session-kind"]')).toBeNull();
  expect(row('plain')?.querySelector('[data-testid="assistant-mark"]')).toBeNull();
  expect(row('helper')?.querySelector('[data-testid="session-kind"]')?.textContent).toBe('Assistant');
  expect(row('helper')?.querySelector('[data-testid="assistant-mark"]')).toBeNull();
  expect(row('helper')?.querySelector('[data-slot="avatar"]')?.classList.contains('size-9')).toBe(true);
  expect(row('plain')?.querySelector('[data-slot="avatar"]')?.classList.contains('size-4')).toBe(true);
  expect(row('unassigned')?.querySelector('[data-slot="avatar"]')).toBeNull();
  expect(row('unassigned')?.textContent).toContain('skydiveidle');
  expect(row('plain')?.textContent).toContain('Tuck · ');
  expect(row('lead')?.querySelector('[data-testid="session-kind"]')?.textContent).toBe('Coordinator');
  const original = railSummaries.state;
  const summary = { hostMode: 'team' as const, activeActorIds: [], presentActorIds: [], attention: [] };
  const headings = () => Array.from(container.querySelectorAll('h3'), (node) => node.textContent);
  try {
    for (const grantActorIds of [[], ['reader'], undefined]) {
      await act(async () => {
        railSummaries.setState(
          () =>
            new Map([
              ['unassigned', { ...summary, grantActorIds: [] }],
              ['plain', { ...summary, grantActorIds }],
              ['helper', { ...summary, grantActorIds: [] }],
              ['lead', { ...summary, grantActorIds: [] }],
            ]),
        );
      });
      expect(headings()).toEqual(grantActorIds?.length ? ['Personal', 'Shared'] : []);
    }
  } finally {
    await act(async () => {
      railSummaries.setState(() => original);
    });
  }
});

const who = {
  name: 'Mira Alexandria Montgomery-Featherstonehaugh of the Northern Region',
  role: 'Director of International Enterprise Sales and Customer Success',
  initials: 'MA',
};

it('shows a long name and position in full to a screen reader, and initials without a picture', async () => {
  const fixture = templateRailStub();
  const sessions = [railSession({ id: 'mira', name: 'Q3 plan', assistant: true, identity: who })];
  const rail = { ...fixture.rail, workspaces: [{ ...fixture.rail.workspaces[0]!, sessions }] };
  await act(async () =>
    root.render(
      <TooltipProvider>
        <DesktopMenu rail={rail} onHome={() => undefined} onClose={() => undefined} />
      </TooltipProvider>,
    ),
  );
  const row = container.querySelector('[data-testid="desktop-menu-session-mira"]');
  expect(row?.textContent).toContain(who.name);
  expect(row?.querySelector('[data-testid="session-kind"]')?.textContent).toBe(who.role);
  expect(row?.textContent).toContain(who.initials);
});

it("opens and closes a session's work with its one toggle, whatever the work is doing", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  resetDashboardState();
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
          <DesktopMenu rail={rail} onHome={() => undefined} onClose={() => undefined} />
        </TooltipProvider>,
      ),
    );
  };
  const toggle = () => container.querySelector<HTMLButtonElement>('[data-testid="session-work-toggle-owner"]')!;
  const step = () => container.querySelector('[data-testid="desktop-menu-session-step"]');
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
    resetDashboardState();
  }
});
