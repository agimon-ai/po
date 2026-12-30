// @vitest-environment jsdom
import type { WebTemplateRailSession } from '@agimon-ai/po-core/web';
import { TooltipProvider } from '@agimon-ai/po-web-components';
import { templateRailStub } from '@agimon-ai/po-web-dashboard/testing';
import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';

import { AdvancedSessionCard } from '../../src/extensions/(frontend)/template/_components/AdvancedSessionCard';

vi.mock('@agimon-ai/po-web-components', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agimon-ai/po-web-components')>()),
  DropdownMenuContent: ({ children }: { children: ReactNode }) => <div role="menu">{children}</div>,
  DropdownMenuItem: ({
    children,
    onSelect,
    disabled,
    ...props
  }: {
    children: ReactNode;
    onSelect?: () => void;
    disabled?: boolean;
  }) => (
    <button {...props} disabled={disabled} onClick={onSelect}>
      {children}
    </button>
  ),
  DialogContent: ({ children, ...props }: { children: ReactNode; [key: string]: unknown }) => (
    <div {...props}>{children}</div>
  ),
}));

const modeReads = vi.hoisted(() => vi.fn<(key: string) => void>());
vi.mock('@agimon-ai/po-web-dashboard', async () => {
  const { useState } = await import('react');
  return {
    // Every card render reads its mode once, so these reads count renders per card.
    useDashboardState: <T,>(key: string, initial: T) => {
      if (key.endsWith('/mode')) modeReads(key);
      const [value, setValue] = useState(initial);
      return [value, setValue, { state: value }];
    },
    CoordinatorRoleReview: ({
      sessionId,
      workspaceName,
      promote,
      write,
      close,
    }: {
      sessionId: string;
      name: string;
      workspaceName: string;
      promote: boolean;
      write: (expected: readonly string[]) => Promise<{ error: string } | undefined>;
      close: () => void;
    }) => (
      <div data-testid={`role-review-${promote ? 'promote' : 'demote'}-${sessionId}`}>
        <p>Verified impact preview for {workspaceName}</p>
        <button type="button" onClick={close}>
          Cancel
        </button>
        <button
          type="button"
          data-testid={`role-review-confirm-${sessionId}`}
          onClick={() => {
            void write([]).then((res) => {
              if (res === undefined) close();
            });
          }}
        >
          Confirm
        </button>
      </div>
    ),
  };
});

function session(id: string, overrides: Partial<WebTemplateRailSession> = {}): WebTemplateRailSession {
  return {
    id,
    name: id,
    ordinal: 1,
    active: false,
    nested: false,
    status: 'idle',
    awaitingInput: false,
    restarting: false,
    pendingSetups: [],
    ...overrides,
  };
}

function renders(id: string): number {
  return modeReads.mock.calls.filter(([key]) => key === `rail/session/${id}/mode`).length;
}

it('keeps sharing while hiding session mutations on live downgrade and restores them on grant', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const actions = {
    ...templateRailStub().rail.actions,
    renderSessionMenuItems: () => <button data-testid="share">Share session</button>,
  };
  const container = document.createElement('div');
  const root = createRoot(container);
  const show = (canInteract: boolean) =>
    act(async () =>
      root.render(
        <TooltipProvider>
          <AdvancedSessionCard session={session('view', { canInteract, groups: ['ops'] })} actions={actions} />
        </TooltipProvider>,
      ),
    );
  try {
    for (const allowed of [true, false, true]) {
      await show(allowed);
      expect(container.querySelector('[data-testid="share"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="session-groups"]')?.textContent).toContain('ops');
      for (const action of ['rename', 'restart', 'stop'])
        expect(container.querySelector(`[data-testid="session-${action}-view"]`) !== null).toBe(allowed);
      expect(container.querySelector('[data-testid="session-groups-view"]')).toBeNull();
    }
  } finally {
    await act(async () => root.unmount());
  }
});

it("renders a card again only for its own change, not another session's status or rename", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const { actions } = templateRailStub().rail;
  const container = document.createElement('div');
  const root = createRoot(container);
  const show = (sessions: WebTemplateRailSession[]) =>
    act(async () =>
      root.render(
        <TooltipProvider>
          {sessions.map((entry) => (
            <AdvancedSessionCard key={entry.id} session={entry} actions={actions} />
          ))}
        </TooltipProvider>,
      ),
    );
  try {
    const a = session('a');
    const b = session('b', { groups: ['ops'] });
    await show([a, b]);
    expect([renders('a'), renders('b')]).toEqual([1, 1]);

    const running = { ...b, status: 'running 2s' };
    await show([a, running]);
    expect([renders('a'), renders('b')]).toEqual([1, 2]);

    await show([a, running, session('c')]);
    expect([renders('a'), renders('b'), renders('c')]).toEqual([1, 2, 1]);

    const renamed = { ...running, name: 'renamed' };
    await show([a, renamed]);
    expect([renders('a'), renders('b')]).toEqual([1, 3]);
  } finally {
    await act(async () => root.unmount());
  }
});

it('updates primitive coordinator inputs even when the session object is unchanged', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const { actions } = templateRailStub().rail;
  const entry = session('memo-role');
  const root = createRoot(document.createElement('div'));
  const show = (coordinates: string, coordinatorEligible: boolean, coordinator?: string) =>
    act(async () =>
      root.render(
        <TooltipProvider>
          <AdvancedSessionCard
            session={entry}
            actions={actions}
            coordinates={coordinates}
            coordinatorEligible={coordinatorEligible}
            coordinator={coordinator}
          />
        </TooltipProvider>,
      ),
    );
  try {
    await show('Home', false);
    await show('Project', false);
    await show('Project', true);
    await show('Project', true, 'Guide');
    expect(renders(entry.id)).toBe(4);
  } finally {
    await act(async () => root.unmount());
  }
});

it('opens verified role review for promote and demote without direct unreviewed writes', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const setSessionRole = vi.fn(
    async (_id: string, _role: boolean, _expected?: readonly string[]): Promise<{ error: string } | undefined> =>
      undefined,
  );
  const actions = { ...templateRailStub().rail.actions, setSessionRole };
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const entry = session('role', { coordinatorEligible: true });
  const show = (
    overrides: Partial<WebTemplateRailSession> = {},
    coordinator?: string,
    eligible = true,
    readOnly = false,
  ) =>
    act(async () =>
      root.render(
        <TooltipProvider>
          <AdvancedSessionCard
            session={{ ...entry, ...overrides }}
            actions={actions}
            coordinates="Project"
            coordinatorEligible={eligible}
            coordinator={coordinator}
            readOnly={readOnly}
          />
        </TooltipProvider>,
      ),
    );
  const click = (id: string) =>
    act(async () => {
      const button = document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
      expect(button, id).not.toBeNull();
      button!.click();
    });
  try {
    await show();
    const roleMenu = document.querySelector('[data-testid="session-make-coordinator-role"]')?.closest('[role="menu"]');
    expect(roleMenu?.textContent).toContain('Session');
    expect(roleMenu?.textContent).not.toContain('Assistant');
    await click('session-make-coordinator-role');
    expect(setSessionRole).not.toHaveBeenCalled();
    expect(document.querySelector('[data-testid="session-promote-dialog-role"]')).not.toBeNull();
    expect(document.body.textContent).toContain('Verified impact preview for Project');
    const cancelPromote = [...document.querySelectorAll('button')].find((b) => b.textContent === 'Cancel');
    expect(cancelPromote).toBeDefined();
    await act(async () => cancelPromote!.click());
    expect(document.querySelector('[data-testid="session-promote-dialog-role"]')).toBeNull();
    expect(setSessionRole).not.toHaveBeenCalled();

    await show({ coordinator: true });
    expect(container.textContent).toContain('Coordinates Project');
    await click('session-make-regular-role');
    expect(setSessionRole).not.toHaveBeenCalled();
    expect(document.querySelector('[data-testid="session-demote-dialog-role"]')).not.toBeNull();
    expect(document.body.textContent).toContain('Verified impact preview for Project');
    const cancelDemote = [...document.querySelectorAll('button')].find((b) => b.textContent === 'Cancel');
    expect(cancelDemote).toBeDefined();
    await act(async () => cancelDemote!.click());
    expect(document.querySelector('[data-testid="session-demote-dialog-role"]')).toBeNull();

    await show({ restartBlocked: true });
    expect(container.querySelector<HTMLButtonElement>('[data-testid="session-make-coordinator-role"]')!.disabled).toBe(
      true,
    );
    for (const overrides of [{ coordinatorEligible: false }, { coordinatorEligible: undefined }]) {
      await show(overrides);
      expect(container.querySelector('[data-testid="session-make-coordinator-role"]')).toBeNull();
    }
    await show({}, undefined, true, true);
    expect(container.querySelector('[data-testid="session-make-coordinator-role"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

it('shows roles in session menus instead of card badges', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const { actions } = templateRailStub().rail;
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <TooltipProvider>
          <AdvancedSessionCard session={session('plain')} actions={actions} />
          <AdvancedSessionCard session={session('helper', { assistant: true, dormant: true })} actions={actions} />
          <AdvancedSessionCard session={session('lead', { assistant: true, coordinator: true })} actions={actions} />
        </TooltipProvider>,
      ),
    );
    const card = (id: string) => container.querySelector(`[data-testid="session-card-${id}"]`);
    expect(card('plain')?.querySelector('[data-testid="session-kind"]')).toBeNull();
    expect(card('plain')?.querySelector('[data-testid="assistant-mark"]')).toBeNull();
    expect(card('helper')?.querySelector('[data-testid="session-kind"]')).toBeNull();
    expect(container.querySelectorAll('[role="menu"]')[1]?.textContent).toContain('Assistant');
    expect(
      card('helper')?.querySelector('[data-testid="session-avatar"] [aria-label]')?.getAttribute('aria-label'),
    ).toBe('helper, assistant, dormant');
    expect(card('helper')?.querySelector('[data-testid="agent-avatar-dormant"]')).not.toBeNull();
    expect(card('lead')?.querySelector('[data-testid="session-kind"]')).toBeNull();
    expect(container.querySelectorAll('[role="menu"]')[2]?.textContent).toContain('Coordinator');
    expect(card('lead')?.querySelector('[data-testid="session-avatar"] [aria-label]')?.getAttribute('aria-label')).toBe(
      'lead, coordinator assistant',
    );
  } finally {
    await act(async () => root.unmount());
  }
});

const who = {
  name: 'Mira Alexandria Montgomery-Featherstonehaugh of the Northern Region',
  role: 'Director of International Enterprise Sales and Customer Success',
  initials: 'MA',
};

it('shows a long name and position in full to a screen reader, and initials without a picture', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const { actions } = templateRailStub().rail;
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <TooltipProvider>
          <AdvancedSessionCard
            session={session('mira', { name: 'Q3 plan', assistant: true, identity: who })}
            actions={actions}
          />
        </TooltipProvider>,
      ),
    );
    const card = container.querySelector('[data-testid="session-card-mira"]');
    expect(card?.textContent).toContain(who.name);
    expect(card?.querySelector('[data-testid="session-role"]')?.textContent).toBe(who.role);
    expect(card?.textContent).toContain(who.initials);
    // The session title moves to the name's tooltip.
    expect(card?.querySelector('[title="Q3 plan"]')?.textContent).toBe(who.name);
    expect(card?.querySelector('[data-testid="session-avatar"] [aria-label]')?.getAttribute('aria-label')).toContain(
      who.name,
    );
  } finally {
    await act(async () => root.unmount());
  }
});
