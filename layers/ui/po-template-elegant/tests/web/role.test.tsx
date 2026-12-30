// @vitest-environment jsdom
import { TooltipProvider } from '@agimon-ai/po-web-components';
import { dashboardStateFor, sessionsStore } from '@agimon-ai/po-web-dashboard';
import {
  mockStoryRequests,
  railSession,
  resetDashboardState,
  templateRailStub,
} from '@agimon-ai/po-web-dashboard/testing';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';

import { ElegantSessionCard } from '../../src/extensions/(frontend)/template/_components/ElegantSessionCard';

it.each([
  ['Session', 'Assistant'],
  ['Session', 'Coordinator'],
  ['Assistant', 'Session'],
  ['Assistant', 'Coordinator'],
  ['Coordinator', 'Session'],
  ['Coordinator', 'Assistant'],
  ['Legacy', 'Coordinator'],
  ['Legacy', 'Assistant'],
  ['Legacy', 'Session'],
])('reviews and submits %s to %s once', async (from, to) => {
  const coordinator = from === 'Coordinator' || from === 'Legacy';
  const assistant = from === 'Assistant' || from === 'Coordinator';
  const id = 'mira';
  const seat = { status: 'live', name: coordinator ? 'Mira' : 'Jo', sessionId: coordinator ? id : 'jo' };
  const previous = sessionsStore.state;
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const setSessionRole = vi.fn(async () => undefined);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  mockStoryRequests({
    'GET /api/workspace-coordination': {
      homeSeat: seat,
      workspaces: [{ id: 'home', kind: 'session', available: true, reporting: { status: 'none' } }],
      reviews: [],
    },
  });
  try {
    sessionsStore.setState((state) => ({
      ...state,
      byId: {
        [id]: {
          canInteract: true,
          attach: 'attached',
          reason: '',
          replayed: 0,
          dropped: 0,
          summary: {
            id,
            name: 'Mira',
            workspaceId: 'home',
            cwd: '/',
            createdAt: '',
            updatedAt: '',
            phase: 'idle',
            phaseSince: '',
            attach: 'attached',
            pendingMessageCount: 0,
            everPrompted: true,
            awaitingInput: false,
            pendingApprovalCount: 0,
            ...(coordinator ? { sessionProvenance: 'coordinator' as const } : {}),
            // po-assistant-terminology: ignore - legacy wire field on SessionSummarySchema
            ...(assistant ? { bot: {} } : {}),
          },
        },
      },
    }));
    dashboardStateFor('rail/session/mira/mode', 'menu').setState(() => 'menu');
    await act(async () =>
      root.render(
        <TooltipProvider>
          <ElegantSessionCard
            session={railSession({ id, name: 'Mira', coordinator, assistant, coordinatorEligible: true })}
            actions={{ ...templateRailStub().rail.actions, setSessionRole }}
            coordinates="Home"
          />
        </TooltipProvider>,
      ),
    );
    await act(async () => document.querySelector<HTMLElement>('[data-testid="session-change-role-mira"]')!.click());
    const button = (name: string) =>
      Array.from(document.querySelectorAll('button')).find((el) => el.textContent === name)!;
    expect(document.querySelector('[role="radio"][aria-checked="true"]')?.getAttribute('aria-label')).toBe(
      coordinator ? 'Coordinator' : from,
    );
    expect(button('Review change').disabled).toBe(from !== 'Legacy');
    await act(async () => document.querySelector<HTMLElement>('[role="radio"][aria-label="' + to + '"]')!.click());
    await act(async () => button('Review change').click());
    expect(setSessionRole).not.toHaveBeenCalled();
    const text = document.querySelector('[role="dialog"]')?.textContent;
    expect(text).toContain(
      coordinator === (to === 'Coordinator')
        ? 'seat will not change'
        : coordinator
          ? 'seat will be unassigned'
          : 'Mira will take this seat',
    );
    expect(text).toContain(to === 'Session' ? 'Assistant will be off' : 'Assistant will be on');
    if (from === 'Legacy') expect(text).not.toContain('Mira becomes a regular session');
    await act(async () => button('Set role to ' + to).click());
    expect(setSessionRole).toHaveBeenCalledExactlyOnceWith(
      id,
      to === 'Coordinator',
      [seat.sessionId],
      to !== 'Session',
    );
  } finally {
    await act(async () => root.unmount());
    container.remove();
    resetDashboardState();
    sessionsStore.setState(() => previous);
    mockStoryRequests();
    vi.unstubAllGlobals();
  }
});
