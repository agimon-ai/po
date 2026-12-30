// @vitest-environment jsdom
import { defineWebPlugin, registerLocaleCatalog, resetLocaleForTests, setLocale } from '@agimon-ai/po-core/web';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { WelcomePanel } from '../../src/web/components/WelcomePanel';
import { ActivityDock, appearedFaces } from '../../src/web/features/activity/ActivityDock';
import { DockTabs } from '../../src/web/features/activity/DockTabs';
import { SessionRecovery } from '../../src/web/features/activity/RecoveryCard';
import { HOST_SLOTS, installWebPlugins, resetWebPlugins } from '../../src/web/lib/pluginRegistry';
import { updateComposerState } from '../../src/web/stores/composerStore';
import { submitComposerDraft } from '../../src/web/stores/composerSubmissionStore';
import {
  applySessionInteractions,
  applySessionLifecycleSnapshot,
  applySessionsSnapshot,
  applySessionUpsert,
  markUpdateRequired,
  resetSessions,
  setActiveSession,
  UPDATE_REQUIRED_REASON,
} from '../../src/web/stores/sessionsStore';
import { setDockTab, uiStore } from '../../src/web/stores/uiStore';

const idleSource = { subscribe: () => () => undefined, isActive: () => false };
const PluginIcon = () => createElement('svg', { 'data-testid': 'plugin-icon' });

afterEach(() => {
  resetWebPlugins();
  resetSessions();
});

describe('activity dock group cards', () => {
  it('draws the declared icon or a fallback, hides empty shortcuts, and only links headings that open a tab', () => {
    installWebPlugins([
      defineWebPlugin({
        id: 'cards',
        activityGroups: [
          {
            name: 'hidden',
            keys: '',
            activeSource: idleSource,
            visibility: { subscribe: idleSource.subscribe, isVisible: () => false },
          },
          { name: 'declared', keys: '', icon: PluginIcon, activeSource: idleSource, order: 10 },
          {
            name: 'plain',
            keys: 'p l',
            activeSource: idleSource,
            transientTab: () => ({ id: 'plain-tab', label: 'plain', panel: () => null }),
            order: 20,
          },
        ],
      }),
    ]);
    const markup = renderToStaticMarkup(createElement(ActivityDock, { onClose: () => {}, onOpenContent: () => {} }));
    const card = (name: string) => markup.slice(markup.indexOf(`data-testid="activity-${name}"`));
    expect(markup).not.toContain('data-testid="activity-hidden"');
    expect(card('declared')).toMatch(/^[^]*?data-testid="plugin-icon"[^]*?Declared/);
    expect(markup).not.toContain('activity-keys-declared');
    expect(markup).not.toContain('activity-open-declared');

    expect(card('plain')).toMatch(/^[^]*?lucide-activity[^]*?Plain/);
    expect(markup).toContain('data-testid="activity-keys-plain"');
    expect(markup).toContain('data-testid="activity-open-plain"');
  });
});

it('shows background work and contributed content without the marketing card or footer hint', () => {
  installWebPlugins([
    defineWebPlugin({
      id: 'background',
      activityGroups: [{ name: 'jobs', keys: '', activeSource: { ...idleSource, isActive: () => true } }],
      fills: [
        { slot: HOST_SLOTS.activityPromo, id: 'notice', component: () => createElement('p', null, 'Plugin notice') },
      ],
    }),
  ]);
  const markup = renderToStaticMarkup(createElement(ActivityDock, { onClose: () => {}, onOpenContent: () => {} }));
  expect(markup).toContain('1 running in the background');
  expect(markup).toContain('Plugin notice');
  expect(markup).not.toContain('A more capable you');
  expect(markup).not.toContain('Each group is rendered');
});
describe('activity dock group headings', () => {
  it('updates a mounted heading for locale and catalog changes without a registry or activity event', async () => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    installWebPlugins([
      defineWebPlugin({
        id: 'translated-heading',
        activityGroups: [
          {
            name: 'tasks',
            keys: 't l',
            label: (t) => t('task.activityGroup.label', 'Tasks'),
            activeSource: idleSource,
          },
        ],
      }),
    ]);
    const container = document.createElement('div');
    const root = createRoot(container);
    try {
      await act(async () => root.render(createElement(ActivityDock, { onClose: () => {}, onOpenContent: () => {} })));
      const heading = () => container.querySelector('[data-testid="activity-tasks"]')?.textContent;
      expect(heading()).toContain('Tasks');
      await act(async () => setLocale('zh-CN'));
      expect(heading()).toContain('Tasks');
      await act(async () => {
        registerLocaleCatalog('zh-CN', { 'task.activityGroup.label': '任务' });
      });
      expect(heading()).toContain('任务');
      expect(heading()).not.toContain('Tasks');
      await act(async () => setLocale('en'));
      expect(heading()).toContain('Tasks');
    } finally {
      await act(async () => root.unmount());
      resetLocaleForTests();
    }
  });

  it('updates a contributed dock tab without reinstalling the contribution', async () => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const container = document.createElement('div');
    const root = createRoot(container);
    const contributed = [
      {
        id: 'artifacts',
        label: 'Artifacts',
        panel: () => null,
        translateLabel: (t: (key: string, fallback: string) => string) => t('artifact.ui.artifacts', 'Artifacts'),
      },
    ];
    try {
      registerLocaleCatalog('zh-CN', { 'artifact.ui.artifacts': '产物' });
      await act(async () =>
        root.render(createElement(DockTabs, { contributed, active: 'activity', onSelect: () => {} })),
      );
      const tab = () => container.querySelector('[data-testid="dock-tab-artifacts"]')?.textContent;
      expect(tab()).toBe('Artifacts');
      await act(async () => setLocale('zh-CN'));
      expect(tab()).toBe('产物');
      await act(async () => setLocale('en'));
      expect(tab()).toBe('Artifacts');
    } finally {
      await act(async () => root.unmount());
      resetLocaleForTests();
    }
  });
  it('reads a declared label as is and sentence-cases the name without one', () => {
    installWebPlugins([
      defineWebPlugin({
        id: 'headings',
        activityGroups: [
          { name: 'ios', keys: '', label: 'iOS', activeSource: idleSource, order: 10 },
          { name: 'plain', keys: '', activeSource: idleSource, order: 20 },
        ],
      }),
    ]);
    const markup = renderToStaticMarkup(createElement(ActivityDock, { onClose: () => {}, onOpenContent: () => {} }));
    const card = (name: string) => markup.slice(markup.indexOf(`data-testid="activity-${name}"`));

    expect(card('ios')).toMatch(/^[^]*?iOS/);
    expect(card('ios')).not.toMatch(/^[^]*?>Ios</);
    expect(card('plain')).toMatch(/^[^]*?Plain/);
  });
});

describe('activity dock face selection', () => {
  const session = (id: string) => ({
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
  });
  const activeTab = () => {
    const markup = renderToStaticMarkup(createElement(ActivityDock, { onClose: () => {}, onOpenContent: () => {} }));
    return /data-testid="dock-tab-([^"]+)" data-active="true"/.exec(markup)?.[1];
  };

  it('shows admitted startup, then checks and revives without replaying the prompt', async () => {
    const requests: string[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      requests.push(init.method + ' ' + url.split('/').pop());
      return Response.json(url.endsWith('/recovery') ? { blockers: [] } : { ok: true, receiptId: 'receipt' });
    });
    const node = document.createElement('div');
    const root = createRoot(node);
    try {
      applySessionsSnapshot({ sessions: [{ ...session('s1'), workspaceId: 'test-workspace', dormant: true }] });
      applySessionInteractions({ s1: true });
      setActiveSession('s1');
      setDockTab('s1', 'activity');
      const attempt = { sessionId: 's1', attemptId: 2, since: '2026-01-01T00:00:00Z' };
      applySessionLifecycleSnapshot({ s1: { ...attempt, state: 'opening' } });
      updateComposerState('s1', (state) => ({ ...state, draft: 'once' }));
      expect(await submitComposerDraft('s1', 'submit')).toBe(true);
      await act(async () => root.render(createElement(ActivityDock, { onClose: () => {}, onOpenContent: () => {} })));
      expect(node.textContent).toContain('Message saved. Waiting for the session to start.');
      expect(node.querySelector('[data-testid="activity-empty"]')).toBeNull();
      expect(requests).toEqual(['POST submit']);
      await act(async () =>
        applySessionLifecycleSnapshot({ s1: { ...attempt, state: 'failed', reason: 'open_failed' } }),
      );
      expect(node.textContent).toContain('Your message was saved but not sent to the model.');
      await act(async () =>
        Array.from(node.querySelectorAll('button'))
          .find((b) => b.textContent === 'Check again')!
          .click(),
      );
      await act(async () => node.querySelector<HTMLButtonElement>('[data-testid="recovery-apply"]')!.click());
      expect(requests).toEqual(['POST submit', 'GET recovery', 'GET recovery', 'POST revive']);
      await act(async () => applySessionInteractions({ s1: false }));
      expect(node.textContent).not.toContain('Your message was saved');
    } finally {
      vi.unstubAllGlobals();
      await act(async () => root.unmount());
    }
  });

  it.each(['check', 'apply'])('discards a late recovery %s after live registration', async (phase) => {
    const saved = { ...session('s1'), workspaceId: 'test-workspace', dormant: true };
    applySessionsSnapshot({ sessions: [saved] });
    applySessionInteractions({ s1: true });
    setActiveSession('s1');
    let finish!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => {
      finish = resolve;
    });
    const fetch = vi.fn().mockReturnValue(pending);
    if (phase === 'apply')
      fetch.mockResolvedValueOnce(
        Response.json({ blockers: [{ kind: 'profile', missing: 'old', allowNone: true, choices: [] }] }),
      );
    vi.stubGlobal('fetch', fetch);
    const node = document.createElement('div');
    const root = createRoot(node);
    try {
      await act(async () => root.render(createElement(SessionRecovery, { sessionId: 's1' })));
      if (phase === 'apply')
        await act(async () => node.querySelector<HTMLButtonElement>('[data-testid="recovery-apply"]')!.click());
      expect(fetch).toHaveBeenCalledTimes(phase === 'apply' ? 2 : 1);
      await act(async () => {
        applySessionUpsert({ session: { ...saved, dormant: false } });
      });
      await act(async () => finish(Response.json({ error: 'Dormant session not found.' }, { status: 404 })));
      expect(node.textContent).toBe('');
    } finally {
      vi.unstubAllGlobals();
      await act(async () => root.unmount());
    }
  });

  it('checks a blocked dormant session without waking and applies only on request', async () => {
    const blockers = [{ kind: 'profile', missing: 'ponytail', allowNone: true, choices: ['work'] }];
    const requests: unknown[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (!url.endsWith('/recovery')) throw new Error('Unexpected route');
      const request = init.method === 'GET' ? { action: 'check' } : JSON.parse(init.body as string);
      requests.push(request);
      return Response.json(request.action === 'check' ? { blockers } : { error: 'Check again before applying.' }, {
        status: request.action === 'check' ? 200 : 409,
      });
    });
    applySessionsSnapshot({ sessions: [{ ...session('s1'), workspaceId: 'test-workspace', dormant: true }] });
    setActiveSession('s1');
    setDockTab('s1', 'activity');
    applySessionLifecycleSnapshot({
      s1: { sessionId: 's1', state: 'failed', attemptId: 2, since: '2026-01-01T00:00:00Z', reason: 'profile_timeout' },
    });
    const node = document.createElement('div');
    const root = createRoot(node);
    try {
      await act(async () => root.render(createElement(ActivityDock, { onClose: () => {}, onOpenContent: () => {} })));
      expect(requests).toEqual([]);
      await act(async () => applySessionInteractions({ s1: true }));
      expect(requests).toEqual([{ action: 'check' }]);
      expect(node.textContent).toContain('ponytail');
      expect(node.querySelector('[data-testid="activity-empty"]')).toBeNull();
      await act(async () => node.querySelector<HTMLButtonElement>('[data-testid="recovery-apply"]')!.click());
      expect(requests[1]).toEqual({
        action: 'apply',
        changes: [{ kind: 'profile', missing: 'ponytail', replacement: null }],
      });
      expect(node.textContent).toContain('Check again before applying.');
      await act(async () => applySessionLifecycleSnapshot({}));
      expect(node.querySelector('[data-testid="recovery-card"]')).toBeNull();
    } finally {
      vi.unstubAllGlobals();
      await act(async () => root.unmount());
    }
  });

  it('updates the Activity badge for hidden feedback without switching faces or leaking subscriptions', async () => {
    const listeners = new Map<string, () => void>();
    let questions = 2;
    installWebPlugins([
      defineWebPlugin({
        id: 'questions',
        activityGroups: [
          {
            name: 'feedback',
            keys: '',
            visibility: { subscribe: idleSource.subscribe, isVisible: () => false },
            attentionCountSource: {
              subscribe: (id, listener) => {
                listeners.set(id, listener);
                return () => {
                  listeners.delete(id);
                };
              },
              getSnapshot: (id) => (id === 's1' ? questions : 0),
            },
          },
        ],
      }),
    ]);
    applySessionsSnapshot({
      sessions: [{ ...session('s1'), awaitingInput: true, pendingApprovalCount: 1 }, session('s2')],
    });
    setActiveSession('s1');
    setDockTab('s1', 'context');
    const node = document.createElement('div');
    const root = createRoot(node);
    const label = () => node.querySelector('[data-testid="dock-tab-activity"]')?.getAttribute('aria-label');
    try {
      await act(async () => root.render(createElement(ActivityDock, { onClose: () => {}, onOpenContent: () => {} })));
      expect(label()).toContain('3 waiting for you');
      await act(async () => {
        questions = 0;
        listeners.get('s1')?.();
      });
      expect(label()).toContain('1 waiting for you');
      expect(node.querySelector('[data-testid="dock-tab-context"]')?.getAttribute('data-active')).toBe('true');
      await act(async () => setActiveSession('s2'));
      expect([...listeners.keys()]).toEqual(['s2']);
      expect(label()).not.toContain('waiting for you');
    } finally {
      await act(async () => root.unmount());
    }
    expect(listeners.size).toBe(0);
  });

  it('remembers the pick per session', () => {
    applySessionsSnapshot({ sessions: [session('s1'), session('s2')] });
    setDockTab('s1', 'context');
    setDockTab('s2', 'activity');
    setActiveSession('s1');
    expect(activeTab()).toBe('context');
    setActiveSession('s2');
    expect(activeTab()).toBe('activity');
  });

  it('shows Activity for a saved face that is not available yet without forgetting the pick', () => {
    applySessionsSnapshot({ sessions: [session('s1')] });
    setActiveSession('s1');
    setDockTab('s1', 'authoring');
    expect(activeTab()).toBe('activity');
    expect(uiStore.state.dockTabs.s1).toBe('authoring');
  });

  it('offers Conversation only while the host passes one, and falls back to Activity without it', () => {
    applySessionsSnapshot({ sessions: [session('s5')] });
    setActiveSession('s5');
    setDockTab('s5', 'conversation');
    const without = renderToStaticMarkup(createElement(ActivityDock, { onClose: () => {}, onOpenContent: () => {} }));
    expect(without).not.toContain('dock-tab-conversation');
    expect(activeTab()).toBe('activity');
    expect(uiStore.state.dockTabs.s5).toBe('conversation');

    const withConversation = renderToStaticMarkup(
      createElement(ActivityDock, {
        onClose: () => {},
        onOpenContent: () => {},
        conversation: createElement('section', { 'data-testid': 'dock-conversation-body' }),
      }),
    );
    expect(withConversation).toMatch(/data-testid="dock-tab-conversation" data-active="true"/);
    expect(withConversation).toContain('data-testid="dock-conversation-body"');
    expect(withConversation).not.toContain('data-testid="activity-scroll"');
  });

  it('orders the faces Activity, Conversation, contributed, then Context', () => {
    const markup = renderToStaticMarkup(
      createElement(DockTabs, {
        contributed: [
          { id: 'mcp', label: 'MCP', panel: () => null },
          { id: 'authoring', label: 'Author', panel: () => null },
        ],
        conversation: true,
        active: 'activity',
        onSelect: () => {},
      }),
    );
    expect([...markup.matchAll(/data-testid="dock-tab-([^"]+)"/g)].map((match) => match[1])).toEqual([
      'activity',
      'conversation',
      'mcp',
      'authoring',
      'context',
    ]);
  });

  it('groups Conversation right after the face it is beside, named for what it is about', () => {
    const markup = renderToStaticMarkup(
      createElement(DockTabs, {
        contributed: [
          { id: 'mcp', label: 'MCP', panel: () => null },
          { id: 'files', label: 'Files', panel: () => null },
          { id: 'authoring', label: 'Author', panel: () => null },
          { id: 'calendar', label: 'Calendar', panel: () => null },
        ],
        conversation: true,
        conversationBeside: 'authoring',
        conversationLabel: 'brief.md',
        active: 'conversation',
        onSelect: () => {},
      }),
    );
    expect([...markup.matchAll(/data-testid="dock-tab-([^"]+)"/g)].map((match) => match[1])).toEqual([
      'activity',
      'mcp',
      'files',
      'authoring',
      'conversation',
      'calendar',
      'context',
    ]);
    const group = markup.match(/<div role="group" aria-label="Working on brief\.md"[^>]*>(.*?)<\/div>/)?.[1] ?? '';
    expect([...group.matchAll(/data-testid="dock-tab-([^"]+)"/g)].map((match) => match[1])).toEqual([
      'authoring',
      'conversation',
    ]);
    expect(markup).toContain('rounded-t-lg bg-po-panel px-2.5');
    expect(markup).toContain('title="Conversation about brief.md"');
  });

  it('keeps Conversation after Activity, ungrouped, when the face it is beside is absent', () => {
    const markup = renderToStaticMarkup(
      createElement(DockTabs, {
        contributed: [{ id: 'files', label: 'Files', panel: () => null }],
        conversation: true,
        conversationBeside: 'authoring',
        conversationLabel: 'brief.md',
        active: 'activity',
        onSelect: () => {},
      }),
    );
    expect([...markup.matchAll(/data-testid="dock-tab-([^"]+)"/g)].map((match) => match[1])).toEqual([
      'activity',
      'conversation',
      'files',
      'context',
    ]);
    expect(markup).not.toContain('role="group"');
    expect(markup).toContain('title="Conversation about brief.md"');
  });

  it('never selects a contributed face for the person', () => {
    installWebPlugins([
      defineWebPlugin({
        id: 'faces',
        dockFaces: [{ id: 'workflow', label: 'Workflow', panel: () => null }],
      }),
    ]);
    applySessionsSnapshot({ sessions: [session('s3')] });
    setActiveSession('s3');
    expect(activeTab()).toBe('activity');
    expect(uiStore.state.dockTabs.s3).toBeUndefined();
  });

  it('shows a face badge count and hides zero', () => {
    let count = 12;
    const listeners = new Set<() => void>();
    installWebPlugins([
      defineWebPlugin({
        id: 'faces',
        dockFaces: [
          {
            id: 'artifacts',
            label: 'Artifacts',
            panel: () => null,
            badge: {
              subscribe: (listener) => {
                listeners.add(listener);
                return () => listeners.delete(listener);
              },
              count: () => count,
            },
          },
        ],
      }),
    ]);
    applySessionsSnapshot({ sessions: [session('s4')] });
    setActiveSession('s4');
    const tab = () =>
      /data-testid="dock-tab-artifacts"[^]*?<\/button>/.exec(
        renderToStaticMarkup(createElement(ActivityDock, { onClose: () => {}, onOpenContent: () => {} })),
      )?.[0] ?? '';
    expect(tab()).toContain('>12</span>');
    expect(tab()).toContain(', 12 new');
    count = 0;
    expect(tab()).not.toContain('nav-tab-badge');
  });
});

describe('faces that appear', () => {
  const snapshot = (sessionId: string | null, ...ids: string[]) => ({ sessionId, ids: new Set(ids) });
  it('announces a face that appears in the same session only', () => {
    expect(appearedFaces(undefined, snapshot('s1', 'artifacts', 'authoring'))).toEqual([]);
    expect(appearedFaces(snapshot('s1', 'artifacts'), snapshot('s1', 'artifacts', 'authoring'))).toEqual(['authoring']);
    expect(appearedFaces(snapshot('s1', 'artifacts'), snapshot('s2', 'artifacts', 'authoring'))).toEqual([]);
    expect(appearedFaces(snapshot('s1', 'artifacts', 'authoring'), snapshot('s1', 'artifacts'))).toEqual([]);
  });
});
describe('activity dock when the server needs newer client code', () => {
  it('shows the update reason once, in rose, after an HTTP session list arrives', () => {
    const session = {
      id: 's1',
      name: 's1',
      cwd: '/workspace',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      phase: 'idle',
      phaseSince: '2026-01-01T00:00:00.000Z',
      attach: 'attached',
      pendingMessageCount: 0,
      everPrompted: true,
      awaitingInput: false,
    };
    applySessionsSnapshot({ sessions: [session] });
    setActiveSession('s1');
    markUpdateRequired();
    // po-web keeps refreshing the list over HTTP, and that answer still reports the session attached.
    applySessionsSnapshot({ sessions: [session] });

    const markup = renderToStaticMarkup(createElement(ActivityDock, { onClose: () => {}, onOpenContent: () => {} }));

    expect(markup.split(UPDATE_REQUIRED_REASON)).toHaveLength(2);
    expect(markup).toMatch(/data-testid="activity-offline" class="[^"]*text-po-magenta/);
    expect(markup).not.toContain('text-po-red');
  });

  it('says it once on the welcome panel when there is no session', () => {
    applySessionsSnapshot({ sessions: [] });
    markUpdateRequired();

    const markup = [
      renderToStaticMarkup(createElement(WelcomePanel)),
      renderToStaticMarkup(createElement(ActivityDock, { onClose: () => {}, onOpenContent: () => {} })),
    ].join('');

    expect(markup.split(UPDATE_REQUIRED_REASON)).toHaveLength(2);
    expect(markup).toMatch(/data-testid="welcome-update-required" class="[^"]*text-po-magenta/);
  });
});
