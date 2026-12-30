// @vitest-environment jsdom
import { TooltipProvider } from '@agimon-ai/po-web-components';
import { railSession, resetDashboardState, templateRailStub } from '@agimon-ai/po-web-dashboard/testing';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it } from 'vitest';

import { SessionsRoster } from '../../src/extensions/(frontend)/template/_scene/SessionsRoster';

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
          <SessionsRoster
            rail={rail}
            workspaceId={null}
            dismiss={() => undefined}
            stations={[]}
            selectedId={null}
            onSelect={() => undefined}
          />
        </TooltipProvider>,
      ),
    );
  };
  const toggle = () => container.querySelector<HTMLButtonElement>('[data-testid="session-work-toggle-owner"]')!;
  const step = () => container.querySelector('[data-testid="session-work-entry-owner/r1"]');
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
