// @vitest-environment jsdom
import type { TransientTab } from '@agimon-ai/po-core/web';
import { TooltipProvider } from '@agimon-ai/po-web-components';
import { dockTabFor, setDockOpen, setDockTab, uiStore } from '@agimon-ai/po-web-dashboard';
import { resetDashboardState } from '@agimon-ai/po-web-dashboard/testing';
import type { ReactNode } from 'react';
import { act, isValidElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { AdvancedConversation } from '../../src/extensions/(frontend)/template/_components/AdvancedConversation';
import { renderers as templateRenderers } from '../../src/extensions/(frontend)/template/_components/AdvancedDashboard';
import { tasksFixture } from './tasksLifecycle';

const route = vi.hoisted(() => ({ tab: undefined as unknown, declared: undefined as TransientTab | undefined }));

const activity = vi.hoisted(() => ({ factory: undefined as (() => unknown) | undefined }));

vi.mock('@agimon-ai/po-web-dashboard', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agimon-ai/po-web-dashboard')>()),
  useWebPluginRegistry: () => 0,
  useDashboardRoute: () => ({ kind: 'session', sessionId: 's1', tabId: 'file' }),
  useNoSessions: () => false,
  useActiveSessionMeta: () => null,
  findTransientTab: () => route.tab,
  pluginActivityGroups: () => (activity.factory ? [{ name: 'tasks', transientTab: activity.factory }] : []),
  webTabs: () => (route.declared ? [route.declared] : []),
}));

vi.mock('@agimon-ai/po-web-dashboard/views', async (importOriginal) => {
  const { templateRailStub } = await import('@agimon-ai/po-web-dashboard/testing');
  return {
    ...(await importOriginal<typeof import('@agimon-ai/po-web-dashboard/views')>()),
    useSessionRail: () => ({ ...templateRailStub().rail, workspaces: [] }),
    SessionRailDialogs: () => null,
    TopBar: () => <header>Header</header>,
    PluginSurface: () => null,
    SelectionBar: () => <span data-testid="selection" />,
    Timeline: () => <article>Timeline</article>,
    Composer: ({ quiet }: { quiet?: boolean }) => (
      <textarea data-testid="composer" data-quiet={quiet === true ? 'true' : 'false'} />
    ),
    DockConversation: ({ label, composer }: { label: string; composer: ReactNode }) => (
      <section data-testid="dock-conversation">
        About {label}
        {composer}
      </section>
    ),
    ActivityDock: ({
      conversation,
      conversationBeside,
      conversationLabel,
    }: {
      conversation?: ReactNode;
      conversationBeside?: string;
      conversationLabel?: string;
    }) => (
      <aside data-testid="dock" data-beside={conversationBeside} data-about={conversationLabel}>
        {conversation}
      </aside>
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
    asideFace: 'authoring',
    ...overrides,
  } as TransientTab;
}

let width = 1280;
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  resetDashboardState();
  width = 1280;
  vi.stubGlobal('matchMedia', (query: string) => {
    const min = /min-width:\s*(\d+)px/.exec(query);
    return {
      matches: min === null ? false : width >= Number(min[1]),
      addEventListener: () => {},
      removeEventListener: () => {},
    };
  });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  route.tab = undefined;
  route.declared = undefined;
});

async function render(tab: TransientTab): Promise<void> {
  route.tab = tab;
  await act(async () =>
    root.render(
      <TooltipProvider>
        <AdvancedConversation />
      </TooltipProvider>,
    ),
  );
}

const composers = () => container.querySelectorAll('[data-testid="composer"]');
const cue = () => container.querySelector<HTMLButtonElement>('[data-testid="ask-po"]');
const sheet = () => container.querySelector('[data-testid="conversation-sheet"]');
const dock = () => container.querySelector('[data-testid="dock"]');

it('moves an aside tab prompt from below the canvas into the rail tab', async () => {
  setDockOpen(true);
  setDockTab(null, 'conversation');
  await render(fileTab());
  expect(container.querySelector('[data-testid="canvas"]')).not.toBeNull();
  expect(composers()).toHaveLength(1);
  expect(dock()?.querySelector('[data-testid="composer"]')?.getAttribute('data-quiet')).toBe('true');
  expect(dock()?.textContent).toContain('About notes.md');
  // The dock groups its Conversation face beside the canvas's own face, named for the file.
  expect(dock()?.getAttribute('data-beside')).toBe('authoring');
  expect(dock()?.getAttribute('data-about')).toBe('notes.md');
  expect(cue()).toBeNull();
});

it('shows the cue only while the rail is not showing the conversation, and opens the rail tab from it', async () => {
  setDockOpen(false);
  await render(fileTab());
  expect(composers()).toHaveLength(0);
  expect(cue()?.textContent).toContain('Ask Po');

  await act(async () => cue()?.click());
  expect(uiStore.state.dockOpen).toBe(true);
  expect(dockTabFor(uiStore.state, null)).toBe('conversation');
  expect(cue()).toBeNull();
  expect(composers()).toHaveLength(1);
  expect(dock()?.querySelector('[data-testid="composer"]')).not.toBeNull();

  // Another dock tab keeps the conversation mounted in the rail but off screen, so the cue returns.
  await act(async () => setDockTab(null, 'activity'));
  expect(cue()).not.toBeNull();
});

it('gives a 900px screen the sheet rather than the rail tab', async () => {
  width = 900;
  setDockOpen(true);
  setDockTab(null, 'conversation');
  await render(fileTab());
  expect(dock()?.querySelector('[data-testid="dock-conversation"]')).toBeNull();
  expect(composers()).toHaveLength(0);
  expect(cue()).not.toBeNull();

  await act(async () => cue()?.click());
  expect(sheet()?.querySelector('[data-testid="composer"]')).not.toBeNull();
  expect(composers()).toHaveLength(1);
  expect(dockTabFor(uiStore.state, null)).toBe('conversation');

  await act(async () => {
    sheet()?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  });
  expect(sheet()).toBeNull();
  expect(composers()).toHaveLength(0);
  expect(document.activeElement).toBe(cue());
});

it('keeps the prompt below a retained-composer tab that is not an aside', async () => {
  setDockOpen(true);
  setDockTab(null, 'conversation');
  await render(fileTab({ composerAside: false }));
  expect(composers()).toHaveLength(1);
  expect(dock()?.querySelector('[data-testid="composer"]')).toBeNull();
  expect(composers()[0]?.getAttribute('data-quiet')).toBe('false');
  expect(cue()).toBeNull();
});

it('keeps the Tasks sheet mounted across session updates', async () => {
  const tasks = tasksFixture('file');
  activity.factory = tasks.transientTab;
  const tab = tasks.transientTab();
  try {
    await render(tab);
    await tasks.expectStable('s1');
  } finally {
    activity.factory = undefined;
  }
});

it('opens the stored detail route but prefers a declared tab with the same ID', async () => {
  const tasks = tasksFixture('file');
  activity.factory = tasks.transientTab;
  const tab = tasks.transientTab('detail #42');
  try {
    await render(tab);
    expect(document.querySelector('[data-testid="tasks-portal"]')?.textContent).toContain('detail #42');
    route.declared = fileTab();
    await render(tab);
    expect(container.querySelector('[data-testid="canvas"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="tasks-portal"]')).toBeNull();
  } finally {
    activity.factory = undefined;
  }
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
        expect(element.props.showThinking).toBe(true);
        expect(element.props.scrollerClassName).toContain('960px');
        expect(element.props.renderTurn).toBeUndefined();
      }
    }
  }
});
