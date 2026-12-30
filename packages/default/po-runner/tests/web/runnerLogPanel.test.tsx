// @vitest-environment jsdom
import { renderPlugin, slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { act, Profiler, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  runnerLogTab,
  RunnerLogPanel,
} from '../../src/extensions/workspaces/sessions/(frontend)/_components/RunnerLogPanel';
import { RunnersPanel } from '../../src/extensions/workspaces/sessions/(frontend)/_components/RunnersPanel';
import { runnerRunsChannel, runners } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/runnersStore';
import { RunnersActivitySection } from '../../src/extensions/workspaces/sessions/(frontend)/fill/_components/RunnersActivitySection';
import type { RunnerRunView } from '../../src/types/webRunners';

// react-dom is installed here without its optional declaration package.
const domClient = 'react-dom/client';
const {
  createRoot,
}: {
  createRoot(container: Element): { render(children: ReactNode): void; unmount(): void };
} = await import(domClient);

const api = vi.hoisted(() => ({ fetch: vi.fn(), follow: vi.fn() }));
vi.mock('../../src/extensions/workspaces/sessions/(frontend)/_lib/logApi', () => ({
  fetchRunnerLog: api.fetch,
  followRunnerLog: api.follow,
}));

/**
 * The log panel, mounted.
 *
 * The host catches whatever a plugin surface throws and swaps in a fallback,
 * so a component that crashes is invisible outside a browser. Rendering is
 * static, so no effect runs: what these prove is that the first paint, the one
 * every reader sees before a single byte of log arrives, holds together.
 */

const run = (id: string): RunnerRunView =>
  ({
    id,
    name: id,
    command: 'sleep 180',
    cwd: '/workspace',
    state: 'running',
    pid: 4321,
    backend: 'rmux',
    interactive: false,
    startedAt: new Date(0).toISOString(),
    logPath: `/logs/${id}.log`,
  }) as unknown as RunnerRunView;

afterEach(() => runners.reset());

describe('the runner log tab', () => {
  it('names its tab after the runner, so two open logs stay apart', () => {
    const tab = runnerLogTab(run('build'));

    expect(tab.id).toBe('runner-log-build');
    expect(tab.label).toBe('log · build');
  });
});

describe('the runner log panel', () => {
  it('renders before any log has been read', () => {
    runnerRunsChannel.apply('s1', runnerRunsChannel.parse({ runs: [run('build')] })!);
    const { props } = slotPropsFixture({ sessionId: 's1' });

    const rendered = renderPlugin(RunnerLogPanel, { ...props, runId: 'build' });

    expect(rendered.error).toBeUndefined();
    // The body says it is still reading rather than claiming the log is empty,
    // which is the one thing a reader cannot tell apart on their own.
    expect(rendered.includes('reading…')).toBe(true);
  });

  it('shows the runner it is following, with its command and where it runs', () => {
    runnerRunsChannel.apply('s1', runnerRunsChannel.parse({ runs: [run('build')] })!);
    const { props } = slotPropsFixture({ sessionId: 's1' });

    const rendered = renderPlugin(RunnerLogPanel, { ...props, runId: 'build' });

    expect(rendered.includes('build')).toBe(true);
    expect(rendered.includes('sleep 180')).toBe(true);
    // A long command would fill a phone screen, so it starts as one line and
    // the folder moves to the hover title until the reader expands it.
    expect(rendered.html).toContain('aria-expanded="false"');
    expect(rendered.html).toContain('in /workspace');
    expect(rendered.includes('in /workspace')).toBe(false);
  });

  it.each([
    [{ state: 'completed' }, 'stopped'],
    [{ state: 'completed', exit: { reason: 'stopped', code: null, finishedAt: new Date(1).toISOString() } }, 'stopped'],
    [{ state: 'completed', exit: { reason: 'completed', code: 0, finishedAt: new Date(1).toISOString() } }, 'done'],
    [
      { state: 'completed', exit: { reason: 'spawn_error', code: 1, finishedAt: new Date(1).toISOString() } },
      'spawn error',
    ],
  ])('shows the reported outcome for a finished runner', (changes, label) => {
    runnerRunsChannel.apply('s1', runnerRunsChannel.parse({ runs: [{ ...run('build'), ...changes }] })!);
    const { props } = slotPropsFixture({ sessionId: 's1' });

    const rendered = renderPlugin(RunnerLogPanel, { ...props, runId: 'build' });

    expect(rendered.error).toBeUndefined();
    expect(rendered.includes(label)).toBe(true);
    expect(rendered.html).not.toContain('runner-log-stop');
  });
  it('renders a runner the session no longer lists, because its log outlives it', () => {
    const { props } = slotPropsFixture({ sessionId: 's1' });

    const rendered = renderPlugin(RunnerLogPanel, { ...props, runId: 'gone' });

    expect(rendered.error).toBeUndefined();
    expect(rendered.includes('no longer listed')).toBe(true);
  });

  it('renders with nothing focused, the state an empty cockpit opens in', () => {
    const { props } = slotPropsFixture({ sessionId: null });

    const rendered = renderPlugin(RunnerLogPanel, { ...props, runId: 'build' });

    expect(rendered.error).toBeUndefined();
  });
});

it.each([0, 7])('keeps the selected run output after completion with exit %i', async (code) => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const element = document.createElement('div');
  const root = createRoot(element);
  const record = run('brief');
  // The command can finish before its initial log read returns.
  api.fetch.mockResolvedValue({
    slice: {
      text: 'STAGING_RUNNER_OUTPUT\n',
      running: false,
      exists: true,
      completeBytes: 22,
      fileSize: 22,
      totalLines: 1,
      lineCount: 1,
      path: record.logPath,
    },
  });
  runnerRunsChannel.apply('s1', runnerRunsChannel.parse({ runs: [record] })!);
  const { props } = slotPropsFixture({ sessionId: 's1' });
  try {
    await act(async () => root.render(<RunnersPanel {...props} />));
    expect(element.textContent).toContain('STAGING_RUNNER_OUTPUT');
    await act(async () =>
      runnerRunsChannel.apply(
        's1',
        runnerRunsChannel.parse({
          runs: [
            {
              ...record,
              state: 'completed',
              exit: { reason: 'completed', code, signal: null, finishedAt: new Date(1).toISOString() },
            },
          ],
        })!,
      ),
    );
    expect(element.querySelector('[data-testid="runner-log-name"]')?.textContent).toBe('brief');
    expect(element.textContent).toContain('STAGING_RUNNER_OUTPUT');
    expect(element.textContent).toContain(`exit ${code}`);
    expect(element.querySelector('[data-testid="runner-log-stop"]')).toBeNull();
    expect(element.querySelector('[data-testid="runners-panel-empty"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    api.fetch.mockClear();
  }
});

async function mountLog(record: RunnerRunView) {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const element = document.createElement('div');
  const root = createRoot(element);
  runnerRunsChannel.apply('s1', runnerRunsChannel.parse({ runs: [record] })!);
  const { props } = slotPropsFixture({ sessionId: 's1' });
  await act(async () => root.render(<RunnerLogPanel {...props} runId={record.id} />));
  const find = (id: string) => element.querySelector<HTMLElement>(`[data-testid="${id}"]`);
  return { element, find, unmount: () => act(async () => root.unmount()) };
}

it('offers Try again for an offline read and asks once more when pressed', async () => {
  api.fetch.mockResolvedValue({ error: 'offline', kind: 'offline' });
  const view = await mountLog(run('build'));
  try {
    expect(view.find('runner-log-error')?.dataset.kind).toBe('offline');
    const calls = api.fetch.mock.calls.length;
    await act(async () => view.find('runner-log-retry')!.click());
    expect(api.fetch.mock.calls.length).toBe(calls + 1);
  } finally {
    await view.unmount();
    api.fetch.mockReset();
  }
});

it('gives a finished run Rerun, Copy, Download and Load older, but no Follow', async () => {
  api.fetch.mockResolvedValue({
    slice: {
      text: 'line\n'.repeat(200),
      running: false,
      exists: true,
      completeBytes: 1000,
      fileSize: 1000,
      totalLines: 900,
      lineCount: 200,
      path: '/logs/build.log',
    },
  });
  const view = await mountLog({
    ...run('build'),
    state: 'completed',
    exit: { reason: 'completed', code: 0, signal: null, finishedAt: new Date(1).toISOString() },
  } as unknown as RunnerRunView);
  try {
    for (const id of ['runner-log-rerun', 'runner-log-copy', 'runner-log-download', 'runner-log-load-older'])
      expect(view.find(id), id).not.toBeNull();
    expect(view.find('runner-log-follow')).toBeNull();
    await act(async () => view.find('runner-log-load-older')!.click());
    expect(api.fetch.mock.lastCall?.[2]).toEqual({ lines: 400 });
  } finally {
    await view.unmount();
    api.fetch.mockReset();
  }
});

it('ages only the uptime text, does not refetch on clock ticks, and accepts pushed runner changes', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(10_000);
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const element = document.createElement('div');
  const root = createRoot(element);
  const render = vi.fn();
  const record = { ...run('build'), startedAt: new Date().toISOString() };
  api.fetch.mockResolvedValue({ error: 'offline' });
  runnerRunsChannel.apply('s1', runnerRunsChannel.parse({ runs: [record] })!);
  const { props } = slotPropsFixture({ sessionId: 's1' });
  try {
    await act(async () =>
      root.render(
        <Profiler id="panel" onRender={render}>
          <RunnerLogPanel {...props} runId="build" />
        </Profiler>,
      ),
    );
    expect(api.fetch).toHaveBeenCalledOnce();
    expect(element.textContent).toContain('0s');
    // Flush the initial search debounce before measuring steady clock updates.
    await act(async () => vi.advanceTimersByTime(200));
    render.mockClear();
    await act(async () => vi.advanceTimersByTime(45_000));
    expect(element.textContent).toContain('45s');
    expect(render).not.toHaveBeenCalled();
    expect(api.fetch).toHaveBeenCalledOnce();
    await act(async () =>
      runnerRunsChannel.apply(
        's1',
        runnerRunsChannel.parse({
          runs: [
            {
              ...record,
              name: 'pushed name',
              state: 'completed',
              exit: { reason: 'completed', code: 0, finishedAt: new Date(20_000).toISOString() },
            },
          ],
        })!,
      ),
    );
    expect(element.textContent).toContain('pushed name');
    expect(element.textContent).toContain('10s');
    render.mockClear();
    await act(async () => vi.advanceTimersByTime(60_000));
    expect(render).not.toHaveBeenCalled();
    expect(api.fetch).toHaveBeenCalledOnce();
  } finally {
    await act(async () => root.unmount());
    vi.useRealTimers();
    api.fetch.mockClear();
  }
});

it('reveals staggered pushed activity at its deadlines without clock-rendering the activity section', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(10_000);
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const element = document.createElement('div');
  const root = createRoot(element);
  const render = vi.fn();
  api.fetch.mockResolvedValue({ error: 'offline' });
  const { props } = slotPropsFixture({ sessionId: 's1' });
  try {
    await act(async () =>
      root.render(
        <Profiler id="activity" onRender={render}>
          <RunnersActivitySection {...props} />
        </Profiler>,
      ),
    );
    expect(element.textContent).toContain('Launch a runner');
    expect(vi.getTimerCount()).toBe(0);
    const first = { ...run('first'), startedAt: new Date().toISOString() };
    const second = { ...run('second'), startedAt: new Date(Date.now() + 1_000).toISOString() };
    await act(async () => runnerRunsChannel.apply('s1', runnerRunsChannel.parse({ runs: [first, second] })!));
    await act(async () => vi.advanceTimersByTime(3_000));
    expect(element.textContent).toContain('Launch a runner');
    await act(async () => vi.advanceTimersByTime(1));
    expect(element.textContent).toContain('first');
    expect(element.textContent).not.toContain('second');
    await act(async () => vi.advanceTimersByTime(1_000));
    expect(element.textContent).toContain('second');
    expect(api.fetch).toHaveBeenCalledTimes(2);
    render.mockClear();
    await act(async () => vi.advanceTimersByTime(60_000));
    expect(render).not.toHaveBeenCalled();
    expect(api.fetch).toHaveBeenCalledTimes(2);
    await act(async () => runnerRunsChannel.apply('s1', runnerRunsChannel.parse({ runs: [] })!));
    expect(element.textContent).toContain('Launch a runner');
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    await act(async () => root.unmount());
    vi.useRealTimers();
    api.fetch.mockClear();
  }
});
