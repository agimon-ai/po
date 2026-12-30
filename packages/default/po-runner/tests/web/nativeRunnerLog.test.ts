// @vitest-environment jsdom
import * as nativeCore from '@agimon-ai/po-core/native';
import * as webCore from '@agimon-ai/po-core/web';
import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { act, createElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';

import type { RunnerLogResponse } from '../../src/types/webRunnerLog';

type Row = { key: string; number: string; text: string };
type ListProps = {
  data: Row[];
  initialNumToRender: number;
  maxToRenderPerBatch: number;
  windowSize: number;
  renderItem: (input: { item: Row }) => ReactElement;
  keyExtractor: (item: Row) => string;
  ListEmptyComponent: ReactNode;
};
const calls = vi.hoisted(() => ({
  fetch: vi.fn(),
  input: vi.fn(),
  list: vi.fn(),
  appState: 'active',
  listeners: new Set<(state: string) => void>(),
}));
vi.mock('../../src/extensions/workspaces/sessions/(frontend)/_components/runnerTail', () => ({
  useRunnerTail: () => undefined,
}));
vi.mock('react-native', () => {
  const Host = ({ children, testID }: { children?: ReactNode; testID?: string }) =>
    createElement('div', { 'data-testid': testID }, children);
  return {
    AppState: {
      get currentState() {
        return calls.appState;
      },
      addEventListener: (_event: string, listener: (state: string) => void) => {
        calls.listeners.add(listener);
        return { remove: () => calls.listeners.delete(listener) };
      },
    },
    Text: Host,
    View: Host,
    Pressable: Host,
    ScrollView: Host,
    // This records React reconciliation and list wiring, not native windowing/layout.
    FlatList: (props: ListProps) => {
      calls.list(props);
      return createElement(
        'div',
        { 'data-log': true },
        props.data.length
          ? props.data
              .slice(0, props.initialNumToRender)
              .map((item) =>
                createElement('div', { key: props.keyExtractor(item), 'data-row': true }, props.renderItem({ item })),
              )
          : props.ListEmptyComponent,
      );
    },
  };
});
vi.mock('react-native-unistyles', () => ({ StyleSheet: { create: () => ({}) } }));
vi.mock('@agimon-ai/po-native-components', () => {
  const Host = ({ children }: { children?: ReactNode }) => createElement('div', null, children);
  return {
    fontOf: () => '',
    Button: Host,
    StatusBadge: Host,
    Dot: Host,
    LiveDuration: Host,
    ArrowRightIcon: Host,
    TerminalIcon: Host,
    Dialog: Host,
    DialogBody: Host,
    DialogContent: Host,
    DialogDescription: Host,
    DialogFooter: Host,
    DialogHeader: Host,
    DialogTitle: Host,
    ListRow: ({ title }: { title: string }) => createElement('div', null, title),
    EmptyState: ({ testID }: { testID?: string }) => createElement('div', { 'data-testid': testID }),
    LoadingState: ({ testID, label }: { testID?: string; label: string }) =>
      createElement('div', { 'data-testid': testID, role: 'status' }, label),
    Input: (props: { value: string; onChangeText: (value: string) => void }) => {
      calls.input(props);
      return createElement('input', {
        value: props.value,
        onChange: (event) => props.onChangeText(event.currentTarget.value),
      });
    },
  };
});
vi.mock('../../src/extensions/workspaces/sessions/(frontend)/_components/RunnerCommandBar.native', () => ({
  RunnerCommandBar: () => null,
}));
vi.mock('../../src/extensions/workspaces/sessions/(frontend)/_lib/logApi.native', () => ({
  fetchRunnerLog: calls.fetch,
}));

import { useRunnerTail } from '../../src/extensions/workspaces/sessions/(frontend)/_components/runnerHooks.native';
import { RunnerLogPanel } from '../../src/extensions/workspaces/sessions/(frontend)/_components/RunnerLogPanel.native';
import {
  RunnersActivitySection,
  RunnersPanel,
} from '../../src/extensions/workspaces/sessions/(frontend)/_components/RunnersPanel.native';
import * as web from '../../src/extensions/workspaces/sessions/(frontend)/_lib/runnersStore';
import {
  runners,
  runnerRunsChannel,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/runnersStore.native';
import { RunnersActivitySection as WebActivity } from '../../src/extensions/workspaces/sessions/(frontend)/fill/_components/RunnersActivitySection';
import type { RunnerRunView } from '../../src/types/webRunners';

// react-dom is installed here without its optional declaration package.
const domClient = 'react-dom/client';
const {
  createRoot,
}: {
  createRoot(container: Element): { render(children: ReactNode): void; unmount(): void };
} = await import(domClient);
let root: ReturnType<typeof createRoot>;
let container: HTMLDivElement;
const slice: RunnerLogResponse = {
  text: Array.from({ length: 2000 }, (_, index) => `line ${index}`).join('\n'),
  lineCount: 2000,
  totalLines: 3000,
  fileSize: 20_000,
  completeBytes: 20_000,
  path: '/logs/run.log',
  exists: true,
  runId: 'r1',
  running: true,
};
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.useFakeTimers();
  vi.clearAllMocks();
  calls.appState = 'active';
  calls.listeners.clear();
  runners.reset();
  calls.fetch.mockResolvedValue({ slice });
  container = document.createElement('div');
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
});
const mount = async () => {
  const props = slotPropsFixture({ sessionId: 's1' }).props;
  await act(async () => root.render(createElement(RunnerLogPanel, { ...props, runId: 'r1' })));
};
const latestList = (): ListProps => calls.list.mock.lastCall![0];

it('keeps real React log reconciliation isolated from debounced search typing', async () => {
  await mount();
  expect(latestList()).toMatchObject({ initialNumToRender: 20, maxToRenderPerBatch: 20, windowSize: 5 });
  expect(latestList().data).toHaveLength(2000);
  expect(container.querySelectorAll('[data-row]')).toHaveLength(20);
  const renders = calls.list.mock.calls.length;
  await act(async () => calls.input.mock.lastCall![0].onChangeText('find'));
  expect(container.querySelector('input')!.value).toBe('find');
  expect(calls.list).toHaveBeenCalledTimes(renders);
  await act(async () => vi.advanceTimersByTimeAsync(199));
  expect(calls.list).toHaveBeenCalledTimes(renders);
  calls.fetch.mockResolvedValue({ slice: { ...slice, text: 'match\ncontext', lineCount: 2, lineNumbers: [2, 100] } });
  await act(async () => vi.advanceTimersByTimeAsync(1));
  expect(calls.fetch.mock.lastCall![2]).toMatchObject({ grep: 'find' });
  expect(latestList().data.map((row) => row.key)).toEqual(['2', '100']);
  expect(container.querySelectorAll('[data-row]')).toHaveLength(2);
});

it('publishes metadata changes and compares line-number arrays by value', async () => {
  let current: RunnerLogResponse = { ...slice, lineNumbers: [1001, 1002] };
  calls.fetch.mockImplementation(async () => ({ slice: current }));
  await mount();
  let renders = calls.list.mock.calls.length;
  current = { ...current, lineNumbers: [...current.lineNumbers!] };
  await act(async () => vi.advanceTimersByTimeAsync(2000));
  expect(calls.list).toHaveBeenCalledTimes(renders);
  const changes: Partial<RunnerLogResponse>[] = [
    { text: 'changed' },
    { totalLines: 3001 },
    { lineCount: 2 },
    { fileSize: 20_001 },
    { completeBytes: 20_002 },
    { path: '/logs/replaced.log' },
    { exists: false },
    { truncated: true },
    { runId: 'replaced' },
    { lineNumbers: [1001, 1003] },
  ];
  for (const change of changes) {
    current = { ...current, ...change };
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    expect(calls.list.mock.calls.length).toBeGreaterThan(renders);
    renders = calls.list.mock.calls.length;
  }
});

it('does not reconcile output for an equal poll, but updates changed log metadata', async () => {
  await mount();
  const renders = calls.list.mock.calls.length;
  calls.fetch.mockResolvedValue({ slice: { ...slice } });
  await act(async () => vi.advanceTimersByTimeAsync(2000));
  expect(calls.list).toHaveBeenCalledTimes(renders);
  calls.fetch.mockResolvedValue({ slice: { ...slice, running: false } });
  await act(async () => vi.advanceTimersByTimeAsync(2000));
  expect(calls.list.mock.calls.length).toBeGreaterThan(renders);
  expect(container.textContent).toContain('Showing last 2000 of 3000 lines');
  const reads = calls.fetch.mock.calls.length;
  await act(async () => vi.advanceTimersByTimeAsync(4000));
  expect(calls.fetch).toHaveBeenCalledTimes(reads);
});

it('aborts background reads, stops polling, refreshes immediately on foreground and cleans up', async () => {
  await mount();
  const signal = calls.fetch.mock.lastCall![3] as AbortSignal;
  await act(async () => {
    calls.appState = 'background';
    calls.listeners.forEach((listener) => listener('background'));
  });
  expect(signal.aborted).toBe(true);
  const reads = calls.fetch.mock.calls.length;
  await act(async () => vi.advanceTimersByTimeAsync(10_000));
  expect(calls.fetch).toHaveBeenCalledTimes(reads);
  await act(async () => {
    calls.appState = 'active';
    calls.listeners.forEach((listener) => listener('active'));
  });
  expect(calls.fetch).toHaveBeenCalledTimes(reads + 1);
  const currentSignal = calls.fetch.mock.lastCall![3] as AbortSignal;
  expect(currentSignal.aborted).toBe(false);
  await act(async () => root.unmount());
  expect(currentSignal.aborted).toBe(true);
  expect(calls.listeners.size).toBe(0);
});

it('suspends finite tail polling without a panel clock', async () => {
  function Probe({ running }: { running: boolean }) {
    const tail = useRunnerTail('s1', 'r1', running);
    return createElement('div', null, tail ?? '');
  }
  await act(async () => root.render(createElement(Probe, { running: false })));
  expect(vi.getTimerCount()).toBe(0);
  expect(calls.fetch).not.toHaveBeenCalled();
  await act(async () => root.render(createElement(Probe, { running: true })));
  expect(calls.fetch).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(1);
  await act(async () => {
    calls.appState = 'inactive';
    calls.listeners.forEach((listener) => listener('inactive'));
  });
  expect(vi.getTimerCount()).toBe(0);
  const text = container.textContent;
  await act(async () => vi.advanceTimersByTimeAsync(5000));
  expect(container.textContent).toBe(text);
  await act(async () => {
    calls.appState = 'active';
    calls.listeners.forEach((listener) => listener('active'));
  });
  expect(calls.fetch).toHaveBeenCalledTimes(2);
  expect(container.textContent).toBe(text);
  await act(async () => root.render(createElement(Probe, { running: false })));
  expect(vi.getTimerCount()).toBe(0);
});

it('reveals a mounted idle activity exactly after the grace period without idle clock ticks', async () => {
  vi.setSystemTime(10_000);
  const props = slotPropsFixture({ sessionId: 's1' }).props;
  await act(async () => root.render(createElement(RunnersActivitySection, props)));
  expect(container.textContent).toContain('Launch a runner');
  expect(vi.getTimerCount()).toBe(0);
  const run = {
    id: 'r1',
    state: 'running',
    name: 'test',
    command: 'pnpm test',
    startedAt: new Date().toISOString(),
  } as RunnerRunView;
  await act(async () => runnerRunsChannel.apply('s1', { runs: [run] }));
  expect(vi.getTimerCount()).toBe(1);
  await act(async () => vi.advanceTimersByTimeAsync(3000));
  expect(container.textContent).toContain('Launch a runner');
  await act(async () => vi.advanceTimersByTimeAsync(1));
  expect(container.textContent).toContain('test');
  expect(container.textContent).not.toContain('Launch a runner');
  await act(async () => runnerRunsChannel.apply('s1', { runs: [{ ...run, state: 'completed' }] }));
  expect(container.textContent).toContain('Launch a runner');
  expect(vi.getTimerCount()).toBe(0);
});

it('retries unavailable or empty tails, then stops when the finite read reports completion', async () => {
  function Probe() {
    return createElement('div', null, useRunnerTail('s1', 'r1', true));
  }
  calls.fetch
    .mockResolvedValueOnce({ error: 'temporarily unavailable' })
    .mockResolvedValueOnce({ slice: { ...slice, text: ' \n  \n', running: true } })
    .mockResolvedValueOnce({ slice: { ...slice, text: 'first\n finished \n', running: false } });
  await act(async () => root.render(createElement(Probe)));
  expect(container.textContent).toBe('');
  expect(vi.getTimerCount()).toBe(1);
  await act(async () => vi.advanceTimersByTimeAsync(2000));
  expect(container.textContent).toBe('');
  expect(vi.getTimerCount()).toBe(1);
  await act(async () => vi.advanceTimersByTimeAsync(2000));
  expect(container.textContent).toBe('finished');
  expect(vi.getTimerCount()).toBe(0);
  await act(async () => vi.advanceTimersByTimeAsync(10_000));
  expect(calls.fetch).toHaveBeenCalledTimes(3);
});

it('discards a tail response that arrives after backgrounding', async () => {
  let resolve!: (result: { slice: RunnerLogResponse }) => void;
  calls.fetch.mockReturnValue(
    new Promise((done) => {
      resolve = done;
    }),
  );
  function Probe() {
    return createElement('div', null, useRunnerTail('s1', 'r1', true));
  }
  await act(async () => root.render(createElement(Probe)));
  const signal = calls.fetch.mock.lastCall![3] as AbortSignal;
  await act(async () => {
    calls.appState = 'background';
    calls.listeners.forEach((listener) => listener('background'));
  });
  expect(signal.aborted).toBe(true);
  await act(async () => resolve({ slice }));
  expect(container.textContent).toBe('');
  expect(vi.getTimerCount()).toBe(0);
});

it('shows the runners panel loading until the first report, then the empty state', async () => {
  const props = slotPropsFixture({ sessionId: 's1' }).props;
  await act(async () => root.render(createElement(RunnersPanel, props)));
  expect(container.querySelector('[data-testid="runners-panel-loading"]')?.textContent).toBe('Loading runners');
  expect(container.querySelector('[data-testid="runners-panel-empty"]')).toBeNull();

  await act(async () => runnerRunsChannel.apply('s1', { runs: [] }));
  expect(container.querySelector('[data-testid="runners-panel-loading"]')).toBeNull();
  expect(container.querySelector('[data-testid="runners-panel-empty"]')).not.toBeNull();
});

it.each([
  { platform: 'web', core: webCore, Card: WebActivity, channel: web.runnerRunsChannel },
  { platform: 'native', core: nativeCore, Card: RunnersActivitySection, channel: runnerRunsChannel },
])('$platform shows localized read-only queue rows until cancellation or omission', async ({ Card, channel, core }) => {
  const { currentLocale, registerLocaleCatalog, setLocale } = core;
  const previous = currentLocale();
  setLocale('vi');
  onTestFinished(() => setLocale(previous));
  onTestFinished(registerLocaleCatalog('vi', { 'runner.ui.queued': 'Đang chờ' }));
  onTestFinished(() => web.runners.reset());
  vi.setSystemTime(10_000);
  const first = { id: 'q1', name: 'Build', queuedAt: new Date().toISOString(), stageIndex: 0 };
  const second = { ...first, id: 'q2', name: 'Deploy', stageIndex: 1 };
  const runs = [
    { id: 'live', name: 'Check', state: 'running', command: 'check', startedAt: first.queuedAt } as RunnerRunView,
  ];
  channel.apply('s1', channel.parse({ runs, queuedSequences: [first, null, second] })!);
  channel.apply('s2', { runs: [], queuedSequences: [{ ...first, id: 'other' }] });
  const props = slotPropsFixture({ sessionId: 's1', canInteract: false }).props;
  await act(async () => root.render(createElement(Card, props)));
  const find = (id: string) => container.querySelector('[data-testid="' + id + '"]');
  const rows = Array.from(container.querySelectorAll('[data-testid^="activity-runner-queued-"]'));
  expect(rows.map((row) => row.getAttribute('data-testid'))).toEqual([
    'activity-runner-queued-q1',
    'activity-runner-queued-q2',
  ]);
  for (const [index, sequence] of [first, second].entries()) {
    expect(rows[index].textContent).toContain(sequence.name);
    expect(rows[index].textContent).toContain('Đang chờ');
    expect(rows[index].querySelector('button, [role="button"]')).toBeNull();
  }
  expect(find('activity-runner-launch')).toBeNull();
  await act(async () => vi.advanceTimersByTimeAsync(3000));
  expect(find('activity-runner-live')).toBeNull();
  await act(async () => vi.advanceTimersByTimeAsync(1));
  expect(find('activity-runner-live')).not.toBeNull();
  expect(find('activity-runner-stop-live')).toBeNull();
  await act(async () => channel.apply('s1', { runs, queuedSequences: [second] }));
  expect(find('activity-runner-queued-q1')).toBeNull();
  expect(find('activity-runner-queued-q2')).not.toBeNull();
  await act(async () => channel.apply('s1', { runs: [] }));
  expect(find('activity-runner-queued-q2')).toBeNull();
  expect(container.textContent).toContain('No active runners');
});
