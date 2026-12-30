import fs from 'node:fs';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  RUNNER_SHELL_REQUEST,
  runnerLaunchLine,
} from '../src/extensions/workspaces/sessions/(frontend)/_lib/launchLine';
import {
  consumePanelFocusFailed,
  dismissActivityFailures,
  dismissRunnerFailure,
  eligibleUndoIds,
  requestPanelFocusFailed,
  requestRunnerStart,
  requestRunnerStop,
  requestRunnerStopAll,
  restoreDismissedRunners,
  runnerActivityGroups,
  runnerActivityRuns,
  runnerActivitySource,
  runnerRunsChannel,
  runners,
  selectPanelRunner,
  undoActivityDismiss,
} from '../src/extensions/workspaces/sessions/(frontend)/_lib/runnersStore.native';
import type { RunnerRunView } from '../src/types/webRunners';

afterEach(() => runners.reset());
const run = (state: 'running' | 'completed') =>
  ({ id: 'r1', state, name: 'test', command: 'pnpm test', startedAt: new Date(0).toISOString() }) as RunnerRunView;

describe('native runner Activity', () => {
  it('hides short-lived runners and reveals long-running work without another frame', () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const listener = vi.fn();
    const unsubscribe = runnerActivitySource.subscribe(listener);
    try {
      const record = { ...run('running'), startedAt: new Date().toISOString() };
      runnerRunsChannel.apply('s1', { runs: [record] });
      vi.advanceTimersByTime(3_000);
      expect(runnerActivitySource.isActive('s1')).toBe(false);
      listener.mockClear();
      vi.advanceTimersByTime(1_000);
      expect(listener).toHaveBeenCalled();
      expect(runnerActivitySource.isActive('s1')).toBe(true);
      runnerRunsChannel.apply('s1', { runs: [{ ...record, state: 'completed' }] });
      expect(runnerActivitySource.isActive('s1')).toBe(false);
    } finally {
      unsubscribe();
      vi.useRealTimers();
    }
  });

  it('schedules only pending reveal deadlines and cancels them when work exits', () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const listener = vi.fn();
    const unsubscribe = runnerActivitySource.subscribe(listener);
    try {
      expect(vi.getTimerCount()).toBe(0);
      const record = { ...run('running'), startedAt: new Date().toISOString() };
      runnerRunsChannel.apply('s1', { runs: [record] });
      expect(vi.getTimerCount()).toBe(1);
      vi.advanceTimersByTime(3_000);
      expect(runnerActivitySource.isActive('s1')).toBe(false);
      listener.mockClear();
      vi.advanceTimersByTime(1);
      expect(listener).toHaveBeenCalledOnce();
      expect(runnerActivitySource.isActive('s1')).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
      runnerRunsChannel.apply('s2', { runs: [{ ...record, startedAt: new Date().toISOString() }] });
      expect(vi.getTimerCount()).toBe(1);
      runnerRunsChannel.apply('s2', { runs: [] });
      expect(vi.getTimerCount()).toBe(0);
      listener.mockClear();
      vi.advanceTimersByTime(60_000);
      expect(listener).not.toHaveBeenCalled();
    } finally {
      unsubscribe();
      vi.useRealTimers();
    }
  });

  it('tracks active work and reconciles stop requests using the same channel semantics', () => {
    expect(runnerRunsChannel.parse({ runs: 'invalid' })).toBeNull();
    runnerRunsChannel.apply('s1', { runs: [run('running')] });
    expect(runnerActivitySource.isActive('s1')).toBe(true);
    expect(runnerActivitySource.isActive('s2')).toBe(false);
    const send = vi.fn();
    requestRunnerStop(send, 's1', 'r1');
    expect(send).toHaveBeenCalledWith('s1', { type: 'prompt', message: '/runners stop r1' });
    expect(runners.select(runners.store.state, 's1').stopRequested).toEqual(['r1']);
    runnerRunsChannel.apply('s1', { runs: [run('completed')] });
    expect(runnerActivitySource.isActive('s1')).toBe(false);
    expect(runners.select(runners.store.state, 's1').stopRequested).toEqual([]);
    runnerRunsChannel.drop('s1');
    expect(runners.select(runners.store.state, 's1').runs).toEqual([]);
  });

  it('stops every listed runner with one stop --all and marks each as stopping', () => {
    const send = vi.fn();
    requestRunnerStopAll(send, 's1', ['r1', 'r2']);
    expect(send).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledWith('s1', { type: 'prompt', message: '/runners stop --all' });
    expect(runners.select(runners.store.state, 's1').stopRequested).toEqual(['r1', 'r2']);
  });

  it('launches commands and shells through the exact existing prompt protocol', () => {
    const send = vi.fn();
    const request = { command: 'pnpm test', cwd: '/work tree', name: 'checks', interactive: true };
    requestRunnerStart(send, 'session', request);
    expect(send).toHaveBeenLastCalledWith('session', { type: 'prompt', message: runnerLaunchLine(request) });
    requestRunnerStart(send, 'session', RUNNER_SHELL_REQUEST);
    expect(send).toHaveBeenLastCalledWith('session', {
      type: 'prompt',
      message: runnerLaunchLine(RUNNER_SHELL_REQUEST),
    });
  });

  it('handles Activity Undo expiry, scriptsPresent, and panel selection on native', () => {
    vi.useFakeTimers();
    try {
      const base = 2_000_000;
      vi.setSystemTime(base);
      const failA: RunnerRunView = {
        ...run('completed'),
        id: 'fail-a',
        exit: { reason: 'failed', code: 1, signal: null, finishedAt: new Date(base - 595_000).toISOString() },
      };
      const failB: RunnerRunView = {
        ...run('completed'),
        id: 'fail-b',
        exit: { reason: 'completed', code: 2, signal: null, finishedAt: new Date(base - 10_000).toISOString() },
      };
      runnerRunsChannel.apply('s1', runnerRunsChannel.parse({ runs: [failA, failB], scriptsPresent: true })!);
      expect(runnerActivitySource.isActive('s1')).toBe(false);
      expect(runners.select(runners.store.state, 's1').scriptsPresent).toBe(true);
      expect(runnerActivityRuns(runners.select(runners.store.state, 's1'), base).map((r) => r.id)).toEqual([
        'fail-a',
        'fail-b',
      ]);

      const listener = vi.fn();
      const unsub = runnerActivitySource.subscribe(listener);
      try {
        dismissRunnerFailure('s1', 'fail-a');
        expect(eligibleUndoIds(runners.select(runners.store.state, 's1'), base)).toEqual([]);
        restoreDismissedRunners('s1');

        dismissActivityFailures('s1', ['fail-a', 'fail-b']);
        expect(eligibleUndoIds(runners.select(runners.store.state, 's1'), base)).toEqual(['fail-a', 'fail-b']);
        listener.mockClear();
        vi.advanceTimersByTime(5_001);
        expect(listener).toHaveBeenCalled();
        expect(eligibleUndoIds(runners.select(runners.store.state, 's1'), Date.now())).toEqual(['fail-b']);
        undoActivityDismiss('s1', Date.now());
        expect(
          runnerActivityGroups(runners.select(runners.store.state, 's1'), Date.now()).failed.map((r) => r.id),
        ).toEqual(['fail-b']);

        selectPanelRunner('s1', 'fail-b');
        requestPanelFocusFailed('s1');
        const nonce = runners.select(runners.store.state, 's1').panelFocusFailedNonce!;
        expect(nonce).toBe(1);
        consumePanelFocusFailed('s1', nonce);
        expect(runners.select(runners.store.state, 's1').panelFocusFailedNonce).toBeUndefined();
      } finally {
        unsub();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('ships package-native Activity entries without browser or DOM imports', () => {
    const output = fs.readFileSync(new URL('../dist/extensions/native.mjs', import.meta.url), 'utf8');
    expect(output).toContain('activity.runners');
    expect(output).toContain('runner_runs');
    expect(output).not.toMatch(
      /@agimon-ai\/po-core\/web|po-web-security\/browser|po-web-components["']|EventSource|document\./u,
    );
    const manifest = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    expect(manifest.poNative.client).toBe('./dist/extensions/native.mjs');
    expect(manifest.exports['./extensions/native'].import).toBe(manifest.poNative.client);
  });
});
