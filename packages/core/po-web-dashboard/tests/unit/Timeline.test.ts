import { defineWebPlugin, type ToolMessageRenderProps } from '@agimon-ai/po-core/web';
import { MessageItem, MessageItemHeader } from '@agimon-ai/po-web-components';
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router';
import { Store } from '@tanstack/store';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { PluginPage } from '../../src/web/components/PluginPage';
import { Timeline, Transcript } from '../../src/web/features/session/Timeline';
import { installWebPlugins, resetWebPlugins } from '../../src/web/lib/pluginRegistry';
import { initialSessionState } from '../../src/web/lib/sessionModel';
import {
  applySessionInteractions,
  applySessionsSnapshot,
  resetSessions,
  sessionsStore,
} from '../../src/web/stores/sessionsStore';
import { applySessionLifecycle, sessionStoreFor } from '../../src/web/stores/sessionStore';
import { workspacesStore } from '../../src/web/stores/workspacesStore';

const groupState = vi.hoisted(() => ({ expanded: false }));
vi.mock('@agimon-ai/po-web-components', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agimon-ai/po-web-components')>();
  return {
    ...actual,
    MessageItemGroup: (props: Parameters<typeof actual.MessageItemGroup>[0]) =>
      createElement(actual.MessageItemGroup, {
        ...props,
        defaultExpanded: groupState.expanded || props.defaultExpanded,
      }),
  };
});

vi.mock('../../src/web/features/session/MessageMarkdown', () => ({
  MessageMarkdown: ({ text }: { text: string }) => createElement('span', null, text),
}));

vi.mock('../../src/web/features/session/MentionPreviews', () => ({
  MentionPreviews: () => null,
}));

afterEach(() => {
  groupState.expanded = false;
  resetWebPlugins();
  sessionStoreFor(sessionsStore.state.activeId).setState(() => ({ ...initialSessionState }));
  resetSessions();
});

it('keeps a single accessible switch cue in an empty transcript and withholds retry without rights', () => {
  const store = sessionStoreFor('switch-web');
  store.setState((state) => ({
    ...state,
    settingsSwitch: {
      id: 'failed',
      phase: 'failed',
      from: { fast: ['false'] },
      to: { fast: ['true'] },
      retryable: true,
    },
  }));
  const markup = renderToStaticMarkup(createElement(Transcript, { store, sessionId: 'switch-web', empty: null }));
  expect(markup.match(/Couldn’t switch to Fast on/g)).toHaveLength(1);
  expect(markup).toContain('aria-live="polite"');
  expect(markup).not.toContain('Retry');
});

const switchState = (overrides: Partial<NonNullable<typeof initialSessionState.settingsSwitch>>) => ({
  id: 'change',
  phase: 'complete' as const,
  from: { mode: ['help'] },
  to: { mode: ['help', 'goal'] },
  retryable: false,
  ...overrides,
});

it('renders a completed switch as a timestamped history row at its own position', () => {
  const store = sessionStoreFor('switch-row');
  store.setState((state) => ({
    ...state,
    entries: [
      { kind: 'user', id: 'first', text: 'First prompt' },
      {
        kind: 'switch',
        id: 'switch:change',
        switchId: 'change',
        from: { mode: ['help'] },
        to: { mode: ['help', 'goal'] },
        timestamp: Date.UTC(2026, 0, 1, 9, 30),
      },
      { kind: 'user', id: 'second', text: 'Next prompt' },
    ],
    settingsSwitch: switchState({}),
  }));
  const render = () => renderToStaticMarkup(createElement(Transcript, { store, sessionId: 'switch-row', empty: null }));
  const html = render();
  expect(html).toMatch(
    /data-index="0".*First prompt.*data-index="1".*entry-switch.*Goal turned on.*entry-time.*data-index="2".*Next prompt/s,
  );
  expect(html.match(/Goal turned on/g)).toHaveLength(1);
  // Scrolling back hides the live notice, but history rows stay where they are.
  store.setState((state) => ({ ...state, hasNewerHistory: true }));
  expect(render()).toContain('Goal turned on');
});

it('renders nothing for a completed live projection whose history row is outside the loaded page', () => {
  const store = sessionStoreFor('switch-stale');
  store.setState((state) => ({
    ...state,
    entries: [
      { kind: 'user', id: 'first', text: 'First prompt' },
      { kind: 'assistant', id: 'reply', text: 'A later reply', thinking: '', streaming: false },
    ],
    settingsSwitch: switchState({}),
  }));
  const html = renderToStaticMarkup(createElement(Transcript, { store, sessionId: 'switch-stale', empty: null }));
  expect(html).not.toContain('Goal turned on');
  expect(html).not.toContain('Switched to');
});

it('shows a pending or unresolved failed switch at the live tail, and nothing once dismissed', () => {
  const store = sessionStoreFor('switch-tail');
  const render = () =>
    renderToStaticMarkup(createElement(Transcript, { store, sessionId: 'switch-tail', empty: null }));
  store.setState((state) => ({
    ...state,
    entries: [
      { kind: 'user', id: 'first', text: 'First prompt' },
      { kind: 'assistant', id: 'reply', text: 'Last reply', thinking: '', streaming: false },
    ],
    settingsSwitch: switchState({ phase: 'applying' }),
  }));
  expect(render()).toMatch(/Last reply.*Turning on Goal/s);
  store.setState((state) => ({
    ...state,
    settingsSwitch: switchState({
      phase: 'failed',
      from: { fast: ['false'] },
      to: { fast: ['true'] },
      retryable: true,
    }),
  }));
  expect(render()).toMatch(/Last reply.*Couldn’t switch to Fast on/s);
  store.setState((state) => ({ ...state, hasNewerHistory: true }));
  expect(render()).not.toContain('Couldn’t switch');
  store.setState((state) => ({
    ...state,
    hasNewerHistory: false,
    settingsSwitch: switchState({ phase: 'failed', resolution: 'dismissed', to: { fast: ['true'] } }),
  }));
  const dismissed = render();
  expect(dismissed).not.toContain('Already resolved');
  expect(dismissed).not.toContain('Couldn’t switch');
});

it('names slow hooks before settlement, updates at the same queue revision and yields to the next run', () => {
  const sessionId = 'hook-notice';
  const store = sessionStoreFor(sessionId);
  const idle = { revision: 2, operation: null, paused: false, queue: [] };
  const render = (backgroundWorkActive = false) =>
    renderToStaticMarkup(createElement(Transcript, { store, sessionId, empty: null, backgroundWorkActive }));
  applySessionLifecycle(sessionId, idle);
  expect(render()).not.toContain('background-work-notice');
  applySessionLifecycle(sessionId, { ...idle, settlementHook: 'story-review-settled' });
  expect(render()).toContain('Running post-response hook: story-review-settled');
  expect(render(true)).not.toContain('Background work is still running');
  applySessionLifecycle(sessionId, { ...idle, settlementHook: 'next-hook' });
  expect(render()).toContain('next-hook');
  applySessionLifecycle(sessionId, idle);
  expect(render()).not.toContain('background-work-notice');
  expect(render(true)).toContain('Background work is still running');
  applySessionLifecycle(sessionId, {
    ...idle,
    settlementHook: 'previous-hook',
    operation: { id: 'next', kind: 'run', status: 'open' },
  });
  expect(render()).not.toContain('background-work-notice');
});

describe('Timeline user-message actions', () => {
  it('renders contributed actions only for user entries with nonempty text and keeps message controls', () => {
    applySessionsSnapshot({
      sessions: [
        {
          id: 'session-1',
          name: 'Conversation',
          cwd: '/workspace',
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
          attach: 'attached',
        },
      ],
    });
    applySessionInteractions({ 'session-1': true });
    installWebPlugins([
      defineWebPlugin({
        id: 'capture',
        userMessageActions: [
          {
            id: 'save',
            label: 'Save prompt',
            icon: () => createElement('svg', { 'data-testid': 'save-prompt-icon' }),
            run: () => undefined,
          },
        ],
      }),
    ]);
    const store = new Store({
      ...initialSessionState,
      entries: [
        { kind: 'user' as const, id: 'user-text', text: 'capture me' },
        { kind: 'user' as const, id: 'user-image', text: '', images: [{ mimeType: 'image/png', data: 'cG5n' }] },
        { kind: 'user' as const, id: 'user-whitespace', text: '   ' },
        { kind: 'assistant' as const, id: 'assistant', text: 'capture me', thinking: '', streaming: false },
      ],
    });

    const markup = renderToStaticMarkup(
      createElement(Transcript, {
        store,
        sessionId: 'session-1',
        empty: createElement('div'),
      }),
    );

    expect(markup.match(/data-testid="entry-plugin-action"/g)).toHaveLength(1);
    expect(markup).toContain('aria-label="Save prompt"');
    expect(markup).toContain('title="Save prompt"');
    expect(markup).toContain('data-testid="save-prompt-icon"');
    expect(markup).not.toContain('>Save prompt<');
    expect(markup.match(/data-testid="entry-rewind"/g)).toHaveLength(4);
    expect(markup.match(/data-testid="entry-quote"/g)).toHaveLength(4);
    const render = () =>
      renderToStaticMarkup(createElement(Transcript, { store, sessionId: 'session-1', empty: null }));
    applySessionInteractions({ 'session-1': false });
    const readOnly = render();
    expect(readOnly).toContain('capture me');
    for (const control of ['entry-plugin-action', 'entry-rewind', 'entry-quote'])
      expect(readOnly).not.toContain(`data-testid="${control}"`);
    applySessionInteractions({ 'session-1': true });
    expect(render().match(/data-testid="entry-quote"/g)).toHaveLength(4);
  });
});

describe('Timeline persona avatar', () => {
  it('falls back to the fold persona for an assistant entry rebuilt without one', () => {
    const store = new Store({
      ...initialSessionState,
      profileIdentity: { profile: 'ponytail', name: 'Ponytail' },
      entries: [{ kind: 'assistant' as const, id: 'a1', text: 'hi', thinking: '', streaming: false }],
    });

    const markup = renderToStaticMarkup(
      createElement(Transcript, { store, sessionId: 'session-1', empty: createElement('div') }),
    );

    expect(markup).toContain('aria-label="Ponytail"');
  });

  it('keeps the persona a message was written under over the fold persona', () => {
    const store = new Store({
      ...initialSessionState,
      profileIdentity: { profile: 'ponytail', name: 'Ponytail' },
      entries: [
        {
          kind: 'assistant' as const,
          id: 'a1',
          text: 'hi',
          thinking: '',
          streaming: false,
          identity: { profile: 'rhea', name: 'Rhea' },
        },
      ],
    });

    const markup = renderToStaticMarkup(
      createElement(Transcript, { store, sessionId: 'session-1', empty: createElement('div') }),
    );

    expect(markup).toContain('aria-label="Rhea"');
    expect(markup).not.toContain('aria-label="Ponytail"');
  });

  it('links the recorded speaker to their profile detail, not the current persona', async () => {
    installWebPlugins([
      defineWebPlugin({
        id: 'profile',
        fills: [
          { slot: 'page', id: 'profiles', component: ({ pageItemId }) => createElement('output', null, pageItemId) },
        ],
      }),
    ]);
    const store = new Store({
      ...initialSessionState,
      profileIdentity: { profile: 'ponytail', name: 'Ponytail' },
      entries: [
        { kind: 'user' as const, id: 'u1', text: 'hello' },
        {
          kind: 'assistant' as const,
          id: 'a1',
          text: 'hi',
          thinking: '',
          streaming: false,
          identity: { profile: 'rhea', name: 'Rhea' },
        },
      ],
    });
    const root = createRootRoute();
    const conversation = createRoute({
      getParentRoute: () => root,
      path: '/session/$sessionId',
      component: () => createElement(Transcript, { store, sessionId: 'session-1', empty: null }),
    });
    const profilePage = createRoute({
      getParentRoute: () => root,
      path: '/page/$pageId',
      validateSearch: (search: Record<string, unknown>) => ({ item: search.item }),
      component: () => createElement(PluginPage, { pageId: 'profiles', sessionId: null }),
    });
    const routeTree = root.addChildren([conversation, profilePage]);
    const renderAt = async (url: string) => {
      const router = createRouter({ routeTree, history: createMemoryHistory({ initialEntries: [url] }) });
      await router.load();
      return renderToStaticMarkup(createElement(RouterProvider, { router }));
    };
    const conversationMarkup = await renderAt('/session/session-1');
    const links = conversationMarkup.match(/href="(\/page\/profiles\?item=rhea)"/gu);
    expect(links).toHaveLength(1);
    expect(conversationMarkup).toContain('aria-label="Open profile for Rhea"');
    expect(await renderAt('/page/profiles?item=rhea')).toContain('<output>rhea</output>');
  });
});

describe('Timeline input senders', () => {
  it('only attributes an input to the viewer within its own host and never guesses legacy team senders', () => {
    const hostId = '11111111-1111-1111-1111-111111111111';
    const render = (host: string) =>
      renderToStaticMarkup(
        createElement(Transcript, {
          store: new Store({
            ...initialSessionState,
            entries: [
              { kind: 'user' as const, id: 'legacy', text: 'old' },
              {
                kind: 'user' as const,
                id: 'human',
                text: 'new',
                sender: { kind: 'human' as const, id: 'person', name: 'Ada' },
              },
            ],
          }),
          sessionId: hostId + '/session',
          viewer: { hostId: host, userId: 'person' },
          empty: null,
        }),
      );
    expect(render(hostId)).toMatch(/data-testid="entry-user-sender"[^>]*>Sender not recorded</);
    expect(render(hostId)).toMatch(/data-testid="entry-user-sender"[^>]*>You</);
    expect(render('different-host')).toMatch(/data-testid="entry-user-sender"[^>]*>Ada</);
  });
  it('keeps the solo label on legacy input when no viewer is supplied', () => {
    const markup = renderToStaticMarkup(
      createElement(Transcript, {
        store: new Store({
          ...initialSessionState,
          entries: [{ kind: 'user' as const, id: 'legacy', text: 'hello' }],
        }),
        sessionId: 'solo',
        empty: null,
      }),
    );
    expect(markup).toMatch(/data-testid="entry-user-sender"[^>]*>You</);
    expect(markup).toContain('aria-label="You"');
  });
  it('keeps a human snapshot label and initials on an image-only row', () => {
    const markup = renderToStaticMarkup(
      createElement(Transcript, {
        store: new Store({
          ...initialSessionState,
          entries: [
            {
              kind: 'user' as const,
              id: 'photo',
              text: '',
              sender: { kind: 'human' as const, id: 'u-owner', name: 'Ada Lee' },
              images: [{ mimeType: 'image/png', data: 'cGl4ZWw=' }],
            },
          ],
        }),
        sessionId: 'session-1',
        empty: null,
      }),
    );
    expect(markup).toContain('aria-label="Ada Lee"');
    expect(markup).toContain('>AL</span>');
    expect(markup).toContain('data-testid="entry-user-sender"');
    // The image heads the message as a card in the fixed-height stack.
    expect(markup).toContain('data-slot="attachment-card-stack"');
    expect(markup).toContain('data-kind="image"');
  });
  it('keeps the unnamed label for a hosted sender recorded by id until its name is looked up', () => {
    const markup = renderToStaticMarkup(
      createElement(Transcript, {
        store: new Store({
          ...initialSessionState,
          entries: [
            {
              kind: 'user' as const,
              id: 'u1',
              text: 'hi',
              sender: { kind: 'human' as const, id: 'u-member', name: '' },
            },
          ],
        }),
        sessionId: 'session-1',
        empty: null,
      }),
    );
    expect(markup).toContain('aria-label="You"');
    expect(markup).toMatch(/data-testid="entry-user-sender"[^>]*>You</);
  });
  const render = (childThread: boolean) =>
    renderToStaticMarkup(
      createElement(Transcript, {
        store: new Store({
          ...initialSessionState,
          entries: [
            {
              kind: 'user' as const,
              id: 'u1',
              text: 'review this',
              sender: { kind: 'agent' as const, id: 'main', name: 'Main agent' },
            },
            { kind: 'user' as const, id: 'u2', text: 'also tests', sender: { kind: 'human' as const, name: 'You' } },
            { kind: 'user' as const, id: 'u3', text: 'from an older run' },
          ],
        }),
        sessionId: 'session-1',
        empty: createElement('div'),
        childThread,
      }),
    );

  it('names whoever the host recorded, mirrored on the right, and never guesses the rest', () => {
    const markup = render(true);
    const labels = [...markup.matchAll(/data-testid="entry-user-sender"[^>]*>([^<]*)</g)].map((match) => match[1]);
    expect(labels).toEqual(['Main agent', 'You', 'Sender not recorded']);
    expect(markup).toContain('aria-label="Main agent"');
    expect(markup).toContain('aria-label="Sender not recorded"');
    expect(markup.match(/flex-row-reverse/g)).toHaveLength(3);
  });

  it('leaves the conversation as it was: an unattributed prompt there is the reader', () => {
    const markup = render(false);
    const rows = markup.split('data-testid="entry-user"').slice(1);
    expect(rows[2]).toMatch(/data-testid="entry-user-sender"[^>]*>You</);
    expect(rows[2]).toContain('aria-label="You"');
  });
});

describe('Timeline prose size', () => {
  const store = () =>
    new Store({
      ...initialSessionState,
      entries: [
        { kind: 'user' as const, id: 'u1', text: 'question' },
        { kind: 'assistant' as const, id: 'a1', text: 'answer', thinking: 'pondering', streaming: false },
      ],
    });
  const prose = (compact: boolean) => {
    const markup = renderToStaticMarkup(
      createElement(Transcript, { store: store(), sessionId: 'session-1', empty: createElement('div'), compact }),
    );
    const classOf = (testId: string, inner: string) =>
      markup.split(`data-testid="${testId}"`)[1]!.match(new RegExp(`class="([^"]*${inner}[^"]*)"`))![1]!;
    return {
      user: classOf('entry-user', 'bg-po-rail'),
      assistant: classOf('entry-text', 'leading-relaxed'),
      thinking: classOf('entry-thinking', 'text-po-dim'),
    };
  };

  it('reads the conversation at 15px and a compact fold at 13px, with the same leading for both speakers', () => {
    const full = prose(false);
    expect(full.user).toContain('text-lg');
    expect(full.assistant).toContain('text-lg');
    expect(full.thinking).toContain('text-base');
    for (const cls of [full.user, full.assistant]) expect(cls).toContain('leading-relaxed');

    const compact = prose(true);
    expect(compact.user).toContain('text-base');
    expect(compact.assistant).toContain('text-base');
    expect(compact.thinking).toContain('text-sm');
    for (const cls of [compact.user, compact.assistant]) expect(cls).not.toContain('text-lg');
  });
});
describe('Timeline tool props', () => {
  it("uses the transcript session's statuses for renderer selection and binds actions to that session", () => {
    sessionStoreFor('session-bound').setState(() => ({
      ...initialSessionState,
      statuses: { 'po-mcp': 'parent' },
    }));
    const PluginMessage = (props: ToolMessageRenderProps) =>
      createElement('span', {
        'data-testid': 'plugin-tool-message',
        'data-session-id': props.sessionId,
        'data-status': props.statuses['po-mcp'] ?? 'none',
      });
    installWebPlugins([
      defineWebPlugin({
        id: 'tools',
        toolRenderers: [
          {
            tools: ['exact_tool'],
            message: PluginMessage,
          },
          {
            tools: [],
            matches: (name, statuses) =>
              name === 'github_search' && (statuses['po-mcp'] ?? '').split(',').includes('github'),
            message: PluginMessage,
          },
        ],
      }),
    ]);
    const store = new Store({
      ...initialSessionState,
      statuses: { 'po-mcp': 'github' },
      entries: [
        {
          kind: 'tool' as const,
          id: 'exact',
          toolCallId: 'call-exact',
          name: 'exact_tool',
          args: {},
          argSummary: '',
          result: null,
          output: '',
          isError: false,
          running: false,
        },
        {
          kind: 'tool' as const,
          id: 'matched',
          toolCallId: 'call-matched',
          name: 'github_search',
          args: {},
          argSummary: '',
          result: null,
          output: '',
          isError: false,
          running: false,
        },
      ],
    });

    const markup = renderToStaticMarkup(
      createElement(Transcript, {
        store,
        sessionId: 'session-bound',
        empty: createElement('div'),
      }),
    );

    expect(markup).toContain('data-session-id="session-bound"');
    expect(markup).toContain('data-status="github"');
    expect(markup.match(/data-tool-renderer="plugin"/g)).toHaveLength(2);
  });
});

describe('Timeline post-hook badges', () => {
  const entry = (id: string, toolCallId: string) => ({
    kind: 'tool' as const,
    id,
    toolCallId,
    name: 'hook_test_tool',
    args: {},
    argSummary: id,
    result: null,
    output: '',
    isError: false,
    running: false,
  });
  const render = (statuses: Record<string, string>, grouped = false) => {
    sessionStoreFor('hook-session').setState(() => ({ ...initialSessionState, statuses }));
    return renderToStaticMarkup(
      createElement(Transcript, {
        store: new Store({
          ...initialSessionState,
          statuses,
          entries: grouped
            ? [entry('entry-first', 'call-first'), entry('entry-second', 'call-second')]
            : [entry('entry-first', 'call-first')],
        }),
        sessionId: 'hook-session',
        empty: createElement('div'),
      }),
    );
  };

  it.each(['host', 'plugin'] as const)('adds the badge to the %s shared header before the outcome', (renderer) => {
    if (renderer === 'plugin')
      installWebPlugins([
        defineWebPlugin({
          id: 'hook-renderer',
          toolRenderers: [
            {
              tools: ['hook_test_tool'],
              message: () =>
                createElement(MessageItem, { tone: 'ok' }, createElement(MessageItemHeader, { title: 'plugin' })),
            },
          ],
        }),
      ]);
    const markup = render({ 'repository-hooks:call-first:post': '  Running post hook: verify repository  ' });
    expect(markup).toContain(`data-tool-renderer="${renderer}"`);
    expect(markup.match(/data-testid="tool-hook-status"/g)).toHaveLength(1);
    expect(markup).toContain('>HOOK</span>');
    expect(markup).toContain('title="Running post hook: verify repository"');
    expect(markup).toContain('aria-label="Running post hook: verify repository"');
    expect(markup.indexOf('data-testid="tool-hook-status"')).toBeLessThan(markup.indexOf('data-testid="tool-status"'));
  });

  it('attributes a grouped badge only to its matching call row', () => {
    const closed = render({ 'repository-hooks:call-second:post': 'second hook' }, true);
    expect(closed).toContain('aria-expanded="false"');
    expect(closed).not.toContain('data-testid="entry-tool"');
    groupState.expanded = true;
    const markup = render({ 'repository-hooks:call-second:post': 'second hook' }, true);
    expect(markup).toContain('data-testid="entry-tool-group"');
    const rows = markup.split('data-testid="entry-tool"').slice(1);
    expect(rows).toHaveLength(2);
    expect(rows[0]).not.toContain('tool-hook-status');
    expect(rows[1]).toContain('data-testid="tool-hook-status"');
    expect(rows[1]).toContain('aria-label="second hook"');
    expect(markup.match(/data-testid="tool-hook-status"/g)).toHaveLength(1);
  });

  it.each([
    ['an image', { content: [{ type: 'image', data: 'AAAA', mimeType: 'image/png' }], details: undefined }],
    [
      'a video',
      {
        content: [],
        details: { blocks: [{ type: 'resource', resource: { mimeType: 'video/mp4', uri: 'https://x/v.mp4' } }] },
      },
    ],
    [
      'an App nested in exec',
      { content: [], details: { calls: [{ result: { details: { app: { resourceUri: 'ui://s/a.html' } } } }] } },
    ],
  ])('opens a group holding %s, keeping the rest collapsed', (_label, result) => {
    const plain = render({}, true);
    expect(plain).toContain('aria-expanded="false"');
    const markup = renderToStaticMarkup(
      createElement(Transcript, {
        store: new Store({
          ...initialSessionState,
          entries: [entry('entry-first', 'call-first'), { ...entry('entry-second', 'call-second'), result }],
        }),
        sessionId: 'hook-session',
        empty: createElement('div'),
      }),
    );
    expect(markup).toContain('data-testid="entry-tool-group"');
    expect(markup).toContain('aria-expanded="true"');
    expect(markup.split('data-testid="entry-tool"').slice(1)).toHaveLength(2);
  });

  it.each<Record<string, string>>([
    {},
    { 'repository-hooks:call-first:post': '' },
    { 'repository-hooks:call-first:post': '  \t ' },
    { 'repository-hooks:call-first:pre': 'pre hook' },
    { 'repository-hooks:other-call:post': 'other hook' },
    { 'repository-hooks:entry-first:post': 'entry id is not call id' },
  ])('omits cleared, blank, pre and unrelated statuses: %j', (statuses) => {
    expect(render(statuses)).not.toContain('tool-hook-status');
  });
});

it('keeps default transcript rendering and permits opt-in verified turn presentation without thinking', () => {
  const store = new Store({
    ...initialSessionState,
    entries: [
      {
        kind: 'assistant' as const,
        id: 'reply',
        turnId: 'run-1',
        text: 'Visible reply',
        thinking: 'Private thinking',
        streaming: false,
      },
      { kind: 'settled' as const, id: 'settled:run-1', tools: 0, entryIds: ['reply'] },
      { kind: 'assistant' as const, id: 'legacy', text: 'Legacy reply', thinking: '', streaming: false },
    ],
  });
  const standard = renderToStaticMarkup(createElement(Transcript, { store, sessionId: 'session-1', empty: null }));
  expect(standard).toContain('Private thinking');
  let turns = 0;
  const quiet = renderToStaticMarkup(
    createElement(Transcript, {
      store,
      sessionId: 'session-1',
      empty: null,
      showThinking: false,
      renderTurn: ({ turn, renderEntry }) => {
        turns++;
        return createElement(
          'section',
          { 'data-turn-id': turn.id },
          turn.sequence.map((entry) => renderEntry(entry)),
        );
      },
    }),
  );
  expect(turns).toBe(1);
  expect(quiet).toContain('data-turn-id="turn:run-1"');
  expect(quiet).toContain('Visible reply');
  // An unattributed reply after the run joins its response instead of falling back to a bare row.
  expect(quiet).toContain('Legacy reply');
  expect(quiet).not.toContain('Private thinking');
});

describe('Transcript of a background session', () => {
  it('reads streaming state from its own session, not the focused one', () => {
    const previous = sessionsStore.state;
    applySessionsSnapshot({
      sessions: [
        {
          id: 'background-session',
          name: 'Background',
          cwd: '/workspace',
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
          attach: 'attached',
        },
      ],
    });
    applySessionInteractions({ 'background-session': true, 'focused-session': false });
    sessionsStore.setState((state) => ({ ...state, activeId: 'focused-session' }));
    sessionStoreFor('focused-session').setState(() => ({ ...initialSessionState, streaming: true }));
    try {
      const markup = renderToStaticMarkup(
        createElement(Transcript, {
          store: new Store({
            ...initialSessionState,
            entries: [{ kind: 'user' as const, id: 'u1', text: 'hello' }],
          }),
          sessionId: 'background-session',
          empty: createElement('div'),
        }),
      );
      // The focused session is streaming; the background transcript is not, so its rewind stays enabled.
      expect(markup).toMatch(/data-testid="entry-rewind"[^>]*title="Rewind to message"/);
    } finally {
      sessionStoreFor('focused-session').setState(() => ({ ...initialSessionState }));
      sessionsStore.setState(() => previous);
    }
  });
});

describe('First-session welcome', () => {
  it('stays through the Help notice and gives way to the first message', () => {
    const saved = JSON.stringify({ sessionId: 'session-1', poId: 'coding', name: 'Alex', interests: 'running' });
    vi.stubGlobal('window', { localStorage: { getItem: () => saved } });
    applySessionsSnapshot({
      sessions: [
        {
          id: 'session-1',
          name: 'Conversation',
          cwd: '/workspace',
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
          attach: 'attached',
        },
      ],
    });
    applySessionInteractions({ 'session-1': true });
    sessionsStore.setState((state) => ({ ...state, activeId: 'session-1' }));
    const notice = { kind: 'notice' as const, id: 'n1', text: 'Help mode activated.', tone: 'info' as const };
    sessionStoreFor('session-1').setState(() => ({ ...initialSessionState, entries: [notice] }));
    try {
      expect(renderToStaticMarkup(createElement(Timeline))).toContain('Hi Alex');
      sessionStoreFor('session-1').setState(() => ({
        ...initialSessionState,
        entries: [notice, { kind: 'user' as const, id: 'u1', text: 'hello' }],
      }));
      expect(renderToStaticMarkup(createElement(Timeline))).not.toContain('Hi Alex');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('Empty conversation', () => {
  const attachEmpty = (summary: { workspaceId?: string; dormant?: boolean } = {}) => {
    applySessionsSnapshot({
      sessions: [
        {
          id: 'session-2',
          name: 'New session',
          cwd: '/workspace',
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
          attach: 'attached',
        },
      ],
    });
    applySessionInteractions({ 'session-2': true });
    sessionsStore.setState((state) => {
      const meta = state.byId['session-2']!;
      return {
        ...state,
        activeId: 'session-2',
        byId: { ...state.byId, 'session-2': { ...meta, summary: { ...meta.summary, ...summary } } },
      };
    });
    sessionStoreFor('session-2').setState(() => ({ ...initialSessionState }));
  };
  const custom = ({ workspaceFree }: { workspaceFree: boolean }) =>
    createElement('p', null, workspaceFree ? 'custom free' : 'custom workspace');
  // Timeline's optional props param defeats createElement's `P extends {}` inference.
  const CustomTimeline = () => Timeline({ empty: custom });

  it('lets a template replace the attached empty state and tells it whether the session has a workspace', () => {
    attachEmpty({ workspaceId: 'w-free' });
    const previous = workspacesStore.state;
    try {
      expect(renderToStaticMarkup(createElement(CustomTimeline))).toContain('custom workspace');
      workspacesStore.setState((state) => ({
        ...state,
        byId: { ...state.byId, 'w-free': { id: 'w-free', kind: 'session' } as never },
      }));
      const markup = renderToStaticMarkup(createElement(CustomTimeline));
      expect(markup).toContain('custom free');
      expect(markup).not.toContain('No messages yet');
      // Without a template's own, the shared starters still avoid code for a workspace-free session.
      const shared = renderToStaticMarkup(createElement(Timeline));
      expect(shared).toContain('Draft a reply to a tricky email');
      expect(shared).not.toContain('working tree');
    } finally {
      workspacesStore.setState(() => previous);
    }
  });

  it('keeps the wake copy for a dormant session and the welcome for a first session', () => {
    attachEmpty({ dormant: true });
    expect(renderToStaticMarkup(createElement(CustomTimeline))).toContain('Wake the session');
    attachEmpty();
    const saved = JSON.stringify({ sessionId: 'session-2', poId: 'coding', name: 'Alex', interests: '' });
    vi.stubGlobal('window', { localStorage: { getItem: () => saved } });
    try {
      const markup = renderToStaticMarkup(createElement(CustomTimeline));
      expect(markup).toContain('Hi Alex');
      expect(markup).not.toContain('custom');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('wake initiative entries', () => {
  const renderTranscript = (entries: typeof initialSessionState.entries) => {
    const store = sessionStoreFor('wake-ui-test');
    store.setState((state) => ({ ...state, entries }));
    return renderToStaticMarkup(createElement(Transcript, { store, sessionId: 'wake-ui-test', empty: null }));
  };

  it('renders plain-text thought with assistant identity and continues the next assistant reply without repeating the header', () => {
    const markup = renderTranscript([
      {
        kind: 'initiative',
        id: 'init-1',
        slot: 'routine',
        turnId: 'turn-1',
        timestamp: 1_700_000_000_000,
        thought: 'The overnight build finished. I will check the results.',
      },
      {
        kind: 'assistant',
        id: 'reply-1',
        turnId: 'turn-1',
        timestamp: 1_700_000_060_000,
        thinking: '',
        streaming: false,
        text: 'All 42 checks passed.',
      },
    ]);
    expect(markup).toContain('data-testid="entry-initiative"');
    expect(markup).toContain('data-slot="routine"');
    expect(markup).toContain('data-sender-header="true"');
    expect(markup).toContain('The overnight build finished. I will check the results.');
    expect(markup).toContain('data-testid="entry-assistant"');
    expect(markup).toContain('data-sender-header="false"');
    expect(markup).toContain('All 42 checks passed.');
  });

  it('renders a neutral fallback cue when thought is omitted', () => {
    const markup = renderTranscript([
      {
        kind: 'initiative',
        id: 'init-empty',
        slot: 'reminder',
        timestamp: 1_700_000_000_000,
      },
    ]);
    expect(markup).toContain('data-testid="entry-initiative"');
    expect(markup).toContain('data-slot="reminder"');
    expect(markup).toContain('Checking in on a scheduled update.');
  });

  it('escapes HTML-like and markdown characters strictly as plain text', () => {
    const markup = renderTranscript([
      {
        kind: 'initiative',
        id: 'init-xss',
        slot: 'self',
        timestamp: 1_700_000_000_000,
        thought: '<script>alert(1)</script> **not bold**',
      },
    ]);
    expect(markup).toContain('&lt;script&gt;alert(1)&lt;/script&gt; **not bold**');
    expect(markup).not.toContain('<script>');
    expect(markup).not.toContain('<strong>');
  });
});
