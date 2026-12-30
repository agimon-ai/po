import { createElement, Fragment, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

const railFills = vi.hoisted(() => vi.fn((): { id: string }[] => []));
vi.mock('../../src/web/lib/pluginSlotProps', async (original) => ({
  ...(await original<object>()),
  pluginSlotFills: railFills,
}));

const navigate = vi.fn();
vi.mock('@tanstack/react-router', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useNavigate: () => navigate,
  useRouter: () => null,
  useRouterState: ({ select }: { select: (state: unknown) => unknown }) =>
    select({ location: { pathname: '/' }, matches: [] }),
}));

vi.mock('@agimon-ai/po-web-components', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  DropdownMenuItem: ({ children, asChild, ...props }: { children: ReactNode; asChild?: boolean }) =>
    asChild ? createElement(Fragment, null, children) : createElement('div', { role: 'menuitem', ...props }, children),
}));

import type { SessionSummary } from '../../src/types/hub';
import { useSessionRail } from '../../src/web/features/sessions/useSessionRail';
import { resetSessions, sessionsStore } from '../../src/web/stores/sessionsStore';

function seed(id: string, overrides: Partial<SessionSummary>): void {
  const summary: SessionSummary = {
    id,
    workspaceId: 'ws-1',
    name: id,
    cwd: '/tmp',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    phase: 'idle',
    phaseSince: '2026-01-01T00:00:00.000Z',
    attach: 'attached',
    pendingMessageCount: 0,
    everPrompted: false,
    awaitingInput: false,
    ...overrides,
  };
  sessionsStore.setState((state) => ({
    ...state,
    order: [...state.order, id],
    byId: {
      ...state.byId,
      [id]: { summary, canInteract: false, attach: 'attached', reason: '', replayed: 0, dropped: 0 },
    },
    hydrated: true,
  }));
}

function rail() {
  let value: ReturnType<typeof useSessionRail> | undefined;
  function Probe() {
    value = useSessionRail({});
    return null;
  }
  renderToStaticMarkup(createElement(Probe));
  if (value === undefined) throw new Error('rail not rendered');
  return value;
}

afterEach(() => resetSessions());

describe('the rail Organization entry', () => {
  it('keeps Plugins without a standalone Organization row', () => {
    const html = renderToStaticMarkup(createElement(Fragment, null, rail().pluginContent));
    expect(html).toContain('plugins-open');
    expect(html).not.toContain('org-chart-open');
  });
});

describe('the session kebab organization links', () => {
  it('offers a single organization action for a profiled assistant', () => {
    seed('helper', {
      // po-assistant-terminology: ignore - legacy wire field on SessionSummarySchema
      bot: { wakePeriodMs: 3_600_000 },
      profile: { name: 'scout', displayName: 'Scout' } as SessionSummary['profile'],
    });
    const html = renderToStaticMarkup(createElement(Fragment, null, rail().actions.renderSessionMenuItems('helper')));
    expect(html).toContain('Organization chart &amp; decision controls');
    expect(html).toContain('session-org-chart-helper');
    expect(html).not.toContain('session-profile-organization-');
  });

  it('offers organization for a coordinator without assistant settings', () => {
    seed('lead', { sessionProvenance: 'coordinator' });
    const html = renderToStaticMarkup(createElement(Fragment, null, rail().actions.renderSessionMenuItems('lead')));
    expect(html).toContain('session-org-chart-lead');
  });

  it('offers no organization links for an ordinary session', () => {
    seed('plain', {});
    const html = renderToStaticMarkup(createElement(Fragment, null, rail().actions.renderSessionMenuItems('plain')));
    expect(html).not.toContain('decision controls');
    expect(html).not.toContain('· Organization');
  });
});

describe('plugin apps in the session rail', () => {
  it('keeps Plugins visible and starts collapsed when apps are available', () => {
    railFills.mockReturnValueOnce([{ id: 'calendar' }]);
    const html = renderToStaticMarkup(createElement(Fragment, null, rail().pluginContent));
    expect(html).toContain('plugins-open');
    expect(html).toMatch(/<button[^>]*apps-toggle[^>]*aria-expanded="false"/);
  });

  it('omits Apps for an empty slot', () => {
    expect(renderToStaticMarkup(createElement(Fragment, null, rail().pluginContent))).not.toContain('apps-toggle');
  });
});
