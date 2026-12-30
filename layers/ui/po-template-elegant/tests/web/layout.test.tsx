// @vitest-environment jsdom
import { readFileSync } from 'node:fs';

import { currentLocale, defineWebPlugin, registerLocaleCatalog, setLocale } from '@agimon-ai/po-core/web';
import { TooltipProvider } from '@agimon-ai/po-web-components';
import {
  applySessionInteractions,
  applySessionsSnapshot,
  dockTabFor,
  HOST_SLOTS,
  initialSessionState,
  installHostWebPlugins,
  installWebPlugins,
  pluginSlotProps,
  removeHostWebPlugins,
  resetWebPlugins,
  sessionStoreFor,
  sessionsStore,
  setDockOpen,
  setDockTab,
  setSessionStreamed,
  type TimelineEntry,
  type ToolEntry,
  uiStore,
  webPluginRegistryForHost,
} from '@agimon-ai/po-web-dashboard';
import { templateRailStub } from '@agimon-ai/po-web-dashboard/testing';
import {
  ActivityRow,
  ComposerPortrait,
  QuietPortrait,
  QuietTurn,
  ResponseActivitySheet,
  responseActivityStore,
  responseActivityStoreFor,
  ResponseActivitySurfaceContext,
  ResponseOutputs,
} from '@agimon-ai/po-web-dashboard/views';
import { Store } from '@tanstack/react-store';
import { act, isValidElement } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  ElegantConversation,
  ElegantRailedLayout,
} from '../../src/extensions/(frontend)/template/_components/ElegantConversation';
import {
  ElegantDashboard,
  renderers as templateRenderers,
} from '../../src/extensions/(frontend)/template/_components/ElegantDashboard';
import { ElegantLayout } from '../../src/extensions/(frontend)/template/_components/ElegantLayout';
import { elegantTemplate } from '../../src/extensions/(frontend)/template/_lib/definition';
import type { LayoutProps } from '../../src/extensions/(frontend)/template/_types/layout';
import { tasksFixture } from './tasksLifecycle';

// Only the aside tests below render ElegantConversation; these stand in for the router, the server and heavy views.
const aside = vi.hoisted(() => ({ tab: undefined as unknown, narrow: false }));
const activity = vi.hoisted(() => ({ factory: undefined as (() => unknown) | undefined }));

vi.mock('@agimon-ai/po-web-dashboard', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useDashboardRoute: () => ({ kind: 'session', sessionId: 'aside-session', tabId: 'review' }),
  useWebPluginRegistry: () => {},
  findTransientTab: () => aside.tab,
  pluginActivityGroups: () => (activity.factory ? [{ name: 'tasks', transientTab: activity.factory }] : []),
}));
vi.mock('@agimon-ai/po-web-dashboard/views', async (importOriginal) => {
  const { templateRailStub } = await import('@agimon-ai/po-web-dashboard/testing');
  return {
    ...(await importOriginal<object>()),
    useSessionRail: () => ({ ...templateRailStub().rail, workspaces: [] }),
    SelectionBar: () => <span data-testid="selection" />,
    TopBar: () => null,
    PluginSurface: () => null,
    SessionRailDialogs: () => null,
    Composer: ({
      toolbar,
      attachIcon,
      destinationPortrait,
    }: {
      toolbar?: unknown;
      attachIcon?: unknown;
      destinationPortrait?: (embedded: boolean) => React.ReactNode;
    }) => (
      <>
        <textarea data-testid="composer-input" />
        <button data-testid="composer-attach">{attachIcon as never}</button>
        {toolbar as never}
        {destinationPortrait?.(false)}
      </>
    ),
    DockConversation: ({ label, composer }: { label: string; composer: unknown }) => (
      <div data-testid="dock-conversation">
        <ResponseActivitySurfaceContext.Consumer>
          {(id) => <span data-testid="surface" data-id={id} />}
        </ResponseActivitySurfaceContext.Consumer>
        About {label}
        {composer as never}
      </div>
    ),
    ActivityDock: ({
      conversation,
      conversationBeside,
      conversationLabel,
    }: {
      conversation?: unknown;
      conversationBeside?: string;
      conversationLabel?: string;
    }) => (
      <div data-testid="activity-dock" data-beside={conversationBeside} data-about={conversationLabel}>
        {conversation === undefined ? null : <div data-testid="dock-tab-conversation">{conversation as never}</div>}
      </div>
    ),
  };
});

const props: LayoutProps = {
  view: 'conversation',
  navigationOpen: false,
  desktopActivityOpen: false,
  mobileActivityOpen: false,
  onNavigationOpenChange: () => {},
  onDesktopActivityOpenChange: () => {},
  onMobileActivityOpenChange: () => {},
  rail: templateRailStub().rail,
  slots: {
    header: (options) => {
      // The stub rail has one session waiting on the person; a collapsed rail puts that on the sessions button.
      expect(options).toEqual({
        navigationToggle: 'always',
        activityToggle: 'always',
        sessionsOpen: false,
        sessionsBadge: 1,
        // It also has one running session, but the waiting badge outranks it: one badge on the button.
        sessionsRunning: 0,
      });
      return <header>Header</header>;
    },
    notices: null,
    content: <article>Conversation</article>,
    composer: <textarea aria-label="message" defaultValue="Draft" />,
    controls: <footer>Controls</footer>,
    activity: <aside>Activity</aside>,
  },
};

it('centers the conversation without mounting closed drawer content', () => {
  const html = renderToStaticMarkup(<ElegantLayout {...props} />);
  expect(html).toContain('px-[max(1rem,calc((100%-var(--po-col-width))/2))]');
  expect(html).toContain('[--po-col-width:clamp(896px,75%,1152px)]');
  expect(html).toContain('[--po-avatar-indent:3.5rem]');
  expect(html.match(/<article>/g)).toHaveLength(1);
  expect(html.match(/<textarea/g)).toHaveLength(1);
  expect(html).toContain('template-controls-toggle');
  expect(html).not.toContain('<aside>Activity');
  expect(html).not.toContain('data-testid="workspace-group-');
  expect(elegantTemplate.app).toBe(ElegantDashboard);
});

it('does not constrain plugin panels or settings to the conversation width', () => {
  for (const view of ['panel', 'settings'] as const) {
    const html = renderToStaticMarkup(<ElegantLayout {...props} view={view} />);
    expect(html).not.toContain('px-[max(1rem,calc((100%-var(--po-col-width))/2))]');
  }
});

it('docks an open rail and clears the waiting badge while the rail itself shows the sessions', () => {
  let seen: unknown;
  const html = renderToStaticMarkup(
    <ElegantLayout
      {...props}
      navigationOpen
      slots={{ ...props.slots, header: (options) => ((seen = options), (<header>Header</header>)) }}
    />,
  );
  expect(seen).toMatchObject({ sessionsOpen: true, sessionsBadge: 0 });
  expect(html).toContain('data-testid="session-rail-panel" data-open="true"');
});

it('shows the running count on the sessions button only while nothing waits on the person', () => {
  const seen: unknown[] = [];
  const header: LayoutProps['slots']['header'] = (options) => (seen.push(options), (<header>Header</header>));
  const stub = templateRailStub().rail;
  const calm = {
    ...stub,
    workspaces: stub.workspaces.map((workspace) => ({
      ...workspace,
      sessions: workspace.sessions.map((session) => ({ ...session, waitingCount: 0, awaitingInput: false })),
    })),
  };
  renderToStaticMarkup(<ElegantLayout {...props} rail={calm} slots={{ ...props.slots, header }} />);
  renderToStaticMarkup(<ElegantLayout {...props} navigationOpen slots={{ ...props.slots, header }} />);
  expect(seen[0]).toMatchObject({ sessionsBadge: 0, sessionsRunning: 1 });
  // An open rail shows the sessions itself, so the waiting badge clears and the running count returns.
  expect(seen[1]).toMatchObject({ sessionsBadge: 0, sessionsRunning: 1 });
});

it("marks the regions a person's own CSS and backdrop target", () => {
  const html = renderToStaticMarkup(<ElegantLayout {...props} />);
  for (const region of ['rail', 'content', 'activity']) expect(html).toContain(`data-po-region="${region}"`);
  // Session settings carry the settings region on their bottom sheet; the layout docks nothing for them.
  expect(html).not.toContain('data-po-region="settings"');
});
it('omits an empty output gallery and mounts each output exactly once even on another slide', () => {
  expect(renderToStaticMarkup(<ResponseOutputs items={[]} />)).toBe('');
  const html = renderToStaticMarkup(
    <ResponseOutputs
      items={[
        { id: 'first', title: 'First', content: <input data-fixture="first" /> },
        { id: 'second', title: 'Second', content: <input data-fixture="second" /> },
      ]}
    />,
  );
  expect(html.match(/data-fixture="first"/g)).toHaveLength(1);
  expect(html.match(/data-fixture="second"/g)).toHaveLength(1);
  expect(html).toContain('class="hidden"');
  expect(html.match(/<dialog/g)).toHaveLength(1);
});

it('uses the selected language for the output carousel accessibility label', () => {
  const previous = currentLocale();
  const remove = registerLocaleCatalog('zh-CN', { 'webDashboard.quiet.outputs.carousel': '轮播图' });
  const outputs = () =>
    renderToStaticMarkup(<ResponseOutputs items={[{ id: 'first', title: 'First', content: <p>Output</p> }]} />);
  try {
    setLocale('zh-CN');
    expect(outputs()).toContain('aria-roledescription="轮播图"');
    setLocale('en');
    expect(outputs()).toContain('aria-roledescription="carousel"');
  } finally {
    setLocale(previous);
    remove();
  }
});

it('flags a failed last step without unfolding its details and never labels failure as success', () => {
  const tool: ToolEntry = {
    kind: 'tool',
    id: 'failure',
    toolCallId: 'failed-call',
    name: 'unknown',
    args: {},
    argSummary: '',
    result: null,
    output: 'Could not save. Retry the request.',
    isError: true,
    running: false,
  };
  const succeeded = {
    ...tool,
    id: 'success',
    toolCallId: 'successful-call',
    output: 'Hidden execution detail',
    isError: false,
  };
  const noop = () => {};
  const render = (entries: TimelineEntry[]) =>
    renderToStaticMarkup(
      <QuietTurn
        sessionId="quiet-turn-test"
        turn={{ kind: 'turn', id: 'turn:failure', entries, sequence: entries, settled: true }}
        slotProps={pluginSlotProps(null, noop, {}, { open: noop, close: noop }, noop, noop)}
        statuses={{}}
        renderEntry={(entry) => <p>{entry.kind === 'tool' ? entry.output : ''}</p>}
      />,
    );
  const html = render([succeeded, tool]);
  expect(html).not.toContain('Could not save. Retry the request.');
  // A failing last call the agent never answered was cut short (a stop or a Po restart): a muted cue under the row.
  expect(html).toContain('Stopped before finishing');
  expect(html).not.toContain('Turn failed');
  expect(html).toMatch(/data-ending="interrupted" class="[^"]*text-po-dim/u);
  expect(html.indexOf('Stopped before finishing')).toBeGreaterThan(html.indexOf('2 tools · unknown'));
  expect(html).not.toContain('Hidden execution detail');
  expect(html).toContain('2 tools · unknown');
  expect(html).not.toContain('1 failed');
  expect(html).not.toContain('succeeded');
  // A failure the agent recovered from belongs in Activity; success needs no label.
  const recovered = render([tool, succeeded]);
  expect(recovered).not.toContain('data-testid="turn-ending"');
  expect(recovered).not.toContain('Finished');
  // A reply after the failure, even a provider failure message, already says how the turn ended.
  const say = { kind: 'assistant' as const, id: 'reply', text: 'The save failed.', thinking: '', streaming: false };
  expect(render([succeeded, tool, say])).not.toContain('data-testid="turn-ending"');
  // An error notice after the failing call is a real failure, red.
  const notice = { kind: 'notice' as const, id: 'n', text: 'The run failed.', tone: 'error' as const };
  const failed = render([succeeded, tool, notice]);
  expect(failed).toContain('Turn failed');
  expect(failed).toMatch(/data-ending="failed" class="[^"]*text-po-red/u);
  expect(failed).not.toContain('Stopped before finishing');
});

it('keeps each run of tool calls, failures and status notices with the message that introduced it', () => {
  const noop = () => {};
  const say = (id: string, text: string) => ({ kind: 'assistant' as const, id, text, thinking: '', streaming: false });
  const call = (id: string, isError = false): ToolEntry => ({
    kind: 'tool',
    id,
    toolCallId: id,
    name: 'read',
    args: {},
    argSummary: '',
    result: null,
    output: id,
    isError,
    running: false,
  });
  const notice = (id: string, tone: 'info' | 'error') => ({ kind: 'notice' as const, id, text: id, tone });
  const sequence = [
    say('a', 'First:'),
    call('t1'),
    notice('n-info', 'info'),
    call('t2', true),
    say('b', 'Then:'),
    call('t3'),
    notice('n-error', 'error'),
  ];
  const html = renderToStaticMarkup(
    <QuietTurn
      sessionId="quiet-turn-test"
      turn={{ kind: 'turn', id: 'turn:runs', entries: sequence, sequence, settled: true }}
      slotProps={pluginSlotProps(null, noop, {}, { open: noop, close: noop }, noop, noop)}
      statuses={{}}
      renderEntry={(entry) => <p>{entry.kind === 'assistant' ? entry.text : entry.id}</p>}
    />,
  );
  const order = [...html.matchAll(/First:|Then:|data-testid="activity-row"|>(\d tools? · read)<\/span>/g)].map(
    (match) => match[1] ?? match[0],
  );
  expect(order).toEqual([
    'First:',
    'data-testid="activity-row"',
    '2 tools · read',
    'Then:',
    'data-testid="activity-row"',
    '1 tool · read',
  ]);
  expect(html).not.toContain('1 failed');
  // Only an unrecovered error notice stays in the transcript; the rest live in the activity sheet.
  expect(html).toContain('<p>n-error</p>');
  expect(html).not.toContain('<p>n-info</p>');
  expect(html).not.toContain('<p>t2</p>');
  expect(html).not.toContain('Reply ready');
});

it('marks a completed answer ready only after settlement', () => {
  const noop = () => {};
  const sequence = [{ kind: 'assistant' as const, id: 'answer', text: 'Done', thinking: '', streaming: false }];
  const render = (settled: boolean) =>
    renderToStaticMarkup(
      <QuietTurn
        sessionId="ready-test"
        turn={{ kind: 'turn', id: 'turn:ready', entries: sequence, sequence, settled }}
        slotProps={pluginSlotProps(null, noop, {}, { open: noop, close: noop }, noop, noop)}
        statuses={{}}
        renderEntry={() => <p>Done</p>}
      />,
    );
  expect(render(false)).not.toContain('Reply ready');
  expect(render(true)).toContain('Reply ready');
});

it('lifts a call its plugin summarizes out of the compact run and opens that call on tap', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const noop = () => {};
  const call = (id: string, name: string, args: Record<string, unknown> = {}, isError = false): ToolEntry => ({
    kind: 'tool',
    id,
    toolCallId: id,
    name,
    args,
    argSummary: '',
    result: null,
    output: id,
    isError,
    running: false,
  });
  const send = call('send', 'intercom', { action: 'send', to: 'bea-scout' });
  const sequence = [
    { kind: 'assistant' as const, id: 'a', text: 'Asking:', thinking: '', streaming: false },
    call('r1', 'read'),
    send,
    call('r2', 'read'),
    call('members', 'intercom', { action: 'members' }),
  ];
  installWebPlugins([
    defineWebPlugin({
      id: 'test-summaries',
      toolRenderers: [
        {
          tools: ['intercom'],
          message: () => null,
          activity: (props) => (props.args.action === 'send' ? [`To ${String(props.args.to)}`] : []),
        },
      ],
    }),
  ]);
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    responseActivityStore.setState(() => null);
    await act(async () =>
      root.render(
        <QuietTurn
          sessionId="summary-test"
          turn={{ kind: 'turn', id: 'summary-turn', entries: sequence, sequence, settled: true }}
          slotProps={pluginSlotProps(null, noop, {}, { open: noop, close: noop }, noop, noop)}
          statuses={{}}
          renderEntry={() => <p>Asking:</p>}
        />,
      ),
    );
    // Routine calls, intercom members included, stay compact; the summarized send splits the run in two.
    const order = [...container.querySelectorAll('[data-testid="activity-row"], [data-testid="activity-summary"]')].map(
      (node) => node.textContent,
    );
    expect(order).toEqual(['1 tool · read', 'To bea-scout', '2 tools · read, intercom']);
    const row = container.querySelector<HTMLButtonElement>('[data-testid="activity-summary"] button')!;
    expect(row.getAttribute('aria-label')).toBe('View activity, To bea-scout');
    await act(async () => row.click());
    expect(responseActivityStore.state).toEqual({
      sessionId: 'summary-test',
      kind: 'summary',
      entryId: 'send',
    });
    expect(row.getAttribute('aria-expanded')).toBe('true');
    await act(async () => row.click());
    expect(responseActivityStore.state).toBeNull();
  } finally {
    await act(async () => root.unmount());
    responseActivityStore.setState(() => null);
    resetWebPlugins();
  }
});

const call = (id: string, name: string, args: Record<string, unknown> = {}): ToolEntry => ({
  kind: 'tool',
  id,
  toolCallId: id,
  name,
  args,
  argSummary: '',
  result: null,
  output: id,
  isError: false,
  running: false,
});

it('puts the working spinner on a running summarized call, not on the older run before it', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const noop = () => {};
  const send = { ...call('send', 'intercom', { action: 'send', to: 'bea-scout' }), running: true };
  const sequence = [call('r1', 'read'), send];
  installWebPlugins([
    defineWebPlugin({
      id: 'test-summaries',
      toolRenderers: [{ tools: ['intercom'], message: () => null, activity: () => ['To bea-scout'] }],
    }),
  ]);
  const container = document.createElement('div');
  const root = createRoot(container);
  vi.useFakeTimers();
  try {
    await act(async () =>
      root.render(
        <QuietTurn
          sessionId="summary-busy-test"
          turn={{ kind: 'turn', id: 'summary-busy-turn', entries: sequence, sequence, settled: false }}
          slotProps={pluginSlotProps(null, noop, {}, { open: noop, close: noop }, noop, noop)}
          statuses={{}}
          renderEntry={() => null}
        />,
      ),
    );
    const busy = [...container.querySelectorAll('button')].map((button) => button.getAttribute('aria-busy'));
    expect(busy).toEqual(['false', 'true']);
    await act(async () => {
      vi.advanceTimersByTime(399);
    });
    expect(container.querySelector('[data-slot="spinner-status"]')).toBeNull();
    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    expect(container.querySelectorAll('[data-slot="spinner-status"]')).toHaveLength(1);
  } finally {
    vi.useRealTimers();
    await act(async () => root.unmount());
    resetWebPlugins();
  }
});

it('shows each run its own outputs, so a run that made nothing shows no gallery', () => {
  const noop = () => {};
  const say = (id: string, text: string) => ({ kind: 'assistant' as const, id, text, thinking: '', streaming: false });
  const call = (id: string, image = false): ToolEntry => ({
    kind: 'tool',
    id,
    toolCallId: id,
    name: 'shot',
    args: {},
    argSummary: '',
    result: image ? { content: [{ type: 'image', data: 'aGk=', mimeType: 'image/png' }], details: undefined } : null,
    output: id,
    isError: false,
    running: false,
  });
  const sequence = [say('a', 'First:'), call('t1', true), say('b', 'Then:'), call('t2')];
  const html = renderToStaticMarkup(
    <QuietTurn
      sessionId="quiet-turn-test"
      turn={{ kind: 'turn', id: 'turn:outputs', entries: sequence, sequence, settled: true }}
      slotProps={pluginSlotProps(null, noop, {}, { open: noop, close: noop }, noop, noop)}
      statuses={{}}
      renderEntry={(entry) => <p>{entry.kind === 'assistant' ? entry.text : entry.id}</p>}
    />,
  );
  const order = [...html.matchAll(/First:|Then:|data-testid="activity-row"|>Outputs</g)].map((match) => match[0]);
  expect(order).toEqual(['First:', '>Outputs<', 'data-testid="activity-row"', 'Then:', 'data-testid="activity-row"']);
});

it('summarizes total calls with distinct names, three icons, and accessible progress', () => {
  const items: ToolEntry[] = ['constructor', 'bash', 'read', 'read', 'edit'].map((name, index) => ({
    kind: 'tool',
    id: String(index),
    toolCallId: String(index),
    name,
    args: {},
    argSummary: '',
    result: null,
    output: '',
    isError: false,
    running: index === 4,
  }));
  const html = renderToStaticMarkup(
    <ActivityRow items={items} open={false} working ended={false} onToggle={() => {}} />,
  );
  expect(html).toContain('5 tools · constructor, bash, read, edit');
  expect(html).toContain('aria-busy="true"');
  expect(html).toContain('aria-expanded="false"');
  expect(html).toContain('lucide-wrench');
  expect(html).toContain('lucide-square-terminal');
  expect(html).toContain('lucide-file-text');
  expect(html).not.toContain('lucide-pencil');
  const notice = renderToStaticMarkup(
    <ActivityRow
      items={[{ kind: 'notice', id: 'note', text: 'Working', tone: 'info' }]}
      open={false}
      working={false}
      ended={false}
      onToggle={() => {}}
    />,
  );
  expect(notice).toContain('View activity, Activity');
  expect(notice).not.toContain('0 tools');
});

it('opens only the selected group and keeps its running tool details current', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const noop = () => {};
  const first: ToolEntry = {
    kind: 'tool',
    id: 'first',
    toolCallId: 'first',
    name: 'read',
    args: {},
    argSummary: '',
    result: null,
    output: 'First output',
    isError: false,
    running: false,
  };
  let second: ToolEntry = { ...first, id: 'second', toolCallId: 'second', name: 'bash', output: '', running: true };
  const container = document.createElement('div');
  const root = createRoot(container);
  const render = () => {
    const sequence = [
      first,
      { kind: 'assistant' as const, id: 'words', text: 'Then:', thinking: '', streaming: false },
      second,
    ];
    root.render(
      <QuietTurn
        sessionId="group-test"
        turn={{ kind: 'turn', id: 'group-turn', entries: sequence, sequence, settled: !second.running }}
        slotProps={pluginSlotProps(null, noop, {}, { open: noop, close: noop }, noop, noop)}
        statuses={{}}
        renderEntry={() => <p>Then:</p>}
      />,
    );
  };
  try {
    responseActivityStore.setState(() => null);
    await act(async () => render());
    const buttons = container.querySelectorAll('button');
    expect(buttons).toHaveLength(2);
    await act(async () => buttons[1]!.click());
    expect(responseActivityStore.state).toEqual({ sessionId: 'group-test', kind: 'run', entryId: 'second' });
    expect(buttons[1]!.getAttribute('aria-expanded')).toBe('true');
    second = { ...second, running: false, output: 'Completed output' };
    await act(async () => render());
    expect(responseActivityStore.state).toEqual({ sessionId: 'group-test', kind: 'run', entryId: 'second' });
    expect(buttons[1]!.getAttribute('aria-busy')).toBe('false');
    await act(async () => buttons[0]!.click());
    expect(responseActivityStore.state).toEqual({ sessionId: 'group-test', kind: 'run', entryId: 'first' });
    await act(async () => buttons[0]!.click());
    expect(responseActivityStore.state).toBeNull();
  } finally {
    await act(async () => root.unmount());
    responseActivityStore.setState(() => null);
  }
});

it('forwards host inventories from the dashboard into the settings menu', () => {
  const dashboard = readFileSync('src/extensions/(frontend)/template/_components/ElegantDashboard.tsx', 'utf8');
  const settings = readFileSync('src/extensions/(frontend)/template/_components/ElegantSettings.tsx', 'utf8');
  expect(dashboard).toMatch(/<ElegantSettings\s+homeHosts=\{homeHosts\}/);
  expect(settings).toMatch(/<SettingsMenu\s+hosts=\{homeHosts\}/);
});

async function mount(tab: object | undefined, { narrow = false, dockOpen = true, dockTab = 'activity' } = {}) {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  aside.tab = tab;
  aside.narrow = narrow;
  window.matchMedia = ((query: string) => ({
    matches: query.includes('max-width: 767px') && aside.narrow,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
  setDockOpen(dockOpen);
  setDockTab(null, dockTab);
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <TooltipProvider>
        <ElegantConversation />
      </TooltipProvider>,
    ),
  );
  const content = () => container.querySelector('[data-testid="template-content"]')!;
  const find = (id: string) => container.querySelector(`[data-testid="${id}"]`);
  return {
    container,
    content,
    find,
    composers: () => container.querySelectorAll('[data-testid="composer-input"]').length,
    unmount: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

describe('a new session', () => {
  const WELCOME_KEY = 'po.firstSessionWelcome';
  // The aside tests below read the dock tab of no session, so leave none focused.
  afterEach(() => {
    sessionsStore.setState((state) => ({ ...state, activeId: null }));
    setSessionStreamed('aside-session', false);
  });
  function attachEmptySession(): void {
    applySessionsSnapshot({
      sessions: [
        {
          id: 'aside-session',
          name: 'New session',
          cwd: '/workspace',
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
          attach: 'attached',
        },
      ],
    });
    applySessionInteractions({ 'aside-session': true });
    sessionsStore.setState((state) => ({ ...state, activeId: 'aside-session' }));
    sessionStoreFor('aside-session').setState(() => ({ ...initialSessionState }));
    setSessionStreamed('aside-session', true);
  }

  it('uses session initials for unassigned portraits and the recorded name for an agent reply', () => {
    attachEmptySession();
    expect(renderToStaticMarkup(<ComposerPortrait />)).toContain('>NS<');
    expect(renderToStaticMarkup(<QuietPortrait identity={null} streaming={false} />)).toContain('>NS<');
    const identity = { profile: 'reviewer', name: 'Code Review' };
    expect(renderToStaticMarkup(<QuietPortrait identity={identity} streaming={false} />)).toContain('>CR<');
  });

  it('shows the working ring beside the composer button only while streaming', async () => {
    attachEmptySession();
    const store = sessionStoreFor('aside-session');
    const view = await mount(undefined);
    const cue = () => view.find('composer-destination')?.querySelector('[role="status"]');
    try {
      expect(view.find('composer-attach')?.children).toHaveLength(0);
      expect(view.find('composer-destination')?.textContent).toContain('Assistant');
      expect(cue()).toBeNull();
      await act(async () => store.setState((state) => ({ ...state, streaming: true })));
      expect(cue()?.textContent).toBe('Po is working');
      await act(async () => store.setState((state) => ({ ...state, streaming: false })));
      expect(cue()).toBeNull();
    } finally {
      await view.unmount();
    }
  });

  it('keeps starters unsent, rechecks an edited draft and preserves attachments', async () => {
    const { composerStore, updateComposerState, clearComposerState, crewPortrait } =
      await import('@agimon-ai/po-web-dashboard');
    expect(crewPortrait('personal-po', 'body').src).toBe('/po-avatars/moth-body.svg');
    expect(crewPortrait('dev-po', 'face', 'blob:custom').src).toBe('blob:custom');
    expect(crewPortrait('unknown', 'face').src).toBe('/po-avatars/po-face.svg');
    attachEmptySession();
    const id = 'aside-session';
    const view = await mount(undefined);
    const draft = () => composerStore.state[id];
    const click = async (text: string) => {
      const button = Array.from(view.container.querySelectorAll('button')).find((b) => b.textContent === text);
      expect(button).toBeDefined();
      await act(async () => button!.click());
    };
    try {
      const example = 'Plan a weekend by the sea.';
      await click(example);
      expect(draft()).toMatchObject({ draft: example, caret: example.length });
      const attachments = draft()?.attachments;
      await click('Help me plan dinners for the week.');
      await click('Keep writing');
      expect(draft()?.draft).toBe(example);
      await click('Help me plan dinners for the week.');
      await act(async () => updateComposerState(id, (s) => ({ ...s, draft: 'new text' })));
      await click('Use example');
      expect(draft()?.draft).toBe('new text');
      await click('Use example');
      expect(draft()?.draft).toBe('Help me plan dinners for the week.');
      expect(draft()?.attachments).toBe(attachments);
      expect(sessionStoreFor(id).state.entries).toHaveLength(0);
    } finally {
      await view.unmount();
      clearComposerState(id);
    }
  });
  it('opens on the ask while the only composer keeps its slot at the bottom, for templates that own it', async () => {
    attachEmptySession();
    const view = await mount(undefined);
    try {
      expect(view.find('elegant-empty')?.textContent).toContain('What can I help with?');
      expect(view.composers()).toBe(1);
      expect(view.find('elegant-empty')?.querySelector('[data-testid="composer-input"]')).toBeNull();
      await act(async () =>
        sessionStoreFor('aside-session').setState(() => ({
          ...initialSessionState,
          entries: [{ kind: 'user' as const, id: 'u1', text: 'hello' }],
        })),
      );
      expect(view.find('elegant-empty')).toBeNull();
      expect(view.composers()).toBe(1);
    } finally {
      await view.unmount();
    }
  });

  it('keeps Activity closed until the person chooses it, then remembers the choice', async () => {
    attachEmptySession();
    const view = await mount(undefined);
    try {
      // A first visit has no stored choice: the shared default is open, Elegant waits to be asked.
      await act(async () => uiStore.setState((state) => ({ ...state, dockOpen: true, dockChosen: false })));
      expect(view.find('activity-sheet')?.getAttribute('data-open')).toBe('false');
      await act(async () => setDockOpen(true));
      expect(view.find('activity-sheet')?.getAttribute('data-open')).toBe('true');
    } finally {
      await view.unmount();
    }
  });

  it('opens session settings as a bottom sheet that leaves docked Activity in place', async () => {
    attachEmptySession();
    const view = await mount(undefined);
    try {
      await act(async () => setDockOpen(true));
      const trigger = view.find('session-settings-open') as HTMLButtonElement;
      await act(async () =>
        sessionStoreFor('aside-session').setState((state) => ({
          ...state,
          agent: {
            provider: 'local',
            model: 'astra',
            thinkingLevel: 'low',
            sessionId: 'aside-session',
            sessionName: '',
            messageCount: 0,
            isStreaming: false,
          },
        })),
      );
      expect(trigger.textContent).toContain('astra · low');
      expect(trigger.getAttribute('aria-haspopup')).toBe('dialog');
      expect(trigger.getAttribute('aria-expanded')).toBe('false');
      await act(async () => trigger.click());
      const sheet = document.querySelector('[data-testid="session-settings-sheet"]');
      expect(sheet?.getAttribute('data-po-region')).toBe('settings');
      expect(sheet?.querySelector('[data-testid="session-settings"]')).not.toBeNull();
      expect(trigger.getAttribute('aria-expanded')).toBe('true');
      // Nothing docked takes turns with the sheet any more.
      expect(view.find('activity-sheet')?.getAttribute('data-open')).toBe('true');
      // Turning a mode on from the sheet, such as picking a plan, reveals its tab but keeps the sheet open.
      installWebPlugins([
        defineWebPlugin({
          id: 'test-plan-mode',
          modes: [{ name: 'plan', keys: 'p e', statusKey: 'plan' }],
          activityGroups: [{ name: 'plan', keys: '', statusKey: 'plan' }],
        }),
      ]);
      await act(async () =>
        sessionStoreFor('aside-session').setState((state) => ({ ...state, statuses: { plan: '' } })),
      );
      await act(async () =>
        sessionStoreFor('aside-session').setState((state) => ({ ...state, statuses: { plan: 'Comprehensive' } })),
      );
      expect(document.querySelector('[data-testid="session-settings-sheet"]')).not.toBeNull();
      expect(trigger.getAttribute('aria-expanded')).toBe('true');
      // A dialog nobody claimed takes the screen, so the sheet steps aside for it.
      await act(async () =>
        sessionStoreFor('aside-session').setState((state) => ({
          ...state,
          dialog: { id: 'd1', method: 'confirm', title: 'Proceed?', message: '' } as never,
        })),
      );
      expect(document.querySelector('[data-testid="session-settings-sheet"]')).toBeNull();
      expect(trigger.getAttribute('aria-expanded')).toBe('false');
    } finally {
      resetWebPlugins();
      await view.unmount();
    }
  });

  it('yields to the first-session welcome, which keeps the composer at the bottom', async () => {
    attachEmptySession();
    window.localStorage.setItem(
      WELCOME_KEY,
      JSON.stringify({ sessionId: 'aside-session', poId: 'coding', name: 'Alex', interests: '' }),
    );
    const view = await mount(undefined);
    try {
      expect(view.find('elegant-empty')).toBeNull();
      expect(view.container.textContent).toContain('Hi Alex');
      expect(view.composers()).toBe(1);
    } finally {
      window.localStorage.removeItem(WELCOME_KEY);
      await view.unmount();
    }
  });
});

describe('a file canvas with its conversation aside', () => {
  const panel = () => <canvas data-testid="file-canvas" />;
  const fileTab = {
    id: 'review',
    label: 'review.png',
    panel,
    retainComposer: true,
    composerAside: true,
    asideFace: 'authoring',
  };

  it('moves the prompt out of the main column and into the rail tab', async () => {
    const view = await mount(fileTab);
    try {
      expect(view.find('file-canvas')).not.toBeNull();
      expect(view.find('ask-po')).not.toBeNull();
      // The rail's Conversation tab holds the only prompt; the column below the canvas has none.
      expect(view.find('dock-tab-conversation')?.textContent).toContain('About review.png');
      // The dock groups its Conversation face beside the canvas's own face, named for the file.
      expect(view.find('activity-dock')?.getAttribute('data-beside')).toBe('authoring');
      expect(view.find('activity-dock')?.getAttribute('data-about')).toBe('review.png');
      expect(view.composers()).toBe(1);
      expect(view.content().querySelector('[data-testid="composer-input"]')).toBeNull();
    } finally {
      await view.unmount();
    }
  });

  it('shows the cue only while the rail is not showing the conversation', async () => {
    const view = await mount(fileTab, { dockOpen: false });
    try {
      // A closed rail mounts no prompt at all until the person asks for it.
      expect(view.composers()).toBe(0);
      await act(async () => (view.find('ask-po') as HTMLButtonElement).click());
      expect(uiStore.state.dockOpen).toBe(true);
      expect(dockTabFor(uiStore.state, null)).toBe('conversation');
      expect(view.find('ask-po')).toBeNull();
      expect(view.composers()).toBe(1);
    } finally {
      await view.unmount();
    }
  });

  it('opens a sheet over the canvas on a narrow screen instead of the rail', async () => {
    const view = await mount(fileTab, { narrow: true, dockTab: 'conversation' });
    try {
      expect(view.find('dock-tab-conversation')).toBeNull();
      expect(view.find('conversation-sheet')).toBeNull();
      expect(view.composers()).toBe(0);
      await act(async () => (view.find('ask-po') as HTMLButtonElement).click());
      expect(view.find('conversation-sheet')?.textContent).toContain('About review.png');
      expect(view.find('file-canvas')).not.toBeNull();
      expect(view.composers()).toBe(1);
    } finally {
      await view.unmount();
    }
  });

  it('keeps the prompt under a retained-composer panel that does not ask for the aside', async () => {
    const view = await mount({ ...fileTab, composerAside: undefined }, { dockTab: 'conversation' });
    try {
      expect(view.find('ask-po')).toBeNull();
      expect(view.find('dock-tab-conversation')).toBeNull();
      expect(view.content().querySelectorAll('[data-testid="composer-input"]')).toHaveLength(1);
    } finally {
      await view.unmount();
    }
  });
  it('does not offer parent controls for a child tab', async () => {
    const view = await mount({ ...fileTab, presentation: 'childConversation', targetSessionId: 'child' });
    try {
      expect(view.find('selection')).toBeNull();
      expect(view.composers()).toBe(0);
    } finally {
      await view.unmount();
    }
  });
  it('mounts ResponseActivitySheet in canvas-aside mode', async () => {
    const sessionId = 'aside-session';
    const prevActive = sessionsStore.state.activeId;
    sessionsStore.setState((state) => ({ ...state, activeId: sessionId }));
    sessionStoreFor(sessionId).setState(() => ({
      ...initialSessionState,
      entries: [call('aside-t1', 'read')],
    }));
    const view = await mount(fileTab, { dockOpen: true, dockTab: 'conversation' });
    try {
      await act(async () => {
        const id = view.find('surface')?.getAttribute('data-id');
        expect(id).toBeTruthy();
        responseActivityStoreFor(id!).setState(() => ({ sessionId, kind: 'run', entryId: 'aside-t1' }));
      });
      expect(responseActivityStore.state).toBeNull();
      expect(view.find('response-activity-sheet')).not.toBeNull();
      expect(view.find('response-activity-sheet')?.textContent).toContain('read');
    } finally {
      responseActivityStore.setState(() => null);
      sessionsStore.setState((state) => ({ ...state, activeId: prevActive }));
      sessionStoreFor(sessionId).setState(() => initialSessionState);
      await view.unmount();
    }
  });
});
describe('ResponseActivitySheet live reconciliation', () => {
  it('stays live across virtual unmount, follows prepend re-keying, re-snaps only on selection change, and closes on eviction', async () => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const sessionId = 'sheet-live-test';
    const prevActive = sessionsStore.state.activeId;
    sessionsStore.setState((state) => ({ ...state, activeId: sessionId }));
    const t2 = { ...call('t2', 'read'), activityGroupId: 'paged-run', running: true, output: 'initial' };
    const t3 = call('t3', 'bash');
    const a1 = { kind: 'assistant' as const, id: 'a1', text: 'Next:', thinking: '', streaming: false };
    sessionStoreFor(sessionId).setState(() => ({
      ...initialSessionState,
      entries: [t2, a1, t3],
    }));
    const container = document.createElement('div');
    const root = createRoot(container);
    try {
      responseActivityStore.setState(() => ({ sessionId, kind: 'run', entryId: 't2' }));
      await act(async () => root.render(<ResponseActivitySheet />));
      const sheet = () => container.querySelector('[data-testid="response-activity-sheet"]');
      expect(sheet()).not.toBeNull();
      expect(sheet()!.textContent).toContain('read');

      const body = sheet()!.querySelector<HTMLElement>('.overflow-y-auto')!;
      body.scrollTop = 120;

      // Live update + prepend onto same run while QuietTurn is not even mounted.
      const t1 = { ...call('t1', 'grep'), activityGroupId: 'earlier-fragment' };
      await act(async () => {
        sessionStoreFor(sessionId).setState((state) => ({
          ...state,
          entries: [t1, { ...t2, running: false, output: 'finished' }, a1, t3],
        }));
      });
      expect(sheet()!.textContent).toContain('grep');
      expect(sheet()!.textContent).toContain('read');
      // Same selection identity keeps scrollTop.
      expect(body.scrollTop).toBe(120);

      // Switching to a different run snaps to the bottom, which is 0 in jsdom's layout-free box.
      await act(async () => {
        responseActivityStore.setState(() => ({ sessionId, kind: 'run', entryId: 't3' }));
      });
      expect(sheet()!.textContent).toContain('bash');
      expect(body.scrollTop).toBe(0);

      // Evicting the selected entry closes the sheet and clears the store.
      await act(async () => {
        sessionStoreFor(sessionId).setState((state) => ({ ...state, entries: [t1] }));
      });
      expect(responseActivityStore.state).toBeNull();
    } finally {
      await act(async () => root.unmount());
      responseActivityStore.setState(() => null);
      sessionsStore.setState((state) => ({ ...state, activeId: prevActive }));
      sessionStoreFor(sessionId).setState(() => initialSessionState);
    }
  });

  it('focuses its heading on open, closes on Escape and hands focus back to the opener', async () => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const sessionId = 'sheet-focus-test';
    const prevActive = sessionsStore.state.activeId;
    sessionsStore.setState((state) => ({ ...state, activeId: sessionId }));
    sessionStoreFor(sessionId).setState(() => ({
      ...initialSessionState,
      entries: [call('t1', 'read'), { ...call('t2', 'bash'), isError: true }],
    }));
    const opener = document.createElement('button');
    const container = document.createElement('div');
    document.body.append(opener, container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(<ResponseActivitySheet />));
      opener.focus();
      await act(async () => responseActivityStore.setState(() => ({ sessionId, kind: 'run', entryId: 't1' })));
      const heading = container.querySelector('h2')!;
      expect(document.activeElement).toBe(heading);
      expect(heading.textContent).toBe('Activity');
      expect(container.querySelector('header p')?.textContent).toBe('2 tools · 1 failed');
      expect(container.querySelector('output[aria-live="polite"]')?.textContent).toBe('2 tools · 1 failed');

      const filters = container.querySelectorAll<HTMLElement>('[aria-pressed]');
      expect(filters[0]?.textContent).toBe('All 2');
      expect(filters[1]?.textContent).toBe('Failed 1');
      await act(async () => filters[1]!.click());
      expect(container.querySelector('[data-entry-id="t1"]')).toBeNull();
      expect(container.querySelector('[data-entry-id="t2"]')).not.toBeNull();
      await act(async () => filters[0]!.click());
      expect(container.querySelector('[data-entry-id="t1"]')).not.toBeNull();
      await act(async () => heading.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
      expect(responseActivityStore.state).toBeNull();
      expect(document.activeElement).toBe(opener);
    } finally {
      await act(async () => root.unmount());
      opener.remove();
      container.remove();
      responseActivityStore.setState(() => null);
      sessionsStore.setState((state) => ({ ...state, activeId: prevActive }));
      sessionStoreFor(sessionId).setState(() => initialSessionState);
    }
  });

  it('opens as a titled, described modal sheet below md', async () => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const sessionId = 'sheet-narrow-test';
    const prevActive = sessionsStore.state.activeId;
    sessionsStore.setState((state) => ({ ...state, activeId: sessionId }));
    sessionStoreFor(sessionId).setState(() => ({ ...initialSessionState, entries: [call('t1', 'read')] }));
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(max-width: 767px)',
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }));
    const composer = document.createElement('textarea');
    const container = document.createElement('div');
    document.body.append(composer, container);
    const root = createRoot(container);
    try {
      responseActivityStore.setState(() => ({ sessionId, kind: 'run', entryId: 't1' }));
      await act(async () => root.render(<ResponseActivitySheet />));
      const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
      expect(dialog.getAttribute('data-testid')).toBe('response-activity-sheet');
      expect(document.getElementById(dialog.getAttribute('aria-labelledby')!)?.textContent).toBe('Activity');
      expect(document.getElementById(dialog.getAttribute('aria-describedby')!)?.textContent).toBe('1 tool');
      expect(dialog.textContent).toContain('read');
      expect(dialog.getAttribute('data-open')).toBe('true');
      // Modal: focus moves into the sheet and the composer behind it is hidden from assistive tech and Tab.
      expect(dialog.contains(document.activeElement)).toBe(true);
      expect(composer.closest('[aria-hidden="true"]')).not.toBeNull();
    } finally {
      await act(async () => root.unmount());
      composer.remove();
      container.remove();
      vi.unstubAllGlobals();
      responseActivityStore.setState(() => null);
      sessionsStore.setState((state) => ({ ...state, activeId: prevActive }));
      sessionStoreFor(sessionId).setState(() => initialSessionState);
    }
  });
});

describe('ElegantRailedLayout Home attention', () => {
  it('updates the Home badge live off Home from admitted fills and hides it at zero', async () => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const fill = (id: string, count: Store<number>) => ({
      id,
      host: {
        fills: [
          {
            slot: HOST_SLOTS.homeAttention,
            id,
            component: () => null,
            data: {
              subscribe: (listener: () => void) => {
                const subscription = count.subscribe(listener);
                return () => subscription.unsubscribe();
              },
              getSnapshot: () => count.state,
            },
          },
        ],
      },
    });
    const approvals = new Store(0);
    const feedback = new Store(0);
    const remote = '11111111-1111-4111-8111-111111111111';
    const container = document.createElement('div');
    const root = createRoot(container);
    try {
      installHostWebPlugins([fill('approval', approvals)]);
      webPluginRegistryForHost(remote).installHostWebPlugins([
        fill('feedback', feedback),
        fill('not-admitted', new Store(5)),
      ]);
      await act(async () =>
        root.render(
          <TooltipProvider>
            <ElegantRailedLayout
              view="conversation"
              navigationOpen
              desktopActivityOpen={false}
              mobileActivityOpen={false}
              onNavigationOpenChange={() => {}}
              onDesktopActivityOpenChange={() => {}}
              onMobileActivityOpenChange={() => {}}
              onDismiss={() => {}}
              homeHosts={[
                { id: 'local', name: 'Local' },
                { id: remote, name: 'Remote', admittedPluginIds: ['feedback'] },
              ]}
              slots={{
                header: () => null,
                notices: null,
                content: <article>Conversation</article>,
                composer: null,
                controls: null,
                activity: null,
              }}
            />
          </TooltipProvider>,
        ),
      );
      const homeButton = () => container.querySelector('[data-testid="home-open"]')!;
      expect(homeButton().querySelector('[data-slot="nav-tab-badge"]')).toBeNull();

      await act(async () => {
        approvals.setState(() => 2);
        feedback.setState(() => 1);
      });
      expect(homeButton().querySelector('[data-slot="nav-tab-badge"]')?.textContent).toBe('3');
      expect(homeButton().textContent).toContain(', 3 waiting for you');

      await act(async () => {
        approvals.setState(() => 0);
        feedback.setState(() => 0);
      });
      expect(homeButton().querySelector('[data-slot="nav-tab-badge"]')).toBeNull();
    } finally {
      await act(async () => root.unmount());
      removeHostWebPlugins(remote);
      resetWebPlugins();
    }
  });
});

it('keeps the Tasks sheet mounted across session updates', async () => {
  const tasks = tasksFixture('review');
  activity.factory = tasks.transientTab;
  const tab = tasks.transientTab();
  const view = await mount(tab);
  try {
    await tasks.expectStable('aside-session');
  } finally {
    await view.unmount();
    activity.factory = undefined;
  }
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
