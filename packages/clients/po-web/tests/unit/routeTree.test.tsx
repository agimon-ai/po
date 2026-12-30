// @vitest-environment jsdom
import {
  applySessionInteractions,
  applySessionsSnapshot,
  reviveSession,
  sessionsStore,
  applyWorkspacesSnapshot,
  dashboardStateFor,
  resetSessions,
  resetWorkspaces,
  useNoSessions,
} from '@agimon-ai/po-web-dashboard';
import { createMemoryHistory, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { routeTree } from '../../src/web/routes/routeTree';

vi.mock('@agimon-ai/po-web-dashboard', async (original) => ({
  ...(await original<typeof import('@agimon-ai/po-web-dashboard')>()),
  reviveSession: vi.fn(async () => ({ ok: true })),
}));
vi.mock('@agimon-ai/po-web-dashboard/views', async (original) => ({
  ...(await original<typeof import('@agimon-ai/po-web-dashboard/views')>()),
  QuickChat: () => null,
}));

vi.mock('../../src/web/components/TemplateHost', () => ({
  TemplateHost({ missingSessionNotice }: { missingSessionNotice?: { name?: string } }) {
    const empty = useNoSessions();
    return (
      <output>
        {empty ? 'onboarding:' : 'app:'}
        {missingSessionNotice ? (missingSessionNotice.name ?? 'unknown') : 'none'}
      </output>
    );
  },
}));

const policy = dashboardStateFor<boolean | undefined>('navigation/workspaceFallback', undefined);
const host = '11111111-1111-4111-8111-111111111111';
const session = {
  id: 'one',
  name: 'First',
  workspaceId: 'studio',
  phase: 'idle',
  createdAt: '2026-01-01T00:00:00.000Z',
};

afterEach(() => {
  cleanup();
  vi.mocked(reviveSession).mockClear();
  resetSessions();
  resetWorkspaces();
  policy.setState(() => undefined);
});

async function open(path: string) {
  policy.setState(() => true);
  const history = createMemoryHistory({ initialEntries: [path] });
  const router = createRouter({ routeTree, history });
  await router.load();
  render(<RouterProvider router={router} />);
  return router;
}

it('uses the admitted parent while another host has a session, and clears the notice on leaving', async () => {
  applyWorkspacesSnapshot({ workspaces: [{ id: 'studio', name: 'Studio', root: '/studio' }] });
  applySessionsSnapshot({ sessions: [session] });
  applySessionsSnapshot({ sessions: [{ ...session, id: host + '/two', workspaceId: host + '/studio' }] }, host);
  const router = await open('/session/one');
  await screen.findByText('app:none');
  act(() => applySessionsSnapshot({ sessions: [] }));
  await waitFor(() => expect(router.history.location.pathname).toBe('/workspace/studio'));
  await screen.findByText('app:First');
  await act(() => router.navigate({ to: '/' }));
  await screen.findByText('app:none');
});

it('keeps the removed name above onboarding after aggregate last deletion', async () => {
  applySessionsSnapshot({ sessions: [session] });
  const router = await open('/session/one');
  await screen.findByText('app:none');
  act(() => applySessionsSnapshot({ sessions: [] }));
  await waitFor(() => expect(router.history.location.pathname).toBe('/'));
  await screen.findByText('onboarding:First');
});

it('does not invent a parent or open an unrelated session on an unknown deep link', async () => {
  applySessionsSnapshot({ sessions: [session] });
  const router = await open('/session/unknown');
  await waitFor(() => expect(router.history.location.pathname).toBe('/'));
  await screen.findByText('app:unknown');
});

it('does not wake the automatic Quick Chat pick', async () => {
  applySessionsSnapshot({
    sessions: [{ ...session, updatedAt: new Date().toISOString(), attach: 'attached', dormant: true }],
  });
  applySessionInteractions({ one: true });
  await open('/quick');
  await waitFor(() => expect(sessionsStore.state.activeId).toBe('one'));
  expect(sessionsStore.state.byId.one).toMatchObject({
    canInteract: true,
    attach: 'attached',
    summary: { dormant: true },
  });
  expect(reviveSession).not.toHaveBeenCalled();
});

it('wakes only the opened conversation once after interaction is granted, never on a later Stop', async () => {
  const row = { ...session, dormant: true, attach: 'attached' };
  applySessionsSnapshot({ sessions: [row, { ...row, id: 'two' }] });
  const router = await open('/session/one');
  await waitFor(() => expect(sessionsStore.state.activeId).toBe('one'));
  expect(reviveSession).not.toHaveBeenCalled();
  act(() => applySessionInteractions({ one: true, two: true }));
  await waitFor(() => expect(reviveSession).toHaveBeenCalledExactlyOnceWith('one', { silent: true }));
  act(() => applySessionsSnapshot({ sessions: [{ ...row, dormant: false }] }));
  act(() => applySessionsSnapshot({ sessions: [row] }));
  expect(reviveSession).toHaveBeenCalledOnce();
  await act(() => router.navigate({ to: '/' }));
  await act(() => router.navigate({ to: '/session/$sessionId', params: { sessionId: 'one' } }));
  await waitFor(() => expect(reviveSession).toHaveBeenCalledTimes(2));
});
