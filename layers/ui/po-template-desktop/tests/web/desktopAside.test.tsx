// @vitest-environment jsdom
import type { TransientTab } from '@agimon-ai/po-core/web';
import { TooltipProvider } from '@agimon-ai/po-web-components';
import { dockTabFor, sessionsStore, setDockTab, transientTabsStore, uiStore } from '@agimon-ai/po-web-dashboard';
import { resetDashboardState } from '@agimon-ai/po-web-dashboard/testing';
import type { ReactNode } from 'react';
import { act, isValidElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import {
  DesktopDashboard,
  renderers as templateRenderers,
} from '../../src/extensions/(frontend)/template/_components/DesktopDashboard';
import {
  FocusedSession,
  TabWindowBody,
} from '../../src/extensions/(frontend)/template/_components/DesktopSessionWindow';
import { tasksFixture } from './tasksLifecycle';

// The session's declared plugin faces; a test that needs the canvas's own face fills this.
const dockFaces = vi.hoisted(() => ({ list: [] as { id: string; label: string; panel: () => null }[] }));

const activity = vi.hoisted(() => ({ factory: undefined as (() => unknown) | undefined }));

vi.mock('@tanstack/react-router', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@tanstack/react-router')>()),
  useNavigate: () => () => Promise.resolve(),
  Link: ({ children, to: _to, params: _params, ...rest }: { children: ReactNode; to: string; params?: unknown }) => (
    <a {...rest}>{children}</a>
  ),
}));

vi.mock('@agimon-ai/po-web-dashboard', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agimon-ai/po-web-dashboard')>()),
  useWebPluginRegistry: () => 0,
  useDashboardRoute: () => ({ kind: 'session', sessionId: 's1', tabId: 'file' }),
  useActiveSessionMeta: () => null,
  useDockFaces: () => dockFaces.list,
  useDockFaceBadges: () => ({}),
  pluginActivityGroups: () => (activity.factory ? [{ name: 'tasks', transientTab: activity.factory }] : []),
  webTabs: () => [],
}));

vi.mock('@agimon-ai/po-web-dashboard/views', async (importOriginal) => {
  const { templateRailStub } = await import('@agimon-ai/po-web-dashboard/testing');
  const none = () => null;
  return {
    ...(await importOriginal<typeof import('@agimon-ai/po-web-dashboard/views')>()),
    useSessionRail: () => ({ ...templateRailStub().rail, workspaces: [] }),
    SessionRailDialogs: none,
    CommandPalette: none,
    ContextPanel: none,
    DialogOverlay: none,
    HomePage: none,
    PluginSurface: none,
    RefusedCard: none,
    SelectionBar: () => <span data-testid="selection" />,
    Timeline: () => <article>Timeline</article>,
    Composer: ({ quiet, attentionFocused }: { quiet?: boolean; attentionFocused?: boolean }) => (
      <textarea
        data-attention-focused={attentionFocused}
        data-testid="composer"
        data-quiet={quiet === true ? 'true' : 'false'}
      />
    ),
    DockConversation: ({ label, composer }: { label: string; composer: ReactNode }) => (
      <section data-testid="dock-conversation">
        About {label}
        {composer}
      </section>
    ),
  };
});

function fileTab(overrides: Partial<TransientTab> = {}): TransientTab {
  return {
    id: 'file',
    label: 'notes.md',
    panel: () => <div data-testid="canvas">Canvas</div>,
    retainComposer: true,
    composerAside: true,
    ...overrides,
  } as TransientTab;
}

let width = 1280;
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  resetDashboardState();
  dockFaces.list = [];
  window.localStorage.clear();
  width = 1280;
  // The desktop measures its root element to decide narrow; jsdom lays nothing out.
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => width);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe(): void {}
      disconnect(): void {}
    },
  );
  const timestamp = '2026-09-01T10:00:00.000Z';
  sessionsStore.setState((state) => ({
    ...state,
    order: ['s1'],
    byId: {
      s1: {
        summary: {
          id: 's1',
          workspaceId: 'w1',
          name: 'Plan',
          cwd: '/workspace',
          createdAt: timestamp,
          updatedAt: timestamp,
          phase: 'idle',
          phaseSince: timestamp,
          attach: 'attached',
          pendingMessageCount: 0,
          everPrompted: true,
          awaitingInput: false,
        },
        attach: 'attached',
        reason: '',
        replayed: 0,
        dropped: 0,
      },
    },
    activeId: 's1',
    hydrated: true,
  }));
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  transientTabsStore.setState(() => ({}));
});

async function render(tab: TransientTab): Promise<void> {
  transientTabsStore.setState(() => ({ s1: [tab] }));
  await act(async () =>
    root.render(
      <TooltipProvider>
        <DesktopDashboard />
      </TooltipProvider>,
    ),
  );
}

const byTestId = (id: string) => container.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const composers = () => container.querySelectorAll('[data-testid="composer"]');
const cue = () => byTestId('ask-po');
const sheet = () => byTestId('conversation-sheet');
const conversationRail = () => byTestId('desktop-rail-conversation');
const sessionWindow = () => byTestId('desktop-window-session:s1');

it('offers the Conversation rail tab, second, only for a focused aside tab on a wide screen', async () => {
  await render(fileTab());
  const faces = [...container.querySelectorAll('[data-testid^="desktop-face-"]')].map((face) =>
    face.getAttribute('data-testid'),
  );
  expect(faces.slice(0, 2)).toEqual(['desktop-face-activity', 'desktop-face-conversation']);

  await act(async () => transientTabsStore.setState(() => ({ s1: [fileTab({ composerAside: false })] })));
  expect(byTestId('desktop-face-conversation')).toBeNull();
});

it('groups the Conversation rail tab right after the canvas face it sits beside', async () => {
  dockFaces.list = [
    { id: 'files', label: 'Files', panel: () => null },
    { id: 'authoring', label: 'Author', panel: () => null },
    { id: 'calendar', label: 'Calendar', panel: () => null },
  ];
  await render(fileTab({ asideFace: 'authoring' }));
  const ids = (scope: ParentNode | null | undefined) =>
    [...(scope?.querySelectorAll('[data-testid^="desktop-face-"]') ?? [])]
      .map((face) => face.getAttribute('data-testid'))
      .filter((id) => !id?.startsWith('desktop-face-badge-'));
  expect(ids(container)).toEqual([
    'desktop-face-activity',
    'desktop-face-files',
    'desktop-face-authoring',
    'desktop-face-conversation',
    'desktop-face-calendar',
    'desktop-face-context',
  ]);
  const group = container.querySelector('[role="group"][aria-label="Working on notes.md"]');
  expect(group?.className).toContain('rounded-xl bg-po-panel/60');
  expect(ids(group)).toEqual(['desktop-face-authoring', 'desktop-face-conversation']);
  expect(byTestId('desktop-face-conversation')?.getAttribute('aria-label')).toContain('Conversation about notes.md');

  // Without that face the conversation keeps its place after Activity, ungrouped.
  await act(async () => transientTabsStore.setState(() => ({ s1: [fileTab({ asideFace: 'missing' })] })));
  expect(ids(container).slice(0, 2)).toEqual(['desktop-face-activity', 'desktop-face-conversation']);
  expect(container.querySelector('[role="group"][aria-label^="Working on"]')).toBeNull();
});

it('moves the focused window prompt into the rail and shows the cue while the rail is not on it', async () => {
  setDockTab('s1', 'conversation');
  await render(fileTab());
  expect(sessionWindow()?.querySelector('[data-testid="canvas"]')).toBeInstanceOf(HTMLElement);
  expect(composers()).toHaveLength(1);
  expect(conversationRail()?.querySelector('[data-testid="composer"]')?.getAttribute('data-quiet')).toBe('true');
  expect(byTestId('composer')?.dataset.attentionFocused).toBe('true');
  expect(conversationRail()?.textContent).toContain('About notes.md');
  expect(cue()).toBeNull();

  // Picking the shown face again hides the rail: the prompt leaves with it and the cue appears.
  await act(async () => byTestId('desktop-face-conversation')?.click());
  expect(conversationRail()).toBeNull();
  expect(composers()).toHaveLength(0);
  expect(sessionWindow()?.querySelector('[data-testid="ask-po"]')?.textContent).toContain('Ask Po');

  await act(async () => cue()?.click());
  expect(dockTabFor(uiStore.state, 's1')).toBe('conversation');
  expect(conversationRail()).toBeInstanceOf(HTMLElement);
  expect(composers()).toHaveLength(1);
  expect(cue()).toBeNull();
});

it('gives a narrow screen the sheet instead of the rail tab', async () => {
  width = 500;
  setDockTab('s1', 'conversation');
  await render(fileTab());
  expect(byTestId('desktop-face-conversation')).toBeNull();
  expect(conversationRail()).toBeNull();
  expect(composers()).toHaveLength(0);

  await act(async () => cue()?.click());
  expect(sheet()?.querySelector('[data-testid="composer"]')).toBeInstanceOf(HTMLElement);
  expect(composers()).toHaveLength(1);

  await act(async () => {
    sheet()?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  });
  expect(sheet()).toBeNull();
  expect(composers()).toHaveLength(0);
  expect(document.activeElement).toBe(cue());
});

it('keeps the prompt in an aside tab opened in its own window', async () => {
  setDockTab('s1', 'conversation');
  await render(fileTab());
  await act(async () =>
    container.querySelector<HTMLButtonElement>('[aria-label="Open notes.md in its own window"]')?.click(),
  );
  const tabWindow = byTestId('desktop-window-tab:s1:file');
  expect(tabWindow?.querySelector('[data-testid="canvas"]')).toBeInstanceOf(HTMLElement);
  expect(tabWindow?.querySelector('[data-testid="composer"]')).toBeInstanceOf(HTMLElement);
  expect(byTestId('desktop-face-conversation')).toBeNull();
  expect(conversationRail()).toBeNull();
  expect(cue()).toBeNull();
});

it('opens Activity in one tap on a phone when approvals arrive on another selected face', async () => {
  width = 375;
  setDockTab('s1', 'context');
  await render(fileTab());
  expect(byTestId('desktop-rail-waiting')).toBeNull();
  await act(async () =>
    sessionsStore.setState((state) => {
      const session = state.byId.s1!;
      return { ...state, byId: { s1: { ...session, summary: { ...session.summary, pendingApprovalCount: 2 } } } };
    }),
  );
  expect(dockTabFor(uiStore.state, 's1')).toBe('context');
  expect(byTestId('desktop-rail-waiting')?.textContent).toBe('2');
  expect(byTestId('desktop-rail-toggle')?.getAttribute('aria-label')).toContain('2 waiting for you');
  await act(async () => byTestId('desktop-rail-toggle')?.click());
  expect(dockTabFor(uiStore.state, 's1')).toBe('activity');
  expect(byTestId('desktop-rail-toggle')?.getAttribute('aria-pressed')).toBe('true');
});

it.each(['embedded', 'pop-out'])('keeps the %s Tasks sheet mounted across session updates', async (mode) => {
  const tasks = tasksFixture('file');
  activity.factory = tasks.transientTab;
  const tab = tasks.transientTab();
  transientTabsStore.setState(() => ({ s1: [tab] }));
  async function update() {
    await act(async () =>
      root.render(
        <TooltipProvider>
          {mode === 'embedded' ? (
            <FocusedSession
              sessionId="s1"
              tabId="file"
              focused
              windowedTabs=""
              narrow={false}
              conversationShown={false}
              onAskPo={() => {}}
              onOpenInWindow={() => {}}
            />
          ) : (
            <TabWindowBody sessionId="s1" tabId="file" focused />
          )}
        </TooltipProvider>,
      ),
    );
  }
  try {
    await update();
    await tasks.expectStable('s1');
  } finally {
    activity.factory = undefined;
  }
});

it('tracks stored tab replacement, close, reopen and session switches in a pop-out', async () => {
  const tasks = tasksFixture('file');
  const first = tasks.transientTab('detail #1');
  const next = tasks.transientTab('detail #2');
  const show = async (sessionId: string) => {
    await act(async () => root.render(<TabWindowBody sessionId={sessionId} tabId="file" focused />));
  };
  const portal = () => document.querySelector('[data-testid="tasks-portal"]');
  transientTabsStore.setState(() => ({ s1: [first], s2: [next] }));
  await show('s1');
  expect(portal()?.textContent).toContain('detail #1');
  await act(async () => transientTabsStore.setState(() => ({ s1: [next], s2: [next] })));
  expect(portal()?.textContent).toContain('detail #2');
  await act(async () => transientTabsStore.setState(() => ({ s2: [next] })));
  expect(portal()).toBeNull();
  await act(async () => transientTabsStore.setState(() => ({ s1: [first], s2: [next] })));
  expect(portal()?.textContent).toContain('detail #1');
  await show('s2');
  expect(portal()?.textContent).toContain('detail #2');
});

it('suppresses parent controls for a child tab even when targeting a session', async () => {
  await render(
    fileTab({
      presentation: 'childConversation',
      targetSessionId: 'child',
      composerAside: false,
      retainComposer: false,
    }),
  );
  expect(container.querySelector('[data-testid="canvas"]')).not.toBeNull();
  expect(container.querySelector('[data-testid="selection"]')).toBeNull();
  expect(composers()).toHaveLength(0);
});

it('only applies full conversation styling to unlimited non-compact transcripts', () => {
  for (const options of [undefined, { compact: true }, { limit: 8 }, { limit: 0 }]) {
    for (const element of [
      templateRenderers.thread('owner', 'thread', options),
      templateRenderers.transcript('source', options),
    ]) {
      if (!isValidElement<Record<string, unknown>>(element)) throw new Error('Expected transcript');
      if (options) {
        expect(element.props.showThinking).toBeUndefined();
        expect(element.props.renderTurn).toBeUndefined();
        expect(element.props.scrollerClassName).toBeUndefined();
      } else {
        expect(element.props.showThinking).toBe(false);
        expect(element.props.scrollerClassName).toContain('var(--po-col-width)');
        expect(element.props.renderTurn).toBeDefined();
      }
    }
  }
});
