// @vitest-environment jsdom
import { defineWebPlugin } from '@agimon-ai/po-core/web';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';

import { flipMode, pickMode } from '../../src/web/features/selection/selectionChoices';
import { SessionSettings } from '../../src/web/features/selection/SessionSettings';
import { installWebPlugins, resetWebPlugins } from '../../src/web/lib/pluginRegistry';
import { menuStore, resetMenuStore } from '../../src/web/stores/menuStore';
import {
  applySessionInteractions,
  applySessionsSnapshot,
  resetSessions,
  sessionsStore,
} from '../../src/web/stores/sessionsStore';
import { resetSessionStores, sessionStoreFor } from '../../src/web/stores/sessionStore';

// The command itself is not under test: only where the mode's question lands.
vi.mock('../../src/web/features/selection/selectionChoices', async (original) => ({
  ...(await original<typeof import('../../src/web/features/selection/selectionChoices')>()),
  pickMode: vi.fn(() => true),
  flipMode: vi.fn(async () => undefined),
}));

const ID = 'mode-question-session';

afterEach(() => {
  resetMenuStore();
  resetSessionStores();
  resetSessions();
  vi.unstubAllGlobals();
});

it('toggles Voice through the same mode action as other modes', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  installWebPlugins([
    defineWebPlugin({
      id: 'voice',
      modes: [{ name: 'voice', modeId: 'voice-auto', keys: 'v e', statusKey: 'po-voice' }],
    }),
  ]);
  applySessionsSnapshot({
    sessions: [
      {
        id: ID,
        name: 'Settings',
        cwd: '/workspace',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        attach: 'attached',
      },
    ],
  });
  applySessionInteractions({ [ID]: true });
  sessionsStore.setState((state) => ({ ...state, activeId: ID }));
  sessionStoreFor(ID).setState((state) => ({ ...state, statuses: { 'po-voice': '' } }));
  const container = document.createElement('div');
  const root = createRoot(container);
  const close = vi.fn();
  try {
    await act(async () => root.render(createElement(SessionSettings, { onClose: close })));
    const toggle = container.querySelector<HTMLElement>('#settings-mode-voice-auto')!;
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    await act(async () => toggle.click());
    expect(flipMode).toHaveBeenCalledWith(expect.objectContaining({ id: 'voice-auto', availability: 'off' }));
    expect(pickMode).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    resetWebPlugins();
  }
});

it('opens a mode’s question in a card beneath the switch that asked', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  applySessionsSnapshot({
    sessions: [
      {
        id: ID,
        name: 'Settings',
        cwd: '/workspace',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        attach: 'attached',
      },
    ],
  });
  applySessionInteractions({ [ID]: true });
  sessionsStore.setState((state) => ({ ...state, activeId: ID }));
  sessionStoreFor(ID).setState((state) => ({ ...state, statuses: { 'plan-mode': '', goal: '' } }));
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () => root.render(createElement(SessionSettings, { onClose: () => undefined })));
    await act(async () => container.querySelector<HTMLElement>('#settings-mode-plan')!.click());
    const dialog = {
      id: 'plan-variant',
      method: 'select' as const,
      title: 'Plan',
      message: '',
      options: ['Normal', 'Debug'],
      placeholder: '',
      prefill: '',
    };
    await act(async () => {
      sessionStoreFor(ID).setState((state) => ({ ...state, dialog }));
      menuStore.setState(() => ({ pending: null, at: 0, claimed: { dialogId: dialog.id, menu: 'mode' } }));
    });
    const card = container.querySelector('[data-testid="mode-question"]');
    expect(card?.previousElementSibling?.getAttribute('data-testid')).toBe('mode-plan');
    expect(card?.textContent).toContain('Debug');
  } finally {
    // Unmounting withdraws an open question over the session protocol, which a unit test has none of.
    await act(async () => {
      sessionStoreFor(ID).setState((state) => ({ ...state, dialog: null }));
      resetMenuStore();
    });
    await act(async () => root.unmount());
  }
});

it('shows only the active session’s Modes section after switching sessions', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const otherId = 'other-session';
  applySessionsSnapshot({
    sessions: [ID, otherId].map((id) => ({
      id,
      name: id,
      cwd: '/workspace',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      attach: 'attached',
    })),
  });
  applySessionInteractions({ [ID]: true, [otherId]: true });
  for (const id of [ID, otherId]) {
    sessionStoreFor(id).setState((state) => ({ ...state, statuses: { goal: id === ID ? 'Ship it' : '' } }));
  }
  sessionsStore.setState((state) => ({ ...state, activeId: ID }));
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () => root.render(createElement(SessionSettings, { onClose: () => undefined })));
    for (const activeId of [otherId, ID]) {
      await act(async () => sessionsStore.setState((state) => ({ ...state, activeId })));
      expect(container.querySelectorAll('[data-testid="settings-modes"]')).toHaveLength(1);
      expect(container.querySelector('#settings-mode-goal')?.getAttribute('aria-checked')).toBe(
        String(activeId === ID),
      );
    }
  } finally {
    await act(async () => root.unmount());
  }
});
