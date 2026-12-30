// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';

import { loadSessionAvatar, readSessionIconVersion } from '../../src/web/lib/sessionAvatar';
import { applySessionsSnapshot, resetSessions, sessionsStore } from '../../src/web/stores/sessionsStore';
import { useSessionAvatars } from '../../src/web/stores/useSessionAvatars';

vi.mock('../../src/web/lib/sessionAvatar', () => ({
  loadSessionAvatar: vi.fn(async () => 'blob:portrait'),
  readSessionIconVersion: vi.fn(async () => 'v2'),
}));

it('recovers a name-only live Coordinator once without a second hub event and releases its portrait on removal', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const revoke = vi.fn();
  vi.stubGlobal(
    'URL',
    class extends URL {
      static override revokeObjectURL = revoke;
    },
  );
  const container = document.createElement('div');
  const root = createRoot(container);
  function Rail() {
    const { order, byId } = sessionsStore.state;
    return useSessionAvatars(order, byId).home ?? 'initials';
  }
  try {
    const row = {
      id: 'home',
      createdAt: '2026-12-15T22:00:00Z',
      workspaceId: 'w1',
      sessionProvenance: 'coordinator',
      profile: { name: 'po' },
      attach: 'attached',
    };
    applySessionsSnapshot({
      sessions: [
        row,
        { ...row, id: 'sleeping', dormant: true },
        { ...row, id: 'ordinary', sessionProvenance: undefined },
      ],
    });
    await act(async () => root.render(createElement(Rail)));
    expect(container.textContent).toBe('initials');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(readSessionIconVersion).toHaveBeenCalledExactlyOnceWith('home', 'w1', 'po', expect.any(AbortSignal));
    expect(loadSessionAvatar).toHaveBeenCalledExactlyOnceWith('home', 'v2', expect.any(AbortSignal));
    expect(container.textContent).toBe('blob:portrait');
    applySessionsSnapshot({ sessions: [] });
    await act(async () => root.render(createElement(Rail)));
    expect(revoke).toHaveBeenCalledWith('blob:portrait');
    expect(container.textContent).toBe('initials');
  } finally {
    await act(async () => root.unmount());
    resetSessions();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
