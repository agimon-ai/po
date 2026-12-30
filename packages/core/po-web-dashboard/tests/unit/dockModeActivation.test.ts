// @vitest-environment jsdom
import { defineWebPlugin } from '@agimon-ai/po-core/web';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';

import { ActivityDock } from '../../src/web/features/activity/ActivityDock';
import { activateWebPluginSession, installSessionWebPlugins, resetWebPlugins } from '../../src/web/lib/pluginRegistry';
import { applySessionsSnapshot, resetSessions, setActiveSession } from '../../src/web/stores/sessionsStore';
import { dropSessionStore, sessionStoreFor, setSessionStreamed } from '../../src/web/stores/sessionStore';
import { setDockTab, uiStore } from '../../src/web/stores/uiStore';
import { usePluginSlotProps } from '../../src/web/stores/usePluginSlotProps';

it('exposes only the real registered modes, preserving unknown versus absent', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const id = 'registered-modes';
  const container = document.createElement('div');
  const mounted = createRoot(container);
  function Probe() {
    const props = usePluginSlotProps(id);
    return createElement(
      'span',
      null,
      JSON.stringify({ registered: props.registeredModes, active: props.activeModes }),
    );
  }
  try {
    await act(async () => mounted.render(createElement(Probe)));
    expect(JSON.parse(container.textContent!)).not.toHaveProperty('registered');
    await act(async () =>
      sessionStoreFor(id).setState((state) => ({
        ...state,
        modes: {
          version: 1,
          revision: 1,
          modes: [
            {
              id: 'voice-auto',
              label: 'Voice',
              description: '',
              order: 0,
              activation: 'inactive',
              condition: 'ready',
              actions: [],
            },
          ],
        },
      })),
    );
    expect(JSON.parse(container.textContent!)).toEqual({ registered: ['voice-auto'], active: [] });
    await act(async () =>
      sessionStoreFor(id).setState((state) => ({
        ...state,
        modes: { version: 1, revision: 2, modes: [] },
      })),
    );
    expect(JSON.parse(container.textContent!)).toEqual({ registered: [], active: [] });
  } finally {
    await act(async () => mounted.unmount());
    dropSessionStore(id);
    vi.unstubAllGlobals();
  }
});

it('keeps Activity selected when a required mode is re-enabled after disabling its selected face', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  const id = 'dock-mode-toggle';
  const priorUi = uiStore.state;
  const container = document.createElement('div');
  const mounted = createRoot(container);
  const update = (activation: 'active' | 'inactive') =>
    sessionStoreFor(id).setState((state) => ({
      ...state,
      modes: {
        version: 1,
        revision: 1,
        modes: [{ id: 'help', label: 'Help', description: '', order: 0, activation, condition: 'ready', actions: [] }],
      },
    }));
  try {
    applySessionsSnapshot({
      sessions: [
        {
          id,
          name: id,
          cwd: '/workspace',
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
          phase: 'idle',
          phaseSince: '2026-01-01T00:00:00.000Z',
          attach: 'attached',
          pendingMessageCount: 0,
          everPrompted: true,
          awaitingInput: false,
        },
      ],
    });
    setActiveSession(id);
    installSessionWebPlugins(id, [
      defineWebPlugin({
        id: 'help',
        session: {
          dockFaces: [
            {
              id: 'help',
              label: 'Help',
              requiredMode: 'help',
              icon: () => createElement('svg'),
              panel: () => createElement('div', null, 'Help panel'),
            },
          ],
        },
      }),
    ]);
    activateWebPluginSession(id);
    setSessionStreamed(id, true);
    update('active');
    await act(async () =>
      mounted.render(createElement(ActivityDock, { onClose: () => undefined, onOpenContent: () => undefined })),
    );
    await act(async () => setDockTab(id, 'help'));
    expect(container.querySelector('[data-testid="dock-tab-help"]')?.getAttribute('data-active')).toBe('true');
    await act(async () => update('inactive'));
    expect(container.querySelector('[data-testid="dock-tab-activity"]')?.getAttribute('data-active')).toBe('true');
    await act(async () => update('active'));
    expect(container.querySelector('[data-testid="dock-tab-activity"]')?.getAttribute('data-active')).toBe('true');
  } finally {
    await act(async () => mounted.unmount());
    setSessionStreamed(id, false);
    dropSessionStore(id);
    resetSessions();
    resetWebPlugins();
    uiStore.setState(() => priorUi);
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
