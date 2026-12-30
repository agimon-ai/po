import {
  type ComposerCapture,
  defineSlot,
  defineWebPlugin,
  type TransientTab,
  type WebPluginContextItem,
  type WebPluginSlotProps,
} from '@agimon-ai/po-core/web';
import { bindBrowserTransport } from '@agimon-ai/po-web-security/browser';
import { createElement, Fragment, isValidElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { PluginPage } from '../../src/web/components/PluginPage';
import { DashboardRendererProvider, type DashboardRenderers } from '../../src/web/lib/dashboardRenderers';
import {
  activateWebPluginHost,
  activateWebPluginWorkspace,
  installHostWebPlugins,
  installSessionWebPlugins,
  installWebPlugins,
  installWorkspaceWebPlugins,
  resetWebPlugins,
  webPluginDiagnostics,
  webPluginRegistryForHost,
  webPluginRegistryRevision,
} from '../../src/web/lib/pluginRegistry';
import {
  pluginSessionContext,
  pluginSlotFills,
  pluginSlotProps,
  renderRegion,
} from '../../src/web/lib/pluginSlotProps';
import { bindSessionActivityRenderer, releaseSessionActivityRenderer } from '../../src/web/lib/sessionActivityRenderer';
import {
  bindSessionTranscriptRenderer,
  releaseSessionTranscriptRenderer,
} from '../../src/web/lib/sessionTranscriptRenderer';
import { bindThreadRenderer, releaseThreadRenderer } from '../../src/web/lib/threadRenderer';
import { ToolRendererBoundary } from '../../src/web/lib/ToolRendererBoundary';
import { bindTransport, releaseTransport } from '../../src/web/lib/transport';
import {
  appendComposerDraft,
  composerStore,
  resetComposerStore,
  updateComposerState,
} from '../../src/web/stores/composerStore';
import {
  applySessionInteractions,
  applySessionUpsert,
  resetSessions,
  setActiveSession,
} from '../../src/web/stores/sessionsStore';
import { setSessionCompacting } from '../../src/web/stores/sessionStore';
import { resetTransientTabs, transientTabsStore } from '../../src/web/stores/transientTabsStore';
import { dockTabFor, setDockOpen, setDockTab, uiStore } from '../../src/web/stores/uiStore';
import { useOpenSettings, usePluginSlotProps } from '../../src/web/stores/usePluginSlotProps';
import { applyWorkspaceUpsert, resetWorkspaces } from '../../src/web/stores/workspacesStore';

const navigate = vi.hoisted(() => vi.fn());
type FakeRouter = { history: { location: { pathname: string }; subscribe: () => () => void } };
const router = vi.hoisted(() => ({ current: null as FakeRouter | null }));
vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => navigate,
  useRouter: () => router.current,
  useSearch: () => undefined,
}));
const createGeneralSessionRequest = vi.hoisted(() => vi.fn());
const createWorkspaceSession = vi.hoisted(() => vi.fn());
vi.mock('../../src/web/lib/hubApi', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createGeneralSessionRequest,
  createWorkspaceSession,
}));
function Panel(): null {
  return null;
}

function Nested(): null {
  return null;
}

const noTabs = { open: (): void => undefined, close: (): void => undefined };
const noAppend = (): void => undefined;
const noAttach = (): void => undefined;

/** The fills a slot rendered, each unwrapped from the boundary that keeps a throwing fill to itself. */
function renderedFills(node: unknown): ReactElement<WebPluginSlotProps>[] {
  return (node as ReactElement<{ children: (failed: boolean) => ReactElement<WebPluginSlotProps> }>[]).map((boundary) =>
    boundary.props.children(false),
  );
}
afterEach(() => {
  resetWebPlugins();
  resetComposerStore();
  releaseThreadRenderer();
  releaseSessionActivityRenderer();
  releaseSessionTranscriptRenderer();
  releaseTransport();
  resetWorkspaces();
  createGeneralSessionRequest.mockReset();
  createWorkspaceSession.mockReset();
});

describe('pluginSlotProps', () => {
  it('rechecks interaction rights and session ownership before revealing an unsent draft', () => {
    resetSessions();
    applySessionUpsert({ session: { id: 'origin', name: 'Origin', attach: 'attached' } });
    applySessionInteractions({ origin: true });
    setActiveSession('origin');
    const dismiss = vi.fn();
    let props: ReturnType<typeof usePluginSlotProps> | undefined;
    function Probe() {
      props = usePluginSlotProps('origin', dismiss);
      return null;
    }
    renderToStaticMarkup(createElement(Probe));
    navigate.mockClear();
    setActiveSession('other');
    props?.handoffComposerDraft?.('stale');
    setActiveSession('origin');
    applySessionInteractions({ origin: false });
    props?.handoffComposerDraft?.('read-only');
    expect(dismiss).not.toHaveBeenCalled();
    expect(composerStore.state.origin).toBeUndefined();
    applySessionInteractions({ origin: true });
    props?.handoffComposerDraft?.('follow up');
    expect(composerStore.state.origin?.draft).toBe('follow up');
    expect(dismiss).toHaveBeenCalledOnce();
    expect(navigate).toHaveBeenCalledExactlyOnceWith({ to: '/session/$sessionId', params: { sessionId: 'origin' } });
    resetSessions();
  });

  it('reads the owning session on remount and switch, including restored compaction', () => {
    function Probe({ id }: { id: string }) {
      return String(usePluginSlotProps(id).compacting);
    }
    const read = (id: string) => renderToStaticMarkup(createElement(Probe, { id }));
    setSessionCompacting('plan-a', true);
    try {
      expect(read('plan-a')).toBe('true');
      expect(read('plan-b')).toBe('false');
      expect(read('plan-a')).toBe('true');
    } finally {
      setSessionCompacting('plan-a', false);
    }
    expect(read('plan-a')).toBe('false');
  });

  it('binds Space on the local host page but never falls back there for an unpaired General session', async () => {
    const request = vi.fn(async () => new Response());
    const unbind = bindBrowserTransport({ fetch: request, active: () => false });
    function Probe({ sessionId, onProps }: { sessionId: string | null; onProps: (props: WebPluginSlotProps) => void }) {
      onProps(usePluginSlotProps(sessionId));
      return null;
    }
    function binding(sessionId: string | null) {
      let transport: WebPluginSlotProps['spaceTransport'];
      renderToStaticMarkup(
        createElement(Probe, {
          sessionId,
          onProps: (props) => {
            transport = props.spaceTransport;
          },
        }),
      );
      expect(transport).toBeDefined();
      return transport!;
    }
    const path = '/api/plugins/space/files';
    try {
      await binding(null).request(path);
      expect(request).toHaveBeenCalledOnce();
      await expect(binding('22222222-2222-4222-8222-222222222222/general').request(path)).rejects.toThrow(/unpaired/u);
      expect(request).toHaveBeenCalledOnce();
    } finally {
      unbind();
    }
  });
  it('uses only the current app tree renderers, including nested fills and detached sessions', () => {
    function Probe({ sessionId = 's1' }: { sessionId?: string | null }) {
      const props = usePluginSlotProps(sessionId);
      return createElement(
        'div',
        null,
        props.renderThread('t1'),
        props.renderSessionActivity?.(),
        props.renderSessionTranscript?.('other'),
        props.renderSlot('owner.probe'),
      );
    }
    function Fill(props: WebPluginSlotProps) {
      return createElement('span', null, props.renderThread('nested'));
    }
    installWebPlugins([
      defineWebPlugin({
        id: 'owner',
        slots: [defineSlot({ slot: 'owner.probe' })],
        fills: [{ id: 'probe', slot: 'owner.probe', component: Fill }],
      }),
    ]);
    bindThreadRenderer(() => 'stale global renderer');
    const advanced: DashboardRenderers = {
      thread: (sessionId, threadId) => `advanced:${sessionId}/${threadId};`,
      activity: (sessionId) => `activity:${sessionId};`,
      transcript: (sessionId) => `transcript:${sessionId};`,
    };
    const elegant: DashboardRenderers = {
      ...advanced,
      thread: (sessionId, threadId) => `elegant:${sessionId}/${threadId};`,
    };
    const renderApp = (value: DashboardRenderers) =>
      createElement(DashboardRendererProvider, { value }, createElement(Probe));
    const html = renderToStaticMarkup(
      createElement(Fragment, null, renderApp(advanced), renderApp(elegant), createElement(Probe)),
    );
    expect(html).toBe(
      '<div>advanced:s1/t1;activity:s1;transcript:other;<span>advanced:s1/nested;</span></div><div>elegant:s1/t1;activity:s1;transcript:other;<span>elegant:s1/nested;</span></div><div><span></span></div>',
    );
    expect(
      renderToStaticMarkup(
        createElement(DashboardRendererProvider, { value: advanced }, createElement(Probe, { sessionId: null })),
      ),
    ).toBe('<div>transcript:other;<span></span></div>');
    expect(renderToStaticMarkup(createElement(Probe))).toBe('<div><span></span></div>');
  });
  it("renders a slot's component fills with the same props and reads a data slot through its handle", () => {
    const badges = defineSlot<{ label: string }>({
      slot: 'owner.badges',
      parse(input) {
        const label = (input as { label?: unknown } | null)?.label;
        return typeof label === 'string' ? { label } : null;
      },
    });
    installWebPlugins([
      defineWebPlugin({ id: 'owner', slots: [defineSlot({ slot: 'owner.items' }), badges] }),
      defineWebPlugin({
        id: 'filler',
        fills: [
          { slot: 'owner.items', id: 'two', order: 2, component: Nested },
          { slot: 'owner.items', id: 'one', order: 1, component: Panel },
          { slot: 'owner.badges', id: 'b', data: { label: 'beta' } },
          { slot: 'owner.badges', id: 'a', order: 1, data: { label: 'alpha' } },
        ],
      }),
    ]);
    const opened: Array<string | null> = [];
    const props = pluginSlotProps('s1', (tabId) => opened.push(tabId), {}, noTabs, noAppend, noAttach);

    const slot = props.renderSlot('owner.items') as ReactElement<{ children: (failed: boolean) => unknown }>[];
    // Each fill renders behind its own session-scoped boundary; keys stay stable across registry
    // revisions inside the same session and change when retargeting to another session.
    expect(slot.map((element) => [element.type, element.props.children(true)])).toEqual([
      [ToolRendererBoundary, null],
      [ToolRendererBoundary, null],
    ]);
    expect(slot[0]?.key).toMatch(/^s1:owner\.items:filler:one:\d+$/);
    expect(slot[1]?.key).toMatch(/^s1:owner\.items:filler:two:\d+$/);
    const otherSessionProps = pluginSlotProps('s2', (tabId) => opened.push(tabId), {}, noTabs, noAppend, noAttach);
    const otherSlot = otherSessionProps.renderSlot('owner.items') as ReactElement[];
    expect(otherSlot[0]?.key).not.toBe(slot[0]?.key);
    const rendered = renderedFills(slot);
    expect(rendered.map((element) => [isValidElement(element), element.type])).toEqual([
      [true, Panel],
      [true, Nested],
    ]);
    // Every fill receives the owner's own props, so a fill can render its own slots.
    expect(rendered[0]?.props.sessionId).toBe('s1');
    expect(rendered[0]?.props.renderSlot).toBe(props.renderSlot);
    rendered[0]?.props.openTab('subagents');
    expect(opened).toEqual(['subagents']);
    expect(typeof props.sendSessionFrame).toBe('function');

    expect(props.slotData(badges)).toEqual([
      { pluginId: 'filler', id: 'a', order: 1, data: { label: 'alpha' } },
      { pluginId: 'filler', id: 'b', order: 1000, data: { label: 'beta' } },
    ]);
    // Component fills are not data, data fills are not components.
    expect(props.slotData(defineSlot({ slot: 'owner.items' }))).toEqual([]);
    expect(props.renderSlot('owner.badges')).toEqual([]);
    expect(props.renderSlot('nobody.home')).toEqual([]);
  });

  it('binds structured composer context and actions contributed by independent plugins', () => {
    const item: WebPluginContextItem = {
      kind: 'work-item',
      source: 'agiflow',
      id: 'task-1',
      label: 'AGI-1: Fix auth',
      content: 'Fix the repository authentication flow.',
    };
    const attached: WebPluginContextItem[] = [];
    const captures: ComposerCapture[] = [];
    const opened: TransientTab[] = [];
    const sent: object[] = [];
    bindTransport((frame) => sent.push(frame));
    installWebPlugins([
      defineWebPlugin({
        id: 'team',
        contextActions: [
          {
            id: 'launch',
            label: 'Launch Agent',
            kinds: ['work-item'],
            run: ({ item: received, openTransientTab }) =>
              openTransientTab({ id: `team-${received.id}`, label: received.label, panel: Panel }),
          },
        ],
      }),
      defineWebPlugin({
        id: 'unrelated',
        contextActions: [{ id: 'inspect', label: 'Inspect image', kinds: ['image'], run: () => undefined }],
      }),
    ]);
    const props = pluginSlotProps(
      's1',
      () => undefined,
      {},
      { open: (tab) => opened.push(tab), close: () => undefined },
      noAppend,
      (context) => attached.push(context),
      (capture) => captures.push(capture),
    );

    props.attachComposerContext(item);
    const capture: ComposerCapture = { data: 'iVBORw==', mimeType: 'image/png', context: item };
    props.attachComposerCapture(capture);
    const actions = props.contextActionsFor(item);
    expect(attached).toEqual([item]);
    expect(captures).toEqual([capture]);
    expect(sent).toEqual([]);
    expect(actions.map(({ id, label }) => [id, label])).toEqual([['team.launch', 'Launch Agent']]);
    actions[0]?.run();
    expect(opened.map((tab) => tab.id)).toEqual(['team-task-1']);
  });

  it('orders namespaced context actions and binds focused or detached session context', () => {
    const item: WebPluginContextItem = {
      kind: 'work-item',
      source: 'agiflow',
      id: 'task-2',
      label: 'AGI-2: Add tests',
      content: 'Add focused host coverage for plugin actions.',
    };
    const image: WebPluginContextItem = {
      kind: 'image',
      source: 'uploads',
      id: 'image-1',
      label: 'Screenshot',
      content: 'A screenshot attachment.',
    };
    const runs: Array<{ id: string; item: WebPluginContextItem; sessionId: string | null }> = [];

    installWebPlugins([
      defineWebPlugin({
        id: 'beta',
        contextActions: [
          {
            id: 'review',
            label: 'Review',
            order: 20,
            kinds: ['work-item'],
            run: ({ item: received, sessionId }) => runs.push({ id: 'beta.review', item: received, sessionId }),
          },
        ],
      }),
      defineWebPlugin({
        id: 'alpha',
        contextActions: [
          {
            id: 'start',
            label: 'Start',
            detail: 'Start with this work item',
            order: 10,
            kinds: ['work-item'],
            run: ({ item: received, sessionId }) => runs.push({ id: 'alpha.start', item: received, sessionId }),
          },
        ],
      }),
    ]);

    const focused = pluginSlotProps('focused-session', () => undefined, {}, noTabs, noAppend, noAttach);
    const focusedActions = focused.contextActionsFor(item);
    expect(focusedActions.map(({ id, label }) => [id, label])).toEqual([
      ['alpha.start', 'Start'],
      ['beta.review', 'Review'],
    ]);
    expect(focusedActions[0]?.detail).toBe('Start with this work item');
    expect(focused.contextActionsFor(image)).toEqual([]);

    focusedActions.forEach((action) => action.run());

    const detached = pluginSlotProps(null, () => undefined, {}, noTabs, noAppend, noAttach);
    detached.contextActionsFor(item).forEach((action) => action.run());

    expect(runs).toEqual([
      { id: 'alpha.start', item, sessionId: 'focused-session' },
      { id: 'beta.review', item, sessionId: 'focused-session' },
      { id: 'alpha.start', item, sessionId: null },
      { id: 'beta.review', item, sessionId: null },
    ]);
  });

  it('binds composer draft appends to the focused session', () => {
    updateComposerState('s1', (state) => ({ ...state, draft: 'existing' }));
    updateComposerState('s2', (state) => ({ ...state, draft: 'other' }));

    const props = pluginSlotProps(
      's1',
      () => undefined,
      {},
      noTabs,
      (text) => appendComposerDraft('s1', text),
      noAttach,
    );
    props.appendComposerDraft(' transcript ');

    expect(composerStore.state.s1?.draft).toBe('existing transcript');
    expect(composerStore.state.s2?.draft).toBe('other');
    pluginSlotProps(
      null,
      () => undefined,
      {},
      noTabs,
      (text) => appendComposerDraft(null, text),
      noAttach,
    ).appendComposerDraft('detached');
    expect(Object.keys(composerStore.state)).toEqual(['s1', 's2']);
  });
});

describe('the statuses a plugin component receives', () => {
  it('hands every fill the session footer statuses, and the same object to a nested slot', () => {
    const seen: Array<Readonly<Record<string, string>>> = [];
    const Leaf = (props: WebPluginSlotProps): null => {
      seen.push(props.statuses);
      return null;
    };
    installWebPlugins([
      defineWebPlugin({ id: 'owner', slots: [defineSlot({ slot: 'owner.items' })] }),
      defineWebPlugin({ id: 'filler', fills: [{ slot: 'owner.items', id: 'one', component: Leaf }] }),
    ]);

    const statuses = { 'po-voice': 'voice auto: listening' };
    const props = pluginSlotProps('s1', () => undefined, statuses, noTabs, noAppend, noAttach);
    expect(props.statuses).toBe(statuses);

    const rendered = renderedFills(props.renderSlot('owner.items'));
    expect(rendered[0]?.props.statuses).toBe(statuses);
  });
});

describe('the runtime tabs and threads a plugin component may open', () => {
  it('hands transient tab actions to the host and renders a thread through the bound view', () => {
    const opened: TransientTab[] = [];
    const closed: string[] = [];
    const props = pluginSlotProps(
      's1',
      () => undefined,
      {},
      {
        open: (tab) => opened.push(tab),
        close: (tabId) => closed.push(tabId),
      },
      noAppend,
      noAttach,
    );
    const tab: TransientTab = { id: 'owner-thing-1', label: 'thing', panel: Panel };
    props.openTransientTab(tab);
    props.closeTransientTab('owner-thing-1');
    expect(opened).toEqual([tab]);
    expect(closed).toEqual(['owner-thing-1']);

    // Nothing is bound before the app mounts, and a thread needs a focused session.
    expect(props.renderThread('run-1')).toBeNull();
    bindThreadRenderer((sessionId, threadId) => createElement(Panel, { key: `${sessionId}/${threadId}` }));
    const rendered = props.renderThread('run-1') as ReactElement;
    expect(isValidElement(rendered)).toBe(true);
    expect(rendered.key).toBe('s1/run-1');
    expect(pluginSlotProps(null, () => undefined, {}, noTabs, noAppend, noAttach).renderThread('run-1')).toBeNull();
  });

  it('renders bound session activity only for a focused session', () => {
    const props = pluginSlotProps('s1', () => undefined, {}, noTabs, noAppend, noAttach);
    expect(props.renderSessionActivity?.()).toBeNull();

    bindSessionActivityRenderer((sessionId, onOpenConversation) =>
      createElement('button', { key: sessionId, onClick: onOpenConversation }),
    );
    const rendered = props.renderSessionActivity?.() as ReactElement;
    expect(isValidElement(rendered)).toBe(true);
    expect(rendered.key).toBe('s1');
    expect(pluginSlotProps(null, () => undefined, {}, noTabs, noAppend, noAttach).renderSessionActivity?.()).toBeNull();
  });

  it('renders another session transcript by id, focused session or not', () => {
    const props = pluginSlotProps('s1', () => undefined, {}, noTabs, noAppend, noAttach);
    expect(props.renderSessionTranscript?.('child')).toBeNull();

    bindSessionTranscriptRenderer((sessionId, options) =>
      createElement('section', { key: `${sessionId}/${options?.limit ?? 'all'}` }),
    );
    const rendered = props.renderSessionTranscript?.('child', { limit: 5 }) as ReactElement;
    expect(isValidElement(rendered)).toBe(true);
    expect(rendered.key).toBe('child/5');
    const unfocused = pluginSlotProps(null, () => undefined, {}, noTabs, noAppend, noAttach).renderSessionTranscript;
    if (unfocused === undefined) throw new Error('renderSessionTranscript is always provided by the host');
    expect((unfocused('child') as ReactElement).key).toBe('child/all');
  });
});

describe('the settings page a plugin component may open', () => {
  it('opens legacy environment links only in the authorized host registry', () => {
    const host = '33333333-3333-4333-8333-333333333333';
    const other = '44444444-4444-4444-8444-444444444444';
    const vault = defineWebPlugin({
      id: 'vault',
      settingsPanels: [{ id: 'vault', label: 'Vault', detail: '', component: Panel }],
    });
    for (const id of [host, other]) webPluginRegistryForHost(id).installWebPlugins([vault]);
    let open: ReturnType<typeof useOpenSettings> | undefined;
    function Probe({ allowed }: { allowed: boolean }) {
      open = useOpenSettings(host, 'ws', undefined, allowed);
      return null;
    }
    navigate.mockClear();
    renderToStaticMarkup(createElement(Probe, { allowed: false }));
    open?.('vault');
    open?.('environment');
    renderToStaticMarkup(createElement(Probe, { allowed: true }));
    open?.(other + '/environment');
    expect(navigate).not.toHaveBeenCalled();
    open?.('environment');
    expect(navigate).toHaveBeenCalledExactlyOnceWith({
      to: '/settings/$section',
      params: { section: host + '/vault' },
      search: { workspace: 'ws' },
    });
  });

  it('navigates to a section the host knows and leaves an unknown id alone', () => {
    const opened = vi.fn();
    let props: ReturnType<typeof usePluginSlotProps> | undefined;
    function Probe() {
      props = usePluginSlotProps('s1', opened);
      return null;
    }
    renderToStaticMarkup(createElement(Probe));
    navigate.mockClear();
    props?.openSettings?.('not-a-section');
    expect(navigate).not.toHaveBeenCalled();
    expect(opened).not.toHaveBeenCalled();
    props?.openSettings?.('providers');
    expect(opened).toHaveBeenCalledOnce();
    expect(navigate).toHaveBeenCalledExactlyOnceWith({ to: '/settings/$section', params: { section: 'providers' } });
  });

  it('adds workspace scope for moved repository panels and preserves host scope with workspace context', () => {
    const Panel = () => null;
    installWebPlugins([
      defineWebPlugin({
        id: 'reader',
        settingsPanels: [
          { id: 'reader-connection', label: 'Reader', detail: '', pluginPage: 'Reader', component: Panel },
        ],
      }),
    ]);
    installWorkspaceWebPlugins('ws-1', [
      defineWebPlugin({
        id: 'reader',
        workspace: {
          repositorySettingsPanel: { label: 'Reader repository', detail: '', pluginPage: 'Reader', component: Panel },
        },
      }),
    ]);
    activateWebPluginWorkspace('ws-1');
    let open: ReturnType<typeof useOpenSettings> | undefined;
    function Probe() {
      open = useOpenSettings(undefined, 'ws-1');
      return null;
    }
    renderToStaticMarkup(createElement(Probe));
    navigate.mockClear();
    open?.('reader-connection');
    expect(navigate).toHaveBeenCalledWith({
      to: '/plugins/$pluginId',
      params: { pluginId: 'local:reader' },
      hash: 'settings',
      search: { workspace: 'ws-1' },
    });
    navigate.mockClear();
    open?.('repository-reader');
    expect(navigate).toHaveBeenCalledWith({
      to: '/plugins/$pluginId',
      params: { pluginId: 'local:reader' },
      hash: 'settings',
      search: { workspace: 'ws-1', scope: 'workspace' },
    });
  });
});

describe('a chat a plugin component may start', () => {
  it('starts a plain session with the profile on the page host and opens it once listed', async () => {
    resetSessions();
    const host = '33333333-3333-4333-8333-333333333333';
    createGeneralSessionRequest.mockResolvedValueOnce({ sessionId: 'chat' }).mockResolvedValueOnce({ error: 'No.' });
    let props: ReturnType<typeof usePluginSlotProps> | undefined;
    function Probe() {
      props = usePluginSlotProps(null, undefined, undefined, undefined, host);
      return null;
    }
    renderToStaticMarkup(createElement(Probe));
    navigate.mockClear();
    const started = props?.startChat?.('rhea');
    await Promise.resolve();
    expect(createGeneralSessionRequest).toHaveBeenCalledWith({ selection: { profile: 'rhea' } }, host);
    applySessionUpsert(
      {
        session: {
          id: 'chat',
          name: 'Chat',
          cwd: '/home',
          createdAt: '2026-10-23T00:00:00.000Z',
          updatedAt: '2026-10-23T00:00:00.000Z',
          phase: 'idle',
          phaseSince: '2026-10-23T00:00:00.000Z',
          attach: 'attached',
          pendingMessageCount: 0,
          everPrompted: false,
          awaitingInput: false,
        },
      },
      host,
    );
    expect(await started).toBeUndefined();
    expect(navigate).toHaveBeenCalledExactlyOnceWith({
      to: '/session/$sessionId',
      params: { sessionId: `${host}/chat` },
    });
    expect(await props?.startChat?.('rhea')).toBe('No.');
    resetSessions();
  });

  it('starts a workspace session for an unqualified regular workspaceId and propagates errors', async () => {
    resetSessions();
    createWorkspaceSession.mockResolvedValueOnce({ sessionId: 'ws-chat' }).mockResolvedValueOnce({ error: 'Denied.' });
    let props: ReturnType<typeof usePluginSlotProps> | undefined;
    function Probe() {
      props = usePluginSlotProps(null, undefined, undefined, 'ws-1');
      return null;
    }
    renderToStaticMarkup(createElement(Probe));
    navigate.mockClear();
    const started = props?.startChat?.('repo-only');
    await Promise.resolve();
    expect(createWorkspaceSession).toHaveBeenCalledExactlyOnceWith('ws-1', { selection: { profile: 'repo-only' } });
    expect(createGeneralSessionRequest).not.toHaveBeenCalled();
    applySessionUpsert({
      session: {
        id: 'ws-chat',
        name: 'Repo Chat',
        cwd: '/repo',
        createdAt: '2026-10-23T00:00:00.000Z',
        updatedAt: '2026-10-23T00:00:00.000Z',
        phase: 'idle',
        phaseSince: '2026-10-23T00:00:00.000Z',
        attach: 'attached',
        pendingMessageCount: 0,
        everPrompted: false,
        awaitingInput: false,
      },
    });
    expect(await started).toBeUndefined();
    expect(navigate).toHaveBeenCalledExactlyOnceWith({
      to: '/session/$sessionId',
      params: { sessionId: 'ws-chat' },
    });
    expect(await props?.startChat?.('repo-only')).toBe('Denied.');
    resetSessions();
  });

  it('starts a workspace session for a host-qualified regular workspaceId and qualifies navigation', async () => {
    resetSessions();
    const host = '44444444-4444-4444-8444-444444444444';
    const workspaceId = `${host}/ws-2`;
    createWorkspaceSession.mockResolvedValueOnce({
      sessionId: 'ws-host-chat',
      session: {
        id: 'ws-host-chat',
        name: 'Host Repo Chat',
        cwd: '/repo',
        createdAt: '2026-10-23T00:00:00.000Z',
        updatedAt: '2026-10-23T00:00:00.000Z',
        phase: 'idle',
        phaseSince: '2026-10-23T00:00:00.000Z',
        attach: 'attached',
        pendingMessageCount: 0,
        everPrompted: false,
        awaitingInput: false,
      },
    });
    let props: ReturnType<typeof usePluginSlotProps> | undefined;
    function Probe() {
      props = usePluginSlotProps(null, undefined, undefined, workspaceId, host);
      return null;
    }
    renderToStaticMarkup(createElement(Probe));
    navigate.mockClear();
    expect(await props?.startChat?.('plugin-only')).toBeUndefined();
    expect(createWorkspaceSession).toHaveBeenCalledExactlyOnceWith(workspaceId, {
      selection: { profile: 'plugin-only' },
    });
    expect(createGeneralSessionRequest).not.toHaveBeenCalled();
    expect(navigate).toHaveBeenCalledExactlyOnceWith({
      to: '/session/$sessionId',
      params: { sessionId: `${host}/ws-host-chat` },
    });
    resetSessions();
  });

  it('falls back to a general session when the workspace has kind session', async () => {
    resetSessions();
    const host = '55555555-5555-4555-8555-555555555555';
    const workspaceId = `${host}/ws-session`;
    applyWorkspaceUpsert(
      {
        workspace: {
          id: 'ws-session',
          name: 'Scratch',
          root: '/tmp/scratch',
          kind: 'session',
          createdAt: '2026-10-23T00:00:00.000Z',
        },
      },
      host,
    );
    createGeneralSessionRequest.mockResolvedValueOnce({
      sessionId: 'general-chat',
      session: {
        id: 'general-chat',
        name: 'General',
        cwd: '/tmp/scratch',
        createdAt: '2026-10-23T00:00:00.000Z',
        updatedAt: '2026-10-23T00:00:00.000Z',
        phase: 'idle',
        phaseSince: '2026-10-23T00:00:00.000Z',
        attach: 'attached',
        pendingMessageCount: 0,
        everPrompted: false,
        awaitingInput: false,
      },
    });
    let props: ReturnType<typeof usePluginSlotProps> | undefined;
    function Probe() {
      props = usePluginSlotProps(null, undefined, undefined, workspaceId, host);
      return null;
    }
    renderToStaticMarkup(createElement(Probe));
    navigate.mockClear();
    expect(await props?.startChat?.('rhea')).toBeUndefined();
    expect(createWorkspaceSession).not.toHaveBeenCalled();
    expect(createGeneralSessionRequest).toHaveBeenCalledExactlyOnceWith({ selection: { profile: 'rhea' } }, host);
    expect(navigate).toHaveBeenCalledExactlyOnceWith({
      to: '/session/$sessionId',
      params: { sessionId: `${host}/general-chat` },
    });
    resetSessions();
  });
});

describe('the session a plugin component may open', () => {
  it('resolves with the destination session and aborts a superseded request', async () => {
    resetSessions();
    resetTransientTabs();
    navigate.mockClear();
    applySessionUpsert({ session: { id: 'target', attach: 'attached' } });
    let signal: AbortSignal | undefined;
    const tab = { id: 'run', label: 'Run', panel: Panel };
    const request = { version: 1, groupId: 'team', descriptor: { v: 1, kind: 'run', params: { id: 'run' } } } as const;
    installSessionWebPlugins('target', [
      defineWebPlugin({
        id: 'team',
        activityGroups: [
          {
            name: 'team',
            keys: 't',
            transientTab: () => tab,
            resolveTransientTab: async (_, ctx) => {
              expect(ctx.sessionId).toBe('target');
              expect(ctx.slotProps.sessionId).toBe('target');
              expect(ctx.slotProps.resolveSessionLiveStatus?.('target')?.authorization).toBe('read-only');
              if (!signal) {
                signal = ctx.signal;
                await new Promise<void>((resolve) =>
                  ctx.signal.addEventListener('abort', () => resolve(), { once: true }),
                );
              }
              return { status: 'resolved', tab };
            },
          },
        ],
      }),
    ]);
    let props: WebPluginSlotProps | undefined;
    function Probe() {
      props = usePluginSlotProps('origin');
      return null;
    }
    renderToStaticMarkup(createElement(Probe));
    expect(props?.supportsSessionTransientTab).toBe(true);
    props?.openSession?.('target', { transientTab: request });
    await vi.waitFor(() => expect(signal).toBeDefined());
    props?.openSession?.('target', { transientTab: request });
    await vi.waitFor(() =>
      expect(navigate).toHaveBeenCalledExactlyOnceWith({
        to: '/session/$sessionId/$tabId',
        params: { sessionId: 'target', tabId: 'run' },
      }),
    );
    expect(signal?.aborted).toBe(true);
    expect(transientTabsStore.state.target?.[0]?.id).toBe('run');
    resetSessions();
    resetTransientTabs();
  });
  it('waits for a session the plugin just started to reach the list before navigating', async () => {
    resetSessions();
    const opened = vi.fn();
    let props: ReturnType<typeof usePluginSlotProps> | undefined;
    function Probe() {
      props = usePluginSlotProps('s1', opened);
      return null;
    }
    renderToStaticMarkup(createElement(Probe));
    navigate.mockClear();
    props?.openSession?.('fresh');
    await Promise.resolve();
    expect(navigate).not.toHaveBeenCalled();
    applySessionUpsert({
      type: 'session_upsert',
      session: {
        id: 'fresh',
        name: 'Change: event',
        cwd: '/workspace',
        createdAt: '2026-10-23T00:00:00.000Z',
        updatedAt: '2026-10-23T00:00:00.000Z',
        phase: 'idle',
        phaseSince: '2026-10-23T00:00:00.000Z',
        attach: 'attached',
        pendingMessageCount: 0,
        everPrompted: false,
        awaitingInput: false,
      },
    });
    await vi.waitFor(() =>
      expect(navigate).toHaveBeenCalledExactlyOnceWith({ to: '/session/$sessionId', params: { sessionId: 'fresh' } }),
    );
    expect(opened).toHaveBeenCalledOnce();
    resetSessions();
  });
});

describe('the organization chart a plugin component may open', () => {
  it('binds the page owning host when the selection omits one and opens the canvas', () => {
    const opened = vi.fn();
    let props: ReturnType<typeof usePluginSlotProps> | undefined;
    function Probe() {
      props = usePluginSlotProps(null, opened, undefined, undefined, 'remote-host');
      return null;
    }
    renderToStaticMarkup(createElement(Probe));
    navigate.mockClear();
    props?.openOrgChart?.({ workspace: 'ws-1', session: 's-1' });
    expect(navigate).toHaveBeenCalledExactlyOnceWith({
      to: '/org-chart',
      search: { host: 'remote-host', workspace: 'ws-1', session: 's-1', view: 'canvas' },
    });
    props?.openOrgChart?.({ host: 'other' });
    expect(navigate).toHaveBeenLastCalledWith({ to: '/org-chart', search: { host: 'other', view: 'canvas' } });
    expect(opened).toHaveBeenCalledTimes(2);
  });
});

describe('the plugin page a plugin component may open', () => {
  it('opens a global page even when a workspace without that page is active', () => {
    const host = '11111111-1111-4111-8111-111111111111';
    const registry = webPluginRegistryForHost(host);
    registry.installHostWebPlugins([
      { id: 'pager', host: { fills: [{ slot: 'page', id: 'demo', component: Panel }] } },
    ]);
    registry.installWorkspaceWebPlugins(`${host}/workspace`, []);
    registry.activateWebPluginWorkspace(`${host}/workspace`);
    activateWebPluginHost(host);
    let props: ReturnType<typeof usePluginSlotProps> | undefined;
    function Probe() {
      props = usePluginSlotProps(null);
      return null;
    }
    renderToStaticMarkup(createElement(Probe));
    navigate.mockClear();
    props?.openPage?.('demo');
    expect(navigate).toHaveBeenCalledExactlyOnceWith({ to: '/page/$pageId', params: { pageId: 'demo' } });
  });

  it('navigates to a page a fill draws, leaves an unknown id alone, and names the page shown', () => {
    installWebPlugins([defineWebPlugin({ id: 'pager', fills: [{ slot: 'page', id: 'demo', component: Panel }] })]);
    const opened = vi.fn();
    let props: ReturnType<typeof usePluginSlotProps> | undefined;
    function Probe() {
      props = usePluginSlotProps('s1', opened);
      return null;
    }
    renderToStaticMarkup(createElement(Probe));
    expect(props?.activePageId).toBeUndefined();
    navigate.mockClear();
    props?.openPage?.('missing');
    expect(navigate).not.toHaveBeenCalled();
    expect(opened).not.toHaveBeenCalled();
    props?.openPage?.('demo');
    expect(opened).toHaveBeenCalledOnce();
    expect(navigate).toHaveBeenCalledExactlyOnceWith({ to: '/page/$pageId', params: { pageId: 'demo' } });
    navigate.mockClear();
    props?.openPage?.('demo', 'rhea');
    expect(navigate).toHaveBeenCalledExactlyOnceWith({
      to: '/page/$pageId',
      params: { pageId: 'demo' },
      search: { item: 'rhea' },
    });

    router.current = { history: { location: { pathname: '/page/demo' }, subscribe: () => () => undefined } };
    renderToStaticMarkup(createElement(Probe));
    expect(props?.activePageId).toBe('demo');
    router.current = null;
  });

  it('draws the page fill when a layout hands in only empty children', () => {
    installWebPlugins([
      defineWebPlugin({
        id: 'pager',
        fills: [{ slot: 'page', id: 'demo', component: () => createElement('p', null, 'demo page') }],
      }),
    ]);
    const page = (...children: ReactElement[]) =>
      renderToStaticMarkup(createElement(PluginPage, { pageId: 'demo', sessionId: null }, null, ...children, null));
    expect(page()).toContain('demo page');
    expect(page(createElement('p', null, 'host page'))).not.toContain('demo page');
  });

  it('opens the dock and selects the requested dock face for the session', () => {
    setDockOpen(false);
    setDockTab('s1', 'artifacts');
    let props: ReturnType<typeof usePluginSlotProps> | undefined;
    function Probe() {
      props = usePluginSlotProps('s1');
      return null;
    }
    renderToStaticMarkup(createElement(Probe));
    props?.openDockFace?.('   ');
    expect(dockTabFor(uiStore.state, 's1')).toBe('artifacts');
    expect(uiStore.state.dockOpen).toBe(false);
    props?.openDockFace?.('authoring');
    expect(dockTabFor(uiStore.state, 's1')).toBe('authoring');
    expect(uiStore.state.dockOpen).toBe(true);
  });
});

describe('pluginSessionContext', () => {
  it('projects the ids and relation a plugin can build on, never paths', () => {
    expect(
      pluginSessionContext('child', { workspaceId: 'ws', parentSessionId: 'parent', sessionProvenance: 'worktree' }),
    ).toEqual({ sessionId: 'child', workspaceId: 'ws', parentSessionId: 'parent', provenance: 'worktree' });
    expect(pluginSessionContext('solo', {})).toEqual({ sessionId: 'solo' });
  });

  it('has nothing to say before the hub reports the session', () => {
    expect(pluginSessionContext(null, { workspaceId: 'ws' })).toBeUndefined();
    expect(pluginSessionContext('pending', undefined)).toBeUndefined();
  });
});

describe('explicit workspace plugin props', () => {
  it('keeps nested fills and metadata on the owning host despite another host being focused', () => {
    const owner = '11111111-1111-4111-8111-111111111111';
    const foreign = '22222222-2222-4222-8222-222222222222';
    const workspaceId = `${owner}/same`;
    const details = defineSlot<{ label: string }>({ slot: 'product.details' });
    webPluginRegistryForHost(owner).installHostWebPlugins([
      {
        id: 'product',
        host: {
          slots: [details],
          fills: [{ slot: details.slot, id: 'shared', data: { label: 'global' }, component: Panel }],
        },
      },
    ]);
    webPluginRegistryForHost(owner).installWorkspaceWebPlugins(workspaceId, [
      {
        id: 'product',
        workspace: {
          slots: [details],
          fills: [
            { slot: details.slot, id: 'shared', data: { label: 'workspace' }, component: Nested },
            { slot: 'page', id: 'product', component: Panel },
          ],
        },
      },
    ]);
    webPluginRegistryForHost(foreign).installHostWebPlugins([
      {
        id: 'product',
        host: {
          slots: [details],
          fills: [{ slot: details.slot, id: 'foreign', data: { label: 'wrong host' }, component: Panel }],
        },
      },
    ]);
    activateWebPluginHost(foreign);
    let props: ReturnType<typeof usePluginSlotProps> | undefined;
    function Probe() {
      props = usePluginSlotProps(null, undefined, undefined, workspaceId);
      return null;
    }
    renderToStaticMarkup(createElement(Probe));
    expect(props?.sessionId).toBeNull();
    expect(props?.workspaceId).toBe(workspaceId);
    expect(props?.slotData(details).map((fill) => fill.data.label)).toEqual(['workspace']);
    expect(renderedFills(props?.renderSlot(details.slot)).map((fill) => fill.type)).toEqual([Nested]);
    navigate.mockClear();
    props?.openPage?.('product');
    expect(navigate).toHaveBeenCalledExactlyOnceWith({
      to: '/page/$pageId',
      params: { pageId: 'product' },
      search: { workspace: workspaceId },
    });
    navigate.mockClear();
    props?.openWorkspace?.(`${foreign}/same`);
    expect(navigate).toHaveBeenCalledExactlyOnceWith({
      to: '/workspace/$workspaceId',
      params: { workspaceId: `${foreign}/same` },
    });
  });

  it('keys region boundaries by registry revision for recovery and records render-failed diagnostics', () => {
    const regionSlot = defineSlot({ slot: 'region-plugin.region', description: 'region test' });
    const Wrapper = ({ children }: WebPluginSlotProps) => createElement('div', null, children);
    const plugin = defineWebPlugin({
      id: 'region-plugin',
      host: {
        slots: [regionSlot],
        fills: [{ slot: regionSlot.slot, id: 'wrap', component: Wrapper }],
      },
    });
    installHostWebPlugins([plugin]);
    const props = pluginSlotProps(null, () => undefined, {}, noTabs, noAppend, noAttach);
    const rev1 = webPluginRegistryRevision();
    const first = renderRegion(regionSlot.slot, createElement('span', null, 'inner'), props, null) as ReactElement<{
      children: (failed: boolean) => ReactElement;
    }>;
    expect(isValidElement(first)).toBe(true);
    expect(first.type).toBe(ToolRendererBoundary);
    expect(first.key).toBe(`region-plugin:wrap:${rev1}`);

    // Simulate boundary fallback on render failure: records render-failed diagnostic.
    first.props.children(true);
    expect(webPluginDiagnostics()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          pluginId: 'region-plugin',
          kind: 'render-failed',
        }),
      ]),
    );

    // Reinstalling bumps the revision, giving ToolRendererBoundary a fresh key and clearing stale render failures.
    installHostWebPlugins([plugin]);
    const rev2 = webPluginRegistryRevision();
    expect(rev2).toBeGreaterThan(rev1);
    const second = renderRegion(regionSlot.slot, createElement('span', null, 'inner'), props, null) as ReactElement;
    expect(second.key).toBe(`region-plugin:wrap:${rev2}`);
    expect(webPluginDiagnostics().filter((d) => d.kind === 'render-failed')).toEqual([]);
  });

  it('binds global Space rail and openPage to default host while supporting host-qualified openPage and decoded activePageId', () => {
    const remoteHost = '22222222-2222-4222-8222-222222222222';
    installHostWebPlugins([
      {
        id: 'space',
        host: {
          fills: [
            { slot: 'rail', id: 'space', component: Panel },
            { slot: 'page', id: 'space', component: Panel },
          ],
        },
      },
    ]);
    const remoteRegistry = webPluginRegistryForHost(remoteHost);
    remoteRegistry.installHostWebPlugins([
      { id: 'pager', host: { fills: [{ slot: 'page', id: 'demo', component: Panel }] } },
    ]);
    activateWebPluginHost(remoteHost);

    // Default host Space rail fill stays visible even when remote host without Space is focused
    expect(pluginSlotFills('rail', null).some((f) => f.id === 'space')).toBe(true);

    let props: ReturnType<typeof usePluginSlotProps> | undefined;
    function Probe() {
      props = usePluginSlotProps(null);
      return null;
    }
    router.current = {
      history: {
        location: { pathname: `/page/${encodeURIComponent(`${remoteHost}/space`)}` },
        subscribe: () => () => undefined,
      },
    };
    renderToStaticMarkup(createElement(Probe));
    expect(props?.activePageId).toBe(`${remoteHost}/space`);

    // Unqualified openPage('space') stays bound to default host; remote-only 'demo' still works
    navigate.mockClear();
    props?.openPage?.('space', 'space:personal/Plan.md');
    expect(navigate).toHaveBeenCalledExactlyOnceWith({
      to: '/page/$pageId',
      params: { pageId: 'space' },
      search: { item: 'space:personal/Plan.md' },
    });

    navigate.mockClear();
    props?.openPage?.('demo');
    expect(navigate).toHaveBeenCalledExactlyOnceWith({ to: '/page/$pageId', params: { pageId: 'demo' } });

    // Host-qualified openPage to a host without Space does not navigate
    navigate.mockClear();
    props?.openPage?.(`${remoteHost}/space`, 'space:personal/Plan.md');
    expect(navigate).not.toHaveBeenCalled();

    router.current = null;
  });
});
