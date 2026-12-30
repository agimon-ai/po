// @vitest-environment jsdom
import { defineWebPlugin } from '@agimon-ai/po-core/web';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';

import { QuietTurn } from '../../src/web/features/session/quiet/QuietTurn';
import {
  resolveActivityItems,
  ResponseActivitySheet,
  responseActivityStore,
  webFold,
} from '../../src/web/features/session/quiet/ResponseActivitySheet';
import { installWebPlugins, resetWebPlugins } from '../../src/web/lib/pluginRegistry';
import { pluginSlotProps } from '../../src/web/lib/pluginSlotProps';
import { initialSessionState, type TimelineEntry, type ToolEntry } from '../../src/web/lib/sessionModel';
import { responseTurns, transcriptTurns } from '../../src/web/lib/transcriptTurns';
import { sessionsStore } from '../../src/web/stores/sessionsStore';
import { bindHistoryReader, historyStore, sessionStoreFor } from '../../src/web/stores/sessionStore';
import { useInlineRetention } from '../../src/web/stores/useInlineRetention';

/** The working cue waits a beat before it shows, so a quick step does not flash a spinner. */
const settleCue = () => act(async () => new Promise((resolve) => setTimeout(resolve, 450)));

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

it('lifts a call its plugin summarizes out of the compact run and opens that call on tap', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const noop = () => {};
  const send = call('send', 'intercom', { action: 'send', to: 'bea-scout' });
  const sequence = [
    { kind: 'assistant' as const, id: 'a', text: 'Asking:', thinking: '', streaming: false },
    call('r1', 'read'),
    send,
    call('r2', 'read'),
    call('members', 'intercom', { action: 'members' }),
    call('script', 'exec'),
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
        { tools: ['exec'], message: () => null, activity: () => ['Remembered: Keep compatibility exports'] },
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
    // A settled run's row heads its nested summaries.
    const order = [...container.querySelectorAll('[data-testid="activity-row"], [data-testid="activity-summary"]')].map(
      (node) => node.textContent,
    );
    expect(order).toEqual([
      '1 tool · read',
      'To bea-scout',
      '3 tools · read, intercom, exec',
      'Remembered: Keep compatibility exports',
    ]);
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
    const nested = container.querySelectorAll<HTMLButtonElement>('[data-testid="activity-summary"] button')[1]!;
    await act(async () => nested.click());
    expect(responseActivityStore.state).toEqual({
      sessionId: 'summary-test',
      kind: 'summary',
      entryId: 'script',
    });
  } finally {
    await act(async () => root.unmount());
    responseActivityStore.setState(() => null);
    resetWebPlugins();
  }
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
    await settleCue();
    expect(container.querySelectorAll('[data-slot="spinner-status"]')).toHaveLength(1);
  } finally {
    await act(async () => root.unmount());
    resetWebPlugins();
  }
});

it('shows one working cue when a steer sits below a still running call', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const noop = () => {};
  const steer = { kind: 'user' as const, id: 'steer:s1', text: 'Also check the tests', pending: true as const };
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    for (const sequence of [
      [{ ...call('r1', 'read'), running: true }, steer],
      [
        call('r0', 'read'),
        { kind: 'assistant' as const, id: 'a', text: 'Now:', thinking: '', streaming: false },
        { ...call('r1', 'read'), running: true },
        steer,
      ],
    ]) {
      await act(async () =>
        root.render(
          <QuietTurn
            sessionId="steer-test"
            turn={{ kind: 'turn', id: 'steer-turn', entries: sequence, sequence, settled: false }}
            slotProps={pluginSlotProps(null, noop, {}, { open: noop, close: noop }, noop, noop)}
            statuses={{}}
            renderEntry={(entry) => <p>{entry.id}</p>}
            trailingWorkingRow
          />,
        ),
      );
      await settleCue();
      expect(container.querySelectorAll('[data-slot="spinner-status"]')).toHaveLength(1);
    }
  } finally {
    await act(async () => root.unmount());
  }
});

it('puts a running run row below its own nested summaries', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const noop = () => {};
  const sequence = [{ ...call('r1', 'read') }, { ...call('script', 'exec'), running: true }];
  installWebPlugins([
    defineWebPlugin({
      id: 'test-summaries',
      toolRenderers: [{ tools: ['exec'], message: () => null, activity: () => ['Assigned Explore to po-scout'] }],
    }),
  ]);
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <QuietTurn
          sessionId="order-running-test"
          turn={{ kind: 'turn', id: 'order-running-turn', entries: sequence, sequence, settled: false }}
          slotProps={pluginSlotProps(null, noop, {}, { open: noop, close: noop }, noop, noop)}
          statuses={{}}
          renderEntry={() => null}
        />,
      ),
    );
    const order = [...container.querySelectorAll('[data-testid="activity-row"], [data-testid="activity-summary"]')].map(
      (node) => node.getAttribute('data-testid'),
    );
    expect(order).toEqual(['activity-summary', 'activity-row']);
    const row = container.querySelector('[data-testid="activity-row"] button')!;
    expect(row.getAttribute('aria-busy')).toBe('true');
  } finally {
    await act(async () => root.unmount());
    resetWebPlugins();
  }
});
it('shows a read-along window row as closed and records its tap for when the window takes focus', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const noop = () => {};
  const prevActive = sessionsStore.state.activeId;
  sessionsStore.setState((state) => ({ ...state, activeId: 'focused-session' }));
  const focusedTool = call('f1', 'read');
  const passiveTool = call('p1', 'bash');
  sessionStoreFor('focused-session').setState(() => ({ ...initialSessionState, entries: [focusedTool] }));
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    responseActivityStore.setState(() => ({ sessionId: 'focused-session', kind: 'run', entryId: 'f1' }));
    await act(async () =>
      root.render(
        <>
          <QuietTurn
            sessionId="passive-session"
            turn={{ kind: 'turn', id: 'passive-turn', entries: [passiveTool], sequence: [passiveTool], settled: true }}
            slotProps={pluginSlotProps(null, noop, {}, { open: noop, close: noop }, noop, noop)}
            statuses={{}}
            renderEntry={() => null}
            interactive={false}
          />
          <ResponseActivitySheet sessionId="focused-session" />
        </>,
      ),
    );
    expect(container.querySelector('[data-testid="response-activity-sheet"]')?.textContent).toContain('read');
    // The window's own click focuses its session; the tap records the row so it opens once focused.
    const passiveButton = container.querySelector<HTMLButtonElement>('[data-testid="activity-row"] button')!;
    responseActivityStore.setState(() => ({ sessionId: 'passive-session', kind: 'run', entryId: 'p1' }));
    await act(async () => {});
    expect(passiveButton.getAttribute('aria-expanded')).toBe('false');
    await act(async () => passiveButton.click());
    expect(responseActivityStore.state).toEqual({ sessionId: 'passive-session', kind: 'run', entryId: 'p1' });
    expect(passiveButton.getAttribute('aria-expanded')).toBe('false');
  } finally {
    await act(async () => root.unmount());
    responseActivityStore.setState(() => null);
    sessionsStore.setState((state) => ({ ...state, activeId: prevActive }));
    sessionStoreFor('focused-session').setState(() => initialSessionState);
  }
});

it('keeps following after the sheet closes and reopens, and flags new activity while paused', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const sessionId = 'follow-session';
  let rows = [call('f1', 'read'), call('f2', 'grep')];
  // jsdom has no layout: each row is 100px tall and the viewport has no height, so scrollTop 0 is far from the bottom.
  const scrollHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollHeight');
  Object.defineProperty(HTMLElement.prototype, 'scrollHeight', { configurable: true, get: () => rows.length * 100 });
  sessionStoreFor(sessionId).setState(() => ({ ...initialSessionState, entries: rows }));
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const body = () => container.querySelector<HTMLElement>('[data-testid="response-activity-sheet"] .overflow-y-auto')!;
  const jump = () => container.querySelector<HTMLButtonElement>('[data-testid="response-activity-jump"]');
  const append = async (id: string) => {
    rows = [...rows, call(id, 'bash')];
    await act(async () => sessionStoreFor(sessionId).setState((state) => ({ ...state, entries: rows })));
  };
  try {
    for (const round of [1, 2]) {
      await act(async () => {
        responseActivityStore.setState(() => ({ sessionId, kind: 'run', entryId: 'f1' }));
        root.render(<ResponseActivitySheet sessionId={sessionId} />);
      });
      expect(body().scrollTop).toBe(rows.length * 100);
      await append(`following-${String(round)}`);
      expect(body().scrollTop).toBe(rows.length * 100);
      expect(jump()).toBeNull();

      body().scrollTop = 0;
      await act(async () => body().dispatchEvent(new Event('scroll')));
      await append(`paused-${String(round)}`);
      expect(body().scrollTop).toBe(0);
      expect(jump()?.textContent).toContain('New activity below');
      await act(async () => jump()!.click());
      expect(body().scrollTop).toBe(rows.length * 100);
      expect(jump()).toBeNull();
      expect(document.activeElement).toBe(body());

      await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Close activity"]')!.click());
      expect(responseActivityStore.state).toBeNull();
      expect(container.querySelector('[data-testid="response-activity-jump"]')).toBeNull();
    }
  } finally {
    await act(async () => root.unmount());
    container.remove();
    if (scrollHeight) Object.defineProperty(HTMLElement.prototype, 'scrollHeight', scrollHeight);
    responseActivityStore.setState(() => null);
    sessionStoreFor(sessionId).setState(() => initialSessionState);
  }
});

it('opens and toggles the exact paged run across summary and verified turn boundaries', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const noop = () => {};
  const sessionId = 'paged-runs';
  const prevActive = sessionsStore.state.activeId;
  const store = sessionStoreFor(sessionId);
  const entries = [
    { ...call('r1', 'read'), activityGroupId: 'paged', turnId: 'first' },
    { ...call('r2', 'grep'), activityGroupId: 'continuation', turnId: 'first' },
    { ...call('summary', 'intercom'), activityGroupId: 'paged', turnId: 'first' },
    { ...call('r3', 'edit'), activityGroupId: 'paged', turnId: 'first' },
    { ...call('r4', 'bash'), activityGroupId: 'paged', turnId: 'second' },
  ];
  installWebPlugins([
    defineWebPlugin({
      id: 'paged-runs-summary',
      toolRenderers: [{ tools: ['intercom'], message: () => null, activity: () => ['Sent a message'] }],
    }),
  ]);
  const slotProps = pluginSlotProps(sessionId, noop, {}, { open: noop, close: noop }, noop, noop);
  sessionsStore.setState((state) => ({ ...state, activeId: sessionId }));
  store.setState(() => ({ ...initialSessionState, entries, streaming: true }));
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <>
          {responseTurns(transcriptTurns(entries), true).map((turn) =>
            turn.kind === 'turn' ? (
              <QuietTurn
                key={turn.id}
                sessionId={sessionId}
                turn={turn}
                slotProps={slotProps}
                statuses={{}}
                renderEntry={() => null}
              />
            ) : null,
          )}
          <ResponseActivitySheet />
        </>,
      ),
    );
    expect(container.querySelectorAll('[data-testid="quiet-turn"]')).toHaveLength(2);
    const buttons = [...container.querySelectorAll<HTMLButtonElement>('[data-testid="activity-row"] button')];
    expect(buttons).toHaveLength(3);
    const expectedRuns = [['r1', 'r2'], ['r3'], ['r4']];
    const sheet = () => container.querySelector('[data-testid="response-activity-sheet"]');
    for (const [index, button] of buttons.entries()) {
      await act(async () => button.click());
      expect(responseActivityStore.state).toEqual({ sessionId, kind: 'run', entryId: expectedRuns[index]![0] });
      expect(button.getAttribute('aria-expanded')).toBe('true');
      expect(sheet()?.getAttribute('data-open')).toBe('true');
      expect(
        [...sheet()!.querySelectorAll('[data-entry-id]')].map((item) => item.getAttribute('data-entry-id')),
      ).toEqual(expectedRuns[index]);
      await act(async () => button.click());
      expect(button.getAttribute('aria-expanded')).toBe('false');
      expect(responseActivityStore.state).toBeNull();
      expect(sheet()?.getAttribute('data-open')).toBe('false');
    }
  } finally {
    await act(async () => root.unmount());
    responseActivityStore.setState(() => null);
    sessionsStore.setState((state) => ({ ...state, activeId: prevActive }));
    store.setState(() => initialSessionState);
    resetWebPlugins();
  }
});

it('keeps pending tools inline instead of substituting summaries or reconstructing a second form', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const sessionId = 'retain';
  const noop = () => {};
  const slots = pluginSlotProps(null, noop, {}, { open: noop, close: noop }, noop, noop);
  const sequence = [call('q', 'ask')];
  const statuses = {};
  let pending = true;
  let refresh = noop;
  installWebPlugins([
    defineWebPlugin({
      id: 'test-retention',
      toolRenderers: [
        {
          tools: ['ask'],
          message: () => null,
          activity: () => ['Question'],
          inlineRetentionSource: {
            subscribe(_session, listener) {
              refresh = listener;
              return noop;
            },
            shouldRetainInline: (session, entry) => session === sessionId && entry.id === 'q' && pending,
          },
        },
      ],
    }),
  ]);
  function Reader() {
    const retained = useInlineRetention(sessionId, sequence, statuses);
    const details = resolveActivityItems(sequence, false, { kind: 'summary', entryId: 'q' }, slots, statuses, retained);
    return (
      <div data-details={details?.length ?? 0}>
        <QuietTurn
          sessionId={sessionId}
          turn={{ kind: 'turn', id: 'turn', entries: sequence, sequence, settled: true }}
          slotProps={slots}
          statuses={statuses}
          retained={retained}
          renderEntry={() => <span data-inline />}
        />
      </div>
    );
  }
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () => root.render(<Reader />));
    expect(container.querySelectorAll('[data-inline]')).toHaveLength(1);
    expect(container.querySelector('[data-details="0"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="activity-summary"]')).toBeNull();
    pending = false;
    await act(async () => refresh());
    expect(container.querySelector('[data-inline]')).toBeNull();
    expect(container.querySelector('[data-details="1"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="activity-summary"]')).not.toBeNull();
  } finally {
    await act(async () => root.unmount());
    resetWebPlugins();
  }
});

it('keeps a completed settings switch as its own row between responses, never folded into activity', () => {
  const change: TimelineEntry = {
    kind: 'switch',
    id: 'switch:s',
    switchId: 's',
    from: { mode: [] },
    to: { mode: ['plan'] },
    timestamp: 5,
  };
  expect(webFold(change)).toBe('entry');
  const reply: TimelineEntry = { kind: 'assistant', id: 'a', text: 'Done.', thinking: '', streaming: false };
  const rows = responseTurns(
    transcriptTurns([{ kind: 'user', id: 'p', text: 'Go' }, reply, change, call('t', 'read'), reply]),
    true,
  );
  expect(rows.map((row) => (row.kind === 'entry' ? row.entry.id : 'turn'))).toEqual(['p', 'turn', 'switch:s', 'turn']);
});

it('keeps a tool its plugin draws as a message out of the activity run', () => {
  installWebPlugins([
    defineWebPlugin({
      id: 'test-message-tool',
      toolRenderers: [{ tools: ['ask'], message: () => null, timelinePresentation: 'message' }],
    }),
  ]);
  try {
    expect(webFold(call('q', 'ask'))).toBe('entry');
    expect(webFold(call('r', 'read'))).toBe('activity');
  } finally {
    resetWebPlugins();
  }
});

it('anchors runs, summaries and outputs, tints the open run, and keeps a refreshed run on its row key', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const noop = () => {};
  const slotProps = pluginSlotProps(null, noop, {}, { open: noop, close: noop }, noop, noop);
  installWebPlugins([
    defineWebPlugin({
      id: 'test-anchor-summary',
      toolRenderers: [
        { tools: ['intercom'], message: () => null, activity: () => ['Sent'] },
        {
          tools: ['read'],
          message: () => null,
          outputs: () => [{ id: 'preview', title: 'Preview', content: <div /> }],
        },
      ],
    }),
  ]);
  const container = document.createElement('div');
  const root = createRoot(container);
  const render = (sequence: ToolEntry[]) =>
    act(async () =>
      root.render(
        <QuietTurn
          sessionId="anchor-test"
          turn={{ kind: 'turn', id: 'anchor-turn', entries: sequence, sequence, settled: true }}
          slotProps={slotProps}
          statuses={{}}
          renderEntry={() => null}
        />,
      ),
    );
  try {
    await render([call('r1', 'read'), call('s1', 'intercom')]);
    const row = container.querySelector('[data-testid="activity-row"]')!;
    expect(row.previousElementSibling?.querySelector('[data-output-id$=":preview"]')).not.toBeNull();
    expect(row.getAttribute('data-anchor-key')).toBe('activity:r1');
    expect(container.querySelector('[data-testid="activity-summary"]')?.getAttribute('data-anchor-key')).toBe(
      'summary:s1',
    );
    const button = row.querySelector('button')!;
    await act(async () => button.click());
    expect(button.className).toContain('bg-po-tint-green/60');
    // A refreshed run whose first call left the window keeps the key its row already had.
    await render([call('r1', 'read'), call('r2', 'grep'), call('s1', 'intercom')]);
    await render([call('r2', 'grep'), call('s1', 'intercom')]);
    expect(container.querySelector('[data-testid="activity-row"]')?.getAttribute('data-anchor-key')).toBe(
      'activity:r1',
    );
  } finally {
    await act(async () => root.unmount());
    responseActivityStore.setState(() => null);
    resetWebPlugins();
  }
});

it('counts a cut run by its host totals, with N+ while the count is incomplete', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const noop = () => {};
  const sessionId = 'totals-test';
  const sequence = [{ ...call('t1', 'read'), activityGroupId: 'g1' }];
  const container = document.createElement('div');
  const root = createRoot(container);
  const totals = (complete: boolean) =>
    historyStore.setState((state) => ({
      ...state,
      [sessionId]: {
        ...state[sessionId],
        activityRuns: {
          g1: {
            groupCursor: 'cursor',
            omittedCalls: 4,
            ordinalBase: 'start',
            totals: { calls: 6, failed: 0, names: ['read', 'bash'], complete },
            loading: false,
            error: null,
          },
        },
      },
    }));
  try {
    await act(async () => totals(false));
    await act(async () =>
      root.render(
        <QuietTurn
          sessionId={sessionId}
          turn={{ kind: 'turn', id: 'totals-turn', entries: sequence, sequence, settled: true }}
          slotProps={pluginSlotProps(null, noop, {}, { open: noop, close: noop }, noop, noop)}
          statuses={{}}
          renderEntry={() => null}
        />,
      ),
    );
    expect(container.querySelector('[data-testid="activity-row"]')?.textContent).toBe('6+ tools · read, bash');
    await act(async () => totals(true));
    expect(container.querySelector('[data-testid="activity-row"]')?.textContent).toBe('6 tools · read, bash');
  } finally {
    await act(async () => root.unmount());
    historyStore.setState(({ [sessionId]: _drop, ...rest }) => rest);
  }
});

it('reads a cut run when its sheet opens, and offers Try again when that fails', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const sessionId = 'gap-test';
  const entries = [{ ...call('g-head', 'read'), activityGroupId: 'g' }];
  sessionStoreFor(sessionId).setState(() => ({ ...initialSessionState, entries }));
  const activityRun = vi.fn(() => true);
  const unbind = bindHistoryReader(
    sessionId,
    () => false,
    () => true,
    { activityRun },
  );
  const run = (patch: { loading: boolean; error: string | null }) =>
    historyStore.setState((state) => ({
      ...state,
      [sessionId]: {
        ...state[sessionId],
        activityRuns: { g: { groupCursor: 'cursor-g', omittedCalls: 3, ordinalBase: 'start', ...patch } },
      },
    }));
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () => run({ loading: false, error: null }));
    await act(async () => {
      responseActivityStore.setState(() => ({ sessionId, kind: 'run', entryId: 'g-head' }));
      root.render(<ResponseActivitySheet sessionId={sessionId} presentation="docked" />);
    });
    expect(activityRun).toHaveBeenCalledWith('cursor-g');
    await act(async () => run({ loading: true, error: null }));
    expect(container.querySelector('[data-testid="response-activity-gap-loading"]')).not.toBeNull();
    await act(async () => run({ loading: false, error: 'offline' }));
    const retry = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Try again')!;
    expect(container.querySelector('[data-testid="response-activity-gap-error"]')).not.toBeNull();
    activityRun.mockClear();
    await act(async () => retry.click());
    expect(activityRun).toHaveBeenCalledWith('cursor-g');
  } finally {
    await act(async () => root.unmount());
    unbind();
    responseActivityStore.setState(() => null);
    historyStore.setState(({ [sessionId]: _drop, ...rest }) => rest);
    sessionStoreFor(sessionId).setState(() => initialSessionState);
  }
});

it('renders the trailing working row only when asked and hides the ready cue when asked', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const noop = () => {};
  const streaming = [
    call('r0', 'read'),
    { kind: 'assistant' as const, id: 'a', text: 'Writing', thinking: '', streaming: true },
  ];
  const done = [
    call('r0', 'read'),
    { kind: 'assistant' as const, id: 'a', text: 'Done.', thinking: '', streaming: false },
  ];
  const container = document.createElement('div');
  const root = createRoot(container);
  const render = (
    sequence: TimelineEntry[],
    settled: boolean,
    props: { trailingWorkingRow?: boolean; showReadyCue?: boolean },
  ) =>
    act(async () =>
      root.render(
        <QuietTurn
          sessionId="cue-test"
          turn={{ kind: 'turn', id: 'cue-turn', entries: sequence, sequence, settled }}
          slotProps={pluginSlotProps(null, noop, {}, { open: noop, close: noop }, noop, noop)}
          statuses={{}}
          renderEntry={() => null}
          {...props}
        />,
      ),
    );
  try {
    await render(streaming, false, {});
    expect(container.querySelector('[data-testid="quiet-turn-working"]')).toBeNull();
    await render(streaming, false, { trailingWorkingRow: true });
    expect(container.querySelector('[data-testid="quiet-turn-working"]')).not.toBeNull();
    await render(done, true, {});
    expect(container.textContent).toContain('Reply ready');
    await render(done, true, { showReadyCue: false });
    expect(container.textContent).not.toContain('Reply ready');
  } finally {
    await act(async () => root.unmount());
  }
});

it('keeps positive wake initiative entries visible in Quiet mode', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const noop = () => {};
  const initiative: TimelineEntry = {
    kind: 'initiative',
    id: 'quiet-init-1',
    slot: 'routine',
    timestamp: 1_700_000_000_000,
    thought: 'Checking the overnight build results.',
  };
  expect(webFold(initiative)).toBe('entry');
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <QuietTurn
          sessionId="quiet-init-session"
          turn={{ kind: 'turn', id: 'quiet-init-turn', entries: [initiative], sequence: [initiative], settled: true }}
          slotProps={pluginSlotProps(null, noop, {}, { open: noop, close: noop }, noop, noop)}
          statuses={{}}
          renderEntry={(entry) =>
            entry.kind === 'initiative' ? <div data-testid="rendered-initiative">{entry.thought}</div> : null
          }
        />,
      ),
    );
    expect(container.querySelector('[data-testid="rendered-initiative"]')?.textContent).toBe(
      'Checking the overnight build results.',
    );
  } finally {
    await act(async () => root.unmount());
  }
});
