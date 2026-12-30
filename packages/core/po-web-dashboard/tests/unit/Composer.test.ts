import { WORKFLOW_STEP_SESSION_PROVENANCE } from '@agimon-ai/po-core/hubChannel';
// @vitest-environment jsdom
import { defineWebPlugin } from '@agimon-ai/po-core/web';
import { browserTransport } from '@agimon-ai/po-web-security/browser';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/web/stores/usePluginSlotProps', async (original) => {
  const mod = await original<typeof import('../../src/web/stores/usePluginSlotProps')>();
  return {
    ...mod,
    usePluginSlotProps: (...args: Parameters<typeof mod.usePluginSlotProps>) => {
      const props = mod.usePluginSlotProps(...args);
      return {
        ...props,
        renderSlot: (slot: string) =>
          slot === 'composer-attention'
            ? [
                createElement('i', { key: 'first', 'data-prompt': 'first' }),
                createElement('i', { key: 'other', 'data-prompt': 'other' }),
              ]
            : props.renderSlot(slot),
      };
    },
  };
});

vi.mock('../../src/web/components/PluginSurface', () => ({
  PluginSurface: () => createElement('i', { 'data-testid': 'plugin-composer-action' }),
}));

const toolPrompt = vi.hoisted(() => ({ current: null as unknown }));
vi.mock('../../src/web/stores/useToolPrompt', () => ({ useToolPrompt: () => toolPrompt.current }));
vi.mock('../../src/web/features/session/ComposerPrompt', () => ({
  ComposerPrompt: () => createElement('i', { 'data-testid': 'tool-prompt' }),
}));

const rendered = vi.hoisted(() => vi.fn());
vi.mock('../../src/web/lib/uiTrace', async (original) => ({
  ...(await original<typeof import('../../src/web/lib/uiTrace')>()),
  useRenderTrace: rendered,
}));

const uploadSessionAttachment = vi.hoisted(() => vi.fn());
vi.mock('../../src/web/lib/sessionAsset', () => ({ uploadSessionAttachment }));

import { DialogOverlay } from '../../src/web/features/dialogs/DialogOverlay';
import { SelectionBar } from '../../src/web/features/selection/SelectionBar';
import { SessionSettings } from '../../src/web/features/selection/SessionSettings';
import { Composer, addComposerFiles, readComposerFiles } from '../../src/web/features/session/Composer';
import { ComposerRailContext } from '../../src/web/features/session/ComposerRailContext';
import { mentionGroups } from '../../src/web/features/session/MentionOptions';
import { Transcript } from '../../src/web/features/session/Timeline';
import { composerKey } from '../../src/web/lib/composerCompletion';
import { HOST_SLOTS, installWebPlugins, resetWebPlugins } from '../../src/web/lib/pluginRegistry';
import { bindSessionProtocol } from '../../src/web/lib/sessionProtocolCommands';
import { bindCollaboration, currentRoom } from '../../src/web/stores/collaborationStore';
import {
  clearComposerState,
  composerStore,
  resetComposerStore,
  updateComposerState,
} from '../../src/web/stores/composerStore';
import { attachmentPrompt } from '../../src/web/stores/composerSubmissionStore';
import { railSummaries } from '../../src/web/stores/railSummaryStore';
import {
  applySessionInteractions,
  resetSessions,
  setActiveSession,
  sessionsStore,
} from '../../src/web/stores/sessionsStore';
import {
  bindSettingClient,
  applySessionLifecycle,
  dropSessionStore,
  sessionStoreFor,
} from '../../src/web/stores/sessionStore';

afterEach(() => {
  resetSessions();
  resetComposerStore();
  dropSessionStore('active-session');
  uploadSessionAttachment.mockReset();
  vi.unstubAllGlobals();
});

function attachSession(): void {
  setActiveSession('active-session');
  sessionsStore.setState((state) => ({
    ...state,
    byId: {
      'active-session': {
        summary: {
          id: 'active-session',
          name: 'session',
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
        canInteract: true,
        attach: 'attached',
        reason: '',
        replayed: 0,
        dropped: 0,
      },
    },
  }));
}

describe('Composer plugin actions', () => {
  beforeEach(attachSession);
  it('identifies the HUD recipient over a draft and reserves abort for explicit Stop', async () => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const id = 'active-session';
    const abort = vi.fn(async () => undefined);
    const release = bindSessionProtocol(id, { abort } as unknown as Parameters<typeof bindSessionProtocol>[1], vi.fn());
    sessionStoreFor(id).setState((state) => ({ ...state, streaming: true }));
    updateComposerState(id, (state) => ({ ...state, draft: 'still here' }));
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          createElement<NonNullable<Parameters<typeof Composer>[0]>>(Composer, {
            play: true,
            hudRecipient: 'Mira · Review',
          }),
        ),
      );
      const input = container.querySelector('textarea')!;
      expect(input.value).toBe('still here');
      expect(input.getAttribute('aria-label')).toContain('Mira · Review');
      const stop = container.querySelector<HTMLButtonElement>('[aria-label="Stop"]')!;
      expect(stop.title).not.toMatch(/esc/i);
      await act(async () => {
        expect(
          input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })),
        ).toBe(true);
      });
      expect(abort).not.toHaveBeenCalled();
      await act(async () => stop.click());
      expect(abort).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => root.unmount());
      release();
      container.remove();
    }
  });

  it('keeps the input and draft across Play, exposes run controls and returns focus from Actions', async () => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    const render = (play: boolean) =>
      root.render(
        createElement<NonNullable<Parameters<typeof Composer>[0]>>(Composer, {
          play,
          playControls: createElement('button', { id: 'test-model' }, 'Model'),
        }),
      );
    updateComposerState('active-session', (state) => ({ ...state, draft: 'kept draft' }));
    try {
      await act(async () => render(false));
      const input = container.querySelector('textarea')!;
      expect(container.querySelector('[aria-label="Actions"]')).toBeNull();
      await act(async () => render(true));
      expect(container.querySelector('textarea')).toBe(input);
      const trigger = container.querySelector<HTMLButtonElement>('[aria-label="Actions"]')!;
      await act(async () => trigger.click());
      expect(trigger.getAttribute('aria-expanded')).toBe('true');
      expect(document.querySelector('[data-testid="composer-file-input"]')).not.toBeNull();
      expect(document.querySelector('[data-testid="composer-queue"]')).not.toBeNull();
      const run = [...document.querySelectorAll('button')].find((button) => button.textContent === 'Run')!;
      await act(async () => run.click());
      expect(document.querySelector('#test-model')).not.toBeNull();
      const escape = async () => {
        await act(async () => {
          document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        });
      };
      await escape();
      expect(document.querySelector('#test-model')).toBeNull();
      expect(trigger.getAttribute('aria-expanded')).toBe('true');
      await escape();
      expect(trigger.getAttribute('aria-expanded')).toBe('false');
      await vi.waitFor(() => expect(document.activeElement).toBe(trigger));
      await act(async () => render(false));
      expect(container.querySelector('textarea')).toBe(input);
      expect(input.value).toBe('kept draft');
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it('opens plugin actions and menu fills together in Play overflow without duplicating them', async () => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    try {
      installWebPlugins([
        defineWebPlugin({
          id: 'play-extra',
          fills: [
            { slot: HOST_SLOTS.composerActions, id: 'extra-action', component: () => null },
            { slot: HOST_SLOTS.composerMenu, id: 'extra-menu', component: () => null },
          ],
        }),
      ]);
      await act(async () => root.render(createElement<{ play: boolean }>(Composer, { play: true })));
      const trigger = container.querySelector<HTMLButtonElement>('[aria-label="Actions"]')!;
      await act(async () => trigger.click());
      const more = [...document.querySelectorAll('button')].find((button) => button.textContent === 'More')!;
      await act(async () => more.click());
      expect(document.querySelectorAll('[data-testid="composer-actions"]')).toHaveLength(1);
      const item = document.querySelectorAll<HTMLElement>(
        '[data-testid="composer-menu-items"] [data-testid="plugin-composer-action"]',
      );
      expect(item).toHaveLength(1);
      await act(async () => item[0]!.click());
      expect(trigger.getAttribute('aria-expanded')).toBe('false');
    } finally {
      await act(async () => root.unmount());
      container.remove();
      resetWebPlugins();
    }
  });

  it('routes Retry through the live session binding and withdraws it after admission', async () => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const id = 'active-session';
    const store = sessionStoreFor(id);
    const failed = {
      id: 'failed-switch',
      phase: 'failed' as const,
      from: { mode: ['Chat'] },
      to: { mode: ['Plan'] },
      retryable: true,
    };
    store.setState((state) => ({ ...state, settingsSwitch: failed }));
    const extensionUiResponse = vi.fn(async () => undefined);
    const release = bindSessionProtocol(
      id,
      { extensionUiResponse } as unknown as Parameters<typeof bindSessionProtocol>[1],
      vi.fn(),
    );
    const container = document.createElement('div');
    const root = createRoot(container);
    try {
      await act(async () => root.render(createElement(Transcript, { store, sessionId: id, empty: null })));
      const retry = container.querySelector('button');
      expect(retry?.textContent).toBe('Retry');
      await act(async () => retry?.click());
      expect(extensionUiResponse).toHaveBeenCalledExactlyOnceWith({
        id: 'settings-switch:failed-switch',
        confirmed: true,
      });
      await act(async () =>
        store.setState((state) => ({ ...state, settingsSwitch: { ...failed, phase: 'compacting', retryable: false } })),
      );
      expect(container.querySelector('button')).toBeNull();
      expect(container.querySelector('[role="status"]')?.textContent).toContain('Compacting context');
      expect(store.state.entries).toHaveLength(0);
    } finally {
      await act(async () => root.unmount());
      release();
    }
  });
  it('mounts only the first attention fill above the composer, never while watching or blocked', () => {
    const focused = renderToStaticMarkup(createElement(Composer, {}));
    expect(focused).toContain('data-prompt="first"');
    expect(focused).not.toContain('data-prompt="other"');
    expect(focused.indexOf('data-prompt')).toBeLessThan(focused.indexOf('data-po-region="composer"'));
    expect(
      renderToStaticMarkup(createElement<{ attentionFocused: boolean }>(Composer, { attentionFocused: false })),
    ).not.toContain('data-prompt');
    sessionStoreFor('active-session').setState((state) => ({ ...state, agentLocked: true }));
    expect(renderToStaticMarkup(createElement(Composer, {}))).not.toContain('data-prompt');
  });

  it('hides the composer and an unanswered ask on downgrade or missing rights, then restores them on grant', async () => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const store = sessionStoreFor('active-session');
    const dialog = {
      id: 'view-only-ask',
      method: 'confirm' as const,
      title: 'Continue?',
      message: '',
      placeholder: '',
      options: [],
      prefill: '',
    };
    store.setState((state) => ({ ...state, dialog }));
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          createElement(
            'div',
            null,
            createElement(Composer),
            createElement(DialogOverlay),
            createElement(SelectionBar),
            createElement(SessionSettings, { onClose: () => undefined }),
          ),
        ),
      );
      expect(document.querySelector('[data-testid="dialog"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="composer-actions"]')).not.toBeNull();
      await act(async () =>
        store.setState((state) => ({
          ...state,
          settingsSwitch: {
            id: 'pending',
            phase: 'waiting',
            from: { preset: ['copilot'] },
            to: { preset: ['review'] },
            retryable: false,
          },
        })),
      );
      expect(container.querySelector('[data-testid="axis-model"]:disabled')).toBeNull();
      expect(container.querySelector('[data-testid="selection-preset"]')?.textContent).toBe('review');
      expect(container.textContent).toContain('Applies after the current step');
      expect(document.querySelector('[data-testid="dialog"]')).not.toBeNull();
      await act(async () => store.setState((state) => ({ ...state, settingsSwitch: undefined })));
      expect(container.querySelector('[data-testid="axis-model"]:disabled')).toBeNull();
      const projections: Readonly<Record<string, boolean>>[] = [
        {},
        { 'active-session': true },
        { 'active-session': false },
        { 'active-session': true },
      ];
      for (const rights of projections) {
        await act(async () => applySessionInteractions(rights));
        const allowed = rights['active-session'] === true;
        expect(document.querySelector('[data-testid="dialog"]') !== null).toBe(allowed);
        expect(container.querySelector('[data-testid="composer-actions"]') !== null).toBe(allowed);
        expect(container.querySelector('[data-testid="selection-bar"]') !== null).toBe(allowed);
        expect(container.querySelector('[data-testid="session-settings"]') !== null).toBe(allowed);
        expect(store.state.dialog).toBe(dialog);
      }
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it('keeps both surfaces in sync for three mode clicks before admission and composes domain taps', async () => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const id = 'active-session';
    const store = sessionStoreFor(id);
    const fetch = vi.spyOn(browserTransport, 'fetch').mockImplementation(async (url) => {
      if (String(url).endsWith('/options'))
        return Response.json({
          options: [
            { id: 'a', label: 'A' },
            { id: 'b', label: 'B' },
          ],
        });
      return new Promise<Response>(() => undefined);
    });
    const release = bindSettingClient(
      id,
      async () => ({ release: vi.fn() }) as unknown as Awaited<ReturnType<Parameters<typeof bindSettingClient>[1]>>,
    );
    await Promise.resolve();
    store.setState((state) => ({
      ...state,
      statuses: { 'po-domain': '' },
      modes: {
        version: 1,
        revision: 1,
        modes: [
          {
            id: 'plan',
            label: 'Plan',
            description: '',
            order: 1,
            activation: 'inactive',
            condition: 'ready',
            actions: [{ id: 'activate', label: 'Start', description: '', enabled: true, needsInput: false }],
          },
        ],
      },
    }));
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          createElement(
            'div',
            null,
            createElement(SelectionBar),
            createElement(SessionSettings, { onClose: () => undefined }),
          ),
        ),
      );
      const toggle = container.querySelector<HTMLButtonElement>('[data-testid="mode-plan"] [role="switch"]')!;
      toggle.focus();
      for (const checked of [true, false, true]) {
        await act(async () => toggle.click());
        expect(toggle.getAttribute('aria-checked')).toBe(String(checked));
        expect(document.activeElement).toBe(toggle);
        expect(container.querySelector('[data-testid="modes-summary"]')?.textContent).toBe(checked ? 'plan' : 'Modes');
      }
      expect(fetch.mock.calls.filter(([url]) => String(url).endsWith('/pick'))).toHaveLength(1);
      await act(async () =>
        container.querySelector<HTMLButtonElement>('[data-testid="settings-domains-toggle"]')!.click(),
      );
      for (const [key, values] of [
        ['a', ['a']],
        ['b', ['a', 'b']],
        ['a', ['b']],
        ['b', []],
      ] as const) {
        const button = container.querySelector<HTMLButtonElement>('[data-value="' + key + '"]')!;
        await act(async () => button.click());
        expect(store.state.settingClient?.intents.domains.values).toEqual(values);
      }
      await act(async () => release());
      expect(container.querySelector('[data-testid="axis-mode"]:disabled')).not.toBeNull();
      expect(container.textContent).toContain('Reconnect to change settings');
    } finally {
      await act(async () => root.unmount());
      container.remove();
      fetch.mockRestore();
      release();
    }
  });

  it.each([true, false])('leaves Shift+Enter to the textarea with completion open: %s', async (open) => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const id = 'active-session';
    sessionStoreFor(id).setState((state) => ({ ...state, commands: [{ name: 'compact', description: 'Compact' }] }));
    const draft = open ? '/comp' : 'draft';
    updateComposerState(id, (state) => ({ ...state, draft, caret: draft.length }));
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(createElement<{ quiet: boolean }>(Composer, { quiet: true })));
      const input = container.querySelector('textarea')!;
      expect(container.querySelector('[data-testid="composer-attach"] svg')).not.toBeNull();
      expect(!!document.querySelector('[data-testid="composer-completion"]')).toBe(open);
      const event = new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true, cancelable: true });
      await act(async () => {
        input.dispatchEvent(event);
      });
      expect(event.defaultPrevented).toBe(false);
      expect(input.value).toBe(draft);
      if (open) {
        await act(async () => {
          input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        });
        expect(input.value).toBe('/compact ');
      }
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it('submits an exact command match on Enter instead of completing it again, while Tab and partial Enter still complete', async () => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    attachSession();
    const id = 'active-session';
    const prompt = vi.fn(async () => ({ accepted: true }));
    const release = bindSessionProtocol(
      id,
      { prompt } as unknown as Parameters<typeof bindSessionProtocol>[1],
      vi.fn(),
    );
    sessionStoreFor(id).setState((state) => ({
      ...state,
      commands: [
        { name: 'profile', description: 'select a profile' },
        { name: 'profiles', description: 'list every profile' },
      ],
    }));
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    try {
      // Exact match: Enter sends '/profile' directly even with the popup open.
      updateComposerState(id, (state) => ({ ...state, draft: '/profile', caret: 8, dismissedToken: null }));
      await act(async () => root.render(createElement(Composer)));
      const input = container.querySelector('textarea')!;
      expect(document.querySelector('[data-testid="composer-completion"]')).not.toBeNull();
      await act(async () => {
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      });
      await vi.waitFor(() => expect(prompt).toHaveBeenCalledTimes(1));
      expect(prompt).toHaveBeenCalledWith(expect.objectContaining({ text: '/profile' }));

      // Exact match: Tab still completes with a trailing space.
      await act(async () => {
        updateComposerState(id, (state) => ({ ...state, draft: '/profile', caret: 8, dismissedToken: null }));
      });
      expect(document.querySelector('[data-testid="composer-completion"]')).not.toBeNull();
      await act(async () => {
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
      });
      expect(input.value).toBe('/profile ');
      expect(prompt).toHaveBeenCalledTimes(1);

      // Partial match: Enter still completes instead of sending.
      await act(async () => {
        updateComposerState(id, (state) => ({ ...state, draft: '/pro', caret: 4, dismissedToken: null }));
      });
      expect(document.querySelector('[data-testid="composer-completion"]')).not.toBeNull();
      await act(async () => {
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      });
      expect(input.value).toBe('/profile ');
      expect(prompt).toHaveBeenCalledTimes(1);
    } finally {
      release();
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it('ignores repeated click and keyup at the same caret but renders when the caret moves', async () => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    updateComposerState('active-session', (state) => ({ ...state, draft: 'draft', caret: 5 }));
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(createElement(Composer)));
      const input = container.querySelector('textarea');
      if (input === null) throw new Error('Composer input did not mount');
      rendered.mockClear();
      const previous = composerStore.state;
      await act(async () => {
        input.setSelectionRange(5, 5);
        input.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        input.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true }));
      });
      expect(composerStore.state).toBe(previous);
      expect(rendered.mock.calls.filter(([name]) => name === 'Composer')).toHaveLength(0);
      await act(async () => {
        input.setSelectionRange(2, 2);
        input.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true, key: 'ArrowLeft' }));
      });
      expect(composerStore.state['active-session']?.caret).toBe(2);
      expect(rendered.mock.calls.filter(([name]) => name === 'Composer').length).toBeGreaterThan(0);
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it('does not re-render for unrelated publications but updates the queued count', async () => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    attachSession();
    const store = sessionStoreFor('active-session');
    const container = document.createElement('div');
    const root = createRoot(container);
    try {
      await act(async () => root.render(createElement(Composer)));
      rendered.mockClear();
      await act(async () => store.setState((state) => ({ ...state, hasNewerHistory: true })));
      expect(rendered.mock.calls.filter(([name]) => name === 'Composer')).toHaveLength(0);
      await act(async () =>
        store.setState((state) => ({
          ...state,
          entries: [...state.entries, { kind: 'queued', id: 'queued', text: 'Next message' }],
        })),
      );
      expect(rendered.mock.calls.filter(([name]) => name === 'Composer').length).toBeGreaterThan(0);
      expect(container.querySelector('[data-testid="composer-queued"]')?.textContent).toContain('1 queued message');
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('renders one action surface without hiding it at either breakpoint', () => {
    const markup = renderToStaticMarkup(createElement(Composer));

    expect(markup.match(/data-testid="plugin-composer-action"/g)).toHaveLength(1);
    expect(markup).toContain('data-testid="composer-actions"');
    expect(markup).not.toMatch(/data-testid="composer-actions"[^>]*sm:hidden/);
  });

  it('keeps its horizontal inset by default and drops it inside a padded template column', () => {
    const region = (markup: string) => markup.match(/data-po-region="composer" class="([^"]*)"/)?.[1] ?? '';
    const padded = region(renderToStaticMarkup(createElement(Composer)));
    expect(padded).toContain('px-3');
    expect(padded).toContain('sm:px-5');
    const flush = region(
      renderToStaticMarkup(createElement<NonNullable<Parameters<typeof Composer>[0]>>(Composer, { inset: 'none' })),
    );
    expect(flush).toContain('px-0');
    expect(flush).not.toContain('px-3');
    expect(flush).not.toContain('sm:px-5');
  });

  function setMembers(id: string, grantActorIds: string[]) {
    railSummaries.setState(
      () =>
        new Map([
          [
            id,
            { hostMode: 'team', grantActorIds, activeActorIds: ['person'], presentActorIds: ['person'], attention: [] },
          ],
        ]),
    );
  }
  function openRoom(id: string) {
    const previous = railSummaries.state;
    setMembers(id, ['peer']);
    const release = bindCollaboration({
      sessionId: id,
      localId: id,
      data: {
        readRoom: async () => ({
          actorId: 'person',
          audienceRevision: 1,
          participationRevision: 1,
          state: 'on',
          canInteract: true,
          canOwnSession: false,
        }),
        stageHumanAttachment: vi.fn(),
        cancelHumanAttachment: vi.fn(),
        readHumanAttachment: vi.fn(),
      },
      journal: { readPeopleJournalPage: async () => ({ events: [] }) },
      delivery: {
        lookupReceipt: vi.fn(),
        postHumanMessage: vi.fn().mockResolvedValue({ status: 'admitted', eventId: 'sent', expiresAt: 42 }),
        shareHumanMessageWithAssistant: vi.fn(),
        submitArbitrated: vi.fn(),
      },
    });
    return () => {
      release();
      railSummaries.setState(() => previous);
    };
  }

  it('only offers people when another session member has access, even if offline', async () => {
    const id = 'active-session';
    const release = openRoom(id);
    try {
      await vi.waitFor(() => expect(currentRoom(id)).toBeDefined());
      const render = () =>
        renderToStaticMarkup(
          createElement<NonNullable<Parameters<typeof Composer>[0]>>(Composer, {
            quiet: true,
            destinationPortrait: (embedded) => (embedded ? 'Embedded' : 'Standalone assistant'),
          }),
        );
      setMembers(id, ['person']);
      expect(render()).toContain('Standalone assistant');
      expect(render()).not.toMatch(/Assistant \+ people|People only/);
      setMembers(id, ['peer']);
      expect(render()).toContain('Assistant + people');
      setMembers(id, []);
      expect(render()).not.toContain('Assistant + people');
      sessionStoreFor(id).setState((state) => ({ ...state, agentLocked: true }));
      expect(render()).not.toContain('Send to people');
    } finally {
      release();
    }
  });

  it('keeps plain Enter in an empty mention list but sends Ctrl+Shift+Enter to people, never to the assistant', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const id = 'active-session';
    const release = openRoom(id);
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    try {
      await vi.waitFor(() => expect(currentRoom(id)).toBeDefined());
      updateComposerState(id, (state) => ({ ...state, draft: '@nobody', caret: 7 }));
      await act(async () => root.render(createElement(Composer)));
      const input = container.querySelector('textarea')!;
      const enter = async (init: KeyboardEventInit) =>
        act(async () => {
          input.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'Enter', ...init }));
        });
      expect(document.getElementById('composer-mentions')).not.toBeNull();
      await enter({});
      expect(input.value).toBe('@nobody');
      const delivery = currentRoom(id)!.delivery;
      expect(delivery.postHumanMessage).not.toHaveBeenCalled();
      await enter({ ctrlKey: true, shiftKey: true });
      expect(delivery.postHumanMessage).toHaveBeenCalledWith(expect.objectContaining({ message: '@nobody' }));
      expect(delivery.submitArbitrated).not.toHaveBeenCalled();
      expect(input.value).toBe('');
    } finally {
      await act(async () => root.unmount());
      container.remove();
      release();
    }
  });

  it('groups settings and the portrait switcher before the message actions', async () => {
    const release = openRoom('active-session');
    try {
      await vi.waitFor(() => expect(currentRoom('active-session')).toBeDefined());
      const markup = renderToStaticMarkup(
        createElement<NonNullable<Parameters<typeof Composer>[0]>>(Composer, {
          quiet: true,
          toolbar: createElement('button', null, 'Settings'),
          destinationPortrait: (embedded) => (embedded ? 'Embedded portrait' : 'Standalone portrait'),
        }),
      );
      expect(markup).toMatch(/Embedded portrait.*Assistant \+ people.*Settings.*composer-attach/s);
      expect(markup).not.toContain('Standalone portrait');
    } finally {
      release();
    }
  });

  it('moves the rail audience into Add without losing a draft', async () => {
    const id = 'active-session';
    const release = openRoom(id);
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    try {
      await vi.waitFor(() => expect(currentRoom(id)).toBeDefined());
      updateComposerState(id, (state) => ({ ...state, draft: 'unsent' }));
      await act(async () =>
        root.render(
          createElement(
            ComposerRailContext.Provider,
            { value: true },
            createElement<{ quiet: boolean }>(Composer, { quiet: true }),
          ),
        ),
      );
      expect(container.textContent).not.toContain('Assistant + people');
      expect(container.querySelector('[data-composer-inset="none"]')).not.toBeNull();
      const attach = container.querySelector<HTMLButtonElement>('[data-testid="composer-attach"]')!;
      expect(attach.parentElement?.classList.contains('flex-wrap')).toBe(false);
      await act(async () => attach.click());
      expect(document.querySelector('[data-testid="composer-menu"]')?.textContent).toContain('Assistant + people');
      expect(container.querySelector('textarea')?.value).toBe('unsent');
    } finally {
      await act(async () => root.unmount());
      container.remove();
      release();
    }
  });

  it('keeps the People-only dock interactive under prompts and locks without exposing the assistant draft', async () => {
    const id = 'active-session';
    const release = openRoom(id);
    try {
      await vi.waitFor(() => expect(currentRoom(id)).toBeDefined());
      updateComposerState(id, (state) => ({ ...state, draft: 'unsent-assistant-text' }));
      const render = () => renderToStaticMarkup(createElement(Composer));
      expect(render()).toContain('Assistant + people');
      toolPrompt.current = { dialog: { id: 'ask' }, prompt: { component: () => null } };
      const prompt = render();
      expect(prompt).toContain('tool-prompt');
      expect(prompt).toContain('Send to people');
      expect(prompt).not.toContain('unsent-assistant-text');
      toolPrompt.current = null;
      sessionStoreFor(id).setState((state) => ({ ...state, agentLocked: true }));
      const lock = render();
      expect(lock).toContain('Send to people');
      expect(lock).not.toContain('unsent-assistant-text');
      expect(composerStore.state[id]?.draft).toBe('unsent-assistant-text');
    } finally {
      release();
      toolPrompt.current = null;
    }
  });

  it('frames a waiting tool prompt inside the composer Region at the template radius', () => {
    toolPrompt.current = { dialog: { id: 'ask' }, prompt: { component: () => null } };
    try {
      const frame = (markup: string) => markup.match(/data-testid="composer-prompt-frame" class="([^"]*)"/)?.[1] ?? '';
      const classic = renderToStaticMarkup(createElement(Composer));
      expect(classic).toContain('data-composer-shape="classic"');
      expect(classic.indexOf('data-po-region="composer"')).toBeLessThan(classic.indexOf('data-testid="tool-prompt"'));
      expect(frame(classic)).toContain('rounded-xl');
      expect(frame(classic)).toContain('bg-po-panel');
      expect(frame(classic)).not.toContain('bg-po-deep');
      const quiet = renderToStaticMarkup(
        createElement<NonNullable<Parameters<typeof Composer>[0]>>(Composer, { quiet: true, inset: 'none' }),
      );
      expect(quiet).toContain('data-composer-shape="quiet"');
      expect(quiet).toContain('data-composer-inset="none"');
      expect(frame(quiet)).toContain('rounded-2xl');
    } finally {
      toolPrompt.current = null;
    }
  });

  it('does not present pending background work as queued messages before lifecycle reconnects', () => {
    setActiveSession('active-session');
    sessionsStore.setState((state) => ({
      ...state,
      byId: {
        'active-session': {
          summary: {
            id: 'active-session',
            name: 'session',
            cwd: '/workspace',
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
            phase: 'idle',
            phaseSince: '2026-01-01T00:00:00.000Z',
            attach: 'attached',
            pendingMessageCount: 2,
            everPrompted: true,
            awaitingInput: false,
          },
          canInteract: true,
          attach: 'attached',
          reason: '',
          replayed: 0,
          dropped: 0,
        },
      },
    }));

    const markup = renderToStaticMarkup(createElement(Composer));
    expect(markup).not.toContain('data-testid="composer-queued"');
  });

  it('never offers a composer or Wake for a finished workflow step', () => {
    attachSession();
    sessionsStore.setState((state) => ({
      ...state,
      byId: {
        ...state.byId,
        'active-session': {
          ...state.byId['active-session'],
          summary: {
            ...state.byId['active-session'].summary,
            dormant: true,
            sessionProvenance: WORKFLOW_STEP_SESSION_PROVENANCE,
          },
        },
      },
    }));
    expect(renderToStaticMarkup(createElement(Composer))).toBe('');
  });

  it('keeps Abort visible and disabled until the server reports terminal ownership', () => {
    setActiveSession('active-session');
    applySessionLifecycle('active-session', {
      revision: 1,
      operation: { id: 'turn-4', kind: 'run', status: 'aborting' },
      paused: true,
      queue: [],
    });
    const aborting = renderToStaticMarkup(createElement(Composer));
    expect(aborting).toContain('data-testid="composer-abort"');
    expect(aborting).toMatch(/<button[^>]*text-po-red[^>]*data-testid="composer-abort"/);
    expect(aborting).toContain('Aborting…');
    expect(aborting).toMatch(/data-testid="composer-abort"[^>]*disabled|disabled[^>]*data-testid="composer-abort"/);
    expect(aborting).not.toContain('data-testid="composer-queued"');

    applySessionLifecycle('active-session', { revision: 2, operation: null, paused: true, queue: [] });
    const idle = renderToStaticMarkup(createElement(Composer));
    expect(idle).not.toContain('data-testid="composer-abort"');
    expect(idle).not.toContain('data-testid="composer-queued"');
  });
});

describe('Composer file attachments', () => {
  const empty = { attachments: [], nextAttachmentId: 0 };

  it('uploads a PDF and tells the agent where it was saved', async () => {
    uploadSessionAttachment.mockResolvedValue({
      path: '/host/attachments/s/u/spec.pdf',
      mimeType: 'application/pdf',
      size: 4,
    });
    const pdf = new File(['%PDF'], 'spec.pdf', { type: 'application/pdf' });

    const read = await readComposerFiles('s', [pdf], empty);

    expect(uploadSessionAttachment).toHaveBeenCalledWith('s', pdf);
    expect(read.attachmentError).toBe('');
    expect(read.attachments).toEqual([
      {
        id: 'attachment-0',
        kind: 'file',
        name: 'spec.pdf',
        size: 4,
        mimeType: 'application/pdf',
        path: '/host/attachments/s/u/spec.pdf',
      },
    ]);
    expect(attachmentPrompt('Attach this', read.attachments)).toBe(
      'Attach this\n\nAttached file "spec.pdf" (application/pdf, 4 bytes) saved at /host/attachments/s/u/spec.pdf. ' +
        'To send it to a tool\'s file parameter, pass {"path": "/host/attachments/s/u/spec.pdf"}.',
    );
  });

  it('reports a failed upload and a file over the upload limit without attaching them', async () => {
    uploadSessionAttachment.mockRejectedValue(new Error('offline'));
    const pdf = new File(['%PDF'], 'spec.pdf', { type: 'application/pdf' });
    const huge = new File([new Uint8Array(8 * 1024 * 1024 + 1)], 'huge.zip', { type: 'application/zip' });

    const read = await readComposerFiles('s', [pdf, huge], empty);

    expect(read.attachments).toEqual([]);
    expect(read.attachmentError).toBe('"spec.pdf" could not be uploaded. "huge.zip" exceeds the 8 MB file limit.');
    expect(uploadSessionAttachment).toHaveBeenCalledTimes(1);
  });

  it('keeps an image inline and adds the stored path when the upload succeeds', async () => {
    vi.stubGlobal(
      'FileReader',
      class {
        result: string | null = null;
        onload: (() => void) | null = null;
        onerror: (() => void) | null = null;
        readAsDataURL(): void {
          this.result = 'data:image/png;base64,aW1n';
          this.onload?.();
        }
      },
    );
    uploadSessionAttachment.mockResolvedValue({ path: '/host/shot.png', mimeType: 'image/png', size: 3 });
    const png = new File(['img'], 'shot.png', { type: 'image/png' });

    const read = await readComposerFiles('s', [png], empty);

    expect(read.attachments).toEqual([
      {
        id: 'attachment-0',
        kind: 'image',
        name: 'shot.png',
        size: 3,
        dataUrl: 'data:image/png;base64,aW1n',
        data: 'aW1n',
        mimeType: 'image/png',
        path: '/host/shot.png',
      },
    ]);
    expect(attachmentPrompt('', read.attachments)).toBe(
      'Please review the attached image.\n\nAttached image "shot.png" is also saved at /host/shot.png. ' +
        'To send it to a tool\'s file parameter, pass {"path": "/host/shot.png"}.',
    );
  });

  it('keeps a text file inline when its best-effort upload fails', async () => {
    uploadSessionAttachment.mockRejectedValue(new Error('offline'));
    const notes = new File(['check the retry path'], 'notes.txt', { type: 'text/plain' });

    const read = await readComposerFiles('s', [notes], empty);

    expect(read.attachmentError).toBe('');
    expect(read.attachments).toEqual([
      { id: 'attachment-0', kind: 'text', name: 'notes.txt', size: 20, content: 'check the retry path' },
    ]);
    expect(attachmentPrompt('', read.attachments)).toBe('Attached file "notes.txt":\n\ncheck the retry path');
  });
});

describe('Composer attachments staged while uploads are pending', () => {
  const pdf = (name: string) => new File(['%PDF'], name, { type: 'application/pdf' });
  const stored = (name: string) => ({ path: `/host/${name}`, mimeType: 'application/pdf', size: 4 });

  /** Each upload waits until the test releases it, in whatever order it chooses. */
  function deferUploads(): Map<string, () => void> {
    const release = new Map<string, () => void>();
    uploadSessionAttachment.mockImplementation(
      (_sessionId: string, file: File) =>
        new Promise((resolve) => release.set(file.name, () => resolve(stored(file.name)))),
    );
    return release;
  }

  it('keeps edits made meanwhile and gives concurrent batches their own ids', async () => {
    const release = deferUploads();
    updateComposerState('s', (state) => ({
      ...state,
      draft: 'first',
      attachments: [{ id: 'attachment-0', kind: 'text', name: 'old.txt', size: 3, content: 'old' }],
      nextAttachmentId: 1,
    }));

    const first = addComposerFiles('s', [pdf('a.pdf')]);
    const second = addComposerFiles('s', [pdf('b.pdf')]);
    expect(composerStore.state.s).toMatchObject({ pendingAttachments: 2, nextAttachmentId: 3 });

    updateComposerState('s', (state) => ({
      ...state,
      draft: 'typed meanwhile',
      attachments: state.attachments.filter((item) => item.id !== 'attachment-0'),
    }));
    release.get('b.pdf')?.();
    await second;
    expect(composerStore.state.s?.pendingAttachments).toBe(1);
    release.get('a.pdf')?.();
    await first;

    expect(composerStore.state.s).toMatchObject({
      draft: 'typed meanwhile',
      pendingAttachments: 0,
      attachmentError: '',
    });
    expect(composerStore.state.s?.attachments.map(({ id, name }) => [id, name])).toEqual([
      ['attachment-2', 'b.pdf'],
      ['attachment-1', 'a.pdf'],
    ]);
  });

  it('does not bring back attachments a send cleared, nor reuse their ids', async () => {
    const release = deferUploads();
    updateComposerState('s', (state) => ({
      ...state,
      attachments: [{ id: 'attachment-0', kind: 'text', name: 'sent.txt', size: 4, content: 'sent' }],
      nextAttachmentId: 1,
    }));

    const late = addComposerFiles('s', [pdf('late.pdf')]);
    clearComposerState('s');
    release.get('late.pdf')?.();
    await late;
    await addComposerFiles('s', []);

    expect(composerStore.state.s?.attachments.map(({ id, name }) => [id, name])).toEqual([
      ['attachment-1', 'late.pdf'],
    ]);
    expect(composerStore.state.s).toMatchObject({ nextAttachmentId: 2, pendingAttachments: 0 });
  });

  it('holds concurrent batches to the attachment count together', async () => {
    const release = deferUploads();
    const names = (prefix: string) => Array.from({ length: 5 }, (_, index) => `${prefix}${String(index)}.pdf`);

    const first = addComposerFiles('s', names('a').map(pdf));
    const second = addComposerFiles('s', names('b').map(pdf));
    // Uploads within one batch run one after another, so release them as they start.
    for (let index = 0; index < 5; index += 1) {
      release.get(`a${String(index)}.pdf`)?.();
      release.get(`b${String(index)}.pdf`)?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    await Promise.all([first, second]);

    expect(composerStore.state.s?.attachments).toHaveLength(8);
    expect(new Set(composerStore.state.s?.attachments.map((item) => item.id)).size).toBe(8);
    expect(composerStore.state.s?.attachmentError).toBe('Only 8 attachments are allowed.');
  });

  it('disables send and queue until pending files are staged', () => {
    attachSession();
    updateComposerState('active-session', (state) => ({ ...state, draft: 'look at this', pendingAttachments: 1 }));
    const disabledActions = () =>
      (
        renderToStaticMarkup(createElement(Composer)).match(/<button[^>]*data-testid="composer-(send|queue)"[^>]*>/g) ??
        []
      ).filter((tag) => tag.includes(' disabled=""'));

    expect(disabledActions()).toHaveLength(2);

    updateComposerState('active-session', (state) => ({ ...state, pendingAttachments: 0 }));
    expect(disabledActions()).toEqual([]);
  });
});

it('reserves five mention groups and distinguishes access from plain text in People only', () => {
  const directory = {
    access: {
      visibility: 'private' as const,
      level: 'own' as const,
      owner: { issuer: 'org', subject: 'owner' },
      view: ['one'],
      interact: [],
    },
    people: [
      { name: 'Priya', subject: 'one', email: '' },
      { name: 'Sam', subject: 'two', email: '' },
    ],
  };
  const items = (privateDraft: boolean) =>
    mentionGroups(
      '',
      privateDraft,
      directory,
      ['reviewer'],
      [{ label: 'Launch', insert: '@session:launch ' }],
      [{ label: 'notes', insert: '@notes ' }],
    );
  const choices = items(false);
  expect(choices[0]?.recipientId).toBe(JSON.stringify(['org', 'one']));
  expect(items(true)[0]?.recipientId).toBe(choices[0]?.recipientId);
  expect(choices.slice(1).every((item) => item.recipientId === undefined)).toBe(true);
  expect(choices.map((item) => item.group)).toEqual([
    'In this session',
    'Teammates (not in room)',
    'Profiles',
    'Sessions',
    'Files',
  ]);
  expect(choices[1]?.detail).toBe("Can't see this session · Mentioning never grants access · No notification sent");
  expect(choices[2]?.detail).toBe('Ask once');
  expect(choices[3]?.detail).toBe('Shares read access with the assistant');
  expect(items(true)[3]?.detail).toBe('Plain text only · No access shared');
  expect(items(true)[2]?.detail).toBe('Plain text only');
});

it('reserves exact send shortcuts before list selection and leaves IME, shift and mixed modifiers alone', () => {
  const key = (init: KeyboardEventInit, composing = false) =>
    composerKey(new KeyboardEvent('keydown', { key: 'Enter', ...init }), composing);
  for (const modifier of [{ ctrlKey: true }, { metaKey: true }]) {
    expect(key({ ...modifier, shiftKey: true }, true)).toBe('ignore');
    expect(key({ ...modifier, keyCode: 229 })).toBe('ignore');
    expect(key({ ...modifier, shiftKey: true })).toBe('people');
    expect(key(modifier)).toBe('primary');
    expect(key({ ...modifier, key: 'ArrowDown' })).toBe('ignore');
    expect(key({ ...modifier, altKey: true })).toBe('ignore');
  }
  expect(key({ ctrlKey: true, metaKey: true })).toBe('ignore');
  expect(key({ shiftKey: true })).toBe('ignore');
  expect(key({})).toBe('plain');
});
