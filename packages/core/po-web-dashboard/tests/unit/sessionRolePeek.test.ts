// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, 'data-testid': testId }: { children?: import('react').ReactNode; 'data-testid'?: string }) =>
    createElement('a', { 'data-testid': testId }, children),
  useNavigate: () => vi.fn(),
  useRouter: () => null,
}));
const hostsRead = vi.hoisted(() => vi.fn((): unknown[] => []));
vi.mock('../../src/web/stores/coordinationStore', async (original) => ({
  ...(await original<typeof import('../../src/web/stores/coordinationStore')>()),
  useCoordinationHosts: hostsRead,
}));

import type { SessionSummary } from '../../src/types/hub';
import { SessionRolePeek } from '../../src/web/components/SessionRolePeek';
import { ComposerPortrait } from '../../src/web/features/session/quiet/ComposerPortrait';
import { TopBar } from '../../src/web/features/status/TopBar';
import type { SessionOrgSummary } from '../../src/web/lib/orgChartModel';
import { resetSessions, sessionsStore } from '../../src/web/stores/sessionsStore';

afterEach(() => {
  resetSessions();
  hostsRead.mockClear();
  document.body.innerHTML = '';
});

const summary: SessionOrgSummary = {
  role: 'workspace-coordinator',
  hostId: 'local',
  workspaceId: 'repo',
  upstream: { label: 'Home', home: true },
  downstream: { count: 2, labels: ['docs', 'mobile'] },
  decisionBoundaryPreview: 'Ask before billing changes.',
};

describe('SessionRolePeek', () => {
  it('names the role and shows reports-to, coordinates, boundary and both links when open', () => {
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    act(() =>
      root.render(
        createElement(SessionRolePeek, {
          kind: 'coordinator',
          summary,
          open: true,
          canvasLink: createElement('a', { href: '#c' }, 'Open in organization canvas'),
          profileLink: createElement('a', { href: '#p' }, 'Ada · Organization'),
        }),
      ),
    );
    const peek = document.querySelector('[data-testid="hierarchy-peek"]')!;
    expect(document.querySelector('[data-testid="session-role"]')?.getAttribute('aria-label')).toContain(
      'Coordinator assistant',
    );
    expect(peek.querySelector('[data-testid="hierarchy-peek-upstream"]')?.textContent).toBe('Home');
    expect(peek.querySelector('[data-testid="hierarchy-peek-downstream"]')?.textContent).toBe('docs, mobile');
    expect(peek.querySelector('[data-testid="hierarchy-peek-boundary"]')?.textContent).toBe(
      'Ask before billing changes.',
    );
    expect(peek.textContent).toContain('Open in organization canvas');
    expect(peek.textContent).toContain('Ada · Organization');
    act(() => root.unmount());
  });

  it('labels a closed assistant role as plain text, with no pill and no peek until opened', () => {
    const markup = renderToStaticMarkup(createElement(SessionRolePeek, { kind: 'assistant' }));
    expect(markup).toContain('data-kind="assistant"');
    expect(markup).toContain('Assistant');
    expect(markup).not.toContain('rounded-full');
    expect(markup).not.toContain('hierarchy-peek');
  });
});

function focus(summary: Partial<SessionSummary>): void {
  sessionsStore.setState((state) => ({
    ...state,
    activeId: 'focused',
    byId: {
      ...state.byId,
      focused: {
        summary: {
          id: 'focused',
          name: 'Focused',
          updatedAt: '2026-10-24T00:00:00.000Z',
          ...summary,
        } as SessionSummary,
        canInteract: true,
        attach: 'attached',
        reason: '',
        replayed: 0,
        dropped: 0,
      },
    },
  }));
}

describe('session role placement', () => {
  it('keeps the top bar free of a role badge, even for an assistant', () => {
    // po-assistant-terminology: ignore - summary.bot is the Tier 5 wire field that marks an assistant session.
    focus({ workspaceId: 'repo', bot: {} });
    const markup = renderToStaticMarkup(createElement(TopBar));
    expect(markup).not.toContain('session-role');
    expect(markup).not.toContain('session-kind-badge');
  });

  it('shows plain text in the composer for a normal session', () => {
    focus({ workspaceId: 'repo' });
    const markup = renderToStaticMarkup(createElement(ComposerPortrait));
    expect(markup).toContain('Assistant');
    expect(markup).not.toContain('session-role');
  });

  it('names a coordinator in the composer', () => {
    focus({ workspaceId: 'repo', sessionProvenance: 'coordinator' });
    const markup = renderToStaticMarkup(createElement(ComposerPortrait));
    expect(markup).toContain('data-kind="coordinator"');
    expect(markup).toContain('Coordinator');
  });

  it('opens the peek from the composer and reads the organization only while it is open', async () => {
    // po-assistant-terminology: ignore - summary.bot is the Tier 5 wire field that marks an assistant session.
    focus({ workspaceId: 'repo', bot: {}, profile: { name: 'ada', displayName: 'Ada' } as SessionSummary['profile'] });
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => root.render(createElement(ComposerPortrait)));
    const role = container.querySelector('[data-testid="session-role"]') as HTMLButtonElement;
    expect(role.dataset.kind).toBe('assistant');
    expect(hostsRead).not.toHaveBeenCalled();
    await act(async () => role.click());
    expect(hostsRead).toHaveBeenCalled();
    expect(document.querySelector('[data-testid="hierarchy-peek"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="hierarchy-peek-canvas"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="hierarchy-peek-profile-organization"]')?.textContent).toContain(
      'Ada · Organization',
    );
    await act(async () => root.unmount());
  });
});
