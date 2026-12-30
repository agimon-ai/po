// @vitest-environment jsdom
import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { act, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { runnerRunsChannel, runners } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/runnersStore';
import { RunnersActivitySection } from '../../src/extensions/workspaces/sessions/(frontend)/fill/_components/RunnersActivitySection';
import type { RunnerRunView } from '../../src/types/webRunners';

const domClient = 'react-dom/client';
const {
  createRoot,
}: {
  createRoot(container: Element): { render(children: ReactNode): void; unmount(): void };
} = await import(domClient);

vi.mock('../../src/extensions/workspaces/sessions/(frontend)/_components/runnerTail', () => ({
  useRunnerTail: () => undefined,
}));

function failedRun(id: string, finishedAtMs: number, code = 1): RunnerRunView {
  return {
    id,
    name: id,
    command: `pnpm ${id}`,
    cwd: '/workspace/repo',
    state: 'completed',
    pid: 900,
    backend: 'rmux',
    interactive: false,
    startedAt: new Date(finishedAtMs - 10_000).toISOString(),
    logPath: `/logs/${id}.log`,
    exit: { reason: 'completed', code, signal: null, finishedAt: new Date(finishedAtMs).toISOString() },
  } as RunnerRunView;
}

function liveRun(id: string, startedAtMs: number, interactive = false): RunnerRunView {
  return {
    id,
    name: id,
    command: `pnpm ${id}`,
    cwd: '/workspace/repo',
    state: 'running',
    pid: 901,
    backend: 'rmux',
    interactive,
    startedAt: new Date(startedAtMs).toISOString(),
    logPath: `/logs/${id}.log`,
  } as RunnerRunView;
}

async function mountActivity(overrides: Partial<Parameters<typeof slotPropsFixture>[0]> = {}) {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const fixture = slotPropsFixture({ sessionId: 's1', ...overrides });
  const openTransientTab = vi.fn();
  const props = { ...fixture.props, openTransientTab };
  await act(async () => root.render(<RunnersActivitySection {...props} />));
  const find = (id: string) => container.querySelector<HTMLElement>(`[data-testid="${id}"]`);
  const rerender = async (next: Partial<typeof props>) => {
    await act(async () => root.render(<RunnersActivitySection {...props} {...next} />));
  };
  return {
    container,
    find,
    openTransientTab,
    rerender,
    unmount: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
  runners.reset();
});

describe('RunnersActivitySection collapsed failures, reactive Undo, and view-only gating', () => {
  it('collapses 7 failures behind one disclosure showing 5 newest, 2 more handoff, and Dismiss all + Undo', async () => {
    vi.useFakeTimers();
    const now = Date.parse('2026-12-07T12:00:00.000Z');
    vi.setSystemTime(now);
    const runs = Array.from({ length: 7 }, (_, i) => failedRun(`f${i + 1}`, now - (i + 1) * 10_000, i + 1));
    runnerRunsChannel.apply('s1', { runs });

    const view = await mountActivity();
    try {
      const toggle = view.find('activity-failed-toggle');
      expect(toggle).not.toBeNull();
      expect(toggle?.getAttribute('aria-expanded')).toBe('false');
      expect(toggle?.textContent).toContain('Failed runs');
      expect(toggle?.textContent).toContain('7');
      expect(view.find('activity-failed-list')).toBeNull();

      await act(async () => toggle!.click());
      expect(toggle?.getAttribute('aria-expanded')).toBe('true');
      expect(view.find('activity-runner-f1')).not.toBeNull();
      expect(view.find('activity-runner-f5')).not.toBeNull();
      expect(view.find('activity-runner-f6')).toBeNull();
      expect(view.find('activity-runner-f1')?.textContent).toContain('exit 1');

      const more = view.find('activity-failed-more');
      expect(more?.textContent).toContain('2 more in Runners');
      await act(async () => more!.click());
      expect(runners.select(runners.store.state, 's1').panelFocusFailedNonce).toBe(1);
      expect(view.openTransientTab).toHaveBeenCalledWith(expect.objectContaining({ id: 'runner-runs' }));

      await act(async () => view.find('activity-failed-dismiss-all')!.click());
      expect(view.find('activity-failed-group')).toBeNull();
      const undo = view.find('activity-failed-undo');
      expect(undo?.textContent).toContain('Dismissed 7 failed runs');
      expect(document.activeElement).toBe(view.find('activity-failed-undo-button'));

      await act(async () => view.find('activity-failed-undo-button')!.click());
      expect(view.find('activity-failed-undo')).toBeNull();
      expect(view.find('activity-failed-toggle')?.textContent).toContain('7');
    } finally {
      await view.unmount();
    }
  });

  it('suppresses Launch when scriptsPresent is true (reporting-only) and keeps Undo visible beside a live script', async () => {
    vi.useFakeTimers();
    const now = Date.parse('2026-12-07T12:00:00.000Z');
    vi.setSystemTime(now);
    runnerRunsChannel.apply('s1', { runs: [], scriptsPresent: true });

    const view = await mountActivity();
    try {
      expect(view.find('activity-runner-launch')).toBeNull();
      expect(view.container.textContent).toBe('');

      // Add a failure alongside the script, dismiss it, and confirm inline Undo stays visible outside the empty branch.
      await act(async () => {
        runnerRunsChannel.apply('s1', { runs: [failedRun('f1', now - 5_000)], scriptsPresent: true });
      });
      await act(async () => view.find('activity-failed-toggle')!.click());
      await act(async () => view.find('activity-runner-dismiss-f1')!.click());
      expect(view.find('activity-failed-group')).toBeNull();
      expect(view.find('activity-failed-undo')?.textContent).toContain('Dismissed 1 failed run');
    } finally {
      await view.unmount();
    }
  });

  it('updates reactive Undo count and removes Undo across staggered 2-run expiry with zero incoming frames', async () => {
    vi.useFakeTimers();
    const now = Date.parse('2026-12-07T12:00:00.000Z');
    vi.setSystemTime(now);
    // f-old expires in 10s, f-new expires in 20s
    runnerRunsChannel.apply('s1', {
      runs: [failedRun('f-old', now - 590_000), failedRun('f-new', now - 580_000)],
      scriptsPresent: true,
    });

    const view = await mountActivity();
    try {
      await act(async () => view.find('activity-failed-toggle')!.click());
      await act(async () => view.find('activity-failed-dismiss-all')!.click());
      expect(view.find('activity-failed-undo')?.textContent).toContain('Dismissed 2 failed runs');

      // Advance 11s with ZERO frames: f-old expires -> Undo count drops to 1
      await act(async () => vi.advanceTimersByTimeAsync(11_000));
      expect(view.find('activity-failed-undo')?.textContent).toContain('Dismissed 1 failed run');

      // Advance another 11s with ZERO frames: f-new expires -> Undo disappears completely
      await act(async () => vi.advanceTimersByTimeAsync(11_000));
      expect(view.find('activity-failed-undo')).toBeNull();
    } finally {
      await view.unmount();
    }
  });

  it('enforces canInteract === false by hiding Stop, Dismiss, Launch and routing interactive runners to log', async () => {
    vi.useFakeTimers();
    const now = Date.parse('2026-12-07T12:00:00.000Z');
    vi.setSystemTime(now);
    runnerRunsChannel.apply('s1', { runs: [] });

    const view = await mountActivity({ canInteract: false });
    try {
      expect(view.find('activity-runner-launch')).toBeNull();
      expect(view.find('activity-summary-runners')?.textContent).toContain('No active runners');

      await act(async () => {
        runnerRunsChannel.apply('s1', {
          runs: [liveRun('tty', now - 10_000, true), failedRun('f1', now - 5_000)],
        });
      });
      expect(view.find('activity-runner-stop-tty')).toBeNull();
      await act(async () => view.find('activity-runner-tty')!.click());
      expect(view.openTransientTab).toHaveBeenCalledWith(expect.objectContaining({ id: 'runner-log-tty' }));

      await act(async () => view.find('activity-failed-toggle')!.click());
      expect(view.find('activity-runner-dismiss-f1')).toBeNull();
      expect(view.find('activity-failed-dismiss-all')).toBeNull();
    } finally {
      await view.unmount();
    }
  });
});
