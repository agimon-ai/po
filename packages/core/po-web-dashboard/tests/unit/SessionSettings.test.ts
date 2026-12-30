import { Sheet } from '@agimon-ai/po-web-components';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { SelectionBar } from '../../src/web/features/selection/SelectionBar';
import { modelChoices } from '../../src/web/features/selection/selectionChoices';
import { SessionSettings } from '../../src/web/features/selection/SessionSettings';
import { SessionRecovery } from '../../src/web/features/session/SwitchNotice';
import type { DialogRequest } from '../../src/web/lib/sessionModel';
import { tierModelRefs } from '../../src/web/lib/sessionSelectionApi';
import { menuStore, resetMenuStore } from '../../src/web/stores/menuStore';
import {
  applySessionInteractions,
  applySessionsSnapshot,
  resetSessions,
  sessionsStore,
} from '../../src/web/stores/sessionsStore';
import { resetSessionStores, sessionStoreFor } from '../../src/web/stores/sessionStore';
import * as wakeStore from '../../src/web/stores/useAssistantWake';

const ID = 'settings-session';

const domains: DialogRequest = {
  id: 'domains-dialog',
  method: 'select',
  title: 'Domains',
  message: '',
  options: ['[x] development', '[ ] research'],
  placeholder: '',
  prefill: '',
};

function render(
  dialog: DialogRequest | null,
  menu = 'domains',
  extra: Record<string, string> = {},
  options: { name?: string; inSheet?: boolean } = {},
): string {
  applySessionsSnapshot({
    sessions: [
      {
        id: ID,
        name: options.name ?? 'Settings',
        cwd: '/workspace',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        attach: 'attached',
      },
    ],
  });
  applySessionInteractions({ [ID]: true });
  sessionsStore.setState((state) => ({ ...state, activeId: ID }));
  sessionStoreFor(ID).setState((state) => ({
    ...state,
    statuses: { 'po-preset': '[copilot]', 'po-profile': 'Ponytail', 'po-domain': 'development', ...extra },
    dialog,
  }));
  menuStore.setState(() => ({ pending: null, at: 0, claimed: dialog && { dialogId: dialog.id, menu } }));
  const node = createElement(SessionSettings, { onClose: () => undefined, inSheet: options.inSheet });
  return renderToStaticMarkup(options.inSheet ? createElement(Sheet, { open: true }, node) : node);
}

/** The markup of one settings row, so a check reads only that row. */
function row(markup: string, name: string): string {
  const start = markup.indexOf(`data-testid="settings-${name}"`);
  const next = markup.indexOf('data-slot="accordion-item"', start);
  return start < 0 ? '' : markup.slice(start, next < 0 ? undefined : next);
}

afterEach(() => {
  resetMenuStore();
  resetSessionStores();
  resetSessions();
});

describe('session settings panel', () => {
  it('shows every current choice while collapsed', () => {
    const markup = render(null);
    expect(row(markup, 'preset')).toContain('copilot');
    expect(row(markup, 'profile')).toContain('Ponytail');
    expect(row(markup, 'domains')).toContain('development');
    expect(markup).not.toContain('data-testid="dialog"');
  });

  it('omits Consult when the session has no verified access', () => {
    expect(render(null)).not.toMatch(/Consult unavailable|Consult another assistant once/);
  });

  it('opens the row whose claimed dialog arrived, drafting domains for Apply', () => {
    const markup = render(domains);
    const open = row(markup, 'domains');
    expect(open).toContain('data-state="open"');
    expect(open).toContain('data-dialog-menu="domains"');
    expect(open).toContain('data-slot="picker-apply"');
    expect(row(markup, 'preset')).toContain('data-state="closed"');
  });

  it('leaves a dialog claimed by another menu to that menu', () => {
    const markup = render(domains, 'elsewhere');
    expect(markup).not.toContain('data-testid="dialog"');
  });

  it('surfaces modes as switches without expanding anything', () => {
    const markup = render(null, 'domains', { 'plan-mode': '', goal: 'Ship it' });
    const modeRow = (id: string) => {
      const start = markup.indexOf(`data-testid="mode-${id}"`);
      return start < 0 ? '' : markup.slice(start, markup.indexOf('</button>', start));
    };
    expect(markup.indexOf('data-testid="settings-modes"')).toBeLessThan(markup.indexOf('data-slot="accordion-item"'));
    expect(modeRow('plan')).toContain('aria-checked="false"');
    expect(modeRow('goal')).toContain('Ship it');
    expect(modeRow('goal')).toContain('aria-checked="true"');
  });

  it('shows the Session settings title and active-session scope subtitle for named and unnamed sessions', () => {
    const named = render(null, 'domains', {}, { name: 'Release review' });
    expect(named).toMatch(/<section[^>]*data-testid="session-settings"/);
    expect(named).toMatch(/<h2[^>]*>Session settings<\/h2>/);
    expect(named).toContain('For Release review · Only this session');

    const unnamed = render(null, 'domains', {}, { name: '' });
    expect(unnamed).toContain('Only this session');
    expect(unnamed).not.toContain('For ');
  });

  it('uses SheetTitle, SheetDescription, a div wrapper, and safe-area bottom padding when inSheet is true', () => {
    const markup = render(null, 'domains', {}, { name: 'Release review', inSheet: true });
    expect(markup).toMatch(/<div[^>]*data-testid="session-settings"/);
    expect(markup).not.toMatch(/<section[^>]*data-testid="session-settings"/);
    expect(markup).toMatch(/<h2[^>]*data-slot="sheet-title"[^>]*>Session settings<\/h2>/);
    expect(markup).toMatch(/<p[^>]*data-slot="sheet-description"[^>]*>For Release review · Only this session<\/p>/);
    expect(markup).toContain('pb-[max(0.75rem,env(safe-area-inset-bottom))]');
  });
});

describe('modelChoices', () => {
  it('combines tier choices without duplicates or thinking suffixes', () => {
    expect(
      tierModelRefs({
        fast: { models: ['a/x:low'] },
        standard: { models: ['a/x:high', 'b/y'] },
        strong: { models: ['a/z:latest'] },
      }),
    ).toEqual(['a/x', 'b/y', 'a/z:latest']);
  });
  it('lists pinned models first with a labelled pin, and skips pins nobody offers', () => {
    const models = [
      { provider: 'openai', id: 'gpt-a', name: 'gpt-a', reasoning: false },
      { provider: 'anthropic', id: 'claude-b', name: 'claude-b', reasoning: true },
    ];
    const items = modelChoices(null, models, ['anthropic/claude-b', 'gone/not-connected']);
    expect(items.map((item) => item.value)).toEqual(['anthropic/claude-b', 'openai/gpt-a']);
    expect(renderToStaticMarkup(createElement('div', null, items[0]?.trail))).toContain('aria-label="Pinned"');
    expect(items[1]?.trail).toBeUndefined();
    expect(modelChoices(null, models).map((item) => item.value)).toEqual(['openai/gpt-a', 'anthropic/claude-b']);
  });
});

it('shows a picked preset during the current step without locking further choices', () => {
  render(null);
  sessionStoreFor(ID).setState((state) => ({
    ...state,
    settingsSwitch: {
      id: 'switch',
      phase: 'waiting' as const,
      from: { preset: ['copilot'] },
      to: { preset: ['review'] },
      retryable: false,
    },
  }));
  const html = render(null);
  expect(row(html, 'preset')).toContain('review');
  expect(html).not.toContain('<fieldset disabled');
  expect(html).toContain('Preset will update after this step.');
});

const connected = { enabled: true, connected: true, errors: {}, intents: {}, pending: {}, options: {} };

it('announces simultaneous changes once, retains row errors and clears after reversal or completion', () => {
  const panel = () => render(null, 'domains', { 'plan-mode': '' });
  panel();
  const store = sessionStoreFor(ID);
  for (const phase of ['waiting', 'applying'] as const) {
    store.setState((state) => ({
      ...state,
      settingClient: { ...connected, errors: { preset: 'Preset unavailable' } },
      settingsSwitch: {
        id: 'pair',
        phase,
        retryable: false,
        from: { mode: [] },
        to: { mode: ['plan'], model: ['a/b'] },
      },
    }));
    const html = panel();
    expect(html.match(/role="status" aria-atomic="true"/g)).toHaveLength(1);
    expect(html).not.toContain('Applies after the current step');
    expect(html).toContain(
      phase === 'waiting' ? 'Plan and Model will update after this step.' : 'Updating Plan and Model…',
    );
    expect(row(html, 'preset')).toContain('Preset unavailable');
    store.setState((state) => ({ ...state, settingsSwitch: undefined }));
    expect(panel()).not.toContain('Plan and Model');
  }
});
it('uses canonical queued choices, target-model controls and visible rejection text', () => {
  render(null);
  const store = sessionStoreFor(ID);
  store.setState((state) => ({
    ...state,
    agent: {
      provider: 'old',
      model: 'base',
      thinkingLevel: 'high',
      sessionId: ID,
      sessionName: '',
      messageCount: 0,
      isStreaming: false,
    },
    settingsSwitch: {
      id: 'active',
      phase: 'applying',
      retryable: false,
      from: { preset: ['copilot'] },
      to: { preset: ['review'] },
      queued: { id: 'next', to: { preset: ['copilot'], model: ['shared-laptop/one/two'] } },
    },
    settingClient: connected,
  }));
  const sheet = render(null);
  expect(sheet).toContain('Switching back: Preset…');
  expect(row(sheet, 'preset')).toContain('copilot');
  const bar = () => renderToStaticMarkup(createElement(SelectionBar));
  expect(bar()).toContain('one/two');
  expect(bar()).toContain('Loading thinking levels…');
  store.setState((state) => ({
    ...state,
    settingClient: {
      ...connected,
      capabilities: { model: 'shared-laptop/one/two', levels: ['low'], fast: false },
      errors: { thinking: 'Unsupported thinking level' },
    },
  }));
  expect(bar()).toContain('Unsupported thinking level');
  expect(bar()).not.toContain('Loading thinking levels…');
  expect(row(render(null), 'model')).toContain('low');
});

it('shows one recovery card for a held Goal switch without offering an unsafe retry', () => {
  render(null);
  const change = {
    id: 'goal-off',
    phase: 'failed' as const,
    held: true,
    retryable: false,
    reason: 'Settings could not be applied.',
    from: { mode: ['goal'] },
    to: { mode: [] },
    actual: { mode: ['goal'] },
  };
  sessionStoreFor(ID).setState((state) => ({
    ...state,
    settingsSwitch: change,
    settingClient: connected,
    lifecycle: {
      operation: null,
      queue: [],
      paused: false,
      revision: 2,
      holdReason: 'switch_failed',
      heldMessageCount: 1,
    },
  }));
  for (const html of [render(null), renderToStaticMarkup(createElement(SessionRecovery, { sessionId: ID, change }))]) {
    expect(html.match(/Couldn’t switch to Goal off/g)).toHaveLength(1);
    expect(html).toContain('role="status" aria-live="polite"');
    expect(html).toContain('1 message waiting.');
    expect(html).toContain('Keep Goal and send');
    expect(html).not.toContain('Switch without compacting');
    expect(html).not.toContain('Retry compaction');
  }
});

it('shows the read-back, held count and acknowledged recovery controls on both surfaces', () => {
  render(null);
  const change = {
    id: 'failed',
    phase: 'failed' as const,
    held: true,
    retryable: true,
    reason: 'Model unavailable.',
    from: { preset: ['copilot'] },
    to: { preset: ['review'] },
    actual: { preset: ['copilot'] },
  };
  sessionStoreFor(ID).setState((state) => ({
    ...state,
    settingsSwitch: change,
    settingClient: { ...connected, pending: { recovery: 'Applying…' } },
    lifecycle: {
      operation: null,
      queue: [],
      paused: false,
      revision: 2,
      holdReason: 'switch_failed',
      heldMessageCount: 2,
    },
  }));
  for (const html of [render(null), renderToStaticMarkup(createElement(SessionRecovery, { sessionId: ID, change }))]) {
    expect(html).toContain('Model unavailable.');
    expect(html).toContain('2 messages waiting.');
    expect(html).toMatch(/<button[^>]*disabled[^>]*>Retry/);
    expect(html).toMatch(/<button[^>]*disabled[^>]*>Keep copilot and send/);
  }
});

it.each([true, false])('gates compaction recovery on both surfaces (eligible: %s)', (canSkipCompaction) => {
  render(null);
  const change = {
    id: 'compact',
    phase: 'failed' as const,
    held: true,
    retryable: true,
    from: { preset: ['copilot'] },
    to: { preset: ['review'] },
    compactionFailed: true,
    canSkipCompaction,
  };
  sessionStoreFor(ID).setState((state) => ({
    ...state,
    settingsSwitch: change,
    settingClient: { ...connected, pending: { recovery: 'Applying…' } },
    lifecycle: {
      operation: null,
      queue: [],
      paused: false,
      revision: 2,
      holdReason: 'switch_failed',
      heldMessageCount: 1,
    },
  }));
  for (const html of [render(null), renderToStaticMarkup(createElement(SessionRecovery, { sessionId: ID, change }))]) {
    expect(html).toContain('Couldn’t switch to review');
    expect(html).toContain('Now using copilot. 1 message waiting.');
    expect(html).toContain('Retry compaction');
    expect(html).toContain('Keep copilot and send');
    expect(html.includes('Switch without compacting')).toBe(canSkipCompaction);
    expect(html.includes('The conversation fits as it is.')).toBe(canSkipCompaction);
    expect(html.includes('may use more tokens and cost more')).toBe(canSkipCompaction);
    if (canSkipCompaction) expect(html).toMatch(/<button[^>]*disabled[^>]*>Switch without compacting/);
  }
});

it('names the mismatched axis even after a different batch and keeps confirmation disabled offline', () => {
  render(null);
  const change = {
    id: 'other',
    phase: 'complete' as const,
    retryable: false,
    from: { fast: ['true'] },
    to: { fast: ['false'] },
    winners: { preset: { requestId: 'a', revision: 2 }, fast: { requestId: 'b', revision: 3 } },
  };
  sessionStoreFor(ID).setState((state) => ({
    ...state,
    settingsSwitch: change,
    settingClient: { ...connected, connected: false },
    entries: [
      {
        kind: 'queued',
        text: 'Review it',
        id: 'held',
        settingsMismatch: true,
        displayedRevisions: { preset: 1, fast: 3 },
      },
    ],
  }));
  const html = renderToStaticMarkup(createElement(SessionRecovery, { sessionId: ID, change }));
  expect(html).toContain('Your waiting message will run with copilot, set on another device');
  expect(html).toMatch(/<button[^>]*disabled[^>]*>Send with copilot/);
  expect(html).toContain('Keep it waiting');
});

function renderAssistant(summary: Record<string, unknown>, attach: 'attached' | 'offline' = 'attached'): string {
  applySessionsSnapshot({
    sessions: [
      {
        id: ID,
        name: 'Helper',
        cwd: '/workspace',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        attach,
        workspaceId: 'ws-1',
        ...summary,
      },
    ],
  } as Parameters<typeof applySessionsSnapshot>[0]);
  applySessionInteractions({ [ID]: true });
  sessionsStore.setState((state) => ({ ...state, activeId: ID }));
  return renderToStaticMarkup(createElement(SessionSettings, { onClose: () => undefined }));
}

describe('assistant role summary', () => {
  it('shows for an assistant before wake settings load, outside the offline fieldset, with an enabled canvas link', () => {
    // po-assistant-terminology: ignore - summary.bot is the Tier 5 wire field that marks an assistant session.
    const markup = renderAssistant({ bot: {} }, 'offline');
    const summary = markup.indexOf('data-testid="assistant-role-summary"');
    expect(summary).toBeGreaterThan(-1);
    expect(summary).toBeLessThan(markup.indexOf('<fieldset disabled'));
    const section = markup.slice(summary, markup.indexOf('</section>', summary));
    expect(section).toContain('Edit decision controls in organization chart');
    expect(section).toMatch(/href="\/org-chart\?[^"]*view=canvas/);
    expect(section).toMatch(/href="[^"]*session=settings-session/);
    expect(section).not.toContain('disabled');
  });

  it('keeps the coordinator role alongside the loaded Assistant wake control', () => {
    const wake = vi.spyOn(wakeStore, 'useAssistantWake').mockReturnValueOnce({
      settings: { revision: 3, overrideMs: 7_200_000, usesProfile: false },
      busy: false,
      error: '',
      save: vi.fn(),
      inheritedLabel: undefined,
      inheritedSource: 'Default',
      minutes: 120,
      summary: '2 hours · Session override',
    });
    try {
      // po-assistant-terminology: ignore - summary.bot is the Tier 5 wire field that marks an assistant session.
      const markup = renderAssistant({ sessionProvenance: 'coordinator', bot: { wakePeriodMs: 7_200_000 } });
      expect(markup).toContain('assistant-role-summary');
      expect(markup).toContain('aria-label="Wake period"');
      expect(markup).toContain('2 hours · Session override');
      expect(wake).toHaveBeenCalledWith(expect.any(Function), ID, expect.any(String));
    } finally {
      wake.mockRestore();
    }
  });

  it('shows for a coordinator and hides for an ordinary session', () => {
    expect(renderAssistant({ sessionProvenance: 'coordinator' })).toContain('assistant-role-summary');
    resetSessions();
    expect(renderAssistant({})).not.toContain('assistant-role-summary');
  });
});
